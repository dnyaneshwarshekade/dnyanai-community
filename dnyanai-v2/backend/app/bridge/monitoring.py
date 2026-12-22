"""Periodic checks and narrowly scoped, verified service recovery."""

import asyncio
import json
import re
import time
import uuid
from pathlib import Path

import httpx
from fastapi import HTTPException

from app.runners.text_only import generate_text
from app.security.redact import build_model_chain, redact
from app.services.integrations import run_cmd, service_unit
from app.workflows.autopilot_graph import run_local_sensors

ACTION = "restart_user_service"


def units(cfg):
    return {
        service_unit(x.removesuffix(".service"))
        for x in cfg.get("sensors", {}).get("userUnits", [])
        if isinstance(x, str) and re.fullmatch(r"[a-zA-Z0-9][\w.@-]*", x)
    }


async def unit_state(unit):
    return (
        await run_cmd(
            "systemctl", ["--user", "show", unit + ".service", "--property=ActiveState", "--value"], timeout_s=4
        )
    ).strip()


async def check_services(cfg):
    results = []
    for unit in sorted(units(cfg)):
        try:
            state = await unit_state(unit)
        except (HTTPException, OSError, RuntimeError):
            state = "unknown"
        if state != "active":
            row = dict(key="service:" + unit, severity="warn", summary=f"{unit} is {state}")
            if state in ("failed", "inactive") and unit not in ("dnyanai-bridge", "dnyanai-backend", "t3code"):
                row.update(unit=unit, serviceState=state)
            results.append(row)
    return results


async def public_health(cfg):
    url = cfg.get("publicHealthUrl")
    if not url or not url.startswith("https://"):
        return []
    try:
        async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
            response = await client.get(url)
            data = response.json()
            if (
                response.status_code == 200
                and isinstance(data, dict)
                and all(data.get(k) is True for k in ("ok", "bridge", "whatsapp"))
            ):
                return []
    except (httpx.HTTPError, ValueError):
        pass
    return [dict(key="public-health", severity="warn", summary="Public dashboard health probe failed")]


async def check_ci(cfg):
    results = []
    for repo in cfg.get("sensors", {}).get("githubRepos", []):
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
            continue
        try:
            data = json.loads(
                await run_cmd(
                    "gh",
                    [
                        "run",
                        "list",
                        "--repo",
                        repo,
                        "--limit",
                        "1",
                        "--status",
                        "completed",
                        "--json",
                        "conclusion,databaseId,workflowName",
                    ],
                    timeout_s=8,
                )
            )
            status = data[0]["conclusion"] if data else "no runs"
        except (OSError, HTTPException, RuntimeError, ValueError):
            status = "unavailable"
        if status != "success":
            summary = f"{repo} latest completed check: {status}"
            if status == "failure" and data and type(data[0].get("databaseId")) is int:
                run_id = data[0]["databaseId"]
                try:
                    jobs = json.loads(
                        await run_cmd("gh", ["api", f"repos/{repo}/actions/runs/{run_id}/jobs"], timeout_s=5)
                    )
                    job = next(
                        (j for j in jobs["jobs"] if j.get("conclusion") == "failure" and not j.get("steps")), None
                    )
                    if job and type(job.get("id")) is int:
                        annotations = await run_cmd(
                            "gh", ["api", f"repos/{repo}/check-runs/{job['id']}/annotations"], timeout_s=5
                        )
                        if "recent account payments" in annotations or "spending limit" in annotations:
                            summary = f"{repo} Actions blocked before start by billing or spending limit (run {run_id})"
                except (OSError, HTTPException, RuntimeError, ValueError, KeyError, TypeError):
                    pass
            results.append(dict(key="ci:" + repo, severity="warn", summary=summary))
    return results


async def resources(cfg):
    issues = await asyncio.to_thread(run_local_sensors, {"autopilot": cfg})
    try:
        mem = {
            k: int(v.split()[0])
            for k, v in (line.split(":") for line in Path("/proc/meminfo").read_text().splitlines())
        }
        used = 100 * (1 - mem["MemAvailable"] / mem["MemTotal"])
        if used >= cfg.get("sensors", {}).get("memoryWarnPct", 90):
            issues.append(dict(key="memory", severity="warn", summary=f"Memory {used:.1f}% used"))
    except (KeyError, OSError, ValueError):
        issues.append(dict(key="memory", severity="warn", summary="Memory check unavailable"))
    return issues


def proposal(ap, f, now):
    rows = ap.setdefault("proposals", {})
    if isinstance(rows, list):
        rows = ap["proposals"] = {str(p["id"]): p for p in rows}
    if any(p.get("findingKey") == f["key"] and (p.get("createdAt") or 0) >= f["firstSeen"] for p in rows.values()):
        return
    key = uuid.uuid4().hex[:12]
    row = dict(
        id=key,
        title=f["summary"],
        severity=f["severity"],
        findingKey=f["key"],
        history=[],
        createdAt=now,
        status="info",
    )
    if f.get("unit"):
        unit = f["unit"]
        row.update(
            unit=unit,
            actionClass=ACTION,
            command=f"systemctl --user restart {unit}.service",
            expect="ActiveState=active",
            status="asked",
            version=2,
        )
    rows[key] = row


