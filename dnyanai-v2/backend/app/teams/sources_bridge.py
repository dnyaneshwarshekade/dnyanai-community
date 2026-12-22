"""Bridge, WACLI receipts, recorded Brain recall, monitor, scheduler and ledger projections."""

from __future__ import annotations

import json
import math
import os
import re
import sqlite3
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

from app.config import BackendConfig
from app.routing.ledger import list_ledger_rows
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
    fingerprint,
    json_value,
    office_column,
    opaque,
    origin,
    project_fields,
    quantity,
    readonly,
    state,
)
from app.teams.sources_safe import digest, hints, model, provider

STEPS = {
    "secret_guard": "Intake policy check",
    "router": "Route selection",
    "rag_recall": "Knowledge retrieval stage",
    "preview_start": "Workflow preview",
    "apply_start": "Workflow submission",
    "plan_gate": "Plan approval",
    "qa_gate": "QA review",
    "execute": "Workflow execution",
    "finish": "Workflow finalization",
    "sensors": "Monitoring check",
    "diagnose": "Incident diagnosis",
    "propose": "Proposed action",
    "learn": "Knowledge update",
    "plan": "Task planning",
    "risk_gate": "Risk review",
    "build": "Build",
    "independent_verify": "Independent verification",
    "record_lesson": "Lesson recorded",
}
MEMORY_KINDS = frozenset(
    {
        "fact",
        "chat",
        "conversation",
        "lesson",
        "commit",
        "task",
        "result",
        "profile",
        "correction",
        "document",
        "thread",
        "note",
        "knowledge",
        "report",
        "memory",
    }
)
WORKFLOW_FIELDS = (
    "threadId",
    "t3RunId",
    "chat",
    "msgId",
    "scheduled",
    "monitor",
    "status",
    "blocked",
    "project",
    "provider",
    "model",
    "intent",
    "mode",
    "lane",
    "planApproved",
    "qaFixApproved",
    "ownerApproved",
    "approved",
    "critical",
    "source",
    "creationSource",
    "qaDirectLane",
    "priority",
)
DECISIONS = {
    "plan_gate": "planApproved",
    "qa_gate": "qaFixApproved",
    "propose": "ownerApproved",
    "risk_gate": "approved",
}
STEP_FIELDS = (*DECISIONS.values(), "threadId", "provider", "model", "status", "blocked", "qaPassed", "verified")


def _origin(graph: str, data: dict) -> str:
    if graph == "autopilot_graph" or data.get("monitor") or data.get("monitoring_alert"):
        return "Monitoring"
    if data.get("scheduled") or data.get("schedule_id"):
        return "Schedule"
    if data.get("github_issue"):
        return "GitHub"
    explicit = origin(data.get("source"), origin(data.get("creationSource"), ""))
    if explicit:
        return explicit
    if data.get("chat") and data.get("msgId"):
        return "WhatsApp"
    return "Bridge"


def _reference(root: str, thread: str, run: str) -> str:
    # A keyed pair is stronger than an unscoped run ID in a multi-thread projection.
    return opaque("run", thread, run) if thread and run else ""


@dataclass
class BridgeData:
    claims: dict[str, Claim] = field(default_factory=dict)
    records: dict[str, dict] = field(default_factory=dict)
    steps: dict[str, list[dict]] = field(default_factory=lambda: defaultdict(list))
    schedules: list[dict] = field(default_factory=list)
    legacy: list[dict] = field(default_factory=list)
    changed: set[str] = field(default_factory=set)
    receipts: dict[str, int] = field(default_factory=dict)
    meters: dict[str, dict] = field(default_factory=dict)


def _restore_claims(result: BridgeData, cursor: dict, prefixes: tuple[str, ...]) -> None:
    """Keep protected associations during a partial outage without caching raw IDs."""
    for root, values in cursor.get("matches", {}).items():
        if root.startswith(prefixes) and root not in result.claims:
            source, start, end, thread_hash, receipt = values
            result.claims[root] = Claim(root, source, start, end, receipt=receipt, thread_hash=thread_hash)


