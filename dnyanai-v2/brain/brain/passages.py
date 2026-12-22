"""Versioned shadow search. Only current authorized parents can supply evidence."""

import asyncio
import hashlib
import json
import os
import re
import unicodedata

import numpy as np
from redis.commands.search.query import Query
from redis.exceptions import ResponseError
from tokenizers import Tokenizer

from .embeddings import from_blob, to_blob
from .lifecycle import STREAM, decode, read_row


class PassageSplitter:
    def __init__(self, runtime_tokenizer):
        self.limit = runtime_tokenizer.truncation["max_length"]
        self.tok = Tokenizer.from_str(runtime_tokenizer.to_str())
        self.tok.no_truncation()
        self.tok.no_padding()

    def count(self, text):
        return len(self.tok.encode(text).ids)

    def split(self, title, text, *, body_limit=None, overlap=0):
        # Keep the full title in metadata. Bound its cost in every embedding.
        heading = title[:80]
        while self.count(heading) > 20:
            heading = heading[:-1]
        prefix = heading + "\n"
        start = 0
        while start < len(text):
            remaining = text[start : start + 3800]
            enc = self.tok.encode(remaining, add_special_tokens=False)
            capacity = min(body_limit or self.limit, self.limit - self.count(prefix))
            if not 0 <= overlap < capacity:
                raise ValueError("invalid overlap")
            end = start + len(remaining)
            hard = False
            if len(enc.ids) > capacity:
                end = start + max(1, enc.offsets[capacity - 1][1])
                hard = True
                # Prefer complete turns or sentences in the latter half of a window.
                breaks = list(re.finditer(r"\n|[.!?।]\s+", text[start:end]))
                if breaks and breaks[-1].end() >= (end - start) // 2:
                    hard = False
                    end = start + breaks[-1].end()
            while end > start and self.count(prefix + text[start:end]) > self.limit:
                end -= 1
            if end == start:
                raise ValueError("No room for a source character")
            yield start, end, prefix + text[start:end]
            if hard and overlap and end < len(text):
                offsets = self.tok.encode(text[start:end], add_special_tokens=False).offsets
                if len(offsets) > overlap:
                    end = min(end, start + max(1, offsets[-overlap][0]))
            start = end


def terms(text):
    raw = unicodedata.normalize("NFC", text).casefold()
    cleaned = "".join(c if c.isalnum() or unicodedata.category(c).startswith("M") or c in "_-." else " " for c in raw)
    return [w.strip("._-") for w in cleaned.split() if len(w.strip("._-")) >= 2]


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()[:32]


INDEX = "brain:passages:v1"
PREFIX = "brain:passage:v1:"
MANIFEST = "brain:manifest:v1"


