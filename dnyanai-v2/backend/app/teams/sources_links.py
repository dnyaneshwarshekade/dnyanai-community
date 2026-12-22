"""Resolve T3 thread/run identity and child ancestry within a read transaction."""

from __future__ import annotations

import sqlite3
from collections import defaultdict
from dataclasses import dataclass, field

from app.services.agents import HELPER_TITLE
from app.teams import sources_safe as safe
from app.teams.sources_core import (
    TERMINAL,
    Batch,
    Claim,
    Context,
    apply_office,
    columns,
    emit,
    employee,
    epoch_ms,
    office_column,
    opaque,
    origin,
    project_fields,
    state,
)
from app.teams.sources_items import ITEMS

THREADS = "orchestration_v2_projection_threads"
RUNS = "orchestration_v2_projection_runs"
CHILDREN = "orchestration_v2_projection_subagents"


@dataclass
class Thread:
    id: str
    project: str | None
    helper: bool
    parent: str | None
    created: int | None
    source: str


@dataclass
class Run:
    thread: str
    id: str
    requested: int
    start: int | None
    end: int | None
    status: str
    provider: str | None
    model: str | None
    source: str
    hints: list[str] = field(default_factory=list)
    priority: str | None = None
    updated: int | None = None
    office: str | None = None

    @property
    def key(self):
        return opaque("run", self.thread, self.id)


@dataclass(frozen=True)
class Link:
    parent: str
    run: str
    child: str
    start: int
    end: int | None
    status: str
    correlation: str
    provider: str | None = None
    model: str | None = None


def _get(cols: set[str], field: str, default="NULL") -> str:
    # All SQL identifiers and expressions here are private constants.
    return field if field in cols else default


def _json(cols: set[str], field: str) -> str:
    return (
        f"CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.{field}') END"
        if "payload_json" in cols
        else "NULL"
    )


def _source(cols: set[str]) -> str:
    """Project only explicit origin markers. Never read an issue title, URL or body."""
    if "payload_json" not in cols:
        return "NULL"
    marker = """CASE
        WHEN length(json_extract(payload_json,'$.monitoringAlertId'))>0 THEN 'monitor'
        WHEN length(json_extract(payload_json,'$.scheduledTaskId'))>0 THEN 'schedule'
        WHEN length(json_extract(payload_json,'$.githubIssueId'))>0 THEN 'github'
        ELSE coalesce(json_extract(payload_json,'$.creationSource.kind'),
                      json_extract(payload_json,'$.creationSource.type'),
                      json_extract(payload_json,'$.creationSource'),
                      json_extract(payload_json,'$.source')) END"""
    return f"CASE WHEN json_valid(payload_json) THEN {marker} END"


def read_threads(db: sqlite3.Connection) -> dict[str, Thread]:
    cols = columns(db, THREADS)
    if "thread_id" not in cols:
        raise sqlite3.DatabaseError("Missing T3 thread projection")
    where = "WHERE deleted_at IS NULL" if "deleted_at" in cols else ""
    result = {}
    for item in db.execute(f"""SELECT thread_id, {_get(cols, "project_id")}, substr({_get(cols, "title")},1,64),
                               {_json(cols, "lineage.parentThreadId")}, {_json(cols, "lineage.relationshipToParent")},
                               {_get(cols, "created_at")}, {_source(cols)}
                               FROM {THREADS} {where}"""):
        tid, pid, title, parent, rel, created, kind = item
        if not tid:
            continue
        # A fork or shared project must not become a delegation.
        if rel not in {"subagent", "delegated", "child", "delegate", "delegation", None}:
            parent = None
        result[tid] = Thread(
            tid,
            pid,
            bool(HELPER_TITLE.match(title or "")),
            parent,
            epoch_ms(created),
            origin(kind),
        )
    return result


