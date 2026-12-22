"""Small boundary types for the Team Office read-only ingestion pipeline."""

from __future__ import annotations

import json
import math
import re
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.teams.sources_safe import ROOT_TITLES, digest

TERMINAL = frozenset({"completed", "failed", "cancelled"})
STATUS = {
    "queued": "queued",
    "pending": "queued",
    "retrying": "queued",
    "created": "queued",
    "starting": "running",
    "preparing": "running",
    "in_progress": "running",
    "running": "running",
    "streaming": "running",
    "active": "running",
    "working": "running",
    "waiting": "waiting",
    "requested": "waiting",
    "awaiting_input": "waiting",
    "awaiting_approval": "waiting",
    "waiting_for_input": "waiting",
    "blocked": "blocked",
    "denied": "blocked",
    "completed": "completed",
    "succeeded": "completed",
    "done": "completed",
    "success": "completed",
    "answered": "completed",
    "approved": "completed",
    "resolved": "completed",
    "error": "failed",
    "failed": "failed",
    "timeout": "failed",
    "timed_out": "failed",
    "missed": "failed",
    "cancelled": "cancelled",
    "canceled": "cancelled",
    "interrupted": "cancelled",
    "stopped": "cancelled",
    "rejected": "cancelled",
    "idle": "idle",
}
STATUS_EVENT = {
    "queued": "request",
    "running": "start",
    "waiting": "wait",
    "blocked": "block",
    "completed": "complete",
    "failed": "fail",
    "cancelled": "cancel",
}

# These are source metadata values, never keywords scanned in a task or URL.
# A reference to an issue during an investigation is not an issue origin.
ORIGINS = {
    "schedule": "Schedule",
    "scheduler": "Schedule",
    "scheduled": "Schedule",
    "scheduledtask": "Schedule",
    "scheduledautomation": "Schedule",
    "github": "GitHub",
    "githubissue": "GitHub",
    "manual": "Manual",
    "manualrequest": "Manual",
    "monitor": "Monitoring",
    "monitoring": "Monitoring",
    "monitoringalert": "Monitoring",
    "whatsapp": "WhatsApp",
    "wacli": "WhatsApp",
    "bridge": "Bridge",
    "dashboard": "Dashboard",
    "dnyanadmin": "Dashboard",
}


def origin(value: object, default: str = "T3") -> str:
    if not isinstance(value, str):
        return default
    key = value.strip().lower().replace("-", "").replace("_", "").replace(" ", "")
    return ORIGINS.get(key, default)


def state(value: Any) -> str:
    return STATUS.get(str(value or "").lower(), "unknown")


def epoch_ms(value: Any) -> int | None:
    """T3 uses ISO 8601, the workflow DB uses seconds, schedules and ledgers use milliseconds."""
    if value is None or isinstance(value, bool):
        return None
    try:
        if isinstance(value, str) and not value.isdecimal():
            stamp = datetime.fromisoformat(value)
            if stamp.tzinfo is None:
                stamp = stamp.replace(tzinfo=UTC)
            v = stamp.timestamp() * 1000
        else:
            v = float(value)
            if v < 100_000_000_000:
                v *= 1000
        return int(round(v)) if math.isfinite(v) and 0 < v < 253402300800000 else None
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def quantity(value: Any) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 10**15:
        return value
    return None


def json_value(value: Any, fallback: Any = None) -> Any:
    try:
        return json.loads(value) if isinstance(value, str) else value
    except (ValueError, RecursionError):
        return fallback


def opaque(kind: str, *parts: object) -> str:
    return f"{kind}:{digest(*parts)}"


def fingerprint(path: Path, *, wal: bool = False) -> str:
    def stat(file: Path) -> tuple:
        try:
            s = file.stat()
            return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns
        except FileNotFoundError:
            return ()

    return digest(stat(path), stat(path.with_name(path.name + "-wal")) if wal else ())


@contextmanager
def readonly(path: Path) -> Iterator[sqlite3.Connection]:
    """No implicit source creation and no immutable=1 on a live WAL database."""
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.25)) as db:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA query_only = 1")
        db.execute("PRAGMA trusted_schema = 0")
        db.execute("BEGIN")
        yield db


def columns(db: sqlite3.Connection, table: str) -> set[str]:
    # Parameterized table names, including when a fixture omits optional projections.
    return {r[0] for r in db.execute("SELECT name FROM pragma_table_info(?)", (table,))}


@dataclass
class Batch:
    events: list[dict] = field(default_factory=list)
    cursor: dict = field(default_factory=dict)
    aliases: dict[str, str] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    sources: dict[str, str] = field(default_factory=dict)

    def warn(self, source: str, message: str) -> None:
        # Error text from SQLite, JSON or the filesystem can contain private paths and values.
        self.sources[source] = "degraded"
        if message not in self.warnings:
            self.warnings.append(message)