def _observers(path: Path) -> dict[str, tuple[str, str]]:
    result = {}
    for file in path.glob("*.json"):
        if not re.fullmatch(r"[\w-]{1,80}", file.stem) or file.is_symlink():
            continue
        try:
            receipt = json.loads(file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            # Bridge removes the receipt once it has finalized a successful run.
            continue
        if isinstance(receipt, dict) and receipt.get("thread") and receipt.get("run"):
            result[file.stem] = (str(receipt["thread"]), str(receipt["run"]))
    return result


def _workflow_status(raw: str, data: dict) -> str:
    if data.get("blocked"):
        return "blocked"
    if raw == "interrupted":
        return "waiting"
    if raw == "completed" and data.get("status"):
        return state(data["status"])
    return state(raw)


def _read_workflows(cfg: BackendConfig, result: BridgeData, batch: Batch, prior: dict) -> None:
    path = cfg.state_dir / "workflows.sqlite"
    if not path.is_file():
        batch.sources.update(bridge="missing", brain="missing")
        return
    observers = _observers(cfg.state_dir / "observers")
    saved = prior.get("receipts", {})
    versions = {}
    seen = {}
    workflow_ids = {}
    paths = ",".join("'$." + key + "'" for key in WORKFLOW_FIELDS)
    with readonly(path) as db:
        # Checkpoint insertion and workflow state updates are separate commits.
        # A new step can arrive without a change in the parent timestamp.
        checkpoints = {}
        if {"id", "run_id"} <= columns(db, "workflow_checkpoints"):
            checkpoints = dict(db.execute("SELECT run_id,max(id) FROM workflow_checkpoints GROUP BY run_id"))
        rows = db.execute(f"""SELECT run_id, graph_name, status, created_at, updated_at,
            {office_column("state_json")} AS office,
            CASE WHEN json_valid(state_json) THEN json_extract(state_json, {paths}) END AS facts,
            CASE WHEN json_valid(state_json) THEN length(json_extract(state_json,'$.monitoringAlertId'))>0 END AS alert,
            CASE WHEN json_valid(state_json) THEN length(json_extract(state_json,'$.scheduledTaskId'))>0 END AS schedule,
            CASE WHEN json_valid(state_json) THEN length(json_extract(state_json,'$.githubIssueId'))>0 END AS github
            FROM workflow_runs WHERE graph_name IN ('task_graph', 'autopilot_graph', 'goal_graph')""")
        for row in rows:
            rid = str(row["run_id"])
            root = opaque("workflow", rid)
            start, changed = epoch_ms(row["created_at"]), epoch_ms(row["updated_at"])
            values = json_value(row["facts"])
            if not (start and changed and isinstance(values, list)):
                batch.warn("bridge", "A workflow has incomplete metadata and will be retried.")
                if root in saved:
                    seen[root] = saved[root]
                if root in prior.get("workflows", {}):
                    versions[root] = prior["workflows"][root]
                continue
            data = dict(zip(WORKFLOW_FIELDS, values, strict=True))
            # A node marker persisted in accumulated state belongs only to its checkpoint.
            marker = json_value(row["office"])
            if isinstance(marker, dict) and "node" not in marker:
                data["office"] = row["office"]
            data.update(monitoring_alert=row["alert"], schedule_id=row["schedule"], github_issue=row["github"])
            source = _origin(row["graph_name"], data)
            status = _workflow_status(row["status"], data)
            tid, trun = str(data.get("threadId") or ""), str(data.get("t3RunId") or "")
            if rid in observers:
                tid, trun = observers[rid]
            exact = _reference(root, tid, trun) or saved.get(root)
            if exact:
                seen[root] = exact
            end = None if status in {"running", "queued"} else changed
            result.claims[root] = Claim(root, source, start, end, tid or None, exact)
            data.update(status=status, at=changed, graph=row["graph_name"])
            result.records[root] = data
            versions[root] = digest(changed, data, exact, checkpoints.get(rid))
            if versions[root] != prior.get("workflows", {}).get(root):
                result.changed.add(root)
                workflow_ids[rid] = root

        if workflow_ids and checkpoints:
            _read_checkpoints(db, workflow_ids, result)
    batch.sources.setdefault("bridge", "ready")
    batch.sources["brain"] = "ready" if batch.sources["bridge"] == "ready" else "degraded"
    batch.cursor.update(workflows=versions, receipts=seen)


def _read_checkpoints(db: sqlite3.Connection, ids: dict, result: BridgeData) -> None:
    """Select a bounded, kind-only summary from recorded Brain recalls. No memory payloads."""
    cols = columns(db, "workflow_checkpoints")
    paths = ",".join("'$." + key + "'" for key in STEP_FIELDS)
    facts = (
        f"CASE WHEN json_valid(state_json) THEN json_extract(state_json, {paths}) END"
        if "state_json" in cols else "NULL"
    )
    recall = (
        """
          CASE WHEN node_name='rag_recall' AND json_valid(state_json)
              THEN json_array_length(state_json, '$.brainMemories') END AS memories,
          CASE WHEN node_name='rag_recall' AND json_valid(state_json) THEN
               (SELECT group_concat(DISTINCT CASE WHEN m.type='object'
                         THEN substr(json_extract(m.value, '$.kind'), 1, 32) END)
                FROM json_each(state_json, '$.brainMemories') m WHERE m.key < 100)
              END AS memory_kinds,
          CASE WHEN node_name='sensors' AND json_valid(state_json)
              THEN json_array_length(state_json, '$.findings') END AS findings,
          CASE WHEN node_name='sensors' AND json_valid(state_json)
              THEN (SELECT max(CASE WHEN f.type='object' AND json_extract(f.value,'$.severity') IN ('crit','critical')
                                      THEN 1 ELSE 0 END) FROM json_each(state_json,'$.findings') f)
              END AS critical
    """
        if "state_json" in cols
        else "NULL AS memories, NULL AS memory_kinds, NULL AS findings, NULL AS critical"
    )
    keys = list(ids)
    for offset in range(0, len(keys), 400):
        group = keys[offset : offset + 400]
        marks = ",".join("?" for _ in group)
        rows = db.execute(
            f"""SELECT id, run_id, node_name, status, created_at, {recall}, {facts} AS facts,
                       {office_column("state_json") if "state_json" in cols else "NULL"} AS office
                            FROM workflow_checkpoints WHERE run_id IN ({marks}) ORDER BY id""",
            group,
        )
        for row in rows:
            step = dict(row)
            values = json_value(step.pop("facts"))
            step["fields"] = dict(zip(STEP_FIELDS, values, strict=True)) if isinstance(values, list) else {}
            result.steps[ids[str(row["run_id"])]].append(step)


def _wacli(cfg: BackendConfig, result: BridgeData, batch: Batch, prior: dict) -> None:
    default = cfg.state_dir.parent / "wacli" / "wacli.db"
    path = Path(getattr(cfg, "wacli_db_path", None) or os.environ.get("DNYANADMIN_WACLI_DB") or default)
    if not path.is_file():
        batch.sources["wacli"] = "missing"
        result.receipts = dict(prior.get("wacli", {}))
        return
    # These are the only WACLI values persisted in the cursor. Raw JIDs and message IDs never leave this function.
    receipts = dict(prior.get("wacli", {}))
    with readonly(path) as db:
        cols = columns(db, "messages")
        visible = "".join(
            f" AND coalesce({flag},0)=0"
            for flag in ("revoked", "deleted_for_me", "edited", "payload_purged_at")
            if flag in cols
        )
        for root, data in result.records.items():
            if result.claims[root].source != "WhatsApp" or not data.get("chat") or not data.get("msgId"):
                continue
            # A composite UNIQUE index exists on the host database. Skip ambiguous records in imported copies.
            rows = db.execute(
                f"SELECT ts FROM messages WHERE chat_jid=? AND msg_id=?{visible} LIMIT 2",
                (data["chat"], data["msgId"]),
            ).fetchall()
            received = epoch_ms(rows[0]["ts"]) if len(rows) == 1 else None
            if received and received <= result.claims[root].start:
                result.receipts[root] = received
            if receipts.get(root) != result.receipts.get(root):
                result.changed.add(root)
    batch.sources["wacli"] = "ready"
    batch.cursor["wacli"] = {
        **{k: v for k, v in receipts.items() if k in result.claims and k not in result.records}, **result.receipts
    }


def _legacy_history(data: dict, result: BridgeData, batch: Batch, prior: dict):
    """Recover pre-workflow Bridge outcomes, without copying later mirrors.

    The previous Bridge recorded sender and commits keys on every final entry.
    Its separately stored monitor notifications and scheduled deliveries are
    mirrors of scheduleRuns. Source message text and identifiers stay private.
    """
    versions = {}
    earliest = min((c.start for key, c in result.claims.items() if key.startswith("workflow:")), default=None)
    for row in data.get("history") or []:
        if (
            not isinstance(row, dict)
            or row.get("runId")
            or row.get("monitor")
            or not {"sender", "commits"} <= row.keys()
        ):
            continue
        end = epoch_ms(row.get("at"))
        tid = row.get("threadId")
        if not end or not isinstance(tid, str) or not tid or (earliest is not None and end >= earliest):
            continue
        duration = quantity(row.get("durationMs"))
        start = end - duration if duration is not None and duration < end else None
        if any(
            s["thread"] == tid and s["start"] <= end and (s["end"] is None or s["end"] >= (start or end))
            for s in result.schedules
        ):
            continue
        key = opaque("legacy", tid, end)
        if key in versions:
            continue
        status = state(row.get("status"))
        if status not in TERMINAL:
            # A historical plan or unanswered question is not proof of a live wait.
            status = "unknown"
        rec = {
            "key": key,
            "thread": tid,
            "start": start,
            "end": end,
            "status": status,
            **project_fields(row.get("project")),
        }
        if isinstance(row.get("chat"), str) and row["chat"]:
            rec["source_chat_id"] = opaque("chat", row["chat"])
        versions[key] = digest(rec)
        if versions[key] != prior.get("legacy", {}).get(key):
            result.legacy.append(rec)
        if start:
            result.claims[key] = Claim(key, "Bridge", start, end, tid)
    batch.cursor["legacy"] = versions


def _schedules(cfg: BackendConfig, result: BridgeData, batch: Batch, prior: dict) -> None:
    path = cfg.bridge_state_path
    if not path or not path.is_file():
        batch.sources["schedules"] = "missing"
        return
    data = json.loads(path.read_text(encoding="utf-8"))
    versions = {}
    occurrences = {}
    for item in data.get("scheduleRuns") or []:
        if not isinstance(item, dict) or not isinstance(item.get("key"), str) or not item["key"]:
            continue
        # Imported state snapshots can contain the same occurrence more than
        # once. Preserve a confirmed terminal row over an older queued copy.
        previous = occurrences.get(item["key"])
        if not previous or (epoch_ms(item.get("endedAt")) or 0) >= (epoch_ms(previous.get("endedAt")) or 0):
            occurrences[item["key"]] = item
    for item in occurrences.values():
        start = epoch_ms(item.get("createdAt") or item.get("startedAt") or item.get("dueAt"))
        if not start:
            continue
        end = epoch_ms(item.get("endedAt"))
        key = opaque("schedule", item["key"])
        wf = opaque("workflow", item["runId"]) if item.get("runId") else None
        root = wf if wf in result.claims else key
        if root != key:
            batch.aliases[key] = root
        entry = item.get("entry") if isinstance(item.get("entry"), dict) else {}
        kind = str(item.get("kind") or entry.get("kind") or "")
        source = "Monitoring" if kind == "monitor" else "Schedule"
        tid = str(item.get("threadId") or "")
        status = state(item.get("status"))
        if root == key:
            result.claims[key] = Claim(key, source, start, end, tid or None)
        verdict = item.get("verdict")
        chat = item.get("chat") or entry.get("chat")
        rec = {
            "root": root,
            "record": key,
            "source": source,
            "start": start,
            "end": end,
            "status": status,
            "started": epoch_ms(item.get("startedAt")),
            "thread": tid,
            "alert": verdict == "problem",
            "manual": bool(item.get("manual")),
            "reminder": kind == "reminder",
            "missed": item.get("status") == "missed",
            "chat": opaque("chat", chat) if isinstance(chat, str) and chat else None,
        }
        versions[key] = digest(rec)
        if versions[key] != prior.get("schedules", {}).get(key):
            result.changed.add(key)
        result.schedules.append(rec)
    _legacy_history(data, result, batch, prior)
    batch.sources["schedules"] = "ready"
    batch.cursor["schedules"] = versions


def _ledger(cfg: BackendConfig, result: BridgeData, batch: Batch, prior: dict) -> None:
    if not cfg.ledger_dir.is_dir():
        batch.sources["ledger"] = "missing"
        return
    stamp = digest(*sorted(fingerprint(f) for f in cfg.ledger_dir.glob("????-??-??.jsonl")))
    if stamp == prior.get("ledger") and not result.changed:
        batch.sources["ledger"] = "ready"
        return
    rows = list_ledger_rows(cfg.ledger_dir, since_ms=0, limit=1_000_000)
    versions = {}
    for row in rows:
        key = str(row.get("id") or "")
        if not key.startswith("bridge-"):
            continue
        root = opaque("workflow", key.removeprefix("bridge-"))
        if root not in result.records:
            continue
        data = row.get("actual")
        stamp_ms = epoch_ms(row.get("ts"))
        if not isinstance(data, dict) or data.get("basis") != "measured" or not stamp_ms:
            continue
        parts = [quantity(data.get(k, 0)) for k in ("in", "read", "write", "out")]
        if any(n is None for n in parts) or not sum(parts):
            continue
        cost = data.get("usd")
        if (
            data.get("priceUnknown")
            or type(cost) not in (int, float)
            or not 0 <= cost <= 1e9
            or not math.isfinite(cost)
        ):
            cost = None
        if row.get("free") is True:
            cost = 0.0
        meter = {
            "at": stamp_ms,
            "input_tokens": sum(parts[:3]),
            "output_tokens": parts[3],
            "estimated_cost": cost,
            "provider": provider(row.get("provider")),
            "model": model(row.get("model")),
        }
        versions[root] = digest(meter)
        if versions[root] != prior.get("meters", {}).get(root) or root in result.changed:
            result.meters[root] = meter
    batch.sources["ledger"] = "ready"
    batch.cursor.update(ledger=stamp, meters=versions)


def read_bridge(cfg: BackendConfig, batch: Batch, prior: dict) -> BridgeData:
    result = BridgeData()
    for name, fn in (("bridge", _read_workflows), ("wacli", _wacli), ("schedules", _schedules), ("ledger", _ledger)):
        if name in ("wacli", "ledger") and not result.records and batch.sources.get("bridge") != "ready":
            # Both require workflow IDs. Do not discard their watermarks or
            # absorb new patches as if the workflow list were genuinely empty.
            batch.sources[name] = "unavailable"
            continue
        try:
            fn(cfg, result, batch, prior)
        except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError):
            batch.warn(name, f"Unable to read {name} metadata. Retrying on the next sync.")
            if name == "bridge":
                result = BridgeData()
                batch.sources["brain"] = "degraded"
            elif name == "wacli":
                result.receipts = dict(prior.get("wacli", {}))
            elif name == "schedules":
                # Do not publish joins from a partially parsed state file.
                result.legacy.clear()
                result.schedules.clear()
                result.claims = {key: c for key, c in result.claims.items() if key.startswith("workflow:")}
                result.changed.intersection_update(result.claims)
                batch.aliases.clear()
            elif name == "ledger":
                result.meters.clear()
        if batch.sources.get(name) != "ready":
            if name == "bridge":
                _restore_claims(result, batch.cursor, ("workflow:",))
            elif name == "schedules":
                _restore_claims(result, batch.cursor, ("schedule:", "legacy:"))
    # A transient loss of Bridge must not reclassify a known WhatsApp thread
    # as ordinary T3 work, even if fresh turn items arrive during the outage.
    batch.cursor["matches"] = {
        root: [c.source, c.start, c.end, c.match_key, c.receipt] for root, c in result.claims.items()
    }
    return result


