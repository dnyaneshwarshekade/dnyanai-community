"""Observe one T3 run without sending another prompt or relaying credentials."""

from __future__ import annotations

import asyncio
import logging
import re
import sqlite3
import time
from collections.abc import Awaitable, Callable
from contextlib import closing
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path

from app.security.redact import is_provider_error, redact, strip_t3_links

log = logging.getLogger(__name__)
AUTH = re.compile(
    r"browser (?:sign[- ]?in|login|authentication)|(?:authorization|verification|one.time|device|auth) code|"
    r"(?:waiting for|complete|finish|open|please|need(?:s)?).{0,70}(?:log[- ]?in|sign[- ]?in|authenticat|MFA|SSO)|"
    r"(?:awsapps\.com/start|signin\.aws\.amazon\.com|device\.sso\.|/oauth2?/authorize)",
    re.I | re.S,
)
SENSITIVE = re.compile(
    r"https?://|\b(?:password|token|secret|credentials?|OTP|PIN|MFA|code|passcode)\b|[\w+/=-]{32,}|\b\d{6,8}\b", re.I
)
LOGIN_NOTICE = (
    "🔒 Sign-in needed. Open Dnyan AI → Live and select this task to open T3. "
    "Complete the browser sign-in there. Keep codes and login links out of WhatsApp. "
    "I’ll keep watching this task."
)
INPUT_NOTICE = "❓ Open this task in Dnyan AI → Live → T3 to respond privately. I’ll keep watching."
TERMINAL = {"completed", "failed", "cancelled", "interrupted", "rolled_back"}


@dataclass
class Watch:
    entry: dict
    notify: Callable[[str, str], Awaitable[None]]
    private: bool = False
    interval: float = 300
    limit: int = 3
    count: int = 0
    queued: bool = False
    asked: bool = False
    auth: bool = False
    last: str = ""

    on_match: Callable | None = None
    matched_run: str | None = None
    last_sample: tuple = ()

    async def update(self, status, text, elapsed):
        if (status, text) != self.last_sample:
            self.last_sample = (status, text)
            self.entry.update(stage=status, lastProgress=int(time.time() * 1000))
        waiting = status == "waiting"
        login = bool(AUTH.search(text))
        if status == "queued" and not self.queued:
            self.queued = True
            await self.notify("queued", "⏳ Waiting for the previous task in T3. No need to send this request again.")
            return
        if status in TERMINAL:
            self.entry["waitingForAnswer"] = False
            return
        if login or waiting:
            self.entry["waitingForAnswer"] = True
            if login and not self.auth:
                self.auth = True
                await self.notify("login", LOGIN_NOTICE)
            elif waiting and not self.asked and not self.auth:
                self.asked = True
                await self.notify("input", INPUT_NOTICE)
            return
        if self.entry["waitingForAnswer"] and text and status == "running":
            self.entry["waitingForAnswer"] = False
        if self.interval <= 0 or self.count >= self.limit or elapsed < self.interval * (self.count + 1):
            return
        self.count += 1
        msg = "Waiting for the previous task in T3." if status == "queued" else "Still waiting for the result from T3."
        if self.private and text and text != self.last and not SENSITIVE.search(text) and "```" not in text:
            msg = strip_t3_links(redact(text))[:350] or msg
        self.last = text
        await self.notify(f"progress-{self.count}", f"⏳ {msg}")


# Per-task context also covers T3 calls made through fallbacks and QA.
watch_context: ContextVar[Watch | None] = ContextVar("t3_watch", default=None)


