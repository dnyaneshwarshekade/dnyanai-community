"""Unified Python FastAPI Brain service (replaces brain.js + embedder.py)."""
from __future__ import annotations

import asyncio
import json
import logging
import multiprocessing
import os
import re
import secrets
import sqlite3
import time
from concurrent.futures import ProcessPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import numpy as np
import redis.asyncio as aioredis
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from fastapi import BackgroundTasks, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from . import agent
from .brain_map import build_map
from .config import BrainConfig, load_config
from .embeddings import MAX_TEXTS, EmbedderProtocol, FastEmbedder
from .evidence import resolve
from .group_history import GroupHistory, HistoryRequest
from .index import PREFIX, SHADOW, STATS, BrainStore
from .ingest import BrainIngestor
from .lifecycle import read_row
from .llm import BrainLLMRunner, resolve_brain_routes
from .night import NightService
from .owner import OwnerEdits
from .passages import MANIFEST
from .rag.semantic_cache import SemanticCache
from .review import review
from .security import clean_memory_text, exclude_from_context, redact, sha16
from .team_memory import TeamRequest, notebook
from .threadlog import ThreadLog

log = logging.getLogger("dnyanai.main")
ID_RE = re.compile(r"^[\w:.-]{1,160}$")


def _decode(v: Any) -> str:
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    return str(v) if v is not None else ""


def _build_map_worker(rows: list[dict[str, Any]], vec_bytes: bytes, dim: int, k: int) -> dict[str, Any]:
    arr = np.frombuffer(vec_bytes, dtype=np.float32)
    return build_map(rows, arr, dim, k=k)


class RecallRequest(BaseModel):
    principal: str | None = None
    chat: str | None = None
    summaries: bool = False
    owner: bool = False
    text: str = ""
    project: str | None = None
    k: int | None = None
    who: str | None = None
    quoted: dict[str, Any] | None = None
    recent: list[dict[str, Any]] | None = None
    excludeRef: str | None = None
    tokenBudget: int | None = None


class EmbedRequest(BaseModel):
    texts: list[str]


class FeedbackRequest(BaseModel):
    kind: str = "fact"
    title: str | None = None
    text: str = ""
    project: str | None = "none"
    chat: str | None = "none"
    ref: str | None = "feedback"
    who: str | None = None


class QARequest(BaseModel):
    chat: str | None = None
    principal: str | None = None
    quoted: dict | None = None
    recent: list[dict] | None = None
    question: str
    project: str | None = None
    who: str | None = None
    k: int = 5
    useCache: bool = True
    unified: bool = False


