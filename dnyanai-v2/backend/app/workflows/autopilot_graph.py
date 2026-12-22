"""Checkpointed Autopilot DAG: sensors -> diagnose -> propose -> interrupt_owner -> execute -> verify -> learn."""
from __future__ import annotations

import os
import time
from collections.abc import Awaitable, Callable
from typing import Any

from app.workflows.engine import END, SqliteCheckpointer, StateGraph, WorkflowInterrupt


def run_local_sensors(cfg: dict[str, Any]) -> list[dict[str, Any]]:
    """Deterministic zero-LLM host sensors (disk, memory)."""
    findings: list[dict[str, Any]] = []
    sn = (cfg.get("autopilot") or {}).get("sensors") or {}
    disk_warn = float(sn.get("diskWarnPct") or 85)
    disk_crit = float(sn.get("diskCritPct") or 95)
    for path in sn.get("diskPaths") or ["/"]:
        try:
            st = os.statvfs(path)
            used = st.f_blocks - st.f_bfree
            avail = used + st.f_bavail
            pct = round((100.0 * used) / max(avail, 1), 1)
            if pct >= disk_crit:
                findings.append({"key": f"disk:{path}", "severity": "crit", "summary": f"Disk {path} at {pct}% (>= {disk_crit}%)"})
            elif pct >= disk_warn:
                findings.append({"key": f"disk:{path}", "severity": "warn", "summary": f"Disk {path} at {pct}% (>= {disk_warn}%)"})
        except OSError:
            continue
    return findings


def build_autopilot_graph(
    *,
    checkpointer: SqliteCheckpointer,
    cfg_fn: Callable[[], dict[str, Any]],
    diagnose_fn: Callable[[list[dict[str, Any]]], Awaitable[dict[str, Any]]] | None = None,
    execute_fn: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
) -> StateGraph:
    """Build the Autopilot self-healing & proposal approval DAG."""
    g = StateGraph("autopilot_graph", checkpointer=checkpointer, max_steps=12)

    async def sensors(state: dict[str, Any]) -> dict[str, Any]:
        findings = state.get("findings") if state.get("findings") is not None else run_local_sensors(cfg_fn())
        return {"findings": findings}

    async def diagnose(state: dict[str, Any]) -> dict[str, Any]:
        findings = state.get("findings") or []
        if not findings:
            return {"proposal": None}
        if diagnose_fn:
            prop = await diagnose_fn(findings)
            return {"proposal": prop}
        return {
            "proposal": {
                "id": f"prop-{int(time.time())}",
                "summary": findings[0]["summary"],
                "actionClass": "restart_service",
                "mode": "ask",
            }
        }

    async def propose(state: dict[str, Any]) -> dict[str, Any]:
        prop = state.get("proposal")
        if not prop:
            return {}
        if prop.get("mode") == "never" or prop.get("actionClass") in {"delete_data", "secrets"}:
            raise ValueError("Forbidden proposal")
        if prop.get("mode", "ask") != "auto" and not state.get("ownerApproved"):
            raise WorkflowInterrupt(
                "autopilot_proposal",
                f"🛡️ Autopilot proposal `{prop['id']}`: {prop['summary']}. Approve or decline from WhatsApp/Dashboard.",
                prop,
            )
        return {"ownerApproved": True}

    async def execute(state: dict[str, Any]) -> dict[str, Any]:
        if not state.get("ownerApproved") or not state.get("proposal"):
            return {"executed": False}
        if execute_fn:
            res = await execute_fn(state["proposal"])
            if res.get("ok") is not True:
                raise RuntimeError("Action failed")
            return {"executed": True, "outcome": res.get("outcome") or "done"}
        raise RuntimeError("No action executor configured")

    async def learn(state: dict[str, Any]) -> dict[str, Any]:
        return {"learnedAt": int(time.time() * 1000)}

    g.add_node("sensors", sensors)
    g.add_node("diagnose", diagnose)
    g.add_node("propose", propose)
    g.add_node("execute", execute)
    g.add_node("learn", learn)

    g.set_entry_point("sensors")
    g.add_conditional_edges("sensors", lambda s: "diagnose" if s.get("findings") else END)
    g.add_conditional_edges("diagnose", lambda s: "propose" if s.get("proposal") else END)
    g.add_edge("propose", "execute")
    g.add_edge("execute", "learn")
    g.add_edge("learn", END)
    return g
