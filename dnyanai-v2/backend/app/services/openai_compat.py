"""OpenAI-compatible /v1/* proxy backed by T3 providers (ported from admin/openai.js)."""
from __future__ import annotations

import json
import re
import secrets
import time
from pathlib import Path
from typing import Any

from fastapi.responses import JSONResponse, StreamingResponse

from app.security.redact import is_provider_error, strip_t3_links
from app.services.providers import ProvidersService

MAX_CONTEXT_MSGS = 24
MAX_MSG_CHARS = 8000


def text_of_content(c: Any) -> str:
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        parts = []
        for p in c:
            if isinstance(p, str):
                parts.append(p)
            elif isinstance(p, dict):
                parts.append(p.get("text") or ("[image]" if p.get("type") == "image_url" else ""))
        return "\n".join(x for x in parts if x)
    return "" if c is None else str(c)


def messages_to_prompt(messages: list[dict[str, Any]] | None, provider: str, model: str) -> str:
    custom_sys: list[str] = []
    turns: list[str] = []
    for msg in messages or []:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
        text = text_of_content(msg.get("content")).strip()
        if not text:
            continue
        if role in ("system", "developer"):
            tool_context = len(text) > 1500 and bool(re.search(r"tool_calls|execute_code|<tool_call>|terminal tool", text, re.IGNORECASE))
            if not tool_context:
                custom_sys.append(text[:1500])
            continue
        tag = "Assistant" if role == "assistant" else ("Tool" if role == "tool" else "User")
        clipped = text[:MAX_MSG_CHARS] + "\n…(truncated)" if len(text) > MAX_MSG_CHARS else text
        turns.append(f"[{tag}]\n{clipped}")
    recent = turns[-MAX_CONTEXT_MSGS:]
    parts = [
        f"[T3 ({provider}/{model})] Answer the final [User] request directly. "
        "You may use your own workspace tools when needed; never emit raw XML/JSON tool-call wrappers."
    ]
    if custom_sys:
        parts.append("Context instructions:\n" + "\n\n".join(custom_sys))
    parts.append("\n\n".join(recent) if recent else "[User]\nReply with OK.")
    return "\n\n".join(parts)


def resolve_model_and_provider(catalog: dict[str, Any], cfg: dict[str, Any], pinned_provider: str, requested_model: str | None) -> tuple[str, str]:
    instances = catalog.get("instances") or []
    models_map = catalog.get("models") or {}
    provider = pinned_provider or ""
    model = str(requested_model or "").strip()
    if not provider and "/" in model:
        maybe_p, rest = model.split("/", 1)
        if any(i.get("id") == maybe_p for i in instances):
            provider, model = maybe_p, rest
    if not provider:
        for inst in instances:
            if inst.get("enabled") and any(m.get("slug") == model for m in (models_map.get(inst["id"]) or [])):
                provider = inst["id"]
                break
    if not provider:
        provider = next((i["id"] for i in instances if i.get("enabled") and i.get("id") != "claudeAgent"), None) or cfg.get("provider") or "antigravity"
    if not model:
        model = ((models_map.get(provider) or [{}])[0]).get("slug") or cfg.get("model") or "gemini-4-hydrogen"
    return provider, model


async def handle_openai_models(cfg: dict[str, Any], providers: ProvidersService, pinned_provider: str | None = None) -> dict[str, Any]:
    catalog = providers.models(cfg, {"usage": [], "threads": {}, "handoffs": []})
    data: list[dict[str, Any]] = []
    if pinned_provider:
        for m in catalog["models"].get(pinned_provider, []):
            data.append({"id": m["slug"], "object": "model", "created": 1700000000, "owned_by": pinned_provider})
    else:
        seen: set[str] = set()
        for inst in catalog.get("instances") or []:
            if not inst.get("enabled"):
                continue
            for m in catalog["models"].get(inst["id"], []):
                if m["slug"] not in seen:
                    seen.add(m["slug"])
                    data.append({"id": m["slug"], "object": "model", "created": 1700000000, "owned_by": inst["id"]})
    return {"object": "list", "data": data}


async def handle_openai_chat(
    cfg: dict[str, Any],
    providers: ProvidersService,
    body: dict[str, Any],
    *,
    pinned_provider: str = "",
) -> Any:
    catalog = providers.models(cfg, {"usage": [], "threads": {}, "handoffs": []})
    provider, model = resolve_model_and_provider(catalog, cfg, pinned_provider, body.get("model"))
    if not re.fullmatch(r"[\w.-]{2,40}", provider) or not re.fullmatch(r"[\w./:-]{2,100}", model):
        return JSONResponse(status_code=400, content={"error": {"message": "invalid provider or model", "type": "invalid_request_error"}})
    proj = ((cfg.get("projects") or {}).get(cfg.get("defaultProject") or "") or {}).get("path") or str(Path.home())
    prompt = messages_to_prompt(body.get("messages"), provider, model)
    args = ["thread", "start", proj, "-", "--title", f"API client ({provider}/{model})", "--provider", provider, "--model", model, "--wait"]
    try:
        out = await providers.t3_exec(args, prompt, 180.0)
        err_msg = str((out.get("error") or {}).get("message") if isinstance(out.get("error"), dict) else (out.get("error") or ""))
        reply = strip_t3_links(out.get("reply") or "").strip()
        if out.get("status") == "failed" or (not reply and err_msg):
            msg = err_msg or reply or f"T3 {provider}/{model} failed"
            status = 429 if is_provider_error(msg) else 502
            return JSONResponse(status_code=status, content={"error": {"message": msg, "type": "rate_limit_error" if status == 429 else "server_error"}})
        cid = "chatcmpl-" + secrets.token_hex(8)
        created = int(time.time())
        content = reply or "Done."
        req_model = body.get("model") or model
        if body.get("stream"):
            async def _sse():
                base = {"id": cid, "object": "chat.completion.chunk", "created": created, "model": req_model}
                c1 = {**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": content}, "finish_reason": None}]}
                c2 = {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
                yield f"data: {json.dumps(c1)}\n\n"
                yield f"data: {json.dumps(c2)}\n\n"
                yield "data: [DONE]\n\n"

            return StreamingResponse(_sse(), media_type="text/event-stream", headers={"cache-control": "no-cache, no-store"})
        return {
            "id": cid, "object": "chat.completion", "created": created, "model": req_model,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
        }
    except Exception as exc:
        msg = str(exc) or "t3 request failed"
        status = 429 if is_provider_error(msg) else 502
        return JSONResponse(status_code=status, content={"error": {"message": msg, "type": "rate_limit_error" if status == 429 else "server_error"}})
