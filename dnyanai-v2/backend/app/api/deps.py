"""Shared application state and FastAPI auth dependencies."""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import Any

from fastapi import HTTPException, Request

from app.config import BackendConfig, ConfigStore
from app.security.auth import AuthManager, safe_eq
from app.services.agents import AgentsService
from app.services.brain_proxy import BrainProxy
from app.services.bridge_client import BridgeClient
from app.services.integrations import AsanaService, BackupService
from app.services.providers import ProvidersService
from app.services.sysmon import SysmonService
from app.teams.service import OfficeService


@dataclass
class BackendState:
    cfg: BackendConfig
    store: ConfigStore
    auth: AuthManager
    bridge: BridgeClient
    brain: BrainProxy
    agents: AgentsService
    providers: ProvidersService
    sysmon: SysmonService
    backup: BackupService
    asana: AsanaService
    office: OfficeService
    advisor_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    media_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    healthz_cache: dict[str, Any] = field(default_factory=lambda: {"at": 0.0, "code": 503, "body": {"ok": False}})
    svc_cache: dict[str, Any] = field(default_factory=lambda: {"at": 0.0, "data": []})
    csp_cache: dict[str, dict[str, Any]] = field(default_factory=dict)


def get_state(request: Request) -> BackendState:
    return request.app.state.backend


def require_auth(request: Request) -> str:
    return get_state(request).auth.require_auth(request)


def require_openai_auth(request: Request) -> None:
    st = get_state(request)
    if st.auth.is_public(request):
        raise HTTPException(status_code=403, detail="OpenAI T3 endpoint is loopback only")
    auth_hdr = request.headers.get("authorization", "")
    tok = auth_hdr[7:].strip() if auth_hdr.startswith("Bearer ") else request.headers.get("x-api-key", "").strip()
    if not safe_eq(tok, st.auth.api_token()):
        raise HTTPException(status_code=401, detail="invalid api key")


def now_ms() -> float:
    return time.time() * 1000.0
