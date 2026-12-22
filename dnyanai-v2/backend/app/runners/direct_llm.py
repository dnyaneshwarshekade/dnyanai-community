"""Brain Direct runner: calls dnyanai-brain /qa, /recall, /shadow, /result, and /feedback."""

from __future__ import annotations

import logging
from typing import Any

import httpx

from app.security.brain import brain_headers

log = logging.getLogger("dnyanai.runner.brain")


class DirectBrainRunner:
    """Async HTTP client for dnyanai-brain (:8797)."""

    def __init__(self, base_url: str = "http://127.0.0.1:8797", mode: str = "inject") -> None:
        self.base_url = base_url.rstrip("/")
        self.mode = mode

    async def post(self, route: str, body: dict[str, Any], *, timeout_s: float = 5.0) -> dict[str, Any] | None:
        if self.mode == "off":
            return None
        try:
            async with httpx.AsyncClient(
                timeout=timeout_s, trust_env=False, headers=brain_headers(self.base_url)
            ) as client:
                resp = await client.post(self.base_url + route, json=body)
            if route in ("/qa", "/recall", "/v2/recall"):
                trace = resp.headers.get("x-request-id")
                log.info("Brain route=%s status=%s trace=%s", route, resp.status_code, trace)
                if not resp.is_success:
                    return {"ok": False, "blocked": True, "traceId": trace}
                return {**resp.json(), "traceId": trace}
            if not resp.is_success:
                return None
            return resp.json()
        except Exception as exc:
            log.debug("brain %s failed: %s", route, exc)
            return None

    async def recall(
        self,
        *,
        text: str,
        principal: str | None = None,
        project: str | None = None,
        who: str | None = None,
        quoted: dict[str, Any] | None = None,
        recent: list[dict[str, Any]] | None = None,
        token_budget: int | None = None,
        chat: str | None = None,
    ) -> dict[str, Any]:
        if self.mode != "inject":
            return {"memories": [], "brief": ""}
        res = await self.post(
            "/v2/recall",
            {
                "text": text,
                "principal": principal or "",
                "chat": chat,
                "project": project,
                "who": who,
                "quoted": quoted,
                "recent": recent,
                "tokenBudget": token_budget,
            },
            timeout_s=8.0,
        )
        return res or {"memories": [], "brief": ""}

    async def answer_qa(
        self,
        *,
        question: str,
        project: str | None = None,
        who: str | None = None,
        chat=None,
        principal=None,
        quoted=None,
        recent=None,
        unified=False,
    ) -> dict[str, Any] | None:
        if self.mode == "off":
            return None
        return await self.post(
            "/qa",
            {
                "question": question,
                "chat": chat,
                "principal": principal,
                "quoted": quoted,
                "recent": recent,
                "project": project,
                "who": who,
                "k": 5,
                "useCache": True,
                **({"unified": True} if unified else {}),
            },
            # Keep the client alive for the primary and fallback QA attempts.
            timeout_s=135.0,
        )

    async def shadow(self, payload: dict[str, Any]) -> None:
        await self.post("/shadow", payload, timeout_s=3.0)

    async def record_result(self, payload: dict[str, Any]) -> None:
        await self.post("/result", payload, timeout_s=3.0)

    async def record_feedback(self, payload: dict[str, Any]) -> None:
        await self.post("/feedback", payload, timeout_s=4.0)
