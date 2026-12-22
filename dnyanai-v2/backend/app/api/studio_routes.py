"""Admin-only Studio control plane and separately authorized event ingress."""

import asyncio
import hashlib
import json
import logging
import sqlite3
import time
from functools import partial
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from app import rules
from app.api.deps import get_state, require_auth
from app.config import validate_config
from app.services.n8n import catalog
from app.services.studio_operations import deliveries
from app.services.studio_templates import draft, model_draft, templates
from app.services.studio_triggers import Triggers
from app.studio import Studio, check_payload
from app.studio_nodes import execute

router = APIRouter()
HEADERS = {"Cache-Control": "private, no-store", "X-Accel-Buffering": "no"}


def snapshot(st):
    root = st.cfg.state_dir
    return {**Studio(root).snapshot(), "templates": templates(), "bindings": Triggers(root).list()}


async def payload(request, private=False):
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > 100000:
            raise HTTPException(413, "Request too large")
        buf.extend(chunk)
    try:
        data = json.loads(buf)
        if not isinstance(data, dict):
            raise ValueError()
        if not private:  # Rules hold phone numbers, which the credential check would reject.
            check_payload(data, 100000)
        return data
    except (ValueError, RecursionError, UnicodeError):
        raise HTTPException(400, "Invalid JSON or sensitive input. Keep credentials out of workflows.") from None


@router.get("/api/studio", dependencies=[Depends(require_auth)])
async def dashboard(st=Depends(get_state)):
    return JSONResponse(await asyncio.to_thread(snapshot, st), headers=HEADERS)


@router.get("/api/studio/ci", dependencies=[Depends(require_auth)])
async def ci_status():
    path = Path.home() / ".local/share/dnyan-ci/status.json"
    try:
        data = json.loads(await asyncio.to_thread(path.read_text))
        if not isinstance(data, dict):
            raise ValueError
    except (OSError, ValueError):
        raise HTTPException(503, "CI worker status unavailable") from None
    keys = (
        "revision",
        "status",
        "checked",
        "started",
        "finished",
        "stages",
        "runner",
        "github",
        "uptime",
        "attempts",
        "external",
    )
    latest = data.get("latest")
    summary = None
    if isinstance(latest, dict):
        summary = {k: latest.get(k) for k in (*keys, "branch", "event", "run") if k in latest}
    return JSONResponse(
        {
            "latest": summary,
            "queued": data.get("queued", 0),
            "queueError": data.get("queueError"),
            **{
                k: data.get(
                    k, {} if k == "stages" else 0 if k in ("checked", "started", "finished", "attempts") else "Pending"
                )
                for k in keys
            },
        },
        headers=HEADERS,
    )


@router.get("/api/studio/n8n/catalog", dependencies=[Depends(require_auth)])
async def n8n_catalog():
    return JSONResponse(await catalog(), headers=HEADERS)


@router.get("/api/studio/deliveries", dependencies=[Depends(require_auth)])
async def delivery_status(st=Depends(get_state)):
    try:
        return JSONResponse(await asyncio.to_thread(deliveries, st.cfg.state_dir), headers=HEADERS)
    except sqlite3.Error:
        raise HTTPException(503, "Bridge journal unavailable") from None


@router.get("/api/studio/rules", dependencies=[Depends(require_auth)])
def get_rules(st=Depends(get_state)):
    cfg = st.store.read()
    return JSONResponse(
        {
            "rules": rules.effective(cfg),
            "revision": rules.revision(cfg),
            "help": rules.HELP,
            "projects": sorted(cfg.get("projects") or {}),
        },
        headers=HEADERS,
    )


@router.put("/api/studio/rules", dependencies=[Depends(require_auth)])
async def put_rules(request: Request, st=Depends(get_state)):
    data = await payload(request, private=True)
    cur = st.store.read()
    if data.get("revision") != rules.revision(cur):
        raise HTTPException(409, "The rules were changed somewhere else. Reload them, then apply your edit again.")
    try:
        nxt, changes = rules.apply(cur, data.get("rules"))
        errs = validate_config(nxt)
        if errs:
            raise ValueError("; ".join(errs))
        if changes and data.get("save") is True:
            st.store.save(nxt, expected=cur)
            st.auth.audit(request, "studio.rules", {"changed": [c["rule"] for c in changes]})
    except FileExistsError:
        raise HTTPException(409, "The settings were changed just now. Reload the rules and try again.") from None
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None
    return JSONResponse({"changes": changes, "saved": bool(changes) and data.get("save") is True}, headers=HEADERS)


@router.get("/api/studio/version", dependencies=[Depends(require_auth)])
def version(id: str, version: int, st=Depends(get_state)):
    try:
        return JSONResponse({"graph": Studio(st.cfg.state_dir).version(id, version)}, headers=HEADERS)
    except (KeyError, OverflowError):
        raise HTTPException(404, "Version not found") from None


