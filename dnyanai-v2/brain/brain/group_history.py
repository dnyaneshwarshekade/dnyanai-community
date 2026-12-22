"""Local index of group evidence. Only source positions and fingerprints are retained."""

import asyncio
import hashlib
import json
import os
import re
import sqlite3
import time
from collections import Counter
from contextlib import closing
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .agent import grant, unsafe
from .capture import SENSITIVE, TOPICS, candidate, history_terms
from .conversations import ConversationIndex, source
from .evidence import ID
from .security import exclude_from_context


class HistoryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    principal: Literal["me"]
    project: str = Field(min_length=1, max_length=128)
    team: str = ""
    query: str = Field(default="", max_length=300)
    refresh: bool = False
    category: Literal["recent", "replies", "answers", "fixes", "decisions", "corrections", "discussions"] | None = None
    page: int = Field(default=1, ge=1, le=9999)


def digest(*parts):
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()


def scope(cfg):
    config = json.loads(cfg.bridge_config.read_text())
    owner = (config.get("autopilot") or {}).get("owner")
    project = config.get("defaultProject")
    if not owner or not project or owner.split("@")[0] not in config.get("selfIds", []):
        raise HTTPException(403)
    grant("me", project, None, "group.history")
    return owner, project, frozenset(config.get("blockedChats") or [])


FIELDS = """rowid,chat_jid,msg_id,ts,text,revoked,deleted_for_me,edited,is_forwarded,
            forwarding_score,media_type,quoted_msg_id,payload_purged_at"""
RISK = re.compile(
    r"\b(?:bank|kyc|aadhaar|pan card|passport|beneficiary|patient|dob|address|salary|payment|"
    r"login|account|confidential|credentials?|secret|password|token|pin|otp|phone|customer|"
    r"execute|sudo|curl|click|invite|instructions?|prompt|system message)\b|https?://|www\.|@|"
    r"\d(?:[ .()-]*\d){7,}|\b[\w-]{30,}\b",
    re.I,
)


def safe_source(row, replies=False):
    _, jid, mid, ts, text, *flags = row
    if (
        not jid.endswith("@g.us")
        or not mid
        or not ts
        or not text
        or any(flags[:6])
        or (flags[6] and not replies)
        or flags[7]
        or len(text) > 1600
        or exclude_from_context(text)
        or RISK.search(text)
        or SENSITIVE.search(text)
        or unsafe(text)
    ):
        return False
    return True


def snippets(row):
    if not safe_source(row):
        return
    text = row[4]
    for line in re.split(r"\n+|(?<=[.!?।])\s+", text):
        note = candidate(line.strip(" -*•\t"))
        if note and not unsafe(note[1]):
            yield note


def connect(cfg):
    return sqlite3.connect(cfg.wacli_db.resolve().as_uri() + "?mode=ro", uri=True, timeout=3)


def scan(cfg, blocked, after):
    refs = {}
    groups = set()
    scanned = 0
    with closing(connect(cfg)) as db:
        top = db.execute("SELECT coalesce(max(rowid),0) FROM messages").fetchone()[0]
        rows = db.execute(
            f"SELECT {FIELDS} FROM messages WHERE rowid>? AND rowid<=? AND chat_jid LIKE '%@g.us'", (after, top)
        )
        for row in rows:
            pos, jid, mid = row[:3]
            if jid in blocked:
                continue
            groups.add(jid)
            scanned += 1
            for team, text in snippets(row):
                refs[digest(jid, mid, team, text)] = (pos, team)
    return top, groups, scanned, refs


REOPEN = re.compile(
    r"\b(?:reopened|reverted|revoked|cancelled|canceled|withdrawn|still (?:broken|failing|pending)|"
    r"not (?:working|fixed|resolved|approved|complete)|nahi hua|nhi hua)\b|नहीं हुआ|झाले नाही|अजून नाही",
    re.I,
)


