"""Agents observability routes (read-only over T3 statev2.sqlite)."""
from __future__ import annotations

import asyncio
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response

from app.api.deps import BackendState, get_state, require_auth
from app.services.target_history import RANGES, target_card

router = APIRouter(dependencies=[Depends(require_auth)])


@router.get("/api/agents")
async def get_agents(
    window: str = Query(default="live"),
    helpers: str = Query(default="0"),
    st: BackendState = Depends(get_state),
) -> dict[str, object]:
    return st.agents.snapshot(window=window, helpers=(helpers == "1"))


@router.get("/api/agents/replay")
async def get_agents_replay(
    window: str = Query(default="6h"),
    helpers: str = Query(default="0"),
    st: BackendState = Depends(get_state),
) -> dict[str, object]:
    return st.agents.replay(window=window, helpers=(helpers == "1"))


@router.get("/api/agents/thread")
async def get_agents_thread(id: str = Query(default=""), st: BackendState = Depends(get_state)) -> dict[str, object]:
    try:
        return st.agents.timeline(id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/api/agents/item")
async def get_agents_item(
    request: Request,
    id: str = Query(default=""),
    reveal: str = Query(default="0"),
    st: BackendState = Depends(get_state),
) -> dict[str, object]:
    try:
        d = st.agents.detail(id, reveal=(reveal == "1"))
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    if reveal == "1" and d.get("sensitive"):
        host = urlparse(str(d.get("url") or "")).hostname or ""
        st.auth.audit(request, "agents.item.reveal", {"id": id[-80:], "host": host})
    return d


@router.get("/api/agents/target")
async def get_agents_target(
    id: str = Query(default=""),
    window: str = Query(default="live"),
    helpers: str = Query(default="0"),
    limit: int = Query(default=40),
    range: str = Query(default="window"),
    st: BackendState = Depends(get_state),
) -> dict[str, object]:
    if range not in RANGES:
        raise HTTPException(status_code=400, detail="range must be window, 7d or 30d")
    try:
        # A history read may wait on a Team Office sync. Keep it off the event loop.
        return await asyncio.to_thread(
            target_card, st.agents, getattr(st, "office", None), id,
            window=window, range_=range, helpers=(helpers == "1"), limit=limit,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/api/agents/shot")
async def get_agents_shot(
    request: Request,
    id: str = Query(default=""),
    reveal: str = Query(default="0"),
    st: BackendState = Depends(get_state),
) -> Response:
    try:
        s = st.agents.shot(id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    if s["sensitive"] and reveal != "1":
        raise HTTPException(status_code=403, detail="sensitive screenshot: reveal required")
    if s["sensitive"]:
        host = urlparse(str(s.get("url") or "")).hostname or ""
        st.auth.audit(request, "agents.shot.reveal", {"id": id[-80:], "host": host})
    return Response(
        content=s["buf"],
        media_type=s["mime"],
        headers={
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'",
        },
    )
