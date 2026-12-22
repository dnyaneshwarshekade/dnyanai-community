"""Natural-language schedule parser and job scheduler (ported from when.js + schedule.js)."""

from __future__ import annotations

import math
import re
import time
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from app.rules import limits

MIN_MS = 60_000
HOUR_MS = 60 * MIN_MS
DAY_MS = 24 * HOUR_MS
WEEK_MS = 7 * DAY_MS

WORDS_NUM = {
    "a": 1,
    "an": 1,
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "ten": 10,
    "fifteen": 15,
    "twenty": 20,
    "thirty": 30,
}
UNIT_MS = {"m": MIN_MS, "h": HOUR_MS, "d": DAY_MS, "w": WEEK_MS}
PERIOD_MS = {"once": 0, "daily": DAY_MS, "weekly": WEEK_MS}


def parse_duration(text: str) -> int:
    s = str(text or "").strip().lower()
    if re.fullmatch(r"half\s+(?:an?\s+)?hour", s):
        return 30 * MIN_MS
    ms = 0.0
    for m in re.finditer(
        r"(\d+(?:\.\d+)?|\b(?:an?|one|two|three|four|five|six|ten|fifteen|twenty|thirty)\b)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|[mhdw])(?![a-z])",
        s,
    ):
        val = WORDS_NUM.get(m.group(1))
        if val is None:
            val = float(m.group(1))
        ms += val * UNIT_MS[m.group(2)[0]]
    return round(ms)


def parse_schedule_line(line: str, tz_name: str = "Asia/Kolkata") -> dict[str, Any] | None:
    """Parse `SCHEDULE: YYYY-MM-DD HH:MM | once|daily|weekly|every 2h | <task>`."""
    m = re.match(r"^\s*SCHEDULE:\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*\|\s*([^|]+?)\s*\|\s*(.+)$", line, re.IGNORECASE)
    if not m:
        return None
    tz = ZoneInfo(tz_name)
    dt = datetime.strptime(m.group(1).strip(), "%Y-%m-%d %H:%M").replace(tzinfo=tz)
    at_ms = int(dt.timestamp() * 1000)
    freq = m.group(2).strip().lower()
    task = m.group(3).strip()
    if freq.startswith("every "):
        every_ms = parse_duration(freq[6:])
        return {"kind": "task", "at": at_ms, "repeat": "every", "everyMs": every_ms, "task": task}
    if freq in PERIOD_MS:
        return {"kind": "task", "at": at_ms, "repeat": freq, "task": task}
    return None


def parse_monitor_line(
    line: str, *, now_ms: int | None = None, tz_name: str = "Asia/Kolkata", lim: dict[str, int] | None = None
) -> dict[str, Any] | None:
    """Parse `MONITOR: now|YYYY-MM-DD HH:MM | 2h | every 15m | <task>`."""
    m = re.match(r"^\s*MONITOR:\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(.+)$", line, re.IGNORECASE)
    if not m:
        return None
    lim = lim or limits({})
    now = int(time.time() * 1000) if now_ms is None else now_ms
    start_raw = m.group(1).strip().lower()
    if start_raw == "now":
        start_ms = now
    else:
        dt = datetime.strptime(start_raw, "%Y-%m-%d %H:%M").replace(tzinfo=ZoneInfo(tz_name))
        start_ms = int(dt.timestamp() * 1000)
    dur_ms = parse_duration(m.group(2).strip())
    every_raw = re.sub(r"^every\s+", "", m.group(3).strip(), flags=re.IGNORECASE)
    every_ms = parse_duration(every_raw)
    if not dur_ms or every_ms < lim["minIntervalMinutes"] * MIN_MS:
        return None
    dur_ms = min(dur_ms, lim["maxMonitorDays"] * DAY_MS)
    every_ms = max(every_ms, math.ceil(dur_ms / lim["maxChecksPerMonitor"]))
    return {
        "kind": "monitor",
        "at": start_ms,
        "until": start_ms + dur_ms,
        "repeat": "every",
        "everyMs": every_ms,
        "task": m.group(4).strip(),
    }


