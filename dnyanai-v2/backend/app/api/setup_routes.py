"""Small, authenticated configuration surface shared with the first-run dashboard."""
import hashlib
import json
import shutil
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app.api.deps import BackendState, get_state, require_auth
from app.config import expand_path

router = APIRouter(dependencies=[Depends(require_auth)])


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    revision: str
    defaultProject: str = Field(min_length=1)
    path: str = Field(min_length=1, max_length=4096)
    triggerWords: list[str] = Field(min_length=1, max_length=32)
    timeZone: str = Field(min_length=1, max_length=100)
    maxConcurrent: int = Field(ge=1, le=20)


def revision(config):
    return hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()


@router.get("/api/setup")
async def settings(st: BackendState = Depends(get_state)):
    cfg = st.store.read()
    if not cfg.get("projects") or not cfg.get("triggerWords"):
        raise HTTPException(409, "Run ./start init to initialize a project first")
    projects = {name: p["path"] for name, p in cfg["projects"].items()}
    return JSONResponse({
        "revision": revision(cfg), "projects": projects,
        "defaultProject": cfg.get("defaultProject") or next(iter(projects)),
        "triggerWords": cfg["triggerWords"], "timeZone": cfg.get("timeZone") or "Asia/Kolkata",
        "maxConcurrent": cfg.get("maxConcurrent") or 3,
        "tools": {name: bool(shutil.which(name)) for name in ("t3", "wacli", "docker", "rclone")},
    }, headers={"Cache-Control": "private, no-store"})


@router.put("/api/setup")
async def update(body: Settings, request: Request, st: BackendState = Depends(get_state)):
    cfg = st.store.read()
    if revision(cfg) != body.revision:
        raise HTTPException(409, "Configuration changed. Reload before saving.")
    if body.defaultProject not in cfg["projects"]:
        raise HTTPException(400, "Select an existing project")
    path = Path(expand_path(body.path))
    if not path.is_absolute() or not path.is_dir():
        raise HTTPException(400, "Choose an existing absolute project directory on this server")
    projects = dict(cfg["projects"])
    projects[body.defaultProject] = {**projects[body.defaultProject], "path": body.path}
    changes = body.model_dump(exclude={"path", "revision"})
    try:
        st.store.save({**cfg, **changes, "projects": projects}, expected=cfg)
    except FileExistsError as exc:
        raise HTTPException(409, "Configuration changed. Reload before saving.") from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    st.auth.audit(request, "setup.save")
    return {"ok": True}
