"""DnyanAI v2 FastAPI Backend Gateway (Phase 2: 89 frozen routes + static Next.js export)."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import mimetypes
import os
import re
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse

from app.api import (
    agents_routes,
    auth_routes,
    autopilot_routes,
    brain_routes,
    engines_routes,
    integrations_routes,
    media_routes,
    openai_routes,
    routing_routes,
    setup_routes,
    state_routes,
    studio_routes,
    teams_routes,
)
from app.api.deps import BackendState
from app.bridge.core import BridgeCore
from app.config import BackendConfig, ConfigStore, load_backend_config
from app.security.auth import AuthManager
from app.services.agents import AgentsService
from app.services.brain_proxy import BrainProxy
from app.services.bridge_client import BridgeClient
from app.services.integrations import AsanaService, BackupService
from app.services.providers import ProvidersService
from app.services.sysmon import SysmonService
from app.teams.service import OfficeService
from app.version import BUILD
from app.workflows import inspection_runner, review_runner

INLINE_SCRIPT_RE = re.compile(r"<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)</script>")
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".json": "application/json",
}
PUBLIC_EXEMPT_RATE = frozenset({"/api/login", "/healthz", "/api/auth-options", "/auth/github", "/auth/github/callback"})


def _csp_for_html(file_path: Path, cache: dict[str, dict[str, Any]]) -> tuple[str, str]:
    mtime = file_path.stat().st_mtime
    key = str(file_path)
    hit = cache.get(key)
    if hit and hit["mtime"] == mtime:
        return hit["html"], hit["csp"]
    html = file_path.read_text(encoding="utf-8")
    hashes = []
    for m in INLINE_SCRIPT_RE.finditer(html):
        digest = base64.b64encode(hashlib.sha256(m.group(1).encode("utf-8")).digest()).decode("ascii")
        hashes.append(f"'sha256-{digest}'")
    unique_hashes = " ".join(dict.fromkeys(hashes))
    csp = (
        "default-src 'self'; img-src 'self' data:; font-src 'self'; style-src 'self' 'unsafe-inline'; "
        f"script-src 'self' {unique_hashes}; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    )
    cache[key] = {"mtime": mtime, "html": html, "csp": csp}
    return html, csp


def create_app(
    *,
    config: BackendConfig | None = None,
    auth_manager: AuthManager | None = None,
    bridge_client: BridgeClient | None = None,
    bridge_core: BridgeCore | None = None,
    standalone_bridge: bool = False,
    setup_only: bool = False,
    brain_proxy: BrainProxy | None = None,
    agents_service: AgentsService | None = None,
    providers_service: ProvidersService | None = None,
) -> FastAPI:
    cfg = config or load_backend_config()
    store = ConfigStore(cfg)
    auth = auth_manager or AuthManager(config_dir=cfg.config_dir, state_dir=cfg.state_dir, auth_path=cfg.auth_path)
    core = bridge_core or (BridgeCore(cfg=cfg, store=store, dry_run=True) if standalone_bridge else None)
    bridge = bridge_client or BridgeClient(cfg.bridge_url, auth.token, bridge_core=core)
    brain = brain_proxy or BrainProxy(lambda: ((store.read().get("brain") or {}).get("url") or cfg.brain_url))
    agents = agents_service or AgentsService(cfg.t3_db_path)
    providers = providers_service or ProvidersService(agents, cfg.t3_db_path.parent, cfg.state_dir)

    state = BackendState(
        cfg=cfg,
        store=store,
        auth=auth,
        bridge=bridge,
        brain=brain,
        agents=agents,
        providers=providers,
        sysmon=SysmonService(),
        backup=BackupService(),
        asana=AsanaService(cfg.state_dir),
        office=OfficeService(cfg, agents),
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.backend = state
        if setup_only:
            yield
            return
        state.office.start()
        inspections = asyncio.create_task(inspection_runner.monitor(state))
        reviews = asyncio.create_task(review_runner.monitor(state))
        scheduler = asyncio.create_task(studio_routes.scheduler(state))
        monitor = asyncio.create_task(state.sysmon.monitor())
        try:
            yield
        finally:
            scheduler.cancel()
            with suppress(asyncio.CancelledError):
                await scheduler
            reviews.cancel()
            inspections.cancel()
            with suppress(asyncio.CancelledError):
                await reviews
            with suppress(asyncio.CancelledError):
                await inspections
            await state.office.stop()
            monitor.cancel()
            with suppress(asyncio.CancelledError):
                await monitor

    # No generated docs: they would show every route to anyone on the internet.
    app = FastAPI(title="dnyanai-backend", version=BUILD.version, lifespan=lifespan, openapi_url=None)
    app.state.backend = state
    app.add_middleware(GZipMiddleware, minimum_size=1024)

    @app.exception_handler(HTTPException)
    async def _http_exc_handler(_req: Request, exc: HTTPException) -> JSONResponse:
        return JSONResponse(status_code=exc.status_code, content={"error": str(exc.detail)})

    @app.middleware("http")
    async def _rate_limit_mw(request: Request, call_next):
        path = request.url.path
        if (path not in PUBLIC_EXEMPT_RATE or auth.session_user(request)) and not auth.rate_ok(request):
            return JSONResponse(status_code=429, content={"error": "too many requests, slow down"})
        return await call_next(request)

    app.state.setup_only = setup_only
    app.include_router(setup_routes.router)
    if setup_only:
        for path, method, handler in (
            ("/api/auth-options", "GET", auth_routes.auth_options),
            ("/api/login", "POST", auth_routes.api_login),
            ("/api/logout", "POST", auth_routes.api_logout),
            ("/api/me", "GET", auth_routes.api_me),
        ):
            app.add_api_route(path, handler, methods=[method])
    for r in () if setup_only else (
        auth_routes.router,
        state_routes.router,
        studio_routes.router,
        agents_routes.router,
        teams_routes.router,
        brain_routes.router,
        engines_routes.router,
        routing_routes.router,
        autopilot_routes.router,
        integrations_routes.router,
        media_routes.router,
        openai_routes.router,
    ):
        app.include_router(r)

    @app.get("/{full_path:path}")
    async def serve_static(full_path: str) -> Response:
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Unknown API route")
        # Do not serve the SPA fallback at the retired preview URL.
        if full_path == "v2ui" or full_path.startswith("v2ui/"):
            return PlainTextResponse("not found", status_code=404)
        pub_dir = cfg.web_out_dir.resolve()
        index_html = pub_dir / "index.html"
        if not index_html.is_file():
            return PlainTextResponse(
                "Dashboard UI is not built yet. Run: cd ~/apps/dnyanai/admin/web && npm ci && npm run build",
                status_code=503,
            )
        rel = "index.html" if not full_path or full_path == "/" else full_path.lstrip("/")
        candidate = (pub_dir / rel).resolve()
        if not candidate.suffix and not candidate.is_file():
            candidate = index_html
        if pub_dir not in candidate.parents and candidate != index_html:
            return PlainTextResponse("not found", status_code=404)
        if not candidate.is_file():
            return PlainTextResponse("not found", status_code=404)

        ext = candidate.suffix.lower()
        ctype = MIME_TYPES.get(ext) or mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
        headers = {
            "cache-control": "public, max-age=31536000, immutable" if rel.startswith("_next/static/") else "no-cache",
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "referrer-policy": "no-referrer",
        }
        if ext == ".html":
            html, csp = _csp_for_html(candidate, state.csp_cache)
            return Response(content=html, media_type=ctype, headers={**headers, "content-security-policy": csp})
        return Response(
            content=candidate.read_bytes(),
            media_type=ctype,
            headers={**headers, "content-security-policy": "default-src 'none'; frame-ancestors 'none'"},
        )

    return app


app = create_app(
    setup_only=os.environ.get("DNYANAI_SETUP_ONLY") == "1",
    standalone_bridge=os.environ.get("DNYANAI_STANDALONE_BRIDGE", "").lower() in ("1", "true", "yes"),
)
