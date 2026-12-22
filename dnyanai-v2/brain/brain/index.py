"""Redis Stack index, upsert, hybrid recall, and shadow logging (v1 schema compatible)."""

from __future__ import annotations

import json
import logging
import os
import re
import time
from collections.abc import Awaitable, Callable
from typing import Any

from redis.commands.search.query import Query
from redis.exceptions import ResponseError

from .embeddings import from_blob, to_blob
from .evidence import compatible, pack
from .lifecycle import archive, fingerprint, read_row, revision, serialized
from .rag.packer import build_recall_query, format_brief
from .rag.reranker import hybrid_rrf_mmr
from .rag.retriever import match_share, rank_memories, words
from .review import alias_matches
from .security import clean_memory_text, sha16

log = logging.getLogger("dnyanai.brain")

IDX = "brain:idx"
PREFIX = "brain:mem:"
RETIRED_PREFIX = "brain:retired:"
SHADOW = "brain:shadow"
STATS = "brain:stats"


def _decode(v: Any) -> str:
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    return str(v) if v is not None else ""


def evidence_budget(text, default=380):
    """The legacy setting is a byte count. Preserve custom limits."""
    if default != 380:
        return default
    complex_query = len(text.split()) > 14 or re.search(
        r"\b(compare|differences?|explain|timeline|summari[sz]e|steps|why|how|across)\b", text, re.I
    )
    size = 2000 if complex_query else 900
    return min(3600, size * (2 if len(text.encode()) > 1.4 * len(text) else 1))


def use_passages(mode, owner, scope):
    if mode in {"10", "50"}:
        return bool(scope) and int(sha16(scope), 16) % 100 < int(mode)
    return mode == "live" or (mode == "owner" and owner)


def chat_tag(chat):
    return re.sub(r"[^A-Za-z0-9]", "_", chat)


def scope_filter(project, chat):
    filters = []
    if project:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", project):
            raise ValueError("invalid project")
        filters.append("@project:{" + project.replace("-", r"\-") + "}")
    if chat:
        filters.append("@chat:{" + chat_tag(chat) + "}")
    return " ".join(filters)


def person_id(who: str | None) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", str(who or "").lower()).strip("_")
    return f"fact:person:{slug}"


