"""Parse explicit chat schedule commands in the configured local timezone."""

import calendar
import math
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from app.bridge.scheduler import DAY_MS, MIN_MS, parse_duration, parse_monitor_line, parse_schedule_line
from app.rules import limits

DURATION = r"(?:half an? hour|(?:\d+(?:\.\d+)?|one|two|three|five|ten|fifteen|thirty)\s*(?:minutes?|mins?|hours?|hrs?|days?|weeks?|[mhdw]))"
CLOCK = r"\d{1,2}(?::\d{2})?(?:\s?[ap]m)?"
DAYS = "|".join(calendar.day_name).lower()
DATE = rf"(?:day after tomorrow|tomorrow|today|tonight|(?:next |every )?(?:{DAYS})|\d{{1,2}} [a-z]{{3,9}})"
TIME = rf"(?:(?:on )?{DATE}(?: (?:at )?{CLOCK})?|at {CLOCK}|\d{{1,2}}(?::\d{{2}})?[ap]m)"


def clock(value, base):
    mt = re.fullmatch(r"(\d{1,2})(?::(\d{2}))?\s*([ap]m)?", value.lower())
    if not mt:
        raise ValueError("Expected valid time")
    h, m, period = mt.groups()
    hour = int(h)
    if period:
        if not 1 <= hour <= 12:
            raise ValueError("Invalid hour")
        hour = hour % 12 + (12 if period == "pm" else 0)
    elif 0 < hour < 8 and not m:
        hour += 12
    dt = base.replace(hour=hour, minute=int(m or 0), second=0, microsecond=0)
    if datetime.fromtimestamp(dt.timestamp(), dt.tzinfo) != dt:
        raise ValueError("Nonexistent local time")
    return dt


def moment(value, now):
    text = value.lower().removeprefix("on ")
    mt = re.match(rf"^({DATE})(?: (?:at )?)?", text)
    label = mt[1] if mt else ""
    rest = text[mt.end() :] if mt else text.removeprefix("at ")
    dt = now
    if label in ("today", "tomorrow", "day after tomorrow", "tonight"):
        dt += timedelta(days={"tomorrow": 1, "day after tomorrow": 2}.get(label, 0))
    elif label and label.split()[-1].title() in calendar.day_name:
        index = list(calendar.day_name).index(label.split()[-1].title())
        dt += timedelta(days=(index - now.weekday()) % 7)
    elif label:
        day, month = label.split()
        ix = next(i for i in range(1, 13) if month in (calendar.month_name[i].lower(), calendar.month_abbr[i].lower()))
        dt = dt.replace(day=int(day), month=ix)
    if label == "tonight" and rest.isdigit() and 1 <= int(rest) <= 11:
        rest += "pm"
    dt = clock(rest or ("22:00" if label == "tonight" else "09:00"), dt)
    if dt <= now:
        if label == "today":
            raise ValueError("Time has passed")
        if not label or label == "tonight":
            dt += timedelta(days=1)
        elif label[0].isdigit():
            dt = dt.replace(year=dt.year + 1)
        else:
            dt += timedelta(days=7)
    return int(dt.timestamp() * 1000)


def parse_when(text, now_ms, tz="Asia/Kolkata", lim=None):
    try:
        return _parse(text.strip(), now_ms, ZoneInfo(tz), lim or limits({}))
    except (ValueError, OverflowError, StopIteration):
        return None


# Accept common misspellings only for a complete reminder request.
REMINDER = re.compile(
    r"^(?:please\s+)?(?:(?:schedule|sheducle|shedule)\s+(?:(?:the |a )?task to )?)?"
    r"(?:remind|remnind) me\s+(?:(?:to|for)\s+)?",
    re.I,
)


def _parse(text, stamp, tz, lim):
    now = datetime.fromtimestamp(stamp / 1000, tz)
    if re.match(r"^(schedule|monitor):", text, re.I):
        return parse_schedule_line(text, tz.key) or parse_monitor_line(text, now_ms=stamp, tz_name=tz.key, lim=lim)
    explicit = bool(re.match(r"^schedule\s", text, re.I))
    reminder = REMINDER.match(text)
    kind = "reminder" if reminder else "task"
    if reminder:
        text = text[reminder.end() :]
    else:
        text = re.sub(r"^(?:schedule|please)\s+", "", text, flags=re.I)
    if not reminder and re.match(rf"^(?:at {CLOCK} )?(?:monitor\b|keep an eye on |check every )", text, re.I):
        start = stamp
        start_match = re.search(rf"(?:^at | from )({CLOCK})\b", text, re.I)
        if start_match:
            start = moment(start_match[1], now)
            text = text.replace(start_match[0], "").strip()
        window = re.search(rf" (?:for (?:next )?({DURATION})|(?:till|until) ({CLOCK}))\b", text, re.I)
        if not window:
            return None
        end = (
            start + parse_duration(window[1])
            if window[1]
            else moment(window[2], datetime.fromtimestamp(start / 1000, tz))
        )
        duration = min(end - start, lim["maxMonitorDays"] * DAY_MS)
        if duration <= 0:
            return None
        text = text.replace(window[0], "")
        cadence = re.search(rf" every ({DURATION})\b", text, re.I)
        step = (
            parse_duration(cadence[1]) if cadence else max(5 * MIN_MS, math.ceil(duration / (30 * MIN_MS)) * 5 * MIN_MS)
        )
        if cadence:
            text = text.replace(cadence[0], "")
        if text.lower() in ("monitor", "monitor this"):
            text = "Monitor what we were just discussing"
        return dict(
            kind="monitor",
            at=start,
            repeat="every",
            until=start + duration,
            everyMs=max(step, math.ceil(duration / lim["maxChecksPerMonitor"])),
            task=text,
        )
    interval = re.fullmatch(rf"every ({DURATION})(?: for ({DURATION}))? (.+)", text, re.I)
    if interval:
        step = parse_duration(interval[1])
        return dict(
            kind=kind,
            at=stamp + step,
            repeat="every",
            everyMs=step,
            until=stamp + parse_duration(interval[2]) if interval[2] else None,
            task=interval[3],
        )
    rel = re.fullmatch(rf"(?:in|after) ({DURATION}) (?!of )(.+)", text, re.I)
    if rel:
        return dict(kind=kind, at=stamp + parse_duration(rel[1]), repeat="once", task=rel[2].removeprefix("to "))
    repeat = "once"
    for prefix, period in (("daily ", "daily"), ("every day ", "daily"), ("every week ", "weekly")):
        if text.lower().startswith(prefix):
            text = text[len(prefix) :]
            repeat = period
            break
    mt = re.fullmatch(rf"({TIME})[,:]? (?:to )?(.+)", text, re.I)
    if mt:
        value, task = mt.groups()
    else:
        mt = re.fullmatch(rf"(.+?) (?:later )?(?:for )?({TIME})", text, re.I)
        if not mt or not (explicit or kind == "reminder" or re.match(r"^(start|do|run|send)\b", text, re.I)):
            return None
        task, value = mt.groups()
        if "that runs at" in text.lower():
            return None
    if task.lower().startswith(("is ", "of ")) or (
        not explicit
        and kind == "task"
        and not re.match(
            r"^(?:start|do|run|send|clean|take|monitor|review|remind|check|build|test|prepare|update|report)\b",
            task,
            re.I,
        )
    ):
        return None
    if value.lower().startswith("every "):
        repeat = "weekly"
    return dict(kind=kind, at=moment(value, now), repeat=repeat, task="do this" if task == "this" else task)
