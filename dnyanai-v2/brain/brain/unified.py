"""Local owner-only retrieval. No private text goes to a provider or answer cache."""

import asyncio
import base64
import hashlib
import json
import re
from datetime import datetime
from zoneinfo import ZoneInfo

import numpy as np
from fastapi import HTTPException

from . import agent
from . import coverage as archive
from .capture import ALIASES, SENSITIVE, TOPICS, history_terms, local_words
from .conversations import FILLER, SIGNALS, UNCERTAIN, detect_team, normalize
from .evidence import ID, compatible
from .team_memory import notebook_key

# Local multilingual embeddings assign extractive roles. A prediction never invents text.
ROLES = {
    "Problem": "The service is down, slow, failing or returning errors.",
    "Cause": "The root cause was a configuration error or exhausted capacity.",
    "Resolution": "The problem was fixed and the service recovered.",
    "Decision": "We agreed and approved a final decision.",
    "Owner": "The named team is responsible for this work.",
    "Context": "A general observation, question or discussion.",
}
CAUSE = re.compile(r"\b(?:root cause|because|caused by|due to|reason was|wajah|vajah)\b|कारण|वजह", re.I)
OWNER = re.compile(r"\b(?:owns?|owned by|owner is|assigned to|responsible for|zimmedar)\b|जिम्मेदार|जबाबदार", re.I)
ISSUE = re.compile(r"\b(?:failed|failing|broken|error|slow|timeout|stuck|down|exhausted)\b|नाही|नहीं|समस्या", re.I)
HEALTH = re.compile(
    r"\b(?:bridge|dnyanai|whatsapp agent)\b.{0,55}\b(?:health|healthy|online|down|queue|pending|status|running|offline)\b|"
    r"\b(?:health|status|queue|pending)\b.{0,40}\bbridge\b",
    re.I,
)
CURRENT = re.compile(r"\b(?:currently|right now|today|at present|abhi|now|live)\b|सध्या|अभी|आता", re.I)
STOP = FILLER | set(
    "last time earlier previous solution problem during what happened tell about current status window schedule scheduled runs run today past old again did history group chat messages discussion reason which when after before there this that was were any have from please chya cha chi ke ka ki madhye mein previous".split()
)
CLOCK = re.compile(r"(?<![\d:])(\d{1,2})(?::([0-5]\d))?\s*(am|pm|IST|hours|वाजता|बजे)\b", re.I)
DAYS = set("monday tuesday wednesday thursday friday saturday sunday".split())


def key(row):
    return hashlib.sha256(row["text"].encode()).digest()


def subject(text):
    return history_terms(text) - STOP - {"tab", "pichli", "baar", "me", "finish"}


def role(text, prediction, kind, final):
    if OWNER.search(text) and not UNCERTAIN.search(text):
        return "Owner"
    if CAUSE.search(text) and "?" not in text:
        return "Cause"
    if final and kind in ("resolution", "correction", "decision", "answer"):
        return kind.title()
    if ISSUE.search(text):
        return "Problem"
    if UNCERTAIN.search(text):
        return "Context"
    if prediction in ("Problem", "Cause"):
        return "Possible " + prediction.lower()
    if prediction in ("Decision", "Resolution") and SIGNALS[prediction.lower()].search(text):
        return "Reported " + prediction.lower()
    return "Context"


async def build_features(embed, rows, old):
    """Retain only vectors and role labels for active fingerprints across refreshes."""
    unique = {key(row): row for row in rows}
    result = {uid: old[uid] for uid in unique if uid in old}
    pending = [uid for uid in unique if uid not in old]
    if not pending:
        return result
    prototypes = normalize(await embed(list(ROLES.values())))
    for start in range(0, len(pending), 4):
        batch = pending[start : start + 4]
        turns = [unique[uid]["text"].split(" → ") for uid in batch]
        vectors = iter(normalize(await embed([t for group in turns for t in group])))
        for uid, group in zip(batch, turns, strict=True):
            matrix = np.stack([next(vectors) for _ in group])
            labels = []
            for scores in matrix @ prototypes.T:
                idx = int(scores.argmax())
                labels.append(
                    list(ROLES)[idx] if scores[idx] > 0.49 and scores[idx] - np.sort(scores)[-2] > 0.05 else ""
                )
            result[uid] = matrix, labels
        await asyncio.sleep(0.02)
    return result


