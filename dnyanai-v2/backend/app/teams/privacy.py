"""Final allowlist between the trusted source adapters and durable history.

Only fixed adapter labels, scoped opaque IDs and specific metadata cross this
boundary. Neither arbitrary source JSON nor adapter diagnostics are serialized.
"""

from __future__ import annotations

import json
import math
import re
from functools import cache
from urllib.parse import quote

from app.security.redact import redact
from app.teams import sources_safe as safe
from app.teams.catalog import Classifier
from app.teams.sources_core import STATUS, TERMINAL, quantity

OPAQUE = re.compile(r"[a-z_-]{1,20}:[a-f0-9]{32}")
TARGET = re.compile(r"target:[a-f0-9]{32}")  # digest of an Agents map target, never the raw id
TASK_ID = re.compile(r"TASK-\d{4}-[0-9A-F]{12}")
PERSON = re.compile(r"(?:T3|Helper|Model|Agent|Bridge|Worker) · [a-f0-9]{6}")
PROJECT = re.compile(r"Project · [a-f0-9]{6}")
FLAGS = {
    "helper",
    "root_agent",
    "research",
    "wacli_verified",
    "thread_unavailable",
    "manual",
    "observed_decision",
    "partial",
    "has_subagents",
    "shared",
    "coverage_partial",
    "escalation",
}
COUNT_FIELDS = {"memory_count", "finding_count", "cache_read", "cache_write", "completed_steps", "total_steps"}
META_ENUMS = {"origin", "correlation", "relationship", "usage_basis", "usage_scope", "coverage", "usage_status"}
VOCAB = set(
    """recorded inferred explicit receipt observer lineage subagent child parent native delegated delegation task
                bridge bridge_meter provider_turn partial_turn root t3 schedule workflow thread main_agent all_agents
                main complete partial direct missing unavailable handoff collaboration dependency approval source
                parent_run unique_window thread_window matching exact ambiguous isolated time_window unknown
                child_thread subagent_projection recorded_parent recorded_lineage root_run command helper
                t3_schedule schedule_run workflow_receipt context linked inferred_window subagent_item
                workflow_window inferred_lineage measured projection same_thread same_thread_window
                inferred_parent_run unlinked imported assistant approved execution default timed
                interrupted standalone inferred_time_window thread_run recorded_receipt""".split()
)
KINDS = set(
    """run command tool web file plan think ask delegation handoff usage brain result error request alert
              approval workflow validation dependency message user check review research resource schedule
              thinking system response question read write search reminder monitor notification input
              file_change file_search web_search checkpoint status operation event assignment subagent
              diagnosis investigation test control analysis research_query""".split()
)
EVENTS = set(
    """request start progress wait block complete fail cancel usage delegation handoff approval dependency
                research resource alert result assignment question error update command tool workflow""".split()
)
# Fixed labels supplied by the adapters. Never pass request text through as a title.
NAMES = {
    "DnyanAI",
    "DnyanAdmin",
    "Operator",
    "Administrator",
    "Requester",
    "Scheduler",
    "Bridge",
    "T3",
    "WhatsApp",
    "Monitoring",
    "Dashboard",
    "Schedule",
    "GitHub",
    "Manual",
    "Parent agent",
    "Parent thread",
    "DnyanAI Bridge",
    "DnyanAI Command Center",
}
MEMORY = set(
    "fact chat conversation lesson commit task result profile correction document thread note knowledge report memory".split()
)
PROTECTED = set("WhatsApp Bridge Monitoring Schedule".split())
RESOURCE_TYPES = frozenset({"shell", "cloud", "website", "tool", "knowledge", "document", "file", "search"})
RESOURCE_NAMES = {"Shell", "File", "Brain references", "Web endpoint", "Web search"} | {
    "AWS " + service.upper() for service in safe.AWS_SERVICES
}
TOOL_LABELS = safe.TOOL_NAMES | {
    "Tool", "MCP tool", "AWS API", "Grafana", "Portainer", "Brain recall", "Web search",
    "File change", "Shell command",
}
RELATIONSHIPS = {"delegation", "handoff", "collaboration", "approval", "dependency", "child", "parent"}