# A real date (or "now") is required, so a reply that only explains the format is left alone.
DIRECTIVE = re.compile(
    r"^[ \t*`>-]*((?:SCHEDULE:[ \t*`]*\d{4}-|MONITOR:[ \t*`]*(?:now\b|\d{4}-))[^\n]*\|[^\n]*?)[ \t*`]*$", re.I | re.M
)


def extract_directives(
    text: str, *, now_ms: int, tz_name: str = "Asia/Kolkata", lim: dict[str, int] | None = None
) -> tuple[str, list[dict[str, Any]], list[str]]:
    """Split an AI reply into its text, the jobs it asked for and the job lines that could not be read."""
    items: list[dict[str, Any]] = []
    unreadable: list[str] = []

    def take(match: re.Match[str]) -> str:
        line = re.sub(r"^(\w+:)[ \t*`]*", r"\1 ", match[1])
        try:
            item = parse_schedule_line(line, tz_name) or parse_monitor_line(
                line, now_ms=now_ms, tz_name=tz_name, lim=lim
            )
        except ValueError:
            item = None
        if item:
            items.append(item)
        else:
            unreadable.append(line)
        return ""

    rest = DIRECTIVE.sub(take, text)
    if items or unreadable:
        rest = re.sub(r"```\w*\s*```", "", rest)
        rest = re.sub(r"\n{3,}", "\n\n", rest).strip()
    return rest, items, unreadable


def check_report(
    *,
    entry: dict[str, Any],
    run: dict[str, Any],
    previous: str | None,
    paused: bool,
    runs: list[dict[str, Any]],
    body: str = "",
    tz: str = "Asia/Kolkata",
    max_fails: int = 3,
) -> str | None:
    """Decide whether a monitor check should send a WhatsApp update (first, state change, or end)."""
    if entry.get("endReason") == "cancelled":
        return None
    sid = entry["id"]
    text = body or run.get("summary") or ""
    if paused:
        return f"⚠️ Monitor #{sid} is paused: {max_fails} checks in a row failed.\n{run.get('summary') or ''}\n*dnyan resume monitor {sid}* tries again."
    done = [r for r in runs if r.get("status") == "completed"]
    problems = sum(1 for r in done if r.get("verdict") == "problem")
    totals = f"{len(done)} check{'' if len(done) == 1 else 's'}, {f'{problems} with a problem' if problems else 'no problems'}"
    if run.get("status") == "failed":
        return (
            f"⚠️ Monitor #{sid} ended, but the last check failed ({totals}).\n{run.get('summary') or ''}"
            if run.get("final")
            else None
        )
    v = run.get("verdict")
    if v == "done":
        return f"✅ Monitor #{sid} finished early – what you were waiting for happened ({totals}).\n\n{text}"
    if run.get("final"):
        return f"{'⚠️' if v == 'problem' else '✅'} Monitor #{sid} finished ({totals}).\n\n{text}"
    if v == "problem" and previous != "problem":
        return f"⚠️ Monitor #{sid} – problem:\n\n{text}"
    if v == "ok" and previous == "problem":
        return f"✅ Monitor #{sid} – back to normal:\n\n{text}"
    if v in ("changed", "unknown"):
        return f"🔎 Monitor #{sid} – {'something changed' if v == 'changed' else 'update'}:\n\n{text}"
    if run.get("check") == 1:
        next_clk = datetime.fromtimestamp(entry["at"] / 1000.0, tz=ZoneInfo(tz)).strftime("%H:%M")
        until_clk = datetime.fromtimestamp(entry["until"] / 1000.0, tz=ZoneInfo(tz)).strftime("%H:%M")
        return f"🔎 Monitor #{sid} – first check:\n\n{text}\n\nNext check {next_clk}, until {until_clk}. I'll only message if something changes."
    return None


