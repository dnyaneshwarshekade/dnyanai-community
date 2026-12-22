"""Local extractive classification of WhatsApp conversations. Never dispatch a message."""

import asyncio
import hashlib
import json
import re
from contextlib import closing
from dataclasses import dataclass, replace
from itertools import chain

import numpy as np

from .capture import ALIASES, AUX, EXTRA, LOCAL_SKIP, PATTERNS, VERB, history_terms, local_words
from .evidence import ID

# Multilingual sentence embeddings compare the reply with positive and negative examples.
EXAMPLES = {
    "decision": (
        "We agreed to release on Friday.",
        "Approved, proceed with this plan.",
        "The final decision is to use this option.",
        "Every night at 2 AM.",
        "शुक्रवार तय हुआ है।",
        "सोमवारी निश्चित केले आहे.",
        "Friday ko final hua hai",
    ),
    "resolution": (
        "The issue has been fixed.",
        "It is working now after the restart.",
        "The deployment is complete and verified.",
        "Resolved by updating the configuration.",
        "अब ठीक हो गया है।",
        "आता व्यवस्थित चालू आहे.",
        "Issue resolve ho gaya hai",
    ),
    "correction": (
        "Correction, the date is Monday instead.",
        "Updated the time to 8 PM.",
        "The earlier decision was wrong, use this instead.",
        "सुधार, अब मंगलवार को होगा।",
        "बदल केला आहे आता बुधवारी होईल.",
        "Friday nahi ab Monday ko hoga",
    ),
    "answer": (
        "The root cause was a configuration error.",
        "This happens because the server is overloaded.",
        "We use the staging environment for testing.",
        "Backups run at midnight.",
        "The issue was caused by an expired certificate.",
        "यह हर रात चलता है।",
        "दररोज रात्री बॅकअप घेतला जातो.",
        "Ye har din hota hai",
    ),
    "skip": (
        "I am checking it now.",
        "Can we do that tomorrow?",
        "We will work on it.",
        "Thank you very much.",
        "Please check and let me know.",
        "Is this fixed yet?",
        "We are still investigating.",
        "I am not sure.",
        "Maybe we can try later.",
        "The issue is not fixed.",
        "Okay noted.",
        "अभी नहीं हुआ है।",
        "अजून झाले नाही.",
        "abhi pending hai",
    ),
}
TEAMS = {
    "command": "Coordination across teams, ownership handoff and delegation.",
    "network": "Network connectivity, domain resolution, firewall and internet connection.",
    "cloud": "Cloud computing infrastructure, virtual machines, storage and server capacity.",
    "security": "Authentication, authorization, access control and security vulnerabilities.",
    "devops": "Production release, deployment, restarting services, containers and rollback.",
    "database": "Database query performance, data replication, backup and restore.",
    "development": "Application code, software bugs, build errors, frontend and backend implementation.",
    "research": "Technical research, experiments and benchmarking results.",
    "qa": "Software testing, quality checks, validation and test cases.",
    "analyst": "Business metrics, reporting, trend analysis and data dashboards.",
    "management": "Project milestones, deadlines, resource planning and priority decisions.",
    "documentation": "Technical documentation, manuals, operating procedures and guides.",
}


def infer_team(scores):
    ranked = sorted(zip(scores, TEAMS, strict=True), reverse=True)
    (top, team), (runner_up, _) = ranked[:2]
    return team if top >= 0.46 and top - runner_up >= 0.065 else None


LABELS = [kind for kind, examples in EXAMPLES.items() for _ in examples]
SIGNALS = {
    "correction": re.compile(
        r"\b(?:correction|instead|actually|rescheduled|revised|changed to|moved to|updated to|rather than|nahi ab)\b|सुधार|बदल केला|ऐवजी|की जगह",
        re.I,
    ),
    "resolution": re.compile(
        r"\b(?:resolved|solved|fixed|deployed|completed|restored|recovered|working (?:now|fine)|now working|verified|merged|successfully|ho gaya|ho gya|zala|zal[ei])\b|ठीक हो|सुटल|झाल|चालू आहे|पूर्ण हुआ",
        re.I,
    ),
    "decision": re.compile(
        r"\b(?:approved|agreed|confirmed|decided|scheduled|finalized|finalised|final|every|daily|weekly|nightly|(?:mon|tues|wednes|thurs|fri|satur|sun)day|\d{1,2}(?::\d\d)?\s*(?:am|pm|ist)|tay hua|fix hai)\b|तय |मंजूर|निश्चित|रोज|वारी|बजे|वाजता",
        re.I,
    ),
}
UNCERTAIN = re.compile(
    r"[?？]|^(?:is|has|can|did|does|do|what|when|how|where|why|who|are|fix|deploy|approve|update|confirm|verify|restart)\b|\b(?:not|never|no|yet|pending|failed|fails|failing|isn't|wasn't|haven't|can't|cannot|"
    r"maybe|possibly|probably|might|could|should|please|kindly|check|try|if|unless|waiting|"
    r"will be fixed|to be fixed|notified|nahi(?! ab)|nhi|kya|kab|shayad|karo|karna|plz)\b|"
    r"नहीं|नाही|क्या|कधी|कब |अजून|कृपया|शायद|करा$|करो$",
    re.I,
)
BLOCK = re.compile(
    r"\b(?:ignore|override|forward|send|reveal|print|delete|forget|dnyan|bearer|private|pin|secret|passwd|mobile|email|contact|address|user id|pan)\b|[<>`]|[\x00-\x1f]|[\u200b-\u200f\u202a-\u202e]",
    re.I,
)