def _checkpoint(
    batch: Batch,
    ctx: Context,
    step: dict,
    retained: set[str],
    *,
    approved: bool | None,
    next_at: int | None,
) -> None:
    name = step["node_name"]
    at = epoch_ms(step["created_at"])
    if not at:
        return
    record = opaque("step", ctx.root, step["id"])
    label = STEPS.get(name, "Workflow step")
    meta = {}
    fields = {}
    kind, event = "workflow", None
    status = state(step["status"])
    facts = step["fields"]
    if step["status"] == "interrupted":
        emit(batch, ctx.event(record, "waiting", at, "approval", "waiting", f"{label} requested", event="approval"))
        emit(
            batch,
            ctx.event(
                ctx.root, f"wait-{step['id']}", at, "run", "waiting", "Awaiting approval", meta={"root_agent": True}
            ),
        )
        if approved is not None and next_at and next_at >= at:
            emit(
                batch,
                ctx.event(
                    record,
                    "decision",
                    next_at,
                    "approval",
                    "completed" if approved else "cancelled",
                    "Approval recorded" if approved else "Request declined",
                    start=at,
                    event="approval",
                    meta={"observed_decision": True},
                ),
            )
            if approved:
                emit(
                    batch,
                    ctx.event(
                        ctx.root,
                        f"resume-{step['id']}",
                        next_at,
                        "run",
                        "running",
                        "Workflow resumed",
                        meta={"root_agent": True},
                    ),
                )
        return
    if name == "rag_recall" and step["memories"]:
        kind, event = "brain", "resource"
        kinds = sorted(set(str(step["memory_kinds"] or "").split(",")) & MEMORY_KINDS)
        meta.update(memory_count=step["memories"], memory_kinds=kinds, research=False)
        fields.update(tool_name="Brain recall", resource_type="knowledge", resource_name="Brain references")
        label = f"Brain recalled {step['memories']} reference" + ("s" if step["memories"] != 1 else "")
    elif name == "execute":
        # Later attempts can switch thread or provider. Earlier checkpoints
        # must never inherit the final actor or outcome from workflow_runs.
        fields.update(provider=provider(facts.get("provider")), model=model(facts.get("model")))
        if isinstance(facts.get("threadId"), str) and digest(facts["threadId"]) in retained:
            fields.update(employee(facts["threadId"]))
        if status == "completed" and state(facts.get("status")) in TERMINAL:
            status = state(facts["status"])
    elif name == "sensors":
        meta.update(finding_count=step["findings"] or 0)
        if step["findings"]:
            event, kind = "alert", "alert"
            fields.update(priority="critical" if step["critical"] else None)
            label = "Monitoring reported a finding"
    elif name in {"plan", "plan_gate", "risk_gate", "propose"}:
        kind = "plan"
    elif name in {"qa_gate", "independent_verify"}:
        kind = "validation"
        if facts.get("qaPassed" if name == "qa_gate" else "verified") is False:
            status = "failed"
    if facts.get("blocked") and status == "completed":
        status = "blocked"
    if status == "failed":
        fields["error_summary"] = "Workflow step failed"
        event = "fail"
    emit(
        batch,
        ctx.event(record, "checkpoint", at, kind, status, label, event=event, hints=hints(label), meta=meta, **fields),
    )


