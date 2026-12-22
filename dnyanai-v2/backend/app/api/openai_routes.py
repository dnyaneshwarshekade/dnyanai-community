"""OpenAI-compatible /v1/* routes for T3 clients."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Request

from app.api.deps import BackendState, get_state, require_openai_auth
from app.services.openai_compat import handle_openai_chat, handle_openai_models

router = APIRouter(dependencies=[Depends(require_openai_auth)])


@router.get("/v1/models")
async def get_v1_models(st: BackendState = Depends(get_state)) -> dict[str, object]:
    return await handle_openai_models(st.store.read(), st.providers)


@router.get("/v1/p/{provider}/models")
async def get_v1_provider_models(provider: str, st: BackendState = Depends(get_state)) -> dict[str, object]:
    return await handle_openai_models(st.store.read(), st.providers, pinned_provider=provider)


@router.post("/v1/chat/completions")
async def post_v1_chat(request: Request, st: BackendState = Depends(get_state)):
    body = await request.json()
    return await handle_openai_chat(st.store.read(), st.providers, body)


@router.post("/v1/p/{provider}/chat/completions")
async def post_v1_provider_chat(provider: str, request: Request, st: BackendState = Depends(get_state)):
    body = await request.json()
    return await handle_openai_chat(st.store.read(), st.providers, body, pinned_provider=provider)
