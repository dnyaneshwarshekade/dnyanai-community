"""State, digest, config, projects, permanent instructions, and audit routes."""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from app.api.deps import BackendState, get_state, now_ms, require_auth
from app.config import ROLES, expand_path, mask_config
from app.security.auth import atomic_write
from app.services.integrations import (
    inspect_permanent,
    pi_settings,
    service_status,
    sync_permanent,
    systemctl_user,
    write_permanent_text,
)
from app.services.sysmon import build_digest

router = APIRouter(dependencies=[Depends(require_auth)])
BAK_RE = re.compile(r"^config\.json\.bak-[\w.-]+$")


async def _services_cached(st: BackendState) -> list[dict[str, Any]]:
    if now_ms() - st.svc_cache["at"] > 5000:
        st.svc_cache = {"at": now_ms(), "data": await service_status()}
    return st.svc_cache["data"]


def _enrich_live_state(bridge_st: Any, snap: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Attach live T3 doing/model metadata to bridge runs and collect direct live T3 threads."""
    agents = [
        a
        for a in ((snap or {}).get("agents") or [])
        if isinstance(a, dict) and a.get("status") in ("working", "thinking", "asking") and not a.get("helper")
    ]
    by_tid = {a["threadId"]: a for a in agents if a.get("threadId")}
    matched_tids: set[str] = set()
    if isinstance(bridge_st, dict) and not bridge_st.get("error"):
        for item in bridge_st.get("pending") or []:
            if not isinstance(item, dict):
                continue
            tid = str(item.get("threadId") or "")
            agent = by_tid.get(tid)
            if agent is None:
                task_head = str(item.get("task") or "").strip()[:32].lower()
                proj = str(item.get("project") or "").lower()
                cands = [
                    a
                    for a in agents
                    if a["threadId"] not in matched_tids
                    and str(a.get("title") or "").lower().startswith("wa:")
                    and (not proj or str(a.get("project") or "").lower() == proj)
                    and (not task_head or task_head[:18] in str(a.get("title") or "").lower() or task_head[:18] in str((a.get("request") or {}).get("text") or "").lower())
                ]
                if len(cands) == 1:
                    agent = cands[0]
            if agent is not None:
                matched_tids.add(agent["threadId"])
                if not item.get("threadId"):
                    item["threadId"] = agent["threadId"]
                item["provider"] = item.get("provider") or agent.get("provider") or ""
                item["model"] = item.get("model") or agent.get("model") or ""
                item["doing"] = agent.get("doing")
                item["link"] = agent.get("link") or ""
                item["status"] = agent.get("status") or ""
                if agent.get("status") == "asking":
                    item["waitingForAnswer"] = True
    return [
        {
            "threadId": a["threadId"],
            "title": a.get("title") or "",
            "project": a.get("project") or "",
            "provider": a.get("provider") or "",
            "model": a.get("model") or "",
            "status": a.get("status") or "working",
            "since": a.get("runStartedAt") or a.get("updatedAt"),
            "task": (a.get("request") or {}).get("text") or a.get("title") or "",
            "doing": a.get("doing"),
            "link": a.get("link") or "",
            "waitingForAnswer": a.get("status") == "asking",
        }
        for a in agents
        if a.get("threadId") and a["threadId"] not in matched_tids
    ]


@router.get("/api/state")
async def get_state_route(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    bridge_st: Any
    try:
        bridge_st = await st.bridge.request("/admin/state")
    except Exception as exc:
        bridge_st = {"error": str(getattr(exc, "detail", exc))}
    services = await _services_cached(st)
    try:
        ap = await st.bridge.request("/admin/autopilot")
    except Exception:
        ap = None
    try:
        agents_snap = st.agents.snapshot(window="live")
    except Exception:
        agents_snap = None
    t3_active = _enrich_live_state(bridge_st, agents_snap)
    live = [f for f in ((ap or {}).get("open") or []) if not (float(f.get("mutedUntil") or 0) > now_ms())]
    return {
        "bridge": bridge_st,
        "services": services,
        "t3Active": t3_active,
        "findings": {
            "crit": sum(1 for f in live if f.get("severity") == "crit"),
            "warn": sum(1 for f in live if f.get("severity") == "warn"),
        } if ap else None,
    }


@router.get("/api/digest")
async def get_digest(hours: int = Query(default=24), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    cfg = st.store.read()
    try:
        bridge_st = await st.bridge.request("/admin/state")
    except Exception as exc:
        bridge_st = {"error": str(getattr(exc, "detail", exc))}
    try:
        ap = await st.bridge.request("/admin/autopilot")
    except Exception:
        ap = None
    sys_snap = await st.sysmon.snapshot(cfg)
    quotas = await st.providers.quotas(cfg)
    live = [f for f in ((ap or {}).get("open") or []) if not (float(f.get("mutedUntil") or 0) > now_ms())]
    h = max(1, min(int(hours or 24), 168))
    findings = {"crit": sum(1 for f in live if f.get("severity") == "crit"), "warn": sum(1 for f in live if f.get("severity") == "warn")} if ap else None
    d = build_digest(state={"bridge": bridge_st, "findings": findings}, sys=sys_snap, quotas=quotas, hours=h)
    return {**d, "send": {"enabled": False, "note": "Sending on WhatsApp is off until approved"}}


@router.get("/api/config")
async def get_config(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return {"config": mask_config(st.store.read()), "backups": st.store.backups()[:20], "roles": list(ROLES)}


@router.put("/api/config")
async def put_config(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    try:
        st.store.save(body.get("config"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    restart = body.get("restart") is not False
    st.auth.audit(request, "config.save", {"restart": bool(body.get("restart"))})
    if restart:
        await systemctl_user(["restart", "dnyanai-bridge"])
    return {"ok": True, "restarted": restart}


@router.post("/api/config/restore")
async def post_config_restore(request: Request, st: BackendState = Depends(get_state)) -> dict[str, bool]:
    body = await request.json()
    name = str(body.get("name") or "")
    if not BAK_RE.fullmatch(name):
        raise HTTPException(status_code=400, detail="bad backup name")
    bak_file = st.cfg.config_dir / name
    if not bak_file.is_file():
        raise HTTPException(status_code=404, detail="backup not found")
    cfg = json.loads(bak_file.read_text(encoding="utf-8"))
    try:
        st.store.save(cfg)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    st.auth.audit(request, "config.restore", {"name": name})
    await systemctl_user(["restart", "dnyanai-bridge"])
    return {"ok": True}


@router.get("/api/config/backup")
async def get_config_backup(name: str = "", st: BackendState = Depends(get_state)) -> dict[str, Any]:
    if not BAK_RE.fullmatch(name):
        raise HTTPException(status_code=400, detail="bad backup name")
    bak_file = st.cfg.config_dir / name
    if not bak_file.is_file():
        raise HTTPException(status_code=404, detail="backup not found")
    return {"config": mask_config(json.loads(bak_file.read_text(encoding="utf-8")))}


@router.get("/api/audit")
async def get_audit(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return {"entries": st.auth.read_audit()}


@router.get("/api/permanent-instructions")
async def get_permanent_instructions(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return inspect_permanent(st.cfg, st.store.read())


@router.put("/api/permanent-instructions")
async def put_permanent_instructions(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    cfg = st.store.read()
    if "content" in body:
        content = body["content"]
        if not isinstance(content, str) or len(content) > 200_000:
            raise HTTPException(status_code=400, detail="content must be text under 200 KB")
        if not content.strip():
            raise HTTPException(status_code=400, detail="permanent instructions cannot be empty")
        write_permanent_text(st.cfg, content)
    if isinstance(body.get("settings"), dict):
        cfg["permanentInstructions"] = pi_settings({**(cfg.get("permanentInstructions") or {}), **body["settings"]})
        st.store.save(cfg)
        cfg = st.store.read()
    snap = sync_permanent(st.cfg, cfg) if body.get("sync") is not False else inspect_permanent(st.cfg, cfg)
    st.auth.audit(request, "permanent.instructions", {"enabled": snap["settings"]["enabled"], "bytes": len(snap["text"])})
    return {"ok": True, **snap}


@router.post("/api/permanent-instructions/sync")
async def post_permanent_instructions_sync(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    snap = sync_permanent(st.cfg, st.store.read())
    st.auth.audit(request, "permanent.instructions.sync", {"targets": len(snap["targets"])})
    return {"ok": True, **snap}


@router.get("/api/projects")
async def get_projects(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    cfg = st.store.read()
    perm = inspect_permanent(st.cfg, cfg)
    routes = [r for r in cfg.get("chatRoutes") or [] if isinstance(r, dict)]
    projects_out = []
    for name, p in (cfg.get("projects") or {}).items():
        file_path: str | None = None
        content = ""
        err = None
        try:
            fp = st.store.project_file(name, p)
            file_path = str(fp)
            if fp.is_file():
                content = fp.read_text(encoding="utf-8")
        except Exception as exc:
            err = str(exc)
        projects_out.append({
            "name": name,
            "path": p.get("path"),
            "repos": p.get("repos") or [],
            "deployBranch": p.get("deployBranch"),
            "instructions": p.get("instructions") or "",
            "file": file_path,
            "content": content,
            "dir": str(Path(expand_path(p["path"])).resolve()) if p.get("path") else None,
            "model": p.get("model"),
            "groups": [r.get("nameMatch") or f"group …{str(r.get('jid')).split('@')[0][-4:]}" for r in routes if r.get("project") == name],
            "error": err,
        })
    return {"defaultProject": cfg.get("defaultProject"), "permanent": perm, "projects": projects_out}


@router.put("/api/projects/instructions")
async def put_project_instructions(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    cfg = st.store.read()
    proj_name = body.get("project")
    p = (cfg.get("projects") or {}).get(proj_name)
    if not p:
        raise HTTPException(status_code=404, detail="unknown project")
    content = body.get("content")
    if not isinstance(content, str) or len(content) > 200_000:
        raise HTTPException(status_code=400, detail="content must be text under 200 KB")
    try:
        fp = st.store.project_file(proj_name, p)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    fp.parent.mkdir(parents=True, exist_ok=True)
    if fp.is_file():
        shutil.copy2(fp, fp.with_suffix(".md.bak"))
    atomic_write(fp, content, mode=0o644)
    perm = sync_permanent(st.cfg, cfg)
    st.auth.audit(request, "project.instructions", {"project": proj_name, "bytes": len(content)})
    return {"ok": True, "file": str(fp), "permanent": perm}