class BrainRuntime:
    """Holds initialized Brain components for lifespan & route handlers."""

    def __init__(
        self,
        *,
        cfg: BrainConfig,
        redis_client: Any,
        embedder: EmbedderProtocol,
        qa_llm_fn: Any = None,
    ) -> None:
        self.cfg = cfg
        context_embed = embedder.embed if os.getenv("BRAIN_CONTEXT_HISTORY") == "on" else None
        self.unified = os.getenv("BRAIN_UNIFIED") == "on"
        self.history = GroupHistory(cfg, context_embed, self.unified) if os.getenv("BRAIN_GROUP_HISTORY") == "on" else None
        self.redis = redis_client
        self.embedder = embedder
        self.store = BrainStore(
            redis_client,
            embedder.embed,
            dim=cfg.dim,
            min_score=cfg.min_score,
            top_k=cfg.top_k,
            rag_v2=cfg.rag_v2,
            token_budget=cfg.rag_token_budget,
        )
        self.owner = OwnerEdits(redis_client, embedder.embed)
        self.thread_log = ThreadLog(redis_client)
        self.cache = SemanticCache(
            redis_client,
            threshold=cfg.qa.semantic_cache_threshold,
            ttl_s=cfg.qa.semantic_cache_ttl_s,
        )
        self.llm = BrainLLMRunner(cfg)
        self.qa = QAService_factory(cfg=cfg, store=self.store, cache=self.cache, llm_fn=qa_llm_fn, llm=self.llm)
        self.map_cache: dict[str, Any] | None = None
        self.map_task: asyncio.Task[dict[str, Any]] | None = None
        self.map_epoch=0
        # A forked map worker inherits Uvicorn sockets and its signal handlers.
        self.executor = ProcessPoolExecutor(max_workers=1, mp_context=multiprocessing.get_context("spawn"))

        self.ingestor = BrainIngestor(
            cfg=cfg,
            store=self.store,
            owner=self.owner,
            thread_log=self.thread_log,
            llm=self.llm,
            on_new_data=self.schedule_map_refresh,
        )
        threads_api = (
            {
                "catchUp": self.ingestor.catch_up_threads,
                "since": self.thread_log.since,
                "summary": self.thread_log.summary,
            }
            if cfg.extract.enabled
            else None
        )

        async def _night_ask(inp: str, **kw: Any) -> dict[str, Any]:
            self.cfg.extract.work_dir.mkdir(parents=True, exist_ok=True)
            # Night prompts may contain private conversations. Restrict every fallback.
            chain=[s for s in resolve_brain_routes(self.cfg)["read"]["chain"] if s["provider"]!="freellmapi"]
            res, _ = await self.llm.run_json("read", inp, cwd=self.cfg.extract.work_dir, chain=chain,**kw)
            return res

        self.night = NightService(
            redis_client=redis_client,
            cfg=cfg.night,
            chat_entries=cfg.chats,
            review_only=os.getenv("BRAIN_CONSOLIDATE","review")!="auto",
            open_chat_db=lambda: sqlite3.connect(f"file:{cfg.wacli_db}?mode=ro", uri=True),
            ask_fn=_night_ask,
            upsert_fn=lambda docs: self.store.upsert(docs, is_locked=self.owner.locked,strict=True),
            similar_fn=self.store.similar,
            clean_fn=clean_memory_text,
            is_bot_text_fn=exclude_from_context,
            bridge_config=cfg.bridge_config,
            threads=threads_api,
            on_change=lambda: self.schedule_map_refresh("after night read"),
            last_used_fn=lambda: self.llm.last_used.get("read"),
            llm_status_fn=self.llm.summary,
        )

    def reload_llm_config(self) -> dict[str, Any]:
        fresh = load_config()
        fresh.bridge_config = self.cfg.bridge_config
        self.cfg.extract.provider = fresh.extract.provider
        self.cfg.extract.model = fresh.extract.model
        self.cfg.extract.options = fresh.extract.options
        self.cfg.extract.fallbacks = fresh.extract.fallbacks
        self.cfg.night.provider = fresh.night.provider
        self.cfg.night.model = fresh.night.model
        self.cfg.night.options = fresh.night.options
        self.cfg.night.fallbacks = fresh.night.fallbacks
        self.cfg.qa.private_provider = fresh.qa.private_provider
        self.cfg.qa.private_model = fresh.qa.private_model
        self.cfg.qa.private_options = fresh.qa.private_options
        self.cfg.qa.public_provider = fresh.qa.public_provider
        self.cfg.qa.public_model = fresh.qa.public_model
        self.cfg.qa.public_options = fresh.qa.public_options
        self.cfg.qa.fallbacks = fresh.qa.fallbacks
        self.llm.reload_config(self.cfg)
        return self.llm.summary()

    def schedule_map_refresh(self, reason: str) -> None:
        if reason!="first request":
            self.map_epoch+=1
            self.map_cache=None
        if self.map_task and not self.map_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
            self.map_task = loop.create_task(self.build_map_now(reason))
        except RuntimeError:
            pass

    async def build_map_now(self, reason: str) -> dict[str, Any]:
        epoch=self.map_epoch
        t0 = time.monotonic()
        keys: list[str] = []
        async for k in self.redis.scan_iter(match=PREFIX + "*", count=1000):
            keys.append(_decode(k))

        fields = ["kind", "project", "title", "text", "ts", "vec"]
        rows: list[dict[str, Any]] = []
        vec_chunks: list[bytes] = []
        expected_bytes = self.cfg.dim * 4

        pipe = self.redis.pipeline()
        for k in keys:
            pipe.hmget(k, fields)
        results = await pipe.execute() if keys else []

        for k, vals in zip(keys, results, strict=True):
            kind, project, title, text, ts, vec_b = vals
            if not isinstance(vec_b, (bytes, bytearray)) or len(vec_b) != expected_bytes:
                continue
            vec_chunks.append(bytes(vec_b))
            rows.append({
                "id": k[len(PREFIX) :],
                "kind": _decode(kind) or "other",
                "project": _decode(project) or "none",
                "title": redact(_decode(title)),
                "text": _decode(text),
                "ts": _decode(ts),
            })

        loop = asyncio.get_running_loop()
        built = await loop.run_in_executor(
            self.executor,
            _build_map_worker,
            rows,
            b"".join(vec_chunks),
            self.cfg.dim,
            self.cfg.map_topics,
        )
        raw_stats = await self.redis.hgetall(STATS)
        stats = {_decode(k): _decode(v) for k, v in (raw_stats or {}).items()}
        if epoch!=self.map_epoch:
            return {}
        self.map_cache = {
            "version": f"{len(rows)}:{stats.get('memories_written', 0)}:{epoch}",
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "buildMs": round((time.monotonic() - t0) * 1000),
            "memories": len(rows),
            **built,
        }
        log.info("map (%s): %d memories in %d ms", reason, len(rows), self.map_cache["buildMs"])
        return self.map_cache