class BridgeScheduler:
    """In-memory + state-dict scheduler matching schedule.js contracts."""

    def __init__(self, state: dict[str, Any], *, now_fn: Any = None, limits_fn: Any = None) -> None:
        self.state = state
        self.limits = limits_fn or (lambda: limits({}))
        self.now_fn = now_fn or (lambda: int(time.time() * 1000))
        self.state.setdefault("schedules", [])
        self.state.setdefault("scheduleSeq", 0)
        self.state.setdefault("scheduleRuns", [])
        self.state.setdefault("scheduleDone", [])

    def add(self, item: dict[str, Any], origin: dict[str, Any]) -> dict[str, Any]:
        task = str(item.get("task") or "").strip()
        if not task:
            return {"error": "there is no task to run"}
        from app.workflows.task_graph import SECRET_TOKEN_RE

        if SECRET_TOKEN_RE.search(task):
            return {"error": "Credentials cannot be scheduled"}
        lim = self.limits()
        active = [e for e in self.state["schedules"] if e.get("chat") == origin.get("chat")]
        if len(active) >= lim["maxPerChat"]:
            return {"error": f"Maximum {lim['maxPerChat']} schedules per chat"}
        if item.get("kind") == "monitor" and (
            not item.get("until") or sum(e.get("kind") == "monitor" for e in active) >= lim["maxMonitorsPerChat"]
        ):
            return {
                "error": f"A monitor requires an end time and at most {lim['maxMonitorsPerChat']} monitors per chat"
            }
        now = self.now_fn()
        at = int(item.get("at") or 0)
        if at > now + lim["maxDaysAhead"] * DAY_MS or (item.get("until") and item["until"] <= at):
            return {"error": "Invalid schedule window"}
        if at < now - 2 * MIN_MS:
            return {"error": "that time has already passed"}
        repeat = item.get("repeat") or "once"
        if repeat == "every":
            every_ms = int(item.get("everyMs") or 0)
            if every_ms < lim["minOpenEndedIntervalMinutes"] * MIN_MS and not item.get("until"):
                return {"error": "Fast repeats require an end time"}
            if every_ms < lim["minIntervalMinutes"] * MIN_MS:
                return {"error": f"the shortest interval is {lim['minIntervalMinutes']} minutes"}
        elif repeat not in PERIOD_MS:
            return {"error": "invalid repeat interval"}
        self.state["scheduleSeq"] = int(self.state["scheduleSeq"]) + 1
        entry = {
            "id": str(self.state["scheduleSeq"]),
            "kind": item.get("kind") or "task",
            "at": at,
            "startAt": at,
            "repeat": repeat,
            "task": task,
            **({"everyMs": item["everyMs"]} if item.get("everyMs") else {}),
            **({"until": item["until"]} if item.get("until") else {}),
            **origin,
            "createdAt": now,
            "checks": 0,
            "fails": 0,
        }
        self.state["schedules"].append(entry)
        return {"entry": entry}

    def due_entries(self) -> list[dict[str, Any]]:
        now = self.now_fn()
        return [e for e in self.state["schedules"] if not e.get("paused") and int(e["at"]) <= now]

    def advance(self, entry: dict[str, Any]) -> None:
        now = self.now_fn()
        if entry["repeat"] == "once":
            self.archive(entry, "completed")
            return
        step = int(entry.get("everyMs") or 0) if entry["repeat"] == "every" else PERIOD_MS[entry["repeat"]]
        if step <= 0:
            raise ValueError("Schedule interval must be positive")
        at = int(entry["at"])
        nxt = at + max(1, (now - at) // step + 1) * step
        if entry.get("kind") == "monitor" and entry.get("until") and at < entry["until"]:
            entry["at"] = min(nxt, entry["until"])
        elif entry.get("until") and nxt > int(entry["until"]):
            self.archive(entry, "window-ended")
        else:
            entry["at"] = nxt

    def archive(self, entry: dict[str, Any], reason: str) -> None:
        self.state["schedules"] = [e for e in self.state["schedules"] if e is not entry]
        entry["endReason"] = reason
        self.state["scheduleDone"].append({**entry, "endedAt": self.now_fn(), "endReason": reason})
        self.state["scheduleDone"] = self.state["scheduleDone"][-60:]

    def snapshot(self) -> dict[str, Any]:
        return {
            "schedules": list(self.state["schedules"]),
            "runs": list(self.state["scheduleRuns"][-50:]),
            "done": list(self.state["scheduleDone"][-30:]),
        }


def next_daily_dt(hour: int, minute: int, tz_name: str = "Asia/Kolkata") -> datetime:
    tz = ZoneInfo(tz_name)
    now = datetime.now(tz)
    target = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if target <= now:
        target += timedelta(days=1)
    return target