class Projection:
    """A read-only observer. Never infer ownership from the latest message on a thread."""

    def __init__(self, path: Path, thread_id: str | None, prompt: str):
        self.path = path
        self.thread = thread_id
        self.prompt = prompt.strip()
        self.run = None
        self.after = None

    def db(self):
        return sqlite3.connect(f"file:{self.path}?mode=ro", uri=True, timeout=0.2)

    def mark(self):
        if self.path.is_file():
            with closing(self.db()) as db:
                self.after = db.execute(
                    "SELECT coalesce(max(rowid),0) FROM orchestration_v2_projection_messages"
                ).fetchone()[0]

    def unfinished(self):
        """The turn ended while its own command was still open, and nothing has continued it."""
        if not self.thread or not self.run:
            return False
        with closing(self.db()) as db:
            return bool(
                db.execute(
                    """SELECT 1 FROM orchestration_v2_projection_runs r
                       JOIN orchestration_v2_projection_turn_items i
                         ON i.thread_id=r.thread_id AND i.run_id=r.run_id
                       WHERE r.thread_id=? AND r.run_id=? AND r.status='completed'
                         AND i.type='command_execution'
                         AND i.status NOT IN ('completed','failed','interrupted','cancelled')
                         AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs n
                                         WHERE n.thread_id=r.thread_id AND n.ordinal>r.ordinal)
                       LIMIT 1""",
                    (self.thread, self.run),
                ).fetchone()
            )

    def rejection(self, receipt):
        """Only retry a proven refusal of this exact turn, before any agent activity."""
        if not self.run:
            sample = self.sample()
            if not sample or sample[1]:
                return None
        if not self.run or receipt.get("runId") not in (None, self.run):
            return None
        if receipt.get("threadId") not in (None, self.thread):
            return None
        with closing(self.db()) as db:
            rows = db.execute(
                """SELECT r.provider_instance_id, i.type,
                          json_extract(i.payload_json,'$.failure.message'),
                          json_extract(i.payload_json,'$.failure.class')
                   FROM orchestration_v2_projection_runs r
                   JOIN orchestration_v2_projection_turn_items i
                     ON i.thread_id=r.thread_id AND i.run_id=r.run_id
                   WHERE r.thread_id=? AND r.run_id=? AND r.status='failed'""",
                (self.thread, self.run),
            ).fetchall()
            if sorted(row[1] for row in rows) != ["error", "user_message"]:
                return None
            provider, _, message, kind = next(row for row in rows if row[1] == "error")
            if not provider or not (kind in ("usage_limit", "rate_limit") or is_provider_error(message)):
                return None
            history = db.execute(
                """SELECT m.role, json_extract(m.payload_json,'$.text')
                   FROM orchestration_v2_projection_messages m
                   JOIN orchestration_v2_projection_runs r ON m.run_id=r.run_id AND m.thread_id=r.thread_id
                   WHERE m.thread_id=? AND r.status='completed' AND r.ordinal <
                     (SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id=?)
                   ORDER BY m.rowid DESC LIMIT 6""",
                (self.thread, self.run),
            ).fetchall()
            return (
                provider,
                message or kind,
                [
                    dict(role=r, text=t)
                    for r, t in reversed(history)
                    if t and not AUTH.search(t) and not SENSITIVE.search(t)
                ],
            )

    def sample(self):
        if self.after is None and not self.run:
            return None
        with closing(self.db()) as db:
            if not self.run:
                rows = db.execute(
                    """SELECT thread_id,run_id FROM orchestration_v2_projection_messages
                    WHERE rowid>? AND role='user' AND (? IS NULL OR thread_id=?)
                    AND trim(json_extract(payload_json,'$.text'),char(9,10,13,32))=? LIMIT 2""",
                    (self.after, self.thread, self.thread, self.prompt),
                ).fetchall()
                if len(rows) != 1:
                    return None
                self.thread, self.run = rows[0]
            row = db.execute(
                """SELECT status FROM orchestration_v2_projection_runs
                            WHERE thread_id=? AND run_id=?""",
                (self.thread, self.run),
            ).fetchone()
            if not row:
                return None
            item = db.execute(
                """SELECT json_extract(payload_json,'$.text') FROM orchestration_v2_projection_messages
                            WHERE thread_id=? AND run_id=? AND role='assistant' AND streaming=0
                            ORDER BY created_at DESC,rowid DESC LIMIT 1""",
                (self.thread, self.run),
            ).fetchone()
            return row[0], (item[0] or "").strip() if item else ""


