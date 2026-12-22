"""Read-time display names for Team Office tasks.

The durable history keeps only opaque IDs. When the owner opens the dashboard,
this resolver joins those IDs with the live T3, Bridge and WhatsApp databases
to show the thread title, project name, WhatsApp group and request text.
Nothing resolved here is written back to team-office.sqlite, so a renamed or
deleted thread, project or group changes or disappears on the next read.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from app.security.redact import redact
from app.teams.sources_core import epoch_ms, fingerprint, opaque, readonly

CONTROL = re.compile(r"[\x00-\x1f\x7f]+")
SPACE = re.compile(r"\s+")
# A bridge prompt can start with a routing header. It is not part of the task name.
HEADER = re.compile(r"^\s*(?:\[[^\]]{0,200}\]\s*)+")
TITLE_LIMIT = 120
REQUEST_LIMIT = 160


def clean(value, limit: int = TITLE_LIMIT) -> str | None:
    """One redacted line, no control characters, bounded length."""
    if not isinstance(value, str):
        return None
    text = SPACE.sub(" ", CONTROL.sub(" ", HEADER.sub("", value))).strip()
    if not text:
        return None
    text = SPACE.sub(" ", redact(text)).strip()
    if len(text) > limit:
        text = text[: limit - 1].rstrip() + "…"
    return text or None


@dataclass
class Snapshot:
    projects: dict[str, str] = field(default_factory=dict)  # opaque project id -> name
    threads: dict[str, tuple[str | None, str | None]] = field(default_factory=dict)  # thread -> (title, project)
    workflows: dict[str, dict] = field(default_factory=dict)  # opaque workflow root -> names
    chats: dict[str, tuple[str, bool]] = field(default_factory=dict)  # opaque chat id -> (name, is group)


def _table(db: sqlite3.Connection, name: str) -> set[str]:
    return {row[1] for row in db.execute(f"PRAGMA table_info({name})")}


class Labels:
    def __init__(
        self,
        t3_db: Path | None,
        workflows_db: Path | None,
        wacli_db: Path | None,
        bridge_state: Path | None = None,
        ttl: float = 10.0,
    ):
        self.paths = {"t3": t3_db, "workflows": workflows_db, "wacli": wacli_db, "state": bridge_state}
        self.ttl = ttl
        self._lock = threading.Lock()
        self._checked = 0.0
        self._prints: dict[str, str] = {}
        self._parts: dict[str, Snapshot] = {}
        self.snapshot = Snapshot()

    # Each source is read independently. One missing or locked file keeps the others.
    def _t3(self, db: sqlite3.Connection) -> Snapshot:
        out = Snapshot()
        names = {}
        if "title" in _table(db, "projection_projects"):
            for pid, title in db.execute("SELECT project_id, title FROM projection_projects WHERE deleted_at IS NULL"):
                if pid and (name := clean(title, 60)):
                    names[pid] = name
                    out.projects[opaque("project", pid)] = name
        for table in ("projection_threads", "orchestration_v2_projection_threads"):
            cols = _table(db, table)
            if not {"thread_id", "title", "project_id"} <= cols:
                continue
            where = "WHERE deleted_at IS NULL" if "deleted_at" in cols else ""
            for tid, title, pid in db.execute(f"SELECT thread_id, title, project_id FROM {table} {where}"):
                if tid:
                    old = out.threads.get(tid, (None, None))
                    out.threads[tid] = (clean(title) or old[0], names.get(pid) or old[1])
        return out

    def _workflows(self, db: sqlite3.Connection) -> Snapshot:
        out = Snapshot()
        if not {"run_id", "state_json"} <= _table(db, "workflow_runs"):
            return out
        rows = db.execute("""SELECT run_id,
            json_extract(state_json,'$.project'), json_extract(state_json,'$.chat'),
            json_extract(state_json,'$.chatName'), json_extract(state_json,'$.isGroup'),
            json_extract(state_json,'$.task')
            FROM workflow_runs WHERE json_valid(state_json)""")
        for rid, project, chat, chat_name, group, task in rows:
            names = self._names(out, project, chat, task)
            if names.get("chat_id") and (name := clean(chat_name, 80)):
                out.chats.setdefault(names["chat_id"], (name, chat.endswith("@g.us") or bool(group)))
            if names:
                out.workflows[opaque("workflow", str(rid))] = names
        return out

    @staticmethod
    def _names(out: Snapshot, project, chat, task, chat_name=None) -> dict:
        names = {}
        if isinstance(project, str) and project and (name := clean(project, 60)):
            out.projects.setdefault(opaque("project", project), name)
            names["project"] = name
        if isinstance(chat, str) and chat:
            names["chat_id"] = opaque("chat", chat)
            if name := clean(chat_name, 80):
                out.chats.setdefault(names["chat_id"], (name, chat.endswith("@g.us")))
        if request := clean(task, REQUEST_LIMIT):
            names["request"] = request
        return names

    def _state(self, path: Path) -> Snapshot:
        """Older Bridge history and schedule runs, keyed like sources_bridge keys them."""
        out = Snapshot()
        data = json.loads(path.read_text(encoding="utf-8"))
        chat_names = data.get("chatNames") if isinstance(data.get("chatNames"), dict) else {}
        for row in data.get("history") or []:
            if not isinstance(row, dict) or row.get("runId") or not isinstance(row.get("threadId"), str):
                continue
            end = epoch_ms(row.get("at"))
            if end and (names := self._names(out, row.get("project"), row.get("chat"), row.get("task"))):
                out.workflows[opaque("legacy", row["threadId"], end)] = names
        for item in data.get("scheduleRuns") or []:
            if not isinstance(item, dict) or not isinstance(item.get("key"), str) or not item["key"]:
                continue
            entry = item.get("entry") if isinstance(item.get("entry"), dict) else {}
            chat = item.get("chat") or entry.get("chat")
            names = self._names(out, entry.get("project"), chat, entry.get("task"))
            if names:
                out.workflows[opaque("schedule", item["key"])] = names
        for jid, name in chat_names.items():
            if isinstance(jid, str) and (name := clean(name, 80)):
                out.chats.setdefault(opaque("chat", jid), (name, jid.endswith("@g.us")))
        return out

    def _wacli(self, db: sqlite3.Connection) -> Snapshot:
        out = Snapshot()
        if {"jid", "name"} <= _table(db, "chats"):
            for jid, name in db.execute("SELECT jid, name FROM chats WHERE name IS NOT NULL AND name<>''"):
                if name := clean(name, 80):
                    out.chats[opaque("chat", jid)] = (name, str(jid).endswith("@g.us"))
        # A group subject is more current than the chat list entry.
        if {"jid", "name"} <= _table(db, "groups"):
            for jid, name in db.execute("SELECT jid, name FROM groups WHERE name IS NOT NULL AND name<>''"):
                if name := clean(name, 80):
                    out.chats[opaque("chat", jid)] = (name, True)
        return out

    def refresh(self) -> Snapshot:
        now = time.monotonic()
        if now - self._checked < self.ttl:
            return self.snapshot
        with self._lock:
            if now - self._checked < self.ttl:
                return self.snapshot
            readers = {"t3": self._t3, "workflows": self._workflows, "wacli": self._wacli, "state": self._state}
            changed = False
            for name, reader in readers.items():
                path = self.paths.get(name)
                if not path or not Path(path).is_file():
                    changed |= self._parts.pop(name, None) is not None
                    continue
                stamp = fingerprint(Path(path), wal=name != "state")
                if self._prints.get(name) == stamp:
                    continue
                try:
                    if name == "state":
                        self._parts[name] = reader(Path(path))
                    else:
                        with readonly(Path(path)) as db:
                            self._parts[name] = reader(db)
                    self._prints[name] = stamp
                    changed = True
                except (sqlite3.Error, OSError, ValueError, TypeError) as exc:
                    # Keep the previous names for this source and retry later.
                    logging.getLogger(__name__).warning(
                        "Team Office names unavailable from %s (%s)", name, type(exc).__name__
                    )
            if changed:
                merged = Snapshot()
                for name in ("state", "workflows", "wacli", "t3"):  # later sources win
                    part = self._parts.get(name)
                    if part:
                        merged.projects.update(part.projects)
                        merged.threads.update(part.threads)
                        merged.workflows.update(part.workflows)
                        merged.chats.update(part.chats)
                self.snapshot = merged
            self._checked = now
            return self.snapshot

    def apply(self, row, event: dict) -> dict:
        """Add display names to one public event. Never raises."""
        try:
            names = self.refresh()
            meta = json.loads(row["metadata_json"] or "{}")
            ref = names.workflows.get(meta.get("origin_ref") or "", {})
            thread_title, thread_project = names.threads.get(row["thread_id"] or "", (None, None))
            project = names.projects.get(row["project_id"] or "") or thread_project or ref.get("project")
            chat_id = row["source_chat_id"] or ref.get("chat_id")
            chat = names.chats.get(chat_id or "")
            if thread_title:
                event["threadTitle"] = thread_title
            if ref.get("request"):
                event["request"] = ref["request"]
            if project:
                event["projectName"] = project
            if chat:
                event["chat"], event["chatType"] = chat[0], "group" if chat[1] else "direct"
        except Exception as exc:  # A display name must never hide the activity itself.
            logging.getLogger(__name__).warning("Team Office name lookup failed (%s)", type(exc).__name__)
        return event
