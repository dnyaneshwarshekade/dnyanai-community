"""Target card data: Agents map events joined with Team Office history.

Read-only over both stores. T3 supplies labels and links; Team Office supplies the
task, departments, outcome, duration and exit code it already recorded. The office
keeps only a digest of the target ID, so the raw ID (a path, host or profile) never
reaches its database.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime
from typing import Any

from app.services.agents import ITEM_SQL, TARGETED, VIEWABLE, WINDOWS, _parse_iso_ms, _red, classify_item
from app.teams.sources_core import opaque, state
from app.teams.sources_safe import digest

RANGES = {"window": None, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000}
BAD = frozenset({"failed", "cancelled", "blocked"})
OPEN = frozenset({"running", "waiting", "queued"})
MAX_THREADS = 60


def target_key(target_id: str) -> str:
    return opaque("target", target_id)


def record_id(thread_id: str, item_id: str) -> str:
    """The Team Office operation ID of one T3 item (see sources_items.emit_items and privacy.normalize)."""
    return digest("operation", opaque("item", thread_id, item_id))


def outcome(status: Any, exit_code: Any) -> str | None:
    if status in BAD:
        return "bad"
    if status == "completed":
        return "warn" if isinstance(exit_code, int) and exit_code != 0 else "ok"
    if status in OPEN:
        return "open"
    return None


def summarize(rows: list[dict]) -> dict[str, Any]:
    """rows: status (office vocabulary), exitCode, thread, teams, at (epoch ms)."""
    teams: dict[str, dict] = {}
    for row in rows:
        for team in row["teams"]:
            teams.setdefault(team["id"], {**team, "count": 0})["count"] += 1
    times = [r["at"] for r in rows if r["at"]]
    return {
        "uses": len(rows),
        "failures": sum(1 for r in rows if r["status"] in BAD),
        "warnings": sum(1 for r in rows if r["status"] == "completed" and r["exitCode"] not in (None, 0)),
        "agents": len({r["thread"] for r in rows if r["thread"]}),
        "teams": sorted(teams.values(), key=lambda t: (-t["count"], t["name"])),
        "firstAt": min(times) if times else None,
        "lastAt": max(times) if times else None,
    }


def _iso(ms: int | None) -> str | None:
    return datetime.fromtimestamp(ms / 1000, UTC).isoformat().replace("+00:00", "Z") if ms else None


def _office(rec: dict | None, raw_status: Any) -> dict[str, Any]:
    if not rec:
        status = state(raw_status)
        return {"task": None, "teams": [], "outcome": outcome(status, None), "durationMs": None, "exitCode": None, "confidence": None}
    return {
        "task": rec["taskId"],
        "teams": rec["teams"],
        "outcome": outcome(rec["status"], rec["exitCode"]),
        "durationMs": rec["durationMs"],
        "exitCode": rec["exitCode"],
        "confidence": rec["confidence"],
    }


def _resolve(agents, target_id: str, items: list[dict]) -> dict[str, dict]:
    """Find the T3 item behind each office record. Unmatched records keep the adapter label."""
    by_thread: dict[str, set[str]] = {}
    for it in items:
        if it["thread"]:
            by_thread.setdefault(it["thread"], set()).add(it["record"])
    found: dict[str, dict] = {}
    if not by_thread:
        return found
    conn = agents.open_db()
    try:
        marks = ",".join("?" for _ in TARGETED)
        matched: dict[str, tuple[str, str]] = {}
        for thread, wanted in list(by_thread.items())[:MAX_THREADS]:
            for row in conn.execute(
                f"select turn_item_id from orchestration_v2_projection_turn_items where thread_id=? and type in ({marks})",
                (thread, *TARGETED),
            ):
                rec = record_id(thread, row[0])
                if rec in wanted:
                    matched[row[0]] = (rec, thread)
        if not matched:
            return found
        ids = list(matched)
        titles: dict[str, str] = {}
        threads = list({t for _, t in matched.values()})
        for row in conn.execute(
            f"select thread_id, title from orchestration_v2_projection_threads where thread_id in ({','.join('?' for _ in threads)})",
            threads,
        ):
            titles[row[0]] = _red(row[1] or "(untitled)", 120)
        for start in range(0, len(ids), 400):
            chunk = ids[start : start + 400]
            for row in conn.execute(f"{ITEM_SQL} where turn_item_id in ({','.join('?' for _ in chunk)})", chunk):
                ev = classify_item(dict(row))
                if not ev or (ev.get("target") or {}).get("id") != target_id:
                    continue  # The target moved (e.g. a rule change). Do not attribute it here.
                rec, thread = matched[row["id"]]
                found[rec] = {**ev, "threadId": thread, "agent": titles.get(thread, "(untitled)")}
    finally:
        conn.close()
    return found


def _history_event(it: dict, ev: dict | None) -> dict[str, Any]:
    if ev:
        base = {
            "id": ev["id"], "threadId": ev["threadId"], "agent": ev["agent"], "at": ev["at"], "open": ev["open"],
            "status": ev["status"], "kind": ev["kind"], "verb": ev["verb"], "label": ev["label"],
            "type": ev["type"], "tool": ev.get("tool") or "", "viewable": ev["type"] in VIEWABLE,
        }
    else:
        # T3 no longer holds the item, or its thread was past the resolve cap. Adapter text only.
        base = {
            "id": None, "threadId": it["thread"], "agent": it["agent"] or "Agent", "at": _iso(it["at"]),
            "open": it["status"] in OPEN, "status": it["status"], "kind": "system", "verb": "",
            "label": it["summary"] or "Recorded operation", "type": "", "tool": "", "viewable": False,
        }
    return {**base, **_office(it, it["status"]), "record": it["record"]}


def target_card(agents, office, target_id: str, *, window="live", range_="window", helpers=False, limit=40) -> dict[str, Any]:
    if range_ not in RANGES:
        raise ValueError("range must be window, 7d or 30d")
    lim = max(1, min(int(limit or 40), 120))
    base = agents.target_events(target_id, window=window, helpers=helpers, limit=lim)
    base["range"] = range_
    if office is None or not getattr(office, "enabled", False):
        return {**base, "history": "off", "summary": None}
    key = target_key(target_id)
    now = int(time.time() * 1000)
    span = RANGES[range_] or WINDOWS.get(window, WINDOWS["live"])  # used by 7d/30d only
    try:
        office.fresh()
        if range_ == "window":
            # The card lists what the map shows for this window; summarize exactly that list.
            recs = office.store.records([record_id(e["threadId"], e["id"]) for e in base["events"]])
            events, rows = [], []
            for e in base["events"]:
                rec = record_id(e["threadId"], e["id"])
                found = recs.get(rec)
                events.append({**e, **_office(found, e["status"]), "record": rec})
                rows.append({
                    "status": found["status"] if found else state(e["status"]),
                    "exitCode": found["exitCode"] if found else None,
                    "thread": e["threadId"],
                    "teams": found["teams"] if found else [],
                    "at": round(_parse_iso_ms(e["at"])) if e.get("at") else None,
                })
            summary, more = summarize(rows), False
        else:
            hist = office.store.target_history(key, now - span, helpers=helpers, limit=lim)
            found = _resolve(agents, target_id, hist["items"])
            events = [_history_event(it, found.get(it["record"])) for it in hist["items"]]
            summary, more = hist["summary"], hist["more"]
    except Exception:
        return {**base, "history": "error", "summary": None}
    return {**base, "events": events, "history": "on", "summary": summary, "more": more}
