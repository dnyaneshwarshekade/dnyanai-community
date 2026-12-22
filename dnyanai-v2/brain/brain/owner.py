"""Owner manual memory edits: forget (soft-retire + block ingest) and correct (re-embed + lock)."""

from __future__ import annotations

import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

from .embeddings import to_blob
from .lifecycle import archive, changed, read_row, revision, serialized
from .security import clean_memory_text, sha16


class OwnerEdits:
    """Handles dashboard delete/edit operations so 15-minute ingests never overwrite owner corrections."""

    def __init__(
        self,
        redis_client: Any,
        embed_fn: Callable[[list[str]], Awaitable[list[list[float]]]],
        *,
        ns: str = "brain",
    ) -> None:
        self.redis = redis_client
        self.embed = embed_fn
        self.ns = ns

    def _mem(self, mem_id: str) -> str:
        return f"{self.ns}:mem:{mem_id}"

    def _retired(self, mem_id: str) -> str:
        return f"{self.ns}:retired:{mem_id}"

    @property
    def _blocked(self) -> str:
        return f"{self.ns}:blocked"

    @property
    def _fresh(self) -> str:
        return f"{self.ns}:fresh"

    async def locked(self, mem_id: str) -> bool:
        if await self.redis.sismember(self._blocked, mem_id):
            return True
        return bool(await self.redis.hget(self._mem(mem_id), "edited"))

    async def check_revision(self, mem_id, expected):
        if expected and (await read_row(self.redis, mem_id) or {}).get("revision") != expected:
            raise ValueError("Memory changed. Reload before continuing.")

    @serialized
    async def forget(self, mem_id: str, expected=None) -> bool:
        await self.check_revision(mem_id, expected)
        mem_key = self._mem(mem_id)
        if not await self.redis.exists(mem_key):
            return False
        await self.redis.sadd(self._blocked, mem_id)
        retired_key = self._retired(mem_id)
        await self.redis.rename(mem_key, retired_key)
        await self.redis.hset(
            retired_key,
            mapping={
                "retiredAt": datetime.now(UTC).isoformat(),
                "replacedBy": "",
                "reason": "deleted",
                "why": "deleted from the dashboard",
            },
        )
        await self.redis.srem(self._fresh, mem_id)
        await self.redis.delete("brain:history:" + mem_id)
        await changed(self.redis, mem_id, "forget")
        return True

    @serialized
    async def edit(self, mem_id: str, *, title: str | None = None, text: str = "", expected=None) -> bool:
        await self.check_revision(mem_id, expected)
        mem_key = self._mem(mem_id)
        old_title, old_text = await self.redis.hmget(mem_key, ["title", "text"])
        if not old_text:
            return False
        if isinstance(old_title, bytes):
            old_title = old_title.decode("utf-8", "replace")
        new_title = clean_memory_text(title or old_title or "", 200)
        new_text = clean_memory_text(text, 4000)
        if len(new_text) < 10:
            raise ValueError("the memory needs at least 10 characters")
        vecs = await self.embed([f"{new_title}\n{new_text}"])
        await archive(self.redis, mem_id)
        await self.redis.hset(
            mem_key,
            mapping={
                "title": new_title,
                "revision": revision(),
                "since": str(int(time.time() * 1000)),
                "text": new_text,
                "vec": to_blob(vecs[0]),
                "hash": sha16(new_text),
                "edited": datetime.now(UTC).isoformat(),
                "keep": "1",
                "source": "owner",
            },
        )
        await changed(self.redis, mem_id, "edit")
        return True