@cache
def _templates() -> frozenset[str]:
    # These constants are the adapter's own display vocabulary. A character
    # filter cannot tell a harmless status from a person's name or a message.
    from app.teams.sources_bridge import STEPS
    from app.teams.sources_items import SIMPLE

    labels = {
        "Department correction", "Automatic classification restored", "Recorded operation", "Validation passed",
        "Workflow step", "Awaiting approval", "Approval recorded", "Request declined", "Workflow resumed",
        "Monitoring reported a finding", "Workflow step failed", "Request received", "Bridge workflow started",
        "Workflow status unavailable", "Bridge outcome unavailable", "Bridge provider usage recorded",
        "Scheduled occurrence missed", "Monitor reported a problem", "Provider usage recorded",
        "Response recorded", "Read public website", "Web research", "Plan updated", "Recorded operation failure",
        "Run requested", "Execution started", "Run waiting for input", "Run blocked",
        "Child agent assigned", "Child returned a result", "Child execution started",
    }
    steps = set(STEPS.values()) | {"Workflow step"}
    labels.update(steps)
    labels.update(f"{step} requested" for step in steps)
    labels.update(label for _, label in SIMPLE.values())
    for prefix in ("Workflow", "Bridge execution", "Run", "Child execution"):
        labels.update(f"{prefix} {status}" for status in STATUS.values())
    for prefix in ("Reminder", "Monitor check", "Scheduled task"):
        labels.update((f"{prefix} queued", f"{prefix} started"))
        labels.update(f"{prefix} · {status}" for status in STATUS.values())
    return frozenset(labels)


def encode(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True, allow_nan=False)


def _valid(value, pattern: re.Pattern) -> str | None:
    return value if isinstance(value, str) and pattern.fullmatch(value) else None


def _exit_code(value, kind, status) -> int | None:
    # Only a finished command has an exit code; bool is an int subclass and is refused.
    if kind != "command" or status not in TERMINAL or type(value) is not int:
        return None
    return value if -1 <= value <= 255 else None


def _member(value, allowed):
    return value if isinstance(value, str) and value in allowed else None


def _tool(value, kind: str) -> str | None:
    if not isinstance(value, str) or not value:
        return None
    if kind == "command" or value.startswith("aws "):
        return safe.command(value)[0]
    return _member(value, TOOL_LABELS)


