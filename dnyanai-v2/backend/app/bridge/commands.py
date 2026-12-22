"""Chat-scoped scheduling and control commands."""

import re
from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import HTTPException

from app.bridge.scheduler import extract_directives, parse_duration
from app.bridge.when import DURATION, moment, parse_when
from app.routing.fast_path import schedule_gate
from app.security.redact import redact


def describe(row, tz):
    when = datetime.fromtimestamp(row["at"] / 1000, ZoneInfo(tz)).strftime("%Y-%m-%d %H:%M %Z")
    return f"#{row['id']} {when} {row['repeat']} {'(paused)' if row.get('paused') else ''} {redact(row['task'])[:160]}"


def book(core, item, origin, approved=False):
    """Save one job under the sender's own permissions and say what really happened."""
    if origin["role"] == "ask" and item["kind"] != "reminder":
        return "⏰ Only personal reminders are available in read-only mode."
    if item["kind"] == "monitor":
        origin = {**origin, "mode": "ask"}
    # Ask for the "go" now, while the sender is here, not when the job is due.
    gate = schedule_gate(item["task"], origin.get("mode") or "run") if item["kind"] == "task" else "free"
    if gate == "go" and approved:
        origin = {**origin, "approved": True}
    added = core.scheduler.add(item, origin)
    if "error" in added:
        return "⏰ " + added["error"]
    core.persist_state()
    entry = added["entry"]
    text = "⏰ Scheduled " + describe(entry, core.store.read().get("timeZone") or "Asia/Kolkata")
    if gate == "go" and not approved:
        text += f"\nThis can change something. Reply *dnyan go schedule {entry['id']}* now and it will run on time without asking."
    return text


def book_from_reply(core, state, msg_id=None):
    """Turn the SCHEDULE:/MONITOR: lines of a finished task's reply into jobs. Returns the text to send."""
    reply = state["reply"]
    if state.get("qaDirectAnswer") or state.get("status", "completed") != "completed":
        return reply
    lim = core.scheduler.limits()
    text, items, unreadable = extract_directives(
        reply, now_ms=core.scheduler.now_fn(), tz_name=core.store.read().get("timeZone") or "Asia/Kolkata", lim=lim
    )
    origin = {k: state.get(k) for k in ("chat", "sender", "who", "role", "project", "mode", "chatName")}
    origin.update(msgId=msg_id or state.get("msgId"), source="whatsapp")
    notes = []
    for i, item in enumerate(items):
        if state.get("scheduled") and item["kind"] != "monitor":
            result = "a scheduled run cannot schedule more tasks"
        elif i >= lim["maxPerReply"]:
            result = f"only {lim['maxPerReply']} jobs can be set up per reply"
        else:
            result = book(core, item, origin, approved=bool(state.get("planApproved"))).removeprefix("⏰ ")
        if result.startswith("Scheduled #"):
            notes.append("⏰ " + result)
        else:
            notes.append(f"⚠️ Not scheduled ({result.rstrip('.')}): {redact(item['task'])[:100]}")
    notes += [f"⚠️ Not scheduled (the time or interval could not be read): {redact(line)[:100]}" for line in unreadable]
    return "\n\n".join(filter(None, [text, *notes]))


