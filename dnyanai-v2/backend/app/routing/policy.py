"""Routing policy loader, saver, and resolution (ported from routing-policy.js)."""
from __future__ import annotations

import json
import math
import re
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from app.routing.smart_model import DEFAULT_TIERS, TIER_NAME, classify, smart_settings, tier_for
from app.security.auth import atomic_write

MODES = ("usual", "smart", "save", "best", "fixed")
MODE_NAME = {
    "usual": "Usual",
    "smart": "Smart",
    "save": "Save tokens",
    "best": "Best (Claude)",
    "fixed": "Fixed model",
}
MODE_WHAT = {
    "usual": "the project’s own model and fallbacks",
    "smart": "free and subscription models for easy work, Claude for hard work",
    "save": "free and subscription models first, Claude only if nothing else is up",
    "best": "Claude first, the others as backup",
    "fixed": "one model you picked",
}
FREE_PROVIDER = "freellmapi"
PAID_PROVIDER = "claudeAgent"
ID_RE = re.compile(r"^[\w.:-]{1,80}$")
OPT_RE = re.compile(r"^[\w.-]{1,40}=[\w.-]{1,40}$")
JID_RE = re.compile(r"^[\w.:-]{3,80}@(g\.us|s\.whatsapp\.net|lid)$")
PROJ_KEY_RE = re.compile(r"^[\w.-]{1,40}$")
DEFAULT_PRIVATE = ["local"]

HELP = "\n".join([
    "🧭 *dnyan model* – which AI this chat uses",
    "• dnyan model – show what this chat uses now",
    "• dnyan model smart – free/subscription models for easy work, Claude for hard work",
    "• dnyan model save – save Claude tokens: free and subscription models first",
    "• dnyan model best – Claude first",
    "• dnyan model usual – the project’s own model",
    "• dnyan model <provider> <model> – always this one (e.g. antigravity_2 gemini-4-hydrogen)",
    "• dnyan model reset – back to the project/default rule",
    '• in any task: "use free", "use claude", "use gemini", "use opus" – just for that message',
])

HINTS = (
    (re.compile(r"\b(?:use|with|on|via) (?:free|the free pool|free ?llm|free models?)\b"), {"mode": "save", "why": "you asked for the free models"}),
    (re.compile(r"\b(?:use|with|on|via) (?:claude|paid|best|the best model)\b"), {"mode": "best", "why": "you asked for Claude"}),
    (re.compile(r"\b(?:use|with|on|via) (?:gemini|antigravity|google)\b"), {"mode": "included", "why": "you asked for Gemini"}),
)


def clean_rule(r: Any) -> dict[str, Any] | None:
    if not r:
        return None
    if isinstance(r, str):
        r = {"mode": r}
    if not isinstance(r, dict) or r.get("mode") not in MODES:
        return None
    out: dict[str, Any] = {"mode": r["mode"]}
    if r["mode"] == "fixed":
        prov, mod = str(r.get("provider") or ""), str(r.get("model") or "")
        if not ID_RE.fullmatch(prov) or not ID_RE.fullmatch(mod):
            return None
        out["provider"] = prov
        out["model"] = mod
        out["options"] = [str(o) for o in (r.get("options") or []) if OPT_RE.fullmatch(str(o))]
    for k in ("name", "by"):
        if r.get(k):
            out[k] = re.sub(r"[\r\n]+", " ", str(r[k]))[:80]
    if isinstance(r.get("at"), (int, float)) and math.isfinite(r["at"]):
        out["at"] = r["at"]
    return out


