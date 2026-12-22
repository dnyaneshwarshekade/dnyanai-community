"""Deterministic 3D anatomical brain map layout (PCA + k-means++, ported from map.js)."""
from __future__ import annotations

import math
import re
from typing import Any

import numpy as np

HEMI = {"cx": 0.42, "cy": 0.05, "cz": 0.0, "rx": 0.62, "ry": 0.72, "rz": 1.0, "gap": 0.035}
CEREB = {"cx": 0.0, "cy": -0.56, "cz": -0.72, "rx": 0.58, "ry": 0.3, "rz": 0.36}

STOP_WORDS = frozenset(
    ["the", "and", "for", "with", "that", "this", "from", "have", "has", "was", "were", "are", "you", "your", "not", "but", "all", "any", "can", "will", "just", "into", "than", "then", "them", "they", "their", "there", "what", "when", "where", "which", "who", "why", "how", "out", "our", "its", "use", "used", "using", "also", "only", "more", "most", "some", "such", "very", "via", "per", "get", "got", "set", "new", "one", "two", "now", "yes", "like", "make", "made", "need", "want", "done", "add", "run", "see", "let", "may", "might", "should", "could", "would", "about", "after", "before", "over", "under", "again", "been", "being", "does", "did", "doing", "each", "other", "same", "both", "few", "own", "off", "too", "here", "http", "https", "www", "com", "request", "status", "outcome", "result", "task", "whatsapp", "discussion", "msgs", "someone", "commit", "commits", "files", "file", "changed", "project", "query", "reply", "user", "assistant", "okay", "sure", "thanks", "thank", "please", "hai", "kya", "nahi", "aur", "haan", "karo", "kar", "hoga", "raha", "rahe", "bhi", "isko", "usko", "mein", "sir", "bhai", "none", "null", "true", "false", "today", "tomorrow", "yesterday", "will", "shall", "send", "sent", "check", "message", "msgs", "number", "added", "update", "updated", "pending", "working", "completed", "abhi", "karna", "kiya", "kuch", "kuchh", "karo", "karte", "karta", "kare", "rahi", "raha", "gaya", "gayi", "diya", "liya", "dena", "lena", "dekh", "dekho", "bolo", "bata", "batao", "chalo", "aaj", "phir", "matlab", "sahi", "jaldi", "hoga", "hogi", "hote", "hota", "mujhe", "tujhe", "isme", "usme", "chahiye", "sakte", "sakta", "kyun", "kaise", "yeh", "woh", "toh", "thik", "theek", "accha", "acha", "wala", "wali", "hua", "hui", "unko", "inko", "apna", "mera", "tera", "aapka", "hamara", "sabhi", "liye", "baar", "aaya", "aayi", "wahi", "yahi", "agar", "lekin", "magar", "kyunki", "whether", "whenever", "against", "picked", "provide", "checking", "testing", "tested", "successfully", "successful", "give", "given", "these", "those", "detailed", "kindly", "hello", "usually", "write", "writing", "awaits", "awaiting", "going", "doing", "told", "tell", "said", "says", "know", "knew", "think", "thought", "look", "looks", "looking", "take", "taken", "getting", "able", "sure", "right", "good", "fine", "okay", "yeah", "also", "still", "even", "much", "many", "well", "back", "first", "last", "next", "time", "times", "work", "works"]
)
SPEAKER_RE = re.compile(r"^([^:\n]{1,40}):\s", re.MULTILINE)


def _ell(x: float, y: float, z: float, e: dict[str, float]) -> float:
    return ((x - e["cx"]) / e["rx"]) ** 2 + ((y - e["cy"]) / e["ry"]) ** 2 + ((z - e["cz"]) / e["rz"]) ** 2


def inside_region(p: list[float] | tuple[float, float, float], region: str, k: float = 0.9) -> bool:
    if region == "cerebellum":
        return _ell(p[0], p[1], p[2], CEREB) <= k * k
    s = -1.0 if region == "left" else 1.0
    e = {**HEMI, "cx": s * HEMI["cx"]}
    return p[0] * s >= HEMI["gap"] and _ell(p[0], p[1], p[2], e) <= k * k


def _lcg_rng(seed: int = 42):
    state = seed & 0xFFFFFFFF

    def nxt() -> float:
        nonlocal state
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
        return state / 4294967296.0

    return nxt


