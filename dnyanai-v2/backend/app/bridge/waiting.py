"""Waiting-item aggregation and reminder cadence (ported from waiting.js)."""
from __future__ import annotations

import re
import time
from typing import Any

from app.security.redact import redact

HOUR_MS = 3600_000
DEFAULT_REMINDERS = {"enabled": True, "afterHours": [2, 12], "everyHours": 24, "maxDays": 7, "perTick": 4}


def age_text(ms: float) -> str:
    m = max(0, round(ms / 60_000))
    if m < 60:
        return f"{m} min"
    if m < 48 * 60:
        return f"{round(m / 60)} h"
    return f"{round(m / 1440)} days"


def _short(s: Any) -> str:
    return re.sub(r"\s+", " ", redact(str(s or ""))).strip()[:100]


def plan_expired(cfg: dict[str, Any], plan: dict[str, Any], now_ms: float) -> bool:
    return now_ms - float(plan.get("at") or 0) > int(cfg.get("planExpiryMinutes") or 60) * 60_000


def drop_expired_plans(cfg: dict[str, Any], state: dict[str, Any], now_ms: float) -> list[str]:
    """Forget plans that a "go" can no longer start, so nobody is asked about them."""
    plans = state.get("plans") or {}
    gone = [rid for rid, p in plans.items() if plan_expired(cfg, p, now_ms)]
    for rid in gone:
        del plans[rid]
    return gone


def list_waiting(state: dict[str, Any]) -> list[dict[str, Any]]:
    """Collect plans, QA holds, questions, approvals, stuck tasks, and waiting goals sorted oldest first."""
    items: list[dict[str, Any]] = []

    def add(kind: str, wid: str, x: dict[str, Any]) -> None:
        items.append({"kind": kind, "key": f"{kind}:{wid}:{x['at']}", **x, "task": _short(x.get("task"))})

    for tid, p in (state.get("plans") or {}).items():
        add("plan", tid, {"threadId": tid, "chat": p.get("chat"), "project": p.get("project"), "task": p.get("task"), "at": p["at"], "what": "a plan needs your go-ahead", "how": f"dnyan go {tid}" if p.get("workflow") == "task_graph" else "dnyan go"})

    for tid, q in (state.get("qa") or {}).items():
        if q.get("stage") == "ask":
            what, how = "code is ready but not deployed", "dnyan qa* (review first) or *dnyan deploy"
        elif q.get("failed"):
            what, how = "the QA review could not run", "dnyan qa"
        else:
            cnt = len(q.get("issues") or [])
            what, how = f"QA found {cnt} issue(s), not deployed", "dnyan fix* or *dnyan deploy"
        add("qa", tid, {"threadId": tid, "chat": q.get("chat"), "project": (q.get("job") or {}).get("project"), "task": (q.get("job") or {}).get("task"), "at": q["at"], "what": what, "how": how})

    pending = state.get("pending") or {}
    for tid, q in (state.get("questions") or {}).items():
        job = pending.get(tid)
        if job:
            qtxt = ((q.get("requests") or [{}])[0]).get("question") or job.get("task")
            add("question", tid, {"threadId": tid, "chat": q.get("chat"), "project": job.get("project"), "task": qtxt, "at": q["at"], "what": "a question needs your answer", "how": "dnyan answer <your answer>"})

    for tid, a in (state.get("approvals") or {}).items():
        job = pending.get(tid)
        if job:
            add("approval", tid, {"threadId": tid, "chat": a.get("chat"), "project": job.get("project"), "task": job.get("task"), "at": a["at"], "what": "a permission needs your approval in T3", "how": None, "link": a.get("link")})

    for tid, job in pending.items():
        if job.get("stuck"):
            add("stuck", tid, {"threadId": tid, "chat": job.get("chat"), "project": job.get("project"), "task": job["stuck"].get("command") or job.get("task"), "at": job["stuck"]["at"], "what": "a task is stuck", "how": "dnyan unblock"})

    for g in ((state.get("autopilot") or {}).get("goals") or {}).values():
        if g.get("status") != "waiting":
            continue
        how = f"{'confirm' if g.get('critical') else 'ok'} {g['id']}* or *no {g['id']}"
        add("goal", g["id"], {"goalId": g["id"], "project": g.get("project"), "task": g.get("title"), "at": g["updatedAt"], "what": f"goal {g['id']} needs your OK", "how": how})

    items.sort(key=lambda x: float(x["at"]))
    return items


def reminders_due(age_ms: float, *, after_hours: list[int] | None = None, every_hours: int = 24) -> int:
    after = after_hours if after_hours is not None else DEFAULT_REMINDERS["afterHours"]
    hours = age_ms / HOUR_MS
    last = after[-1] if after else 0
    cnt = sum(1 for h in after if hours >= h)
    if every_hours > 0 and hours > last:
        cnt += int((hours - last) // every_hours)
    return cnt


def reminder_text(w: dict[str, Any], now_ms: float, where: str = "") -> str:
    loc = f" ({w['project']}{f', {where}' if where else ''})" if w.get("project") else ""
    head = f"⏳ Waiting {age_text(now_ms - w['at'])}: {w['what']}{loc}"
    lines = [head, w.get("task") or ""]
    if w["kind"] == "approval":
        lines.append(f"Tap to approve: {w['link']}" if w.get("link") else "Open the T3 app to approve it.")
    elif w["kind"] == "goal":
        lines.append(f"Reply *{w['how']}*")
    elif w["kind"] == "stuck":
        lines.append(f"Quote this message and reply *{w['how']}* to stop the hung step and let it finish.")
    elif w["kind"] == "question":
        lines.append(f"Quote this message and reply *{w['how']}*.")
    else:
        lines.append(f"Quote this message and reply *{w['how']}*, or *dnyan skip* to drop it.")
    return "\n".join(x for x in lines if x)


async def tick_reminders(*, cfg: dict[str, Any], state: dict[str, Any], send_fn: Any, now_ms: float | None = None) -> int:
    rules = {**DEFAULT_REMINDERS, **(cfg.get("reminders") or {})}
    if not rules["enabled"]:
        return 0
    now = time.time() * 1000.0 if now_ms is None else now_ms
    sent = state.setdefault("reminded", {})
    items = list_waiting(state)
    live_keys = {w["key"] for w in items}
    for k in list(sent.keys()):
        if k not in live_keys:
            del sent[k]
    n = 0
    for w in items:
        if n >= int(rules["perTick"]):
            break
        age = now - float(w["at"])
        if age > int(rules["maxDays"]) * 24 * HOUR_MS:
            continue
        due = reminders_due(age, after_hours=rules["afterHours"], every_hours=rules["everyHours"])
        if due <= int(sent.get(w["key"]) or 0):
            continue
        sent[w["key"]] = due
        n += 1
        await send_fn(w, reminder_text(w, now))
    return n
