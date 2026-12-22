"""Smart model selection & token habits (ported from smart-model.js + token-habits.js)."""
from __future__ import annotations

import re
from typing import Any

TIERS = ("quick", "everyday", "deep")
MODELS = ("claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5")
FREEMODELS = (
    "claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-5",
    "claude-haiku-5", "claude-sonnet-5", "mistral-code", "codestral-2508",
    "gemini-3.7-flash", "glm-5.3-flash", "qwen-3.8-27b", "gemini-3.5-flash-lite",
)
EFFORTS = ("low", "medium", "high")
TIER_NAME = {"quick": "Quick", "everyday": "Everyday", "deep": "Deep"}

DEFAULT_TIERS: dict[str, dict[str, str]] = {
    "quick": {"provider": "claudeAgent", "model": "claude-sonnet-5-5", "effort": "low"},
    "everyday": {"provider": "claudeAgent", "model": "claude-sonnet-5-5", "effort": "medium"},
    "deep": {"provider": "claudeAgent", "model": "claude-opus-5-5", "effort": "high"},
}

TOKEN_DEFAULTS: dict[str, Any] = {
    "newSession": {"enabled": False, "idleMinutes": 60, "phrases": True, "topic": True},
    "leanPrompts": False,
    "handoff": True,
    "compact": {"warm": False, "minContext": 60_000, "idleMinutes": 55, "keep": "open task, files touched, decisions made, failing test"},
    "advisor": {"enabled": False, "instance": "claudeAdvisor", "model": "claude-sonnet-5-5", "effort": "medium"},
    "freellm": {"freshPerTask": False, "lastTurns": 3, "maxRequestTokens": 24_000},
    "ledger": {"enabled": True, "keepDays": 14},
}


def _num(v: Any, lo: float, hi: float, default: int) -> int:
    try:
        n = float(v)
        return int(n) if lo <= n <= hi else default
    except (TypeError, ValueError):
        return default


def _bool(v: Any, default: bool) -> bool:
    return v if isinstance(v, bool) else default


def _str(v: Any, default: str, max_len: int = 200) -> str:
    return v.strip()[:max_len] if isinstance(v, str) and v.strip() else default


def token_settings(raw: dict[str, Any] | None = None) -> dict[str, Any]:
    r = raw or {}
    D = TOKEN_DEFAULTS
    ns = r.get("newSession") or {}
    c = r.get("compact") or {}
    a = r.get("advisor") or {}
    f = r.get("freellm") or {}
    lg = r.get("ledger") or {}
    return {
        "newSession": {
            "enabled": _bool(ns.get("enabled"), D["newSession"]["enabled"]),
            "idleMinutes": _num(ns.get("idleMinutes"), 10, 1440, D["newSession"]["idleMinutes"]),
            "phrases": _bool(ns.get("phrases"), D["newSession"]["phrases"]),
            "topic": _bool(ns.get("topic"), D["newSession"]["topic"]),
        },
        "leanPrompts": _bool(r.get("leanPrompts"), D["leanPrompts"]),
        "handoff": _bool(r.get("handoff"), D["handoff"]),
        "compact": {
            "warm": _bool(c.get("warm"), D["compact"]["warm"]),
            "minContext": _num(c.get("minContext"), 20_000, 900_000, D["compact"]["minContext"]),
            "idleMinutes": _num(c.get("idleMinutes"), 10, 58, D["compact"]["idleMinutes"]),
            "keep": _str(c.get("keep"), D["compact"]["keep"]),
        },
        "advisor": {
            "enabled": _bool(a.get("enabled"), D["advisor"]["enabled"]),
            "instance": a["instance"] if re.fullmatch(r"[A-Za-z0-9_-]{1,40}", str(a.get("instance") or "")) else D["advisor"]["instance"],
            "model": a["model"] if re.match(r"^claude-(?:sonnet|haiku)-", str(a.get("model") or "")) else D["advisor"]["model"],
            "effort": a["effort"] if a.get("effort") in EFFORTS else D["advisor"]["effort"],
        },
        "freellm": {
            "freshPerTask": _bool(f.get("freshPerTask"), D["freellm"]["freshPerTask"]),
            "lastTurns": _num(f.get("lastTurns"), 1, 10, D["freellm"]["lastTurns"]),
            "maxRequestTokens": _num(f.get("maxRequestTokens"), 4000, 200_000, D["freellm"]["maxRequestTokens"]),
        },
        "ledger": {
            "enabled": _bool(lg.get("enabled"), D["ledger"]["enabled"]),
            "keepDays": _num(lg.get("keepDays"), 1, 14, D["ledger"]["keepDays"]),
        },
    }


def merge_token_settings(cur: dict[str, Any] | None, change: dict[str, Any] | None) -> dict[str, Any]:
    out = dict(cur or {})
    for k, v in (change or {}).items():
        if isinstance(v, dict):
            out[k] = {**(out.get(k) if isinstance(out.get(k), dict) else {}), **v}
        else:
            out[k] = v
    return token_settings(out)