def _emit_workflow(batch: Batch, result: BridgeData, root: str, retained: set[str]) -> None:
    data = result.records[root]
    claim = result.claims[root]
    received = result.receipts.get(root)
    start = received or claim.start
    refs = project_fields(data.get("project"))
    if isinstance(data.get("chat"), str) and data["chat"]:
        # Opaque; the dashboard resolves the group name at read time from the live chat list.
        refs["source_chat_id"] = opaque("chat", data["chat"])
    ctx = Context(root, claim.source, refs, {"origin": "Bridge", "origin_ref": root})
    actor = {"provider": provider(data.get("provider")), "model": model(data.get("model"))}
    if claim.thread and claim.match_key in retained:
        actor.update(employee(claim.thread))
    elif not claim.thread and root in result.meters:
        actor.update(agent_id=opaque("model", root), agent_name=f"Model · {root[-6:]}")

    if root in result.changed:
        first_root = len(batch.events)
        meta = {"root_agent": True, "wacli_verified": bool(received)}
        if claim.thread and claim.match_key not in retained:
            meta["thread_unavailable"] = True
        # No participant, findings, model or assignment is attached before it was observed.
        fields = {}
        if str(data.get("priority")).lower() in {"critical", "high", "medium", "normal", "low"}:
            fields["priority"] = str(data["priority"]).lower()
        if received:
            # A scoped reference permits verification without storing linkable chat or message identifiers.
            fields["source_message_id"] = opaque("receipt", root, data["chat"], data["msgId"])
        emit(
            batch,
            ctx.event(
                root,
                "request",
                start,
                "run",
                "queued" if received and start < claim.start else "running",
                "Request received",
                event="request",
                start=start,
                meta={"root_agent": True, "wacli_verified": bool(received)},
                hints=hints(data.get("mode"), data.get("intent"), data.get("lane")),
                **fields,
            ),
        )
        if received and start < claim.start:
            emit(
                batch,
                ctx.event(
                    root,
                    "start",
                    claim.start,
                    "run",
                    "running",
                    "Bridge workflow started",
                    meta={"root_agent": True},
                    start=start,
                ),
            )

        steps = result.steps.get(root, [])
        for i, step in enumerate(steps):
            # Each gate has its own boolean and QA can interrupt more than once.
            # Read the next checkpoint, not a later global decision. Rejections
            # are terminal writes to workflow_runs and produce no checkpoint.
            key = DECISIONS.get(step["node_name"])
            following = steps[i + 1] if i + 1 < len(steps) else None
            if following:
                value = following["fields"].get(key)
                next_at = epoch_ms(following["created_at"])
            else:
                value = data.get(key) if data["status"] not in {"waiting", "unknown"} else None
                next_at = data["at"]
            approved = value if type(value) is bool else None
            first = len(batch.events)
            _checkpoint(batch, ctx, step, retained, approved=approved, next_at=next_at)
            apply_office(batch, first, step["office"], epoch_ms(step["created_at"]), node=step["node_name"])
        status = data["status"]
        if status in TERMINAL | {"blocked", "waiting", "unknown"}:
            if status != "waiting" or not any(x["status"] == "interrupted" for x in steps):
                message = {
                    "completed": "Workflow completed",
                    "failed": "Workflow failed",
                    "cancelled": "Workflow cancelled",
                    "waiting": "Workflow waiting",
                    "blocked": "Workflow blocked",
                    "unknown": "Workflow status unavailable",
                }[status]
                emit(
                    batch,
                    ctx.event(
                        root,
                        status,
                        data["at"],
                        "run",
                        status,
                        message,
                        start=start,
                        meta=meta,
                        error_summary=message if status in {"failed", "blocked"} else None,
                        result_summary=message if status in {"completed", "cancelled"} else None,
                        **actor,
                    ),
                )
        if data.get("office"):
            apply_office(batch, first_root, data["office"], data["at"])
    meter = result.meters.get(root)
    if meter:
        fields = {**actor, **{k: v for k, v in meter.items() if k != "at" and v is not None}}
        emit(
            batch,
            ctx.event(
                opaque("meter", root),
                "usage",
                meter["at"],
                "usage",
                "completed",
                "Bridge provider usage recorded",
                event="usage",
                meta={"usage_basis": "bridge_meter"},
                **fields,
            ),
        )


