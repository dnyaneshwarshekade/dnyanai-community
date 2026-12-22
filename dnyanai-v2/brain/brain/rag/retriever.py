"""Memory scoring, BM25 lexical scoring, and rare-word matching (search.js + memory.js parity)."""
from __future__ import annotations

import math
import time
from typing import Any

from ..passages import terms

DAY_MS = 86_400_000

STOP = frozenset(
    ["a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "could", "did", "do", "does", "for", "from", "had", "has", "have", "he", "her", "him", "his", "how", "if", "in", "is", "it", "its", "me", "my", "no", "not", "of", "on", "or", "our", "she", "so", "that", "the", "their", "them", "then", "there", "these", "they", "this", "to", "was", "we", "were", "what", "when", "where", "which", "who", "why", "will", "with", "would", "you", "your", "please", "pls", "plz", "thanks", "thank", "okay", "hello", "hey", "any", "all", "about", "give", "show", "tell", "need", "want", "get", "got", "just", "now", "also", "more", "some", "hai", "hain", "kar", "karo", "kare", "karna", "kiya", "mein", "par", "aur", "kya", "kyu", "kaise", "nahi", "nhi", "bhi", "toh", "yeh", "woh", "bhai", "sir"]
)

KIND_BOOST: dict[str, float] = {
    "profile": 0.16,
    "correction": 0.14,
    "fact": 0.12,
    "lesson": 0.10,
    "commit": 0.06,
    "result": 0.06,
    "conversation": 0.04,
    "task": 0.03,
    "chat": 0.0,
}


def recency_boost(ts: Any, now_ms: float | None = None, half_life_days: float = 21.0) -> float:
    """Exponential decay recency bonus capped at 0.08."""
    now = time.time() * 1000.0 if now_ms is None else float(now_ms)
    try:
        t = float(ts)
    except (TypeError, ValueError):
        t = 0.0
    if not t or t > now:
        return 0.08
    age_days = max(0.0, (now - t) / DAY_MS)
    return round(math.exp(-age_days / half_life_days) * 0.08, 4)


def words(text: Any) -> list[str]:
    """Unique normalized tokens >= 3 chars, excluding English/Roman-Hindi stopwords and small numbers."""
    return list(dict.fromkeys(w for w in terms(str(text or "")) if w not in STOP))


def token_set(text: Any) -> set[str]:
    return set(terms(str(text or "")))


def jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    return inter / (len(a) + len(b) - inter)


def match_share(doc: dict[str, Any], rare: list[str]) -> float:
    """Share of rare query words present in the candidate memory."""
    if not rare:
        return 0.0
    has = set(words(f"{doc.get('title', '')} {doc.get('text', '')}"))
    hits = sum(1 for w in rare if w in has)
    return hits / len(rare)


def bm25_scores(query: str, docs: list[dict[str, Any]]) -> list[float]:
    """In-memory BM25 scoring over candidate titles and texts."""
    q_toks = set(words(query))
    if not q_toks or not docs:
        return [0.0] * len(docs)
    doc_toks = [
        [w for w in terms(f"{d.get('title', '')} {d.get('text', '')}") if w not in STOP]
        for d in docs
    ]
    avg_dl = max(1.0, sum(len(t) for t in doc_toks) / len(doc_toks))
    n_docs = len(docs)
    df = {qt: sum(1 for dt in doc_toks if qt in dt) for qt in q_toks}
    k1, b = 1.5, 0.75
    scores: list[float] = []
    for dt in doc_toks:
        tf_map: dict[str, int] = {}
        for w in dt:
            if w in q_toks:
                tf_map[w] = tf_map.get(w, 0) + 1
        s = 0.0
        dl = len(dt)
        for qt, tf in tf_map.items():
            idf = math.log(1.0 + (n_docs - df[qt] + 0.5) / (df[qt] + 0.5))
            s += idf * (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * dl / avg_dl))
        scores.append(s)
    return scores


def rank_memories(
    docs: list[dict[str, Any]],
    *,
    k: int = 5,
    min_score: float = 0.45,
    exclude_ref: str | None = None,
    now_ms: float | None = None,
) -> list[dict[str, Any]]:
    """v1-compatible ranking, kind caps, and Jaccard deduplication."""
    now = time.time() * 1000.0 if now_ms is None else float(now_ms)
    scored: list[dict[str, Any]] = []
    for d in docs or []:
        sim = 1.0 - float(d.get("dist", 1.0))
        matched = float(d.get("matched", 0.0) or 0.0)
        if not (sim >= min_score or matched > 0):
            continue
        if exclude_ref and d.get("ref") == exclude_ref:
            continue
        if len(str(d.get("text") or "")) < 25:
            continue
        word_bonus = 0.05 + 0.3 * matched if matched else 0.0
        boost = KIND_BOOST.get(str(d.get("kind", "")), 0.0) + recency_boost(d.get("ts"), now) + word_bonus
        scored.append({**d, "_sim": sim, "score": round(sim + boost, 3)})

    scored.sort(key=lambda m: m["score"], reverse=True)

    per_kind: dict[str, int] = {}
    kept: list[dict[str, Any]] = []
    kept_tokens: list[set[str]] = []
    for m in scored:
        kind = str(m.get("kind", "other"))
        matched = float(m.get("matched", 0.0) or 0.0)
        kind_limit = (3 if kind in ("correction", "fact") else 2) + (2 if matched and k > 5 else 0)
        if per_kind.get(kind, 0) >= kind_limit:
            continue
        toks = token_set(f"{m.get('title', '')} {m.get('text', '')}")
        if any(jaccard(toks, prev) >= 0.72 for prev in kept_tokens):
            continue
        per_kind[kind] = per_kind.get(kind, 0) + 1
        kept.append(m)
        kept_tokens.append(toks)
        if len(kept) >= k:
            break

    out: list[dict[str, Any]] = []
    for m in kept:
        item = {key: val for key, val in m.items() if key not in {"dist", "_sim", "matched", "vec"}}
        if m.get("matched"):
            item["wordMatch"] = True
        out.append(item)
    return out
