"""Read-only, incremental Team Office collection.

The caller commits Batch.cursor atomically with the corresponding activity
rows. A failed source retains its previous cursor and does not erase history.
"""

from __future__ import annotations

import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path

from app.config import BackendConfig
from app.teams.sources_bridge import emit_bridge, read_bridge
from app.teams.sources_core import Batch, columns, fingerprint, readonly
from app.teams.sources_items import ATTEMPTS, ITEMS, TURNS, emit_items, emit_usage
from app.teams.sources_links import Family, read_threads
from app.teams.sources_safe import digest

RECONCILE_MS = 300_000
STREAM_EVENTS = {
    "run.created",
    "run.updated",
    "turn-item.updated",
    "provider-turn.updated",
    "run-attempt.updated",
    "run-attempt.created",
    "thread.created",
    "thread.metadata-updated",
    "thread.deleted",
    "subagent.updated",
    "runtime-request.updated",
    "context-handoff.updated",
    "plan.updated",
    "context-transfer.created",
}
ORDER = {
    "request": 0,
    "start": 1,
    "delegation": 2,
    "wait": 3,
    "block": 4,
    "approval": 5,
    "usage": 6,
    "result": 7,
    "handoff": 8,
    "complete": 9,
    "fail": 9,
    "cancel": 9,
}


@dataclass
class _Delta:
    sequence: int
    threads: set[str] | None = None
    items: set[str] | None = None
    turns: set[str] | None = None


def _stream(db: sqlite3.Connection, previous: dict, full: bool) -> _Delta:
    # The active v2 stream is stored in orchestration_events. A separate
    # orchestration_v2_events table can exist while remaining empty.
    cols = columns(db, "orchestration_events")
    if not {"sequence", "stream_id", "event_type"} <= cols:
        return _Delta(0)
    high = db.execute("SELECT coalesce(max(sequence),0) FROM orchestration_events").fetchone()[0]
    sequence = previous.get("sequence", 0)
    if full or not sequence or high < sequence:
        return _Delta(high)
    if high == sequence:
        return _Delta(high, set())
    count = db.execute("SELECT count(*) FROM orchestration_events WHERE sequence>?", (sequence,)).fetchone()[0]
    if count != high - sequence:
        # Compacted stream or restored DB. Reconcile the retained projections.
        return _Delta(high)
    # A thread can have thousands of observations. Identify the changed item
    # or turn from the source stream and hydrate by its indexed primary key.
    # Do not retain raw event IDs in the durable cursor.
    key = (
        (
            "CASE WHEN event_type IN ('turn-item.updated','provider-turn.updated') AND json_valid(payload_json) "
            "THEN json_extract(payload_json,'$.id') END"
        )
        if "payload_json" in cols
        else "NULL"
    )
    delta = _Delta(high, set(), set(), set())
    for tid, kind, item in db.execute(
        f"SELECT DISTINCT stream_id,event_type,{key} FROM orchestration_events WHERE sequence>?", (sequence,)
    ):
        if kind in STREAM_EVENTS:
            delta.threads.add(tid)
        if kind == "turn-item.updated" and delta.items is not None:
            if isinstance(item, str) and item:
                delta.items.add(item)
            else:
                delta.items = None
        if kind == "provider-turn.updated" and delta.turns is not None:
            if isinstance(item, str) and item:
                delta.turns.add(item)
            else:
                delta.turns = None
        if kind in {"run-attempt.updated", "run-attempt.created"}:
            delta.turns = None
    if "payload_json" not in cols:
        delta.items = delta.turns = None
    return delta


def _scopes(family: Family) -> dict[str, str]:
    # A new root or lineage association can shift older records even when
    # those items generated no update of their own.
    groups = {}
    for (tid, rid), ctx in family.contexts.items():
        groups.setdefault(tid, []).append(
            (rid or "", ctx.root, ctx.source, ctx.meta, ctx.fields, ctx.active_from, ctx.active_until)
        )
    return {digest(tid): digest(sorted(rows, key=lambda r: r[0])) for tid, rows in groups.items()}


