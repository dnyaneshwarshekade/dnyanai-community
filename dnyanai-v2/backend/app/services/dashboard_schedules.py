"""Read-only T3 schedule metadata for the authenticated DnyanAdmin dashboard."""
from __future__ import annotations

import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path

from app.security.redact import redact


def timestamp(value):
    if value:
        try:
            return int(datetime.fromisoformat(value).timestamp() * 1000)
        except (ValueError, TypeError, OverflowError):
            pass
    return None


def t3_schedules(path: Path) -> dict:
    # Never select prompts, webhook credentials, errors or model settings.
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.5)) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute("""
            SELECT task_id, title, enabled, next_run_at, last_run_at, last_run_status,
                   run_count, created_at, updated_at,
                   CASE WHEN json_valid(schedule_json) THEN json_extract(schedule_json, '$.type') END AS kind
            FROM scheduled_tasks
        """).fetchall()
    result = {"active": [], "runs": [], "done": []}
    for row in rows:
        kind = row["kind"]
        status = row["last_run_status"]
        last = timestamp(row["last_run_at"])
        job = {
            "scheduler": "t3", "id": f"t3:{row['task_id']}", "kind": "task",
            "task": redact(row["title"] or "Untitled T3 task")[:240],
            "repeat": kind, "runCount": row["run_count"], "paused": not row["enabled"],
            "at": timestamp(row["next_run_at"]), "createdAt": timestamp(row["created_at"]),
            "plan": {"interval": "Recurring", "fixed_time": "Fixed time", "webhook": "Webhook"}.get(kind, "T3 schedule"),
        }
        if status == "succeeded":
            status = "completed"
        if status in ("completed", "failed", "running"):
            last = last or timestamp(row["updated_at"])
            if last:
                result["runs"].append({**job, "key": f"{job['id']}:{last}", "status": status, "dueAt": last})
            if kind == "once" and not job["at"]:
                if status != "running":
                    result["done"].append({**job, "endedAt": last, "endReason": status})
                continue
        result["active"].append(job)
    return result
