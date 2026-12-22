"""Offline operations for the DnyanAdmin Team Office derived database."""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from contextlib import closing
from functools import partial
from pathlib import Path
from time import monotonic

from app.config import load_backend_config
from app.teams.catalog import load_catalog
from app.teams.service import make_store
from app.teams.sources import collect
from app.teams.store import APPLICATION_ID, SCHEMA, OfficeStore


def inspect(path: Path, backup: Path | None = None) -> dict:
    """Read the current version without triggering migration or collection."""
    if path.is_symlink() or not path.is_file():
        raise ValueError("Missing or unsafe derived database")
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("BEGIN")
        if db.execute("PRAGMA application_id").fetchone()[0] != APPLICATION_ID:
            raise ValueError("Unexpected application")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if not 0 <= version <= SCHEMA:
            raise ValueError("Unsupported schema version")
        if db.execute("PRAGMA quick_check").fetchone()[0] != "ok" or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("Derived database integrity error")
        result = dict(schema=version, integrity="ok")
        if version:
            count, unique, tasks = db.execute(
                "SELECT count(*),count(DISTINCT source_event_id),count(DISTINCT task_id) FROM team_task_activity"
            ).fetchone()
            result.update(events=count, duplicates=count - unique, tasks=tasks)
            state = db.execute("SELECT revision,synced_at,sources_json FROM team_sync_state WHERE id=1").fetchone()
            result.update(revision=state[0], syncedAt=state[1], sources=json.loads(state[2]))
        if backup is not None:
            fd = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            os.close(fd)
            with closing(sqlite3.connect(backup)) as copy:
                db.backup(copy)
                if copy.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                    raise ValueError("Backup failed integrity check")
            result.update(backedUp=True)
        return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["migrate", "status", "sync", "backfill", "backup", "rollback"])
    parser.add_argument("--directory", type=Path, help="Override the derived directory only. Input paths stay unchanged.")
    parser.add_argument("--backup", type=Path, help="New file for a consistent SQLite backup. Required for rollback.")
    parser.add_argument("--target", type=int, choices=range(SCHEMA), default=0, help="Schema level after rollback.")
    args = parser.parse_args(argv)
    if (args.action in ("rollback", "backup")) != bool(args.backup):
        parser.error("Specify --backup FILE for backup and rollback only.")
    if args.target and args.action != "rollback":
        parser.error("--target is only valid for rollback.")
    start = monotonic()
    try:
        cfg = load_backend_config()
        directory = args.directory or cfg.state_dir
        store = OfficeStore(directory, load_catalog())
        if args.action == "backup":
            result = inspect(store.path, args.backup)
        elif args.action == "status":
            result = inspect(store.path)
        elif args.action == "migrate":
            store.migrate()
            result = inspect(store.path)
        elif args.action == "rollback":
            current = inspect(store.path)
            if current["schema"] <= args.target:
                parser.error("Choose a target below the current schema.")
            store.rollback(args.backup, target=args.target)
            result = dict(inspect(store.path), backedUp=True)
        else:
            worker = make_store(cfg)
            worker.path = store.path
            summary = worker.sync(partial(collect, cfg), backfill=args.action == "backfill")
            result = {**inspect(store.path), **summary}
    except (ImportError, OSError, ValueError, RuntimeError, sqlite3.Error) as exc:
        # Never echo paths, source payloads, model credentials or SQLite errors.
        print(f"Team Office {args.action} failed ({type(exc).__name__}). Check paths, permissions and configuration.", file=sys.stderr)
        return 1
    print(json.dumps({**result, "elapsedMs": round((monotonic() - start) * 1000, 1)}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

