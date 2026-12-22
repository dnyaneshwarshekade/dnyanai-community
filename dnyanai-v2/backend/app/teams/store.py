"""Transactional history for the read-only office. All state lives under DnyanAdmin.

Source adapters never receive a writable handle. Cursor, alias changes and events
commit together. A file lock serializes collection across app listeners, processes
and CLI invocations. Readers use short WAL snapshots during a backfill.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import sqlite3
import threading
import time
import uuid
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from pathlib import Path

from app.teams.catalog import Classifier, Department
from app.teams.privacy import TASK_ID, encode, normalize, public_event
from app.teams.sources_core import Batch
from app.teams.sources_safe import digest

DAY = 86_400_000
WINDOWS = {"live": 900_000, "1h": 3_600_000, "6h": 21_600_000, "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY}
MIGRATIONS = Path(__file__).with_name("migrations")
SCHEMA = 3
APPLICATION_ID = 0x444E594F  # DNYO
STATE = "SELECT * FROM team_sync_state WHERE id=1"
ACTIVE = ("running", "waiting", "blocked", "queued")


def now_ms() -> int:
    return int(time.time() * 1000)


def task_id(root: str, at: int) -> str:
    year = datetime.fromtimestamp(at / 1000, UTC).year
    return f"TASK-{year}-{digest('dnyanai-office', root)[:12].upper()}"


def windows(name: str, now: int, start: int | None = None, end: int | None = None) -> tuple[int, int]:
    until = min(now if end is None else end, now)
    if name == "custom":
        if start is None or end is None or not 0 < start <= until:
            raise ValueError("Choose a valid start and end time")
        return start, until
    if name == "all":
        return 0, until
    if name not in WINDOWS:
        raise ValueError("Invalid time window")
    return max(0, until - WINDOWS[name]), until


def _upsert(db, row: dict, now: int, revision: int) -> bool:
    # A replay of the same source transition does not change its ID or revision.
    # Alias merges rewrite the three task references in place. Compare those
    # columns directly, so a later backfill of the same content stays a no-op.
    references = ("task_id", "parent_task_id", "dependency_task_id")
    for name in references[1:]:
        if row.get(name):
            target = db.execute("SELECT task_id FROM team_task_alias WHERE alias=?", (row[name],)).fetchone()
            if target:
                row[name] = target[0]
    content = {k: v for k, v in row.items() if k not in references}
    fingerprint = hashlib.sha256(encode(content).encode()).hexdigest()
    values = {**row, "fingerprint": fingerprint, "revision": revision, "created_at": now, "updated_at": now}
    cols = ",".join(values)
    marks = ",".join("?" for _ in values)
    setters = ",".join(f"{k}=excluded.{k}" for k in values if k not in {"source_event_id", "created_at"})
    result = db.execute(
        f"""INSERT INTO team_task_activity({cols}) VALUES({marks})
        ON CONFLICT(source_event_id) DO UPDATE SET {setters}
        WHERE team_task_activity.fingerprint<>excluded.fingerprint
           OR team_task_activity.task_id IS NOT excluded.task_id
           OR team_task_activity.parent_task_id IS NOT excluded.parent_task_id
           OR team_task_activity.dependency_task_id IS NOT excluded.dependency_task_id
        RETURNING id""",
        tuple(values.values()),
    ).fetchone()
    if not result:
        return False
    _index(db, result[0], json.loads(row["team_ids"]))
    return True


def _index(db, row_id: int, teams: list[str]) -> None:
    db.execute("DELETE FROM team_activity_index WHERE activity_id=?", (row_id,))
    db.executemany("INSERT INTO team_activity_index(team_id,activity_id) VALUES(?,?)", ((t, row_id) for t in teams))


def _aliases(db, batch: Batch, now: int, rev: int) -> tuple[dict[str, str], bool]:
    """Preserve the first known root ID on late joins. Keep both old deep links resolvable."""
    graph = {}
    earliest = {}
    for item in batch.events:
        key, at = item["root"], item["at"]
        earliest[key] = min(earliest.get(key, at), at)
        graph.setdefault(key, set())
    for alt, root in batch.aliases.items():
        graph.setdefault(alt, set()).add(root)
        graph.setdefault(root, set()).add(alt)
    assigned = {}
    merged = False
    # Only visit aliases touched by this batch.
    for key in graph:
        if key in assigned:
            continue
        stack, component = [key], set()
        while stack:
            node = stack.pop()
            if node in component:
                continue
            component.add(node)
            stack.extend(graph[node] - component)
        aliases = {digest("alias", x) for x in component}
        known = db.execute(
            "SELECT task_id,min(created_at) FROM team_task_alias WHERE alias IN ("
            + ",".join("?" for _ in aliases)
            + ") GROUP BY task_id ORDER BY 2,1",
            tuple(aliases),
        ).fetchall()
        if known:
            winner = known[0][0]
            for losing, _created in known[1:]:
                db.execute(
                    "UPDATE team_task_activity SET task_id=?,revision=?,updated_at=? WHERE task_id=?",
                    (winner, rev, now, losing),
                )
                db.execute("UPDATE team_task_alias SET task_id=? WHERE task_id=?", (winner, losing))
                db.execute(
                    "UPDATE team_task_activity SET dependency_task_id=?,revision=? WHERE dependency_task_id=?",
                    (winner, rev, losing),
                )
                db.execute(
                    "UPDATE team_task_activity SET parent_task_id=?,revision=? WHERE parent_task_id=?",
                    (winner, rev, losing),
                )
                merged = True
        else:
            if not any(k in earliest for k in component):
                continue
            canonical = min(component - set(batch.aliases) or component)
            winner = task_id(canonical, min(earliest.get(k, now) for k in component))
        db.executemany(
            "INSERT OR IGNORE INTO team_task_alias VALUES(?,?,?)", ((a, winner, now) for a in aliases | {winner})
        )
        for k in component:
            assigned[k] = winner
    return assigned, merged


class CorrectionConflict(Exception):
    """The operation changed while a reviewer was editing it."""


class OfficeStore:
    def __init__(
        self,
        state_dir: Path,
        catalog: dict[str, Department],
        *,
        retention_days=180,
        semantic=None,
        environment="",
        labels=None,
        clock=now_ms,
    ):
        self.path = state_dir / "team-office.sqlite"
        self.catalog = catalog
        self.classifier = Classifier(catalog, semantic)
        self.version = digest(
            "rules-3", tuple(d.model_dump() for d in catalog.values()), bool(semantic), retention_days
        )
        self.environment = environment
        self.labels = labels
        self.clock = clock
        self.retention_days = retention_days
        self._ready = False
        self._guard = threading.RLock()
        self._checked = 0

    @contextmanager
    def _writer(self):
        with self._guard:
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            fd = os.open(str(self.path) + ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                yield
            finally:
                os.close(fd)

    @contextmanager
    def _connect(self, *, read=False):
        mode = "ro" if read else "rw"
        with closing(sqlite3.connect(self.path.resolve().as_uri() + "?mode=" + mode, uri=True, timeout=4)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            if read:
                db.execute("PRAGMA query_only=ON")
                db.execute("BEGIN")
            with db:
                yield db

    def migrate(self):
        if self._ready and self.path.exists():
            return
        with self._writer():
            fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            os.close(fd)
            with self._connect() as db:
                version = db.execute("PRAGMA user_version").fetchone()[0]
                app_id = db.execute("PRAGMA application_id").fetchone()[0]
                if not 0 <= version <= SCHEMA or app_id not in (0, APPLICATION_ID):
                    raise ValueError("Unexpected Team Office database version")
                if (
                    app_id == 0
                    and db.execute("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").fetchone()
                ):
                    raise ValueError("Refusing to modify a database owned by another application")
                db.execute("PRAGMA journal_mode=WAL")
                for n in range(version+1,SCHEMA+1):
                    db.executescript((MIGRATIONS / f"{n:03}_up.sql").read_text())
                self._ready = True

    def rollback(self, backup: Path, target: int = 0):
        """Offline only. Always take a consistent, owner-only backup first."""
        with self._writer(), self._connect() as db:
            if db.execute("PRAGMA application_id").fetchone()[0] != APPLICATION_ID:
                raise ValueError("Not a Team Office database")
            fd = os.open(backup, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600)
            os.close(fd)
            with closing(sqlite3.connect(backup)) as copy:
                db.backup(copy)
                if copy.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                    raise ValueError("Backup check failed")
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if not 0 <= target < version <= SCHEMA:
                raise ValueError("Unexpected database version")
            for n in range(version,target,-1):
                db.executescript((MIGRATIONS / f"{n:03}_down.sql").read_text())
            self._checked = 0
            self._ready = False

    def sync(self, collect, *, backfill=False) -> dict:
        self.migrate()
        with self._writer(), self._connect() as db:
            state = db.execute(STATE).fetchone()
            before = state["revision"]
            full = backfill or state["classifier_version"] != self.version
            cursor = json.loads(state["cursor_json"])
            old_versions = {}
            if "t3" in cursor:
                old_versions = dict(db.execute("SELECT * FROM team_sync_versions"))
                cursor["t3"]["versions"] = old_versions
            batch = collect(cursor, backfill=full)
            new_versions = batch.cursor.get("t3", {}).pop("versions", old_versions)
            now, rev = self.clock(), before + 1
            cutoff = now - self.retention_days * DAY if self.retention_days else 0
            # Apply the same retention boundary to new backfills as to existing history.
            batch.events = [e for e in batch.events if e["at"] >= cutoff]
            cursor_json, sources_json, warnings_json = (
                encode(batch.cursor),
                encode(batch.sources),
                encode(batch.warnings),
            )
            # Source clocks may run ahead. A previously invisible event must
            # invalidate revision-only clients once the wall clock reaches it.
            last_check = state["synced_at"] or 0
            crossed_boundary = last_check > now or bool(db.execute(
                "SELECT 1 FROM team_task_activity WHERE occurred_at>? AND occurred_at<=? AND corrects IS NULL LIMIT 1",
                (last_check, now),
            ).fetchone())
            if (
                not crossed_boundary
                and not batch.events
                and not batch.aliases
                and not full
                and new_versions == old_versions
                and cursor_json == state["cursor_json"]
                and sources_json == state["sources_json"]
                and warnings_json == state["warnings_json"]
                and now - (state["synced_at"] or 0) < 60_000
                and (not cutoff or now - (state["pruned_at"] or 0) < 3600_000)
            ):
                self._checked = now
                return dict(
                    revision=before, changed=0, pruned=0, sources=batch.sources, warnings=batch.warnings, syncedAt=now
                )
            db.execute("BEGIN IMMEDIATE")
            if new_versions != old_versions:
                db.executemany(
                    "DELETE FROM team_sync_versions WHERE source_event_id=?",
                    ((k,) for k in old_versions.keys() - new_versions.keys()),
                )
                db.executemany(
                    "INSERT OR REPLACE INTO team_sync_versions VALUES(?,?)",
                    ((k, v) for k, v in new_versions.items() if old_versions.get(k) != v),
                )
            task_ids, reset = _aliases(db, batch, now, rev)
            reset = reset or crossed_boundary
            changed = 0
            for item in batch.events:
                row = normalize(item, task_ids[item["root"]], self.classifier)
                # A row can move out of a client's time, helper or task
                # scope. An incremental list of visible rows cannot remove it.
                moved = db.execute(
                    """SELECT task_id,record_id,is_helper FROM team_task_activity WHERE source_event_id=:source_event_id
                       AND (task_id<>:task_id OR occurred_at<>:occurred_at OR is_helper<>:is_helper
                            OR record_id<>:record_id)""",
                    row,
                ).fetchone()
                changed += int(_upsert(db, row, now, rev))
                if moved:
                    reset = True
                    # Preserve administrator decisions when better lineage
                    # relocates *all* phases of the original operation.
                    db.execute(
                        """UPDATE team_task_activity SET task_id=?,corrects=?,is_helper=?,updated_at=?,revision=?,
                               metadata_json=json_set(metadata_json,'$.helper',json(?))
                           WHERE task_id=? AND corrects=? AND NOT EXISTS(
                               SELECT 1 FROM team_task_activity WHERE task_id=? AND record_id=?
                               AND is_helper=? AND corrects IS NULL)""",
                        (row["task_id"], row["record_id"], row["is_helper"], now, rev,
                         encode(bool(row["is_helper"])), moved["task_id"], moved["record_id"],
                         moved["task_id"], moved["record_id"], moved["is_helper"]),
                    )
            pruned = 0
            pruned_at = state["pruned_at"] or 0
            if cutoff and (full or now - pruned_at >= 3600_000):
                pruned = db.execute("DELETE FROM team_task_activity WHERE occurred_at<?", (cutoff,)).rowcount
                pruned += db.execute(
                    """DELETE FROM team_task_activity AS c WHERE c.corrects IS NOT NULL
                       AND NOT EXISTS(SELECT 1 FROM team_task_activity a WHERE a.task_id=c.task_id
                                      AND a.record_id=c.corrects AND a.corrects IS NULL)"""
                ).rowcount
                db.execute(
                    "DELETE FROM team_task_alias WHERE NOT EXISTS (SELECT 1 FROM team_task_activity a WHERE a.task_id=team_task_alias.task_id)"
                )
                pruned_at = now
            reset = bool(reset or pruned or state["classifier_version"] != self.version)
            revision = rev if changed or reset else before
            # Source failure leaves its previous cursor intact. Adapter warnings are fixed messages.
            db.execute(
                """UPDATE team_sync_state SET revision=?,reset_revision=?,synced_at=?,pruned_at=?,
                       cursor_json=?,sources_json=?,warnings_json=?,classifier_version=? WHERE id=1""",
                (
                    revision,
                    revision if reset else state["reset_revision"],
                    now,
                    pruned_at,
                    cursor_json,
                    sources_json,
                    warnings_json,
                    self.version,
                ),
            )
            self._checked = now
            return dict(
                revision=revision,
                changed=changed,
                pruned=pruned,
                sources=batch.sources,
                warnings=batch.warnings,
                syncedAt=now,
            )

    @staticmethod
    def _resolve(db, task: str) -> str:
        row = (
            db.execute("SELECT task_id FROM team_task_alias WHERE alias=?", (task,)).fetchone()
            if TASK_ID.fullmatch(task)
            else None
        )
        if not row:
            raise LookupError("Unknown task")
        return row[0]

    def correct(self, task: str, record: str, teams: list[str], *, expected=None, request_id=None) -> dict:
        self.migrate()
        if len(set(teams)) != len(teams) or any(k not in self.catalog for k in teams):
            raise ValueError("Use unique, configured department IDs")
        with self._writer(), self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            task = self._resolve(db, task)
            original = db.execute(
                """SELECT * FROM team_task_activity WHERE task_id=? AND record_id=?
                AND corrects IS NULL ORDER BY occurred_at DESC,id DESC LIMIT 1""",
                (task, record),
            ).fetchone()
            if not original:
                raise LookupError("Unknown operation")
            ref = "manual:" + (request_id or uuid.uuid4().hex)
            if request_id:
                prior = db.execute(
                    "SELECT * FROM team_task_activity WHERE source_event_id=?", (digest("event", ref),)
                ).fetchone()
                if prior:
                    if (prior["task_id"], prior["corrects"], json.loads(prior["team_ids"])) != (task, record, teams):
                        raise CorrectionConflict()
                    return {"revision": prior["revision"], "taskId": task, "record": record,
                            "teams": teams, "decision": prior["id"], "repeated": True}
            last = db.execute(
                """SELECT id,occurred_at FROM team_task_activity WHERE task_id=? AND corrects=?
                   ORDER BY occurred_at DESC,id DESC LIMIT 1""", (task, record),
            ).fetchone()
            if expected is not None and expected != (last["id"] if last else 0):
                raise CorrectionConflict()
            now = max(self.clock(), last["occurred_at"] if last else 0)
            rev = db.execute(STATE).fetchone()["revision"] + 1
            row = normalize(
                dict(
                    root=task,
                    at=now,
                    source_event_id=ref,
                    source="Dashboard",
                    team_ids=teams,
                    activity_type="operation",
                    event_type="update",
                    status="completed",
                    activity_description="Department correction" if teams else "Automatic classification restored",
                    metadata_json={"record_id": ref, "helper": bool(original["is_helper"])},
                ),
                task,
                self.classifier,
            )
            row.update(
                activity_type="correction",
                corrects=record,
                classification_method="manual",
                classification_confidence=1 if teams else None,
                classification_evidence=encode(["Administrator correction" if teams else "Correction cleared"]),
            )
            _upsert(db, row, now, rev)
            db.execute("UPDATE team_sync_state SET revision=? WHERE id=1", (rev,))
            decision = db.execute("SELECT id FROM team_task_activity WHERE source_event_id=?",
                                  (row["source_event_id"],)).fetchone()[0]
            return {"revision": rev, "taskId": task, "record": record, "teams": teams, "decision": decision}

    def status(self):
        self.migrate()
        with self._connect(read=True) as db:
            state = db.execute(STATE).fetchone()
            stats = db.execute("""SELECT count(*) AS events,count(DISTINCT task_id) AS tasks,
                             min(occurred_at) AS oldest,max(occurred_at) AS newest FROM team_task_activity""").fetchone()
            return {**self._header(state), **dict(stats)}

    def _header(self, state):
        return {
            "revision": state["revision"],
            "syncedAt": max(self._checked, state["synced_at"] or 0) or None,
            "retentionDays": self.retention_days,
            "warnings": json.loads(state["warnings_json"]),
            "sources": json.loads(state["sources_json"]),
            "departments": [d.public() for d in self.catalog.values()],
        }

    # Effective departments of one operation: the latest correction wins, a cleared one restores the source.
    _TEAMS = """CASE WHEN c.team_ids IS NOT NULL AND c.team_ids!='[]' THEN c.team_ids ELSE a.team_ids END"""
    _CORRECTION = """LEFT JOIN team_task_activity c ON c.id=(
                        SELECT id FROM team_task_activity WHERE task_id=a.task_id AND corrects=a.record_id
                        ORDER BY occurred_at DESC,id DESC LIMIT 1)"""
    _SLIM = """a.record_id,a.task_id,a.thread_id,a.status,a.activity_type,a.occurred_at,a.started_at,a.completed_at,
               a.duration_ms,a.exit_code,a.is_helper,a.agent_name,a.activity_description,
               CASE WHEN c.team_ids!='[]' THEN c.classification_method ELSE a.classification_method END AS method,
               CASE WHEN c.team_ids!='[]' THEN c.classification_confidence ELSE a.classification_confidence END
               AS classification_confidence"""

    def _slim(self, row) -> dict:
        teams = [k for k in json.loads(row["teams"] or "[]") if k in self.catalog]
        return {
            "record": row["record_id"],
            "taskId": row["task_id"],
            "thread": row["thread_id"],
            "status": row["status"],
            "kind": row["activity_type"],
            "at": row["occurred_at"],
            "started": row["started_at"],
            "ended": row["completed_at"],
            "durationMs": row["duration_ms"],
            "exitCode": row["exit_code"],
            "confidence": row["classification_confidence"],
            "method": row["method"],
            "helper": bool(row["is_helper"]),
            "agent": row["agent_name"],
            "summary": row["activity_description"],
            "teams": [{"id": k, "name": self.catalog[k].name} for k in teams],
        }

    def records(self, record_ids: list[str]) -> dict[str, dict]:
        """Latest observed phase of each operation, keyed by record ID. Unknown IDs are absent."""
        self.migrate()
        ids = [r for r in dict.fromkeys(record_ids) if isinstance(r, str) and len(r) == 32][:2000]
        if not ids:
            return {}
        with self._connect(read=True) as db:
            rows = db.execute(
                f"""WITH latest AS (
                        SELECT * FROM (SELECT t.*, row_number() OVER (
                            PARTITION BY record_id ORDER BY occurred_at DESC,id DESC) AS rn
                          FROM team_task_activity t
                          WHERE record_id IN (SELECT value FROM json_each(?)) AND corrects IS NULL)
                        WHERE rn=1)
                    SELECT {self._SLIM},{self._TEAMS} AS teams FROM latest a {self._CORRECTION}""",
                (json.dumps(ids),),
            ).fetchall()
        return {row["record_id"]: self._slim(row) for row in rows}

    def target_history(self, key: str, since: int, *, helpers=False, limit=60) -> dict:
        """Operations recorded against one Agents target digest since a time, newest first, with a summary."""
        self.migrate()
        include = "" if helpers else "AND is_helper=0"
        with self._connect(read=True) as db:
            rows = db.execute(
                f"""WITH latest AS (
                        SELECT * FROM (SELECT t.*, row_number() OVER (
                            PARTITION BY record_id ORDER BY occurred_at DESC,id DESC) AS rn
                          FROM team_task_activity t
                          WHERE target_key=? AND corrects IS NULL {include})
                        WHERE rn=1 AND occurred_at>=?)
                    SELECT {self._SLIM},{self._TEAMS} AS teams FROM latest a {self._CORRECTION}
                    ORDER BY a.occurred_at DESC,a.id DESC LIMIT 20000""",
                (key, since),
            ).fetchall()
        items = [self._slim(row) for row in rows]
        teams: dict[str, dict] = {}
        for item in items:
            for team in item["teams"]:
                teams.setdefault(team["id"], {**team, "count": 0})["count"] += 1
        summary = {
            "uses": len(items),
            "failures": sum(1 for i in items if i["status"] in ("failed", "cancelled", "blocked")),
            "warnings": sum(1 for i in items if i["status"] == "completed" and i["exitCode"] not in (None, 0)),
            "agents": len({i["thread"] for i in items if i["thread"]}),
            "teams": sorted(teams.values(), key=lambda t: (-t["count"], t["name"])),
            "firstAt": items[-1]["at"] if items else None,
            "lastAt": items[0]["at"] if items else None,
        }
        return {"summary": summary, "items": items[:limit], "more": len(items) > limit}

    def page(
        self,
        *,
        window="live",
        start=None,
        end=None,
        helpers=False,
        task=None,
        since=None,
        after=0,
        limit=1500,
        snapshot=None,
        thread=None,
        team=None,
    ) -> dict:
        """A task touching the chosen window brings its earlier context, up to the end boundary.

        Limit pages by monotone ID. All clients sort by (occurred_at,id) for replay.
        A changed high-water mark invalidates a partial read to avoid mixed snapshots.
        """
        self.migrate()
        now = self.clock()
        lower, upper = windows("all" if task else window, now, start, end)
        with self._connect(read=True) as db:
            state = db.execute(STATE).fetchone()
            if snapshot is not None and snapshot != state["revision"]:
                return {**self._header(state), "reset": True, "events": [], "retry": True}
            reset = since is None or since < state["reset_revision"] or since > state["revision"]
            # A correction can remove the final match. A scoped delta cannot
            # signal that removal using matching rows alone.
            if (team or thread) and since != state["revision"]:
                reset = True
            params = {"low": lower, "high": upper, "after": after, "since": -1 if reset else since, "limit": limit + 1}
            include = "" if helpers else " AND is_helper=0"
            if task:
                params["task"] = self._resolve(db, task)
                scope = "SELECT :task AS task_id"
            else:
                scope = f"""SELECT DISTINCT task_id FROM team_task_activity WHERE occurred_at BETWEEN :low AND :high
                        AND corrects IS NULL {include}"""
                if window == "live":
                    scope += f""" UNION SELECT task_id FROM team_task_activity a WHERE is_root=1 AND occurred_at<=:high
                        AND status IN ('running','waiting','blocked','queued') {include}
                        AND id=(SELECT id FROM team_task_activity b WHERE b.task_id=a.task_id AND b.is_root=1
                            AND b.occurred_at<=:high {include} ORDER BY occurred_at DESC,id DESC LIMIT 1)"""
            if thread:
                scope += f""" INTERSECT SELECT task_id FROM team_task_activity WHERE thread_id=:thread AND occurred_at<=:high {include}"""
                params["thread"] = thread
            if team:
                if team not in self.catalog:
                    raise LookupError("Unknown department")
                # Match an operation's effective membership at the requested time.
                # A cleared correction is an explicit return to the source evidence.
                scope += f""" INTERSECT SELECT a.task_id FROM team_task_activity a
                              LEFT JOIN team_task_activity c ON c.id=(
                                SELECT id FROM team_task_activity
                                WHERE task_id=a.task_id AND corrects=a.record_id AND occurred_at<=:high
                                ORDER BY occurred_at DESC,id DESC LIMIT 1
                              )
                              JOIN team_activity_index i
                                ON i.activity_id=CASE WHEN c.team_ids IS NOT NULL AND c.team_ids!='[]'
                                                      THEN c.id ELSE a.id END
                              WHERE i.team_id=:team AND a.corrects IS NULL AND a.occurred_at<=:high
                              {"" if helpers else "AND a.is_helper=0"}"""
                params["team"] = team
            rows = db.execute(
                f"""WITH matching AS ({scope}) SELECT * FROM team_task_activity WHERE id>:after
                    AND revision>:since AND occurred_at<=:high AND task_id IN (SELECT task_id FROM matching)
                    {include} ORDER BY id LIMIT :limit""",
                params,
            ).fetchall()
            return {
                **self._header(state),
                "generatedAt": now,
                "windowStart": lower,
                "windowEnd": upper,
                "reset": reset,
                "events": [public_event(row, self.environment, self.labels) for row in rows[:limit]],
                "more": rows[limit - 1]["id"] if len(rows) > limit else None,
            }
