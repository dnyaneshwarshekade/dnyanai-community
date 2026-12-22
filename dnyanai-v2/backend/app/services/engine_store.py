"""Small, single-owner inspection queue. Never hold a transaction across a service call."""

import json
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from app.services import learning, team_review
from app.services.execution_policy import Schedule, signature
from app.services.inspections import BUDGET, CHECKS, OBJECTIVES, compare, fingerprint
from app.services.reasoning import Goal, analyze, assessment, compile_plan, narrow
from app.workflows.dependencies import validate


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    action: Literal[
        "startForecasts",
        "stopForecasts",
        "learn",
        "forgetCase",
        "evaluate",
        "promote",
        "discardTrial",
        "rollback",
        "review",
        "stopReview",
        "handoff",
        "compose",
        "replan",
        "plan",
        "approve",
        "queue",
        "cancel",
        "repeat",
        "followup",
        "pause",
        "resume",
        "save",
        "withdraw",
    ]
    version: int = Field(ge=0)
    schedule: Schedule | None = None
    review: team_review.ReviewRequest | None = None
    focus: team_review.Key | None = None
    project: str = Field(default="", max_length=40)
    objective: str = Field(default="", max_length=100)
    goal: str = Field(default="", max_length=600)
    id: str = Field(default="", max_length=32)


def now():
    return int(time.time() * 1000)


def record(state, action, actor, run_id=""):
    state["version"] += 1
    state["events"].insert(0, {"at": now(), "action": action, "actor": actor, "id": run_id})
    del state["events"][100:]


def interrupt(state, run, actor, reason):
    for progress in run.get("progress", {}).values():
        if progress["status"] in ("pending", "running", "retrying"):
            progress.update(status="stopped", ended=now())
            progress.pop("leaseUntil", None)
            progress.pop("retryAt", None)
    run.update(status="cancelled" if reason == "cancelled" else "failed", reason=reason, ended=now())
    record(state, reason, actor, run["id"])


@contextmanager
def transaction(directory: Path):
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    path = directory / "inspections.sqlite"
    if not path.exists():
        path.touch(mode=0o600, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=1)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
        row = db.execute("SELECT body FROM control WHERE id=1").fetchone()
        state = (
            json.loads(row[0])
            if row
            else {
                "version": 0,
                "paused": False,
                "runs": [],
                "events": [],
                "baselines": [],
            }
        )
        before = state["version"]
        learning.expire(state, now(), record)
        for run in state["runs"]:
            if team_review.active(run) and now() >= run["review"]["expires"]:
                team_review.stop(run, now(), "Review expired. Request a new review to retry.", "failed")
                record(state, "review expired", "system", run["id"])
            if "schedule" not in run and run["status"] == "running" and now() - run["started"] > (BUDGET + 10) * 1000:
                interrupt(state, run, "system", "lease expired")
        yield state
        if before != state["version"]:
            db.execute("INSERT OR REPLACE INTO control VALUES(1,?)", (json.dumps(state),))


def baseline(state, run):
    return next(
        (b for b in state["baselines"] if b["project"] == run["project"] and b["objective"] == run["objective"]), None
    )


def require(condition, message="This inspection changed. Refresh and try again."):
    if not condition:
        raise HTTPException(409, message)


def followup_plan(source):
    plan = narrow(compile_plan(source["objective"]), [key for key, c in source["checks"].items() if c["attention"]])
    plan["title"] = "Recheck flagged items"
    return plan


def prepare(objective, source, retry):
    plan = followup_plan(source) if source else compile_plan(objective)
    if retry:
        plan = narrow(plan, retry["keys"])
        plan["title"] = "Team recheck" if retry.get("review") else "Recheck unresolved items"
    return plan


def validate_plan(state, run, projects):
    old = baseline(state, run)
    expected = prepare(run["objective"], None, run.get("retry"))
    if run.get("followup"):
        require(old and run["followup"] == old["id"], "Baseline changed. Cancel and create a new plan.")
        expected = prepare(run["objective"], old, run.get("retry"))
    require(
        run["project"] in projects and run["plan"] == expected,
        "Scope or plan changed. Cancel and create a new plan.",
    )
    validate(expected["steps"], CHECKS)
    return old


