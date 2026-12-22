"""Thread extraction log and daily stats (ported from threadlog.js)."""
from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any


def local_day(dt: datetime | None = None) -> str:
    d = dt or datetime.now()
    return d.strftime("%Y-%m-%d")


def by_thread(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Aggregate multiple extraction reads of the same thread into one row, most learned first."""
    out: dict[str, dict[str, Any]] = {}
    for e in sorted(entries, key=lambda x: x.get("at", 0)):
        tid = str(e["threadId"])
        t = out.get(tid)
        if t is None:
            t = {"id": tid, "turns": 0, "memories": []}
            out[tid] = t
        t["title"] = e.get("title")
        t["project"] = e.get("project")
        t["at"] = e.get("at")
        t["turns"] += int(e.get("turns") or 0)
        seen_ids = {m["id"] for m in t["memories"]}
        for m in e.get("memories") or []:
            if m["id"] not in seen_ids:
                t["memories"].append(m)
                seen_ids.add(m["id"])
    return sorted(out.values(), key=lambda x: (len(x["memories"]), x.get("at") or 0), reverse=True)


class ThreadLog:
    """Stores per-thread extraction audit entries and daily memory counts in Redis."""

    def __init__(self, redis_client: Any, *, ns: str = "brain") -> None:
        self.redis = redis_client
        self.ns = ns
        self.key = f"{ns}:extract:log"
        self.reply_key = f"{ns}:cursor:t3-replies:v2"
        self.read_key = f"{ns}:extract:threads"
        self.pending_key = f"{ns}:extract:pending"

    async def add(self, entry: dict[str, Any]) -> None:
        await self.redis.lpush(self.key, json.dumps(entry))
        await self.redis.ltrim(self.key, 0, 499)

    async def since(self, ms: float) -> list[dict[str, Any]]:
        rows = await self.redis.lrange(self.key, 0, 499)
        out: list[dict[str, Any]] = []
        for raw in rows:
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", "replace")
            e = json.loads(raw)
            if float(e.get("at", 0)) > ms:
                out.append(e)
        return out

    async def set_pending(self, n: int) -> None:
        await self.redis.set(self.pending_key, str(n))

    async def daily(self, days: int = 14, now: datetime | None = None) -> dict[str, Any]:
        ref = now or datetime.now()
        out = [
            {"day": local_day(ref - timedelta(days=i)), "chats": 0, "threads": 0}
            for i in range(days - 1, -1, -1)
        ]
        by_day = {d["day"]: d for d in out}
        total = {"chats": 0, "threads": 0}
        for prefix, field in (("night:", "chats"), ("distilled:", "threads")):
            async for key in self.redis.scan_iter(match=f"{self.ns}:mem:{prefix}*", count=1000):
                total[field] += 1
                raw_ts = await self.redis.hget(key, "ts")
                if isinstance(raw_ts, bytes):
                    raw_ts = raw_ts.decode("utf-8", "replace")
                ts_ms = float(raw_ts or 0)
                if ts_ms:
                    day_str = local_day(datetime.fromtimestamp(ts_ms / 1000.0))
                    if day_str in by_day:
                        by_day[day_str][field] += 1
        return {"days": out, "total": total}

    async def summary(self) -> dict[str, Any]:
        stats = await self.daily()
        read_all = await self.redis.hgetall(self.read_key)
        replies = await self.redis.hgetall(self.reply_key)
        failed = sum(
            v.startswith(b"failed:") if isinstance(v, bytes) else v.startswith("failed:")
            for v in replies.values()
        )
        # Count active passages, not cumulative writes or previous extraction attempts.
        threads: set[str] = set()
        turns: set[tuple[str, str]] = set()
        passages = 0
        prefix = f"{self.ns}:mem:t3:"
        async for raw_key in self.redis.scan_iter(match=prefix + "*", count=1000):
            key = raw_key.decode() if isinstance(raw_key, bytes) else raw_key
            parts = key[len(prefix):].split(":")
            if len(parts) in (2, 3):
                threads.add(parts[0])
                turns.add((parts[0], parts[1]))
                passages += 1
        pending_raw = await self.redis.get(self.pending_key)
        if isinstance(pending_raw, bytes):
            pending_raw = pending_raw.decode("utf-8", "replace")
        return {
            "days": stats["days"],
            "total": stats["total"],
            "read": sum(bool(json.loads(v).get("updatedAt")) for v in read_all.values()),
            "indexedThreads": len(threads),
            "indexedRequests": len(turns),
            "indexedPassages": passages,
            "conversationReads": len(replies) - failed,
            "conversationFailures": failed,
            "pending": int(pending_raw or 0),
        }
