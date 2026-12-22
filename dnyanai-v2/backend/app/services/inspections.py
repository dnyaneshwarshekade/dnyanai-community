"""Bounded, read-only specialists and their evidence checks. No model or command execution."""

import asyncio
import hashlib
import json
import re
import time
from datetime import datetime
from typing import Any

from fastapi import HTTPException

from app.workflows import dependencies

CHECKS = {
    "memory": (
        "DnyanBrain",
        "Project",
        "Retrieve up to three matches and resolve each citation against its current source.",
    ),
    "qa": ("Engineering QA", "Project", "Check the QA switch, repository list and deployment branch twice."),
    "backup": ("Recovery", "Server", "Match backup status to run history and check for success within 36 hours."),
    "monitor": ("Operations", "Server", "Compare two Autopilot snapshots for recent checks and open findings."),
}
OBJECTIVES = {
    "knowledge": ("Find project evidence", "decisions and outstanding tasks", ["memory"]),
    "release": (
        "Review release prerequisites",
        "deployment decisions and rollback procedures",
        ["memory", "qa", "backup"],
    ),
    "operations": (
        "Review operational risks",
        "incident response and recovery procedures",
        ["memory", "monitor", "backup"],
    ),
}
BUDGET = 20


def plan_for(objective: str) -> dict:
    title, query, steps = OBJECTIVES[objective]
    return {
        "title": title,
        "query": query,
        "steps": [{"key": k, "name": CHECKS[k][0], "scope": CHECKS[k][1], "description": CHECKS[k][2]} for k in steps],
    }


def projects(st) -> list[str]:
    return sorted(p for p in st.store.read().get("projects", {}) if p != "none" and re.fullmatch(r"[\w-]{1,40}", p))


def observation(summary, advice="", *, citations=None):
    return {"summary": summary, "advice": advice, "citations": citations or []}


async def memory(st, project, query):
    status, result = await st.brain.fetch(
        "/v2/recall",
        method="POST",
        body={"text": query, "project": project, "k": 3, "owner": False},
    )
    if status in (502, 503, 504):
        raise HTTPException(status)
    rows = result["memories"]
    if status != 200 or not isinstance(rows, list) or len(rows) > 3 or result.get("reason"):
        raise ValueError
    if not rows:
        return observation("No matching sources returned", "Review the project and search terms in DnyanBrain.")
    citations = []
    sources = []
    for item in rows:
        cid = item["citation"]
        if item["project"] != project or not re.fullmatch("[0-9a-f]{32}", cid) or cid in citations:
            raise ValueError
        if not isinstance(item["id"], str) or not item["id"]:
            raise ValueError
        citations.append(cid)
        sources.append(item["id"])
    return {**observation(f"{len(citations)} source(s) found", citations=citations), "_ids": sources}


def qa(st, project):
    cfg = st.store.read()
    p = cfg["projects"][project]
    checks = {
        "QA enabled": (cfg.get("qa") or {}).get("enabled") is True,
        "repository list": isinstance(p.get("repos"), list) and bool(p["repos"]),
        "deployment branch": isinstance(p.get("deployBranch"), str) and bool(p["deployBranch"].strip()),
    }
    missing = [label for label, present in checks.items() if not present]
    if missing:
        return observation("Missing " + ", ".join(missing), "Review project settings before relying on automatic QA.")
    return observation("QA enabled, repositories and branch configured")


def backup(st):
    report = st.backup.read_status()
    if not report or report.get("state") not in ("success", "failed", "running"):
        raise ValueError
    if report["state"] != "running":
        history = st.backup.read_history(1)
        if (
            not history
            or not report.get("id")
            or any(history[0].get(k) != report.get(k) for k in ("id", "state", "finishedAt"))
        ):
            raise ValueError
    if report["state"] != "success":
        return observation(
            f"Latest backup {report['state']}", "Inspect the latest run and confirm a successful backup."
        )
    finished = datetime.fromisoformat(report["finishedAt"])
    if finished.tzinfo is None or finished.timestamp() > time.time():
        raise ValueError
    if time.time() - finished.timestamp() > 36 * 3600:
        return observation("Latest success older than 36 hours", "Check the schedule and backup log.")
    return observation("Backup reported success in the last 36 hours")


