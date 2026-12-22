"""Hybrid RRF + MMR reranker for DnyanAI Brain v2."""
from __future__ import annotations

import time
from typing import Any

import numpy as np

from .retriever import bm25_scores, jaccard, recency_boost, token_set

KIND_PRIOR: dict[str, float] = {
    "correction": 1.35,
    "fact": 1.25,
    "profile": 1.25,
    "lesson": 1.20,
    "commit": 1.05,
    "result": 1.05,
    "conversation": 0.95,
    "task": 0.90,
    "chat": 0.75,
}


def _cosine(a: np.ndarray, b: np.ndarray) -> float:
    na = float(np.linalg.norm(a)) or 1.0
    nb = float(np.linalg.norm(b)) or 1.0
    return float(np.dot(a, b) / (na * nb))


def hybrid_rrf_mmr(
    query: str,
    docs: list[dict[str, Any]],
    *,
    k: int = 5,
    min_score: float = 0.45,
    exclude_ref: str | None = None,
    lam: float = 0.72,
    rrf_k: float = 30.0,
    now_ms: float | None = None,
) -> list[dict[str, Any]]:
    """Fuse dense HNSW similarity, BM25 lexical rank, kind prior, recency, and rare-word hits via RRF + MMR."""
    now = time.time() * 1000.0 if now_ms is None else float(now_ms)
    filtered: list[dict[str, Any]] = []
    for d in docs or []:
        sim = 1.0 - float(d.get("dist", 1.0))
        matched = float(d.get("matched", 0.0) or 0.0)
        if not (sim >= min_score or matched > 0):
            continue
        if exclude_ref and d.get("ref") == exclude_ref:
            continue
        if not str(d.get("text") or "").strip():
            continue
        filtered.append({**d, "_sim": sim})

    if not filtered:
        return []

    bm25 = bm25_scores(query, filtered)
    n = len(filtered)
    dense_order = sorted([i for i,d in enumerate(filtered) if d.get("dense",True) and d["_sim"]>=min_score], key=lambda i: filtered[i]["_sim"], reverse=True)
    bm25_order = sorted([i for i in range(n) if bm25[i]>0], key=lambda i: bm25[i], reverse=True)
    dense_rank = {idx: r for r, idx in enumerate(dense_order, 1)}
    bm25_rank = {idx: r for r, idx in enumerate(bm25_order, 1)}

    base_scores: list[float] = []
    vecs: list[np.ndarray | None] = []
    toks: list[set[str]] = []
    for i, d in enumerate(filtered):
        rrf = sum(1.0/(rrf_k+rank[i]) for rank in (dense_rank,bm25_rank) if i in rank)
        prior = KIND_PRIOR.get(str(d.get("kind", "chat")), 1.0)
        rec_bonus = 1.0 + recency_boost(d.get("ts"), now) * 2.0
        word_bonus = 1.0 + (0.35 * float(d.get("matched", 0.0) or 0.0))
        base_scores.append(rrf * prior * rec_bonus * word_bonus)
        raw_vec = d.get("vec")
        vecs.append(np.asarray(raw_vec, dtype=np.float32) if raw_vec is not None else None)
        toks.append(token_set(f"{d.get('title', '')} {d.get('text', '')}"))

    selected_idx: list[int] = []
    remaining = list(range(n))
    per_kind: dict[str, int] = {}

    while remaining and len(selected_idx) < k:
        best_i: int | None = None
        best_mmr = -1e9
        for i in remaining:
            kind = str(filtered[i].get("kind", "other"))
            matched = float(filtered[i].get("matched", 0.0) or 0.0)
            kind_limit = (3 if kind in ("correction", "fact") else 2) + (2 if matched and k > 5 else 0)
            if per_kind.get(kind, 0) >= kind_limit:
                continue
            if any(filtered[i]["id"]==filtered[j]["id"] for j in selected_idx):
                continue
            if any(jaccard(toks[i], toks[j]) >= 0.72 for j in selected_idx):
                continue

            red = 0.0
            for j in selected_idx:
                if vecs[i] is not None and vecs[j] is not None:
                    sim_ij = _cosine(vecs[i], vecs[j])
                else:
                    sim_ij = jaccard(toks[i], toks[j])
                red = max(red, sim_ij)

            mmr = lam * base_scores[i] - (1.0 - lam) * 0.04 * red
            if mmr > best_mmr:
                best_mmr = mmr
                best_i = i

        if best_i is None:
            break
        selected_idx.append(best_i)
        kind = str(filtered[best_i].get("kind", "other"))
        per_kind[kind] = per_kind.get(kind, 0) + 1
        remaining.remove(best_i)

    out: list[dict[str, Any]] = []
    for i in selected_idx:
        d = filtered[i]
        item = {key: val for key, val in d.items() if key not in {"dist", "_sim", "matched", "vec","dense","edited","keep","since"}}
        item["score"] = round(d["_sim"] + base_scores[i] * 5.0, 3)
        if d.get("matched"):
            item["wordMatch"] = True
        out.append(item)
    return out
