"""WhatsApp rules: the part of config.json that decides how messages are handled.

config.json stays the only copy. The dashboard edits it through `apply`, and the bridge reads it for every message.
"""

import hashlib
import json
import math
import re
from zoneinfo import ZoneInfo

ROLES = ("admin", "dev", "ask")

# name: (default, lowest, highest)
SCHEDULING = {
    "maxPerChat": (20, 1, 100),
    "maxMonitorsPerChat": (3, 0, 20),
    "maxPerReply": (3, 0, 10),
    "minIntervalMinutes": (2, 1, 1440),
    "minOpenEndedIntervalMinutes": (15, 5, 1440),
    "maxMonitorDays": (7, 1, 31),
    "maxChecksPerMonitor": (48, 1, 500),
    "maxDaysAhead": (366, 1, 366),
    "pauseAfterFailures": (3, 1, 10),
}
REMINDERS = {"everyHours": (24, 0, 720), "maxDays": (7, 1, 60), "perTick": (4, 1, 20)}
NUMBERS = {
    "planExpiryMinutes": (60, 1, 10080),
    "maxConcurrent": (3, 1, 20),
    "maxWatchHours": (8, 1, 72),
    "threadIdleHours": (0, 0, 720),
    "progressMinutes": (5, 1, 240),
    "maxProgressMessages": (3, 0, 20),
}
WHOLE = {"maxConcurrent", "maxProgressMessages", "planExpiryMinutes"}
ROUTE = {
    "nameMatch": str,
    "jid": str,
    "project": str,
    "role": str,
    "senders": list,
    "triggerSenders": list,
    "allowRouteSenders": bool,
    "noTrigger": bool,
    "planFirst": bool,
}

# In the order a message meets them. The text becomes the comments in the YAML view.
HELP = {
    "blockedChats": "Chats that are always ignored.",
    "allowedSenders": "Numbers that may use the assistant. Digits only, with country code.",
    "roles": "What each number may do. admin: run tasks. dev: run tasks, plan first. ask: read only.",
    "defaultRole": "Role of an allowed number that is not listed in roles.",
    "triggerWords": "A message must start with one of these words.",
    "dmNoTrigger": "Let the numbers below skip the trigger word in a direct chat.",
    "dmNoTriggerSenders": "Numbers that can skip the trigger word in a direct chat.",
    "chatRoutes": "Rules for one group. Match by jid, or by nameMatch (a pattern) when there is no jid. "
    "noTrigger lets its senders skip the trigger word.",
    "transcribe": "Turn voice notes into text. chats lists extra group ids where this is on.",
    "defaultProject": "Project used when the message or group does not name one.",
    "planFirstForDev": "Show a plan and wait for go before a dev task runs.",
    "planExpiryMinutes": "Minutes a plan waits for go.",
    "maxConcurrent": "Tasks that may run at the same time.",
    "maxWatchHours": "Hours to wait for one task.",
    "threadIdleHours": "Start a new conversation after this many quiet hours. "
    "Not used when new sessions are switched on in AI Engines.",
    "progressMinutes": "Minutes between progress messages.",
    "maxProgressMessages": "Progress messages per task. 0 turns them off.",
    "scheduling": "Limits for scheduled tasks and monitors.",
    "reminders": "Reminders for plans and questions that wait for you. afterHours lists when each one is sent.",
    "timeZone": "Time zone for schedules.",
}
REQUIRED = ("triggerWords", "allowedSenders")
DEFAULTS = {
    "blockedChats": [],
    "allowedSenders": [],
    "roles": {},
    "defaultRole": "dev",
    "triggerWords": ["dnyan"],
    "dmNoTrigger": True,
    "dmNoTriggerSenders": [],
    "chatRoutes": [],
    "transcribe": {"enabled": False, "chats": []},
    "defaultProject": None,
    "planFirstForDev": True,
    **{k: v[0] for k, v in NUMBERS.items()},
    "scheduling": {k: v[0] for k, v in SCHEDULING.items()},
    "reminders": {"enabled": True, "afterHours": [2, 12], **{k: v[0] for k, v in REMINDERS.items()}},
    "timeZone": "Asia/Kolkata",
}
NESTED = ("transcribe", "scheduling", "reminders")


def _number(value, low, high, whole=True):
    return (
        type(value) in (int, float)
        and math.isfinite(value)
        and low <= value <= high
        and (not whole or value == int(value))
    )


def limits(cfg):
    """Scheduling limits in force. A bad hand-edited value falls back to its default."""
    own = cfg.get("scheduling")
    own = own if isinstance(own, dict) else {}
    return {k: int(own[k]) if _number(own.get(k), low, high) else d for k, (d, low, high) in SCHEDULING.items()}


def _sender_list(value):
    return isinstance(value, list) and all(
        type(n) in (str, int) and re.fullmatch(r"\d{6,20}", str(n), re.ASCII) for n in value
    )


def _chat_list(value):
    return isinstance(value, list) and all(isinstance(x, str) and re.fullmatch(r"[\w.-]+@[\w.]+", x) for x in value)


def _numbers(name, value, spec):
    return [
        f"{name}.{k} must be a whole number from {low} to {high}"
        for k, (_, low, high) in spec.items()
        if k in value and not _number(value[k], low, high)
    ]


