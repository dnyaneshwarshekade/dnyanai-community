"""Persist work before acknowledging intake. Never replay an uncertain external call."""

from __future__ import annotations

import json
import os
import sqlite3
import time
from contextlib import closing
from pathlib import Path


class Journal:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS work (
                    key TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,
                    status TEXT NOT NULL, updated INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS queued ON work(kind,status);
                CREATE TABLE IF NOT EXISTS cursor (name TEXT PRIMARY KEY, pos INTEGER NOT NULL);
            """)

    def recover(self):
        # Call only from the single daemon at startup. No automatic repeat after dispatch.
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE work SET status='uncertain' WHERE status='running'")

    def withdraw(self, key):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                """INSERT INTO work VALUES(?,'inbox','{}','cancelled',?)
                ON CONFLICT(key) DO UPDATE SET status='cancelled',payload='{}',updated=excluded.updated
                WHERE work.status='queued'""",
                (key, int(time.time())),
            )

    def enqueue(self, key, kind, payload):
        with closing(sqlite3.connect(self.path)) as db, db:
            return (
                db.execute(
                    "INSERT OR IGNORE INTO work VALUES(?,?,?,'queued',?)",
                    (key, kind, json.dumps(payload), int(time.time())),
                ).rowcount
                == 1
            )

    def claim(self, key):
        with closing(sqlite3.connect(self.path)) as db, db:
            return (
                db.execute(
                    "UPDATE work SET status='running',updated=? WHERE key=? AND status='queued'",
                    (int(time.time()), key),
                ).rowcount
                == 1
            )

    def finish(self, key, status):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                """UPDATE work SET status=?, updated=?,
                payload=CASE WHEN ? IN ('completed','ignored','cancelled') THEN '{}' ELSE payload END
                WHERE key=? AND status IN ('queued','running')""",
                (status, int(time.time()), status, key),
            )

    def queued(self, kind):
        with closing(sqlite3.connect(self.path)) as db:
            return [
                (key, json.loads(payload))
                for key, payload in db.execute(
                    "SELECT key,payload FROM work WHERE kind=? AND status='queued' ORDER BY rowid LIMIT 100",
                    (kind,),
                )
            ]

    def status(self, key):
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("SELECT status FROM work WHERE key=?", (key,)).fetchone()
            return row[0] if row else None

    def cursor(self):
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("SELECT pos FROM cursor WHERE name='wacli'").fetchone()
            return row[0] if row else None

    def advance(self, pos):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                """INSERT INTO cursor VALUES('wacli',?)
                ON CONFLICT(name) DO UPDATE SET pos=max(pos,excluded.pos)""",
                (pos,),
            )
