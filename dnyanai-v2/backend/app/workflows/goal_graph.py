"""Checkpointed Goal DAG: plan -> risk_gate -> build -> independent_verify -> record_lesson."""
from __future__ import annotations

import time
from collections.abc import Awaitable, Callable
from typing import Any

from app.workflows.engine import END, SqliteCheckpointer, StateGraph, WorkflowInterrupt

NEVER_ACTIONS = frozenset({"delete_data", "secrets"})


def build_goal_graph(
    *,
    checkpointer: SqliteCheckpointer,
    plan_fn: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
    build_fn: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
    verify_fn: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]],
    lesson_fn: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> StateGraph:
    """Build autonomous goal DAG with mandatory risk gate & independent verifier."""
    g = StateGraph("goal_graph", checkpointer=checkpointer, max_steps=16)

    async def plan(state: dict[str, Any]) -> dict[str, Any]:
        res = await plan_fn(state)
        return {
            "steps": res.get("steps") or [],
            "actionClass": res.get("actionClass") or "modify_code",
            "critical": bool(res.get("critical")),
        }

    async def risk_gate(state: dict[str, Any]) -> dict[str, Any]:
        ac = state.get("actionClass") or "modify_code"
        if ac in NEVER_ACTIONS or (state.get("policy") or {}).get(ac) == "never":
            return {"status": "rejected", "reason": f'Action class "{ac}" is permanently forbidden (policy=never).'}
        policy_mode = (state.get("policy") or {}).get(ac, "ask")
        if (state.get("critical") or policy_mode != "auto") and not state.get("approved"):
            raise WorkflowInterrupt(
                "goal_approval",
                f"🎯 Goal `{state.get('goalId', '?')}` needs confirmation ({ac}). Reply *ok {state.get('goalId', '')}* or *no {state.get('goalId', '')}*.",
                {"goalId": state.get("goalId"), "actionClass": ac, "critical": state.get("critical")},
            )
        return {"approved": True}

    async def build(state: dict[str, Any]) -> dict[str, Any]:
        res = await build_fn(state)
        if res.get("ok") is not True or not str(res.get("output") or "").strip():
            raise RuntimeError("Goal build failed or supplied no evidence")
        return {"buildOutput": res["output"], "buildOk": True}

    async def independent_verify(state: dict[str, Any]) -> dict[str, Any]:
        res = await verify_fn(state)
        attempt = int(state.get("verifyAttempt") or 0) + 1
        passed = res.get("ok") is True
        if not passed and attempt >= 2:
            raise RuntimeError("Independent verification failed after retry")
        return {"verified": passed, "verifyAttempt": attempt, "verifyError": res.get("error") or ""}

    async def record_lesson(state: dict[str, Any]) -> dict[str, Any]:
        if lesson_fn:
            await lesson_fn(state)
        return {"completedAt": int(time.time() * 1000)}

    g.add_node("plan", plan)
    g.add_node("risk_gate", risk_gate)
    g.add_node("build", build)
    g.add_node("independent_verify", independent_verify)
    g.add_node("record_lesson", record_lesson)

    g.set_entry_point("plan")
    g.add_edge("plan", "risk_gate")
    g.add_conditional_edges("risk_gate", lambda s: END if s.get("status") == "rejected" else "build")
    g.add_edge("build", "independent_verify")
    g.add_conditional_edges(
        "independent_verify",
        lambda s: "record_lesson" if (s.get("verified") or int(s.get("verifyAttempt") or 0) >= 2) else "build",
    )
    g.add_edge("record_lesson", END)
    return g