def _resource(value, tool: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    if value in RESOURCE_NAMES or value in safe.PUBLIC_HOSTS or value == tool:
        return value
    if re.fullmatch(r"\.[a-z]{1,5} file", value) and value[1:-5] in safe.FILE_EXTENSIONS:
        return value
    # File labels are safe basenames or extension categories. A path, a
    # customer-owned host and an unknown tool must never be passed through.
    name = safe.filename(value)
    return name if name != "File" else None


def _label(value, *, tool=None, resource=None, count=None):
    if not isinstance(value, str):
        return None
    if value in _templates():
        return value
    if tool and value in {f"Command · {tool}", f"Tool · {tool}"}:
        return value
    if resource and value in {f"Read file · {resource}", f"Update file · {resource}"}:
        return value
    if count is not None and value == f"Brain recalled {count} reference" + ("s" if count != 1 else ""):
        return value
    return None


def _name(value):
    return _member(value, NAMES) or _valid(value, PERSON)


def _metadata(meta: dict, classifier: Classifier) -> dict:
    out = {key: meta[key] for key in FLAGS if type(meta.get(key)) is bool}
    for key in COUNT_FIELDS:
        if quantity(meta.get(key)) is not None:
            out[key] = meta[key]
    for key in META_ENUMS:
        value = meta.get(key)
        if key == "relationship":
            if _member(value, RELATIONSHIPS):
                out[key] = value
        elif isinstance(value, str) and value.lower() in VOCAB:
            out[key] = value
    if child := safe.thread_id(meta.get("child_thread_id")):
        out["child_thread_id"] = child
    if parent := _valid(meta.get("parent_run"), OPAQUE):
        out["parent_run"] = parent
    if (ref := _valid(meta.get("origin_ref"), OPAQUE)) and ref.startswith(("workflow:", "legacy:", "schedule:")):
        out["origin_ref"] = ref
    if _member(meta.get("from_team"), classifier.catalog):
        out["from_team"] = meta["from_team"]
    if isinstance(meta.get("memory_kinds"), list):
        out["memory_kinds"] = sorted({s for s in meta["memory_kinds"] if isinstance(s, str) and s in MEMORY})
    return out


def _title(source: str, kind: str, incoming: dict) -> str | None:
    if kind not in {"run", "request", "user"}:
        return None
    title = safe.ROOT_TITLES[source]
    # Never reflect a private message. Public task descriptors are rebuilt from a
    # finite technical vocabulary; no customer or project strings can enter it.
    hints = incoming.get("_hints")
    if source in PROTECTED or not isinstance(hints, (tuple, list)):
        return title
    terms = [t for t in hints[:32] if _member(t, safe.TECHNICAL) and len(t) > 2][:5]
    return title + (" · " + " ".join(terms) if terms else "")


def normalize(incoming: dict, task_id: str, classifier: Classifier) -> dict:
    src = _member(incoming.get("source"), safe.ROOT_TITLES) or "Bridge"
    meta = incoming.get("metadata_json")
    if not isinstance(meta, dict):
        meta = {}
    extra = _metadata(meta, classifier)
    event = incoming.get("event_type")
    kind = incoming.get("activity_type")
    status = incoming.get("status")
    if status not in STATUS.values():
        status = "unknown"
    if not _member(kind, KINDS):
        kind = "operation"
    at = quantity(incoming.get("at"))
    if not at or not incoming.get("source_event_id") or not incoming.get("root"):
        raise ValueError("Missing observation identity or time")
    identity = safe.digest("event", incoming["source_event_id"])
    record = safe.digest("operation", meta.get("record_id") or incoming["source_event_id"])
    decision = classifier.classify(incoming)
    if src not in PROTECTED and isinstance(meta.get("queries"), list):
        extra["queries"] = list(dict.fromkeys(q for value in meta["queries"][:12] if (q := safe.query(value))))
    if decision.suggested:
        extra["suggested"] = decision.suggested
    primary = decision.teams[0] if decision.teams else None
    started = quantity(incoming.get("started_at"))
    if started is not None and started > at:
        started = None
    ended = quantity(incoming.get("completed_at"))
    if status not in TERMINAL or (ended is not None and (ended > at or ended < (started or 0))):
        ended = None
    duration = ended - started if ended is not None and started is not None else None
    progress = incoming.get("progress")
    if type(progress) not in (float, int) or not 0 <= progress <= 100:
        progress = None
    cost = incoming.get("estimated_cost")
    if type(cost) not in (float, int) or not math.isfinite(cost) or not 0 <= cost <= 1e9:
        cost = None
    priority = str(incoming.get("priority", "")).lower()
    dep = incoming.get("dependency_team_id")
    thread = safe.thread_id(incoming.get("thread_id"))
    agent = incoming.get("agent_id")
    research = incoming.get("research_source")
    tool = _tool(incoming.get("tool_name"), kind)
    resource = _resource(incoming.get("resource_name"), tool)
    description = _label(incoming.get("activity_description"), tool=tool, resource=resource, count=extra.get("memory_count"))
    return {
        "task_id": task_id,
        "source_event_id": identity,
        "record_id": record,
        "occurred_at": at,
        "task_title": _title(src, kind, incoming),
        "source": src,
        "parent_task_id": _valid(incoming.get("parent_task_id"), TASK_ID),
        "source_message_id": _valid(incoming.get("source_message_id"), OPAQUE),
        "source_chat_id": chat if (chat := _valid(incoming.get("source_chat_id"), OPAQUE)) and chat.startswith("chat:") else None,
        "project_id": _valid(incoming.get("project_id"), OPAQUE),
        "project_name": _valid(incoming.get("project_name"), PROJECT),
        "thread_id": thread,
        "parent_thread_id": safe.thread_id(incoming.get("parent_thread_id")),
        "agent_id": safe.thread_id(agent) or _valid(agent, OPAQUE),
        "agent_name": _name(incoming.get("agent_name")),
        "assigned_by": _name(incoming.get("assigned_by")),
        "assigned_to": _name(incoming.get("assigned_to")),
        "team_id": primary,
        "team_name": classifier.catalog[primary].name if primary else None,
        "team_ids": encode(decision.teams),
        "classification_confidence": decision.confidence,
        "classification_method": decision.method,
        "classification_evidence": encode(decision.evidence),
        "activity_type": kind,
        "event_type": _member(event, EVENTS) or "progress",
        "activity_description": description or f"{kind.capitalize()} · {status}",
        "status": status,
        "priority": priority.capitalize() if priority in {"critical", "high", "medium", "low", "normal"} else None,
        "progress": progress,
        "tool_name": tool,
        "resource_type": _member(incoming.get("resource_type"), RESOURCE_TYPES),
        "resource_name": resource,
        "research_query": safe.query(incoming.get("research_query")) if src not in PROTECTED else None,
        "research_source": _member(research, safe.PUBLIC_HOSTS),
        "dependency_team_id": _member(dep, classifier.catalog),
        "dependency_task_id": _valid(incoming.get("dependency_task_id"), TASK_ID),
        "provider": safe.provider(incoming.get("provider")),
        "model": safe.model(incoming.get("model")),
        "input_tokens": quantity(incoming.get("input_tokens")) if kind == "usage" else None,
        "output_tokens": quantity(incoming.get("output_tokens")) if kind == "usage" else None,
        "estimated_cost": cost if kind == "usage" else None,
        "started_at": started,
        "completed_at": ended,
        "duration_ms": duration,
        "target_key": _valid(incoming.get("target_key"), TARGET),
        "exit_code": _exit_code(incoming.get("exit_code"), kind, status),
        "error_summary": _label(incoming.get("error_summary")) if status in ("failed", "blocked") else None,
        "result_summary": _label(incoming.get("result_summary")) if status in TERMINAL else None,
        "metadata_json": encode(extra),
        "is_helper": int(extra.get("helper", False)),
        "is_root": int(kind == "run" and extra.get("root_agent", True)),
    }


# Explicit public shape. No raw source IDs, message keys, cursor internals or free-form JSON.
FIELDS = {
    "id": "id",
    "task_id": "taskId",
    "parent_task_id": "parentTask",
    "record_id": "record",
    "occurred_at": "at",
    "source": "source",
    "event_type": "event",
    "activity_type": "kind",
    "status": "status",
    "activity_description": "summary",
    "classification_method": "method",
    "classification_confidence": "confidence",
    "corrects": "corrects",
    "task_title": "title",
    "project_name": "project",
    "priority": "priority",
    "progress": "progress",
    "thread_id": "thread",
    "parent_thread_id": "parentThread",
    "agent_id": "agentId",
    "agent_name": "agent",
    "assigned_by": "by",
    "assigned_to": "to",
    "dependency_team_id": "dependencyTeam",
    "dependency_task_id": "dependencyTask",
    "tool_name": "tool",
    "resource_type": "resourceType",
    "resource_name": "resource",
    "research_query": "query",
    "research_source": "website",
    "provider": "provider",
    "model": "model",
    "input_tokens": "input",
    "output_tokens": "output",
    "estimated_cost": "cost",
    "started_at": "started",
    "completed_at": "ended",
    "duration_ms": "duration",
    "exit_code": "exitCode",
    "error_summary": "error",
    "result_summary": "result",
}
META_FIELDS = {
    "queries": "queries",
    "helper": "helper",
    "root_agent": "root",
    "child_thread_id": "childThread",
    "correlation": "correlation",
    "usage_basis": "usageBasis",
    "relationship": "relationship",
    "from_team": "fromTeam",
    "research": "research",
    "memory_count": "memoryCount",
    "memory_kinds": "memoryKinds",
    "suggested": "suggested",
    "wacli_verified": "verified",
    "thread_unavailable": "threadUnavailable",
    "finding_count": "findingCount",
    "escalation": "escalation",
}


def public_event(row, environment: str, labels=None) -> dict:
    event = {v: row[k] for k, v in FIELDS.items() if row[k] is not None}
    meta = json.loads(row["metadata_json"])
    event.update({v: meta[k] for k, v in META_FIELDS.items() if k in meta})
    event.update(teams=json.loads(row["team_ids"]), evidence=json.loads(row["classification_evidence"]))
    if event.get("thread") and re.fullmatch(r"[\w.-]{1,80}", environment) and redact(environment) == environment:
        event["link"] = "https://app.t3.codes/threads/" + environment + "/" + quote(event["thread"], safe=":%-._")
    # Display names are resolved per read from the live sources and never stored.
    return labels.apply(row, event) if labels is not None else event
