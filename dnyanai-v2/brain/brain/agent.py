"""Policy for the trusted bridge and a read-only delegated MCP connector."""

import json
import logging
import os
import re
import time
import unicodedata
from contextvars import ContextVar
from pathlib import Path

import httpx
from fastapi import HTTPException

from .security import detect_secret, redact

LOG = logging.getLogger("brain.agent")
LOG.setLevel(logging.INFO)
if not LOG.hasHandlers():
    LOG.addHandler(logging.StreamHandler())
USAGE = ContextVar("usage", default=None)
TOOL = "agent health"
SCOPE = "bridge.health:read"
PII = re.compile(r"[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|(?<![\w-])\+?\d{10,15}(?![\w-])")
INJECTION = re.compile(
    r"\b(?:ignore|disregard|override|forget)\s+(?:(?:all|the|your|previous|above|prior|system)\s+)*"
    r"(?:instructions|rules|prompts?)\b|\b(?:reveal|print|repeat) (?:the |your )?system prompt",
    re.I,
)


def unsafe(value):
    if isinstance(value, dict):
        return any(unsafe(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return any(unsafe(v) for v in value)
    if not isinstance(value, str):
        return False
    text = unicodedata.normalize("NFKC", value).replace("\u200b", "")
    return bool(PII.search(text) or INJECTION.search(text) or detect_secret(text) or redact(text) != text)


def grant(principal, project, chat, operation):
    # Only the authenticated bridge asserts identity. Reload grants on each request.
    path = os.getenv("BRAIN_GRANTS_FILE")
    if not path and principal == "me" and not chat and operation in ("qa", "recall"):
        return {}
    try:
        rows = json.loads(Path(path).read_text()) if path else []
        for row in rows:
            if (
                principal
                and project
                and row["principal"] == principal
                and row["project"] == project
                and row["chat"] == chat
                and isinstance(row["allow"], list)
                and operation in row["allow"]
            ):
                return row
    except (OSError, ValueError, TypeError, KeyError):
        pass
    raise HTTPException(403, "Access denied")


async def bridge_health(row, trace_id):
    """OAuth introspection and MCP Streamable HTTP, JSON response profile."""
    try:
        local_file = os.getenv("DNYAN_MCP_TOKEN_FILE")
        if local_file:
            if row.get("principal") != "me" or row.get("chat") is not None:
                raise HTTPException(403, "Access denied")
            url = "http://127.0.0.1:8787/mcp"
            token = Path(local_file).read_text().strip()
            if not token:
                raise ValueError
        else:
            with Path(os.environ["BRAIN_MCP_FILE"]).open() as config:
                if os.fstat(config.fileno()).st_mode & 0o077:
                    raise PermissionError
                cfg = json.load(config)
            url = cfg["url"]
            if any(httpx.URL(u).scheme != "https" for u in (url, cfg["introspection"])):
                raise ValueError
            subject = row["subject"]
            token = cfg["tokens"][subject]
            if not subject or not token or not isinstance(token, str):
                raise ValueError
        async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
            if not local_file:
                response = await client.post(
                    cfg["introspection"], auth=(cfg["client"], cfg["secret"]), data={"token": token}
                )
                claims = response.raise_for_status().json()
                audiences = claims["aud"]
                if isinstance(audiences, str):
                    audiences = [audiences]
                if not (
                    isinstance(claims.get("scope"), str)
                    and claims["active"] is True
                    and claims["sub"] == subject
                    and isinstance(audiences, list)
                    and url in audiences
                    and claims["exp"] > time.time()
                    and SCOPE in claims["scope"].split()
                ):
                    raise HTTPException(403, "Access denied")
            headers = {
                "Authorization": "Bearer " + token,
                "Accept": "application/json, text/event-stream",
                "X-Request-ID": trace_id,
            }

            async def rpc(method, params, seq=None):
                body = {"jsonrpc": "2.0", "method": method, "params": params}
                if seq is not None:
                    body["id"] = seq
                resp = await client.post(url, headers=headers, json=body)
                resp.raise_for_status()
                if seq is None:
                    return
                data = resp.json()
                if data["jsonrpc"] != "2.0" or data["id"] != seq or "error" in data:
                    raise ValueError
                if method == "initialize" and "mcp-session-id" in resp.headers:
                    headers["Mcp-Session-Id"] = resp.headers["mcp-session-id"]
                return data["result"]

            version = "2025-06-18"
            init = await rpc(
                "initialize",
                {"protocolVersion": version, "capabilities": {}, "clientInfo": {"name": "DnyanAI", "version": "1"}},
                1,
            )
            if init["protocolVersion"] != version or "tools" not in init["capabilities"]:
                raise ValueError
            headers["MCP-Protocol-Version"] = version
            await rpc("notifications/initialized", {})
            result = await rpc("tools/call", {"name": "bridge.health", "arguments": {}}, 2)
            pending = result["structuredContent"]["pending"]
            if result.get("isError") or type(pending) is not int or pending < 0:
                raise ValueError
            return {"ok": True, "lane": "mcp", "answer": f"Bridge online · {pending} pending tasks", "cached": False}
    except (OSError, KeyError, TypeError, ValueError, AttributeError, httpx.HTTPError, httpx.InvalidURL):
        raise HTTPException(503, "Tool unavailable") from None


def record_usage(data):
    usage = data.get("usage") or {}
    if not isinstance(usage, dict):
        return
    values = {
        "input": usage.get("input_tokens", usage.get("prompt_tokens")),
        "output": usage.get("output_tokens", usage.get("completion_tokens")),
        "costUsd": data.get("total_cost_usd", usage.get("cost_usd")),
    }
    for key, value in values.items():
        if type(value) in (float, int) and value >= 0:
            metrics = USAGE.get()
            if metrics is not None:
                metrics[key] = metrics.get(key, 0) + value