def _read_t3(path: Path, prior: dict, batch: Batch, claims: dict) -> set[str]:
    if not path.is_file():
        batch.sources["t3"] = "missing"
        return set()
    stamp = path.stat()
    identity = digest(stamp.st_dev, stamp.st_ino)
    signature = fingerprint(path, wal=True)
    owner_version = digest(sorted((key, c.source, c.start, c.end, c.match_key, c.receipt) for key, c in claims.items()))
    now = int(time.time() * 1000)
    full = (
        prior.get("identity") != identity
        or prior.get("claims") != owner_version
        or not 0 <= now - prior.get("reconciled", 0) < RECONCILE_MS
    )
    with readonly(path) as db:
        threads = read_threads(db)
        retained = set(threads)
        delta = _stream(db, prior, full)
        high, changed = delta.sequence, delta.threads
        if not changed and signature != prior.get("stamp") and high == prior.get("sequence"):
            # Projection-only integrations without a progressing sequence.
            changed = None
            delta.items = delta.turns = None
        if changed is not None:
            changed &= retained
        candidate = Batch()
        scopes = prior.get("scopes", {})
        if changed is None or changed:
            has_items = {
                "turn_item_id",
                "thread_id",
                "run_id",
                "type",
                "status",
                "updated_at",
                "payload_json",
            } <= columns(db, ITEMS)
            family = Family(db, threads, claims, has_items)
            current = _scopes(family)
            if changed is not None and scopes != current:
                changed.update(tid for tid in retained if scopes.get(digest(tid)) != current.get(digest(tid)))
                delta.items = delta.turns = None
            scopes = current
            requested = retained if changed is None else family.expand(changed)
            family.emit(candidate, requested)
            if has_items:
                emit_items(db, candidate, requested, family.contexts, delta.items)
            turns = columns(db, TURNS)
            if {"provider_turn_id", "thread_id", "payload_json"} <= turns:
                has_attempts = "run_attempt_id" in turns and {"attempt_id", "run_id"} <= columns(db, ATTEMPTS)
                emit_usage(
                    db, candidate, requested, family.contexts, "completed_at" in turns, has_attempts, delta.turns
                )
            elif turns:
                candidate.warn("t3", "Provider usage metadata unavailable.")
    # A stream can publish many token updates without changing a single
    # operational fact. Compare only the allowlisted, sanitized projection.
    versions = dict(prior.get("versions", {})) if changed is not None else {}
    old = prior.get("versions", {})
    for event in candidate.events:
        key = event["source_event_id"]
        current = digest(event)
        versions[key] = current
        if current != old.get(key):
            batch.events.append(event)
    batch.sources.update(candidate.sources)
    batch.sources.setdefault("t3", "ready")
    batch.warnings.extend(candidate.warnings)
    alias_version = digest(sorted(candidate.aliases.items())) if changed is None or changed else prior.get("aliases")
    if alias_version != prior.get("aliases") or candidate.events and batch.events:
        batch.aliases.update(candidate.aliases)
    known = sorted(digest(tid) for tid in retained)
    batch.cursor["t3"] = {
        "identity": identity,
        "stamp": signature,
        "claims": owner_version,
        "sequence": high,
        "reconciled": now if changed is None else prior.get("reconciled", 0),
        "versions": versions,
        "scopes": scopes,
        "aliases": alias_version,
        "retained": known,
    }
    return set(known)


def _order(row):
    # Keep terminal task state after other same-millisecond operations.
    final = row["metadata_json"].get("root_agent") and row["status"] in {"completed", "failed", "cancelled"}
    order = ORDER.get(row["event_type"], 6)
    if row["source_event_id"].startswith("workflow:") and ":resume-" in row["source_event_id"]:
        order = ORDER["approval"] + 1
    return (row["at"], 10 if final else order, row["source_event_id"])


def collect(cfg: BackendConfig, cursor: dict, *, backfill: bool = False) -> Batch:
    # Preserve observer receipts across full refreshes. The Bridge removes the
    # short-lived observer file after successful completion.
    refresh = {key: cursor.get(key, {}) for key in ("receipts", "wacli")}
    prior = refresh if backfill else cursor
    batch = Batch(cursor=dict(cursor))
    bridge = read_bridge(cfg, batch, prior)
    try:
        retained = _read_t3(cfg.t3_db_path, prior.get("t3", {}), batch, bridge.claims)
    except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError, RecursionError):
        batch.warn("t3", "Unable to read T3 metadata. Retrying on the next sync.")
        retained = set()
    if batch.sources["t3"] != "ready":
        retained = set(cursor.get("t3", {}).get("retained", ()))
        batch.cursor["retry_actors"] = True
    elif batch.cursor.pop("retry_actors", False) and not backfill and bridge.records:
        # Refresh identities observed while T3 was down even when their
        # workflow did not change again. Source event keys stay identical.
        bridge = read_bridge(cfg, batch, refresh)
    emit_bridge(batch, bridge, retained)
    batch.events.sort(key=_order)
    return batch
