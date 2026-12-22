"""Choose complete evidence sentences and issue revision-bound source references."""

import json
import re

from .lifecycle import decode, read_row
from .passages import digest, terms

ID = re.compile(r"(?i)(?<![\w-])(?:[a-z]+-\d+|v?\d+\.\d+(?:\.\d+)*)(?![\w-])")
NAME = re.compile(r"\b[A-Z][a-zA-Z]{2,}\b")
IGNORE = {
    "Who",
    "Where",
    "What",
    "When",
    "Which",
    "Why",
    "How",
    "Was",
    "The",
    "Did",
    "Does",
    "Can",
    "Please",
    "Show",
    "Tell",
    "Find",
    "Has",
    "Are",
    "Will",
    "This",
    "That",
    "Is",
    "Give",
    "For",
    "Have",
    "List",
    "Our",
    "From",
    "Get",
    "Do",
    "Check",
}


def compatible(question, body):
    required = {v.casefold() for v in ID.findall(question)}
    if not required.issubset({v.casefold() for v in ID.findall(body)}):
        return False
    # Require the named subject, even when nouns like "release" are strong matches.
    names = {n.casefold() for n in NAME.findall(question) if n not in IGNORE}
    return names.issubset(set(terms(body)) | set(re.findall(r"\w+", body.casefold())))


def focused(question, body):
    query = set(terms(question))
    spans = list(re.finditer(r".+?(?:[.!?।](?=\s|$)|\n|$)", body, re.S))
    if not spans:
        return 0, 0
    best = max(
        range(len(spans)),
        key=lambda i: (
            len(set(ID.findall(question)) & set(ID.findall(spans[i][0]))),
            len(query & set(terms(spans[i][0]))),
        ),
    )
    start = spans[best].start()
    end = spans[best].end()
    if best and re.match(r"(?i)\s*(yes|no|it|this|that|but|however)\b", spans[best][0]):
        start = spans[best - 1].start()
    if best + 1 < len(spans) and re.match(r"(?i)\s*(unless|except|but|however|no|yes)\b", spans[best + 1][0]):
        end = spans[best + 1].end()
    return start, end


async def pack(redis, question, memories, budget):
    brief = ""
    sources = []
    for m in sorted(memories, key=lambda m: m["kind"] != "correction"):
        row = await read_row(redis, m["id"])
        if not row or row["chat"] != (m.get("chat") or "") or (m.get("revision") and row["revision"] != m["revision"]):
            continue
        offset = m.get("start", 0)
        if row["text"][offset : offset + len(m["text"])] != m["text"] or m["project"] != row["project"]:
            continue
        a, b = focused(question, m["text"])
        # Expand across a cut rather than quoting half a sentence.
        a += offset
        b += offset
        body = row["text"]
        if a == offset and offset:
            a = max((x.end() for x in re.finditer(r"[.!?।]\s+|\n", body[:a])), default=0)
        if b < len(body) and not body[:b].rstrip().endswith((".", "!", "?", "।")):
            boundary = re.search(r"[.!?।](?=\s|$)|\n", body[b:])
            b = b + boundary.end() if boundary else len(body)
        excerpt = body[a:b]
        if not excerpt.strip() or not compatible(question, row["title"] + " " + excerpt):
            continue
        tag = f"S{len(sources) + 1}"
        trust = "heard in chat" if row["source"] == "chat" else row["source"] or row["kind"]
        header = f"[{tag}] {row['kind']} ({trust}) {row['title'][:80]}: "
        line = header + excerpt.strip()
        candidate = (brief + "\n" + line).strip()
        # UTF-8 byte cap for providers without a known generation tokenizer.
        if len(candidate.encode()) > budget:
            # Long unpunctuated logs: keep a complete matching word and surrounding words.
            room = budget - len(candidate.encode()) + len(excerpt.strip().encode())
            words = list(re.finditer(r"\S+", excerpt))
            keys = set(terms(question))
            pivot = next((i for i, w in enumerate(words) if keys.intersection(terms(w[0]))), None)
            if pivot is None or room < 40 or len(excerpt.encode()) <= budget:
                continue
            lo = hi = pivot
            while True:
                left = max(0, lo - 1)
                right = min(len(words) - 1, hi + 1)
                if (lo, hi) == (left, right) or len(excerpt[words[left].start() : words[right].end()].encode()) > room:
                    break
                lo, hi = left, right
            a, b = a + words[lo].start(), a + words[hi].end()
            excerpt = body[a:b]
            candidate = (brief + "\n" + header + excerpt).strip()
            if len(candidate.encode()) > budget or not compatible(question, excerpt):
                continue
        ref = json.dumps([row["id"], row["revision"], a, b])
        cid = digest(ref)
        await redis.set("brain:cite:" + cid, ref)
        await redis.expire("brain:cite:" + cid, 86400)
        sources.append(
            {**m, "text": excerpt, "revision": row["revision"], "start": a, "end": b, "citation": cid, "label": tag}
        )
        brief = candidate
    return brief, sources


async def resolve(redis, cid):
    ref = decode(await redis.get("brain:cite:" + cid))
    if not ref or digest(ref) != cid:
        return None
    mid, rev, a, b = json.loads(ref)
    row = await read_row(redis, mid)
    if not row or row["revision"] != rev:
        return None
    return {**row, "text": row["text"][a:b], "start": a, "end": b}
