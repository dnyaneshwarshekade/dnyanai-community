"""Local quota history and self-chat notification preferences."""

import sqlite3
import time
from contextlib import closing

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.security.auth import atomic_write
from app.services.quotas import read


class Preferences(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    operations: bool = True
    stallMinutes: int = Field(default=15, ge=5, le=180)
    balance: bool = True
    reserve: int = Field(default=10, ge=0, le=90)
    backgroundReserve: int = Field(default=20, ge=0, le=95)
    delayMinutes: int = Field(default=60, ge=0, le=180)
    rotateAccounts: list[str] = Field(default_factory=list, max_length=50)
    enabled: bool = True
    resets: bool = True
    warnings: bool = True
    low: int = Field(default=25, ge=1, le=99)
    critical: int = Field(default=10, ge=1, le=98)
    daily: bool = True
    reportHour: int = Field(default=9, ge=0, le=23)
    quiet: bool = False
    start: int = Field(default=22, ge=0, le=23)
    end: int = Field(default=7, ge=0, le=23)

    @model_validator(mode="after")
    def valid(self):
        if self.backgroundReserve < self.reserve:
            raise ValueError("Scheduled reserve must cover interactive reserve")
        if self.low <= self.critical or (self.quiet and self.start == self.end):
            raise ValueError("Check thresholds and quiet hours")
        return self

    def silent(self, hour):
        return self.quiet and (hour - self.start) % 24 < (self.end - self.start) % 24

    def save(self, root):
        atomic_write(root / "quota-preferences.json", self.model_dump_json())

    @classmethod
    def load(cls, root):
        return cls.model_validate(read(root / "quota-preferences.json"))


def record(root, snapshot):
    rows = []
    for name, q in snapshot["providers"].items():
        if q.get("ok") and not q.get("stale") and not q.get("sharedWith"):
            for w in q.get("windows", []):
                if w.get("usedPct") is not None:
                    rows.append((name, w["key"], q["at"] // 300000, q["at"], max(0, 100 - w["usedPct"])))
    if not rows:
        return
    path = root / "quota-history.sqlite"
    path.touch(mode=0o600, exist_ok=True)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS samples (account TEXT, window TEXT, bucket INTEGER, at INTEGER, remaining REAL, PRIMARY KEY(account,window,bucket))"
        )
        db.execute("DELETE FROM samples WHERE at < ?", (time.time() * 1000 - 30 * 86400000,))
        db.executemany("INSERT OR REPLACE INTO samples VALUES (?,?,?,?,?)", rows)


def history(root, hours):
    path = root / "quota-history.sqlite"
    result = {}
    if path.exists():
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            for account, key, at, left in db.execute(
                "SELECT account,window,at,remaining FROM samples WHERE at>=? ORDER BY at",
                (time.time() * 1000 - hours * 3600000,),
            ):
                result.setdefault(account, {}).setdefault(key, []).append([at, round(left, 2)])
    return result
