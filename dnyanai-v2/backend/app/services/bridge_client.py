"""Async client for internal DnyanAI Bridge /admin/* routes during Phase 2 strangler migration."""
from __future__ import annotations

from typing import Any

import httpx
from fastapi import HTTPException


class BridgeClient:
    """Forwards bridge-owned state/control/autopilot commands to BridgeCore (in-process) or HTTP bridge."""

    def __init__(self, base_url: str, token_fn: Any, *, bridge_core: Any = None) -> None:
        self.base_url = base_url.rstrip("/")
        self._token_fn = token_fn
        self.bridge_core = bridge_core

    async def request(self, route: str, *, method: str = "GET", body: dict[str, Any] | None = None) -> Any:
        if self.bridge_core is not None:
            try:
                return await self.bridge_core.handle_admin_request(route, method=method, body=body)
            except HTTPException:
                raise
            except Exception as exc:
                raise HTTPException(status_code=502, detail=f"standalone bridge error: {exc}") from exc
        timeout = 5.0 if method == "GET" else 120.0
        headers = {"x-admin-token": self._token_fn(), "content-type": "application/json"}
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.request(method, self.base_url + route, headers=headers, json=body)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"bridge unreachable: {exc}") from exc
        try:
            data = resp.json()
        except Exception:
            data = {}
        if not resp.is_success:
            code = resp.status_code if resp.status_code in (400, 404, 405, 409, 422, 503) else 502
            raise HTTPException(status_code=code, detail=data.get("detail") or data.get("error") or f"bridge HTTP {resp.status_code}")
        return data