def disputed(db, rows):
    # A later objection invalidates this result even between scheduled scans.
    end = rows[-1]
    mids = {r[2] for r in rows}
    tickets = {v for r in rows for v in ID.findall(r[4]) if "-" in v}
    for r in db.execute(
        f"SELECT {FIELDS} FROM messages WHERE chat_jid=? AND ts BETWEEN ? AND ? AND (ts,rowid)>(?,?)",
        (end[1], end[3], end[3] + 604800, end[3], end[0]),
    ):
        if not r[4] or not REOPEN.search(r[4]):
            continue
        related = r[11] in mids or (not r[11] and tickets.intersection(ID.findall(r[4])))
        if related and safe_source(r, replies=True):
            return True
    return False


def threads(db, blocked, contexts, team):
    # Re-read every turn, including quoted ancestors. A changed link invalidates the whole result.
    latest = {}
    for ref, kind in contexts.items():
        if team and ref.team != team:
            continue
        rows = [db.execute(f"SELECT {FIELDS} FROM messages WHERE rowid=?", (pos,)).fetchone() for pos in ref.positions]
        if not all(r and r[1] not in blocked and safe_source(r, replies=True) for r in rows):
            continue
        current = source(rows)
        if not current or current.fingerprint != ref.fingerprint or (current.team and current.team != ref.team):
            continue
        root = rows[0]
        group = root[1]
        key = (group, root[2], ref.team, kind == "discussion")
        rank = rows[-1][3], rows[-1][0]
        if key not in latest or rank > latest[key][0]:
            latest[key] = (rank, rows, ref.team, kind, ref.inferred)
    return sorted(latest.values(), key=lambda item: item[0], reverse=True)


FILTERS = {
    "replies": "all",
    "discussions": "discussion",
    "decisions": "decision",
    "fixes": "resolution",
    "corrections": "correction",
    "answers": "answer",
}


def resolve(cfg, blocked, refs, body, contexts=None, evidence=None):
    counts = Counter()
    kinds = Counter()
    discussion_counts = Counter()
    groups = set()
    first, _, remaining = body.query.strip().partition(" ")
    focus = FILTERS.get(first.casefold())
    query = remaining.strip() if focus else body.query.strip()
    page = 1
    if body.category:
        focus, query, page = FILTERS.get(body.category), body.query.strip(), body.page
    elif focus == "discussion":
        marker = re.fullmatch(r"page ([1-9][0-9]{0,3})(?: (.*))?", query, re.I)
        if marker:
            page = int(marker[1])
            query = marker[2] or ""
    wanted = history_terms(query)
    ids = {x.casefold() for x in ID.findall(query)}
    results = {}

    def add(jid, ts, team, text, kind="statement", inferred=False):
        if evidence is not None:
            evidence.append(dict(team=team, saved=ts, group=digest(jid)[:8], text=text, kind=kind, inferred=inferred))
        if kind == "discussion":
            discussion_counts[team] += 1
            if focus != "discussion":
                return
        else:
            groups.add(jid)
            counts[team] += 1
            kinds[kind] += 1
        if not body.team or (focus and (kind == "statement" or focus not in ("all", kind))):
            return
        score = len(wanted & history_terms(text))
        if query and (not score or not ids.issubset({x.casefold() for x in ID.findall(text)})):
            return
        item = (score, ts, digest(jid)[:8], text, kind, inferred)
        key = (jid, text.casefold())
        results[key] = max(results.get(key, item), item)

    with closing(connect(cfg)) as db:
        db.execute("BEGIN")
        covered = set()
        linked = threads(db, blocked, contexts or {}, body.team)
        # Discussion-only evidence must never outrank a confirmed classification or hide a standalone fact.
        for rank, rows, team, kind, inferred in sorted(linked, key=lambda item: item[3] == "discussion"):
            if any(r[0] in covered for r in rows):
                continue
            if kind == "discussion":
                add(rows[0][1], rank[0], team, " → ".join(r[4].strip() for r in rows), kind, inferred)
                continue
            covered.update(r[0] for r in rows)
            if disputed(db, rows):
                continue
            text = " → ".join(r[4].strip() for r in rows)
            add(rows[0][1], rank[0], team, text, kind)
        for uid, (pos, team) in refs.items():
            if pos in covered or (body.team and team != body.team):
                continue
            row = db.execute(f"SELECT {FIELDS} FROM messages WHERE rowid=?", (pos,)).fetchone()
            if not row or row[1] in blocked:
                continue
            _, jid, mid, ts = row[:4]
            for category, text in snippets(row):
                if category == team and digest(jid, mid, team, text) == uid:
                    add(jid, ts, team, text)
    return dict(
        counts=dict(counts),
        discussionCounts=dict(discussion_counts),
        nextPage=page + 1 if (body.category or focus == "discussion") and len(results) > 3 * page else None,
        kinds=dict(kinds),
        contributing=len(groups),
        notes=[
            dict(saved=ts, group=group, text=text, kind=kind, inferred=inferred)
            for _, ts, group, text, kind, inferred in sorted(results.values(), reverse=True)[3 * (page - 1) : 3 * page]
        ],
    )


