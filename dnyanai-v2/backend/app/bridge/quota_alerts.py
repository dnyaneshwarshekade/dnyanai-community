"""Report fresh quota recoveries only to the verified WhatsApp self chat."""

import asyncio
import json
import time
from datetime import datetime
from zoneinfo import ZoneInfo

from app.bridge.quota_report import IST, daily_report
from app.security.auth import atomic_write
from app.services.quota_monitor import Preferences
from app.services.quotas import read


def readings(provider):
    # Pools can split and merge. Follow each model across snapshots.
    if provider.get("pools"):
        for pool in provider["pools"]:
            for model in pool["models"]:
                yield model, model, pool["remainingPct"], pool.get("resetsAt")
    else:
        for w in provider.get("windows", []):
            if w.get("usedPct") is not None and not w.get("locked"):
                yield w["key"], w["label"], max(0, 100 - w["usedPct"]), w.get("resetsAt")


def summary(snapshot):
    lines = []
    for name, provider in snapshot.get("providers", {}).items():
        label = provider.get("displayName") or name
        if provider.get("sharedWith"):
            lines.append(f"{label} · shared with {provider['sharedWith']}")
            continue
        stale = not provider.get("ok") or provider.get("stale") or time.time() * 1000 - provider.get("at", 0) > 600000
        lines.append(f"*{label}*" + (" · stale or unavailable" if stale else ""))
        groups = {}
        for _, title, left, reset in readings(provider):
            groups.setdefault((left, reset), []).append(title)
        for (left, reset), titles in groups.items():
            when = (
                datetime.fromisoformat(reset).astimezone(ZoneInfo("Asia/Kolkata")).strftime("%d %b %H:%M IST")
                if reset
                else "unknown"
            )
            lines.append(f"{', '.join(titles)} · {left:g}% left · reset {when}")
        if not groups and provider.get("freellm"):
            lines.append(f"{provider['freellm']['tokensUsed']:,} tokens used · no cap reported")
    return "\n".join(lines) or "Provider usage unavailable"


async def notify_resets(core):
    chat = core.assessments.verified_owner()
    if not chat:
        return
    prefs = Preferences.load(core.cfg.state_dir)
    now = datetime.now(IST)
    if prefs.enabled and prefs.silent(now.hour):
        return
    path = core.cfg.state_dir / "quota-alerts.json"
    previous = read(path)
    updated = previous.copy()
    snapshot = read(core.cfg.state_dir / "quotas.json")
    for name, provider in snapshot.get("providers", {}).items():
        at = provider.get("at") or 0
        old = previous.get(name, {})
        if (
            not provider.get("ok")
            or provider.get("stale")
            or provider.get("sharedWith")
            or at <= old.get("at", 0)
            or time.time() * 1000 - at > 600000
        ):
            continue
        levels = dict(old.get("levels", {}))
        restored = []
        warnings = {}
        for key, title, left, _ in readings(provider):
            before = levels.get(key, left)
            if prefs.warnings and any(left <= point < before for point in (0, prefs.critical, prefs.low)):
                warnings.setdefault(left, []).append(title)
            if prefs.resets and left == 100 and before < 100:
                restored.append(title)
            levels[key] = left
        label = provider.get("displayName") or name
        messages = [f"✅ {label} · 100% available again\n" + ", ".join(restored)] if restored else []
        for left, titles in warnings.items():
            messages.append(f"⚠ {label} · {left:g}% left\n" + ", ".join(titles))
        if prefs.enabled and messages:
            await core.deliver(f"quota:{name}:{at}", chat, "\n".join(messages))
        updated[name] = {"at": at, "levels": levels}
    if updated != previous:
        atomic_write(path, json.dumps(updated))


async def notify_daily(core):
    prefs = Preferences.load(core.cfg.state_dir)
    now = datetime.now(IST)
    hour = prefs.end if prefs.silent(prefs.reportHour) else prefs.reportHour
    if not prefs.enabled or not prefs.daily or now.hour != hour:
        return
    key = f"quota-daily:{now.date()}"
    if core.journal.status(key):
        return
    chat = core.assessments.verified_owner()
    if chat:
        report = await asyncio.to_thread(daily_report, core, now)
        await core.deliver(key, chat, report)