def normalize(X: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(X, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return X / norms


def kmeans(X: np.ndarray, k: int, *, iters: int = 20, seed: int = 42) -> tuple[np.ndarray, np.ndarray, int]:
    """Cosine k-means++ on unit-normalized vectors."""
    n, d = X.shape
    k = max(1, min(k, n))
    rand = _lcg_rng(seed)
    centroids = np.zeros((k, d), dtype=np.float32)
    centroids[0] = X[0]
    best = np.full(n, np.inf, dtype=np.float64)

    for c in range(1, k):
        sims = X @ centroids[c - 1]
        dists = np.maximum(0.0, 1.0 - sims)
        best = np.minimum(best, dists)
        tot = float(best.sum())
        target = rand() * tot
        idx = 0
        for i in range(n - 1):
            target -= float(best[i])
            if target <= 0:
                idx = i
                break
            idx = i + 1
        centroids[c] = X[idx]

    assign = np.zeros(n, dtype=np.int32)
    for it in range(iters):
        sims = X @ centroids.T
        new_assign = np.argmax(sims, axis=1).astype(np.int32)
        moved = int(np.sum(new_assign != assign))
        assign = new_assign
        for c in range(k):
            mask = assign == c
            if np.any(mask):
                vec = X[mask].sum(axis=0)
                norm = float(np.linalg.norm(vec)) or 1.0
                centroids[c] = vec / norm
            else:
                centroids[c] = 0.0
        if it > 0 and moved == 0:
            break
    return assign, centroids, k


def pca3(X: np.ndarray, *, iters: int = 30, seed: int = 7) -> np.ndarray:
    """Top-3 principal components by seeded power iteration, unit-std scaled."""
    _n, d = X.shape
    rand = _lcg_rng(seed)
    centered = X.astype(np.float64) - X.mean(axis=0, dtype=np.float64)
    comps: list[np.ndarray] = []
    for _ in range(3):
        v = np.array([rand() - 0.5 for _ in range(d)], dtype=np.float64)
        for _ in range(iters):
            proj = centered @ v
            w = centered.T @ proj
            for q in comps:
                w = w - float(np.dot(w, q)) * q
            norm = float(np.linalg.norm(w)) or 1.0
            v = w / norm
        comps.append(v)

    comp_mat = np.stack(comps, axis=1)
    P = centered @ comp_mat
    for p in range(3):
        m = float(P[:, p].mean())
        sd = float(math.sqrt(max(float((P[:, p] ** 2).mean()) - m * m, 1e-9)))
        P[:, p] = (P[:, p] - m) / sd
    return P.astype(np.float32)


def name_words(texts: list[str], titles: list[str]) -> set[str]:
    names: set[str] = set()

    def add(s: str) -> None:
        for w in re.split(r"[^a-z\u0900-\u097f]+", str(s or "").lower()):
            if len(w) > 1:
                names.add(w)

    for t in texts:
        for m in SPEAKER_RE.finditer(str(t or "")):
            add(m.group(1))
    for t in titles:
        m = re.search(r"\bby ([^:(]{1,60})", str(t or ""), re.IGNORECASE)
        if m:
            add(m.group(1))
    names.discard("me")
    return names


def _topic_words(text: str, ignore: set[str]) -> set[str]:
    cleaned = re.sub(r"^co-authored-by:.*$", " ", str(text or ""), flags=re.IGNORECASE | re.MULTILINE)
    cleaned = SPEAKER_RE.sub("", cleaned).lower()
    cleaned = re.sub(r"https?://\S+|\S+@\S+", " ", cleaned)
    cleaned = re.sub(r"[^a-z0-9\u0900-\u097f\s_-]", " ", cleaned)
    out: set[str] = set()
    for w in cleaned.split():
        if (
            3 < len(w) < 24
            and w not in STOP_WORDS
            and w not in ignore
            and not re.fullmatch(r"[\d_-]+", w)
            and not re.fullmatch(r"[0-9a-f]{7,}", w)
        ):
            out.add(w)
    return out


def topic_labels(assign: np.ndarray, k: int, texts: list[str], titles: list[str], *, top: int = 4) -> list[list[str]]:
    ignore = name_words(texts, titles)
    n = len(assign)
    df: dict[str, int] = {}
    tf: list[dict[str, int]] = [{} for _ in range(k)]
    size = [0] * k
    for i in range(n):
        c = int(assign[i])
        size[c] += 1
        for w in _topic_words(texts[i], ignore):
            df[w] = df.get(w, 0) + 1
            tf[c][w] = tf[c].get(w, 0) + 1

    labels: list[list[str]] = []
    for c in range(k):
        min_freq = min(3, max(1, size[c] >> 2))
        scored = []
        for w, cnt in tf[c].items():
            if cnt < min_freq:
                continue
            pc = cnt / max(size[c], 1)
            pw = df[w] / max(n, 1)
            scored.append((w, pc * math.log(pc / pw)))
        scored.sort(key=lambda x: (-x[1], x[0]))
        labels.append([w for w, _ in scored[:top]])
    return labels


def _hash01(s: str) -> float:
    h = 2166136261
    for ch in s:
        h = ((h ^ ord(ch)) * 16777619) & 0xFFFFFFFF
    return h / 4294967296.0


def _region_center(region: str) -> list[float]:
    if region == "cerebellum":
        return [CEREB["cx"], CEREB["cy"], CEREB["cz"]]
    return [(-1.0 if region == "left" else 1.0) * HEMI["cx"], HEMI["cy"], HEMI["cz"]]


def _region_radii(region: str) -> list[float]:
    if region == "cerebellum":
        return [CEREB["rx"], CEREB["ry"], CEREB["rz"]]
    return [HEMI["rx"], HEMI["ry"], HEMI["rz"]]


def _clamp_into(p: list[float], anchor: list[float], region: str) -> list[float]:
    if inside_region(p, region):
        return p
    lo, hi = 0.0, 1.0
    for _ in range(18):
        mid = (lo + hi) / 2.0
        q = [anchor[j] + (p[j] - anchor[j]) * mid for j in range(3)]
        if inside_region(q, region):
            lo = mid
        else:
            hi = mid
    return [anchor[j] + (p[j] - anchor[j]) * lo for j in range(3)]


def layout(P: np.ndarray, assign: np.ndarray, k: int, kinds: list[str], ids: list[str]) -> dict[str, Any]:
    n = len(assign)
    size = [0] * k
    Q = [[0.0, 0.0, 0.0] for _ in range(k)]
    commits = [0] * k
    for i in range(n):
        c = int(assign[i])
        size[c] += 1
        for p in range(3):
            Q[c][p] += float(P[i, p])
        if kinds[i] == "commit":
            commits[c] += 1
    for c in range(k):
        denom = max(size[c], 1)
        for p in range(3):
            Q[c][p] /= denom

    cer = -1
    share = 0.5
    for c in range(k):
        if size[c] and (commits[c] / size[c]) > share:
            share = commits[c] / size[c]
            cer = c

    order = sorted((c for c in range(k) if c != cer and size[c]), key=lambda c: Q[c][0])
    region = ["right"] * k
    for idx, c in enumerate(order):
        region[c] = "left" if idx < len(order) / 2.0 else "right"
    if cer >= 0:
        region[cer] = "cerebellum"

    anchors: list[list[float]] = []
    for c in range(k):
        ctr = _region_center(region[c])
        rad = _region_radii(region[c])
        if region[c] == "cerebellum":
            anchors.append(ctr[:])
        else:
            s = -1.0 if region[c] == "left" else 1.0
            q = Q[c]
            q_len = math.hypot(q[1], q[2]) or 1.0
            d = [s * 0.25, q[1] / q_len, q[2] / q_len]
            d_len = math.hypot(*d)
            anchors.append([ctr[j] + (d[j] / d_len) * rad[j] * 0.5 for j in range(3)])

    for _ in range(60):
        for a in range(k):
            for b in range(a + 1, k):
                if region[a] != region[b] or region[a] == "cerebellum":
                    continue
                d = [anchors[a][j] - anchors[b][j] for j in range(3)]
                dist = math.hypot(*d) or 1e-3
                if dist >= 0.42:
                    continue
                push = (0.42 - dist) / 2.0
                for idx, sg in ((a, 1.0), (b, -1.0)):
                    nxt = [anchors[idx][j] + sg * (d[j] / dist) * push for j in range(3)]
                    anchors[idx] = _clamp_into(nxt, _region_center(region[idx]), region[idx])

    max_size = max(size, default=1) or 1
    pos = np.zeros((n, 3), dtype=np.float32)

    def spread_of(c: int) -> float:
        base = 0.12 if region[c] == "cerebellum" else 0.10
        return base + 0.16 * math.sqrt(size[c] / max_size)

    for i in range(n):
        c = int(assign[i])
        sp = spread_of(c)
        key_id = ids[i] or str(i)
        j1 = _hash01(key_id) - 0.5
        j2 = _hash01("y" + key_id) - 0.5
        j3 = _hash01("z" + key_id) - 0.5
        off = [
            float(P[i, 0]) - Q[c][0] + j1 * 0.6,
            float(P[i, 1]) - Q[c][1] + j2 * 0.6,
            float(P[i, 2]) - Q[c][2] + j3 * 0.6,
        ]
        scale = [3.2, 0.9, 1.0] if region[c] == "cerebellum" else [1.6, 1.6, 1.6]
        raw = [anchors[c][j] + math.tanh(off[j] / 2.2) * sp * scale[j] for j in range(3)]
        p = _clamp_into(raw, anchors[c], region[c])
        pos[i, 0], pos[i, 1], pos[i, 2] = p[0], p[1], p[2]

    return {"pos": pos, "anchors": anchors, "region": region, "size": size}


def build_map(rows: list[dict[str, Any]], vectors: np.ndarray, dim: int, *, k: int = 12, seed: int = 42) -> dict[str, Any]:
    """Compute the full 3D brain map payload from rows and raw Float32 embeddings."""
    n = len(rows)
    if not n:
        return {"nodes": {"id": [], "xyz": [], "topic": [], "kind": [], "project": [], "ts": [], "title": []}, "topics": [], "kinds": [], "projects": []}

    X = np.asarray(vectors, dtype=np.float32).reshape(n, dim).copy()
    X = normalize(X)
    K = max(1, min(k, round(math.sqrt(n / 2)) or 1))
    assign, _, K = kmeans(X, K, seed=seed)
    P = pca3(X)
    labels = topic_labels(assign, K, [str(r.get("text") or "") for r in rows], [str(r.get("title") or "") for r in rows])
    lay = layout(P, assign, K, [str(r.get("kind") or "") for r in rows], [str(r.get("id") or "") for r in rows])

    kinds = sorted({str(r.get("kind") or "other") for r in rows})
    projects = sorted({str(r.get("project") or "none") for r in rows})
    kind_idx = {v: i for i, v in enumerate(kinds)}
    proj_idx = {v: i for i, v in enumerate(projects)}

    kind_mix: list[dict[str, int]] = [{} for _ in range(K)]
    proj_mix: list[dict[str, int]] = [{} for _ in range(K)]
    newest = [0] * K
    for i, r in enumerate(rows):
        c = int(assign[i])
        rk = str(r.get("kind") or "other")
        rp = str(r.get("project") or "none")
        kind_mix[c][rk] = kind_mix[c].get(rk, 0) + 1
        proj_mix[c][rp] = proj_mix[c].get(rp, 0) + 1
        newest[c] = max(newest[c], int(float(r.get("ts") or 0)))

    def r3(v: float) -> float:
        return round(float(v) * 1000.0) / 1000.0

    xyz_flat = [r3(v) for v in lay["pos"].reshape(-1).tolist()]
    return {
        "nodes": {
            "id": [r["id"] for r in rows],
            "xyz": xyz_flat,
            "topic": [int(c) for c in assign.tolist()],
            "kind": [kind_idx[str(r.get("kind") or "other")] for r in rows],
            "project": [proj_idx[str(r.get("project") or "none")] for r in rows],
            "ts": [round(float(r.get("ts") or 0) / 1000.0) for r in rows],
            "title": [str(r.get("title") or "")[:90] for r in rows],
        },
        "topics": [
            {
                "id": c,
                "words": labels[c],
                "label": " · ".join(labels[c][:3]) or f"topic {c + 1}",
                "size": lay["size"][c],
                "region": lay["region"][c],
                "anchor": [r3(x) for x in lay["anchors"][c]],
                "kinds": kind_mix[c],
                "projects": proj_mix[c],
                "newest": round(newest[c] / 1000.0),
            }
            for c in range(K)
        ],
        "kinds": kinds,
        "projects": projects,
    }