async def still_open(projection):
    try:
        return await asyncio.to_thread(projection.unfinished)
    except (sqlite3.Error, OSError):
        return False


async def observe(projection, receipt, watch, poll=5, grace=180):
    """Keep the CLI's final receipt authoritative, including delegated turns.
    If the CLI exits for interactive input, follow its exact run to completion.
    A turn that ends with its own command still open only wrote a progress note. The CLI
    waits about 30 minutes for that command, so report the run unfinished after `grace`.
    """
    start = time.monotonic()
    waiting = None
    open_since = None
    while True:
        needs_input = False
        if waiting is None:
            done, _ = await asyncio.wait({receipt}, timeout=poll)
            if done:
                result = receipt.result()
                if result.get("status") != "waiting":
                    if result.get("status") == "completed":
                        projection.thread = result.get("threadId") or projection.thread
                        projection.run = result.get("runId") or projection.run
                        if await still_open(projection):
                            return {**result, "threadId": projection.thread, "_unfinished": True}
                    return result
                if not result.get("runId") or not result.get("threadId"):
                    raise RuntimeError("T3 input requested without a run receipt")
                needs_input = True
                waiting = result
                projection.thread, projection.run = result["threadId"], result["runId"]
        else:
            await asyncio.sleep(poll)
        try:
            sample = await asyncio.to_thread(projection.sample)
        except (sqlite3.Error, OSError):
            sample = None
        status, text = sample or ("waiting" if waiting else "unknown", "")
        if watch:
            if projection.thread and projection.run:
                watch.entry.update(threadId=projection.thread, runId=projection.run)
                if watch.on_match and watch.matched_run != projection.run:
                    try:
                        watch.on_match(projection.thread, projection.run)
                        watch.matched_run = projection.run
                    except OSError:
                        log.warning("Unable to persist observer")
            try:
                # The CLI may observe an input request before the projection updates.
                observed = "waiting" if needs_input and status not in TERMINAL else status
                await watch.update(observed, text, time.monotonic() - start)
            except Exception:
                log.warning("T3 progress delivery unavailable", exc_info=False)
        if status == "completed" and await still_open(projection):
            open_since = open_since or time.monotonic()
            if time.monotonic() - open_since >= grace:
                return {
                    **(waiting or {}),
                    "status": status,
                    "reply": text,
                    "threadId": projection.thread,
                    "runId": projection.run,
                    "_unfinished": True,
                }
            continue
        open_since = None
        if waiting and status in TERMINAL:
            return {**waiting, "status": status, "reply": text if status == "completed" else ""}


async def interrupt_confirmed(runner, cfg, job):
    """Only stop the exact run observed for this job. A helper reply alone is insufficient."""
    import json

    from app.security.redact import build_model_chain

    thread, run = job.get("threadId"), job.get("runId")
    if not thread or not run:
        return False

    def status():
        with closing(Projection(runner.db_path, thread, "").db()) as db:
            row = db.execute(
                "SELECT status FROM orchestration_v2_projection_runs WHERE thread_id=? AND run_id=?", (thread, run)
            ).fetchone()
            return row[0] if row else None

    chain = build_model_chain(cfg.get("helper"), cfg.get("helperFallbacks"))
    if not chain or status() not in ("preparing", "starting", "running", "waiting"):
        return False
    request = json.dumps(dict(threadId=thread, runId=run, stop=True, reason="Cancelled from dashboard or WhatsApp"))
    token = watch_context.set(None)
    try:
        async with asyncio.timeout(55):
            await runner.start_with_failover(
                proj_path=runner.default_cwd,
                prompt=f"Only call t3_thread_interrupt with exactly {request}. Do not interrupt any other run. Report status.",
                title="DnyanAdmin helper: interrupt",
                chain=chain,
            )
            for _ in range(12):
                if status() in ("cancelled", "interrupted"):
                    return True
                await asyncio.sleep(0.25)
    except (TimeoutError, RuntimeError, OSError, sqlite3.Error):
        return False
    finally:
        watch_context.reset(token)
    return False