def apply(state, cmd, actor, projects, st=None):
    require(cmd.version == state["version"])
    runs = state["runs"]
    action = cmd.action
    require((action == "queue") == (cmd.schedule is not None), "Use scheduling options only for background approval.")
    require((action == "review") == (cmd.review is not None))
    require((action == "handoff") == (cmd.focus is not None))
    if action in learning.ACTIONS:
        require(not (cmd.goal or cmd.objective or cmd.project), "Learning uses the original inspection scope.")
        learning.apply(st, state, cmd, actor, now(), projects, record)
        record(state, action, actor, cmd.id)
        return None
    active = next((r for r in runs if r["status"] == "running"), None)
    if action in ("pause", "resume"):
        require(state["paused"] != (action == "pause"))
        state["paused"] = action == "pause"
        if state["paused"]:
            for item in runs:
                if team_review.active(item):
                    team_review.stop(item, now(), "Inspections paused.")
                    record(state, "review cancelled", actor, item["id"])
                if item["status"] in ("queued", "running"):
                    interrupt(state, item, actor, "cancelled")
        record(state, action, actor)
        return None
    if action == "withdraw":
        old = next((b for b in state["baselines"] if b["id"] == cmd.id), None)
        require(old is not None)
        state["baselines"].remove(old)
        record(state, action, actor, cmd.id)
        return None
    run = next((r for r in runs if r["id"] == cmd.id), None)
    if action not in ("plan", "followup", "compose"):
        require(run is not None)
    if action == "review":
        require(not state["paused"] and run["project"] in projects and run.get("assessment"))
        require(run["status"] in ("verified", "failed"))
        require(run.get("review", {}).get("status") in (None, "failed", "cancelled"), "Already reviewed.")
        if cmd.review.mode == "ai":
            require(not any(team_review.active(r) for r in runs), "Another AI review is active.")
        team_review.start(st, run, cmd.review, actor, now())
        record(state, cmd.review.mode + " review", actor, run["id"])
        return None
    if action == "stopReview":
        require(team_review.active(run))
        team_review.stop(run, now(), "Stopped by owner.")
        record(state, "review cancelled", actor, run["id"])
        return None
    if action in ("plan", "repeat", "followup", "compose", "replan", "handoff"):
        parent = None
        source = retry = None
        project, objective = cmd.project, cmd.objective
        if action == "plan":
            require(objective in OBJECTIVES, "Choose a known inspection.")
        if action == "compose":
            require(project in projects and len(cmd.goal.strip()) >= 2, "Select a project and describe your goal.")
            analysis = analyze(Goal(project=project, goal=cmd.goal), projects)
            require(
                any(o["objective"] == objective for o in analysis["options"]),
                "Review the goal and select an offered strategy.",
            )
        if action == "handoff":
            require(not state["paused"] and run.get("review", {}).get("status") == "ready")
            require(cmd.focus in team_review.packet(run), "Select a reviewed check.")
            parent = run
            project, objective = run["project"], run["objective"]
            retry = {"parent": run["id"], "keys": [cmd.focus], "review": run["review"]["id"]}
            # A handoff from a baseline follow-up inherits its withdrawal guard.
            if run.get("followup"):
                old = baseline(state, run)
                require(old and old["id"] == run["followup"], "Baseline changed. Create a new plan.")
                source = old
        if action == "replan":
            require(run["status"] in ("failed", "verified") and not run.get("followup"))
            project, objective = run["project"], run["objective"]
            outstanding = [c["key"] for c in run["checks"] if not c["verified"] or c["advice"]]
            require(outstanding, "No unresolved checks. Use Plan again for a full review.")
            retry = {"parent": run["id"], "keys": outstanding}
        if action == "followup":
            source = next((b for b in state["baselines"] if b["id"] == cmd.id), None)
            require(source is not None)
            project, objective = source["project"], source["objective"]
        if action == "repeat":
            require(run["status"] in ("failed", "cancelled", "verified"))
            project, objective = run["project"], run["objective"]
            retry = run.get("retry")
            if run.get("followup"):
                source = baseline(state, run)
                require(source and run["followup"] == source["id"], "Baseline changed. Review it first.")
        require(project in projects, "Choose a configured project and objective.")
        if len(runs) >= 40:
            discarded = next(
                (
                    r
                    for r in reversed(runs)
                    if r is not parent
                    and not team_review.active(r)
                    and r["status"] not in ("planned", "queued", "running")
                ),
                None,
            )
            require(discarded is not None, "Cancel an unused plan first.")
            runs.remove(discarded)
        run = {
            "id": uuid.uuid4().hex,
            "status": "planned",
            "created": now(),
            "project": project,
            "objective": objective,
            "plan": prepare(objective, source, retry),
            "retry": retry,
            "followup": source["id"] if source else None,
            "checks": [],
        }
        if parent:
            parent["review"].update(status="assigned", focus=cmd.focus, child=run["id"], decidedBy=actor, decided=now())
            record(state, f"assigned {cmd.focus}", actor, parent["id"])
        if st is not None:
            learning.bind(st, state, run)
        runs.insert(0, run)
    elif action in ("approve", "queue"):
        require(run["status"] == "planned" and not state["paused"] and (action == "queue" or not active))
        old = validate_plan(state, run, projects)
        if st is not None:
            learning.still_scoped(st, run)
        run["reference"] = old["id"] if old else None
        if action == "approve":
            run.update(status="running", started=now())
        else:
            start = now() + cmd.schedule.delayMinutes * 60000
            run.update(
                status="queued",
                schedule={
                    **cmd.schedule.model_dump(),
                    "actor": actor,
                    "readyAt": start,
                    "expires": start + cmd.schedule.budgetSeconds * 1000,
                    "sequence": state["version"] + 1,
                },
                progress={s["key"]: {"status": "pending", "attempts": 0} for s in run["plan"]["steps"]},
            )
            run["_approval"] = signature(st, run)
    elif action == "cancel":
        require(run["status"] in ("planned", "queued", "running"))
        interrupt(state, run, actor, "cancelled")
        return None
    elif action == "save":
        require(
            run["status"] == "verified"
            and run["project"] in projects
            and not run.get("followup")
            and not run.get("retry")
        )
        old = baseline(state, run)
        require(old is None, "Withdraw the previous baseline before replacing it.")
        state["baselines"].append(
            {
                "id": run["id"],
                "project": run["project"],
                "objective": run["objective"],
                "at": run["ended"],
                "title": run["plan"]["title"],
                "checks": {c["key"]: {"digest": fingerprint(c), "attention": bool(c["advice"])} for c in run["checks"]},
            }
        )
    record(state, action, actor, run["id"])
    return run if action == "approve" else None


def finish(state, run_id, checks, projects, error, st):
    run = next((r for r in state["runs"] if r["id"] == run_id), None)
    if not run or run["status"] != "running":
        return
    if error or run["project"] not in projects:
        interrupt(state, run, "system", error or "project removed")
        return
    expected = [step["key"] for step in run["plan"]["steps"]]
    if [c["key"] for c in checks] != expected:
        interrupt(state, run, "system", "incomplete inspection")
        return
    old = baseline(state, run)
    if old and old["id"] != run["reference"]:
        old = None
    if run.get("followup") and not old:
        interrupt(state, run, "system", "baseline withdrawn")
        return
    compare(checks, old)
    run["assessment"] = assessment(checks)
    passed = all(c["verified"] for c in checks)
    run.update(
        status="verified" if passed else "failed", ended=now(), checks=checks, comparedTo=old["id"] if old else None
    )
    record(state, run["status"], "system", run_id)
    learning.observe(st, state, run, record)