async def scan(core, manual=False):
    ap = core.state["autopilot"]
    cfg = core.store.read().get("autopilot") or {}
    sn = cfg.get("sensors") or {}
    now = int(time.time() * 1000)
    if not manual and (
        not sn.get("enabled", False)
        or ap.get("paused")
        or now - (ap.get("lastRunAt") or 0) < max(15, int(sn.get("intervalSeconds") or 120)) * 1000
    ):
        return
    if core.sensor_lock.locked():
        if manual:
            raise HTTPException(409, "Sensor check already running")
        return
    async with core.sensor_lock:
        previous = {r["key"]: r for r in ap["open"] if r.get("key")}
        findings = []
        checks = {}
        for check, fn in [
            ("resources", resources),
            ("user-units", check_services),
            ("github", check_ci),
            ("public-health", public_health),
        ]:
            if check == "public-health" and not sn.get("publicHealth"):
                continue
            if check == "github" and not sn.get("githubRepos") or check == "user-units" and not units(cfg):
                continue
            started = time.monotonic()
            batch = await fn(cfg)
            checks[check] = dict(
                at=now,
                ms=round(1000 * (time.monotonic() - started)),
                ok=not batch,
                problems=len(batch),
                summary="; ".join(i["summary"] for i in batch) or "Healthy",
            )
            for f in batch:
                old = previous.pop(f["key"], {})
                if f.get("serviceState") == "failed":
                    f["failedSince"] = old.get("failedSince") or now
                f.update(
                    check=check,
                    firstSeen=old.get("firstSeen") or now,
                    count=old.get("count", 0) + 1,
                    status="open",
                    lastSeen=now,
                )
                findings.append(f)
        ap.update(open=findings, lastRunAt=now, checks=checks)
        for f in previous.values():
            ap.setdefault("resolvedV2", []).append({**f, "status": "resolved", "resolvedAt": now})
        ap["resolvedV2"] = ap.get("resolvedV2", [])[-50:]
        active = {f["key"] for f in findings}
        for p in (ap.get("proposals") or {}).values():
            if p.get("status") not in ("asked", "snoozed", "info") or not p.get("findingKey"):
                continue
            if p["findingKey"] in previous:
                p["status"] = "superseded"
            elif p["findingKey"] in active:
                if now - p.get("createdAt", now) > cfg.get("proposalTtlHours", 24) * 3600000:
                    p["status"] = "expired"
                elif p.get("status") == "snoozed" and now >= p.get("snoozeUntil", 0):
                    p["status"] = "asked" if p.get("command") else "info"
        if cfg.get("enabled") and not ap.get("paused"):
            for f in findings:
                if (ap.get("mutes") or {}).get(f["key"], 0) <= now:
                    proposal(ap, f, now)
        core.persist_state()
        if not manual:
            await recover_sync(core, ap, now)


def auto_allowed(core, unit):
    cfg = core.store.read().get("autopilot") or {}
    ap = core.state["autopilot"]
    policy = {**(cfg.get("policy") or {}), **(ap.get("policyOverrides") or {})}
    return (
        unit == "wacli-sync"
        and policy.get(ACTION) == "auto"
        and cfg.get("enabled")
        and cfg.get("sensors", {}).get("enabled")
        and not ap.get("paused")
        and not core.t3.dry_run
        and unit in units(cfg)
        and (ap.get("mutes") or {}).get("service:" + unit, 0) <= int(time.time() * 1000)
    )


async def recover_sync(core, ap, now):
    unit = "wacli-sync"
    if not auto_allowed(core, unit):
        return
    finding = next((f for f in ap["open"] if f.get("unit") == unit and f.get("key") == "service:" + unit), None)
    if not finding or finding["count"] < 2 or now - finding.get("failedSince", now) < 60000:
        return
    if now - ap.get("lastAutoSyncAt", 0) < 3600000:
        return
    row = next(
        (
            p
            for p in ap["proposals"].values()
            if p.get("findingKey") == finding["key"]
            and p.get("unit") == unit
            and p.get("status") == "asked"
            and p.get("version") == 2
            and p["createdAt"] >= finding["firstSeen"]
        ),
        None,
    )
    if not row or await unit_state(unit) != "failed":
        return
    if (
        await run_cmd(
            "systemctl", ["--user", "show", "wacli-sync.service", "--property=UnitFileState", "--value"], timeout_s=4
        )
    ).strip() != "enabled":
        return
    if not auto_allowed(core, unit):
        return
    ap["lastAutoSyncAt"] = now
    core.persist_state()
    try:
        await approve(core, {"id": row["id"], "decision": "approve", "by": "autopilot"}, automatic=True)
    except HTTPException:
        pass
    ap["events"] = [*ap.get("events", [])[-299:], dict(at=now, by="autopilot", text=f"Sync recovery: {row['status']}")]
    core.persist_state()


