"""Choose whether a chat can safely reuse its last successful conversation."""

import re
import time

from app.routing.smart_model import token_settings
from app.runners.t3_watch import AUTH, SENSITIVE
from app.security.redact import build_model_chain, redact


def rollover(cfg, state, route, now=None):
    prev = state.get("previous") or {}
    if not prev or state.get("monitor"):
        return ""
    now = now or int(time.time() * 1000)
    if route.get("private") and prev.get("provider") == "freellmapi":
        return "private project"
    if any(s["provider"] == prev.get("provider") for s in route["skipped"]):
        return "provider paused"
    if route["source"] == "message" or route["ruleAt"] > (prev.get("at") or now):
        return "routing override"
    if prev.get("compactReady"):
        return "prepared handoff"
    opts = token_settings((cfg.get("smartRouting") or {}).get("tokens"))
    if prev.get("provider") == "freellmapi" and (
        opts["freellm"]["freshPerTask"] or (prev.get("contextTokens") or 0) >= opts["freellm"]["maxRequestTokens"]
    ):
        return "free pool"
    rules = opts["newSession"]
    idle = rules["idleMinutes"] if rules["enabled"] else 60 * (cfg.get("threadIdleHours") or 0)
    if idle and now - (prev.get("at") or now) >= idle * 60000:
        return "idle"
    task = state.get("task", "").strip().lower()
    if (
        rules["enabled"]
        and rules["phrases"]
        and re.match(r"^(?:new task|start over|new conversation|different topic)\b", task)
    ):
        return "new task"
    if rules["enabled"] and rules["topic"] and prev.get("topic"):
        old, new = set(prev["topic"]), set(topic(task))
        if (
            min(len(old), len(new)) >= 4
            and old.isdisjoint(new)
            and not re.search(r"\b(it|that|this|again|continue|also|same|those|them)\b", task)
        ):
            return "topic changed"
    return ""


def topic(task):
    return sorted(
        set(re.findall(r"[a-z0-9_-]{4,}", task.lower()))
        - {"please", "check", "show", "what", "with", "from", "have", "give", "about", "could", "would"}
    )[:30]


def summary(state):
    parts = []
    for field in ("task", "reply"):
        value = state.get(field) or ""
        if value and not AUTH.search(value) and not SENSITIVE.search(value):
            parts.append(field + ": " + redact(value)[:600])
    return "\n".join(parts)


def prepare_compaction(core, now=None):
    """Keep a bounded local handoff. Never submit a synthetic turn to an idle agent."""
    tokens = token_settings((core.store.read().get("smartRouting") or {}).get("tokens"))
    options = tokens["compact"]
    if not options["warm"]:
        return
    now = now or int(time.time() * 1000)
    active = {job["chat"] for job in core._active.values()}
    for chat, row in core.state["chats"].items():
        if chat in active or not row.get("summary") or row.get("compactReady"):
            continue
        if (
            now - row.get("at", now) < options["idleMinutes"] * 60000
            or (row.get("contextTokens") or 0) < options["minContext"]
        ):
            continue
        row.update(compactReady=True, summary=row["summary"][-3200:])
        core._activity("Prepared compact handoff for the next request")


def preview(cfg, route, previous, task):
    """Show the actual continuation before the order used for a new conversation."""
    state = dict(previous=previous, task=task)
    if previous and previous.get("provider") and previous.get("model") and not rollover(cfg, state, route):
        current = {k: previous.get(k) for k in ("provider", "model")}
        route = {
            **route,
            "first": current,
            "chain": build_model_chain(current, route["chain"]),
            "why": "Continuing existing thread",
        }
    return route