def rule_errors(c):
    """Problems in the rule keys of a config. Keys that are absent or null use their defaults."""
    errs = []
    c = {k: v for k, v in c.items() if v is not None}
    for k, (_, low, high) in NUMBERS.items():
        if k in c and not _number(c[k], low, high, k in WHOLE):
            errs.append(f"{k} must be a {'whole ' if k in WHOLE else ''}number from {low} to {high}")
    for k in ("dmNoTrigger", "planFirstForDev"):
        if k in c and type(c[k]) is not bool:
            errs.append(f"{k} must be true or false")
    if "dmNoTriggerSenders" in c and not _sender_list(c["dmNoTriggerSenders"]):
        errs.append("dmNoTriggerSenders must be a list of numbers (digits only)")
    if "blockedChats" in c and not _chat_list(c["blockedChats"]):
        errs.append("blockedChats must be a list of chat ids such as GROUP@g.us")
    if "timeZone" in c:
        try:
            ZoneInfo(c["timeZone"])
        except Exception:
            errs.append("timeZone must be a name such as Asia/Kolkata")
    for name in NESTED:
        if name in c and not isinstance(c[name], dict):
            errs.append(f"{name} must be a group of settings")
    nested = {k: c[k] for k in NESTED if isinstance(c.get(k), dict)}
    if "scheduling" in nested:
        own = nested["scheduling"]
        errs += [f"scheduling.{k} is not a known setting" for k in own if k not in SCHEDULING]
        errs += _numbers("scheduling", own, SCHEDULING)
    if "reminders" in nested:
        own = nested["reminders"]
        errs += _numbers("reminders", own, REMINDERS)
        if type(own.get("enabled", True)) is not bool:
            errs.append("reminders.enabled must be true or false")
        hours = own.get("afterHours", [2])
        if not isinstance(hours, list) or not all(_number(h, 0, 720, False) for h in hours) or hours != sorted(hours):
            errs.append("reminders.afterHours must be a list of hours, smallest first")
    if "transcribe" in nested:
        own = nested["transcribe"]
        if type(own.get("enabled", False)) is not bool:
            errs.append("transcribe.enabled must be true or false")
        if own.get("chats") is not None and not _chat_list(own["chats"]):
            errs.append("transcribe.chats must be a list of chat ids")
    routes = c.get("chatRoutes", [])
    if not isinstance(routes, list):
        return [*errs, "chatRoutes must be a list"]
    projects = c.get("projects") if isinstance(c.get("projects"), dict) else {}
    for i, r in enumerate(routes, 1):
        where = f"chatRoutes #{i}"
        if not isinstance(r, dict):
            errs.append(f"{where} must be a group of settings")
            continue
        errs += [f"{where}: {k} has the wrong type" for k, t in ROUTE.items() if k in r and type(r[k]) is not t]
        if not r.get("jid") and not r.get("nameMatch"):
            errs.append(f"{where} needs a jid or nameMatch")
        if isinstance(r.get("nameMatch"), str):
            try:
                re.compile(r["nameMatch"])
            except re.error:
                errs.append(f"{where}: nameMatch is not a valid pattern")
        if r.get("project") and r["project"] not in projects:
            errs.append(f'{where}: project "{r["project"]}" does not exist')
        if "role" in r and r["role"] not in ROLES:
            errs.append(f"{where}: role must be one of {'/'.join(ROLES)}")
        errs += [
            f"{where}: {k} must be a list of numbers (digits only)"
            for k in ("senders", "triggerSenders")
            if isinstance(r.get(k), list) and not _sender_list(r[k])
        ]
    return errs


def effective(cfg):
    """Every rule with its value in force, defaults included. Other config keys are never returned."""
    out = {}
    for k in HELP:
        default, value = DEFAULTS[k], cfg.get(k)
        if k in NESTED:
            value = value if isinstance(value, dict) else {}
            out[k] = {n: d if value.get(n) is None else value[n] for n, d in default.items()}
        else:
            out[k] = default if value is None else value
    out = json.loads(json.dumps(out))
    routes = out["chatRoutes"] if isinstance(out["chatRoutes"], list) else []
    for owner in (out, *(r for r in routes if isinstance(r, dict))):
        for k in ("allowedSenders", "dmNoTriggerSenders", "senders", "triggerSenders"):
            if isinstance(owner.get(k), list):
                owner[k] = [str(n) for n in owner[k]]
    return out


def revision(cfg):
    return hashlib.sha256(json.dumps(effective(cfg), sort_keys=True).encode()).hexdigest()[:16]


def _shape(rules):
    if not isinstance(rules, dict):
        return ["The rules must be a list of settings, such as triggerWords: [dnyan]"]
    errs = [f"{k} is not a known rule" for k in rules if k not in HELP]
    errs += [f"{k} is required" for k in REQUIRED if not rules.get(k)]
    for k in NESTED:
        if rules.get(k) is not None and not isinstance(rules[k], dict):
            errs.append(f"{k} must be a group of settings")
        elif rules.get(k):
            errs += [f"{k}.{n} is not a known setting" for n in rules[k] if n not in DEFAULTS[k]]
    for i, r in enumerate(rules["chatRoutes"] if isinstance(rules.get("chatRoutes"), list) else [], 1):
        if isinstance(r, dict):
            errs += [f"chatRoutes #{i}: {n} is not a known setting" for n in r if n not in ROUTE]
    return errs


def apply(cfg, rules):
    """Return (new config, changes). Only rules whose value really changes are written."""
    errs = _shape(rules)
    if errs:
        raise ValueError("; ".join(errs))
    before, after = effective(cfg), effective(rules)
    nxt, changes = dict(cfg), []
    for k in HELP:
        if before[k] == after[k]:
            continue
        own = cfg.get(k)
        if k in NESTED and isinstance(own, dict):
            nxt[k] = {**own, **after[k]}  # Keep keys that this page does not show, such as the program path.
        else:
            nxt[k] = after[k]
        if k in NESTED:
            changes += [
                {"rule": f"{k}.{n}", "before": before[k][n], "after": after[k][n]}
                for n in after[k]
                if before[k][n] != after[k][n]
            ]
        else:
            changes.append({"rule": k, "before": before[k], "after": after[k]})
    return nxt, changes
