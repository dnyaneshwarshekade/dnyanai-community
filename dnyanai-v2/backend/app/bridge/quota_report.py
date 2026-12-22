"""Read-only provider and workflow summaries for the linked owner."""

import json
import sqlite3
import time
from contextlib import closing
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from app.routing.capacity import forecasts
from app.routing.ledger import list_ledger_rows, summarize_ledger
from app.services.execution import execution
from app.services.quota_monitor import Preferences, history
from app.services.quotas import read

IST = ZoneInfo("Asia/Kolkata")


OUTCOME = """CASE WHEN status='completed' THEN CASE WHEN json_extract(state_json,'$.blocked') THEN 'blocked' ELSE coalesce(json_extract(state_json,'$.status'),status) END ELSE status END"""


def tasks(root, since=0, until=None, chat=None, failed=False, limit=10):
    path = root / "workflows.sqlite"
    if not path.exists():
        return []
    query = f"""SELECT run_id,{OUTCOME},state_json FROM workflow_runs WHERE graph_name='task_graph'
             AND created_at>=? AND created_at<?"""
    args = [since, until or time.time()]
    if chat:
        query += " AND json_extract(state_json,'$.chat')=?"
        args.append(chat)
    if failed:
        query += f" AND ({OUTCOME}) IN ('failed','timeout')"
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        return [
            (rid, status, json.loads(raw))
            for rid, status, raw in db.execute(query + " ORDER BY created_at DESC LIMIT ?", [*args, limit])
        ]


def usage(cfg, start, end):
    rows = list_ledger_rows(cfg.ledger_dir, since_ms=start * 1000, limit=100000)
    data = summarize_ledger([r for r in rows if r["ts"] < end * 1000])
    path = cfg.state_dir / "workflows.sqlite"
    counts = {}
    if path.exists():
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            counts = dict(
                db.execute(
                    f"""SELECT {OUTCOME},count(*) FROM workflow_runs WHERE graph_name='task_graph'
                AND created_at>=? AND created_at<? GROUP BY 1""",
                    (start, end),
                )
            )
    completed = counts.get("completed", 0)
    failed = counts.get("failed", 0) + counts.get("timeout", 0)
    tokens = f"{data['measured']['tokens']:,} measured tokens" if data["measuredRows"] else "No measured token data"
    return f"{completed} completed · {failed} failed or timed out\n{tokens} · {data['measuredRows']}/{data['rows']} ledger entries measured"


def capacity(snapshot, cooldowns):
    resets = set()
    choices = []
    unknown = empty = 0
    now = time.time()
    for name, q in snapshot.get("providers", {}).items():
        if q.get("sharedWith"):
            continue
        label = q.get("displayName") or name
        if not q.get("ok") or q.get("stale") or now * 1000 - (q.get("at") or 0) > 600000 or not q.get("windows"):
            unknown += 1
            continue
        for w in q["windows"]:
            if w.get("resetsAt"):
                dt = datetime.fromisoformat(w["resetsAt"]).astimezone(IST)
                if dt.timestamp() > now:
                    resets.add((dt, label, w["label"]))
        left = max(0, 100 - max(w["usedPct"] for w in q["windows"]))
        if left <= 0 or name in cooldowns or any(w.get("locked") for w in q["windows"]):
            empty += 1
        else:
            choices.append((left, label))
    next_up = (
        "\n".join(f"{dt:%d %b %H:%M} IST · {label} · {window}" for dt, label, window in sorted(resets))
        or "No confirmed upcoming resets."
    )
    best = "No available account with a fresh reported limit."
    if choices:
        left, label = max(choices)
        best = f"Most headroom · {label} ({left:g}% left in tightest window)"
    return f"{len(choices)} available · {empty} exhausted or paused · {unknown} unconfirmed", best, next_up


def recommendations(cfg):
    root = cfg.state_dir
    samples = history(root, 24)
    notes = []
    now = time.time() * 1000
    for name, q in read(root / "quotas.json").get("providers", {}).items():
        if q.get("sharedWith"):
            continue
        estimates = forecasts(samples.get(name, {}), q, now)
        for window in q.get("windows", []):
            forecast = estimates.get(window.get("key"))
            if forecast and not forecast["resetFirst"] and now < forecast["eta"] <= now + 86400000:
                when = datetime.fromtimestamp(forecast["eta"] / 1000, IST)
                notes.append(
                    f"{q.get('displayName') or name} · {window['label']} may run out by {when:%d %b %H:%M} IST at the recent rate."
                )
    notes.extend(execution(cfg, 168)["recommendations"][:2])
    return "\n".join(notes[:5]) or "Gathering usage history for recommendations."