def smart_settings(raw: dict[str, Any] | None = None) -> dict[str, Any]:
    r = raw or {}
    raw_tiers = r.get("tiers") or {}
    free_tiers = [t for t in (r.get("freeTiers") or []) if t in TIERS and t != "deep"]
    tiers: dict[str, dict[str, str]] = {}
    for t in TIERS:
        d = DEFAULT_TIERS[t]
        v = raw_tiers.get(t) or {}
        model = v.get("model") if v.get("model") in (*MODELS, *FREEMODELS) else d["model"]
        effort = v.get("effort") if v.get("effort") in EFFORTS else d["effort"]
        tiers[t] = {
            "model": model,
            "effort": effort,
            "provider": "freellmapi" if t in free_tiers else "claudeAgent",
        }
    idle = _num(r.get("moveAfterIdleMinutes"), 5, 1440, 60)
    return {
        "enabled": r.get("enabled") is True,
        "moveAfterIdleMinutes": idle,
        "tiers": tiers,
        "freeTiers": free_tiers,
        "tokens": token_settings(r.get("tokens")),
    }


ASKED_PATTERNS = (
    (re.compile(r"\b(?:use|with|on) opus\b|^opus\b|\bthink (?:hard|deeply)\b|\bdeep dive\b"), "deep"),
    (re.compile(r"\b(?:use|with|on) sonnet\b"), "everyday"),
    (re.compile(r"\b(?:use|with|on) haiku\b"), "quick"),
)
GREETING_RE = re.compile(r"^(?:hi|hii+|hello|hey|thanks|thank you|ok|okay|good|great|nice|good (?:morning|night|evening))\b[\s!.]*$")
QUESTION_RE = re.compile(r"^(?:what|whats|what's|is|are|was|were|did|does|do (?:we|you|i|they|u)|has|have|how many|how much|when|where|who|which|show|list|status|check|any|tell me|give me|can you (?:check|tell|show))\b|\bstatus\b")
CHANGE_RE = re.compile(r"\b(?:fix|add|build|create|implement|change|update|remove|write|refactor|make|deploy|restart|install|configure|set ?up|redesign|merge|raise|push|apply|stop|resize|scale|enable|disable|close|block|allow|proceed|migrate|upgrade|rollback|restrict|tighten|harden)\b")
RISK_RE = re.compile(r"\b(?:roll ?back|outage|incident|rca|root cause|vapt|vulnerabilit\w*|breach|security ?groups?|firewall|iam|migrat\w*|data ?base|restore|delete|drop (?:the )?(?:table|database|db|index|collection)|terminate|revoke|rotate)\b")
FIREWALL_RE = re.compile(r"\b(?:close|open|restrict|remove|revoke|block|allow|tighten)\w*\b[^.\n]{0,40}\b(?:ports?|sgs?|sg rules?)\b|\bharde?n\w*|\bhardin\w*|\bti(?:gh|hg)\w*n(?:ing|ight)\b")
SIGNOFF_RE = re.compile(r"^(?:go|proceed|approved?|confirm(?:ed)?|push|deploy)\b|\b(?:approved|go ahead)\b")
PRODUCTION_RE = re.compile(r"\b(?:prod|production|live server)\b")
THINKING_RE = re.compile(r"\b(?:debug|investigate|investigation|diagnose|analy[sz]e|why (?:is|are|does|did|do)|not working|architecture|design|poc|poa|review|audit)\b")


def _bare(task: str) -> str:
    return re.sub(r"^\s*dnyan[:,]?\s+", "", str(task or "").lower()).strip()


def classify(task: str, *, mode: str | None = None, monitor: bool = False) -> dict[str, Any]:
    t = _bare(task)
    for pat, tier in ASKED_PATTERNS:
        if pat.search(t):
            return {"tier": tier, "why": "you asked for it", "asked": True}
    if monitor:
        return {"tier": "quick", "why": "it is a repeating read-only check"}
    if mode == "deploy":
        return {"tier": "deep", "why": "it deploys to live"}
    if GREETING_RE.match(t):
        return {"tier": "quick", "why": "it is just a greeting"}
    if len(t) < 90 and SIGNOFF_RE.search(t):
        return {"tier": "deep", "why": "it approves a step, so it gets the strong model"}
    changes = bool(CHANGE_RE.search(t))
    if len(t) < 160 and QUESTION_RE.search(t) and not changes and not re.search(r"\b(?:why|rca|root cause)\b", t):
        return {"tier": "quick", "why": "it is a short question or status check"}
    if RISK_RE.search(t):
        return {"tier": "deep", "why": "it touches security, data or an incident"}
    if FIREWALL_RE.search(t):
        return {"tier": "deep", "why": "it changes firewall rules or hardens a server"}
    if PRODUCTION_RE.search(t) and changes:
        return {"tier": "deep", "why": "it changes production"}
    if THINKING_RE.search(t):
        return {"tier": "deep", "why": "it needs investigation or planning"}
    if len(t) > 700:
        return {"tier": "deep", "why": "it is a long, detailed request"}
    if changes:
        return {"tier": "everyday", "why": "it changes or builds something"}
    return {"tier": "everyday", "why": "it is a normal request"}


def tier_for(config: dict[str, Any] | None, tier: str) -> dict[str, Any]:
    want = (config or {}).get("tiers", {}).get(tier) or DEFAULT_TIERS[tier]
    adv = ((config or {}).get("tokens") or {}).get("advisor") or {}
    if tier == "everyday" and adv.get("enabled") and want.get("provider") == "claudeAgent":
        return {"provider": adv["instance"], "model": adv["model"], "effort": adv["effort"], "advisor": True}
    return want