class BrainStore:
    """Manages Redis Stack HNSW + RediSearch memory store with full v1 schema parity."""

    def __init__(
        self,
        redis_client: Any,
        embed_fn: Callable[[list[str]], Awaitable[list[list[float]]]],
        *,
        dim: int = 384,
        min_score: float = 0.45,
        top_k: int = 5,
        rag_v2: bool = True,
        token_budget: int = 380,
    ) -> None:
        self.redis = redis_client
        self.embed = embed_fn
        self.dim = dim
        self.min_score = min_score
        self.top_k = top_k
        self.rag_v2 = rag_v2
        self.token_budget = token_budget
        self.passages = None
        self.metrics = {}

    async def ensure_index(self) -> None:
        try:
            info = await self.redis.ft(IDX).info()
            if "attributes" in info:
                vec = next(a for a in info["attributes"] if a[1] == "vec")
                metadata = dict(zip(vec[::2], vec[1::2], strict=True))
                if (
                    int(metadata["dim"]) != self.dim
                    or metadata["distance_metric"] != "COSINE"
                    or metadata["data_type"] != "FLOAT32"
                ):
                    raise RuntimeError("parent vector schema is incompatible")
            return
        except ResponseError as exc:
            if not any(w in str(exc).lower() for w in ("unknown index", "no such index")):
                raise
        await self.redis.execute_command(
            "FT.CREATE",
            IDX,
            "ON",
            "HASH",
            "PREFIX",
            "1",
            PREFIX,
            "SCHEMA",
            "text",
            "TEXT",
            "title",
            "TEXT",
            "kind",
            "TAG",
            "project",
            "TAG",
            "chat",
            "TAG",
            "ts",
            "NUMERIC",
            "SORTABLE",
            "vec",
            "VECTOR",
            "HNSW",
            "6",
            "TYPE",
            "FLOAT32",
            "DIM",
            str(self.dim),
            "DISTANCE_METRIC",
            "COSINE",
        )
        log.info("created index %s", IDX)

    async def index_info(self) -> dict[str, Any]:
        raw = await self.redis.ft(IDX).info()
        if isinstance(raw, dict):
            return raw
        return {}

    @serialized
    async def upsert(
        self,
        docs: list[dict[str, Any]],
        *,
        is_locked: Callable[[str], Awaitable[bool]] | None = None,
        strict: bool = False,
    ) -> int:
        fresh: list[dict[str, Any]] = []
        for d in docs:
            text = str(d.get("text") or "")
            if not text.strip():
                continue
            mem_id = str(d["id"])
            # A scoped ID must still respect pre-migration edits and tombstones.
            if is_locked and (
                await is_locked(mem_id) or (d.get("legacyId") and await is_locked(d["legacyId"]))
            ):
                continue
            key = PREFIX + mem_id
            meta = {
                "kind": str(d.get("kind") or "fact"),
                "project": str(d.get("project") or "none"),
                "chat": re.sub(r"[^A-Za-z0-9]", "_", str(d.get("chat") or "none")),
                "title": str(d.get("title") or "")[:200],
                "text": text,
                "ref": str(d.get("ref") or ""),
                "source": str(d.get("source") or ""),
            }
            h = fingerprint(meta)
            if await self.redis.sismember("brain:blocked", mem_id) or await self.redis.hget(key, "edited"):
                continue
            previous = await read_row(self.redis, mem_id)
            if previous and fingerprint(previous) == h:
                continue
            if _decode(await self.redis.hget(RETIRED_PREFIX + mem_id, "hash")) == sha16(text):
                continue
            fresh.append({**d, **meta, "key": key, "fingerprint": h})

        if not fresh:
            return 0

        prompts = [f"{d.get('title', '')}\n{d['text']}" for d in fresh]
        try:
            vecs: list[list[float] | None] = await self.embed(prompts)
        except Exception as exc:
            log.warning("embed batch failed, retrying per document: %s", str(exc)[:160])
            vecs = []
            for p in prompts:
                try:
                    vecs.append((await self.embed([p]))[0])
                except Exception:
                    vecs.append(None)

        pipe = self.redis.pipeline()
        knowledge_ids: list[str] = []
        written = 0
        for d, vec in zip(fresh, vecs, strict=True):
            if not vec or len(vec) != self.dim:
                if strict:
                    raise RuntimeError("missing embedding for " + d["id"])
                continue
            written += 1
            await archive(self.redis, d["id"])
            mapping = {k: d[k] for k in ("kind", "project", "chat", "title", "text", "ref", "source", "fingerprint")}
            mapping.update(
                ts=str(int(d.get("ts") or time.time() * 1000)),
                hash=sha16(d["text"]),
                revision=revision(),
                since=str(int(time.time() * 1000)),
                vec=to_blob(vec),
            )
            if hasattr(pipe, "xadd"):
                pipe.xadd("brain:mutations", {"parent": d["id"], "action": "upsert"})
            pipe.hset(d["key"], mapping=mapping)
            if d.get("kind") in ("fact", "lesson", "correction") and not str(d["id"]).startswith("fact:person:"):
                knowledge_ids.append(str(d["id"]))

        if written:
            await pipe.execute()
            if knowledge_ids:
                await self.redis.sadd("brain:fresh", *knowledge_ids)
            await self.redis.hincrby(STATS, "memories_written", written)
        return written

    async def get_person_fact(self, who: str | None) -> dict[str, Any] | None:
        if not who or who == "me":
            return None
        pid = person_id(who)
        if pid == "fact:person:":
            return None
        try:
            h = await self.redis.hgetall(PREFIX + pid)
            if not h:
                return None
            decoded = {_decode(k): _decode(v) for k, v in h.items()}
            if not decoded.get("text"):
                return None
            return {
                "id": pid,
                "kind": decoded.get("kind") or "fact",
                "title": decoded.get("title", ""),
                "text": decoded.get("text", ""),
                "ts": decoded.get("ts", ""),
                "ref": decoded.get("ref") or "",
                "project": decoded.get("project") or "none",
            }
        except Exception:
            return None

    async def rare_words(self, text: str, total_docs: int, *, max_words: int = 5, where: str = "") -> list[str]:
        limit = max(40, round(total_docs * 0.02))
        found: list[tuple[str, int]] = []
        for w in [w for w in words(text) if re.fullmatch(r"[a-z0-9_]+", w)][:5]:
            res = await self.redis.execute_command(
                "FT.SEARCH", IDX, f"{where} @title|text:({w})", "LIMIT", "0", "0", "DIALECT", "2"
            )
            if isinstance(res, dict):
                n = int(res.get(b"total_results") or res.get("total_results") or 0)
            elif isinstance(res, (list, tuple)) and res:
                n = int(res[0])
            else:
                n = 0
            if 0 < n <= limit:
                found.append((w, n))
        found.sort(key=lambda x: x[1])
        return [w for w, _ in found[:max_words]]

    async def _search_knn(self, vec: list[float], where_clauses: list[str], pool: int) -> list[dict[str, Any]]:
        where = " ".join(c for c in where_clauses if c).strip()
        prefix_filter = f"({where})" if where else "*"
        q = (
            Query(f"{prefix_filter}=>[KNN {pool} @vec $v AS dist]")
            .sort_by("dist")
            .return_fields("kind", "title", "text", "ts", "ref", "project", "source", "dist", "chat", "revision")
            .return_field("vec", decode_field=False)
            .paging(0, pool)
            .dialect(2)
        )
        res = await self.redis.ft(IDX).search(q, query_params={"v": to_blob(vec)})
        docs: list[dict[str, Any]] = []
        for doc in getattr(res, "docs", []):
            mem_id = doc.id[len(PREFIX) :] if str(doc.id).startswith(PREFIX) else str(doc.id)
            raw_vec = getattr(doc, "vec", None)
            vec_arr = None
            if isinstance(raw_vec, (bytes, bytearray)) and len(raw_vec) == self.dim * 4:
                vec_arr = from_blob(raw_vec)
            docs.append(
                {
                    "id": mem_id,
                    "kind": getattr(doc, "kind", "fact"),
                    "title": getattr(doc, "title", ""),
                    "text": getattr(doc, "text", ""),
                    "ts": getattr(doc, "ts", ""),
                    "ref": getattr(doc, "ref", ""),
                    "project": getattr(doc, "project", "none"),
                    "source": getattr(doc, "source", ""),
                    "dist": getattr(doc, "dist", "1.0"),
                    "chat": getattr(doc, "chat", "none"),
                    "revision": getattr(doc, "revision", None),
                    "vec": vec_arr,
                }
            )
        return docs

    async def recall(
        self,
        input_data: str | dict[str, Any],
        *,
        project: str | None = None,
        k: int | None = None,
        exclude_ref: str | None = None,
        who: str | None = None,
        quoted: dict[str, Any] | None = None,
        recent: list[dict[str, Any]] | None = None,
        use_v2: bool | None = None,
        token_budget: int | None = None,
        chat: str | None = None,
        summaries: bool = False,
        owner: bool = False,
    ) -> dict[str, Any]:
        top_k = min(30, max(1, k or self.top_k))
        raw_text = input_data if isinstance(input_data, str) else str((input_data or {}).get("text") or "")
        if isinstance(input_data, str) and not quoted and not recent:
            query_text = clean_memory_text(input_data, 2000)
        else:
            query_text = clean_memory_text(
                build_recall_query(text=raw_text, project=project, who=who, quoted=quoted, recent=recent),
                2000,
            )

        started = time.monotonic()
        queries = [clean_memory_text(raw_text, 2000)]
        if query_text != queries[0] and (quoted or recent):
            queries.append(query_text)
        vectors = await self.embed(queries)
        q_vec = vectors[0]
        in_project = scope_filter(project, chat)
        if summaries:
            if not chat:
                raise ValueError("group required")
            in_project += " @kind:{fact|lesson}"
        pool = max(30, top_k * 6)

        mode = os.getenv("BRAIN_PASSAGES", "off")
        selected = use_passages(mode, owner, chat or project)
        shadow = []
        if self.passages and not summaries:
            try:
                for vector in vectors:
                    shadow.extend(await self.passages.search(raw_text, vector, in_project, pool))
            except Exception:
                log.exception("passage search failed")
                selected = False
        if selected and self.passages and not summaries:
            # Recently added parents must remain discoverable until the worker catches up.
            from .passages import INDEX, STREAM
            tail = await self.redis.xrevrange(STREAM, count=1)
            if not shadow or (tail and tail[0][0] != await self.redis.get(INDEX + ":cursor")):
                selected = False
        if self.passages and selected and not summaries:
            docs_by_id = {(d["id"], d["start"]): d for d in shadow}
        else:
            docs_by_id: dict[str, dict[str, Any]] = {
                d["id"]: d for vector in vectors for d in await self._search_knn(vector, [in_project], pool)
            }

            try:
                raw_short = clean_memory_text(raw_text, 500)
                info = await self.index_info()
                num_docs = int(info.get("num_docs") or info.get("numDocs") or 0)
                rare = await self.rare_words(raw_short, num_docs, where=in_project)
                if rare:
                    long_msg = len(words(raw_short)) > 6
                    rare_filter = f"@title|text:({'|'.join(rare)})"
                    for d in await self._search_knn(q_vec, [in_project, rare_filter], pool):
                        if not long_msg or (1.0 - float(d["dist"])) >= 0.3:
                            docs_by_id[d["id"]] = {**d, "matched": match_share(d, rare)}
            except Exception as exc:
                log.warning("word search failed, using meaning only: %s", str(exc)[:160])

        candidates = [
            d
            for d in docs_by_id.values()
            if (not project or d.get("project") == project)
            and (not chat or d.get("chat") == chat_tag(chat))
            and (not summaries or (d["id"].startswith("night:") and d.get("source") == "chat"))
        ]
        aliases = await alias_matches(self.redis, raw_text, project, chat_tag(chat) if chat else None)
        if aliases and not summaries:
            if len(aliases) > 1:
                return {"memories": [], "personFact": None, "brief": "", "queryVec": q_vec, "reason": "ambiguous_alias"}
            candidates = [{**aliases[0], "dist": 0.0, "matched": 1.0}]
        candidates = [d for d in candidates if compatible(raw_text, d["title"] + " " + d["text"])]
        v2 = self.rag_v2 if use_v2 is None else use_v2
        limit = token_budget if token_budget is not None else evidence_budget(raw_text, self.token_budget)
        if v2:
            memories = hybrid_rrf_mmr(
                raw_text,
                candidates,
                k=top_k,
                min_score=self.min_score,
                exclude_ref=exclude_ref,
            )
            person_fact = None
            if summaries:
                brief_text = ""
            else:
                brief_text, memories = await pack(
                    self.redis, raw_text, memories, limit
                )
        else:
            memories = rank_memories(
                candidates,
                k=top_k,
                min_score=self.min_score,
                exclude_ref=exclude_ref,
            )
            person_fact = await self.get_person_fact(who) if not project and not chat else None
            brief_text = format_brief(memories, person_fact=person_fact)

        if not await self.current(memories):
            memories, brief_text = [], ""
        self.metrics = {
            "mode": mode,
            "passagesActive": bool(selected and self.passages and not summaries),
            "window": self.passages.splitter.limit if self.passages else None,
            "candidates": len(candidates),
            "shadow": len(shadow),
            "packed": len(memories),
            "latencyMs": round((time.monotonic() - started) * 1000),
            "limitBytes": limit,
            "budgetBytes": len(brief_text.encode()),
        }
        await self.redis.hincrby(STATS, "retrievals", 1)
        if not memories:
            await self.redis.hincrby(STATS, "empty_retrievals", 1)
        return {"memories": memories, "personFact": person_fact, "brief": brief_text, "queryVec": q_vec}

    async def current(self, memories):
        for m in memories:
            row = await read_row(self.redis, m["id"])
            if not row or (m.get("revision") and row["revision"] != m["revision"]):
                return False
            if not m.get("revision") and (m["text"], m["title"]) != (row["text"], row["title"]):
                return False
        return True

    async def similar(self, mem_id: str, k: int) -> list[dict[str, Any]]:
        blob = await self.redis.hget(PREFIX + mem_id, "vec")
        if not blob:
            return []
        parent = await read_row(self.redis, mem_id)
        if not parent or parent["project"] in ("", "none"):
            return []
        if not parent["chat"]:
            return []
        where = scope_filter(parent["project"], parent["chat"])
        q = (
            Query(f"({where} @kind:{{fact|lesson|correction}})=>[KNN {k} @vec $v AS dist]")
            .sort_by("dist")
            .return_fields("kind", "title", "text", "ts", "source", "keep", "dist", "project", "chat")
            .paging(0, k)
            .dialect(2)
        )
        res = await self.redis.ft(IDX).search(q, query_params={"v": blob})
        out: list[dict[str, Any]] = []
        for doc in getattr(res, "docs", []):
            if doc.project != parent["project"] or doc.chat != parent["chat"]:
                continue
            did = doc.id[len(PREFIX) :] if str(doc.id).startswith(PREFIX) else str(doc.id)
            dist = float(getattr(doc, "dist", 1.0))
            out.append(
                {
                    "id": did,
                    "kind": getattr(doc, "kind", "fact"),
                    "title": getattr(doc, "title", ""),
                    "text": getattr(doc, "text", ""),
                    "ts": getattr(doc, "ts", ""),
                    "source": getattr(doc, "source", ""),
                    "keep": getattr(doc, "keep", ""),
                    "sim": 1.0 - dist,
                }
            )
        return out

    async def save_distilled(
        self, doc: dict[str, Any], *, is_locked: Callable[[str], Awaitable[bool]] | None = None
    ) -> int:
        # A nearest neighbor is not proof of equivalence. Let scoped review resolve conflicts.
        return await self.upsert([doc], is_locked=is_locked, strict=True)

    async def log_shadow(self, payload: dict[str, Any], mode: str) -> list[dict[str, Any]]:
        if not payload.get("project") or payload.get("project") == "none":
            return []
        res = await self.recall(
            payload.get("task") or "",
            project=payload.get("project"),
            chat=payload.get("chat"),
            exclude_ref=payload.get("threadId"),
            who=payload.get("who"),
            quoted=payload.get("quoted"),
            recent=payload.get("recent"),
        )
        memories = res["memories"]
        await self.redis.xadd(
            SHADOW,
            {
                "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "count": str(len(memories)),
                "who": "",
                "project": str(payload.get("project") or ""),
                "task": "",
                "threadId": str(payload.get("threadId") or ""),
                "mode": mode,
                "memories": json.dumps(
                    [{"id": m["id"], "score": m.get("score"), "kind": m.get("kind")} for m in memories]
                ),
                "brief": "",
            },
            maxlen=2000,
            approximate=True,
        )
        await self.redis.hincrby(STATS, "shadow_requests", 1)
        if memories:
            await self.redis.hincrby(STATS, "shadow_with_memories", 1)
        return memories
