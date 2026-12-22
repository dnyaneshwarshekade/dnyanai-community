"""Redis-backed cosine semantic cache for Brain-Direct /qa responses."""
from __future__ import annotations

import json
import time
from typing import Any

import numpy as np


class SemanticCache:
    """Caches recent /qa answers per project and matches repeat queries by cosine >= threshold."""

    def __init__(
        self,
        redis_client: Any,
        *,
        ns: str = "brain",
        threshold: float = 0.94,
        ttl_s: int = 1800,
        max_entries_per_project: int = 100,
    ) -> None:
        self.redis = redis_client
        self.ns = ns
        self.threshold = threshold
        self.ttl_s = ttl_s
        self.max_entries = max_entries_per_project

    def _key(self, project: str | None) -> str:
        proj = (project or "none").strip() or "none"
        return f"{self.ns}:qa_cache:{proj}"

    @staticmethod
    def _cosine(a: np.ndarray, b: np.ndarray) -> float:
        na = float(np.linalg.norm(a)) or 1.0
        nb = float(np.linalg.norm(b)) or 1.0
        return float(np.dot(a, b) / (na * nb))

    async def lookup(self, query_vec: list[float], project: str | None = None) -> dict[str, Any] | None:
        key = self._key(project)
        raw_items = await self.redis.lrange(key, 0, self.max_entries - 1)
        if not raw_items:
            return None
        q = np.asarray(query_vec, dtype=np.float32)
        now = time.time()
        best: dict[str, Any] | None = None
        best_sim = self.threshold
        for raw in raw_items:
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", "replace")
            try:
                entry = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if entry.get("expiresAt", 0) < now:
                continue
            vec = entry.get("vec")
            if not vec:
                continue
            sim = self._cosine(q, np.asarray(vec, dtype=np.float32))
            if sim >= best_sim:
                best_sim = sim
                best = {**entry, "cache_similarity": round(sim, 4)}
        if best is not None:
            best.pop("vec", None)
        return best

    async def store(
        self,
        query: str,
        query_vec: list[float],
        answer: str,
        *,
        project: str | None = None,
        model: str = "",
        sources: list[dict[str, Any]] | None = None,
    ) -> None:
        key = self._key(project)
        payload = {
            "query": query[:500],
            "vec": [round(float(x), 6) for x in query_vec],
            "answer": answer,
            "model": model,
            "sources": sources or [],
            "storedAt": time.time(),
            "expiresAt": time.time() + self.ttl_s,
        }
        await self.redis.lpush(key, json.dumps(payload))
        await self.redis.ltrim(key, 0, self.max_entries - 1)
        await self.redis.expire(key, self.ttl_s)

    async def invalidate(self, project: str | None = None) -> None:
        await self.redis.delete(self._key(project))