def allowed(project, operation):
    try:
        return agent.grant("me", project, None, operation)
    except HTTPException:
        return None


async def team_rows(runtime, project):
    if any(allowed(project, op) is None for op in ("team.memory", "recall")):
        return []
    pipe = runtime.redis.pipeline(transaction=False)
    for name in TOPICS:
        pipe.hgetall(notebook_key("me", project, name))
    rows = []
    for name, records in zip(TOPICS, await pipe.execute(), strict=True):
        for uid, raw in records.items():
            note = json.loads(raw)
            if agent.unsafe(note["text"]) or SENSITIVE.search(note["text"]):
                continue
            vector = np.frombuffer(base64.b64decode(note["vector"]), dtype="<f4")
            rows.append(
                dict(
                    team=name,
                    kind="note",
                    text=note["text"],
                    saved=note["saved"],
                    uid=uid.decode(),
                    raw=raw,
                    feature=(vector[None, :], [""]),
                )
            )
    return rows


async def group_rows(runtime, project, question):
    if not runtime.history or allowed(project, "group.history") is None:
        return []
    try:
        return await runtime.history.evidence(project, question)
    except HTTPException as exc:
        if exc.status_code == 403:
            return []
        raise


async def live_health(project, question, trace):
    if not HEALTH.search(question):
        return None
    row = allowed(project, "bridge.health")
    if row is None:
        return None
    trace["tool"] = "bridge.health"
    try:
        response = await agent.bridge_health(row, trace["id"])
    except HTTPException:
        return "Live bridge check unavailable."
    if agent.grant("me", project, None, "bridge.health") != row:
        raise HTTPException(403, "Access changed")
    return response["answer"]


def rank(question, vector, rows, features):
    wanted = subject(question)
    team = detect_team([question])
    if not team:
        notes = [r for r in rows if r["kind"] == "note" and r.get("feature")]
        team = archive.predict(archive.train([r["feature"][0][0] for r in notes], [r["team"] for r in notes]), vector)
    tickets = set(ID.findall(question))
    # Do not treat a leading time expression as a person's name.
    anchored = re.sub(r"^(?:Last time|Pichli baar|Previously|Earlier)\s+", "", question, flags=re.I)
    hits = []
    for row in rows:
        text = row["text"]
        if not compatible(anchored, text) or agent.unsafe(text):
            continue
        terms = subject(text)
        common = wanted & terms
        feature = row.get("feature") or features.get(key(row))
        similarity = 0.0
        labels = []
        if feature:
            matrix, labels = feature
            similarity = float(np.max(matrix @ vector))
        coverage = len(common) / max(len(wanted), 1)
        # Require actual subject evidence. A team name alone is not a match.
        if not tickets and not (
            similarity >= 0.72
            or (common and (coverage >= 0.6 or (similarity >= 0.46 and coverage >= 0.25) or len(common) >= 3))
        ):
            continue
        if not wanted and not tickets:
            continue
        score = 0.55 * max(similarity, 0) + 0.35 * coverage + 0.1 * (row["team"] == team)
        if tickets:
            score += 0.4
        if OWNER.search(text) and re.search(r"\b(?:who|owner|kaun)\b|कोण|कौन", question, re.I):
            score += 0.18
        if ("why" in question.casefold() or "कारण" in question) and CAUSE.search(text):
            score += 0.15
        if (
            re.search(r"\b(?:solution|resolved|resolution|fixed)\b|उपाय|समाधान", question, re.I)
            and row["kind"] == "resolution"
        ):
            score += 0.18
        if row["kind"] == "note":
            score += 0.09
        if row["kind"] == "discussion":
            score -= 0.09
        if row["kind"] == "excerpt":
            score -= 0.22
        hits.append({**row, "score": score, "labels": labels})
    return sorted(hits, key=lambda row: (row["score"], row["saved"]), reverse=True)


def values(text):
    words = set(ALIASES.get(w, w) for w in local_words(text))
    times = {(int(h), int(m or 0), suffix.lower()) for h, m, suffix in CLOCK.findall(text)}
    return [
        words & DAYS,
        times,
        words & {"enabled", "disabled"},
        set(re.findall(r"\b\d{4}-\d{2}-\d{2}\b", text)),
        set(re.findall(r"\bv(\d+(?:\.\d+)+)\b", text.lower())),
        set(re.findall(r"\bowner(?: is|:)\s+([a-z]+)", text.lower())),
        *[
            set(re.findall(r"\b(\d+)\s*" + unit + r"\b", text.lower()))
            for unit in ("days?", "hours?", "minutes?", "gb", "mb")
        ],
        {"rejected"}
        if re.search(r"not approved|approved nahi|मंजूर नाही|मंजूर नहीं", text, re.I)
        else words & {"approved", "rejected"},
        words & {"online", "offline"},
        words & {"daily", "weekly", "monthly"},
    ]