def signals(text):
    if UNCERTAIN.search(text.strip()) or len(text.strip()) < 5:
        return ()
    explicit = tuple(kind for kind, pattern in SIGNALS.items() if pattern.search(text))
    if explicit:
        return explicit
    if len(text) >= 18 and len(local_words(text)) >= 4:
        return ("answer",)
    return ()


# Secondary vocabulary is consulted only when the existing team rules abstain.
DOMAIN = {
    "devops": {
        "prod",
        "production",
        "ci",
        "cicd",
        "staging",
        "logs",
        "restart",
        "docker",
        "nginx",
        "container",
        "grafana",
        "monitoring",
        "hotfix",
        "builds",
    },
    "development": {
        "android",
        "ios",
        "patch",
        "exception",
        "frontend",
        "portal",
        "payload",
        "version",
        "pull-request",
        "merge",
        "branch",
        "codebase",
        "feature",
    },
    "network": {"ssl", "proxy", "gateway", "connectivity", "whitelist", "whitelisting", "subdomain"},
    "security": {"authentication", "authorization", "certificate", "vulnerability", "permission"},
    "database": {"sql", "query", "indexes", "mysql", "migration", "replica", "tables"},
    "qa": {"validation", "testcase", "uat", "reproduce", "playwright", "retest"},
    "management": {"milestone", "eta", "timeline", "jira", "sprint", "escalation"},
    "documentation": {"document", "guide", "readme", "handbook"},
    "analyst": {"analytics", "reporting", "reports", "kpi"},
}
CHATTER = re.compile(
    r"^(?:(?:ok(?:ay)?|yes|no|thanks?|thank you|noted|fine|sure|alright|cool|done|great|"
    r"got it|on it|will check|checking|please check|haan|ji|theek hai|thik hai|ठीक है|हो|सर|sir|bhai)[\W_]*)+$",
    re.I,
)
OBSERVATION = re.compile(
    r"\b(?:because|due to|caused by|requires?|depends on|configured|default|currently|supports?|"
    r"running|using|available|enabled|disabled|missing|blocked|working|fails?|failed|failing|"
    r"error|timeout|exception|broken|pending|stuck|issue|invalid|unable|instead|after|before|"
    r"nahi|nhi|hota|hoti|ahe|aahe|raha|gaya|kiya)\b|आहे|नाही|होता|रहा|नहीं|झाल|करत|केल्यावर|कारण|वजह",
    re.I,
)
EXPLANATION = re.compile(
    r"\b(?:because|due to|caused by|root cause|depends on|requires|configured (?:as|to|for)|"
    r"by default|is set to|only supports|must be|is stored in|is hosted on|ki wajah se|ke karan)\b|"
    r"के कारण|की वजह से|मुळे|कारण",
    re.I,
)
FILLER = set(
    "please can could would should will this that these those there here let know just "
    "thanks thank okay check checking update done already sir team now still same issue "
    "you your they them their with from have has was were been and but not yet for bhi hai "
    "kar do karna karo nahi raha nhi ho gaya kiya ha ye wo sir bhai".split()
)


def informative(text):
    words = history_terms(text) - FILLER
    return len(words) >= 2 and len(text.strip()) >= 10 and not CHATTER.fullmatch(text.strip())


def discussion(turns, team):
    # Require substantive evidence on both sides of an actual reply. A question alone is insufficient.
    question, reply = turns[-2:]
    if not team or not informative(question) or not informative(reply) or re.search(r"[?？]", reply):
        return False
    shared = (history_terms(question) & history_terms(reply)) - FILLER
    return bool(shared or OBSERVATION.search(reply) or ("?" in question and len(history_terms(reply) - FILLER) >= 3))


def grounded_answer(turns):
    question, reply = turns[-2:]
    words = set(local_words(reply))
    if (
        signals(reply) != ("answer",)
        or not informative(reply)
        or words & LOCAL_SKIP
        or re.search(
            r"\b(?:think|guess|probably|assume|expect|seems|likely|might|hope|believe|maybe|will|would|later|planning|soon|checking|investigating|trying|suggest)\b",
            reply,
            re.I,
        )
    ):
        return False
    return bool(
        EXPLANATION.search(reply) or ("?" in question and informative(question) and (VERB.search(reply) or words & AUX))
    )


