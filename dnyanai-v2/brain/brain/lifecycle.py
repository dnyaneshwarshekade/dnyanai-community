"""Revision identity and ordered mutation records for the single Brain writer."""

import asyncio
import hashlib
import json
import time
import uuid
from functools import wraps

FIELDS = ("kind", "project", "chat", "title", "text", "ref", "source")
STREAM = "brain:mutations"


def decode(value):
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value) if value is not None else ""


def fingerprint(row):
    return hashlib.sha256(json.dumps([decode(row.get(k)) for k in FIELDS]).encode()).hexdigest()


def revision():
    return uuid.uuid4().hex


def serialized(fn):
    @wraps(fn)
    async def wrapped(self, *args, **kw):
        # All runtime writers share the same Redis client. Do not lock read-only retrieval.
        if not hasattr(self.redis, "_brain_lock"):
            self.redis._brain_lock = asyncio.Lock()
        async with self.redis._brain_lock:
            return await fn(self, *args, **kw)

    return wrapped


async def read_row(redis, mid):
    fields = (*FIELDS, "revision", "ts", "edited", "keep", "since")
    values = await redis.hmget("brain:mem:" + mid, list(fields))
    row = dict(zip(fields, map(decode, values), strict=True))
    if not row["text"]:
        return None
    row["revision"] = row["revision"] or fingerprint(row)
    row["id"] = mid
    return row


async def archive(redis, mid):
    row = await read_row(redis, mid)
    if row:
        row["until"] = int(time.time() * 1000)
        await redis.lpush("brain:history:" + mid, json.dumps(row))
        await redis.ltrim("brain:history:" + mid, 0, 19)


async def changed(redis, mid, action):
    await redis.xadd(STREAM, {"parent": mid, "action": action})
