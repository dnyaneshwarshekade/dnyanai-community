"""Async proxy to dnyanai-brain with secret redaction."""

from __future__ import annotations

from typing import Any

import httpx
from fastapi import HTTPException

from app.security.brain import brain_headers
from app.security.redact import redact, redact_deep


def brain_mem(m: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(m.get("id") or ""),
        "citation": m.get("citation"),
        "label": m.get("label"),
        "score": None if m.get("score") is None else float(m["score"]),
        "kind": m.get("kind") or "",
        "title": redact(str(m.get("title") or ""))[:300],
        "project": m.get("project") or "",
        "ref": str(m.get("ref") or "")[:80],
        "ts": int(float(m["ts"])) if m.get("ts") else None,
    }


class BrainProxy:
    """Proxies /api/brain/* requests to dnyanai-brain (:8797) and redacts text fields."""

    def __init__(self, base_url_fn: Any) -> None:
        self._base_url_fn = base_url_fn

    async def fetch(
        self,
        path: str,
        *,
        method: str = "GET",
        body: dict[str, Any] | None = None,
        timeout: float = 8.0,
    ) -> tuple[int, Any]:
        base = str(self._base_url_fn() or "http://127.0.0.1:8797").rstrip("/")
        try:
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                resp = await client.request(
                    method,
                    base + path,
                    json=body,
                    headers=brain_headers(base),
                )
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"dnyanbrain unreachable: {exc}") from exc

        try:
            data = resp.json()
        except Exception:
            data = {"error": resp.text[:200]}

        if not resp.is_success and resp.status_code != 202:
            status = resp.status_code if resp.status_code in (400, 403, 404, 409) else 502
            raise HTTPException(status_code=status, detail=data.get("error") or f"dnyanbrain {resp.status_code}")
        return resp.status_code, data

    @staticmethod
    def redact_deep(value: Any) -> Any:
        return redact_deep(value)