def authorized(core, unit):
    cfg = core.store.read().get("autopilot") or {}
    ap = core.state["autopilot"]
    policy = {**(cfg.get("policy") or {}), **(ap.get("policyOverrides") or {})}
    if (
        not cfg.get("enabled")
        or ap.get("paused")
        or policy.get(ACTION) == "never"
        or unit not in units(cfg)
        or unit in ("dnyanai-bridge", "dnyanai-backend", "t3code")
        or core.t3.dry_run
    ):
        raise HTTPException(409, "Service repair disallowed or unavailable")


async def repair(core, state):
    unit = state["unit"]
    authorized(core, unit)
    if (
        not state.get("approved")
        or state.get("actionClass") != ACTION
        or await unit_state(unit) not in ("failed", "inactive")
    ):
        raise RuntimeError("Service no longer requires repair")
    authorized(core, unit)
    if state.get("automatic") and (not auto_allowed(core, unit) or await unit_state(unit) != "failed"):
        raise RuntimeError("Automatic repair no longer eligible")
    await run_cmd("systemctl", ["--user", "restart", unit + ".service"])
    return dict(ok=True, output=f"Restarted {unit}")


async def verify(state):
    for _ in range(5):
        if await unit_state(state["unit"]) == "active":
            return dict(ok=True)
        await asyncio.sleep(1)
    raise RuntimeError("Service is not active after restart")


async def approve(core, payload, *, automatic=False):
    ap = core.state["autopilot"]
    key = str(payload.get("id"))
    row = (ap.get("proposals") or {}).get(key)
    expected = ("failed",) if payload["decision"] == "retry" else ("asked", "snoozed")
    if not row or row.get("version") != 2 or row["status"] not in expected:
        raise HTTPException(409, "This proposal is not eligible for execution")
    unit = row["unit"]
    authorized(core, unit)
    cfg = core.store.read()["autopilot"]
    if time.time() * 1000 - row["createdAt"] > cfg.get("proposalTtlHours", 24) * 3600000:
        raise HTTPException(409, "Proposal expired")
    if row.get("command") != f"systemctl --user restart {unit}.service" or row.get("findingKey") != "service:" + unit:
        raise HTTPException(409, "Proposal changed")
    row.update(status="running", by=payload.get("by"), decidedAt=int(time.time() * 1000))
    core.persist_state()
    try:
        goal = await core.goal_graph.run(
            dict(goalId=key, actionClass=ACTION, unit=unit, title=row["title"], approved=True, automatic=automatic)
        )
        ok = goal.status == "completed" and goal.state.get("verified") is True
        row.update(
            status="fixed" if ok else "failed",
            output="Verified active" if ok else "Repair not verified. Check service.",
            runId=goal.run_id,
        )
        ap.setdefault("goals", {})[key] = dict(
            id=key, title=row["title"], status=row["status"], createdAt=row["decidedAt"]
        )
    finally:
        if row["status"] == "running":
            row["status"] = "failed"
        row["history"].append(dict(at=int(time.time() * 1000), event=row["status"], by=row["by"]))
        core.persist_state()
    if not ok:
        raise HTTPException(502, row["output"])
    return {"ok": True, "msg": row["output"]}


async def review(core):
    ap = core.state["autopilot"]
    cfg = core.store.read()
    ideas = ap.setdefault("ideas", {})
    now = int(time.time() * 1000)
    deadline = time.monotonic() + 70
    for f in ap["open"][:5]:
        if any(i.get("findingKey") == f["key"] for i in ideas.values()):
            continue
        key = uuid.uuid4().hex[:12]
        reason = f["summary"]
        if not core.t3.dry_run:
            for model in build_model_chain(cfg.get("helper"), cfg.get("helperFallbacks")):
                if time.monotonic() >= deadline:
                    break
                if model["provider"] in core.t3.active_cooldowns() or model["provider"] == "freellmapi":
                    continue
                try:
                    async with asyncio.timeout(12):
                        text = await generate_text(
                            core.t3.settings_path,
                            core.t3.config_dir,
                            model,
                            "Suggest a preventive improvement in one sentence. No commands. Observation: "
                            + redact(reason),
                        )
                    if text:
                        reason = redact(text)[:500]
                        break
                except (OSError, RuntimeError, ValueError):
                    continue
        ideas[key] = dict(
            id=key,
            title="Prevent recurrence: " + f["summary"],
            category="reliability",
            rationale=reason,
            findingKey=f["key"],
            status="backlog",
            createdAt=now,
        )
    ap["lastReviewAt"] = now
    return core.autopilot_snapshot()
