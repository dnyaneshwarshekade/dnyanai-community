"""Version-pinned opt-in triggers. No timers are enabled on installation."""

import hashlib
import secrets
import sqlite3
import time
from contextlib import closing, contextmanager


class Triggers:
    def __init__(self, root):
        self.path = root / "studio-triggers.sqlite"

    @contextmanager
    def db(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path, timeout=2)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("""CREATE TABLE IF NOT EXISTS bindings (
                id TEXT PRIMARY KEY, version INTEGER, actor TEXT, minutes INTEGER,
                due INTEGER, digest TEXT, revision TEXT, outcome TEXT)""")
            yield db

    def list(self):
        with self.db() as db:
            return [
                dict(r)
                for r in db.execute(
                    """SELECT id,version,minutes,due,digest!='' as webhook,revision,outcome FROM bindings"""
                )
            ]

    def configure(self, key, version, actor, minutes, webhook, expected):
        if minutes not in (0, 15, 60, 360, 1440):
            raise ValueError("Choose a supported interval")
        secret = secrets.token_urlsafe(32) if webhook else ""
        digest = hashlib.sha256(secret.encode()).hexdigest() if secret else ""
        due = int(time.time()) + 60 * minutes if minutes else 0
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            old = db.execute("SELECT revision FROM bindings WHERE id=?", (key,)).fetchone()
            if (old[0] if old else "") != expected:
                raise ValueError("Triggers changed. Refresh before saving.")
            if not minutes and not webhook:
                db.execute("DELETE FROM bindings WHERE id=?", (key,))
            else:
                db.execute(
                    "INSERT OR REPLACE INTO bindings VALUES(?,?,?,?,?,?,?,?)",
                    (key, version, actor, minutes, due, digest, secrets.token_hex(12), "armed"),
                )
        return secret

    def authenticate(self, key, token):
        with self.db() as db:
            row = db.execute("SELECT * FROM bindings WHERE id=?", (key,)).fetchone()
            if (
                row
                and row["digest"]
                and secrets.compare_digest(row["digest"], hashlib.sha256(token.encode()).hexdigest())
            ):
                return dict(row)
        return None

    def claim(self, now):
        if not self.path.exists():
            return None
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM bindings WHERE due>0 AND due<=? ORDER BY due LIMIT 1", (now,)).fetchone()
            if row:
                # Missed intervals collapse into one attempt. No automatic replay on restart.
                db.execute(
                    "UPDATE bindings SET due=?,outcome='claimed' WHERE id=?", (now + 60 * row["minutes"], row["id"])
                )
                return dict(row)
        return None

    def finish(self, row, outcome):
        with self.db() as db:
            db.execute("UPDATE bindings SET outcome=? WHERE id=? AND revision=?", (outcome, row["id"], row["revision"]))