async def monitor(st):
    data = await st.bridge.request("/admin/autopilot")
    rows = data["open"]
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ValueError
    last = (data.get("lastRun") or {}).get("at")
    if type(last) not in (float, int) or not 0 <= time.time() * 1000 - last <= 3600000:
        return observation("No scan in the last hour", "Check the Autopilot sensor schedule.")
    if rows:
        return observation(f"{len(rows)} open finding(s)", "Triage open findings in Autopilot.")
    return observation("Recent scan with no open findings")


async def verify_sources(st, project, citations, active):
    ids = []
    for cid in citations:
        if not active() or not re.fullmatch("[0-9a-f]{32}", cid):
            raise ValueError
        status, row = await st.brain.fetch("/citation?id=" + cid)
        if status in (502, 503, 504):
            raise HTTPException(status)
        if status != 200 or row["project"] != project or not row["text"].strip():
            raise ValueError
        ids.append(row["id"])
    return ids


def source_proof(st, project, citations, ids):
    return st.auth.sign("inspection-citations-v1:" + json.dumps([project, citations, ids]))


async def inspect(st, project, objective, key, active=lambda: True, *, query=None, background=False, prerequisite=None):
    async def read():
        if key == "memory":
            return await memory(st, project, query if query is not None else OBJECTIVES[objective][1])
        if key == "qa":
            return qa(st, project)
        if key == "backup":
            return backup(st)
        if key == "monitor":
            return await monitor(st)
        raise ValueError

    validating = prerequisite is not None
    try:
        if validating:
            citations, proof = prerequisite
            ids = await verify_sources(st, project, citations, active)
            if not citations or source_proof(st, project, citations, ids) != proof:
                raise ValueError
            validating = False
        if not active():
            raise ValueError
        first = await read()
        if first["citations"]:
            ids = await verify_sources(st, project, first["citations"], active)
            if ids != first.pop("_ids"):
                raise ValueError
            if background:
                first["_proof"] = source_proof(st, project, first["citations"], ids)
        else:
            await asyncio.sleep(0)
            if not active() or first != await read():
                raise ValueError
        return {"key": key, "verified": True, **first}
    except (HTTPException, OSError, TimeoutError, ValueError, KeyError, TypeError, AttributeError) as exc:
        if background and (
            isinstance(exc, OSError) or isinstance(exc, HTTPException) and exc.status_code in (502, 503, 504)
        ):
            raise
        if validating:
            return {
                "key": key,
                "verified": False,
                **observation("Project evidence could not be reconfirmed", "Review current sources and replan."),
            }
        return {
            "key": key,
            "verified": False,
            **observation("Could not verify", "Check availability, scope and source freshness, then retry."),
        }


def skipped(key, dep):
    return {
        "key": key,
        "verified": False,
        "blockedBy": dep,
        **observation("Skipped", "Resolve the prerequisite first and replan."),
    }


async def execute(st, run: dict, active) -> list[dict[str, Any]]:
    steps = run["plan"]["steps"]
    dependencies.validate(steps, CHECKS)
    tasks = {}

    async def run_step(step):
        for dep in step.get("dependsOn", []):
            result = await tasks[dep]
            if not result["verified"] or result["advice"]:
                return skipped(step["key"], dep)
        if not active():
            raise ValueError("Inspection cancelled")
        return await inspect(st, run["project"], run["objective"], step["key"], active, query=run["plan"]["query"])

    async with asyncio.timeout(BUDGET):
        async with asyncio.TaskGroup() as group:
            for step in steps:
                tasks[step["key"]] = group.create_task(run_step(step))
        return [t.result() for t in tasks.values()]


def fingerprint(check):
    # Ignore rank changes. A revised evidence span produces a different citation.
    value = [check["summary"], *sorted(check["citations"])]
    return hashlib.sha256("\0".join(value).encode()).hexdigest()


def compare(checks, baseline):
    if not baseline:
        return
    for item in checks:
        old = baseline["checks"].get(item["key"])
        if not old or not item["verified"]:
            continue
        if fingerprint(item) == old["digest"]:
            item["change"] = "Unchanged"
        elif bool(item["advice"]) != old["attention"]:
            item["change"] = "New issue" if item["advice"] else "Resolved"
        else:
            item["change"] = "Changed"
