"""Translate recorded turn items into safe, time-local activity transitions.

No tool output, prompt, answer, reasoning text, file content or diff is selected.
Selecting a field with json_extract rather than loading the payload also bounds
memory when a command has produced megabytes of output.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from dataclasses import dataclass, field

from app.services.agents import TARGETED, item_target
from app.teams import sources_safe as safe
from app.teams.sources_core import (
    TERMINAL,
    Batch,
    Context,
    apply_office,
    emit,
    epoch_ms,
    json_value,
    office_column,
    opaque,
    quantity,
    state,
)

ITEMS = "orchestration_v2_projection_turn_items"
TURNS = "orchestration_v2_projection_provider_turns"
ATTEMPTS = "orchestration_v2_projection_run_attempts"

# Labels are authored by the adapter, never taken from source text.
SIMPLE = {
    "file_search": ("file", "Search workspace files"),
    "reasoning": ("think", "Review information"),
    "user_input_request": ("ask", "Request user input"),
    "secret_request": ("ask", "Request protected input"),
    "approval_request": ("approval", "Request approval"),
    "run_interrupt_request": ("ask", "Request interruption"),
    "run_interrupt_result": ("result", "Interruption recorded"),
    "error": ("error", "Operation failed"),
    "assistant_message": ("result", "Agent response"),
    "compaction": ("system", "Context compacted"),
    "notification": ("system", "Notification recorded"),
    "system_notice": ("system", "System notice recorded"),
    "handoff": ("handoff", "Provider handoff"),
}
TOOLS_READ = {"Read", "NotebookRead", "Glob", "Grep", "LS", "file_search"}
TOOLS_WRITE = {"Edit", "MultiEdit", "Write", "NotebookEdit", "apply_patch"}


def groups(threads: set[str]) -> Iterator[tuple[str, list[str]]]:
    ordered = sorted(threads)
    for index in range(0, len(ordered), 350):
        group = ordered[index : index + 350]
        yield ",".join("?" for _ in group), group


def _arg(data: dict, *keys: str):
    for k in keys:
        value = data.get(k)
        if isinstance(value, str) and value:
            return value
    return None


def _url(data: dict) -> str | None:
    return safe.domain(_arg(data, "url", "uri", "href"))


@dataclass
class Action:
    kind: str
    label: str
    fields: dict = field(default_factory=dict)
    hints: list[str] = field(default_factory=list)
    meta: dict = field(default_factory=dict)
    final: dict = field(default_factory=dict)
    final_meta: dict = field(default_factory=dict)
    event: str | None = None


def _web(tool: str, terms: object, host: str | None = None) -> Action:
    # A single T3 call can contain several queries. Keep safe queries together
    # under one logical operation and withhold any terms outside the vocabulary.
    values = terms[:12] if isinstance(terms, list) else [terms]
    public = list(dict.fromkeys(q for word in values if (q := safe.query(word))))
    fields = {
        "tool_name": tool,
        "research_query": public[0] if public else None,
        "research_source": host,
        "resource_type": "website" if host else "search",
        "resource_name": host or "Web search",
    }
    return Action(
        "web",
        "Read public website" if host else "Web research",
        fields,
        ["research"],
        {"research": True, "queries": public},
        event="research",
    )


def _file(tool: str, value, write: bool) -> Action:
    name = safe.filename(value)
    return Action(
        "file",
        ("Update file" if write else "Read file") + " · " + name,
        {"resource_name": name, "tool_name": tool, "resource_type": "document" if name.endswith(".md") else "file"},
        safe.hints(name),
    )


def _command(value) -> Action:
    name, target, terms = safe.command(value)
    typ = "shell"
    if target.startswith("AWS "):
        typ = "cloud"
    elif target in safe.PUBLIC_HOSTS:
        typ = "website"
    elif name in {"cat", "head", "tail", "stat"}:
        typ = "file"
    return Action(
        "command",
        "Command · " + name,
        {"tool_name": name, "resource_type": typ, "resource_name": target},
        terms,
    )


def _tool(tool_name, raw_input) -> Action:
    tool = safe.tool(tool_name)
    data = json_value(raw_input, {})
    if not isinstance(data, dict):
        data = {}
    if tool in {"Bash", "exec_command"}:
        return _command(_arg(data, "command", "cmd"))
    if tool in TOOLS_READ | TOOLS_WRITE:
        return _file(tool, _arg(data, "file_path", "path", "filename", "fileName"), tool in TOOLS_WRITE)
    if tool in {"WebSearch", "WebFetch", "search_query", "web_search", "web_fetch"}:
        return _web(tool, _arg(data, "query", "q"), _url(data))
    fields = {"tool_name": tool, "resource_type": "tool", "resource_name": tool}
    terms = safe.hints(tool)
    if tool == "AWS API":
        service = _arg(data, "service", "serviceName")
        operation = _arg(data, "operation", "operationName")
        if service in safe.AWS_SERVICES:
            fields.update(resource_type="cloud", resource_name=f"AWS {service.upper()}")
            terms = safe.hints("aws", service)
            if operation in safe.COMMAND_ACTIONS:
                fields["tool_name"] = f"aws {service} {operation}"
    elif tool == "Portainer":
        terms = ["docker"]
    elif tool == "update_plan":
        return Action("plan", "Update plan", fields, ["planning"])
    elif tool.startswith("preview_"):
        if host := _url(data):
            fields.update(resource_type="website", resource_name=host)
    return Action("tool", "Tool · " + fields["tool_name"], fields, terms)


def _action(row: sqlite3.Row) -> Action | None:
    kind = row["type"]
    if kind == "command_execution":
        raw = row["input"]
        data = json_value(raw)
        return _command(_arg(data, "command", "cmd") if isinstance(data, dict) else raw)
    if kind == "web_search":
        terms = json_value(row["patterns"], [])
        host = next((safe.domain(t) for t in terms[:12] if safe.domain(t)), None) if isinstance(terms, list) else None
        return _web("Web search", terms, host)
    if kind == "file_change":
        return _file("File change", row["file"], True)
    if kind == "dynamic_tool":
        return _tool(row["tool"], row["input"])
    if kind == "todo_list":
        action = Action("plan", "Plan updated", hints=["planning"])
        size, done = row["step_count"], row["completed"]
        if size and isinstance(done, int) and 0 <= done <= size:
            action.final.update(progress=round(100 * done / size, 2))
            action.final_meta.update(completed_steps=done, total_steps=size)
        return action
    if kind in SIMPLE:
        action = Action(*SIMPLE[kind])
        if kind == "handoff":
            action.event = "handoff"
            action.final.update(model=safe.model(row["to_model"]))
        elif kind == "assistant_message":
            action.final.update(result_summary="Response recorded")
        return action
    return None


def _rows(db: sqlite3.Connection, threads: set[str], item_ids: set[str] | None) -> Iterator[sqlite3.Row]:
    field = "turn_item_id" if item_ids is not None else "thread_id"
    for marks, keys in groups(item_ids if item_ids is not None else threads):
        # Explicit JSON paths prevent collecting private fields on unrelated items.
        yield from db.execute(
            f"""SELECT turn_item_id, thread_id, run_id, type, status, updated_at, {office_column()} AS office,
                       json_extract(payload_json,'$.startedAt') AS started,
                       json_extract(payload_json,'$.completedAt') AS ended,
                       CASE WHEN type IN ('command_execution','dynamic_tool')
                            THEN substr(json_extract(payload_json,'$.input'),1,8192) END AS input,
                       CASE WHEN type='dynamic_tool' THEN substr(json_extract(payload_json,'$.toolName'),1,200) END AS tool,
                       CASE WHEN type='file_change' THEN substr(json_extract(payload_json,'$.fileName'),1,2048) END AS file,
                       CASE WHEN type='web_search' THEN substr(json_extract(payload_json,'$.patterns'),1,4096) END AS patterns,
                       CASE WHEN type='handoff' THEN json_extract(payload_json,'$.toModel') END AS to_model,
                       CASE WHEN type='command_execution' AND json_type(payload_json,'$.exitCode')='integer'
                            THEN json_extract(payload_json,'$.exitCode') END AS exit_code,
                       CASE WHEN type='todo_list' THEN json_array_length(payload_json,'$.steps') END AS step_count,
                       CASE WHEN type='todo_list' THEN (
                           SELECT count(*) FROM json_each(payload_json,'$.steps') AS step
                           WHERE CASE WHEN step.type='object' THEN json_extract(step.value,'$.status')='completed' END
                       ) END AS completed
                FROM {ITEMS}
                WHERE {field} IN ({marks})
                  AND type NOT IN ('checkpoint','user_message','subagent') AND json_valid(payload_json)""",
            keys,
        )


def _target_key(row: sqlite3.Row) -> str | None:
    """Digest of the Agents map target this item belongs to. The raw id may hold a path or host."""
    if row["type"] not in TARGETED:
        return None
    try:
        tid = item_target(row["type"], row["input"], row["tool"], row["file"])
    except Exception:
        return None
    return opaque("target", tid) if tid else None


def _exit_code(row: sqlite3.Row) -> int | None:
    code = row["exit_code"]
    return code if type(code) is int and -1 <= code <= 255 else None


def emit_items(
    db: sqlite3.Connection,
    batch: Batch,
    threads: set[str],
    contexts: dict[tuple, Context],
    item_ids: set[str] | None = None,
) -> None:
    for row in _rows(db, threads, item_ids):
        if row["thread_id"] not in threads:
            continue
        ctx = contexts.get((row["thread_id"], row["run_id"]))
        if ctx is None:
            continue  # Missing/ambiguous lineage. Never attach to the latest run by thread alone.
        action = _action(row)
        if action is None:
            continue
        record = opaque("item", row["thread_id"], row["turn_item_id"])
        status = "failed" if row["type"] == "error" else state(row["status"])
        start = epoch_ms(row["started"])
        end = epoch_ms(row["ended"]) or epoch_ms(row["updated_at"])
        if not ctx.contains(start or end):
            continue
        first = len(batch.events)
        updated = epoch_ms(row["updated_at"])
        target = {"target_key": key} if (key := _target_key(row)) else {}
        # Hold terminal-only facts until the observed end. Do not invent a start time.
        if start and (not end or start < end or status not in TERMINAL):
            waiting = action.kind in {"ask", "approval"} or status in {"waiting", "blocked"}
            opened = "waiting" if waiting else "queued" if status == "queued" else "running"
            if status == "blocked":
                opened = "blocked"
            emit(
                batch,
                ctx.event(
                    record,
                    "open",
                    start,
                    action.kind,
                    opened,
                    action.label,
                    start=start,
                    meta=action.meta,
                    hints=action.hints,
                    **action.fields,
                    **target,
                ),
            )
            if status not in TERMINAL:
                if ctx.contains(updated):
                    apply_office(batch, first, row["office"], updated)
                continue
        if not ctx.contains(end):
            continue
        fields = {**action.fields, **action.final, **target}
        if status in TERMINAL and (code := _exit_code(row)) is not None:
            fields["exit_code"] = code
        if status == "failed":
            fields["error_summary"] = "Recorded operation failure"
        emit(
            batch,
            ctx.event(
                record,
                "end" if status in TERMINAL else "open",
                end,
                action.kind,
                status,
                action.label,
                event=action.event if status == "completed" else None,
                start=start,
                meta={**action.meta, **action.final_meta},
                hints=action.hints,
                **fields,
            ),
        )
        if ctx.contains(updated):
            apply_office(batch, first, row["office"], updated)


def emit_usage(
    db: sqlite3.Connection,
    batch: Batch,
    threads: set[str],
    contexts: dict[tuple, Context],
    has_completed: bool,
    has_attempts: bool,
    turn_ids: set[str] | None = None,
) -> None:
    completed = "t.completed_at" if has_completed else "json_extract(t.payload_json,'$.completedAt')"
    run = "a.run_id" if has_attempts else "NULL"
    join = f" LEFT JOIN {ATTEMPTS} a ON a.attempt_id=t.run_attempt_id" if has_attempts else ""
    field = "t.provider_turn_id" if turn_ids is not None else "t.thread_id"
    for marks, keys in groups(turn_ids if turn_ids is not None else threads):
        # tokenUsage.usedTokens is context occupancy, not measured consumption.
        for row in db.execute(
            f"""SELECT t.thread_id, t.provider_turn_id, {run} AS run, {completed} AS ended,
                       json_extract(t.payload_json,'$.turnTokenUsage') AS usage,
                       json_extract(t.payload_json,'$.model') AS model
                FROM {TURNS} t {join}
                WHERE {field} IN ({marks}) AND json_valid(t.payload_json)""",
            keys,
        ):
            if row["thread_id"] not in threads:
                continue
            ctx = contexts.get((row["thread_id"], row["run"]))
            at = epoch_ms(row["ended"])
            data = json_value(row["usage"])
            if not (ctx and ctx.contains(at) and isinstance(data, dict)):
                continue
            scope, coverage = data.get("usageScope"), data.get("usageStatus")
            # Aggregated subtree usage would double-count child executions.
            if scope not in {"main_agent", None} or coverage not in {"complete", "partial", None}:
                continue
            inputs, outputs = quantity(data.get("inputTokens")), quantity(data.get("outputTokens"))
            if inputs is None and outputs is None:
                continue
            partial = scope is None or coverage != "complete" or inputs is None or outputs is None
            fields = {"input_tokens": inputs, "output_tokens": outputs}
            if turn_model := safe.model(row["model"]):
                fields["model"] = turn_model
            record = opaque("turn", row["thread_id"], row["provider_turn_id"])
            emit(
                batch,
                ctx.event(
                    record,
                    "usage",
                    at,
                    "usage",
                    "completed",
                    "Provider usage recorded",
                    event="usage",
                    meta={
                        "usage_basis": "partial_turn" if partial else "provider_turn",
                        "partial": partial,
                        "usage_scope": scope,
                        "usage_status": coverage,
                    },
                    **fields,
                ),
            )
