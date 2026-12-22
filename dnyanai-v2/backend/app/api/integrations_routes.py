"""Integrations routes: sysmon, asana, services, backup, logs."""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request

from app.api.deps import BackendState, get_state, require_auth
from app.config import UNIT_ALIASES, UNITS
from app.security.redact import redact
from app.services.integrations import (
    run_cmd,
    service_status,
    service_unit,
    systemctl_user,
)

router = APIRouter(dependencies=[Depends(require_auth)])


@router.get("/api/sysmon")
async def get_sysmon(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return await st.sysmon.snapshot(st.store.read())


@router.get("/api/sysmon/hosts")
async def get_sysmon_hosts(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return await st.sysmon.remote(st.store.read())


@router.get("/api/asana")
async def get_asana(force: str = Query(default="0"), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return await st.asana.snapshot(force=(force == "1"))


@router.get("/api/asana/handed")
async def get_asana_handed(force: str = Query(default="0"), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return await st.asana.handed(force=(force == "1"))


@router.get("/api/asana/replies")
async def get_asana_replies(force: str = Query(default="0"), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return await st.asana.replies(force=(force == "1"))


@router.get("/api/asana/task")
async def get_asana_task(
    gid: str | None = Query(default=None), st: BackendState = Depends(get_state)
) -> dict[str, Any]:
    return await st.asana.task_detail(gid)


@router.get("/api/asana/job")
async def get_asana_job(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return st.asana.job_state()


@router.post("/api/asana/triage")
async def post_asana_triage(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    st.auth.audit(request, "asana.triage")
    return await st.asana.run_triage((st.store.read().get("asana") or {}).get("model"))


@router.post("/api/asana/ask")
async def post_asana_ask(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    return await st.asana.run_ask(body.get("q"), (st.store.read().get("asana") or {}).get("model"))


@router.post("/api/asana/action")
async def post_asana_action(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    if body.get("action") == "prepare":
        payload = body.get("payload") or {}
        if not isinstance(payload, dict):
            raise HTTPException(400, "Invalid preparation request")
        gid = body.get("gid")
        if not isinstance(gid, str) or not re.fullmatch(r"[0-9]{5,25}", gid):
            raise HTTPException(400, "Invalid task ID")
        revision = payload.get("revision")
        st.auth.audit(request, "asana.prepare", {"gid": gid, "apply": revision is not None})
        try:
            return await st.bridge.request(
                "/admin/asana/prepare",
                method="POST",
                body={"gid": gid, "revision": revision, "values": payload.get("values")},
            )
        finally:
            st.asana.cache = None
    out = await st.asana.do_action(body.get("action"), body.get("gid"), body.get("payload") or {})
    if not out.get("ok"):
        raise HTTPException(503, out.get("error") or "Asana action failed")
    st.auth.audit(request, f"asana.{out['action']}", {"gid": out["gid"], "due_on": out.get("due_on")})
    return out


# ---------- Services, Backup, Logs ----------
@router.get("/api/services")
async def get_services() -> dict[str, Any]:
    return {"services": await service_status()}


@router.get("/api/backup")
async def get_backup(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return await st.backup.snapshot()


@router.post("/api/backup/run")
async def post_backup_run(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    mode = "verify" if body.get("mode") == "verify" else "run"
    st.auth.audit(request, "backup.start", {"mode": mode})
    return await st.backup.start(mode)


@router.post("/api/services/restart")
async def post_services_restart(
    request: Request, bg: BackgroundTasks, st: BackendState = Depends(get_state)
) -> dict[str, Any]:
    body = await request.json()
    unit = str(body.get("unit") or "")
    unit = UNIT_ALIASES.get(unit, unit)
    if unit not in UNITS:
        raise HTTPException(status_code=400, detail="unit not allowed")
    st.auth.audit(request, "service.restart", {"unit": unit})
    if unit == "dnyanadmin":
        bg.add_task(systemctl_user, ["restart", "dnyanadmin"])
        return {"ok": True, "selfRestart": True}
    await systemctl_user(["restart", unit])
    st.svc_cache["at"] = 0.0
    return {"ok": True}


@router.get("/api/logs")
async def get_logs(unit: str = Query(default="dnyanai-bridge"), lines: int = Query(default=200)) -> dict[str, Any]:
    unit = UNIT_ALIASES.get(unit, unit)
    if unit not in UNITS:
        raise HTTPException(status_code=400, detail="unit not allowed")
    n = max(10, min(int(lines or 200), 2000))
    try:
        out = await run_cmd(
            "journalctl",
            ["--user", "-u", service_unit(f"{unit}.service"), "-n", str(n), "-o", "short-iso", "--no-pager"],
            timeout_s=20.0,
        )
    except Exception as exc:
        out = str(exc)
    cleaned = [
        re.sub(r"^(\S+) \S+ [^\s:]+(?:\[\d+\])?: (?:\d{4}-\d\d-\d\dT[\d:.]+Z )?", r"\1 ", ln)
        for ln in redact(out).splitlines()
        if ln and not ln.startswith("-- ")
    ]
    return {"unit": unit, "lines": cleaned}
