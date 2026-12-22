"""Resume observation after a bridge restart without resubmitting a task."""

import json
import sqlite3
import time
from contextlib import closing
from datetime import datetime

from app.bridge.quota_report import IST
from app.runners.t3_watch import TERMINAL
from app.security.auth import atomic_write
from app.services.quota_monitor import Preferences
from app.services.quotas import read


def track(root, key, thread, run):
    path = root / "observers" / (key + ".json")
    atomic_write(path, json.dumps(dict(thread=thread, run=run, at=int(time.time() * 1000))))


def recovered(cfg, active):
    result = {}
    paths = list((cfg.state_dir / "observers").glob("*.json"))
    if not paths or not cfg.t3_db_path.exists():
        return result
    with closing(sqlite3.connect(cfg.t3_db_path.as_uri() + "?mode=ro", uri=True, timeout=0.2)) as db:
        for path in paths:
            if path.stem in active:
                continue
            info = read(path)
            row = db.execute(
                "SELECT status FROM orchestration_v2_projection_runs WHERE thread_id=? AND run_id=?",
                (info.get("thread"), info.get("run")),
            ).fetchone()
            status = row[0] if row else "unknown"
            if status not in TERMINAL and time.time() * 1000 - info.get("at", 0) > 86400000:
                status = "unconfirmed"
            result[path.stem] = status
    return result


async def reconcile(core):
    prefs = Preferences.load(core.cfg.state_dir)
    if prefs.enabled and prefs.operations and prefs.silent(datetime.now(IST).hour):
        return
    can_notify = prefs.enabled and prefs.operations
    owner = core.assessments.verified_owner() if can_notify else None
    for key, job in list(core._active.items()):
        last = job.get("lastProgress") or job["since"]
        if owner and time.time() * 1000 - last > prefs.stallMinutes * 60000 and not job.get("waitingForAnswer"):
            notice = f"stalled:{key}"
            if not core.journal.status(notice):
                await core.deliver(
                    notice,
                    owner,
                    f"⏳ Task {key} · No observed update for {prefs.stallMinutes} minutes. Check Live before retrying.",
                )
    for key, status in recovered(core.cfg, core._active).items():
        if status not in TERMINAL and status != "unconfirmed":
            continue
        if can_notify and not owner:
            continue
        outcomes = core.cfg.state_dir / "observer-results.json"
        previous = read(outcomes)
        previous[key] = status
        atomic_write(outcomes, json.dumps(dict(list(previous.items())[-200:])))
        if owner:
            await core.deliver(
                f"recovered:{key}",
                owner,
                f"Task {key} · Reconnected to T3 · {status}. Review the thread for the result. No replay was requested.",
            )
        (core.cfg.state_dir / "observers" / (key + ".json")).unlink(missing_ok=True)


async def switch_notice(core, key, attempts):
    prefs = Preferences.load(core.cfg.state_dir)
    if not prefs.enabled or not prefs.operations or prefs.silent(datetime.now(IST).hour):
        return
    owner = core.assessments.verified_owner()
    if owner:
        providers = read(core.cfg.state_dir / "quotas.json").get("providers", {})
        names = [providers.get(name, {}).get("displayName") or name for name in attempts]
        await core.deliver(f"switch:{key}", owner, f"Task {key} · Provider failure · Attempts: " + " → ".join(names))
