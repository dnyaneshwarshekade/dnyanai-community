"""Owner notebooks stay outside general search, summaries, maps and LLM prompts."""

import base64
import hashlib
import json
import re
import time
from typing import Literal

import numpy as np
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from redis.exceptions import WatchError

from .agent import grant, unsafe
from .capture import SENSITIVE, history_terms
from .evidence import compatible
from .passages import terms


class TeamRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    principal: Literal["me"]
    project: str = Field(min_length=1, max_length=128)
    team: str = Field(pattern=r"^[a-z][a-z0-9-]{0,31}$")
    operation: Literal["info", "remember", "ask", "forget", "list"]
    text: str = Field(default="", max_length=700)


def authorize(body):
    if body.project == "none":
        raise HTTPException(403)
    grant(body.principal, body.project, None, "recall")
    grant(body.principal, body.project, None, "team.memory")


def keywords(text):
    return set(terms(text)) - set("is are what when where who how why do does did the of for on to in our".split())


def notebook_key(principal, project, team):
    scope = json.dumps([principal, project, team])
    return "brain:team:v1:" + hashlib.sha256(scope.encode()).hexdigest()


async def notebook(runtime, body):
    authorize(body)
    redis = runtime.redis
    key = notebook_key(body.principal, body.project, body.team)
    op, text = body.operation, body.text.strip()
    if op == "info":
        return {"count": await redis.hlen(key)}
    if op == "forget":
        if not re.fullmatch("[a-f0-9]{12}", text):
            raise HTTPException(400)
        return {"removed": bool(await redis.hdel(key, text))}
    if unsafe(text) or SENSITIVE.search(text) or (op in ("remember", "ask") and not keywords(text)):
        raise HTTPException(400)
    if op != "list":
        vector = np.asarray((await runtime.store.embed([text]))[0], dtype="<f4")
        if not np.isfinite(vector).all() or not np.linalg.norm(vector):
            raise HTTPException(503)
        vector /= np.linalg.norm(vector)
    authorize(body)
    if op == "remember":
        uid = hashlib.sha256((key + text).encode()).hexdigest()[:12]
        record = json.dumps(dict(text=text, saved=int(time.time()), vector=base64.b64encode(vector).decode()))
        try:
            async with redis.pipeline() as pipe:
                await pipe.watch(key)
                if await pipe.hexists(key, uid):
                    return {"id": uid}
                if await pipe.hlen(key) >= 512:
                    raise HTTPException(409)
                pipe.multi()
                pipe.hset(key, uid, record)
                await pipe.execute()
        except WatchError:
            raise HTTPException(409) from None
        return {"id": uid}
    wanted = history_terms(text) or keywords(text)
    rows = []
    for uid, raw in (await redis.hgetall(key)).items():
        note = json.loads(raw)
        if unsafe(note["text"]) or SENSITIVE.search(note["text"]):
            continue
        score = 0
        if op == "ask":
            if not compatible(text, note["text"]):
                continue
            stored = np.frombuffer(base64.b64decode(note["vector"]), dtype="<f4")
            overlap = len(wanted & (history_terms(note["text"]) or keywords(note["text"]))) / len(wanted)
            similarity = float(vector @ stored)
            if similarity < 0.72 and overlap < 0.5:
                continue
            score = similarity + overlap
        rows.append((score, note["saved"], uid, raw, note["text"]))
    offset = 0
    if op == "list" and text:
        if not re.fullmatch("[1-9][0-9]{0,2}", text):
            raise HTTPException(400)
        offset = (int(text) - 1) * 3
    results = []
    for _, saved, uid, raw, value in sorted(rows, reverse=True)[offset : offset + 3]:
        if await redis.hget(key, uid) == raw:
            results.append(dict(id=uid.decode(), text=value, saved=saved))
    authorize(body)
    return {"notes": results, "more": op == "list" and len(rows) > offset + 3}
