"""Bridge control, autopilot, schedules, and cooldown routes."""
from __future__ import annotations

import asyncio
import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from app.api.deps import BackendState, get_state, require_auth
from app.services.dashboard_schedules import t3_schedules

router = APIRouter(dependencies=[Depends(require_auth)])


@router.post("/api/stop")
async def post_stop(request: Request, st: BackendState = Depends(get_state)) -> Any:
    body = await request.json()
    st.auth.audit(request, "stop", {"chat": body.get("chat")})
    return await st.bridge.request("/admin/stop", method="POST", body={"chat": body.get("chat")})


@router.get("/api/autopilot")
async def get_autopilot(st: BackendState = Depends(get_state)) -> Any:
    return await st.bridge.request("/admin/autopilot")


@router.get("/api/autopilot/assessments")
async def group_assessments(response: Response, st: BackendState = Depends(get_state)) -> Any:
    response.headers["Cache-Control"] = "private, no-store"
    return await st.bridge.request("/admin/autopilot/assessments")


@router.get("/api/schedules")
async def get_schedules(response: Response, st: BackendState = Depends(get_state)) -> Any:
    response.headers["Cache-Control"] = "private, no-store"
    unavailable = []
    try:
        snapshot = dict(await st.bridge.request("/admin/schedules"))
    except HTTPException:
        unavailable.append("DnyanAI Bridge")
        snapshot = {}
    try:
        t3 = await asyncio.to_thread(t3_schedules, st.cfg.t3_db_path)
    except (sqlite3.Error, OSError):
        unavailable.append("T3 Code")
        t3 = {}
    if len(unavailable) == 2:
        raise HTTPException(503, "Both schedulers are unavailable")
    for key, field in (("active", "at"), ("runs", "dueAt"), ("done", "endedAt")):
        jobs = [{**job, "scheduler": "bridge"} for job in snapshot.get(key, [])]
        jobs.extend(t3.get(key, []))
        jobs.sort(key=lambda job: job.get(field) or (float("inf") if key == "active" else 0), reverse=key != "active")
        snapshot[key] = jobs
    return {**snapshot, "schedules": snapshot["active"], "unavailable": unavailable}


@router.post("/api/schedules/action")
async def post_schedules_action(request: Request, st: BackendState = Depends(get_state)) -> Any:
    body = await request.json()
    sid = str(body.get("id") or "")
    if sid.startswith("t3:"):
        raise HTTPException(400, "Manage T3 schedules in T3 Code")
    action = str(body.get("action") or "")
    st.auth.audit(request, f"schedule.{action[:20]}", {"id": sid[:12]})
    return await st.bridge.request("/admin/schedules/action", method="POST", body={"id": sid, "action": action})


@router.post("/api/autopilot/run")
async def post_autopilot_run(request: Request, st: BackendState = Depends(get_state)) -> Any:
    st.auth.audit(request, "autopilot.run")
    return await st.bridge.request("/admin/autopilot/run", method="POST", body={})


@router.post("/api/autopilot/decide")
async def post_autopilot_decide(request: Request, st: BackendState = Depends(get_state)) -> Any:
    body = await request.json()
    decision = str(body.get("decision") or "")
    st.auth.audit(request, f"autopilot.{decision}", {"id": body.get("id"), "reason": body.get("reason")})
    return await st.bridge.request(
        "/admin/autopilot/decide",
        method="POST",
        body={
            "id": body.get("id"),
            "decision": decision,
            "reason": body.get("reason"),
            "minutes": body.get("minutes"),
            "by": f"dashboard:{st.auth.session_user(request) or '?'}",
        },
    )


@router.post("/api/autopilot/pause")
async def post_autopilot_pause(request: Request, st: BackendState = Depends(get_state)) -> Any:
    body = await request.json()
    paused = bool(body.get("paused"))
    st.auth.audit(request, "autopilot.pause" if paused else "autopilot.resume")
    return await st.bridge.request("/admin/autopilot/pause", method="POST", body={"paused": paused})


@router.post("/api/autopilot/policy")
async def post_autopilot_policy(request: Request, st: BackendState = Depends(get_state)) -> Any:
    body = await request.json()
    st.auth.audit(request, "autopilot.policy", {"actionClass": body.get("actionClass"), "mode": body.get("mode")})
    return await st.bridge.request(
        "/admin/autopilot/policy",
        method="POST",
        body={
            "actionClass": body.get("actionClass"),
            "mode": body.get("mode"),
            "by": f"dashboard:{st.auth.session_user(request) or '?'}",
        },
    )


@router.post("/api/autopilot/ideas/review")
async def post_autopilot_ideas_review(request: Request, st: BackendState = Depends(get_state)) -> Any:
    st.auth.audit(request, "autopilot.ideas.review")
    return await st.bridge.request("/admin/autopilot/ideas/review", method="POST", body={})


@router.post("/api/autopilot/ideas/decide")
async def post_autopilot_ideas_decide(request: Request, st: BackendState = Depends(get_state)) -> Any:
    body = await request.json()
    decision = str(body.get("decision") or "")
    st.auth.audit(request, f"autopilot.idea.{decision}", {"id": body.get("id"), "reason": body.get("reason")})
    return await st.bridge.request(
        "/admin/autopilot/ideas/decide",
        method="POST",
        body={"id": body.get("id"), "decision": decision, "reason": body.get("reason"), "by": f"dashboard:{st.auth.session_user(request) or '?'}"},
    )


@router.post("/api/autopilot/mute")
async def post_autopilot_mute(request: Request, st: BackendState = Depends(get_state)) -> Any:
    body = await request.json()
    minutes = int(body.get("minutes") or 0)
    st.auth.audit(request, "autopilot.mute" if minutes else "autopilot.unmute", {"key": body.get("key"), "minutes": minutes})
    return await st.bridge.request("/admin/autopilot/mute", method="POST", body={"key": str(body.get("key") or ""), "minutes": minutes})


@router.post("/api/cooldowns/clear")
async def post_cooldowns_clear(request: Request, st: BackendState = Depends(get_state)) -> Any:
    body = await request.json()
    st.auth.audit(request, "cooldowns.clear", {"provider": body.get("provider") or "all"})
    return await st.bridge.request("/admin/cooldowns/clear", method="POST", body={"provider": body.get("provider")})