def conflict(a, b):
    if {a["kind"], b["kind"]} & {"discussion", "excerpt"}:
        return False
    left, right = a["text"].split(" → ")[-1], b["text"].split(" → ")[-1]
    tickets_a, tickets_b = ({x for x in ID.findall(r["text"].lower()) if "-" in x} for r in (a, b))
    same_id = tickets_a & tickets_b
    shared = (subject(a["text"]) & subject(b["text"])) - DAYS
    if tickets_a and tickets_b and not same_id:
        return False
    if not same_id and (not shared or (a["team"] != b["team"] and "general" not in (a["team"], b["team"]))):
        return False
    return any(x and y and x.isdisjoint(y) for x, y in zip(values(left), values(right), strict=True))


def consolidate(rows):
    # Keep provenance even for duplicates. Never retire a source on a similarity guess.
    result = []
    seen = {}
    for row in rows:
        canonical = re.sub(r"\s+", " ", row["text"].casefold()).strip(" .!।")
        # Canonicalize equivalent schedule phrasing only if all qualifiers and values agree.
        if CLOCK.search(canonical) and "→" not in canonical:
            canonical = re.sub(r"\b(?:runs? every|is scheduled every|is scheduled for every)\b", "every", canonical)
            canonical = re.sub(r"\b(\d{1,2}):00 *(am|pm)\b", r"\1 \2", canonical)
        if canonical in seen:
            seen[canonical]["also"].append(row)
            continue
        entry = {**row, "also": []}
        seen[canonical] = entry
        result.append(entry)
    return result


def reference(row):
    if row["kind"] == "general":
        return "memory " + row["citation"]
    date = datetime.fromtimestamp(row["saved"], ZoneInfo("Asia/Kolkata")).date()
    source = "note " + row["uid"] if "uid" in row else "group " + row["group"]
    return f"{row['team']} · {source} · {date}"


def render(question, hits, general, live):
    rows = list(hits)
    # Only source excerpts returned by the existing scoped packer are eligible.
    for m in general:
        if (
            m.get("citation")
            and m.get("text")
            and not agent.unsafe(m["text"])
            and not SENSITIVE.search(m["text"])
            and subject(question) & subject(m["text"])
        ):
            rows.append(
                dict(
                    kind="general",
                    team="general",
                    text=m["text"],
                    citation=m["citation"],
                    saved=0,
                    labels=[],
                    score=float(m.get("score") or 0),
                )
            )
    entries = consolidate(rows)
    chosen = entries[:3]
    if chosen:
        # Show independent stores when available, even on a crowded topic.
        selected = set()
        diverse = []
        for entry in entries:
            origin = "team" if "uid" in entry else "history" if "group" in entry else "general"
            if origin not in selected:
                diverse.append(entry)
                selected.add(origin)
        chosen = (diverse + [r for r in entries if all(r is not d for d in diverse)])[:3]
    # Surface disagreements even if the conflicting source ranked below the first page.
    disagreement = next(((a, b) for a in chosen for b in entries if a is not b and conflict(a, b)), None)
    lines = ["🧠 Dnyan Brain"]
    if live:
        lines.append(live)
    if CURRENT.search(question) and not live:
        lines.append("Current state unverified. Historical evidence only.")
    if re.search(r"\b(?:who|owner|kaun)\b|कोण|कौन", question, re.I) and not any(
        OWNER.search(r["text"]) for r in chosen
    ):
        lines.append("No explicit owner confirmed in these matches.")
    if disagreement:
        a, b = disagreement
        chosen = [a, b] + [r for r in chosen if r is not a and r is not b][:1]
        lines.append("⚠ Possible conflict between [1] and [2]. Confirm before acting.")
    sources = []
    for i, item in enumerate(chosen, 1):
        start = len(lines)
        kind = item["kind"]
        uncertainty = kind in {"discussion", "excerpt"} or item.get("inferred")
        confidence = "low" if uncertainty or disagreement else "high" if item["score"] >= 0.78 else "medium"
        status = {
            "excerpt": "unverified excerpt",
            "note": "owner note",
            "general": "memory",
            "discussion": "unverified discussion",
        }.get(kind, "reported " + kind)
        if item.get("inferred"):
            status = "inferred link · unverified"
        ref = reference(item)
        lines.append(f"[{i}] {ref} · {status} · {confidence} match")
        parts = item["text"].split(" → ")
        for j, part in enumerate(parts):
            prediction = item["labels"][j] if j < len(item["labels"]) else ""
            name = role(part, prediction, kind, j == len(parts) - 1)
            lines.append((name + " · " if name != "Context" else "") + part)
        if item["also"]:
            lines.append("Also found in " + reference(item["also"][0]))
        if len("\n".join(lines)) > 3470:
            del lines[start:]
            lines.append(f"[{i}] {ref} · excerpt omitted")
        sources.append(dict(citation=ref, kind=kind, confidence=confidence))
    return dict(ok=True, answer="\n".join(lines), lane="unified", cached=False, memories=sources)