def QAService_factory(*, cfg: BrainConfig, store: BrainStore, cache: SemanticCache, llm_fn: Any, llm: Any = None):
    from .qa import QAService

    return QAService(cfg=cfg.qa, store=store, cache=cache, llm_fn=llm_fn, llm=llm)


def create_app(
    *,
    config: BrainConfig | None = None,
    redis_client: Any = None,
    embedder: EmbedderProtocol | None = None,
    qa_llm_fn: Any = None,
    enable_scheduler: bool = True,
) -> FastAPI:
    stamp = Path(__file__).with_name("_build.json")
    commit = json.loads(stamp.read_text())["commit"] if stamp.is_file() else "dev"
    cfg = config or load_config()
    emb = embedder or FastEmbedder(model_name=cfg.embed_model, threads=cfg.embed_threads, dim=cfg.dim)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        r_client = redis_client or aioredis.from_url(cfg.redis_url, decode_responses=False)
        runtime = BrainRuntime(cfg=cfg, redis_client=r_client, embedder=emb, qa_llm_fn=qa_llm_fn)
        app.state.runtime = runtime
        await runtime.store.ensure_index()

        if os.getenv("BRAIN_PASSAGES","off") in ("owner","shadow","10","50","live"):
            from .backfill import prepare
            runtime.store.passages=await prepare(r_client,emb,cfg.dim)
        scheduler = None
        if enable_scheduler:
            scheduler = AsyncIOScheduler()
            scheduler.add_job(runtime.store.ensure_index, "interval", seconds=60)
            scheduler.add_job(runtime.ingestor.ingest_all, "interval", minutes=cfg.ingest_minutes, args=["timer"])
            scheduler.add_job(runtime.night.tick, "interval", minutes=5)
            if runtime.store.passages:
                scheduler.add_job(runtime.store.passages.catchup,"interval",seconds=10)
            if runtime.history:
                from datetime import datetime
                scheduler.add_job(runtime.history.refresh, "interval", seconds=60, next_run_time=datetime.now())
            scheduler.start()
        try:
            yield
        finally:
            if scheduler:
                scheduler.shutdown(wait=False)
            if runtime.map_task and not runtime.map_task.done():
                runtime.map_task.cancel()
            runtime.executor.shutdown(wait=False)
            if redis_client is None:
                await r_client.aclose()

    app = FastAPI(title="dnyanai-brain", version="2.7.0", lifespan=lifespan)

    token_path=Path(os.environ.get("BRAIN_TOKEN_FILE",str(Path.home()/".config/dnyanbrain/internal.token")))
    token=token_path.read_text().strip() if token_path.is_file() and (redis_client is None or "BRAIN_TOKEN_FILE" in os.environ) else ""
    if redis_client is None and ("BRAIN_TOKEN_FILE" in os.environ or token_path.is_file()) and not token:
        raise RuntimeError("missing Brain service credential")

    @app.middleware("http")
    async def authenticate(request,call_next):
        if request.url.path not in ("/health", "/embed") and (
            (redis_client is None and not token) or (token and not secrets.compare_digest(
                request.headers.get("x-brain-token", "").encode(), token.encode()
            ))
        ):
            return JSONResponse({"detail": "unauthorized"}, status_code=401)
        if request.url.path not in ("/qa", "/v2/recall", "/recall", "/team-memory", "/group-history"):
            return await call_next(request)
        trace_id = secrets.token_hex(16)
        request.state.trace = {"id": trace_id, "route": request.url.path, "status": 500}
        started = time.monotonic()
        usage = {}
        reset = agent.USAGE.set(usage)
        try:
            response = await call_next(request)
            response.headers["X-Request-ID"] = trace_id
            request.state.trace["status"] = response.status_code
            return response
        finally:
            agent.USAGE.reset(reset)
            request.state.trace.update(ms=round((time.monotonic()-started)*1000,2), usage=usage)
            agent.LOG.info("%s", json.dumps(request.state.trace))

    def rt(request: Request) -> BrainRuntime:
        return request.app.state.runtime

    def _require_json(request: Request) -> None:
        ct = request.headers.get("content-type", "")
        if not ct.startswith("application/json"):
            raise HTTPException(status_code=415, detail="send JSON")

    @app.get("/health")
    async def health(request: Request) -> dict[str, Any]:
        r = rt(request)
        info = await r.store.index_info()
        raw_stats = await r.redis.hgetall(STATS)
        stats = {_decode(k): _decode(v) for k, v in (raw_stats or {}).items()}
        num_docs = int(info.get("num_docs") or info.get("numDocs") or 0)
        return {
            "ok": True,
            "mode": r.cfg.mode,
            "ragV2": r.cfg.rag_v2,
            "commit": commit,
            "qaEnabled": bool(token and r.cfg.qa.enabled and os.getenv("BRAIN_DIRECT", "on") != "off"),
            "unified": r.unified,
            "retrieval":r.store.metrics,
            "memories": num_docs,
            "stats": stats,
            "llm": r.llm.summary(),
        }

    @app.post("/embed")
    async def embed_texts(body: EmbedRequest, request: Request) -> dict[str, Any]:
        texts = [clean_memory_text(t, 4000) for t in body.texts[:MAX_TEXTS]]
        if not texts:
            raise HTTPException(status_code=400, detail="texts required")
        r = rt(request)
        vectors = await r.embedder.embed(texts)
        return {"model": r.embedder.model_name, "dim": r.embedder.dim, "vectors": vectors}

    @app.get("/shadow")
    async def shadow_list(request: Request, n: int = Query(default=10, le=100)) -> list[dict[str, Any]]:
        r = rt(request)
        items = await r.redis.xrevrange(SHADOW, count=min(max(n, 1), 100))
        out: list[dict[str, Any]] = []
        for item_id, fields in items:
            decoded = {_decode(k): _decode(v) for k, v in fields.items()}
            decoded["id"] = _decode(item_id)
            decoded["memories"] = json.loads(decoded.get("memories") or "[]")
            out.append(decoded)
        return out

    @app.get("/map")
    async def get_map(request: Request, version: str | None = None) -> JSONResponse:
        r = rt(request)
        if not r.map_cache:
            r.schedule_map_refresh("first request")
            return JSONResponse(status_code=202, content={"building": True})
        if version and version == r.map_cache.get("version"):
            return JSONResponse(status_code=200, content={"version": version, "unchanged": True})
        return JSONResponse(status_code=200, content=r.map_cache)

    @app.post("/review")
    async def review_memory(request:Request):
        _require_json(request)
        body=await request.json()
        if not isinstance(body,dict):
            raise HTTPException(400,"Invalid request")
        return await review(rt(request),body)

    @app.get("/citation")
    async def citation(request:Request,id:str):
        row=await resolve(rt(request).redis,id) if re.fullmatch("[0-9a-f]{32}",id) else None
        if not row:
            raise HTTPException(404,"Citation expired or source changed")
        return {k:redact(row[k]) for k in ("id","title","source","project","ts","text","kind")}

    @app.get("/memory")
    async def get_memory(request: Request, id: str = "") -> dict[str, Any]:
        if not ID_RE.match(id):
            raise HTTPException(status_code=400, detail="bad id")
        r = rt(request)
        parent=await read_row(r.redis,id)
        if not parent:
            raise HTTPException(404,"memory no longer active")
        manifest=json.loads(_decode(await r.redis.hget(MANIFEST,id)) or "{}")
        ts_val = parent["ts"]
        return {
            "id": id,
            "revision":parent["revision"],"passages":manifest.get("count",0),
            "pending":bool(manifest and manifest["revision"]!=parent["revision"]),
            "kind": parent["kind"],
            "project": parent["project"],
            "chat": parent["chat"],
            "title": redact(parent["title"]),
            "text": redact(parent["text"]),
            "ts": int(float(ts_val)) if ts_val else None,
            "ref": parent["ref"],
        }

    @app.post("/group-history")
    async def post_history(body: HistoryRequest, request: Request):
        history = rt(request).history
        if not token or not history:
            raise HTTPException(403)
        return await history.read(body)

    @app.post("/team-memory")
    async def post_team(body: TeamRequest, request: Request):
        if not token:
            raise HTTPException(403)
        return await notebook(rt(request), body)

    @app.post("/recall")
    async def post_recall(body: RecallRequest, request: Request) -> dict[str, Any]:
        return await scoped_recall(body, request, v2=False)

    @app.post("/v2/recall")
    async def post_v2_recall(body: RecallRequest, request: Request) -> dict[str, Any]:
        return await scoped_recall(body, request, v2=True)

    async def scoped_recall(body: RecallRequest, request: Request, *, v2: bool):
        r = rt(request)
        if not body.owner and (not body.project or body.project=="none") and not (body.summaries and body.chat):
            return {"memories":[],"personFact":None,"brief":""}
        if body.principal is not None:
            agent.grant(body.principal, body.project, body.chat, "recall")
            if body.owner:
                raise HTTPException(403, "Access denied")
        if agent.unsafe([body.text, body.quoted, body.recent, body.who]):
            raise HTTPException(400, "Blocked input")
        res = await r.store.recall(
            body.text,chat=body.chat,summaries=body.summaries,owner=body.owner,
            project=body.project,
            k=body.k,
            exclude_ref=body.excludeRef,
            who=body.who,
            quoted=body.quoted,
            recent=body.recent,
            use_v2=True if v2 else None,
            token_budget=body.tokenBudget,
        )
        if body.principal is not None:
            agent.grant(body.principal, body.project, body.chat, "recall")
        request.state.trace["sources"] = [m.get("citation") for m in res["memories"]]
        if agent.unsafe([res["brief"], res["personFact"], [(m.get("title"), m.get("text")) for m in res["memories"]]]):
            raise HTTPException(403, "Blocked evidence")
        return {"memories": res["memories"], "personFact": res["personFact"], "brief": res["brief"],"reason":res.get("reason")}

    @app.post("/qa")
    async def post_qa(body: QARequest, request: Request) -> dict[str, Any]:
        r = rt(request)
        if not body.project or body.project=="none" or os.getenv("BRAIN_DIRECT","on")=="off":
            return {"ok":False,"reason":"scope_or_route_unavailable","lane":"escalate_t3"}
        if not r.cfg.qa.enabled:
            raise HTTPException(status_code=409, detail="qa endpoint disabled")
        trace = request.state.trace
        tool = body.question.strip().casefold() == agent.TOOL
        if token or redis_client is None or tool or os.getenv("BRAIN_GRANTS_FILE"):
            row = agent.grant(body.principal, body.project, body.chat, "bridge.health" if tool else "qa")
            if tool:
                trace["tool"] = "bridge.health"
                if not token or (body.chat and (body.chat.endswith("@g.us") or row.get("private") is not True)):
                    raise HTTPException(403, "Private authenticated session required")
                result = await agent.bridge_health(row, trace["id"])
                if agent.grant(body.principal, body.project, body.chat, "bridge.health") != row:
                    raise HTTPException(403, "Access changed")
                return result
        search = None
        if body.unified and r.unified:
            if not token or body.principal != "me" or body.chat is not None:
                raise HTTPException(403, "Private owner session required")
            from . import unified
            search = unified.OwnerSearch(r, body.project, trace)
        answer = await r.qa.answer(
            body.question,chat=body.chat,principal=body.principal,quoted=body.quoted,recent=body.recent,
            project=body.project,
            who=body.who,
            k=body.k,
            use_cache=body.useCache,
            owner_search=search,
        )

        if token or redis_client is None or os.getenv("BRAIN_GRANTS_FILE"):
            agent.grant(body.principal, body.project, body.chat, "qa")
        if search is not None:
            answer = unified.annotate(body.question, answer)
        trace.update(lane=answer.get("lane"), model=answer.get("model"), cached=answer.get("cached"),
                     reason=answer.get("reason"), contextTokens=answer.get("contextTokens"),
                     sources=[m.get("citation") for m in answer.get("memories", [])])
        if answer.get("reason") == "blocked":
            raise HTTPException(403, "Blocked")
        return answer

    @app.post("/feedback")
    async def post_feedback(body: FeedbackRequest, request: Request, bg: BackgroundTasks) -> dict[str, Any]:
        r = rt(request)
        kind = body.kind if body.kind in ("correction", "fact", "lesson") else "fact"
        default_title = (
            f"Correction from {body.who or 'owner'}"
            if kind == "correction"
            else f"Remembered fact from {body.who or 'owner'}"
        )
        title = clean_memory_text(body.title or default_title, 160)
        text = clean_memory_text(body.text, 1500)
        if len(text) < 15:
            return {"ok": True, "added": 0}
        mem_id = f"{kind}:" + sha16(json.dumps([body.project,body.chat,title,text]))
        added = await r.store.upsert(
            [{
                "id": mem_id,
                "legacyId": f"{kind}:" + sha16(f"{title}:{text}"),
                "kind": kind,
                "project": body.project or "none",
                "chat": body.chat or "none",
                "ts": int(time.time() * 1000),
                "ref": body.ref or "feedback",
                "source": "owner",
                "title": title,
                "text": text,
            }],
            is_locked=r.owner.locked,
        )
        if added:
            await r.cache.invalidate(body.project)
            if r.cfg.night.enabled:
                bg.add_task(r.night.taught, mem_id)
        return {"ok": True, "added": added}

    @app.post("/shadow", status_code=202)
    async def post_shadow(request: Request, bg: BackgroundTasks) -> dict[str, bool]:
        payload = await request.json()
        r = rt(request)
        bg.add_task(r.store.log_shadow, payload, r.cfg.mode)
        return {"accepted": True}

    @app.post("/result", status_code=202)
    async def post_result(request: Request, bg: BackgroundTasks) -> dict[str, bool]:
        payload = await request.json()
        r = rt(request)

        async def _save() -> None:
            kind = "correction" if payload.get("status") == "failed" else "result"
            commits = payload.get("commits") or []
            c_txt = ""
            if commits:
                c_txt = "\nCommits: " + "; ".join(f"{c.get('sha')} {c.get('subject')}" for c in commits)
            text = clean_memory_text(
                f"Request: {payload.get('task')}\nStatus: {payload.get('status')}\nOutcome: {payload.get('text') or ''}{c_txt}",
                None,
            )
            doc = {
                "id": f"{kind}:" + sha16(f"{payload.get('threadId')}:{payload.get('msgId') or payload.get('at') or time.time()}"),
                "kind": kind,
                "project": payload.get("project") or "none",
                "chat": payload.get("chat") or "none",
                "ts": int(time.time() * 1000),
                "ref": payload.get("threadId") or "",
                "title": f"WhatsApp task result ({payload.get('status')})",
                "text": text,
            }
            await r.store.upsert([doc], is_locked=r.owner.locked)

        bg.add_task(_save)
        return {"accepted": True}

    @app.post("/extract", status_code=202)
    async def post_extract(request: Request, bg: BackgroundTasks, n: int | None = None) -> dict[str, Any]:
        r = rt(request)
        if not r.cfg.extract.enabled:
            raise HTTPException(status_code=409, detail="extract.enabled is false")
        if r.ingestor.extracting:
            raise HTTPException(status_code=409, detail="extraction already running")
        limit = min(n or r.cfg.extract.per_run, 500)

        async def _run() -> None:
            await r.ingestor.ingest_thread_memories(limit, sync_replies=True)
            r.schedule_map_refresh("after extract")

        bg.add_task(_run)
        return {"accepted": True, "threads": limit}

    @app.get("/night")
    async def get_night(request: Request) -> dict[str, Any]:
        return await rt(request).night.status()

    @app.get("/profiles")
    async def get_profiles(request: Request) -> dict[str, Any]:
        return {"profiles": await rt(request).night.profiles()}

    @app.post("/night/chats")
    async def post_night_chats(request: Request) -> dict[str, bool]:
        _require_json(request)
        p = await request.json()
        ok = await rt(request).night.set_chat(str(p.get("jid") or ""), bool(p.get("on")))
        if not ok:
            raise HTTPException(status_code=404, detail="unknown chat")
        return {"ok": True}

    @app.post("/forget")
    async def post_forget(request: Request) -> dict[str, bool]:
        _require_json(request)
        p = await request.json()
        mem_id = str(p.get("id") or "")
        if not ID_RE.match(mem_id):
            raise HTTPException(status_code=400, detail="bad id")
        r = rt(request)
        try:
            forgotten=await r.owner.forget(mem_id,expected=p.get("revision"))
        except ValueError as e:
            raise HTTPException(409,str(e)) from e
        if not forgotten:
            raise HTTPException(status_code=404, detail="memory not found")
        r.map_cache=None
        r.schedule_map_refresh("after forget")
        return {"ok": True}

    @app.post("/edit")
    async def post_edit(request: Request) -> dict[str, bool]:
        _require_json(request)
        p = await request.json()
        mem_id = str(p.get("id") or "")
        if not ID_RE.match(mem_id):
            raise HTTPException(status_code=400, detail="bad id")
        r = rt(request)
        try:
            ok = await r.owner.edit(mem_id, expected=p.get("revision"),title=p.get("title"), text=str(p.get("text") or ""))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if not ok:
            raise HTTPException(status_code=404, detail="memory not found")
        r.schedule_map_refresh("after edit")
        return {"ok": True}

    @app.post("/restore")
    async def post_restore(request: Request) -> dict[str, bool]:
        _require_json(request)
        p = await request.json()
        r = rt(request)
        if not ID_RE.fullmatch(str(p.get("id") or "")):
            raise HTTPException(400,"Invalid memory ID")
        if not await r.night.restore(str(p.get("id") or "")):
            raise HTTPException(status_code=404, detail="nothing to restore")
        r.schedule_map_refresh("after restore")
        return {"ok": True}

    @app.post("/night/run", status_code=202)
    async def post_night_run(request: Request, bg: BackgroundTasks) -> dict[str, bool]:
        _require_json(request)
        r = rt(request)
        if not r.cfg.night.enabled:
            raise HTTPException(status_code=409, detail="the night read is switched off in the config")
        if r.night.is_running():
            raise HTTPException(status_code=409, detail="the night read is already running")
        bg.add_task(r.night.run, "manual")
        return {"accepted": True}

    @app.post("/ingest")
    async def post_ingest(request: Request) -> dict[str, Any]:
        return await rt(request).ingestor.ingest_all("manual")

    @app.post("/llm-preview")
    async def preview_llm(request: Request) -> dict[str, Any]:
        body = await request.json()
        if not isinstance(body, dict) or not isinstance(body.get("brain"), dict):
            raise HTTPException(400, "Expected Brain route settings")
        routes = resolve_brain_routes(rt(request).cfg, overrides=body["brain"])
        return {
            "paused": list(rt(request).llm.active_cooldowns()),
            **{
                role: {key: routes[role][key] for key in ("primary", "fallbacks", "inherited")}
                for role in ("read", "learn", "qa")
            },
        }

    @app.post("/llm-config")
    async def post_llm_config(request: Request) -> dict[str, Any]:
        summary = rt(request).reload_llm_config()
        return {"ok": True, "llm": summary}

    return app


app = create_app(enable_scheduler=os.getenv("BRAIN_SCHEDULES") == "on")