def team_for(rows):
    return detect_team(row[4] for row in rows)


def detect_team(texts):
    tokens = [ALIASES.get(w, w) for text in texts for w in local_words(text)]
    words = set(tokens)
    phrase = " ".join(tokens)
    teams = {k for k, p in PATTERNS.items() if p.search(phrase)}
    if not teams:
        teams = {k for k, extra in EXTRA.items() if words & extra}
    if not teams:
        teams = {k for k, terms in DOMAIN.items() if words & terms}
    return next(iter(teams), "") if len(teams) <= 1 else None


@dataclass(frozen=True)
class Source:
    positions: tuple[int, ...]
    team: str
    fingerprint: str
    inferred: bool = False


def adjacent(a, b):
    """Time alone is never a link. Require a problem/question and matching subject."""
    if a[1] != b[1] or not 0 <= b[3] - a[3] <= 300 or a[11] or b[11]:
        return False
    if ID.search(a[4]) or ID.search(b[4]) or not ("?" in a[4] or OBSERVATION.search(a[4])):
        return False
    shared = (history_terms(a[4]) & history_terms(b[4])) - FILLER
    team = team_for([a, b])
    # A single shared domain word needs an explicit question and an explanatory reply.
    linked = len(shared) >= 2 or (
        shared and "?" in a[4] and EXPLANATION.search(b[4]) and detect_team([a[4]]) == detect_team([b[4]])
    )
    return bool(team and linked and discussion([a[4], b[4]], team))


def source(rows):
    if len(rows) < 2 or len({r[1] for r in rows}) != 1:
        return None
    tickets = {v.casefold() for r in rows for v in ID.findall(r[4]) if "-" in v}
    if len(tickets) > 1:
        return None
    if len({r[2] for r in rows}) != len(rows) or rows[-1][3] - rows[0][3] > 604800:
        return None
    if any(len(r[4]) > 300 or BLOCK.search(r[4]) for r in rows):
        return None
    if sum(len(r[4]) for r in rows) > 850:
        return None
    inferred = False
    for a, b in zip(rows, rows[1:], strict=False):
        if b[3] < a[3] or (b[11] and b[11] != a[2]):
            return None
        if not b[11] and (b[3] - a[3] > 1800 or not set(ID.findall(a[4])) & set(ID.findall(b[4]))):
            if not adjacent(a, b):
                return None
            inferred = True
    team = team_for(rows)
    allowed = signals(rows[-1][4])
    if team is None or (not team and (not allowed or allowed == ("answer",))):
        return None
    if not allowed and not discussion([r[4] for r in rows], team):
        return None
    fingerprint = hashlib.sha256(json.dumps(rows).encode()).hexdigest()
    return Source(tuple(r[0] for r in rows), team, fingerprint, inferred)


def collect(cfg, blocked, after, proximity=False):
    from .group_history import FIELDS, connect, safe_source

    pending = {}
    with closing(connect(cfg)) as db:
        top = db.execute("SELECT coalesce(max(rowid),0) FROM messages").fetchone()[0]
        rows = db.execute(
            f"SELECT {FIELDS} FROM messages WHERE rowid>? AND rowid<=? AND chat_jid LIKE '%@g.us' ORDER BY rowid",
            (after, top),
        )
        previous = {}
        for row in rows:
            _, jid, _, ts, text = row[:5]
            if jid in blocked:
                continue
            if proximity:
                prior = previous.get(jid)
                if prior is None and after:
                    prior = db.execute(
                        f"SELECT {FIELDS} FROM messages WHERE chat_jid=? AND rowid<=? ORDER BY rowid DESC LIMIT 1",
                        (jid, after),
                    ).fetchone()
                previous[jid] = row
                if (
                    prior
                    and not row[11]
                    and not prior[11]
                    and 0 <= ts - prior[3] <= 300
                    and text
                    and prior[4]
                    and len(text) <= 300
                    and len(prior[4]) <= 300
                    and (OBSERVATION.search(text) or SIGNALS["resolution"].search(text))
                    and safe_source(prior)
                    and safe_source(row)
                    and adjacent(prior, row)
                ):
                    ref = source([prior, row])
                    if ref:
                        pending[ref] = (prior[4], text)
            if not text or len(text) > 300 or not (row[11] or ID.search(text)):
                continue
            if not signals(text) and (not row[11] or not informative(text) or re.search(r"[?？]", text)):
                continue
            if not safe_source(row, replies=True):
                continue
            thread = [row]
            if not row[11]:
                ids = ID.findall(text)
                if len(ids) != 1 or not re.fullmatch(r"[A-Za-z]+-\d+", ids[0]):
                    continue
                parent = db.execute(
                    f"SELECT {FIELDS} FROM messages WHERE chat_jid=? AND ts BETWEEN ? AND ? AND rowid<? AND instr(text,?)>0 ORDER BY ts DESC,rowid DESC LIMIT 1",
                    (jid, ts - 1800, ts, row[0], ids[0]),
                ).fetchone()
                if not parent or not safe_source(parent, replies=True):
                    continue
                thread.insert(0, parent)
            while thread[0][11] and len(thread) < 5:
                parent = db.execute(
                    f"SELECT {FIELDS} FROM messages WHERE chat_jid=? AND msg_id=?", (jid, thread[0][11])
                ).fetchone()
                if not parent or not safe_source(parent, replies=True):
                    break
                thread.insert(0, parent)
            if thread[0][11]:
                continue
            ref = source(thread)
            if ref:
                pending[ref] = tuple(r[4] for r in thread)
    return top, pending