def annotate(question, answer):
    """Resolve general Q&A labels to the existing revision-bound citations after cache lookup."""
    if not answer.get("ok") or answer.get("lane") == "unified":
        return answer
    lines = []
    if CURRENT.search(question):
        lines.append("Historical sources only. Current state unverified.")
    for m in answer.get("memories", []):
        label = m.get("label")
        if m.get("citation") and label and f"[{label}]" in answer["answer"]:
            lines.append(f"[{label}] {m['kind']} · {m['citation']}")
    if not lines:
        return answer
    return {**answer, "answer": answer["answer"] + "\n" + "\n".join(lines)}


class OwnerSearch:
    def __init__(self, runtime, project, trace):
        self.runtime, self.project, self.trace = runtime, project, trace

    async def find(self, question):
        if len(question) > 700 or SENSITIVE.search(question):
            return [], None
        runtime, project = self.runtime, self.project

        async def status():
            if allowed(project, "bridge.health") is None:
                return None
            bridge, extra = await asyncio.gather(
                live_health(project, question, self.trace), archive.probe(runtime, question)
            )
            return (
                "\n".join(
                    filter(
                        None,
                        ["[Live · bridge.health] " + bridge if bridge else None, "[Live] " + extra if extra else None],
                    )
                )
                or None
            )

        groups, notes, vector, live = await asyncio.gather(
            group_rows(runtime, project, question),
            team_rows(runtime, project),
            runtime.store.embed([question]),
            status(),
        )
        await archive.enrich(runtime, groups)
        features = runtime.history.features if runtime.history else {}
        hits = rank(question, normalize(vector)[0], groups + notes, features)
        return hits, live

    async def answer(self, question, found, general):
        hits, live = found
        if not hits and not live:
            # Conflicting general sources also require review, even with empty private stores.
            candidates = [dict(kind="general", team="general", text=m["text"]) for m in general if m.get("text")]
            if not any(conflict(a, b) for i, a in enumerate(candidates) for b in candidates[i + 1 :]):
                return None
            review = render(question, [], general, None)
            return review if "Possible conflict" in review["answer"] and not agent.unsafe(review["answer"]) else None
        # Recheck after the parallel reads, including the MCP round trip.
        if any("group" in h for h in hits):
            current = await group_rows(self.runtime, self.project, question)
            active = {(r["group"], r["team"], r["saved"], r["kind"], key(r)) for r in current}
            hits = [
                h for h in hits if "group" not in h or (h["group"], h["team"], h["saved"], h["kind"], key(h)) in active
            ]
        if any("uid" in h for h in hits):
            for op in ("team.memory", "recall"):
                agent.grant("me", self.project, None, op)
            hits = [
                h
                for h in hits
                if "uid" not in h
                or await self.runtime.redis.hget(notebook_key("me", self.project, h["team"]), h["uid"]) == h["raw"]
            ]
        if any("uid" in h for h in hits):
            for op in ("team.memory", "recall"):
                agent.grant("me", self.project, None, op)
        if any("group" in h for h in hits):
            agent.grant("me", self.project, None, "group.history")
        if live:
            agent.grant("me", self.project, None, "bridge.health")
        if not hits and not live:
            return None
        result = render(question, hits, general, live)
        if agent.unsafe(result["answer"]):
            raise HTTPException(403, "Unsafe evidence")
        return result
