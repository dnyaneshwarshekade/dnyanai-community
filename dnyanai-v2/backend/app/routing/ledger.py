"""Routing ledger & meter helpers (ported from ledger.js + meter.js)."""
from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

DAY_MS = 86_400_000

PRICE: dict[str, dict[str, float]] = {
    "opus": {"in": 4.0, "out": 20.0, "read": 0.20, "write": 8.0},
    "sonnet": {"in": 2.0, "out": 10.0, "read": 0.10, "write": 4.0},
    "haiku": {"in": 0.10, "out": 0.50, "read": 0.01, "write": 0.20},
}


def sent_tokens(u: dict[str, Any]) -> int:
    return int(u.get("in") or 0) + int(u.get("write") or 0) + int(u.get("read") or 0)


def day_of(ms: float) -> str:
    return datetime.fromtimestamp(ms / 1000.0, tz=UTC).strftime("%Y-%m-%d")


def list_ledger_rows(ledger_dir: Path, *, since_ms: float, limit: int = 5000) -> list[dict[str, Any]]:
    if not ledger_dir.is_dir():
        return []
    since_day = day_of(since_ms)
    files = sorted(
        p
        for p in ledger_dir.iterdir()
        if p.is_file() and re.fullmatch(r"\d{4}-\d{2}-\d{2}\.jsonl", p.name) and p.name[:10] >= since_day
    )
    rows: dict[str, dict[str, Any]] = {}
    for f in files:
        try:
            text = f.read_text(encoding="utf-8")
        except Exception:
            continue
        for ln in text.splitlines():
            if not ln:
                continue
            try:
                j = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if "patch" in j:
                r = rows.get(j.get("id"))
                if r:
                    r.update(j["patch"])
            elif j.get("id"):
                rows[j["id"]] = j
    filtered = [r for r in rows.values() if float(r.get("ts") or 0) >= since_ms]
    filtered.sort(key=lambda r: float(r.get("ts") or 0), reverse=True)
    return filtered[:limit]


def summarize_ledger(rows: list[dict[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "rows": len(rows),
        "measuredRows": 0,
        "notRecorded": 0,
        "measured": {"tokens": 0, "usd": 0.0, "calls": 0, "models": {}},
        "est": {"baselineTokens": 0, "baselineUsd": 0.0, "savedTokens": 0, "savedUsd": 0.0},
        "actions": {},
        "triggers": {},
        "threads": {},
    }
    threads: dict[str, dict[str, Any]] = {}
    for r in rows:
        act = r.get("action")
        if act:
            out["actions"][act] = out["actions"].get(act, 0) + 1
        trig = r.get("trigger")
        if trig:
            out["triggers"][trig] = out["triggers"].get(trig, 0) + 1
        a = r.get("actual")
        if not isinstance(a, dict) or a.get("basis") != "measured":
            out["notRecorded"] += 1
            continue
        out["measuredRows"] += 1
        s_tok = sent_tokens(a)
        out["measured"]["tokens"] += s_tok + int(a.get("out") or 0)
        out["measured"]["usd"] += 0.0 if r.get("free") else float(a.get("usd") or 0.0)
        out["measured"]["calls"] += int(a.get("calls") or 0)
        for m, n in (a.get("models") or {}).items():
            out["measured"]["models"][m] = out["measured"]["models"].get(m, 0) + int(n)
        base = r.get("baseline") or {}
        sav = r.get("saved") or {}
        out["est"]["baselineTokens"] += int(base.get("tokens") if base.get("tokens") is not None else s_tok) + int(a.get("out") or 0)
        out["est"]["baselineUsd"] += float(base.get("usd") if base.get("usd") is not None else (a.get("usd") or 0.0))
        out["est"]["savedTokens"] += int(sav.get("tokens") or 0)
        out["est"]["savedUsd"] += float(sav.get("usd") or 0.0)

        tid = str(r.get("threadId") or "")
        t = threads.setdefault(
            tid,
            {"threadId": tid, "project": r.get("project"), "chat": r.get("chat"), "turns": 0, "tokens": 0, "usd": 0.0, "savedTokens": 0, "context": 0, "startup": 0, "last": 0},
        )
        t["turns"] += 1
        t["tokens"] += s_tok + int(a.get("out") or 0)
        t["usd"] += 0.0 if r.get("free") else float(a.get("usd") or 0.0)
        t["savedTokens"] += int(sav.get("tokens") or 0)
        if float(r.get("ts") or 0) >= t["last"]:
            t["last"] = r.get("ts") or 0
            t["context"] = a.get("contextLast") or t["context"]
            t["startup"] = a.get("startup") or t["startup"]
            t["mcpLoaded"] = a.get("mcpLoaded")
            t["mcpUsed"] = a.get("mcpUsed")

    out["measured"]["usd"] = round(out["measured"]["usd"], 2)
    out["est"]["baselineUsd"] = round(out["est"]["baselineUsd"], 2)
    out["est"]["savedUsd"] = round(out["est"]["savedUsd"], 2)
    out["threads"] = [
        {**t, "usd": round(t["usd"], 2)}
        for t in sorted(threads.values(), key=lambda x: x["tokens"], reverse=True)[:30]
    ]
    return out


def claude_md_lines(files: list[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for f in files or []:
        try:
            out.append({"file": f, "lines": len(Path(f).read_text(encoding="utf-8").splitlines())})
        except Exception:
            out.append({"file": f, "lines": None})
    return out


def ledger_hints(summary: dict[str, Any], *, claude_md: list[dict[str, Any]] | None = None) -> list[str]:
    out: list[str] = []
    for t in (summary.get("threads") or [])[:10]:
        if (t.get("context") or 0) > 120_000:
            out.append(
                f"A conversation in {t.get('project')} is at {round(t['context'] / 1000)}k tokens of context (measured). "
                'Start the next task with "dnyan new …" or let the idle rule start a new one.'
            )
        loaded = t.get("mcpLoaded") or []
        used = set(t.get("mcpUsed") or [])
        unused = [s for s in loaded if s not in used]
        if len(unused) >= 3:
            out.append(
                f"{t.get('project')}: {len(unused)} MCP servers loaded but not used ({', '.join(unused[:4])}). "
                "Their tools are deferred, so this costs little (measured ~127 tokens a call for all of them)."
            )
    for f in claude_md or []:
        if (f.get("lines") or 0) > 200:
            p = Path(f["file"])
            out.append(f"{p.parent.name}/{p.name} has {f['lines']} lines (measured); keep CLAUDE.md under 200.")
    models = summary.get("measured", {}).get("models") or {}
    total = sum(models.values())
    opus = sum(n for m, n in models.items() if "opus" in m.lower())
    if total and opus / total > 0.6:
        out.append(f"Opus carries {round(opus / total * 100)}% of tokens (measured). Turning on Smart mode or the advisor moves everyday work to Sonnet.")
    return list(dict.fromkeys(out))[:6]


def t3_instances(settings_path: Path) -> list[str]:
    try:
        s = json.loads(settings_path.read_text(encoding="utf-8"))
        return [*list((s.get("providerInstances") or {}).keys()), "claudeAgent"]
    except Exception:
        return ["claudeAgent"]
