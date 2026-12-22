"""Query enrichment and strict token-budget brief packing."""
from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Any

PRONOUN_OR_SHORT_RE = re.compile(r"\b(it|that|this|same|above|again)\b", re.IGNORECASE)
CHARS_PER_TOKEN = 3.6


def estimate_tokens(text: str) -> int:
    return max(0, round(len(text) / CHARS_PER_TOKEN))


def build_recall_query(
    *,
    text: str = "",
    project: str | None = None,
    who: str | None = None,
    quoted: dict[str, Any] | None = None,
    recent: list[dict[str, Any]] | None = None,
) -> str:
    """Expand short or pronoun-heavy WhatsApp messages with quoted text and recent turns."""
    raw = str(text or "").strip()
    toks = [w for w in raw.split() if w]
    needs_context = len(raw) < 70 or len(toks) < 7 or bool(PRONOUN_OR_SHORT_RE.search(raw))
    parts: list[str] = [f"Query: {raw}"]
    if project and project != "none":
        parts.append(f"Project: {project}")
    if who:
        parts.append(f"From: {who}")
    if quoted and quoted.get("text"):
        parts.append(f"Quoted ({quoted.get('from') or 'msg'}): {str(quoted['text'])[:350]}")
    if needs_context and isinstance(recent, list) and recent:
        lines = [f"- {r.get('who') or 'user'}: {str(r.get('text') or '')[:160]}" for r in recent[-4:]]
        parts.append("Recent chat:\n" + "\n".join(lines))
    return "\n".join(parts)[:2000]


def _day_str(ts: Any) -> str:
    try:
        n = float(ts)
    except (TypeError, ValueError):
        return "recent"
    if not n:
        return "recent"
    return datetime.fromtimestamp(n / 1000.0, tz=UTC).strftime("%Y-%m-%d")


def _format_line(m: dict[str, Any], max_chars: int | None = None) -> str:
    limit = max_chars if max_chars is not None else (600 if m.get("kind") == "profile" else 320)
    body = re.sub(r"\s+", " ", str(m.get("text") or "")).strip()[:limit]
    heard = ", heard in chat" if m.get("source") == "chat" else ""
    return f"- [{_day_str(m.get('ts'))} {m.get('kind')}{heard}] {m.get('title', '')}: {body}"


def format_brief(memories: list[dict[str, Any]], *, person_fact: dict[str, Any] | None = None) -> str:
    """v1 brief formatter (corrections -> facts/profiles -> history)."""
    items = list(memories or [])
    if not items and not person_fact:
        return ""
    corrections = [m for m in items if m.get("kind") in ("correction", "lesson")]
    pf_id = person_fact.get("id") if person_fact else None
    facts = ([person_fact] if person_fact else []) + [
        m for m in items if m.get("kind") in ("fact", "profile") and m.get("id") != pf_id
    ]
    history = [m for m in items if m.get("kind") not in ("correction", "lesson", "fact", "profile")]

    sections: list[str] = []
    if corrections:
        sections.append(
            "CORRECTIONS & LESSONS (from past mistakes/rejections — avoid repeating these):\n"
            + "\n".join(_format_line(m) for m in corrections)
        )
    if facts:
        sections.append(
            "KNOWN FACTS & TEAM CONTEXT (from dnyanbrain):\n"
            + "\n".join(_format_line(m) for m in facts)
        )
    if history:
        sections.append(
            "RELEVANT HISTORY (from dnyanbrain — earlier work on this project; verify before relying on it):\n"
            + "\n".join(_format_line(m) for m in history)
        )
    return "\n\n".join(sections)


def pack_brief_v2(
    memories: list[dict[str, Any]],
    *,
    person_fact: dict[str, Any] | None = None,
    token_budget: int = 380,
) -> str:
    """Pack recalled memories into structured brief strictly within `token_budget`."""
    items = list(memories or [])
    if not items and not person_fact:
        return ""

    char_budget = max(240, int(token_budget * CHARS_PER_TOKEN))
    corrections = [m for m in items if m.get("kind") in ("correction", "lesson")]
    pf_id = person_fact.get("id") if person_fact else None
    facts = ([person_fact] if person_fact else []) + [
        m for m in items if m.get("kind") in ("fact", "profile") and m.get("id") != pf_id
    ]
    history = [m for m in items if m.get("kind") not in ("correction", "lesson", "fact", "profile")]

    groups = [
        ("CORRECTIONS & LESSONS (avoid repeating):", corrections),
        ("KNOWN FACTS & TEAM CONTEXT:", facts),
        ("RELEVANT HISTORY:", history),
    ]

    sections: list[str] = []
    used = 0
    for header, group in groups:
        if not group:
            continue
        sep_cost = 2 if sections else 0
        if used + sep_cost + len(header) + 40 > char_budget:
            break
        lines: list[str] = [header]
        group_used = sep_cost + len(header)
        for m in group:
            remaining = char_budget - (used + group_used + 1)
            if remaining < 50:
                break
            # Keep the matched assistant passage within the overall brief budget.
            is_reply = m.get("kind") == "conversation" and m.get("source") == "thread"
            line = _format_line(m, max_chars=740 if is_reply else 240)
            if len(line) > remaining:
                line = line[: max(40, remaining - 1)].rstrip() + "…"
            lines.append(line)
            group_used += len(line) + 1
        if len(lines) > 1:
            sections.append("\n".join(lines))
            used += group_used

    return "\n\n".join(sections)
