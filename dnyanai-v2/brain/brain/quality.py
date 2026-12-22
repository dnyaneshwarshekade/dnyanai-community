"""Private, expiring regression cases. Review never changes canonical memory."""

import json
import time
import uuid

from fastapi import HTTPException

from .lifecycle import decode, read_row
from .security import clean_memory_text, detect_secret

REPORT = "brain:quality:"
TTL = 30 * 86400
REASONS = {"wrong source", "outdated", "unsupported", "missing context"}


async def reports(redis):
    async for key in redis.scan_iter(match=REPORT + "*", count=100):
        data = await redis.get(key)
        if data:
            yield json.loads(data)


async def quality(runtime, body):
    redis = runtime.redis
    action = body["action"]
    if action == "reports":
        return {"items": [r async for r in reports(redis)][:100]}
    if action == "report":
        question = str(body.get("question") or "").strip()
        if (
            body.get("consent") is not True
            or body.get("reason") not in REASONS
            or not question
            or detect_secret(question)
        ):
            raise HTTPException(400, "Consent, a category and a safe question are required")
        ref = uuid.uuid4().hex
        entry = {
            "id": ref,
            "reason": body["reason"],
            "question": clean_memory_text(question, 500),
            "created": int(time.time()),
            "approved": False,
        }
        await redis.set(REPORT + ref, json.dumps(entry), ex=TTL)
        return {"id": ref}
    ref = str(body.get("id") or "")
    key = REPORT + ref
    if action == "withdraw":
        await redis.delete(key)
        return {"ok": True}
    data = decode(await redis.get(key))
    if not data:
        raise HTTPException(404, "Report expired")
    entry = json.loads(data)
    if action == "approve":
        expected = str(body.get("expected") or "").strip()
        project = str(body.get("project") or "").strip()
        row = await read_row(redis, expected)
        if project in ("", "none") or (expected and (not row or row["project"] != project)):
            raise HTTPException(400, "Choose a project and an active source in that project")
        entry.update(approved=True, project=project, expected=expected, version=1)
        if not await redis.set(key, json.dumps(entry), keepttl=True, xx=True):
            raise HTTPException(409, "Report withdrawn")
        return {"ok": True}
    if not entry["approved"]:
        raise HTTPException(409, "Review required")
    result = await runtime.store.recall(entry["question"], project=entry["project"])
    ids = [m["id"] for m in result["memories"]]
    expected = entry["expected"]
    if decode(await redis.get(key)) != data:
        raise HTTPException(409, "Report changed")
    return {"pass": expected in ids if expected else not ids, "count": len(ids)}
