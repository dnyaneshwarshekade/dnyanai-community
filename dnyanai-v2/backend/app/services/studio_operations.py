"""Read existing workflow owners in place. Never replay, copy or expose message data."""

import asyncio
import sqlite3
import time
from contextlib import closing

from fastapi import Response

from app.api.autopilot_routes import get_schedules

CATEGORIES = {
    "quota": "Quota alert",
    "quota-daily": "Daily quota report",
    "reminder": "Waiting reminder",
    "reminder-run": "Scheduled reminder",
    "stalled": "Stall warning",
    "switch": "Provider change",
    "notice": "Notice",
    "prompt": "Decision request",
    "monitor": "Monitor",
    "failure": "Task failure",
    "result": "Task result",
    "ack": "Acknowledgement",
    "command": "Command reply",
}


def deliveries(root):
    path = root / "bridge-journal.sqlite"
    since = int(time.time()) - 86400
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        rows = db.execute(
            """
            SELECT kind, CASE WHEN kind='outbox' THEN substr(key,1,instr(key,':')-1) ELSE '' END,
                   status, count(*), max(updated)
            FROM work WHERE kind IN ('inbox','outbox') AND updated>=?
            GROUP BY 1,2,3 ORDER BY 5 DESC
        """,
            (since,),
        ).fetchall()
    grouped = {}
    counts = dict(received=0, sent=0, pending=0, uncertain=0)
    for kind, prefix, status, n, at in rows:
        if status == "completed":
            state = "received" if kind == "inbox" else "sent"
        elif status in ("running", "queued"):
            state = "pending"
        elif status in ("ignored", "cancelled"):
            continue
        else:
            state = "uncertain"
        counts[state] += n
        label = "Incoming WhatsApp" if kind == "inbox" else CATEGORIES.get(prefix, "Other delivery")
        item = grouped.setdefault((label, state), dict(label=label, status=state, count=0, at=at * 1000))
        item["count"] += n
    return dict(**counts, groups=list(grouped.values()))


def recent_errors(runs, now_ms):
    """Count distinct schedule occurrences in the delivery report's rolling 24-hour window."""
    failures = set()
    completed = set()
    for index, job in enumerate(runs):
        due = job.get("dueAt")
        at = job.get("endedAt") or due
        if not isinstance(at, (int, float)) or not now_ms - 86400000 <= at <= now_ms:
            continue
        key = (job.get("scheduler"), str(job.get("id")), due) if due and job.get("id") is not None else index
        if job.get("status") == "completed":
            completed.add(key)
        if job.get("status") in ("failed", "missed", "timeout", "uncertain", "interrupted"):
            failures.add(key)
    return len(failures - completed)


async def observe(st, kind, simulate):
    if simulate:
        return {
            "schedules": dict(active=3, paused=1, errors=0),
            "whatsapp": dict(received=8, sent=6, pending=1, uncertain=1),
            "alerts": dict(open=2, waiting=1),
        }[kind]
    try:
        if kind == "whatsapp":
            result = await asyncio.to_thread(deliveries, st.cfg.state_dir)
            result.pop("groups")
            return result
        if kind == "schedules":
            data = await get_schedules(Response(), st)
            if data["unavailable"]:
                raise ConnectionError
            return dict(
                active=len(data["active"]),
                paused=sum(bool(j.get("paused")) for j in data["active"]),
                errors=recent_errors(data["runs"], int(time.time() * 1000)),
            )
        if kind == "alerts":
            data = await st.bridge.request("/admin/autopilot")
            return dict(
                open=len(data["open"]), waiting=sum(p["status"] == "asked" for p in data["autopilot"]["proposals"])
            )
    except Exception:
        raise ConnectionError("Workflow source unavailable") from None
    raise ValueError("Unknown source")
