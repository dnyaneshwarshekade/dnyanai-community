"""Private group assessments. Input selects a fixed read, never a command or a destination."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import sqlite3
import time
from contextlib import closing
from datetime import datetime
from zoneinfo import ZoneInfo

import httpx

from app.bridge.access import access
from app.bridge.assessment_checks import diagnose
from app.channels.whatsapp import is_bot_text, norm_id
from app.runners.text_only import safe_assessment
from app.security.brain import brain_headers
from app.security.redact import redact, strip_t3_links

IST = ZoneInfo("Asia/Kolkata")
CHECKING = re.compile(r"checking[.!]?", re.I)
TOPICS = (
    (
        "Security tracker",
        r"\b(?:cspm|security tracker|cost estimate|cost estimation)\b",
        "Verify each finding, closure evidence, estimate and document name against the current tracker.",
    ),
    (
        "HTTP server errors",
        r"\b(?:5\d\d|bad gateway|gateway timeout)\b",
        "Compare upstream errors and latency at the reported time.",
    ),
    (
        "Authentication",
        r"\b(?:login|log in|sign[ -]?in|401|403|authentication|otp)\b",
        "Check identity provider errors against a failing request ID.",
    ),
    (
        "Database",
        r"\b(?:database|mysql|postgres(?:ql)?|redis|rds|db)\b",
        "Compare connection counts, locks and query latency.",
    ),
    (
        "Network",
        r"\b(?:dns|network|vpn|connectivity|connection refused)\b",
        "Check resolution and connectivity from the affected network.",
    ),
    (
        "Availability",
        r"\b(?:down|outage|unavailable|not working|timeout|slow|latency)\b",
        "Check service health and latency for the affected environment.",
    ),
    ("Deployment", r"\b(?:deploy\w*|release|build|pipeline)\b", "Check the last pipeline result and rollout status."),
    (
        "Server health",
        r"\b(?:aws|cloudwatch|ec2|server|cpu|memory|alarm)\b",
        "Compare the affected service metrics with the incident time.",
    ),
    ("Storage", r"\b(?:disk|storage|space|volume)\b", "Check free space and inode usage on the affected host."),
    ("Certificates", r"\b(?:ssl|tls|certificate)\b", "Check the endpoint certificate chain and expiry date."),
)


def excerpt(value, limit=220):
    text = " ".join(str(value or "").split())
    if (
        re.search(r"(?i)\b(password|secret|private key|otp|bearer|token|api[_ -]?key|passcode|pin)\b", text)
        or redact(text) != text
    ):
        return "[Sensitive text hidden]"
    text = re.sub(r"https?://\S+|\S+@\S+\.\S+|\+?\d[\d -]{6,}\d", "[hidden]", strip_t3_links(text))
    return re.sub(r"[\u202a-\u202e\u2066-\u2069]", "", text)[:limit]


def model_text(text):
    return re.sub(r"(?i)\b(?:[a-z0-9_-]+\.)+[a-z0-9_-]+\b|@\S+|\b[A-Za-z0-9_-]{24,}\b", "[hidden]", text)


def answer_text(rec):
    if rec.status != "completed" or rec.state.get("status") != "completed" or rec.state.get("blocked"):
        return ""
    return safe_assessment(rec.state.get("reply"))


def source_key(owner, chat, source):
    return hashlib.sha256(json.dumps([owner, chat, source]).encode()).hexdigest()


def scoped_notes(chat, rows):
    # Match DnyanBrain night.py's stable group + summary ID, even on versions without a chat field.
    notes = []
    for row in rows:
        text = row.get("text")
        if not isinstance(text, str) or row.get("source") != "chat":
            continue
        expected = "night:" + hashlib.sha1((chat + text).encode()).hexdigest()[:16]
        if row.get("id") == expected:
            notes.append(model_text(excerpt(text, 400)))
    return notes[:3]


def destination(cfg):
    owner = cfg.get("autopilot", {}).get("owner", "")
    if not isinstance(owner, str) or not re.fullmatch(r"[0-9]{6,15}@s\.whatsapp\.net", owner):
        return ""
    return owner if norm_id(owner) in cfg.get("selfIds", []) and norm_id(owner) != norm_id(cfg.get("selfLid")) else ""


def assess(db, chat, source, context):
    """Only aggregate prior symptom matches. Never send other participants' messages to a model."""
    text = source["body"] + " " + context
    for topic, pattern, next_step in TOPICS:
        if re.search(pattern, text, re.I):
            rows = db.execute(
                """SELECT text FROM messages WHERE chat_jid=? AND ts BETWEEN ? AND ?
                       AND msg_id<>? AND from_me=0 AND revoked=0 AND deleted_for_me=0 AND edited=0
                       ORDER BY ts DESC LIMIT 100""",
                (chat, source["ts"] - 1800, source["ts"], source["msg_id"]),
            ).fetchall()
            n = sum(bool(re.search(pattern, row[0] or "", re.I)) for row in rows)
            return (
                topic,
                f"Checked {len(rows)} other group messages over the preceding 30 min. "
                f"{n} matched the same topic. Cause unconfirmed.",
                next_step,
            )
    return (
        "Needs context",
        "Reviewed the message. No supported symptom identified.",
        "Confirm the service, environment, timestamp and observed error.",
    )


