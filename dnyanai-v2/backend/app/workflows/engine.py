"""Lightweight typed asyncio + SQLite-checkpointed DAG workflow engine."""
from __future__ import annotations

import json
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import aiosqlite

END = "__END__"


class WorkflowInterrupt(Exception):
    """Raised by a node when human approval, input, or QA sign-off is required."""

    def __init__(self, kind: str, prompt: str, payload: dict[str, Any] | None = None) -> None:
        super().__init__(prompt)
        self.kind = kind
        self.prompt = prompt
        self.payload = payload or {}


@dataclass
class RunRecord:
    run_id: str
    graph_name: str
    status: str  # running | interrupted | completed | failed
    current_node: str
    state: dict[str, Any]
    interrupt_kind: str | None = None
    interrupt_prompt: str | None = None
    interrupt_payload: dict[str, Any] = field(default_factory=dict)
    error: str | None = None
    created_at: float = 0.0
    updated_at: float = 0.0


def checkpoint_json(state):
    if state.get("intent") == "bridge_health" or state.get("qaDirectLane") == "unified":
        state = {k: v for k, v in state.items() if k not in ("qaDirectAnswer", "reply")}
    return json.dumps(state)


class SqliteCheckpointer:
    """WAL-mode SQLite persistence for DAG runs and per-node checkpoints."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._initialized = False

    async def init(self) -> None:
        if self._initialized:
            return
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute("PRAGMA journal_mode=WAL")
            await db.execute("""
                CREATE TABLE IF NOT EXISTS workflow_runs (
                    run_id TEXT PRIMARY KEY,
                    graph_name TEXT NOT NULL,
                    status TEXT NOT NULL,
                    current_node TEXT NOT NULL,
                    state_json TEXT NOT NULL,
                    interrupt_kind TEXT,
                    interrupt_prompt TEXT,
                    interrupt_payload_json TEXT,
                    error TEXT,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                )
            """)
            await db.execute("""
                CREATE TABLE IF NOT EXISTS workflow_checkpoints (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    run_id TEXT NOT NULL,
                    step_idx INTEGER NOT NULL,
                    node_name TEXT NOT NULL,
                    status TEXT NOT NULL,
                    state_json TEXT NOT NULL,
                    created_at REAL NOT NULL
                )
            """)
            await db.commit()
        self._initialized = True

    async def claim_decision(self, rec: RunRecord, revision: float) -> None:
        """Consume an interrupt once, even when two workers read it concurrently."""
        async with aiosqlite.connect(self.db_path) as db:
            cur = await db.execute(
                """UPDATE workflow_runs SET status=?, state_json=?, current_node=?,
                   interrupt_kind=NULL, interrupt_prompt=NULL, interrupt_payload_json='{}', updated_at=?
                   WHERE run_id=? AND graph_name=? AND status='interrupted' AND updated_at=?""",
                (rec.status, checkpoint_json(rec.state), rec.current_node, rec.updated_at,
                 rec.run_id, rec.graph_name, revision),
            )
            if cur.rowcount != 1:
                raise ValueError("Decision already consumed or stale")
            await db.commit()

    async def save_run(self, rec: RunRecord, *, checkpoint: tuple[int, str, str] | None = None) -> None:
        """Commit a step and its resume position together, with one serialization and fsync."""
        await self.init()
        state_json = checkpoint_json(rec.state)
        async with aiosqlite.connect(self.db_path) as db:
            if checkpoint is not None:
                await db.execute(
                    "INSERT INTO workflow_checkpoints (run_id, step_idx, node_name, status, state_json, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (rec.run_id, *checkpoint, state_json, rec.updated_at),
                )
            await db.execute(
                """
                INSERT INTO workflow_runs (
                    run_id, graph_name, status, current_node, state_json,
                    interrupt_kind, interrupt_prompt, interrupt_payload_json,
                    error, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(run_id) DO UPDATE SET
                    status=excluded.status,
                    current_node=excluded.current_node,
                    state_json=excluded.state_json,
                    interrupt_kind=excluded.interrupt_kind,
                    interrupt_prompt=excluded.interrupt_prompt,
                    interrupt_payload_json=excluded.interrupt_payload_json,
                    error=excluded.error,
                    updated_at=excluded.updated_at
                """,
                (
                    rec.run_id, rec.graph_name, rec.status, rec.current_node,
                    state_json, rec.interrupt_kind, rec.interrupt_prompt,
                    json.dumps(rec.interrupt_payload), rec.error, rec.created_at, rec.updated_at,
                ),
            )
            await db.commit()

    async def load_run(self, run_id: str) -> RunRecord | None:
        await self.init()
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = aiosqlite.Row
            async with db.execute("SELECT * FROM workflow_runs WHERE run_id = ?", (run_id,)) as cur:
                row = await cur.fetchone()
        if not row:
            return None
        return RunRecord(
            run_id=row["run_id"],
            graph_name=row["graph_name"],
            status=row["status"],
            current_node=row["current_node"],
            state=json.loads(row["state_json"]),
            interrupt_kind=row["interrupt_kind"],
            interrupt_prompt=row["interrupt_prompt"],
            interrupt_payload=json.loads(row["interrupt_payload_json"] or "{}"),
            error=row["error"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    async def checkpoints(self, run_id: str) -> list[dict[str, Any]]:
        await self.init()
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT step_idx, node_name, status, created_at FROM workflow_checkpoints WHERE run_id = ? ORDER BY id ASC",
                (run_id,),
            ) as cur:
                rows = await cur.fetchall()
        return [dict(r) for r in rows]


NodeFn = Callable[[dict[str, Any]], Awaitable[dict[str, Any] | None]]
RouterFn = Callable[[dict[str, Any]], str]


class StateGraph:
    """Typed async DAG with conditional edges, checkpoints, and interrupt/resume."""

    def __init__(self, name: str, *, checkpointer: SqliteCheckpointer | None = None, max_steps: int = 32) -> None:
        self.name = name
        self.checkpointer = checkpointer
        self.max_steps = max_steps
        self._nodes: dict[str, NodeFn] = {}
        self._edges: dict[str, str] = {}
        self._cond_edges: dict[str, RouterFn] = {}
        self._entry: str = ""

    def add_node(self, name: str, fn: NodeFn) -> StateGraph:
        self._nodes[name] = fn
        return self

    def set_entry_point(self, name: str) -> StateGraph:
        self._entry = name
        return self

    def add_edge(self, src: str, dst: str) -> StateGraph:
        self._edges[src] = dst
        return self

    def add_conditional_edges(self, src: str, router_fn: RouterFn) -> StateGraph:
        self._cond_edges[src] = router_fn
        return self

    def _next_node(self, current: str, state: dict[str, Any]) -> str:
        if current in self._cond_edges:
            return self._cond_edges[current](state)
        return self._edges.get(current, END)

    async def run(
        self, initial_state: dict[str, Any], *, run_id: str | None = None, persist: bool = True
    ) -> RunRecord:
        if not self._entry:
            raise ValueError(f"Graph {self.name} has no entry point")
        rid = run_id or uuid.uuid4().hex[:12]
        now = time.time()
        rec = RunRecord(
            run_id=rid,
            graph_name=self.name,
            status="running",
            current_node=self._entry,
            state=dict(initial_state),
            created_at=now,
            updated_at=now,
        )
        return await self._drive(rec, step_offset=0, checkpointer=self.checkpointer if persist else None)

    async def resume(self, run_id: str, resume_patch: dict[str, Any] | None = None) -> RunRecord:
        if not self.checkpointer:
            raise RuntimeError("Cannot resume without a checkpointer")
        rec = await self.checkpointer.load_run(run_id)
        if not rec:
            raise LookupError(f"Run {run_id} not found")
        if rec.graph_name != self.name or rec.status != "interrupted":
            raise ValueError("Run is not awaiting a decision in this graph")
        field = {"plan_approval": "planApproved", "qa_review":"qaFixApproved", "goal_approval": "approved",
                 "autopilot_proposal": "ownerApproved"}.get(rec.interrupt_kind)
        if not field or not resume_patch or set(resume_patch) != {field} or type(resume_patch[field]) is not bool:
            raise ValueError("A single explicit boolean decision is required")
        revision = rec.updated_at
        approved = resume_patch[field]
        rec.state[field] = approved
        rec.status = "running" if approved else "rejected"
        if not approved:
            rec.state["status"] = "rejected"
        rec.interrupt_kind = None
        rec.interrupt_prompt = None
        rec.interrupt_payload = {}
        rec.current_node = self._next_node(rec.current_node, rec.state) if approved else END
        rec.updated_at = time.time()
        await self.checkpointer.claim_decision(rec, revision)
        if not approved:
            return rec
        existing = await self.checkpointer.checkpoints(run_id)
        return await self._drive(rec, step_offset=len(existing), checkpointer=self.checkpointer)

    async def _drive(self, rec: RunRecord, *, step_offset: int, checkpointer: SqliteCheckpointer | None) -> RunRecord:
        step = step_offset
        while rec.current_node != END:
            if step - step_offset >= self.max_steps:
                rec.status = "failed"
                rec.error = f"Exceeded max_steps ({self.max_steps}) at {rec.current_node}"
                break
            node_name = rec.current_node
            fn = self._nodes.get(node_name)
            if fn is None:
                rec.status = "failed"
                rec.error = f"Unknown node: {node_name}"
                break

            try:
                patch = await fn(rec.state)
                if patch:
                    rec.state.update(patch)
                step += 1
                rec.current_node = self._next_node(node_name, rec.state)
                rec.updated_at = time.time()
                if rec.current_node == END:
                    rec.status = "completed"
                if checkpointer:
                    await checkpointer.save_run(rec, checkpoint=(step, node_name, "completed"))
                if rec.current_node == END:
                    return rec
            except WorkflowInterrupt as intr:
                step += 1
                rec.status = "interrupted"
                rec.interrupt_kind = intr.kind
                rec.interrupt_prompt = intr.prompt
                rec.interrupt_payload = intr.payload
                rec.updated_at = time.time()
                if checkpointer:
                    await checkpointer.save_run(rec, checkpoint=(step, node_name, rec.status))
                return rec
            except Exception as exc:
                step += 1
                rec.status = "timeout" if isinstance(exc, TimeoutError) else "failed"
                rec.error = (str(exc) or type(exc).__name__)[:400]
                rec.updated_at = time.time()
                if checkpointer:
                    await checkpointer.save_run(rec, checkpoint=(step, node_name, rec.status))
                return rec

        if rec.status == "running":
            rec.status = "completed"
        rec.updated_at = time.time()
        if checkpointer:
            await checkpointer.save_run(rec)
        return rec