def daily_report(core, now):
    end = now.replace(hour=0, minute=0, second=0, microsecond=0)
    totals = usage(core.cfg, (end - timedelta(days=1)).timestamp(), end.timestamp())
    status, best, resets = capacity(read(core.cfg.state_dir / "quotas.json"), core.t3.active_cooldowns())
    return f"*DnyanAI · {now:%d %b}*\n{status}\n\nYesterday · IST\n{totals}\n\n{best}\n{recommendations(core.cfg)}\n\nUpcoming resets\n{resets}"


def command(core, cmd, origin):
    root = core.cfg.state_dir
    now = datetime.now(IST)
    if cmd.startswith("alerts"):
        prefs = Preferences.load(root)
        if cmd in ("alerts on", "alerts off"):
            prefs.enabled = cmd == "alerts on"
            prefs.save(root)
        return (
            f"Self-chat alerts {'on' if prefs.enabled else 'off'} · resets {'on' if prefs.resets else 'off'}\n"
            + (f"Warnings at {prefs.low}%, {prefs.critical}%, 0%" if prefs.warnings else "Warnings off")
            + (f"\nDaily report {prefs.reportHour:02}:00 IST" if prefs.daily else "\nDaily report off")
            + (f"\nQuiet {prefs.start:02}:00–{prefs.end:02}:00 IST" if prefs.quiet else "")
            + "\nUse alerts on/off or Providers → Quotas."
        )
    if cmd.startswith("usage"):
        start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        if cmd == "usage week":
            start -= timedelta(days=now.weekday())
        return f"Since {start:%d %b} IST\n" + usage(core.cfg, start.timestamp(), now.timestamp())
    if cmd in ("failed", "why"):
        rows = tasks(root, chat=origin["chat"], failed=cmd == "failed", limit=5 if cmd == "failed" else 1)
        if not rows:
            return "No matching tasks in this chat."
        if cmd == "failed":
            return "\n".join(f"{rid} · {status} · {s.get('project')}" for rid, status, s in rows)
        rid, _, state = rows[0]
        chain = " → ".join(str(x.get("provider")) for x in state.get("modelChain") or [] if isinstance(x, dict))
        return f"{rid} · {state.get('project')} · lane {state.get('lane', 'unknown')}\nReason · {state.get('routeReason') or 'unrecorded'}\nRoute order · {chain or 'unrecorded'}\nExecuted · {state.get('provider') or 'unrecorded'} / {state.get('model') or 'unrecorded'}"
    if cmd == "tasks":
        snap = core.admin_state_snapshot()
        lines = [
            f"{snap['active']} running · {sum(snap['queuedByChat'].values())} queued · {snap['waiting']} awaiting input"
        ]
        for row in snap["pending"]:
            lines.append(f"{row.get('pendingKey')} · {row.get('project')} · {row.get('mode', 'T3')}")
        return "\n".join(lines)
    snapshot = read(root / "quotas.json")
    status, best, resets = capacity(snapshot, core.t3.active_cooldowns())
    if cmd == "health":
        age = int((time.time() * 1000 - snapshot["at"]) / 60000) if snapshot.get("at") else None
        snap = core.admin_state_snapshot()
        sync = "WhatsApp sync down" if snap["wacliDownSince"] else "WhatsApp sync OK"
        return f"Bridge online · {snap['active']} active · {sync} · {snap['undelivered']} undelivered\n{status}\n" + (
            f"Quota check {age} min ago" if age is not None else "No quota check yet"
        )
    return best if cmd == "best" else resets


def reconcile_history(root, rows):
    """Backfill older history only when both the chat and task uniquely match a finished workflow."""
    path = root / "workflows.sqlite"
    pending = [
        r
        for r in rows
        if not r.get("runId") and r.get("status") == "completed" and isinstance(r.get("at"), (int, float))
    ]
    if not pending or not path.is_file():
        return
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        for row in pending:
            end = row["at"] / 1000
            matches = db.execute(
                f"""SELECT run_id,{OUTCOME},state_json FROM workflow_runs
               WHERE graph_name='task_graph' AND updated_at BETWEEN ? AND ?
               AND json_extract(state_json,'$.chat')=?
               AND substr(json_extract(state_json,'$.task'),1,200)=? LIMIT 2""",
                (end - 30, end + 0.1, row.get("chat"), row.get("task")),
            ).fetchall()
            if len(matches) == 1:
                rid, status, raw = matches[0]
                state = json.loads(raw)
                row.update(runId=rid, status=status)
                for field in ("attempts", "provider", "model", "threadId"):
                    if state.get(field):
                        row[field] = state[field]