@dataclass(frozen=True)
class Context:
    """A source-scoped identity with safe, point-in-time attributes."""

    root: str
    source: str
    fields: dict = field(default_factory=dict)
    meta: dict = field(default_factory=dict)
    # Only native, unscoped child operations need an interval check. A later
    # independent run may reuse the employee's thread without a new delegation.
    active_from: int | None = None
    active_until: int | None = None

    def contains(self, at: int | None):
        return at is not None and (self.active_from is None or at >= self.active_from) and (
            self.active_until is None or at <= self.active_until
        )

    def event(
        self,
        record: str,
        phase: str,
        at: int | None,
        activity: str,
        status: str,
        description: str,
        *,
        event: str | None = None,
        start: int | None = None,
        meta: dict | None = None,
        hints: list[str] | None = None,
        **fields: Any,
    ) -> dict | None:
        if not at:
            return None
        data = {
            "root": self.root,
            "source_event_id": f"{record}:{phase}",
            "source": self.source,
            "task_title": ROOT_TITLES.get(self.source, "Recorded task"),
            "at": at,
            "event_type": event or STATUS_EVENT.get(status, "progress"),
            "activity_type": activity,
            "status": status,
            "activity_description": description,
            "metadata_json": {
                "helper": False,
                "root_agent": False,
                "correlation": "recorded",
                **self.meta,
                **(meta or {}),
                "record_id": record,
            },
            "_hints": hints or [],
            **self.fields,
            **fields,
        }
        if start and start <= at:
            data["started_at"] = start
        if status in TERMINAL:
            data["completed_at"] = at
            if start and start <= at:
                data["duration_ms"] = at - start
        return {k: v for k, v in data.items() if v is not None}


def emit(batch: Batch, event: dict | None) -> None:
    if event:
        batch.events.append(event)


SLUG = re.compile(r"[a-z][a-z0-9-]{0,31}")
RELATIONSHIPS = {"approval", "collaboration", "delegation", "dependency", "handoff"}


def _slug(value: object) -> bool:
    return isinstance(value, str) and bool(SLUG.fullmatch(value)) and value not in {
        "constructor", "prototype", "tostring",
    }


def office_column(column: str = "payload_json") -> str:
    """Bound the optional marker and reject strings containing embedded JSON."""
    if column not in {"payload_json", "state_json"}:
        raise ValueError("Unexpected metadata column")
    return f"""CASE WHEN json_valid({column}) THEN CASE
        WHEN json_type({column}, '$.teamOffice')='object'
        THEN substr(json_extract({column}, '$.teamOffice'),1,4096) END END"""


def apply_office(
    batch: Batch, first: int, raw: object, updated: int | None = None, *, node: str | None = None
) -> None:
    """Attach explicit teamOffice metadata only at its observation boundary.

    The source controls neither task IDs nor helper flags. One additional
    transition is needed only when a fact arrived between lifecycle events.
    It shares the original operation ID, so elapsed work is counted once.
    """
    if not raw or first == len(batch.events):
        return
    # Imported lazily because the privacy module also uses Context's datatypes.
    from app.teams.privacy import NAMES, TASK_ID

    values = json_value(raw)
    if not isinstance(values, dict) or (node is not None and values.get("node") != node):
        return
    record = batch.events[first]["metadata_json"]["record_id"]
    rows = [e for e in batch.events[first:] if e["metadata_json"]["record_id"] == record]
    # Workflow state accumulates across nodes. A matching checkpoint is the
    # earliest proof the marker existed, even if it carries an earlier time.
    if updated is None and "observedAt" not in values and rows[-1]["status"] not in TERMINAL:
        return
    bound = updated or rows[-1]["at"]
    at = epoch_ms(values["observedAt"]) if "observedAt" in values else bound
    if not at or at > bound:
        return
    if node is not None:
        at = bound
    if at < rows[0]["at"]:
        return
    fields, meta = {}, {}
    teams = values.get("teamIds", [values.get("teamId")])
    if isinstance(teams, list) and len(teams) <= 60:
        ids = list(dict.fromkeys(t for t in teams if _slug(t)))
        if ids:
            fields["team_ids"] = ids
    for key, name in (("assignedBy", "assigned_by"), ("assignedTo", "assigned_to")):
        role = values.get(key)
        if isinstance(role, str) and role in NAMES:
            fields[name] = role
    if _slug(values.get("dependencyTeamId")):
        fields["dependency_team_id"] = values["dependencyTeamId"]
    task = values.get("dependencyTaskId")
    if isinstance(task, str) and TASK_ID.fullmatch(task):
        fields["dependency_task_id"] = task
    if _slug(values.get("fromTeam")):
        meta["from_team"] = values["fromTeam"]
    relation = values.get("relationship")
    if isinstance(relation, str) and relation in RELATIONSHIPS:
        meta["relationship"] = relation
    if not fields and not meta:
        return
    marker = next((e for e in rows if e["at"] == at), None)
    if marker is None:
        current = max((e for e in rows if e["at"] < at), key=lambda e: e["at"])
        marker = {**current, "source_event_id": record + ":office", "at": at, "event_type": "update"}
        batch.events.append(marker)
        rows.append(marker)
    for row in rows:
        if row["at"] >= at:
            # Recorded child assignments take precedence over an optional role.
            for key, value in fields.items():
                row.setdefault(key, value)
    marker["metadata_json"] = {**marker["metadata_json"], **meta}
    if meta.get("relationship") in {"approval", "delegation", "dependency", "handoff"}:
        if marker["status"] not in {"failed", "cancelled"}:
            marker["event_type"] = relation


@dataclass(frozen=True)
class Claim:
    """Candidate ownership of T3 work. Raw join keys live only for one collection."""

    root: str
    source: str
    start: int
    end: int | None
    thread: str | None = None
    receipt: str | None = None
    thread_hash: str | None = None

    @property
    def match_key(self) -> str | None:
        return digest(self.thread) if self.thread else self.thread_hash


def project_fields(value: Any) -> dict:
    if not isinstance(value, str) or not value:
        return {}
    pid = opaque("project", value)
    return {"project_id": pid, "project_name": f"Project · {pid[-6:]}"}


def employee(tid: str, *, helper: bool = False) -> dict:
    from app.teams.sources_safe import thread_id

    public = thread_id(tid)
    label = "Helper" if helper else "T3"
    return {
        "thread_id": public,
        "agent_id": public or opaque("employee", tid),
        "agent_name": f"{label} · {digest(tid)[:6]}",
    }