async def schedule_command(core, body, origin):
    cmd = body.lower().strip()
    switch = re.fullmatch(r"switch to (?:the )?([a-z0-9_.-]+)[.!]?", cmd)
    if switch:
        from app.routing.policy import lanes

        if origin["role"] != "admin":
            return "Owner permission required."
        pick = next(
            (m for m in lanes(core.store.read())["included"] if m["provider"].lower() == switch[1].rstrip(".")), None
        )
        if pick:
            return model_command(core, f"model {pick['provider']} {pick['model']}", origin)
    if cmd.split()[:1] == ["model"]:
        return model_command(core, body, origin)
    if cmd in {
        "quota",
        "quotas",
        "resets",
        "best",
        "insights",
        "health",
        "usage today",
        "usage week",
        "tasks",
        "failed",
        "why",
        "alerts",
        "alerts on",
        "alerts off",
        "retry last",
    }:
        if (
            origin["role"] != "admin"
            or origin.get("sender") != "me"
            or origin["chat"] != core.assessments.verified_owner()
        ):
            return "Use your verified self-chat for this command."
        from app.bridge.quota_alerts import summary
        from app.bridge.quota_report import command, tasks
        from app.services.quotas import read

        if cmd in ("quota", "quotas"):
            return summary(read(core.cfg.state_dir / "quotas.json"))
        if cmd == "insights":
            import asyncio

            from app.bridge.quota_report import recommendations

            return await asyncio.to_thread(recommendations, core.cfg)
        if cmd == "retry last":
            rows = tasks(core.cfg.state_dir, chat=origin["chat"], failed=True, limit=1)
            if not rows:
                return "No failed self-chat task."
            rid, status, state = rows[0]
            if (
                status != "failed"
                or state.get("sender") != "me"
                or state.get("scheduled")
                or state.get("monitor")
                or not state.get("task")
                or state.get("blocked")
                or core.state.get("pausedChats", {}).get(origin["chat"])
            ):
                return "Check the failed task in Live before retrying."
            # Always go through the existing approval gate before replaying work.
            await core.handle_message(
                chat=origin["chat"],
                sender="me",
                who=origin["who"],
                task=state["task"],
                msg_id=origin["msgId"],
                project=state.get("project"),
                mode="plan",
                role="admin",
                is_group=False,
            )
            return f"Requested a new plan for {rid}. Check prior side effects before approval."
        return command(core, cmd, origin)
    if body.lower() in (
        "pause",
        "resume",
        "stop",
        "unblock",
        "logs",
        "projects",
        "chat",
        "reset",
        "answer",
        "undo",
        "fix",
        "deploy",
        "qa",
    ):
        cmd = body.lower()
        if cmd == "chat":
            return "Current project " + str(origin["project"])
        if origin["role"] != "admin":
            return "Owner permission required."
        if cmd == "stop":
            try:
                result = await core.handle_admin_request("/admin/stop", method="POST", body={"chat": origin["chat"]})
                return f"Stopped {result['count']} item(s) in this chat."
            except HTTPException as exc:
                return str(exc.detail)
        if cmd in ("pause", "resume"):
            core.state.setdefault("pausedChats", {})[origin["chat"]] = cmd == "pause"
            core.persist_state()
            return "Chat paused." if cmd == "pause" else "Chat resumed."
        if cmd == "reset":
            core.state["chats"].pop(origin["chat"], None)
            core.persist_state()
            return "Conversation reset."
        if cmd == "projects":
            return "Projects: " + ", ".join(sorted(core.store.read().get("projects") or {}))
        if cmd == "logs":
            return "\n".join(redact(r["text"])[:140] for r in list(core._log)[-8:]) or "No recent activity."
        if cmd == "unblock":
            await core.handle_admin_request("/admin/cooldowns/clear", method="POST")
            core.state["providerCooldowns"] = {}
            core.persist_state()
            return "Provider cooldowns cleared."
        return "This action requires a matching pending request. No action taken."
    if core.state.get("pausedChats", {}).get(origin["chat"]):
        return "Chat paused. Ask the owner to resume."
    scheduler = core.scheduler
    now = scheduler.now_fn()
    tz = core.store.read().get("timeZone") or "Asia/Kolkata"
    local = datetime.fromtimestamp(now / 1000, ZoneInfo(tz))

    def owned(row):
        return row.get("chat") == origin["chat"] and (
            origin["role"] == "admin" or row.get("sender") == origin["sender"]
        )

    entries = [e for e in core.state["schedules"] if owned(e)]
    if body.lower() in ("schedules", "list schedules", "monitors"):
        return "⏰ " + (
            "\n".join(describe(e, tz) for e in entries if body.lower() != "monitors" or e["kind"] == "monitor")
            or "No matching schedules."
        )
    if body.lower() in ("stop monitoring", "unschedule all", "unschedule monitors"):
        targets = [e for e in entries if body.lower() == "unschedule all" or e["kind"] == "monitor"]
        for e in targets:
            await core.handle_admin_request(
                "/admin/schedules/action", method="POST", body={"id": e["id"], "action": "cancel"}
            )
        return f"⏰ Cancelled {len(targets)}."
    cmd = re.fullmatch(r"(?:go|approve) schedule #?(\d+)", body, re.I)
    if cmd:
        entry = next((e for e in entries if str(e["id"]) == cmd[1] and e["kind"] == "task"), None)
        if not entry or origin["role"] == "ask":
            return "⏰ No matching schedule."
        entry["approved"] = True
        core.persist_state()
        return f"⏰ Approved. Schedule #{entry['id']} will run on time without asking."
    cmd = re.fullmatch(
        r"(run|pause|resume|cancel|stop|unschedule|reschedule) (?:schedule |monitor )?#?(\d+)(?: now| to (.+))?",
        body,
        re.I,
    )
    if cmd:
        action, sid, arg = cmd.groups()
        action = action.lower()
        entry = next((e for e in entries if str(e["id"]) == sid), None)
        if not entry and action == "run":
            entry = next((e for e in reversed(core.state["scheduleDone"]) if str(e["id"]) == sid and owned(e)), None)
        if not entry:
            return "⏰ No matching schedule."
        if action == "reschedule":
            try:
                at = moment(arg or "", local)
            except (ValueError, StopIteration):
                return "⏰ Supply a valid date and time."
            if at <= now or at > now + core.scheduler.limits()["maxDaysAhead"] * 86400000:
                return "⏰ Outside the scheduling window."
            if entry.get("until"):
                entry["until"] += at - entry["at"]
            entry.update(at=at, startAt=at, paused=False)
            core.persist_state()
            return "⏰ " + describe(entry, tz)
        try:
            await core.handle_admin_request(
                "/admin/schedules/action",
                method="POST",
                body={"id": sid, "action": "cancel" if action in ("stop", "unschedule") else action},
            )
        except HTTPException as exc:
            return "⏰ " + str(exc.detail)
        return f"⏰ Schedule #{sid}: {action} processed."
    booking = await private_assessment_command(core, body, origin, now, tz)
    if booking is not None:
        return SelfNotice(booking) if origin.get("sender") == "me" else booking
    item = parse_when(body, now, tz, core.scheduler.limits())
    if not item:
        return (
            "⏰ Invalid time or task."
            if re.match(r"^(schedule[ :]|remind me (?:at|in) |monitor:)", body, re.I)
            else None
        )
    return book(core, item, origin)


