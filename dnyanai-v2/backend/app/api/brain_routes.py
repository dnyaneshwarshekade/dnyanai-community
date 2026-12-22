"""Dnyanbrain proxy routes (/api/brain/*)."""

from __future__ import annotations

import json
import re
from typing import Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app.api.deps import BackendState, get_state, require_auth
from app.security.redact import redact
from app.services.brain_proxy import brain_mem

router = APIRouter(dependencies=[Depends(require_auth)])
BRAIN_ID_RE = re.compile(r"^[\w:.-]{1,160}$")
JID_RE = re.compile(r"^[\w@.:-]{5,80}$")


def _check_brain_id(val: Any) -> str:
    s = str(val or "")
    if not BRAIN_ID_RE.fullmatch(s):
        raise HTTPException(status_code=400, detail="bad id")
    return s


@router.get("/api/brain/health")
async def get_brain_health(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    mode = (st.store.read().get("brain") or {}).get("mode") or "off"
    try:
        _, j = await st.brain.fetch("/health", timeout=4.0)
        stats = j.get("stats") or {}
        try:
            last_ingest = json.loads(stats.get("last_ingest") or "{}")
        except Exception:
            last_ingest = {}
        return {
            "ok": bool(j.get("ok")),
            "bridgeMode": mode,
            "brainMode": j.get("mode"),
            "commit": j.get("commit"),
            "ragV2": bool(j.get("ragV2")),
            "qaEnabled": bool(j.get("qaEnabled")),
            "unified": bool(j.get("unified")),
            "memories": j.get("memories"),
            "lastIngestAt": stats.get("last_ingest_at"),
            "sources": [
                {
                    "name": name,
                    "added": v if isinstance(v, (int, float)) else None,
                    "error": redact(v)[:300] if isinstance(v, str) else None,
                }
                for name, v in last_ingest.items()
            ],
            "memoriesWritten": int(stats.get("memories_written") or 0),
            "recalls": int(stats.get("shadow_requests") or 0),
            "recallsWithHits": int(stats.get("shadow_with_memories") or 0),
            "llm": j.get("llm"),
            "retrieval": j.get("retrieval") or {},
            "retrievals": int(stats.get("retrievals", 0)),
            "emptyRetrievals": int(stats.get("empty_retrievals", 0)),
        }
    except Exception as exc:
        return {"ok": False, "bridgeMode": mode, "error": str(getattr(exc, "detail", exc))}


@router.get("/api/brain/map")
async def get_brain_map(
    version: str | None = Query(default=None), st: BackendState = Depends(get_state)
) -> JSONResponse:
    q = f"?version={quote(version[:80])}" if version else ""
    status, j = await st.brain.fetch(f"/map{q}", timeout=20.0)
    if status == 202 or j.get("unchanged"):
        return JSONResponse(status_code=202 if status == 202 else 200, content=j)
    nodes = j.get("nodes") or {}
    nodes["title"] = [redact(str(t)) for t in (nodes.get("title") or [])]
    j["topics"] = [
        {**t, "words": [redact(str(w)) for w in (t.get("words") or [])], "label": redact(str(t.get("label") or ""))}
        for t in (j.get("topics") or [])
    ]
    return JSONResponse(status_code=200, content=j)


@router.get("/api/brain/memory")
async def get_brain_memory(id: str = Query(default=""), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    mid = _check_brain_id(id)
    _, j = await st.brain.fetch(f"/memory?id={quote(mid)}")
    return {
        **brain_mem(j),
        "revision": j.get("revision"),
        "pending": j.get("pending"),
        "passages": j.get("passages"),
        "chat": str(j.get("chat") or "")[:80],
        "text": redact(str(j.get("text") or ""))[:8000],
    }


@router.get("/api/brain/recalls")
async def get_brain_recalls(n: int = Query(default=20), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    cnt = max(1, min(int(n or 20), 100))
    _, j = await st.brain.fetch(f"/shadow?n={cnt}")
    items = j if isinstance(j, list) else []
    return {
        "recalls": [
            {
                "id": str(r.get("id")),
                "at": r.get("at"),
                "who": redact(str(r.get("who") or ""))[:80],
                "project": r.get("project") or "",
                "mode": r.get("mode") or "",
                "task": redact(str(r.get("task") or ""))[:500],
                "brief": redact(str(r.get("brief") or ""))[:4000],
                "memories": [brain_mem(m) for m in (r.get("memories") or [])],
            }
            for r in items
        ]
    }


@router.post("/api/brain/recall")
async def post_brain_recall(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    text = str(body.get("text") or "").strip()[:500]
    if len(text) < 3:
        raise HTTPException(status_code=400, detail="type at least 3 characters")
    proj = body.get("project") if (body.get("project") and re.fullmatch(r"[\w-]{1,40}", str(body["project"]))) else None
    k = max(1, min(int(body.get("k") or 8), 20))
    _, j = await st.brain.fetch("/recall", method="POST", body={"text": text, "project": proj, "k": k, "owner": True})
    return {
        "memories": [brain_mem(m) for m in (j.get("memories") or [])],
        "brief": redact(str(j.get("brief") or ""))[:4000],
    }


class BrainQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    question: str = Field(min_length=3, max_length=500)


@router.post("/api/brain/ask")
async def ask_brain(body: BrainQuestion, st: BackendState = Depends(get_state)) -> JSONResponse:
    project = st.store.read().get("defaultProject")
    if not project or project == "none":
        raise HTTPException(403, "Default project required")
    _, data = await st.brain.fetch(
        "/qa", method="POST", timeout=60.0,
        body={"question": body.question, "principal": "me", "project": project, "unified": True},
    )
    # Unified evidence includes private citations, not public map node IDs.
    result = {key: data.get(key) for key in ("ok", "lane", "reason", "answer", "cached")}
    result["sources"] = [
        {key: source.get(key) for key in ("citation", "kind", "confidence", "label")}
        for source in data.get("memories") or []
    ]
    return JSONResponse(content=st.brain.redact_deep(result), headers={"Cache-Control": "private, no-store"})


class GroupRead(BaseModel):
    model_config = ConfigDict(extra="forbid")
    team: str = Field(default="", max_length=48)
    query: str = Field(default="", max_length=300)
    category: Literal["recent", "replies", "answers", "fixes", "decisions", "corrections", "discussions"] = "recent"
    page: int = Field(default=1, ge=1, le=9999)
    refresh: bool = False


@router.post("/api/brain/group-history")
async def read_groups(body: GroupRead, st: BackendState = Depends(get_state)) -> JSONResponse:
    # Session auth admits the pinned GitHub owner or a local admin token only.
    project = st.store.read().get("defaultProject")
    if not project:
        raise HTTPException(403, "Default project required")
    _, data = await st.brain.fetch(
        "/group-history", method="POST", timeout=45 if body.refresh else 10,
        body={**body.model_dump(), "principal": "me", "project": project},
    )
    return JSONResponse(content=st.brain.redact_deep(data), headers={"Cache-Control": "private, no-store"})


@router.get("/api/brain/night")
async def get_brain_night(st: BackendState = Depends(get_state)) -> Any:
    _, j = await st.brain.fetch("/night", timeout=20.0)
    return st.brain.redact_deep(j)


@router.get("/api/brain/profiles")
async def get_brain_profiles(st: BackendState = Depends(get_state)) -> Any:
    _, j = await st.brain.fetch("/profiles", timeout=20.0)
    return st.brain.redact_deep(j)


@router.post("/api/brain/night/run")
async def post_brain_night_run(request: Request, st: BackendState = Depends(get_state)) -> dict[str, bool]:
    await st.brain.fetch("/night/run", method="POST", body={})
    st.auth.audit(request, "brain.night.run")
    return {"ok": True}


@router.post("/api/brain/night/chats")
async def post_brain_night_chats(request: Request, st: BackendState = Depends(get_state)) -> dict[str, bool]:
    body = await request.json()
    jid = str(body.get("jid") or "")
    if not JID_RE.fullmatch(jid) or not isinstance(body.get("on"), bool):
        raise HTTPException(status_code=400, detail="bad request")
    await st.brain.fetch("/night/chats", method="POST", body={"jid": jid, "on": body["on"]})
    st.auth.audit(request, "brain.night.chat", {"jid": jid, "on": body["on"]})
    return {"ok": True}


@router.post("/api/brain/forget")
async def post_brain_forget(request: Request, st: BackendState = Depends(get_state)) -> dict[str, bool]:
    body = await request.json()
    mid = _check_brain_id(body.get("id"))
    await st.brain.fetch("/forget", method="POST", body={"id": mid, "revision": body.get("revision")})
    st.auth.audit(request, "brain.forget", {"id": mid})
    return {"ok": True}


@router.post("/api/brain/edit")
async def post_brain_edit(request: Request, st: BackendState = Depends(get_state)) -> dict[str, bool]:
    body = await request.json()
    mid = _check_brain_id(body.get("id"))
    text = str(body.get("text") or "").strip()[:4000]
    if len(text) < 10:
        raise HTTPException(status_code=400, detail="the memory needs at least 10 characters")
    await st.brain.fetch(
        "/edit", method="POST", body={"id": mid, "text": text, "revision": body.get("revision")}, timeout=20.0
    )
    st.auth.audit(request, "brain.edit", {"id": mid})
    return {"ok": True}


@router.post("/api/brain/restore")
async def post_brain_restore(request: Request, st: BackendState = Depends(get_state)) -> dict[str, bool]:
    body = await request.json()
    mid = _check_brain_id(body.get("id"))
    await st.brain.fetch("/restore", method="POST", body={"id": mid})
    st.auth.audit(request, "brain.restore", {"id": mid})
    return {"ok": True}


@router.get("/api/brain/citation")
async def citation(id: str, st: BackendState = Depends(get_state)):
    _, data = await st.brain.fetch("/citation?id=" + quote(_check_brain_id(id)))
    return st.brain.redact_deep(data)


@router.post("/api/brain/review")
async def review_memory(request: Request, st: BackendState = Depends(get_state)):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "bad review")
    _, data = await st.brain.fetch("/review", method="POST", body=body)
    return st.brain.redact_deep(data)
