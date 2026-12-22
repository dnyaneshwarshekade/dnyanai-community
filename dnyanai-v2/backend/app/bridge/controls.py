"""Validated dashboard decisions. Execution requires a separately wired executor."""

from __future__ import annotations

import time
from typing import Any

from fastapi import HTTPException

REPAIRS = {
    "restart_user_service",
    "restart_system_unit",
    "restart_container",
    "cert_renew",
    "backup_rerun",
}
NEVER = {"delete_data", "secrets"}


def decide(ap: dict[str, Any], route: str, body: dict[str, Any]) -> dict[str, Any]:
    now = int(time.time() * 1000)
    by = str(body.get("by") or "dashboard")[:60]
    reason = str(body.get("reason") or "")[:300]
    if route == "policy":
        cls, mode = body.get("actionClass"), body.get("mode")
        if cls not in (*REPAIRS, *NEVER, "code_change", "config_change", "nginx_change"):
            raise HTTPException(400, "Unknown action class")
        if mode not in ("ask", "never", "auto") or (cls in NEVER and mode != "never"):
            raise HTTPException(400, "Forbidden policy")
        if mode == "auto" and cls != "restart_user_service":
            raise HTTPException(503, "Automatic execution is unavailable")
        ap.setdefault("policyOverrides", {})[cls] = mode
        message = f"{cls} set to {mode}"
    else:
        idea = route == "ideas/decide"
        key = str(body.get("id") or "").strip()
        if not idea and key.lower().startswith("p") and key not in (ap.get("proposals") or {}) and key[1:].isdigit():
            key = key[1:]
        rows = ap.get("ideas" if idea else "proposals") or {}
        row = (
            rows.get(key)
            if isinstance(rows, dict)
            else next((item for item in rows if str(item.get("id")) == key), None)
        )
        if not row:
            raise HTTPException(404, "Unknown decision target")
        action = body.get("decision")
        if action in ("approve", "retry", "pick"):
            raise HTTPException(503, "Execution unavailable. Decision unchanged.")
        if idea:
            if action != "dismiss" or row.get("status") != "backlog":
                raise HTTPException(409, "Idea is not dismissible")
            row.update(status="dismissed", reason=reason, by=by, decidedAt=now)
        else:
            if row.get("status") not in ("asked", "snoozed", "info", "blocked"):
                raise HTTPException(409, "Proposal is not awaiting a decision")
            if action == "reject":
                row.update(status="rejected", rejectReason=reason, decidedAt=now, by=by)
            elif action == "snooze":
                minutes = body.get("minutes", 120)
                if minutes is None:
                    minutes = 120
                if type(minutes) is not int or not 1 <= minutes <= 10080:
                    raise HTTPException(400, "Invalid snooze duration")
                row.update(status="snoozed", snoozeUntil=now + minutes * 60000)
            else:
                raise HTTPException(400, "Unknown decision")
        message = f"{key} {row['status']}"
        row.setdefault("history", []).append({"at": now, "by": by, "event": row["status"]})
    ap["events"] = [*(ap.get("events") or [])[-299:], {"at": now, "by": by, "text": message}]
    return {"ok": True, "msg": message}