class SelfNotice(str):
    """A command response which must be routed to verified Self, never the source group."""


async def private_assessment_command(core, body, origin, now, tz):
    scheduler = core.scheduler
    # A private assessment must never fall through to an unrestricted agent for delivery.
    cmd = body.strip().casefold()
    ref = re.search(r"#([a-f0-9]{10})\b", cmd)
    author = re.search(r"\b([\w-]+)(?:'s|’s)?\s+(?:tagged|tag|mention)\b", cmd)
    if re.search(r"\b(?:assess?ment|assess)\b", cmd) and (
        ref or author or re.search(r"\b(?:self|private|1\s*(?:to|:)\s*1)\b", cmd)
    ):
        if origin.get("sender") != "me" or origin["role"] != "admin":
            return "Only the owner can request a private assessment."
        delay = re.search(rf"\b(?:after|in)\s+({DURATION})[.?! ]*$", cmd)
        if not (ref or author) or (
            not delay and re.search(r"\b(?:at|after|in \d+|tomorrow|schedule|later|every)\b", cmd)
        ):
            return "Use: assess #<10-character reference> in 10 minutes. Nothing scheduled."
        wait = parse_duration(delay[1]) if delay else 0
        if not 0 <= wait < 86400000:
            return "Choose a delay under 24 hours."
        source = await core.assessments.resolve_source(ref[1] if ref else "", author[1] if author else "", wait)
        if not source:
            return "No unique eligible mention. Check the reference in Group assessments. Nothing scheduled."
        item = dict(kind="assessment", repeat="once", at=now + wait, task="Private assessment #" + source[:10].upper())
        added = scheduler.add(item, {**origin, "assessmentSource": source, "mode": "ask"})
        if "error" in added:
            return "⏰ " + added["error"]
        core.persist_state()
        entry = added["entry"]
        when = datetime.fromtimestamp(entry["at"] / 1000, ZoneInfo(tz)).strftime("%H:%M:%S %Z")
        return f"⏰ Scheduled #{entry['id']} for {when}. Private report goes to WhatsApp Self only."


def model_command(core, body, origin):
    import time

    from app.routing.capacity import plan
    from app.routing.policy import MODES, lanes, load_policy, save_policy, set_rule

    if origin["role"] != "admin":
        return "Owner permission required."
    chat = origin["chat"]
    cfg = core.store.read()
    path = core.cfg.policy_path
    args = body.split()[1:]
    if args and args[0].lower() in ("idle", "lean", "compact"):
        if origin.get("sender") != "me":
            return "Only the owner can change global token settings."
        from copy import deepcopy

        from app.routing.smart_model import merge_token_settings

        updated = deepcopy(cfg)
        smart = updated.setdefault("smartRouting", {})
        if re.fullmatch("model idle (30|60|120)", body.lower()):
            patch = {"newSession": {"enabled": True, "idleMinutes": int(args[1])}}
        elif re.fullmatch("model lean (on|off)", body.lower()):
            patch = {"leanPrompts": args[-1].lower() == "on"}
        elif re.fullmatch("model compact warm (on|off)", body.lower()):
            patch = {"compact": {"warm": args[-1].lower() == "on"}}
        else:
            return "Use model idle 30/60/120, model lean on/off or model compact warm on/off."
        smart["tokens"] = merge_token_settings(smart.get("tokens"), patch)
        core.store.save(updated, expected=cfg)
        return "Token settings saved."
    if args:
        mode = args[0].lower()
        policy = load_policy(path)
        if len(args) == 1 and mode in (*MODES, "reset"):
            rule = None if mode == "reset" else {"mode": mode}
        elif len(args) == 2:
            known = {s["provider"] for s in lanes(cfg)["included"]} | {"claudeAgent", "freellmapi"}
            if args[0] not in known or (args[0] == "freellmapi" and origin["project"] in policy["privateProjects"]):
                return "Provider unavailable for this project."
            rule = dict(mode="fixed", provider=args[0], model=args[1])
        else:
            return "Use model smart, save, best, usual, reset or <provider> <model>."
        if rule:
            rule.update(at=int(time.time() * 1000), by="WhatsApp")
        try:
            save_policy(set_rule(policy, scope="chat", key=chat, rule=rule), path)
        except ValueError as exc:
            return str(exc)
        core.state["chats"].pop(chat, None)
        core.persist_state()
    route = plan(cfg, path, core.cfg.state_dir, origin, core.t3.active_cooldowns())
    current = core.state["chats"].get(chat) or {}
    selected = (
        current
        if current.get("model") and current.get("provider") not in core.t3.active_cooldowns()
        else route["first"]
    )
    return f"{route['mode']} · {selected['provider']} / {selected['model']}" if selected else "No available provider."