def normalize_policy(raw: Any) -> dict[str, Any]:
    r = raw if isinstance(raw, dict) else {}
    default_rule = clean_rule(r.get("default")) or {"mode": "usual"}
    projects = {
        k: c
        for k, v in (r.get("projects") or {}).items()
        if PROJ_KEY_RE.fullmatch(k) and (c := clean_rule(v)) is not None
    }
    chats = {
        k: c
        for k, v in (r.get("chats") or {}).items()
        if JID_RE.fullmatch(k) and (c := clean_rule(v)) is not None
    }
    priv = (
        [p for p in r["privateProjects"] if isinstance(p, str) and PROJ_KEY_RE.fullmatch(p)]
        if isinstance(r.get("privateProjects"), list)
        else list(DEFAULT_PRIVATE)
    )
    return {"default": default_rule, "projects": projects, "chats": chats, "privateProjects": priv}


def load_policy(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return normalize_policy(None)
    try:
        return normalize_policy(json.loads(path.read_text(encoding="utf-8")))
    except Exception:
        return normalize_policy(None)


def save_policy(policy: dict[str, Any], path: Path) -> dict[str, Any]:
    clean = normalize_policy(policy)
    atomic_write(path, json.dumps(clean, indent=2) + "\n", mode=0o600)
    return clean


def set_rule(policy: dict[str, Any], *, scope: str, key: str, rule: Any) -> dict[str, Any]:
    p = normalize_policy(policy)
    bad_msg = "a fixed rule needs a provider and model" if (isinstance(rule, dict) and rule.get("mode") == "fixed") else f"mode must be one of {', '.join(MODES)}"
    if scope == "default":
        if rule is None or rule == "inherit":
            p["default"] = {"mode": "usual"}
            return p
        c = clean_rule(rule)
        if not c:
            raise ValueError(bad_msg)
        p["default"] = c
        return p

    if scope not in ("project", "chat"):
        raise ValueError("scope must be default, project or chat")
    bucket = p["projects"] if scope == "project" else p["chats"]
    if scope == "chat" and not JID_RE.fullmatch(str(key or "")):
        raise ValueError("not a WhatsApp chat id")
    if scope == "project" and not PROJ_KEY_RE.fullmatch(str(key or "")):
        raise ValueError("bad project name")
    if rule is None or rule == "inherit":
        bucket.pop(key, None)
        return p
    c = clean_rule(rule)
    if not c:
        raise ValueError(bad_msg)
    bucket[key] = c
    return p


def _sel(x: Any) -> dict[str, Any] | None:
    if isinstance(x, dict) and x.get("provider") and x.get("model"):
        out: dict[str, Any] = {
            "provider": x["provider"],
            "model": x["model"],
            "options": list(x["options"]) if isinstance(x.get("options"), list) else [],
        }
        if x.get("label"):
            out["label"] = x["label"]
        return out
    return None


def usual_chain(cfg: dict[str, Any], project: str | None) -> list[dict[str, Any]]:
    g = _sel(cfg)
    p = _sel((cfg.get("projects") or {}).get(project or "")) or g
    fbs = cfg.get("fallbacks") if isinstance(cfg.get("fallbacks"), list) else [cfg.get("fallback")]
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for s in [p, *[_sel(f) for f in fbs], g]:
        if s and f"{s['provider']}/{s['model']}" not in seen:
            seen.add(f"{s['provider']}/{s['model']}")
            out.append(s)
    return out or [{"provider": "claudeAgent", "model": "claude-sonnet-5-5", "options": []}]


def lanes(cfg: dict[str, Any]) -> dict[str, Any]:
    fbs = cfg.get("fallbacks") if isinstance(cfg.get("fallbacks"), list) else [cfg.get("fallback")]
    all_sels = [
        _sel(cfg),
        *[_sel(f) for f in fbs],
        _sel(cfg.get("helper")),
        *[_sel(f) for f in (cfg.get("helperFallbacks") or [])],
        *[_sel(p) for p in (cfg.get("projects") or {}).values()],
    ]
    seen: set[str] = set()
    included: list[dict[str, Any]] = []
    free: dict[str, Any] | None = None
    for s in all_sels:
        if not s:
            continue
        if s["provider"] == FREE_PROVIDER:
            if free is None:
                free = {**s, "options": []}
            continue
        if s["provider"] == PAID_PROVIDER or s["provider"] in seen:
            continue
        seen.add(s["provider"])
        included.append(s)
    return {"free": free, "included": included}


def _parse_iso_ms(val: Any) -> float:
    if not val:
        return 0.0
    try:
        return datetime.fromisoformat(str(val).replace("Z", "+00:00")).timestamp() * 1000.0
    except Exception:
        return 0.0


def exhausted(quotas: dict[str, Any] | None, now_ms: float, max_age_ms: float = 6 * 3600_000) -> dict[str, float]:
    out: dict[str, float] = {}
    for pid, q in ((quotas or {}).get("providers") or {}).items():
        if not q or not q.get("ok") or not isinstance(q.get("windows"), list):
            continue
        q_at = float(q.get("at") or quotas.get("at") or 0)
        if now_ms - q_at > max_age_ms:
            continue
        for w in q["windows"]:
            until = _parse_iso_ms(w.get("resetsAt"))
            if float(w.get("usedPct") or 0) >= 99.5 and until > now_ms:
                out[pid] = max(out.get(pid, 0.0), until)
    return out


def unavailable(cooldowns: dict[str, Any] | None = None, quotas: dict[str, Any] | None = None, now_ms: float | None = None) -> dict[str, dict[str, Any]]:
    now = time.time() * 1000.0 if now_ms is None else now_ms
    out: dict[str, dict[str, Any]] = {}
    for p, c in (cooldowns or {}).items():
        if c and float(c.get("until") or 0) > now:
            out[p] = dict(c)
    for p, until in exhausted(quotas, now).items():
        if p not in out or float(out[p].get("until") or 0) < until:
            out[p] = {**(out.get(p) or {}), "until": until, "reason": "no quota left until it resets", "quota": True}
    return out


def message_hint(task: str) -> dict[str, Any] | None:
    t = str(task or "").lower()
    for pat, h in HINTS:
        if pat.search(t):
            return dict(h)
    c = classify(task)
    if c.get("asked"):
        return {"mode": "best", "tier": c["tier"], "why": "you asked for that Claude model"}
    return None


def _paid_step(tier_cfg: dict[str, Any], tier: str) -> dict[str, Any]:
    t = {**DEFAULT_TIERS[tier], "effort": tier_cfg.get("effort")} if (tier_cfg.get("provider") and tier_cfg["provider"] != PAID_PROVIDER) else tier_cfg
    return {"provider": PAID_PROVIDER, "model": t["model"], "options": [f"effort={t['effort']}"] if t.get("effort") else []}


def _dedupe(items: list[dict[str, Any] | None]) -> list[dict[str, Any]]:
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for s in items:
        if not s or not s.get("provider") or not s.get("model"):
            continue
        k = f"{s['provider']}/{s['model']}"
        if k not in seen:
            seen.add(k)
            out.append(s)
    return out


def resolve(
    *,
    task: str,
    project: str | None,
    chat: str | None,
    mode: str = "run",
    monitor: bool = False,
    allow_message_hint: bool = True,
    cfg: dict[str, Any],
    policy: dict[str, Any],
    smart: dict[str, Any] | None = None,
    usual_chain: list[dict[str, Any]] | None = None,
    cooldowns: dict[str, Any] | None = None,
    quotas: dict[str, Any] | None = None,
    now_ms: float | None = None,
) -> dict[str, Any]:
    now = time.time() * 1000.0 if now_ms is None else now_ms
    p = normalize_policy(policy)
    hint = message_hint(task) if allow_message_hint else None
    if hint:
        rule, source = hint, "message"
    elif chat and chat in p["chats"]:
        rule, source = p["chats"][chat], "chat"
    elif project and project in p["projects"]:
        rule, source = p["projects"][project], "project"
    else:
        rule, source = p["default"], "default"

    unav = unavailable(cooldowns, quotas, now)
    lane_info = lanes(cfg)
    free, included = lane_info["free"], lane_info["included"]
    priv = project in p["privateProjects"]
    if priv:
        usual_chain = [s for s in usual_chain or [] if s.get("provider") != FREE_PROVIDER]
    cls = classify(task, mode=mode, monitor=monitor)
    tier = (hint or {}).get("tier") or cls["tier"]
    smart_cfg = smart or smart_settings(cfg.get("smartRouting"))
    tiers = smart_cfg["tiers"]
    paid = _paid_step(tiers[tier], tier)
    adv = tier_for(smart_cfg, tier) if rule["mode"] == "smart" else None
    adv_step = (
        {"provider": adv["provider"], "model": adv["model"], "options": [f"effort={adv['effort']}"] if adv.get("effort") else []}
        if adv and adv.get("advisor")
        else None
    )
    free_step = free if (not priv and tier != "deep") else None

    rmode = rule["mode"]
    if rmode == "smart":
        raw_chain = [free_step, *included, paid] if tier == "quick" else ([*included, free_step, adv_step, paid] if tier == "everyday" else [paid, *included])
        why = f"{TIER_NAME[tier]}: {cls['why']}"
    elif rmode == "save":
        raw_chain = [free_step, *included, paid]
        why = (hint or {}).get("why") or "save tokens: free and subscription models first"
    elif rmode == "included":
        raw_chain = [*included, free_step, paid]
        why = (hint or {}).get("why") or "included models first"
    elif rmode == "best":
        raw_chain = [paid, *included, free_step]
        why = (hint or {}).get("why") or "Claude first"
    elif rmode == "fixed":
        raw_chain = [_sel(rule), *(usual_chain or [])]
        why = f"fixed to {rule['model']}"
    else:
        raw_chain = list(usual_chain or [])
        why = "the project’s usual model"

    chain = _dedupe(raw_chain) or _dedupe(list(usual_chain or []))
    if priv:
        chain = [s for s in chain if s["provider"] != FREE_PROVIDER]
    ok = [s for s in chain if float((unav.get(s["provider"]) or {}).get("until") or 0) <= now]
    ordered = [*ok, *[s for s in chain if s not in ok]]
    skipped = [
        {"provider": s["provider"], "until": unav[s["provider"]]["until"], "reason": unav[s["provider"]].get("reason", "")}
        for s in chain
        if float((unav.get(s["provider"]) or {}).get("until") or 0) > now
    ]
    return {
        "mode": "save" if rmode == "included" else rmode,
        "source": source,
        "ruleAt": rule.get("at") or 0,
        "tier": tier,
        "why": why,
        "private": priv,
        "chain": ordered,
        "skipped": skipped,
        "first": ordered[0] if ordered else None,
    }


def fmt_until(ms: float, now_ms: float | None = None) -> str:
    now = time.time() * 1000.0 if now_ms is None else now_ms
    m = max(1, round((ms - now) / 60_000))
    h = m // 60
    if h >= 24:
        return f"{h // 24}d {h % 24}h"
    return f"{h}h {m % 60}m" if h else f"{m}m"


def describe(r: dict[str, Any], now_ms: float | None = None) -> str:
    src_map = {"message": "from your message", "chat": "set for this chat", "project": "set for the project", "default": "the default"}
    lines = [f"🧭 *{MODE_NAME.get(r['mode'], r['mode'])}* ({src_map.get(r['source'], r['source'])}): {MODE_WHAT.get(r['mode'], '')}"]
    if r.get("chain"):
        lines.append("Order: " + " → ".join(f"{s['model']} ({s['provider']})" for s in r["chain"][:5]))
    for s in r.get("skipped") or []:
        lines.append(f"⏸ {s['provider']} skipped for {fmt_until(s['until'], now_ms)}: {s.get('reason') or 'paused'}")
    if r.get("private"):
        lines.append("🔒 Private project: the free pool is never used.")
    return "\n".join(lines)