class Assessments:
    def __init__(self, core):
        self.core = core
        self.path = core.journal.path
        self.worker = None
        self.process_lock = asyncio.Lock()
        with closing(self.db()) as db, db:
            db.executescript("""
            CREATE TABLE IF NOT EXISTS group_runs (
              id TEXT PRIMARY KEY, chat TEXT NOT NULL, source TEXT NOT NULL, created INTEGER NOT NULL,
              status TEXT NOT NULL, result TEXT, updated INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS scheduled_assessments (id TEXT PRIMARY KEY, parent TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS group_triggers (
              chat TEXT, mid TEXT, run TEXT, kind TEXT, PRIMARY KEY(chat,mid));
            CREATE INDEX IF NOT EXISTS group_time ON group_runs(created DESC);
            CREATE INDEX IF NOT EXISTS group_links ON group_triggers(run);
            """)

    def db(self):
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        return db

    def verified_owner(self):
        cfg = self.core.store.read()
        owner = destination(cfg)
        if not owner or self.core.whatsapp.dry_run:
            return owner
        path = self.core.whatsapp.wacli_db.with_name("session.db")
        try:
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
                rows = db.execute("SELECT jid,lid FROM whatsmeow_device").fetchall()
            if (
                len(rows) == 1
                and norm_id(rows[0][0]) == norm_id(owner)
                and norm_id(rows[0][1]) == norm_id(cfg.get("selfLid"))
            ):
                return owner
        except (sqlite3.Error, ValueError):
            pass
        return ""

    def mode(self):
        ap = self.core.store.read().get("autopilot") or {}
        mode = ap.get("groupAssessments", {}).get("mode", "off")
        if mode not in ("shadow", "self"):
            return "off"
        if not ap.get("enabled") or self.core.state["autopilot"].get("paused"):
            return "paused"
        return mode

    async def groups(self):
        try:
            async with httpx.AsyncClient(timeout=4, trust_env=False, headers=brain_headers(self.core.cfg.brain_url)) as client:
                response = await client.get(self.core.cfg.brain_url.rstrip("/") + "/night")
                response.raise_for_status()
                rows = response.json()["chats"]
            blocked = self.core.store.read().get("blockedChats", [])
            return {
                c["jid"]: excerpt(c.get("name")) or "Group"
                for c in rows
                if c.get("on") is True and c["jid"].endswith("@g.us") and c["jid"] not in blocked
            }
        except (httpx.HTTPError, KeyError, ValueError, TypeError, AttributeError):
            return None

    def reserve(self, msg, cfg, mentions=(), forwarded=False):
        """Called before the command ACL. These events never enter the command or public response path."""
        chat, mid = msg["chat"], msg["mid"]
        if not chat.endswith("@g.us") or not mid or self.mode() == "off":
            return False
        own = msg["from_me"]
        text = msg["text"].strip()
        if not own and not mentions:
            with closing(self.db()) as db:
                if db.execute("SELECT 1 FROM group_triggers WHERE chat=? AND mid=?", (chat, mid)).fetchone():
                    return True
        if own:
            if not CHECKING.fullmatch(text):
                return False
            target = msg.get("quoted_id")
            if not target or mid in self.core.state.get("sentIds", []):
                return True
            kind = "Checking"
        else:
            aliases = {destination(cfg), norm_id(cfg.get("selfLid")) + "@lid"} - {"", "@lid"}
            verified = isinstance(mentions, (list, tuple)) and any(
                isinstance(m, str) and m in aliases for m in mentions
            )
            if not verified:
                # Polling lacks native mention metadata. Reserve numeric lookalikes
                # without consuming the signed webhook's deduplication key.
                return any(re.search(r"@" + re.escape(norm_id(i)) + r"\b", text) for i in aliases)
            kind, target = "Mention", mid
        if forwarded or chat in cfg.get("blockedChats", []) or self.mode() == "paused":
            return True
        now = int(time.time())
        key = hashlib.sha256(json.dumps([destination(cfg), chat, target]).encode()).hexdigest()
        with closing(self.db()) as db, db:
            if not db.execute("INSERT OR IGNORE INTO group_triggers VALUES(?,?,?,?)", (chat, mid, key, kind)).rowcount:
                return True
            db.execute(
                "INSERT OR IGNORE INTO group_runs VALUES(?,?,?,?,'queued',NULL,?)", (key, chat, target, now, now)
            )
        self.start()
        return True

    async def memory(self, chat, query):
        """Only use night summaries bound to this group, never raw chat chunks or a global brief."""
        if self.core.t3.dry_run or not query:
            return []
        try:
            async with httpx.AsyncClient(timeout=3, trust_env=False) as client:
                response = await client.post(
                    self.core.cfg.brain_url.rstrip("/") + "/v2/recall",
                    json={"text": query, "k": 12, "tokenBudget": 1600,"chat":chat,"summaries":True},headers=brain_headers(self.core.cfg.brain_url),
                )
                response.raise_for_status()
                return scoped_notes(chat, response.json()["memories"])
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
            return []

    async def resolve_source(self, ref, author, wait):
        """Pin an explicit reference or the latest mention by one unambiguous author in one group."""
        groups = await self.groups()
        owner = self.verified_owner()
        if not groups or not owner or self.mode() != "self":
            return None
        with closing(self.db()) as db:
            rows = db.execute(
                """
                SELECT r.* FROM group_runs r WHERE r.created>=? AND r.status NOT IN ('removed','unconfirmed','sending')
                AND EXISTS (SELECT 1 FROM group_triggers t WHERE t.run=r.id AND t.kind='Mention')
                ORDER BY r.created DESC, r.rowid DESC LIMIT 100
            """,
                (int(time.time()) - 86400,),
            ).fetchall()
        matches = {}
        for row in rows:
            if row["chat"] not in groups or (ref and not row["id"].startswith(ref.lower())):
                continue
            if row["id"] != source_key(owner, row["chat"], row["source"]):
                continue
            item = self.read(row, evaluate=True)
            if not item or item["time"] + 86400 <= time.time() + wait / 1000 + 120:
                continue
            if not ref and author.casefold() not in item["author"].casefold().split():
                continue
            matches.setdefault((row["chat"], item["authorId"] if not ref else row["id"]), row["id"])
        return next(iter(matches.values())) if len(matches) == 1 else None

    async def scheduled(self, entry, occurrence):
        parent = entry.get("assessmentSource")
        owner = self.verified_owner()
        if self.core.state.get("pausedChats", {}).get(entry["chat"]):
            return {"delivery": "held"}
        if not owner or entry.get("sender") != "me" or entry.get("role") != "admin" or self.mode() != "self":
            return {"delivery": "held"}
        key = hashlib.sha256(json.dumps([parent, occurrence]).encode()).hexdigest()
        now = int(time.time())
        with closing(self.db()) as db, db:
            original = db.execute("SELECT * FROM group_runs WHERE id=?", (parent,)).fetchone()
            if (
                not original
                or original["status"] in ("removed", "sending", "unconfirmed", "checking", "queued")
                or parent != source_key(owner, original["chat"], original["source"])
                or now - original["created"] > 86400
            ):
                return {"delivery": "held"}
            if not db.execute(
                "INSERT OR IGNORE INTO group_runs VALUES(?,?,?,?,'checking',NULL,?)",
                (key, original["chat"], original["source"], now, now),
            ).rowcount:
                return {"delivery": "duplicate"}
            db.execute("INSERT INTO scheduled_assessments VALUES(?,?)", (key, parent))
            row = db.execute("SELECT * FROM group_runs WHERE id=?", (key,)).fetchone()
        try:
            async with self.process_lock:
                await self.process(row)
        except Exception:
            self.update(key, "failed")
            raise
        with closing(self.db()) as db:
            saved = db.execute("SELECT status,result FROM group_runs WHERE id=?", (key,)).fetchone()
        if not saved:
            return {"delivery": "held"}
        meta = json.loads(saved["result"] or "{}")
        return dict(
            delivery=saved["status"],
            assessmentRef=key[:10].upper(),
            analysis=meta.get("analysis", "held"),
            receipt=meta.get("receipt"),
            model=meta.get("model"),
        )

    def start(self):
        if self.worker is None or self.worker.done():
            self.worker = asyncio.create_task(self.drain())

    def recover(self):
        with closing(self.db()) as db, db:
            db.execute("UPDATE group_runs SET status='unconfirmed' WHERE status='sending'")
            db.execute(
                "UPDATE group_runs SET status='held' WHERE status='checking' AND id IN (SELECT id FROM scheduled_assessments)"
            )
            db.execute("UPDATE group_runs SET status='queued' WHERE status='checking'")
        self.start()

    def purge(self):
        with closing(self.db()) as db, db:
            cutoff = int(time.time()) - 7 * 86400
            db.execute("DELETE FROM group_triggers WHERE run IN (SELECT id FROM group_runs WHERE created<?)", (cutoff,))
            db.execute("DELETE FROM group_runs WHERE created<?", (cutoff,))
            db.execute("DELETE FROM scheduled_assessments WHERE id NOT IN (SELECT id FROM group_runs)")

    def update(self, key, status, result=None):
        with closing(self.db()) as db, db:
            db.execute(
                "UPDATE group_runs SET status=?,result=coalesce(?,result),updated=? WHERE id=? AND status!='removed'",
                (status, json.dumps(result) if result is not None else None, int(time.time()), key),
            )

    def withdraw(self, chat, mid):
        with closing(self.db()) as db, db:
            db.execute(
                """UPDATE group_runs SET status='removed',result=NULL WHERE chat=? AND
                       (source=? OR id IN (SELECT run FROM group_triggers WHERE chat=? AND mid=?))""",
                (chat, mid, chat, mid),
            )

    def read(self, row, *, evaluate=False):
        with closing(self.db()) as db:
            link = db.execute("SELECT parent FROM scheduled_assessments WHERE id=?", (row["id"],)).fetchone()
            parent = link["parent"] if link else row["id"]
            triggers = db.execute("SELECT * FROM group_triggers WHERE run=? ORDER BY rowid", (parent,)).fetchall()
        wa = self.core.whatsapp._open_db()
        if not wa or not triggers:
            if wa:
                wa.close()
            return None
        with closing(wa):

            def get(mid):
                return wa.execute(
                    """SELECT *,coalesce(nullif(text,''),media_caption,'') AS body FROM messages
                    WHERE chat_jid=? AND msg_id=? AND revoked=0 AND deleted_for_me=0 AND edited=0""",
                    (row["chat"], mid),
                ).fetchone()

            source = get(row["source"])
            if (
                not source
                or source["msg_id"] in self.core.state.get("sentIds", [])
                or (source["from_me"] and is_bot_text(source["body"]))
            ):
                return None
            causes = []
            for t in triggers:
                m = get(t["mid"])
                if not m or m["is_forwarded"]:
                    return None
                if t["kind"] == "Checking":
                    if (
                        not m["from_me"]
                        or not CHECKING.fullmatch(m["body"].strip())
                        or m["quoted_msg_id"] != row["source"]
                    ):
                        return None
                elif m["from_me"] or not m["sender_jid"]:
                    return None
                causes.append(dict(kind=t["kind"], time=m["ts"], text=m["body"].strip() if m["from_me"] else ""))
            quoted = get(source["quoted_msg_id"]) if source["quoted_msg_id"] else None
            context = quoted["body"] if quoted else ""
            item = dict(
                author="You" if source["from_me"] else excerpt(source["sender_name"]) or "Participant",
                text=excerpt(source["body"]) or "[Media]",
                time=source["ts"],
                triggers=causes,
                quoted=excerpt(context),
            )
            if evaluate:
                sender = self.core.whatsapp.resolve_sender(source["sender_jid"] or "")
                grant = access(self.core.store.read(), row["chat"], sender)
                item.update(
                    parent=parent,
                    authorId=sender,
                    trusted=triggers[0]["kind"] == "Checking" or bool(grant and grant[0] == "admin"),
                    task=excerpt(re.sub(r"@\d+\b", "", source["body"]), 1200),
                    context=excerpt(re.sub(r"@\d+\b", "", context), 1200),
                    check=assess(wa, row["chat"], source, context),
                )
            return item

    async def drain(self):
        while True:
            with closing(self.db()) as db, db:
                row = db.execute("SELECT * FROM group_runs WHERE status='queued' ORDER BY rowid LIMIT 1").fetchone()
                if not row:
                    return
                db.execute("UPDATE group_runs SET status='checking' WHERE id=?", (row["id"],))
            try:
                async with self.process_lock:
                    await self.process(row)
            except Exception:
                logging.getLogger(__name__).exception("Group assessment failed %s", row["id"][:10])
                self.update(row["id"], "failed")

    async def process(self, row):
        key, chat = row["id"], row["chat"]
        for delay in (0, 0.5, 2):
            if delay:
                await asyncio.sleep(delay)
            groups = await self.groups()
            if groups is None:
                self.update(key, "scope unavailable")
                return
            if chat not in groups:
                with closing(self.db()) as db, db:
                    db.execute("DELETE FROM group_triggers WHERE run=?", (key,))
                    db.execute("DELETE FROM group_runs WHERE id=?", (key,))
                return
            item = self.read(row, evaluate=True)
            if item:
                break
        if not item:
            self.update(key, "removed")
            return
        owner = self.verified_owner()
        if not owner or source_key(owner, chat, row["source"]) != item["parent"]:
            self.update(key, "owner unverified")
            return
        group = groups[chat]
        topic, evidence, advice = item["check"]
        trigger = item["triggers"][0]
        stamp = datetime.fromtimestamp(item["time"], IST).strftime("%d %b %H:%M IST")
        prefix = f"🔎 {group} · {item['author']} · {stamp} · …{row['source'][-8:]}\n“{item['text']}”"
        footer = f"Read only · {trigger['kind']} · #{key[:10].upper()}"
        result = dict(
            group=group,
            scheduled=item["parent"] != key,
            topic=topic,
            report=f"{prefix}\n\n{topic} · {evidence}\nNext · {advice}\n\n{footer}",
        )
        reason = self.suppressed(row, trigger)
        if reason:
            self.update(key, reason, result)
            return

        findings = await diagnose(
            self.core.cfg.config_dir / "assessment-targets.json",
            chat,
            item["task"] + " " + item["context"],
            trusted=item["trusted"],
            enabled=groups,
            dry_run=self.core.t3.dry_run,
        )
        if not await self.current(row, item, owner, findings.scope):
            return
        started = time.monotonic()
        attempts = []
        notes = await self.memory(chat, model_text(item["task"]))
        history = "Historical notes (not live evidence): " + " | ".join(notes) if notes else ""
        answer, model, reason = "", None, "no eligible response"
        try:
            async with asyncio.timeout(115):
                rec = await self.core.assess_message(
                    owner=owner,
                    task=model_text(item["task"]),
                    quoted=model_text(item["context"]),
                    evidence="\n".join(filter(None, (findings.label, findings.summary, evidence, history))),
                    attempts=attempts,
                )
                answer = answer_text(rec)
                model = rec.state.get("model") if answer else None
                if not answer:
                    reason = (
                        "blocked"
                        if rec.state.get("blocked")
                        else (attempts[-1]["outcome"] if attempts else "workflow " + rec.status)
                    )
        except TimeoutError:
            reason = "overall timeout"
        if not await self.current(row, item, owner, findings.scope):
            return
        result.update(
            analysis="llm" if answer else "fallback",
            attempts=attempts,
            durationMs=round((time.monotonic() - started) * 1000),
            memoryCount=len(notes),
            failure=None if answer else reason,
        )
        via = f"DnyanAI · {model or 'LLM'}" if answer else f"DnyanAI unavailable · fixed checks only ({reason})"
        if findings.label.startswith("Disk space"):
            topic = "Disk space"
        elif findings.label.startswith("Cloud snapshot"):
            topic = "AWS health"
        elif answer and topic == "Needs context" and item["task"]:
            topic = "Assessment"
        # Only the safe label and attribution enter the dashboard and journal.
        result.update(topic=topic, model=model, report=f"{prefix}\n\n{findings.label}\n{via}\n{footer}")
        body = answer or f"{evidence}\nNext · {advice}"
        head = f"{prefix}\n\n{body}\n{findings.label}"
        tail = f"\n\n{via}\n{footer}"
        space = 3500 - len(head) - len(tail)
        detail = "\n" + findings.private if findings.private else ""
        if len(detail) > space:
            detail = detail[: space - 14] + "… [truncated]"
        report = head + detail + tail
        # Claim before transport. An interrupted send must never be retried automatically.
        with closing(self.db()) as db, db:
            if not db.execute(
                "UPDATE group_runs SET status='sending',result=?,updated=? WHERE id=? AND status='checking'",
                (json.dumps(result), int(time.time()), key),
            ).rowcount:
                return
        try:
            ids = await self.core.whatsapp.send_text(owner, report)
            if not ids:
                raise RuntimeError("Missing transport receipt")
            self.core.state["sentIds"] = [*self.core.state.get("sentIds", []), *ids][-2000:]
            self.core.persist_state()
        except (Exception, asyncio.CancelledError) as exc:
            self.update(key, "unconfirmed")
            if isinstance(exc, asyncio.CancelledError):
                raise
        else:
            if not self.core.whatsapp.dry_run:
                result["receipt"] = str(ids[-1])[-8:]
            self.update(key, "simulated" if self.core.whatsapp.dry_run else "sent", result)

    def suppressed(self, row, trigger):
        key, chat = row["id"], row["chat"]
        ap = self.core.store.read().get("autopilot") or {}
        now = int(time.time())
        since = (ap.get("groupAssessments") or {}).get("since", 0)
        with closing(self.db()) as db:
            scheduled = db.execute("SELECT 1 FROM scheduled_assessments WHERE id=?", (key,)).fetchone()
        window = 86400 if scheduled else 600
        if trigger["time"] < max(now - window, since) or trigger["time"] > now + 60:
            return "expired"
        mode = self.mode()
        local = datetime.fromtimestamp(now, IST)
        start, end = ap.get("quietHours") or ("00:00", "00:00")
        clock = local.strftime("%H:%M")
        quiet = start <= clock < end if start <= end else clock >= start or clock < end
        midnight = int(local.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
        with closing(self.db()) as db:
            count = db.execute(
                "SELECT count(*) FROM group_runs WHERE updated>=? AND status IN ('sent','sending','unconfirmed')",
                (midnight,),
            ).fetchone()[0]
            recent = db.execute(
                "SELECT count(*) FROM group_runs WHERE chat=? AND updated>=? AND status IN ('sent','sending','unconfirmed')",
                (chat, now - 60),
            ).fetchone()[0]
            if not db.execute("SELECT 1 FROM group_runs WHERE id=? AND status='checking'", (key,)).fetchone():
                return "held"
        if mode != "self":
            return mode
        if recent >= 3:
            return "rate limited"
        if quiet or count >= ap.get("maxOwnerMessagesPerDay", 15):
            return "quiet hours" if quiet else "daily limit"
        return None

    async def current(self, row, item, owner, scope):
        """A read or provider wait can outlive a grant, quote, or send window."""
        groups = await self.groups()
        reason = self.suppressed(row, item["triggers"][0])
        if not groups or row["chat"] not in groups or (scope and scope not in groups) or owner != self.verified_owner():
            reason = "held"
        latest = self.read(row, evaluate=True) if not reason else None
        if not reason and (not latest or any(latest[k] != item[k] for k in ("task", "context", "trusted"))):
            reason = "removed"
        if reason:
            self.update(row["id"], reason)
            return False
        return True

    async def snapshot(self):
        groups = await self.groups()
        result = dict(
            mode=self.mode(),
            available=groups is not None,
            groups=sorted((groups or {}).values()),
            runs=[],
            verified=bool(self.verified_owner()),
        )
        if not groups:
            return result
        with closing(self.db()) as db:
            rows = db.execute(
                "SELECT * FROM group_runs WHERE chat IN ("
                + ",".join("?" for _ in groups)
                + ") ORDER BY created DESC,rowid DESC LIMIT 100",
                tuple(groups),
            ).fetchall()
        for row in rows:
            item = self.read(row) if row["result"] else None
            status = row["status"]
            if row["result"] and not item:
                status = "removed"
            data = dict(
                ref=row["id"][:10].upper(),
                group=groups[row["chat"]],
                created=row["created"],
                updated=row["updated"],
                status=status,
            )
            if item:
                data.update(item)
                data.update(json.loads(row["result"]))
            result["runs"].append(data)
        return result
