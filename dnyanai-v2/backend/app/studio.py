"""Versioned Studio graphs. No transaction is held across a connector await."""

import asyncio
import hashlib
import json
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager
from graphlib import CycleError, TopologicalSorter
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.security.redact import redact, redact_deep
from app.services.n8n import CONFIG as N8N_CONFIG

Identifier = Annotated[str, Field(pattern=r"^[A-Za-z0-9_.:-]{1,80}$")]
Position = Annotated[float, Field(ge=-100000, le=100000)]
READS = {"agents", "brain", "services", "schedules", "whatsapp", "alerts"}
APPROVAL_MS = 30 * 60_000


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Node(StrictModel):
    id: Identifier
    label: str = Field(max_length=160)
    kind: Literal["n8n", "trigger", "condition", "approval", "output", "services", "agents", "brain", "ai", "schedules", "whatsapp", "alerts"]
    config: dict = Field(default_factory=dict)
    x: Position = 0.0
    y: Position = 0.0


class Edge(StrictModel):
    source: Identifier
    target: Identifier
    when: Literal["true", "false"] | None = None


class Graph(StrictModel):
    id: Identifier
    name: str = Field(min_length=1, max_length=160)
    nodes: list[Node] = Field(min_length=2, max_length=32)
    edges: list[Edge] = Field(min_length=1, max_length=96)


def now():
    return time.time_ns() // 1_000_000


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False)


def check_payload(obj, limit):
    try:
        text = encode(obj)
    except (RecursionError, ValueError, TypeError) as exc:
        raise ValueError("Expected JSON data") from exc
    if len(text) > limit:
        raise ValueError("Payload too large")
    if redact(text) != text or redact_deep(obj, preserve_keys=frozenset()) != obj:
        raise ValueError("Remove credentials before submitting")


def validate(graph):
    check_payload(graph, 65536)
    try:
        g = Graph.model_validate(graph)
    except ValidationError as exc:
        raise ValueError("Invalid workflow shape, node type or identifier") from exc
    if not g.name.strip():
        raise ValueError("Give the workflow a name")
    nodes = {n.id: n for n in g.nodes}
    if len(nodes) != len(g.nodes) or sum(n.kind == "trigger" for n in g.nodes) != 1:
        raise ValueError("Use unique step IDs and exactly one trigger")
    deps = {key: set() for key in nodes}
    for e in g.edges:
        if e.source not in nodes or e.target not in nodes or e.source in deps[e.target]:
            raise ValueError("Invalid or duplicate connection")
        if e.when and nodes[e.source].kind != "condition":
            raise ValueError("Only conditions can branch on true or false")
        deps[e.target].add(e.source)
    for n in g.nodes:
        if bool(deps[n.id]) == (n.kind == "trigger"):
            raise ValueError("Only the trigger may have no incoming connections")
        c = n.config
        if n.kind == "n8n":
            if c != N8N_CONFIG or len(deps[n.id]) != 1 or nodes[next(iter(deps[n.id]))].kind != "services":
                raise ValueError("Connect the approved n8n revision directly to one Service health step")
            continue
        limits = {
            "ai": {"prompt": 2000, "role": 120},
            "brain": {"project": 40, "query": 2000},
            "condition": {"field": 160, "equals": 2000},
            "output": {"message": 2000},
        }.get(n.kind, {})
        if c.keys() - limits.keys() - {"retry", "timeout"}:
            raise ValueError("Unexpected configuration for " + n.kind)
        for field, limit in limits.items():
            value = c.get(field, "")
            if (
                not isinstance(value, str)
                or len(value) > limit
                or (field in ("prompt", "query", "project") and not value.strip())
            ):
                raise ValueError("Invalid or missing " + field + " for " + n.kind)
        if n.kind == "condition" and not (
            isinstance(c.get("field"), str) and c["field"].strip() and isinstance(c.get("equals"), str)
        ):
            raise ValueError("A condition needs a field and a comparison string")
        timeout, retry = c.get("timeout", 60), c.get("retry", 0)
        if type(timeout) is not int or not 1 <= timeout <= 120:
            raise ValueError("Timeout must be 1–120 seconds")
        if type(retry) is not int or not 0 <= retry <= 2 or (retry and n.kind not in READS):
            raise ValueError("Only read steps support retries, up to two")
    try:
        tuple(TopologicalSorter(deps).static_order())
    except CycleError as exc:
        raise ValueError("Remove the cycle from the workflow") from exc
    return g.model_dump(exclude_none=True)