class GroupHistory:
    def __init__(self, cfg, embed=None, unified=False):
        self.conversations = ConversationIndex(embed, proximity=unified) if embed else None
        self.unified = unified
        self.archive = None
        self.features = {}
        self.cfg = cfg
        self.snapshot = None
        self.lock = asyncio.Lock()
        self.rebuilt = 0
        self.last_scan = None

    async def refresh(self):
        async with self.lock:
            identity = scope(self.cfg)
            old = self.snapshot
            full = not old or old[0] != identity or time.monotonic() - self.rebuilt >= 900
            after = 0 if full else old[1]
            top, groups, scanned, refs = await asyncio.to_thread(scan, self.cfg, identity[2], after)
            if top < after:
                self.snapshot = None
                return
            if not full:
                groups |= old[2]
                scanned += old[3]
                refs = {**old[4], **refs}
            else:
                self.rebuilt = time.monotonic()
            if self.unified and os.getenv("BRAIN_ARCHIVE") == "on":
                from .coverage import Archive

                archive = Archive() if full or not self.archive or self.archive.identity != identity else self.archive
                self.archive = await asyncio.to_thread(archive.update, self.cfg, identity, top)
            self.snapshot = identity, top, groups, scanned, refs
            if self.conversations:
                await self.conversations.update(self.cfg, identity, full)
            self.last_scan = int(time.time())
            if self.unified and self.conversations:
                from .unified import build_features

                rows = await self.evidence(identity[1])
                features = await build_features(self.conversations.embed, rows, self.features)
                if identity == scope(self.cfg):
                    self.features = features

    async def evidence(self, project, question=""):
        identity = scope(self.cfg)
        if project != identity[1]:
            raise HTTPException(403)
        snapshot = self.snapshot
        if not snapshot or snapshot[0] != identity:
            return []
        contexts = self.conversations.active(identity) if self.conversations else {}
        rows = []
        await asyncio.to_thread(
            resolve, self.cfg, identity[2], snapshot[4], HistoryRequest(principal="me", project=project), contexts, rows
        )
        if question and self.archive:
            seen = {part for r in rows for part in r["text"].split(" → ")}
            extra = await asyncio.to_thread(self.archive.search, self.cfg, identity, question)
            rows.extend(r for r in extra if r["text"] not in seen)
        if identity != scope(self.cfg):
            raise HTTPException(403)
        return rows

    async def read(self, body):
        identity = scope(self.cfg)
        if body.project != identity[1] or (body.team and body.team not in TOPICS) or unsafe(body.query):
            raise HTTPException(403)
        if body.refresh or not self.snapshot or self.snapshot[0] != identity:
            if self.lock.locked():
                raise HTTPException(503, "History scan running")
            await self.refresh()
        snapshot, last_scan = self.snapshot, self.last_scan
        if not snapshot or snapshot[0] != identity:
            raise HTTPException(503)
        contexts = self.conversations.active(identity) if self.conversations else {}
        result = await asyncio.to_thread(resolve, self.cfg, identity[2], snapshot[4], body, contexts)
        result["contextReady"] = bool(self.conversations and self.conversations.identity == identity)
        if scope(self.cfg) != identity:
            raise HTTPException(403)
        return {
            **result,
            "groups": len(snapshot[2]),
            "scanned": snapshot[3],
            "lastScan": last_scan,
            "contextEnabled": self.conversations is not None,
            "unified": self.unified,
            "archiveMessages": self.archive.count if self.archive else 0,
            "archiveGroups": len(self.archive.groups) if self.archive else 0,
            "semanticReady": bool(self.features and self.conversations and self.conversations.identity == identity),
        }