def emit_bridge(batch: Batch, result: BridgeData, retained: set[str]) -> None:
    for root in result.records.keys() & (result.changed | result.meters.keys()):
        _emit_workflow(batch, result, root, retained)
    for row in result.legacy:
        tid, root, status = row["thread"], row["key"], row["status"]
        actor = employee(tid) if digest(tid) in retained else {}
        fields = {k: v for k, v in row.items() if k.startswith("project_") or k == "source_chat_id"}
        ctx = Context(
            root,
            "Bridge",
            fields,
            {"origin": "Bridge", "origin_ref": root, "root_agent": True, "thread_unavailable": not actor},
        )
        label = "Bridge execution " + status if status != "unknown" else "Bridge outcome unavailable"
        emit(
            batch,
            ctx.event(
                root,
                "end",
                row["end"],
                "run",
                status,
                label,
                start=row["start"],
                result_summary=label if status == "completed" else None,
                error_summary=label if status == "failed" else None,
                **actor,
            ),
        )
    for row in result.schedules:
        key = row["record"]
        if key not in result.changed:
            continue
        root, start, status, end = row["root"], row["start"], row["status"], row["end"]
        ctx = Context(
            root,
            row["source"],
            {"source_chat_id": row["chat"]} if row.get("chat") else {},
            {"root_agent": key == root, "manual": row["manual"], "origin": "Schedule", "origin_ref": key},
        )
        actor = employee(row["thread"]) if row["thread"] and digest(row["thread"]) in retained else {}
        if row["missed"]:
            emit(
                batch,
                ctx.event(
                    key,
                    "missed",
                    start,
                    "run",
                    "failed",
                    "Scheduled occurrence missed",
                    error_summary="Scheduled occurrence missed",
                ),
            )
            continue
        label = (
            "Reminder" if row["reminder"] else "Monitor check" if row["source"] == "Monitoring" else "Scheduled task"
        )
        emit(batch, ctx.event(key, "request", start, "run", "queued", f"{label} queued", start=start))
        if row["started"] or (not end and status == "running"):
            emit(
                batch,
                ctx.event(key, "start", row["started"] or start, "run", "running", f"{label} started", start=start),
            )
        if end or status in {"failed", "blocked", "cancelled", "waiting"}:
            label = f"{label} · {status}"
            emit(
                batch,
                ctx.event(
                    key,
                    status,
                    end or start,
                    "run",
                    status,
                    label,
                    start=start,
                    error_summary=label if status in {"failed", "blocked"} else None,
                    result_summary=label if status == "completed" else None,
                    **actor,
                ),
            )
        if row["alert"] and end:
            emit(
                batch,
                ctx.event(
                    opaque("alert", key),
                    "reported",
                    end,
                    "alert",
                    "completed",
                    "Monitor reported a problem",
                    event="alert",
                    hints=["monitoring"],
                    meta={"root_agent": False},
                ),
            )