class Studio:
    def __init__(self, state_dir: Path):
        state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = state_dir / "studio.sqlite"
        if not self.path.exists():
            self.path.touch(mode=0o600, exist_ok=True)
        with self._transaction() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS releases(
                id TEXT, version INTEGER, graph TEXT NOT NULL, PRIMARY KEY(id,version))""")
            db.execute("""CREATE TABLE IF NOT EXISTS runs(
                id TEXT PRIMARY KEY, actor TEXT, request TEXT, fingerprint TEXT,
                status TEXT, updated INTEGER, body TEXT NOT NULL, UNIQUE(actor,request))""")

    @contextmanager
    def _transaction(self):
        with closing(sqlite3.connect(self.path, timeout=2)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    @staticmethod
    def _head(db, key):
        return db.execute(
            "SELECT version,graph FROM releases WHERE id=? ORDER BY version DESC LIMIT 1", (key,)
        ).fetchone()

    @staticmethod
    def _workflow(graph, version):
        return dict(
            id=graph["id"], name=graph["name"], graph=graph, version=version, versions=list(range(version, 0, -1))
        )

    def snapshot(self):
        with self._transaction() as db:
            for (body,) in db.execute(
                "SELECT body FROM runs WHERE status IN ('waiting','running') AND updated<=?", (now() - APPROVAL_MS,)
            ).fetchall():
                run = json.loads(body)
                if run["status"] == "waiting" and run["expires"] <= now():
                    self._fail(run, "Approval expired")
                elif run["status"] == "running" and run["updatedAt"] <= now() - 7200000:
                    self._fail(run, "Interrupted execution. Reconcile before starting another run.")
                else:
                    continue
                self._write(db, run)
            workflows = [
                self._workflow(json.loads(body), v)
                for v, body in db.execute(
                    """SELECT version,graph FROM releases r WHERE version=(
                    SELECT max(version) FROM releases WHERE id=r.id) ORDER BY rowid DESC"""
                )
            ]
            runs = [
                json.loads(row[0])
                for row in db.execute("""SELECT body FROM runs WHERE status IN ('waiting','running') OR rowid IN
                   (SELECT rowid FROM runs ORDER BY updated DESC,rowid DESC LIMIT 50)
                   ORDER BY updated DESC,rowid DESC""")
            ]
        return dict(workflows=workflows, runs=runs)

    def publish(self, graph, expected: int):
        graph = validate(graph)
        with self._transaction() as db:
            head = self._head(db, graph["id"])
            if type(expected) is not int or expected != (head[0] if head else 0):
                raise ValueError("Workflow changed. Reload before publishing.")
            version = expected + 1
            db.execute("INSERT INTO releases VALUES(?,?,?)", (graph["id"], version, encode(graph)))
            # A published revision supersedes unconsumed approvals, even after a rollback.
            for (body,) in db.execute("SELECT body FROM runs WHERE status='waiting'").fetchall():
                run = json.loads(body)
                if run["workflowId"] == graph["id"]:
                    self._fail(run, "Workflow superseded")
                    self._write(db, run)
        return self._workflow(graph, version)

    def version(self, id, version):
        with self._transaction() as db:
            row = db.execute("SELECT graph FROM releases WHERE id=? AND version=?", (id, version)).fetchone()
        if not row:
            raise KeyError("Unknown workflow version")
        return json.loads(row[0])

    def rollback(self, id, version, expected):
        return self.publish(self.version(id, version), expected)

    @staticmethod
    def _event(run, key, status, output):
        run["events"].append(dict(node=key, status=status, at=now(), output=output))

    def _fail(self, run, message):
        self._event(run, run.get("waitingNode", ""), "failed", {"error": message})
        run.update(status="failed", waitingNode="")

    @staticmethod
    def _write(db, run):
        run["updatedAt"] = now()
        db.execute(
            "UPDATE runs SET body=?,status=?,updated=? WHERE id=?",
            (encode(run), run["status"], run["updatedAt"], run["id"]),
        )

    def _save(self, run):
        with self._transaction() as db:
            if db.execute("SELECT status FROM runs WHERE id=?", (run["id"],)).fetchone()[0] != "running":
                raise ValueError("Execution is no longer running")
            if not run["simulate"] and self._head(db, run["workflowId"])[0] != run["version"]:
                self._fail(run, "Workflow superseded")
            self._write(db, run)

    async def run(self, graph, inputs, simulate, execute, actor, request_id, expected=None):
        graph = validate(graph)
        if not actor or not isinstance(inputs, dict) or type(simulate) is not bool:
            raise ValueError("Actor, inputs and simulation mode required")
        if not isinstance(request_id, str) or not request_id.strip() or len(request_id) > 160:
            raise ValueError("A request ID is required")
        if redact(request_id) != request_id:
            raise ValueError("Remove credentials from the request ID")
        check_payload(inputs, 8192)
        fingerprint = hashlib.sha256(encode([graph, inputs, simulate]).encode()).hexdigest()
        with self._transaction() as db:
            old = db.execute(
                "SELECT fingerprint,body FROM runs WHERE actor=? AND request=?", (actor, request_id)
            ).fetchone()
            if old:
                if old[0] != fingerprint:
                    raise ValueError("Request ID already used for different input")
                return json.loads(old[1])
            head = self._head(db, graph["id"])
            if not simulate and (
                not head or head[1] != encode(graph) or (expected is not None and head[0] != expected)
            ):
                raise ValueError("Publish this workflow before execution")
            version = head[0] if head and head[1] == encode(graph) else 0
            run = dict(
                id=uuid.uuid4().hex,
                workflowId=graph["id"],
                version=version,
                graph=graph,
                status="running",
                startedAt=now(),
                updatedAt=now(),
                requestId=request_id,
                actor=actor,
                inputs=inputs,
                simulate=simulate,
                events=[],
                waitingNode="",
            )
            db.execute(
                "INSERT INTO runs VALUES(?,?,?,?,?,?,?)",
                (run["id"], actor, request_id, fingerprint, "running", run["updatedAt"], encode(run)),
            )
        return await self._drive(run, execute)

    async def decide(self, run_id, approved, execute, actor, node_id=None):
        with self._transaction() as db:
            row = db.execute("SELECT body FROM runs WHERE id=? AND actor=?", (run_id, actor)).fetchone()
            if not row:
                raise KeyError("Unknown run")
            run = json.loads(row[0])
            if run["status"] != "waiting" or type(approved) is not bool:
                raise ValueError("No pending decision")
            key = run["waitingNode"]
            count = sum(n["kind"] == "approval" for n in run["graph"]["nodes"])
            if (count > 1 or node_id is not None) and key != node_id:
                raise ValueError("Approval step changed")
            if now() >= run["expires"] or self._head(db, run["workflowId"])[0] != run["version"]:
                self._fail(run, "Expired approval or superseded workflow")
            else:
                self._event(run, key, "completed" if approved else "rejected", dict(approved=approved, actor=actor))
                run.update(status="running" if approved else "rejected", waitingNode="")
                run.pop("expires")
            self._write(db, run)
        return await self._drive(run, execute)

    async def _drive(self, run, execute):
        try:
            while run["status"] == "running":
                already_saved = await self._wave(run, execute)
                if not already_saved:
                    self._save(run)
        except asyncio.CancelledError:
            self._fail(run, "Execution interrupted. Check connector receipts before starting another run.")
            self._save(run)
            raise
        return run

    async def _wave(self, run, execute):
        """Barrier between waves. Joins wait for all parents, including skipped branches."""
        nodes = run["graph"]["nodes"]
        incoming = {n["id"]: [] for n in nodes}
        for edge in run["graph"]["edges"]:
            incoming[edge["target"]].append(edge)
        finished = {e["node"]: e for e in run["events"] if e["status"] in ("completed", "skipped")}
        outputs = {k: e["output"] for k, e in finished.items() if e["status"] == "completed"}
        if len(finished) == len(nodes):
            run["status"] = "completed"
            return
        ready = []

        def matched(edge):
            source = edge["source"]
            return source in outputs and (not edge.get("when") or outputs[source]["result"] == (edge["when"] == "true"))

        for n in nodes:
            key = n["id"]
            parents = incoming[key]
            if key in finished or not all(e["source"] in finished for e in parents):
                continue
            if parents and not any(matched(e) for e in parents):
                self._event(run, key, "skipped", {})
            elif n["kind"] == "approval" and not run["simulate"]:
                run.update(status="waiting", waitingNode=key, expires=now() + APPROVAL_MS)
                self._event(run, key, "waiting", {"summary": n["label"]})
                return
            else:
                ready.append(n)
        if not ready:
            return
        for n in ready:
            self._event(run, n["id"], "running", {})
        self._save(run)
        if run["status"] != "running":
            return True
        slots = asyncio.Semaphore(4)

        async def step(n):
            async with slots:
                # Restrict connector context to ancestors. Do not expose a sibling's result.
                seen = set()

                def visit(key):
                    for e in incoming[key]:
                        parent = e["source"]
                        if parent in outputs and parent not in seen:
                            seen.add(parent)
                            visit(parent)

                visit(n["id"])
                if n["kind"] == "services" and any(
                    child["kind"] == "n8n" and incoming[child["id"]][0]["source"] == n["id"] for child in nodes
                ):
                    n = {**n, "_triage": True}
                if n["kind"] == "n8n":
                    n = {**n, "_source": incoming[n["id"]][0]["source"], "_correlation": run["id"] + "." + n["id"]}
                await self._execute(run, n, {k: v for k, v in outputs.items() if k in seen}, execute)

        await asyncio.gather(*(step(n) for n in ready))

    async def _execute(self, run, node, outputs, execute):
        key, kind, c = node["id"], node["kind"], node["config"]
        inputs = run["inputs"]
        for attempt in range(c.get("retry", 0) + 1):
            try:
                if kind == "trigger":
                    result = {"summary": "Triggered"}
                elif kind == "condition":
                    field = c["field"]
                    value = inputs.get(field)
                    if "." in field:
                        source, _, attr = field.rpartition(".")
                        if any(n["id"] == source for n in run["graph"]["nodes"]):
                            value = outputs.get(source, {}).get(attr)
                    result = {"result": value is not None and str(value) == c["equals"]}
                elif kind == "approval":
                    result = {"summary": "Simulated approval", "approved": True}
                else:
                    async with asyncio.timeout(c.get("timeout", 60)):
                        result = await execute(node, inputs, outputs, run["simulate"])
                if not isinstance(result, dict) or len(encode(result)) > 16384:
                    raise ValueError("Invalid connector response")
                self._event(run, key, "completed", redact_deep(result, preserve_keys=frozenset()))
                return
            except (TimeoutError, ConnectionError):
                if attempt < c.get("retry", 0):
                    self._event(run, key, "retrying", {"attempt": attempt + 1})
                    await asyncio.sleep(0.2 * 2**attempt)
                    continue
                error = "Connector timed out or unavailable"
            except Exception:
                # Connector exceptions may include prompt data or credentials.
                error = "Step failed. Check provider availability and configuration."
            run["status"] = "failed"
            self._event(run, key, "failed", {"error": error})
            return
