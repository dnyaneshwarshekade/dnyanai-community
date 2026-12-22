"""Private, read-only Studio connector. Never accept URLs or credentials from a graph."""

import asyncio
import json
import os
import re
import time
from pathlib import Path

import httpx

BASE = "http://localhost"


def transport():
    return httpx.AsyncHTTPTransport(uds=str(Path.home() / ".config/dnyan-n8n-stage/studio.sock"))


CONFIG = {"alias": "service-triage", "revision": "v1"}


def secret():
    if os.getenv("DNYAN_N8N_ENABLED") != "1":
        return None
    try:
        folder = Path.home() / ".config/dnyan-n8n-stage"
        if not 0 <= time.time() - (folder / "verified").stat().st_mtime <= 150:
            return None
        value = (folder / "hook").read_text().strip()
    except OSError:
        return None
    return value if re.fullmatch("[a-f0-9]{64}", value) else None


def pilot():
    try:
        path = Path.home() / ".local/state/dnyan-n8n-stage/shadow.jsonl"
        rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
        if rows:
            return {
                "total": len(rows),
                "lastAt": int(rows[-1]["at"]),
                "verified": sum(r["status"] == "verified" and r["decision"] == r["baseline"] for r in rows),
            }
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


async def catalog():
    state = "disabled"
    if secret():
        state = "offline"
        try:
            async with httpx.AsyncClient(transport=transport(), trust_env=False, timeout=2) as client:
                response = await client.get(BASE + "/healthz/readiness")
                if response.status_code == 200:
                    state = "ready"
        except httpx.HTTPError:
            pass
    return {
        "pilot": await asyncio.to_thread(pilot),
        "state": state,
        "checkedAt": int(time.time() * 1000),
        "workflows": [{**CONFIG, "label": "Service triage", "inputs": ["down", "unknown"]}],
    }


def incident_context(rows, directory, at):
    """Local annotations only. A maintenance window never suppresses a failure."""
    incidents = []
    for row in rows:
        if row.get("active") == "active":
            continue
        unit = row.get("unit", "unidentified")
        entry = directory.get(unit, {})
        owner = entry.get("owner", "") if isinstance(entry, dict) else ""
        owner = owner if isinstance(owner, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,48}", owner) else "unassigned"
        windows = entry.get("maintenance", []) if isinstance(entry, dict) else []
        planned = isinstance(windows, list) and any(
            isinstance(w, list) and len(w) == 2 and all(type(t) is int for t in w) and w[0] <= at < w[1]
            for w in windows
        )
        incidents.append({"service": unit, "owner": owner, "maintenance": planned})
    return incidents


def context(rows):
    try:
        directory = json.loads((Path.home() / ".config/dnyanai/service-owners.json").read_text())
    except (OSError, ValueError):
        directory = {}
    return incident_context(rows, directory if isinstance(directory, dict) else {}, int(time.time()))


async def triage(node, outputs, simulate):
    if node["config"] != CONFIG:
        raise ValueError("Unknown workflow revision")
    counts = {key: outputs[node["_source"]][key] for key in ("down", "unknown")}
    if any(type(n) is not int or not 0 <= n <= 10000 for n in counts.values()):
        raise ValueError("Invalid service count")
    if simulate:
        return {
            "summary": "Local preview only",
            "payload": counts,
            "decision": "review" if any(counts.values()) else "clear",
        }
    key = secret()
    if not key:
        raise ConnectionError()
    correlation = node["_correlation"]
    started = time.monotonic()
    try:
        async with (
            asyncio.timeout(10),
            httpx.AsyncClient(transport=transport(), trust_env=False, timeout=httpx.Timeout(10, connect=2)) as client,
        ):
            async with client.stream(
                "POST",
                BASE + "/webhook/dnyan-triage-v1",
                headers={"X-Dnyan-Hook": key, "Accept-Encoding": "identity"},
                json={**counts, "correlation": correlation},
            ) as response:
                if response.status_code != 200 or response.headers.get("content-encoding"):
                    raise ConnectionError()
                body = bytearray()
                async for chunk in response.aiter_raw():
                    if len(body) + len(chunk) > 4096:
                        raise ValueError("Oversized result")
                    body.extend(chunk)
    except httpx.HTTPError:
        raise ConnectionError() from None
    data = json.loads(body)
    reason = "unknown" if counts["unknown"] else "down" if counts["down"] else "healthy"
    expected = {
        "revision": "v1",
        "correlation": correlation,
        "reason": reason,
        "decision": "clear" if reason == "healthy" else "review",
    }
    if (
        not isinstance(data, dict)
        or not re.fullmatch(r"[0-9]{1,20}", data.get("execution", ""))
        or data != {**expected, "execution": data["execution"]}
    ):
        raise ValueError("Unexpected workflow result")
    result = {**data, "durationMs": round((time.monotonic() - started) * 1000)}
    if reason != "healthy":
        result["ticketDraft"] = {
            "title": "Review Dnyan service health",
            **counts,
            "affected": outputs[node["_source"]].get("affected", []),
        }
    return result