@router.get("/api/studio/events")
async def events(request: Request, actor=Depends(require_auth), st=Depends(get_state)):
    # Only send a change signal. Reads always recheck the current session.
    async def stream():
        last = None
        for tick in range(120):
            if await request.is_disconnected() or st.auth.session_user(request) != actor:
                return
            files = [st.cfg.state_dir / name for name in ("studio.sqlite", "studio-triggers.sqlite")]
            stamp = [p.stat().st_mtime_ns if p.exists() else 0 for p in files]
            if stamp != last:
                yield "data: refresh\n\n"
                last = stamp
            elif tick % 15 == 0:
                yield ": heartbeat\n\n"
            await asyncio.sleep(1)

    return StreamingResponse(stream(), media_type="text/event-stream", headers=HEADERS)


def string(data, key):
    value = data.get(key)
    if not isinstance(value, str) or not value.strip() or len(value) > 1200:
        raise ValueError("Invalid " + key)
    return value


def integer(data, key):
    value = data.get(key)
    if type(value) is not int or not 0 <= value <= 2**31:
        raise ValueError("Invalid " + key)
    return value


@router.post("/api/studio")
async def command(request: Request, actor=Depends(require_auth), st=Depends(get_state)):
    data = await payload(request)
    db = Studio(st.cfg.state_dir)
    connector = partial(execute, st)
    extra = {}
    try:
        action = string(data, "action")
        if action == "model-draft":
            proposed = await model_draft(st, string(data, "goal"))
            st.auth.audit(request, "studio.model-draft", {"id": proposed["id"]})
            return JSONResponse({"graph": proposed}, headers=HEADERS)
        if action == "draft":
            return JSONResponse({"graph": draft(string(data, "goal"))}, headers=HEADERS)
        if action == "publish":
            result = db.publish(data["graph"], integer(data, "expected"))
        elif action == "rollback":
            result = db.rollback(string(data, "id"), integer(data, "version"), integer(data, "expected"))
        elif action in ("simulate", "run"):
            result = await db.run(
                data["graph"],
                data.get("inputs", {}),
                action == "simulate",
                connector,
                actor,
                string(data, "requestId"),
                expected=integer(data, "expected") if action == "run" else None,
            )
        elif action == "decide":
            result = await db.decide(
                string(data, "runId"), data["approved"], connector, actor, node_id=string(data, "nodeId")
            )
        elif action == "bind":
            key = string(data, "id")
            version = integer(data, "version")
            current = next(w for w in db.snapshot()["workflows"] if w["id"] == key)
            if current["version"] != version:
                raise ValueError("Workflow changed. Refresh before enabling triggers.")
            if type(data.get("webhook")) is not bool or not isinstance(data.get("revision"), str):
                raise ValueError("Invalid binding")
            secret = Triggers(st.cfg.state_dir).configure(
                key, version, actor, integer(data, "minutes"), data["webhook"], data["revision"]
            )
            if secret:
                extra["secret"] = secret
            result = current
        else:
            raise ValueError("Unknown command")
    except (KeyError, StopIteration, TypeError, OverflowError):
        raise HTTPException(400, "Missing or invalid workflow, version or run") from None
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from None
    st.auth.audit(request, "studio." + action, {"id": result["id"], "version": result["version"]})
    return JSONResponse({**await asyncio.to_thread(snapshot, st), **extra}, headers=HEADERS)


async def fire(st, binding, event, inputs):
    root = st.cfg.state_dir
    db = Studio(root)
    triggers = Triggers(root)
    key = binding["id"]
    revision = binding["revision"]
    if not any(row["revision"] == revision for row in triggers.list()):
        raise ValueError("Trigger disabled")
    graph = db.version(key, binding["version"])
    rid = hashlib.sha256((revision + ":" + event).encode()).hexdigest()
    run = await db.run(graph, inputs, False, partial(execute, st), binding["actor"], rid, expected=binding["version"])
    triggers.finish(binding, run["status"])
    return {"id": run["id"], "status": run["status"]}


@router.post("/api/studio/hook/{key}")
async def hook(key: str, request: Request, st=Depends(get_state)):
    auth = request.headers.get("authorization", "")
    binding = Triggers(st.cfg.state_dir).authenticate(key, auth[7:]) if auth.startswith("Bearer ") else None
    if not binding:
        raise HTTPException(401, "Invalid trigger credential")
    data = await payload(request)
    try:
        result = await fire(st, binding, "hook:" + string(data, "eventId"), data.get("inputs", {}))
        return JSONResponse(result, headers=HEADERS)
    except (ValueError, KeyError):
        raise HTTPException(409, "Check the event ID, inputs and enabled version") from None


async def scheduler(st):
    store = Triggers(st.cfg.state_dir)
    while True:
        await asyncio.sleep(5)
        try:
            binding = await asyncio.to_thread(store.claim, int(time.time()))
            if binding:
                try:
                    await fire(st, binding, "timer:" + str(binding["due"]), {})
                except (ValueError, KeyError):
                    store.finish(binding, "stale")
        except Exception:
            logging.getLogger(__name__).exception("Studio schedule check failed")
