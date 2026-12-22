"""Owner-only source retrieval and small local classifiers. No persisted chat copies."""

import asyncio
import re
import time
from collections import Counter, defaultdict
from contextlib import closing

import httpx
import numpy as np

from .capture import history_terms
from .conversations import BLOCK, FILLER, detect_team, informative, normalize
from .evidence import ID
from .group_history import FIELDS, connect, digest, safe_source


def tokens(text):
    return {digest(w)[:16] for w in (history_terms(text) - FILLER) if len(w) > 2} | {
        digest(x.lower())[:16] for x in ID.findall(text)
    }


def eligible(row):
    return (
        row
        and row[4]
        and 12 <= len(row[4]) <= 480
        and not BLOCK.search(row[4])
        and safe_source(row, replies=True)
        and informative(row[4])
    )


class Archive:
    """Inverted index of hashed terms pointing at revalidated source rows."""

    def __init__(self):
        self.postings = defaultdict(list)
        self.groups = set()
        self.count = 0
        self.identity = None
        self.top = 0

    def update(self, cfg, identity, top):
        with closing(connect(cfg)) as db:
            rows = db.execute(
                f"SELECT {FIELDS} FROM messages WHERE rowid>? AND rowid<=? AND chat_jid LIKE '%@g.us'", (self.top, top)
            )
            batch = []
            for row in rows:
                if row[1] in identity[2] or not eligible(row):
                    continue
                keys = tokens(row[4])
                if keys:
                    batch.append((row[0], row[1], digest(row), keys))
        for pos, jid, uid, keys in batch:
            self.groups.add(digest(jid))
            self.count += 1
            for k in keys:
                self.postings[k].append((pos, uid))
        self.top = top
        self.identity = identity
        return self

    def search(self, cfg, identity, question):
        if self.identity != identity:
            return []
        wanted = tokens(question)
        if not wanted:
            return []
        hits = Counter()
        for term in wanted:
            hits.update(self.postings.get(term, ()))
        rows = []
        with closing(connect(cfg)) as db:
            for (pos, uid), n in sorted(hits.items(), key=lambda x: (x[1], x[0][0]), reverse=True)[:40]:
                if n < min(2, len(wanted)) and not ID.search(question):
                    break
                row = db.execute(f"SELECT {FIELDS} FROM messages WHERE rowid=?", (pos,)).fetchone()
                if not row or row[1] in identity[2] or digest(row) != uid or not eligible(row):
                    continue
                rows.append(
                    dict(
                        text=row[4],
                        kind="excerpt",
                        saved=row[3],
                        group=digest(row[1])[:8],
                        team=detect_team([row[4]]) or "unclassified",
                    )
                )
                if len(rows) >= 10:
                    break
        return rows


def train(vectors, labels):
    """Fit a class-balanced linear discriminant to normalized embedding examples."""
    groups = defaultdict(list)
    for vector, label in zip(vectors, labels, strict=True):
        groups[label].append(vector)
    if not groups:
        return {}
    return {label: np.mean(items, axis=0) for label, items in groups.items()}


def predict(model, vector):
    # Nearest centroid with rejection of weak or ambiguous assignments.
    scores = sorted(
        ((float(v @ vector) / max(1e-8, float(np.linalg.norm(v))), k) for k, v in model.items()), reverse=True
    )
    if scores and scores[0][0] >= 0.62 and (len(scores) == 1 or scores[0][0] - scores[1][0] > 0.08):
        return scores[0][1]
    return None


PROBES = re.compile(
    r"\b(?:health|healthy|online|offline|working|alive|status|reachable|available|running|up|down|connected|last scan)\b",
    re.I,
)


async def probe(runtime, question):
    if not PROBES.search(question):
        return None
    checks = []
    if re.search(r"\b(?:redis|vector store)\b", question, re.I):
        try:
            ok = await asyncio.wait_for(runtime.redis.ping(), 2)
        except Exception:
            ok = False
        checks.append("Brain Redis · " + ("ping OK" if ok else "ping failed"))
    if re.search(r"\b(?:brain|rag|learning|indexer)\b", question, re.I):
        last = runtime.history.last_scan if runtime.history else None
        checks.append(
            "Brain API online · "
            + (f"group scan {max(0, int(time.time() - last))}s ago" if last else "group scan unavailable")
        )
    if re.search(r"\b(?:whatsapp|dashboard|dnyanai|backend)\b", question, re.I):
        try:
            async with httpx.AsyncClient(timeout=2, trust_env=False) as client:
                data = (await client.get("http://127.0.0.1:8790/healthz")).raise_for_status().json()
            checks.append(
                "Dashboard health · "
                + ", ".join(
                    f"{name} {'OK' if data.get(k) is True else 'unconfirmed'}"
                    for k, name in [("ok", "API"), ("bridge", "bridge"), ("whatsapp", "WhatsApp")]
                )
            )
        except (httpx.HTTPError, ValueError, AttributeError):
            checks.append("Dashboard health unavailable")
    return "\n".join(checks) or None


async def enrich(runtime, rows):
    snippets = [r for r in rows if r["kind"] == "excerpt"]
    if snippets:
        vectors = normalize(await runtime.store.embed([r["text"] for r in snippets]))
        for row, v in zip(snippets, vectors, strict=True):
            row["feature"] = (v[None, :], [""])