def read_runs(db: sqlite3.Connection, threads: dict[str, Thread]) -> dict[tuple, Run]:
    cols = columns(db, RUNS)
    if not {"thread_id", "run_id", "status", "requested_at"} <= cols:
        raise sqlite3.DatabaseError("Missing T3 run projection")
    result = {}
    first = {}
    provider = _get(cols, "provider_instance_id", _get(cols, "provider"))
    if {"provider", "provider_instance_id"} <= cols:
        provider = "coalesce(provider_instance_id,provider)"
    for row in db.execute(f"""SELECT thread_id,run_id,status,requested_at,{_get(cols, "completed_at")},
                              {_json(cols, "startedAt")},{provider},{_json(cols, "modelSelection.model")},
                              {_json(cols, "priority")},{_source(cols)},
                              {_get(cols, "updated_at", _json(cols, "updatedAt"))},
                              {office_column() if "payload_json" in cols else "NULL"}
                              FROM {RUNS}"""):
        tid, rid, raw, created, ended, started, prov, model, priority, source, updated, office = row
        request = epoch_ms(created)
        if tid not in threads or not rid or not request:
            continue
        first[tid] = min(first.get(tid, (request, rid)), (request, rid))
        source = origin(source, "")
        priority = str(priority).lower()
        priority = priority if priority in {"critical", "high", "normal", "low", "medium"} else None
        result[(tid, rid)] = Run(
            tid,
            rid,
            request,
            epoch_ms(started),
            epoch_ms(ended),
            state(raw),
            safe.provider(prov),
            safe.model(model),
            source,
            priority=priority,
            updated=epoch_ms(updated),
            office=office,
        )
    # Creation metadata identifies the initial request only. Follow-ups can
    # have an unrelated origin even when a thread is deliberately reused.
    for (tid, rid), run in result.items():
        if not run.source:
            run.source = threads[tid].source if first[tid][1] == rid else "T3"
    return result


def origins(db: sqlite3.Connection, runs: dict[tuple, Run], claims: dict[str, Claim]):
    """Source attribution is per run. MCP alone never implies a WhatsApp request."""
    seen = set()
    reserved = {claim.match_key for claim in claims.values()}
    for row in db.execute(f"""SELECT thread_id, run_id, {_source({"payload_json"})},
                                CASE WHEN json_extract(payload_json,'$.creationSource') IN ('web','mobile','manual')
                                         AND json_extract(payload_json,'$.createdBy')='user'
                                     THEN substr(json_extract(payload_json,'$.text'),1,1200) END
                              FROM {ITEMS} WHERE type='user_message' AND json_valid(payload_json)
                              ORDER BY updated_at,turn_item_id"""):
        tid, rid, source, text = row
        run = runs.get((tid, rid))
        if not run or run.key in seen:
            continue
        seen.add(run.key)
        run.source = origin(source, run.source)
        # Only a fixed technical vocabulary may escape this loop.
        if safe.digest(tid) not in reserved and run.source in {"Manual", "T3"}:
            run.hints = safe.hints(text)


def _parents(db, threads: dict[str, Thread], runs: dict[tuple, Run], items: bool) -> dict[str, Link]:
    candidates = defaultdict(set)
    cols = columns(db, CHILDREN)
    if {"thread_id", "run_id", "child_thread_id", "started_at", "status"} <= cols:
        provider = _get(cols, "provider_instance_id", _get(cols, "provider"))
        for row in db.execute(f"""SELECT thread_id,run_id,child_thread_id,started_at,
                                  {_get(cols, "completed_at")},status,{provider},
                                  {_json(cols, "modelSelection.model")} FROM {CHILDREN}"""):
            parent, run, child, start, end, status, provider_name, model = row
            at = epoch_ms(start)
            if at and child in threads and (parent, run) in runs:
                candidates[child].add(
                    Link(
                        parent,
                        run,
                        child,
                        at,
                        epoch_ms(end),
                        state(status),
                        "subagent_projection",
                        safe.provider(provider_name),
                        safe.model(model),
                    )
                )
    if items:
        indexed = set(candidates)
        for row in db.execute(f"""SELECT thread_id,run_id,json_extract(payload_json,'$.childThreadId'),
                                       json_extract(payload_json,'$.startedAt'),json_extract(payload_json,'$.completedAt'),
                                       updated_at,status FROM {ITEMS}
                                       WHERE type='subagent' AND json_valid(payload_json)"""):
            parent, run, child, start, end, updated, status = row
            at = epoch_ms(start) or epoch_ms(updated)
            end = epoch_ms(end) or (epoch_ms(updated) if state(status) in TERMINAL else None)
            if at and child not in indexed and child in threads and (parent, run) in runs:
                candidates[child].add(Link(parent, run, child, at, end, state(status), "subagent_item"))
    by_thread = defaultdict(list)
    for run in runs.values():
        by_thread[run.thread].append(run)
    for tid, t in threads.items():
        if not t.parent or tid in candidates or not t.created or t.parent not in threads:
            continue
        # A lineage edge without a run key is inferred only from a single compatible run.
        valid = [r for r in by_thread[t.parent] if r.requested <= t.created and (r.end is None or t.created <= r.end)]
        if len(valid) == 1:
            r = valid[0]
            candidates[tid].add(Link(t.parent, r.id, tid, t.created, None, "unknown", "inferred_lineage"))
    unique = {key: next(iter(values)) for key, values in candidates.items() if len(values) == 1}
    safe_links = {}
    for tid, link in unique.items():
        seen = set()
        node = tid
        while node in unique and node not in seen and len(seen) < 64:
            seen.add(node)
            node = unique[node].parent
        if node not in unique:
            safe_links[tid] = link
    return safe_links