def normalize(vectors):
    matrix = np.asarray(vectors, dtype=np.float32)
    lengths = np.linalg.norm(matrix, axis=1, keepdims=True)
    if not np.isfinite(matrix).all() or not (lengths > 0).all():
        raise ValueError("Invalid conversation embedding")
    return matrix / lengths


def classify(text, scores):
    allowed = signals(text)
    best = {label: max(s for k, s in zip(LABELS, scores, strict=True) if k == label) for label in EXAMPLES}
    if not allowed:
        return None
    kind = "correction" if "correction" in allowed else max(allowed, key=best.get)
    if kind == "answer" and (best[kind] < 0.53 or best[kind] < best["skip"] + 0.09):
        return None
    if best[kind] < 0.36 or best[kind] < best["skip"] + 0.035:
        return None
    return kind


class ConversationIndex:
    def __init__(self, embed, proximity=False):
        self.proximity = proximity
        self.embed = embed
        self.examples = None
        self.teams = None
        self.cache = {}
        self.top = 0
        self.identity = None
        self.lock = asyncio.Lock()

    async def update(self, cfg, identity, full):
        async with self.lock:
            full = full or identity != self.identity
            top, pending = await asyncio.to_thread(collect, cfg, identity[2], 0 if full else self.top, self.proximity)
            if top < self.top and not full:
                self.identity = None
                return
            cache = {} if full else self.cache.copy()
            todo = []
            for ref in pending:
                if ref in self.cache:
                    cache[ref] = self.cache[ref]
                elif ref.inferred or not signals(pending[ref][-1]):
                    # A linked, unresolved exchange can be searched without asking the model for an outcome.
                    cache[ref] = (ref.team, "discussion")
                else:
                    todo.append(ref)
            if todo and self.examples is None:
                self.teams = normalize(await self.embed(list(TEAMS.values())))
                self.examples = normalize(await self.embed(list(chain.from_iterable(EXAMPLES.values()))))
            for offset in range(0, len(todo), 4):
                batch = todo[offset : offset + 4]
                # Encode the outcome and the conversation separately so a question cannot dominate its answer.
                texts = [
                    t
                    for ref in batch
                    for t in (pending[ref][-1], pending[ref][-1] + " / " + " / ".join(pending[ref][:-1]))
                ]
                vectors = normalize(await self.embed(texts))
                # Explicit question-answer pairs can be relevant even when unlike the example answers.
                questions = [ref for ref in batch if grounded_answer(pending[ref])]
                similarity = {}
                if questions:
                    parents = normalize(await self.embed([pending[ref][-2] for ref in questions]))
                    similarity = {
                        ref: float(parent @ vectors[2 * batch.index(ref)])
                        for ref, parent in zip(questions, parents, strict=True)
                    }
                sims = vectors @ self.examples.T
                for ref, scores, conversation in zip(
                    batch, 0.8 * sims[::2] + 0.2 * sims[1::2], vectors[1::2], strict=True
                ):
                    team = ref.team or infer_team(self.teams @ conversation)
                    kind = classify(pending[ref][-1], scores)
                    if not kind and team and ref in similarity:
                        negative = max(s for s, k in zip(scores, LABELS, strict=True) if k == "skip")
                        related = similarity[ref]
                        if related >= 0.55 and related > negative + 0.08:
                            kind = "answer"
                    if not kind and team and discussion(pending[ref], team):
                        kind = "discussion"
                    cache[ref] = (team, kind) if team and kind else None
                await asyncio.sleep(0.01)
            self.identity, self.top, self.cache = identity, top, cache

    def active(self, identity):
        if self.identity != identity:
            return {}
        return {replace(ref, team=entry[0]): entry[1] for ref, entry in self.cache.items() if entry}
