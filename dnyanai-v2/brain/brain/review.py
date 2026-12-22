"""Owner-only lifecycle operations. Queue entries store references rather than memory text."""

import json
import time
import unicodedata

from fastapi import HTTPException

from .lifecycle import decode, read_row
from .passages import digest
from .quality import quality
from .security import clean_memory_text

CONFLICTS = "brain:review"
ALIASES = "brain:aliases"


def normalize(name):
    return " ".join(unicodedata.normalize("NFC", name).casefold().split())


async def alias_matches(redis, query, project, chat):
    if not project or project == "none":
        return []
    name = normalize(query)
    refs = await redis.smembers(ALIASES + ":" + digest(json.dumps([project, chat or "none", name])))
    found = []
    for mid in refs:
        row = await read_row(redis, decode(mid))
        if row and row["project"] == project and row["chat"] == (chat or "none"):
            found.append(row)
    return found


async def queue_pair(redis, old, new, reason):
    rows = [await read_row(redis, mid) for mid in (old, new)]
    if not all(rows) or rows[0]["project"] in ("", "none"):
        return
    if any(rows[0][k] != rows[1][k] for k in ("project", "chat")) or rows[0]["keep"]:
        return
    data = {"ids": [old, new], "versions": [r["revision"] for r in rows], "reason": reason}
    raw = json.dumps(data)
    await redis.hset(CONFLICTS, digest(raw), raw)


async def pair(redis, ref):
    raw = decode(await redis.hget(CONFLICTS, ref))
    if not raw or digest(raw) != ref:
        return None
    data = json.loads(raw)
    rows = [await read_row(redis, m) for m in data["ids"]]
    if not all(rows) or [r["revision"] for r in rows] != data["versions"]:
        return None
    return {"ref": ref, "reason": data["reason"], "rows": rows}


async def review(runtime, body):
    redis = runtime.redis
    action = body.get("action")
    mid = str(body.get("id") or "")
    if action in ("reports", "report", "approve", "withdraw", "replay"):
        return await quality(runtime, body)
    if action == "conflicts":
        found = []
        for raw in await redis.hgetall(CONFLICTS):
            ref = decode(raw)
            item = await pair(redis, ref)
            if item:
                found.append(item)
            else:
                await redis.hdel(CONFLICTS, ref)
            if len(found) >= 30:
                break
        return {"items": found}
    if action in ("keep", "dismiss", "replace"):
        item = await pair(redis, mid)
        if not item:
            raise HTTPException(409, "Review expired")
        old, new = item["rows"]
        if action == "replace":
            if not await runtime.night.retire(
                old["id"], new["id"], item["reason"], "owner review", versions=[old["revision"], new["revision"]]
            ):
                raise HTTPException(409, "Source changed or protected")
            runtime.map_cache = None
            runtime.schedule_map_refresh("owner review")
        if action == "keep":
            await redis.hset("brain:mem:" + old["id"], "keep", "1")
        await redis.hdel(CONFLICTS, mid)
        await redis.xadd("brain:decisions", {"ref": mid, "action": action, "old": old["id"], "new": new["id"]})
        return {"ok": True, "retired": old["id"] if action == "replace" else None}
    row = await read_row(redis, mid)
    if not row:
        raise HTTPException(404, "Inactive memory")
    if action == "timeline":
        rows = [row] + [json.loads(x) for x in await redis.lrange("brain:history:" + mid, 0, 19)]
        at = int(body.get("at") or time.time() * 1000)
        allowed = [r for r in rows if r["project"] == row["project"] and r["chat"] == row["chat"]]
        selected = next(
            (r["revision"] for r in allowed if int(r["since"] or r["ts"] or 0) <= at < int(r.get("until", 2**63))), None
        )
        return {"items": allowed, "selected": selected}
    if action in ("alias", "unalias"):
        name = normalize(clean_memory_text(body.get("name"), 100))
        if not name or row["project"] in ("", "none"):
            raise HTTPException(400, "Project and alias required")
        key = ALIASES + ":" + digest(json.dumps([row["project"], row["chat"] or "none", name]))
        await (redis.sadd if action == "alias" else redis.srem)(key, mid)
        return {"ok": True}
    raise HTTPException(400, "Unsupported review operation")
