"""Resume approved inspection DAGs from the same SQLite row used for cancellation.

Only idempotent reads can be reclaimed. Work is claimed before I/O and checkpointed
per step. No SQLite transaction spans an await.
"""

import asyncio
import logging

from fastapi import HTTPException

from app.services import engine_store as store
from app.services import execution_policy, inspections
from app.workflows import dependencies

logger = logging.getLogger(__name__)


def permitted(st, state, run):
    if state["paused"]:
        return False
    try:
        store.validate_plan(state, run, inspections.projects(st))
        return execution_policy.authorized(st, run)
    except (HTTPException, ValueError, KeyError, TypeError, AttributeError):
        return False


def current(st, state, attempt):
    run = next((r for r in state["runs"] if r["id"] == attempt.run_id), None)
    if not run or run["status"] != "running" or not permitted(st, state, run):
        return None
    at = store.now()
    if at < run["schedule"]["expires"] and attempt.owns(run["progress"][attempt.key], at):
        return run
    return None


def checkpoint(state, run, result, status):
    key = result["key"]
    progress = run["progress"][key]
    progress.pop("leaseUntil", None)
    progress.update(status=status, ended=store.now())
    if "_proof" in result:
        run["_proof"] = result.pop("_proof")
    run["checks"].append(result)
    store.record(state, f"{key} {status}", "worker", run["id"])


def failure(state, run, key, reason, transient):
    progress = run["progress"][key]
    if transient and dependencies.retry(progress, run["schedule"], store.now(), reason):
        store.record(state, f"{key} retry scheduled", "worker", run["id"])
        return
    result = {"key": key, "verified": False, **inspections.observation(reason, "Review the source and replan.")}
    checkpoint(state, run, result, "failed")


def finalize(st, state, run):
    results = {c["key"]: c for c in run["checks"]}
    if len(results) == len(run["plan"]["steps"]):
        ordered = [results[s["key"]] for s in run["plan"]["steps"]]
        store.finish(state, run["id"], ordered, inspections.projects(st), "", st)


def claim(st):
    with store.transaction(st.cfg.state_dir) as state:
        at = store.now()
        ready = []
        active = None
        for run in state["runs"]:
            if run["status"] not in ("queued", "running"):
                continue
            if "schedule" not in run:  # A synchronous inspection owns the execution slot.
                active = run
                continue
            schedule = run["schedule"]
            if at >= schedule["expires"]:
                store.interrupt(state, run, "worker", "deadline expired")
            elif run["status"] == "running":
                active = run
            elif at >= schedule["readyAt"]:
                ready.append(run)
        if active is None and ready:
            active = min(ready, key=lambda r: (r["schedule"]["priority"] != "high", r["schedule"]["sequence"]))
        if not active or "schedule" not in active:
            return []
        run = active
        if not permitted(st, state, run):
            store.interrupt(state, run, "worker", "approval or scope changed")
            return []
        if run["status"] == "queued":
            run.update(status="running", started=at)
            store.record(state, "started", "worker", run["id"])
        attempts = []
        for step in run["plan"]["steps"]:
            key = step["key"]
            progress = run["progress"][key]
            if progress["status"] == "running" and at >= progress["leaseUntil"]:
                failure(state, run, key, "Attempt timed out or worker stopped", True)
            if progress["status"] not in ("pending", "retrying") or at < progress.get("retryAt", 0):
                continue
            results = {c["key"]: c for c in run["checks"]}
            deps = step.get("dependsOn", [])
            if any(dep not in results for dep in deps):
                continue
            blocked = next((dep for dep in deps if not results[dep]["verified"] or results[dep]["advice"]), None)
            if blocked:
                checkpoint(state, run, inspections.skipped(key, blocked), "skipped")
                continue
            attempt = dependencies.claim(run["id"], key, progress, run["schedule"], at)
            attempts.append(attempt)
            store.record(state, f"{key} attempt {attempt.number}", "worker", run["id"])
        finalize(st, state, run)
        return attempts


async def execute(st, attempt):
    def active():
        with store.transaction(st.cfg.state_dir) as state:
            return current(st, state, attempt) is not None

    with store.transaction(st.cfg.state_dir) as state:
        run = current(st, state, attempt)
        if not run:
            return
    prerequisite = None
    step = next(s for s in run["plan"]["steps"] if s["key"] == attempt.key)
    if "memory" in step.get("dependsOn", []):
        memory = next(c for c in run["checks"] if c["key"] == "memory")
        prerequisite = (memory["citations"], run.get("_proof"))
    transient = False
    result = None
    try:
        async with asyncio.timeout(max(0, attempt.until - store.now()) / 1000):
            result = await inspections.inspect(
                st,
                run["project"],
                run["objective"],
                attempt.key,
                active,
                query=run["plan"]["query"],
                background=True,
                prerequisite=prerequisite,
            )
    except (HTTPException, OSError):
        transient = True
    except Exception:
        # Provider exceptions may contain credentials or source text.
        pass
    with store.transaction(st.cfg.state_dir) as state:
        run = current(st, state, attempt)
        if not run:
            return  # Cancellation, changed scope or lease loss fences even a successful result.
        if result is None:
            failure(
                state, run, attempt.key, "Service unavailable" if transient else "Inspection interrupted", transient
            )
        else:
            checkpoint(state, run, result, "verified" if result["verified"] else "failed")
        finalize(st, state, run)


async def tick(st):
    attempts = claim(st)
    async with asyncio.TaskGroup() as group:
        for attempt in attempts:
            group.create_task(execute(st, attempt))
    return bool(attempts)


async def monitor(st):
    path = st.cfg.state_dir / "inspections.sqlite"
    while True:
        try:
            if path.exists() and await tick(st):
                continue  # Dispatch newly satisfied dependencies immediately.
        except Exception:
            logger.warning("Inspection worker could not advance. Retrying from the last checkpoint.")
        await asyncio.sleep(1)