def _owners(runs: dict[tuple, Run], claims: dict[str, Claim]) -> dict[str, tuple[Claim, str]]:
    """Prefer exact receipts. An elapsed-time match must be unique in both directions."""
    by_thread = defaultdict(list)
    keys = {run.key for run in runs.values()}
    for run in runs.values():
        by_thread[safe.digest(run.thread)].append(run)
    exact = defaultdict(list)
    timed = defaultdict(list)
    for claim in claims.values():
        if claim.receipt:
            if claim.receipt in keys:
                exact[claim.receipt].append(claim)
            continue
        # Intervals come from millisecond or fractional-second timestamps.
        # A rounded WACLI timestamp is never used as a join boundary. An open
        # workflow must not consume every subsequent run on that same thread.
        if not claim.match_key or claim.end is None:
            continue
        matches = [
            r
            for r in by_thread[claim.match_key]
            if claim.start <= r.requested <= claim.end and r.source in {"T3", claim.source}
        ]
        if len(matches) == 1:
            timed[matches[0].key].append(claim)
        elif matches:
            # Mark every ambiguous match ineligible for a second time-based claim.
            for r in matches:
                timed[r.key].append(None)
    owners = {key: (rows[0], "recorded_receipt") for key, rows in exact.items() if len(rows) == 1}
    owners.update(
        {
            key: (rows[0], "inferred_window")
            for key, rows in timed.items()
            if key not in exact and len(rows) == 1 and rows[0]
        }
    )
    return owners