class Passages:
    def __init__(self, redis, embedder, splitter):
        self.redis = redis
        self.model = embedder
        self.splitter = splitter
        self.lock = asyncio.Lock()
        self.signature = json.dumps(
            [
                embedder.model_name,
                embedder.dim,
                splitter.limit,
                "cosine",
                "float32",
                digest(splitter.tok.to_str()),
                os.getenv("BRAIN_MODEL_REVISION", "local"),
                1,
            ]
        )

    async def ensure(self):
        old = decode(await self.redis.get(INDEX + ":signature"))
        if old and old != self.signature:
            raise ValueError("shadow embedding signature changed, build a new version")
        try:
            info = await self.redis.ft(INDEX).info()
        except ResponseError as error:
            if "index" not in str(error).lower() or not any(x in str(error).lower() for x in ("unknown", "no such")):
                raise
            await self.redis.execute_command(
                "FT.CREATE",
                INDEX,
                "ON",
                "HASH",
                "PREFIX",
                1,
                PREFIX,
                "SCHEMA",
                "project",
                "TAG",
                "chat",
                "TAG",
                "kind",
                "TAG",
                "source",
                "TAG",
                "terms",
                "TAG",
                "vec",
                "VECTOR",
                "HNSW",
                6,
                "TYPE",
                "FLOAT32",
                "DIM",
                self.model.dim,
                "DISTANCE_METRIC",
                "COSINE",
            )
            await self.redis.set(INDEX + ":signature", self.signature)
            info = await self.redis.ft(INDEX).info()
        missing_signature = not old and not await self.redis.get(INDEX + ":signature")
        vector = next(a for a in info["attributes"] if a[1] == "vec")
        attrs = dict(zip(vector[::2], vector[1::2], strict=True))
        if (
            missing_signature
            or int(attrs["dim"]) != self.model.dim
            or attrs["distance_metric"] != "COSINE"
            or attrs["data_type"] != "FLOAT32"
        ):
            raise ValueError("incompatible passage schema")
        return info

    async def sync(self, mid):
        async with self.lock:
            row = await read_row(self.redis, mid)
            manifest = json.loads(decode(await self.redis.hget(MANIFEST, mid)) or "{}")
            if row and row["revision"] == manifest.get("revision"):
                return 0
            spans = list(self.splitter.split(row["title"], row["text"])) if row else []
            vectors = await self.model.embed([p for a, b, p in spans]) if spans else []
            if len(vectors) != len(spans) or any(
                len(v) != self.model.dim or not np.isfinite(v).all() or not np.linalg.norm(v) for v in vectors
            ):
                raise ValueError("invalid passage vectors")
            if row != await read_row(self.redis, mid):
                raise RuntimeError("source changed during embedding, retry")
            pipe = self.redis.pipeline()
            base = PREFIX + digest(mid) + ":"
            for j in range(manifest.get("count", 0)):
                pipe.delete(base + str(j))
            for j, ((a, b, prompt), v) in enumerate(zip(spans, vectors, strict=True)):
                fields = {k: row[k] for k in ("project", "chat", "kind", "source", "revision")}
                fields.update(
                    parent=mid,
                    start=a,
                    end=b,
                    vec=to_blob(v),
                    terms=",".join(sorted({digest(w) for w in terms(prompt)})),
                )
                pipe.hset(base + str(j), mapping=fields)
            if row:
                pipe.hset(MANIFEST, mid, json.dumps(dict(revision=row["revision"], count=len(spans))))
            else:
                pipe.hdel(MANIFEST, mid)
            await pipe.execute()
            return len(spans)

    async def catchup(self):
        cursor = decode(await self.redis.get(INDEX + ":cursor")) or "0-0"
        for event, fields in await self.redis.xrange(STREAM, min="(" + cursor, count=100):
            await self.sync(decode(fields[b"parent"]))
            await self.redis.set(INDEX + ":cursor", event)

    async def rebuild(self, percent):
        if not 1 <= percent <= 100:
            raise ValueError("invalid sample")
        await self.ensure()
        n = count = 0
        async for key in self.redis.scan_iter(match="brain:mem:*", count=100):
            mid = decode(key)[10:]
            if int(digest(mid), 16) % 100 >= percent:
                continue
            if n % 25 == 0:
                mem = await self.redis.info("memory")
                if mem["maxmemory"] and mem["used_memory"] >= 0.70 * mem["maxmemory"]:
                    raise RuntimeError("shadow memory limit")
            count += await self.sync(mid)
            n += 1
        if percent == 100:
            async for mid, _ in self.redis.hscan_iter(MANIFEST):
                if not await self.redis.exists("brain:mem:" + decode(mid)):
                    await self.sync(decode(mid))
        return {"parents": n, "written": count}

    async def search(self, text, vec, where, pool):
        vec = np.array(vec, dtype=np.float32)
        base = f"({where})" if where.strip() else "*"
        dense = Query(f"{base}=>[KNN {pool} @vec $v AS dist]").sort_by("dist")
        tokens = list(dict.fromkeys(terms(text)))[:24]
        queries = [(dense, {"v": to_blob(vec)})]
        if tokens and os.getenv("BRAIN_LEXICAL", "on") == "on":
            keys = "|".join(digest(t) for t in tokens)
            queries.append((Query(f"{where} @terms:{{{keys}}}"), {}))
        candidates = {}
        for branch, (query, params) in enumerate(queries):
            query.return_fields("parent", "revision", "start", "end").return_field("vec", decode_field=False).paging(
                0, pool
            ).dialect(2)
            result = await self.redis.ft(INDEX).search(query, query_params=params)
            for d in result.docs:
                row = await read_row(self.redis, d.parent)
                if not row or row["revision"] != d.revision:
                    continue
                v = from_blob(d.vec)
                if v.size != self.model.dim or not np.isfinite(v).all() or not np.linalg.norm(v):
                    continue
                sim = float(np.dot(v, vec) / (np.linalg.norm(v) * np.linalg.norm(vec)))
                a, b = int(d.start), int(d.end)
                passage = row["text"][a:b]
                hit = candidates.setdefault(
                    d.id,
                    {
                        **row,
                        "text": passage,
                        "start": a,
                        "end": b,
                        "vec": v,
                        "dist": 1 - sim,
                        "dense": False,
                        "matched": 0.0,
                    },
                )
                if branch == 0:
                    hit["dense"] = True
                else:
                    hit["matched"] = len(set(tokens) & set(terms(row["title"] + " " + passage))) / len(tokens)
        return list(candidates.values())