class Family:
    """One in-memory request graph. IDs and aliases are opaque outside this graph."""

    def __init__(self, db, threads: dict[str, Thread], claims: dict[str, Claim], items: bool):
        self.threads = threads
        self.runs = read_runs(db, threads)
        if items:
            origins(db, self.runs, claims)
        self.links = _parents(db, threads, self.runs, items)
        self.owners = _owners(self.runs, claims)
        self.contexts = {}
        self.aliases = {}
        self.parents = {}
        self.by_thread = defaultdict(list)
        for run in self.runs.values():
            self.by_thread[run.thread].append(run)
        self.run_links = {}
        self.native = set()
        self.boundaries = {}
        for tid, link in self.links.items():
            parent = self.runs[link.parent, link.run]
            end = link.end or parent.end
            # A specific parent/child relationship is not proof that a later
            # manual request, timer or unrelated Bridge receipt was delegated.
            candidates = sorted(self.by_thread.get(tid, []), key=lambda r: (r.requested, r.id))
            delegated = False
            for run in candidates:
                if run.requested < link.start:
                    continue
                if end is not None and run.requested > end:
                    break
                if run.key in self.owners or run.source not in {"T3", parent.source} or (end is None and delegated):
                    # Stop unscoped items from leaking across the task boundary.
                    end = run.requested - 1
                    break
                self.run_links[tid, run.id] = link
                delegated = True
            if not delegated:
                self.native.add(tid)
            self.boundaries[tid] = end
        for key, run in self.runs.items():
            self.contexts[key] = self.context(run.thread, run)
        for tid, link in self.links.items():
            self.contexts[(tid, None)] = self.context(tid, None)
            self.parents[tid] = self.contexts[(link.parent, link.run)]

    def context(self, tid: str, run: Run | None):
        t = self.threads[tid]
        link = self.run_links.get((tid, run.id)) if run else self.links.get(tid)
        root_run = run
        helper = t.helper
        p = link
        correlation = "recorded"
        while p:
            root_run = self.runs[p.parent, p.run]
            if correlation == "recorded" or p.correlation.startswith("inferred"):
                correlation = p.correlation
            helper = helper or self.threads[p.parent].helper
            p = self.run_links.get((p.parent, p.run))
        assert root_run is not None
        root = root_run.key
        source = root_run.source
        if root in self.owners:
            owner, association = self.owners[root]
            if not link or association.startswith("inferred"):
                correlation = association
            self.aliases[root] = owner.root
            root, source = owner.root, owner.source
        if run and run.key != root:
            self.aliases[run.key] = root
        meta = {"helper": helper, "origin": "T3", "correlation": correlation}
        fields = {**employee(tid, helper=helper), **project_fields(t.project)}
        if run:
            fields.update(provider=run.provider, model=run.model)
        elif link:
            fields.update(provider=link.provider, model=link.model)
        if link:
            fields.update(
                parent_thread_id=safe.thread_id(link.parent),
                assigned_by=employee(link.parent, helper=self.threads[link.parent].helper)["agent_name"],
            )
            meta.update(relationship="child", parent_run=opaque("run", link.parent, link.run))
        if link and not run:
            return Context(root, source, fields, meta, link.start, self.boundaries[tid])
        return Context(root, source, fields, meta)

    def expand(self, changed: set[str]):
        # A late parent or child link can change which request owns previously observed work.
        family = set(changed)
        for child in self.links:
            chain = {child}
            current = child
            while current in self.links:
                current = self.links[current].parent
                chain.add(current)
            if chain & changed:
                family.update(chain)
        return family

    def emit(self, batch: Batch, affected: set[str]):
        batch.aliases.update(self.aliases)
        for tid in sorted(affected):
            for run in self.by_thread.get(tid, []):
                self._emit_run(batch, run)
            if tid in self.links:
                self._emit_delegation(batch, self.links[tid])

    def _emit_run(self, batch: Batch, run: Run):
        ctx = self.contexts[(run.thread, run.id)]
        first = len(batch.events)
        root = ctx.root == run.key
        meta = {"root_agent": root}
        hints = run.hints if root else []
        # A future error/result must not be visible at request or execution start.
        queued = run.status == "queued" or (run.start and run.start > run.requested)
        status = "queued" if queued else "running"
        emit(
            batch,
            ctx.event(
                run.key,
                "request",
                run.requested,
                "run",
                status,
                "Run requested",
                event="request",
                start=run.requested,
                meta=meta,
                hints=hints,
                priority=run.priority,
            ),
        )
        if run.start and run.start > run.requested:
            emit(
                batch,
                ctx.event(
                    run.key,
                    "start",
                    run.start,
                    "run",
                    "running",
                    "Execution started",
                    start=run.start,
                    meta=meta,
                    hints=hints,
                    priority=run.priority,
                ),
            )
        if run.status in {"waiting", "blocked"} and run.updated and run.updated >= (run.start or run.requested):
            label = "Run waiting for input" if run.status == "waiting" else "Run blocked"
            emit(
                batch,
                ctx.event(run.key, "wait", run.updated, "run", run.status, label,
                          start=run.start or run.requested, meta=meta, priority=run.priority),
            )
        if run.status in TERMINAL and run.end:
            label = {"completed": "Run completed", "failed": "Run failed", "cancelled": "Run cancelled"}[run.status]
            emit(
                batch,
                ctx.event(
                    run.key,
                    "end",
                    run.end,
                    "run",
                    run.status,
                    label,
                    start=run.start or run.requested,
                    meta=meta,
                    hints=hints,
                    priority=run.priority,
                    error_summary=label if run.status == "failed" else None,
                    result_summary=label if run.status == "completed" else None,
                ),
            )
        apply_office(batch, first, run.office, run.updated or run.end)

    def _emit_delegation(self, batch: Batch, link: Link):
        parent = self.parents[link.child]
        child = self.contexts[(link.child, None)]
        record = opaque("delegation", link.parent, link.run, link.child)
        meta = {
            "relationship": "delegation",
            "child_thread_id": safe.thread_id(link.child),
            "correlation": link.correlation,
            "helper": child.meta["helper"],
        }
        fields = {"assigned_by": parent.fields["agent_name"], "assigned_to": child.fields["agent_name"]}
        emit(
            batch,
            parent.event(
                record,
                "start",
                link.start,
                "delegation",
                "running" if link.status != "unknown" else "unknown",
                "Child agent assigned",
                start=link.start,
                event="delegation",
                meta=meta,
                **fields,
            ),
        )
        native = link.child in self.native
        child_record = opaque("child", link.child)
        if native and link.status != "unknown":
            emit(
                batch,
                child.event(
                    child_record, "start", link.start, "run", "running", "Child execution started", start=link.start
                ),
            )
        if link.status in TERMINAL and link.end:
            label = "Child returned a result" if link.status == "completed" else "Child execution " + link.status
            if native:
                emit(batch, child.event(child_record, "end", link.end, "run", link.status, label, start=link.start))
            emit(
                batch,
                parent.event(
                    record,
                    "end",
                    link.end,
                    "delegation",
                    link.status,
                    label,
                    start=link.start,
                    event="handoff" if link.status == "completed" else None,
                    meta=meta,
                    **fields,
                ),
            )
