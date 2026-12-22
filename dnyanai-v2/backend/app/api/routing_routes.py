"""Providers, Smart Routing, Ledger, and Control Policy routes."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from app.api.deps import BackendState, get_state, now_ms, require_auth
from app.routing.capacity import balance, forecasts
from app.routing.continuity import preview
from app.routing.ledger import PRICE, claude_md_lines, ledger_hints, list_ledger_rows, summarize_ledger, t3_instances
from app.routing.policy import (
    HELP,
    MODE_NAME,
    MODE_WHAT,
    MODES,
    describe,
    lanes,
    load_policy,
    resolve,
    save_policy,
    set_rule,
    unavailable,
)
from app.routing.policy import usual_chain as _usual_chain
from app.routing.smart_model import EFFORTS, MODELS, classify, merge_token_settings, smart_settings
from app.security.redact import redact
from app.services.execution import execution
from app.services.integrations import systemctl_user
from app.services.providers import BRAIN_SCOPES, apply_routing, routing_summary
from app.services.quota_monitor import Preferences, history
from app.services.quotas import read

router = APIRouter(dependencies=[Depends(require_auth)])
JID_RE = re.compile(r"@(g\.us|s\.whatsapp\.net|lid)$")
LEDGER_PERIOD = {"today": None, "7d": 7 * 86_400_000, "14d": 14 * 86_400_000}


def _sel_of(x: Any) -> dict[str, Any] | None:
    if isinstance(x, dict) and x.get("provider") and x.get("model"):
        return {"provider": x["provider"], "model": x["model"], "options": x.get("options") or []}
    return None


def _known_providers(cfg: dict[str, Any]) -> set[str]:
    provs = [
        cfg.get("provider"),
        *[f.get("provider") for f in (cfg.get("fallbacks") or []) if isinstance(f, dict)],
        (cfg.get("helper") or {}).get("provider"),
        *[p.get("provider") for p in (cfg.get("projects") or {}).values() if isinstance(p, dict)],
        "claudeAgent",
        "freellmapi",
    ]
    return {str(p) for p in provs if p}


def _lane_of(provider: str) -> str:
    if provider == "freellmapi":
        return "free"
    return "paid" if provider == "claudeAgent" else "included"


def _start_of_day_ms(tz_name: str) -> float:
    try:
        tz = ZoneInfo(tz_name)
    except Exception:
        tz = ZoneInfo("Asia/Kolkata")
    now = datetime.now(tz)
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    return midnight.timestamp() * 1000.0


@router.get("/api/providers")
async def get_providers(hours: int = Query(default=24), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    cfg = st.store.read()
    try:
        bridge_st = await st.bridge.request("/admin/state")
    except Exception as exc:
        bridge_st = {"error": str(getattr(exc, "detail", exc))}
    chats_items = sorted(
        [(jid, c) for jid, c in (bridge_st.get("chats") or {}).items() if isinstance(c, dict) and c.get("threadId")],
        key=lambda kv: str(kv[1].get("updatedAt") or kv[1].get("at") or ""),
        reverse=True,
    )[:40]
    snap = st.providers.snapshot(hours=hours, thread_ids=[c["threadId"] for _, c in chats_items])
    switches = []
    for h in reversed(bridge_st.get("history") or []):
        attempts = h.get("attempts") or []
        if len(set(attempts)) < 2 or not h.get("at") or not h.get("runId"):
            continue
        at = datetime.fromtimestamp(h["at"] / 1000, tz=ZoneInfo("UTC"))
        if time.time() - at.timestamp() > hours * 3600:
            continue
        switches.append(
            {
                "id": "bridge-" + h["runId"],
                "at": at.isoformat(),
                "threadId": h.get("threadId"),
                "title": "WhatsApp provider failover",
                "project": h.get("project"),
                "status": h.get("status"),
                "strategy": "bridge_retry",
                "from": [{"provider": v, "model": v} for v in attempts[:-1]],
                "to": {"provider": attempts[-1], "model": h.get("model") or attempts[-1]},
                "summary": " → ".join(attempts),
                "messages": None,
            }
        )
    if switches:
        stats = snap.get("stats") or {}
        snap = {
            **snap,
            "handoffs": switches + snap.get("handoffs", []),
            "stats": {**stats, **{k: stats.get(k, 0) + len(switches) for k in ("handoffs", "handoffsInWindow")}},
        }
    busy = {p.get("threadId") for p in (bridge_st.get("pending") or []) if isinstance(p, dict)}
    events = [
        {"at": ln.get("at"), "text": redact(ln.get("text") or "")[:300]}
        for ln in reversed(bridge_st.get("log") or [])
        if re.search(r"provider cooldown|auto-switch|failed on .* trying|quota", str(ln.get("text") or ""), re.IGNORECASE)
    ][:40]
    return {
        **snap,
        "routing": routing_summary(cfg),
        "revision": _revision(cfg),
        "catalog": st.providers.catalog(cfg, snap),
        "modelCatalog": st.providers.models(cfg, snap),
        "cooldowns": bridge_st.get("providerCooldowns") or {},
        "bridgeError": bridge_st.get("error"),
        "active": bridge_st.get("active", len(bridge_st.get("pending") or [])),
        "chats": [
            {
                "chat": jid,
                "name": (bridge_st.get("chatNames") or {}).get(jid, jid),
                "project": c.get("project"),
                "threadId": c.get("threadId"),
                "updatedAt": c.get("updatedAt") or c.get("at"),
                "busy": c.get("threadId") in busy,
                "thread": snap["threads"].get(c["threadId"]),
            }
            for jid, c in chats_items
        ],
        "events": events,
    }


@router.get("/api/providers/quota-monitor")
def quota_monitor(hours: int = Query(24, ge=1, le=720), st: BackendState = Depends(get_state)):
    root = st.cfg.state_dir
    samples = history(root, hours)
    providers = read(root/"quotas.json").get("providers",{})
    estimates = {name: forecasts(samples.get(name,{}),q,time.time()*1000) for name,q in providers.items()}
    return {"preferences": Preferences.load(root), "history": samples, "forecasts": estimates}


@router.get("/api/providers/execution")
def get_execution(hours: int = Query(24, ge=1, le=720), st: BackendState = Depends(get_state)):
    return execution(st.cfg, hours)


@router.put("/api/providers/quota-monitor")
def save_quota_preferences(body: Preferences, st: BackendState = Depends(get_state)):
    body.save(st.cfg.state_dir)
    return body


@router.get("/api/providers/quotas")
async def get_providers_quotas(refresh: str = Query(default="0"), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    return await st.providers.quotas(st.store.read(), force=(refresh == "1"))


def _revision(cfg: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(cfg, sort_keys=True).encode()).hexdigest()


def _check_revision(body: dict, cfg: dict) -> None:
    if not isinstance(body, dict):
        raise HTTPException(400, "Expected a settings object")
    if "revision" in body and body["revision"] != _revision(cfg):
        raise HTTPException(409, "Configuration changed. Reload and review the latest route.")


def _draft(st: BackendState, body: dict[str, Any]) -> tuple[dict, dict]:
    cfg = st.store.read()
    _check_revision(body, cfg)
    try:
        if not isinstance(body.get("fallbacks", []), list):
            raise ValueError("Backups must be an ordered list")
        if body.get("scope") == "project" and body.get("fallbacks"):
            raise ValueError("Project backups are shared with WhatsApp tasks")
        steps = [body.get("primary"), *body.get("fallbacks", [])]
        seen = set()
        for step in steps:
            if not step:
                continue
            if not isinstance(step, dict) or not isinstance(step.get("options", []), list):
                raise ValueError("Invalid model selection")
            keys = [str(opt).strip().split("=", 1)[0] for opt in step.get("options", [])]
            if len(set(keys)) != len(keys):
                raise ValueError("Model options must have distinct keys")
            pair = (str(step.get("provider")), str(step.get("model")))
            if pair in seen:
                raise ValueError("Each provider and model pair must be unique")
            seen.add(pair)
        return cfg, apply_routing(cfg, body)
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, str(exc)) from exc


async def _brain_preview(st: BackendState, cfg: dict) -> dict:
    br = cfg.get("brain") or {}
    safe = {k: br[k] for pair in BRAIN_SCOPES.values() for k in pair if k in br}
    _, routes = await st.brain.fetch("/llm-preview", method="POST", body={"brain": safe}, timeout=3)
    return routes


@router.post("/api/providers/preview")
async def preview_providers(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    cfg, nxt = _draft(st, body)
    scope = body["scope"]
    routes = routing_summary(nxt)
    affected = []
    paused = []
    if scope in BRAIN_SCOPES:
        role = BRAIN_SCOPES[scope][0]
        snapshot = await _brain_preview(st, nxt)
        resolved = snapshot.get(role)
        paused = snapshot.get("paused", [])
        if not resolved:
            raise HTTPException(503, "Brain route preview unavailable")
        chain = [resolved.get("primary"), *resolved["fallbacks"]]
        source = "Brain read" if resolved["inherited"] else ("Custom" if body.get("primary") else "Brain defaults")
        if scope == "brainRead":
            affected = [name for name in ("brainLearn", "brainQa") if not routes[name]["primary"]]
    elif scope in ("project", "global"):
        chain = _usual_chain(nxt, body.get("project") if scope == "project" else None)
        source = "WhatsApp tasks" if scope == "project" and not body.get("primary") else "Base route"
        if scope == "global":
            affected = list(routes["projects"])
    else:
        chain = [routes[scope]["primary"], *routes[scope]["fallbacks"]]
        source = "Custom"
    return {"revision": _revision(cfg), "chain": [s for s in chain if s], "source": source, "affected": affected, "paused": paused}


async def _activate(st: BackendState, cfg: dict, scope: str, restart: bool, user: str) -> dict:
    status = "saved"
    restarted = synced = False
    try:
        if restart:
            status = "restart-unconfirmed"
            result = await systemctl_user(["restart", "dnyanai-bridge"])
            if result != "ignored-missing-unit":
                for _ in range(6):
                    try:
                        state = await st.bridge.request("/admin/state")
                        if state.get("bootedAt"):
                            restarted = True
                            status = "bridge-ready"
                            break
                    except Exception:
                        pass
                    await asyncio.sleep(0.5)
        elif scope in BRAIN_SCOPES:
            status = "unconfirmed"
            _, reply = await st.brain.fetch("/llm-config", method="POST", body={"reload": True})
            synced = bool(reply.get("ok"))
            expected = await _brain_preview(st, cfg)
            roles = ("read", "learn", "qa") if scope == "brainRead" else (BRAIN_SCOPES[scope][0],)
            if synced and all(expected.get(k) and expected[k] == reply.get("llm", {}).get(k) for k in roles):
                status = "verified"
    except Exception:
        status = "restart-unconfirmed" if restart else "unconfirmed"
    if _revision(st.store.read()) != _revision(cfg):
        status = "superseded"
    return {"ok": True, "revision": _revision(cfg), "activation": status, "restarted": restarted, "liveSynced": synced}


@router.post("/api/providers/activate")
async def activate_provider(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    cfg = st.store.read()
    scope = body.get("scope")
    if scope not in BRAIN_SCOPES:
        raise HTTPException(400, "Choose a live route")
    if body.get("revision") != _revision(cfg):
        raise HTTPException(409, "Configuration changed. Reload before retrying.")
    result = await _activate(st, cfg, scope, False, st.auth.session_user(request) or "admin")
    st.auth.audit(request, "providers.activate", {"scope": scope, "result": result["activation"]})
    return result


@router.put("/api/providers/routing")
async def put_providers_routing(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    cfg, nxt = _draft(st, body)
    try:
        st.store.save(nxt, expected=cfg)
    except FileExistsError as exc:
        raise HTTPException(409, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    scope = body["scope"]
    result = await _activate(st, nxt, scope, bool(body.get("restart")), st.auth.session_user(request) or "admin")

    def summary(data: dict) -> list[str]:
        routes = routing_summary(data)
        item = routes["projects"][body["project"]] if scope == "project" else routes[scope]
        return [f"{s['provider']}/{s['model']}" for s in [item["primary"], *item.get("fallbacks", [])] if s]

    st.auth.audit(request, "providers.routing", {
        "scope": scope, "project": body.get("project"), "before": summary(cfg), "after": summary(nxt),
        "revision": result["revision"], "activation": result["activation"], "restart": bool(body.get("restart")),
    })
    return result


@router.post("/api/providers/switch")
async def post_providers_switch(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    try:
        live = await st.bridge.request("/admin/state")
    except Exception as exc:
        raise HTTPException(503, "Bridge state unavailable") from exc
    cd = live.get("providerCooldowns") or {}
    chat = next((c for c in live.get("chats", {}).values() if c.get("threadId") == body.get("threadId")), None)
    if not chat:
        raise HTTPException(409, "This thread is no longer linked to a chat")
    tgt = body.get("target") or {}
    if (
        tgt.get("provider") == "freellmapi"
        and chat.get("project") in load_policy(st.cfg.policy_path)["privateProjects"]
    ):
        raise HTTPException(400, "The free pool is disabled for private projects")
    if tgt.get("provider") in cd:
        raise HTTPException(409, "Clear the provider cooldown before switching")
    st.auth.audit(
        request,
        "providers.switch",
        {"threadId": body.get("threadId"), "to": f"{tgt.get('provider')}/{tgt.get('model')}"},
    )
    try:
        result = await st.providers.switch_thread(
            st.store.read(), thread_id=str(body.get("threadId") or ""), target=tgt, cooldowns=cd
        )
        if result.get("ok"):
            await st.bridge.request(
                "/admin/thread-model",
                method="POST",
                body={"threadId": body.get("threadId"), "provider": result["provider"], "model": result["model"]},
            )
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/api/smart")
async def get_smart(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    cfg = st.store.read()
    recent: list[Any] = []
    bridge_err = None
    try:
        recent = (await st.bridge.request("/admin/routing")).get("recent") or []
    except Exception as exc:
        bridge_err = str(getattr(exc, "detail", exc))
    tokens = None
    tokens_err = None
    try:
        tokens = st.agents.usage_snapshot()
    except Exception as exc:
        tokens_err = str(exc)
    projects = [
        {"name": name, "claude": (p.get("provider") or cfg.get("provider")) == "claudeAgent", "model": p.get("model") or cfg.get("model") or ""}
        for name, p in (cfg.get("projects") or {}).items()
    ]
    return {
        "settings": smart_settings(cfg.get("smartRouting")),
        "revision": _revision(cfg),
        "models": list(MODELS),
        "efforts": list(EFFORTS),
        "projects": projects,
        "tokens": tokens,
        "tokensError": tokens_err,
        "recent": recent[:200],
        "bridgeError": bridge_err,
        "instances": t3_instances(st.cfg.t3_settings_path),
    }


@router.put("/api/smart")
async def put_smart(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    cfg = st.store.read()
    cur = smart_settings(cfg.get("smartRouting"))
    merged = {
        **cur,
        **{k: v for k, v in body.items() if k != "revision"},
        "tiers": {**cur["tiers"], **(body.get("tiers") or {})},
        "tokens": merge_token_settings(cur["tokens"], body.get("tokens")) if body.get("tokens") else cur["tokens"],
    }
    nxt = smart_settings(merged)
    _check_revision(body, cfg)
    try:
        st.store.save({**cfg, "smartRouting": nxt}, expected=cfg)
    except FileExistsError as exc:
        raise HTTPException(409, str(exc)) from exc
    st.auth.audit(request, "smart.save", nxt)
    return {"ok": True, "settings": nxt}


@router.get("/api/smart/ledger")
async def get_smart_ledger(period: str = Query(default="today"), st: BackendState = Depends(get_state)) -> dict[str, Any]:
    cfg = st.store.read()
    p_key = period if period in LEDGER_PERIOD else "today"
    since = (now_ms() - LEDGER_PERIOD[p_key]) if LEDGER_PERIOD[p_key] else _start_of_day_ms(cfg.get("timeZone") or "Asia/Kolkata")
    if not st.cfg.ledger_dir.is_dir():
        return {"period": p_key, "since": since, "rows": [], "summary": summarize_ledger([]), "hints": [], "claudeMd": [], "prices": PRICE}
    rows = list_ledger_rows(st.cfg.ledger_dir, since_ms=since, limit=5000)
    summary = summarize_ledger(rows)
    md_files = list({f for r in rows for f in (r.get("claudeMd") or [])})
    claude_md = claude_md_lines(md_files)
    return {
        "period": p_key,
        "since": since,
        "rows": rows[:300],
        "summary": summary,
        "hints": ledger_hints(summary, claude_md=claude_md),
        "claudeMd": claude_md,
        "prices": PRICE,
    }


@router.post("/api/smart/try")
async def post_smart_try(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    task = str(body.get("task") or "")[:4000]
    if not task.strip():
        raise HTTPException(status_code=400, detail="type a task first")
    cls = classify(task)
    tier_cfg = smart_settings(st.store.read().get("smartRouting"))["tiers"][cls["tier"]]
    return {"tier": cls["tier"], "why": cls["why"], **tier_cfg}


@router.get("/api/control")
async def get_control(st: BackendState = Depends(get_state)) -> dict[str, Any]:
    cfg = st.store.read()
    policy = load_policy(st.cfg.policy_path)
    try:
        bridge_st = await st.bridge.request("/admin/state")
    except Exception as exc:
        bridge_st = {"error": str(getattr(exc, "detail", exc))}
    try:
        rt = await st.bridge.request("/admin/routing")
    except Exception:
        rt = {}
    quotas = await st.providers.quotas(cfg)
    cooldowns = bridge_st.get("providerCooldowns") or {}
    paused = unavailable(cooldowns, quotas)
    names = bridge_st.get("chatNames") or {}
    smart = smart_settings(cfg.get("smartRouting"))
    route_by_jid = {r["jid"]: r for r in (cfg.get("chatRoutes") or []) if isinstance(r, dict) and r.get("jid")}

    jids: dict[str, dict[str, Any]] = {}
    for r in cfg.get("chatRoutes") or []:
        if isinstance(r, dict) and r.get("jid") and JID_RE.search(r["jid"]):
            jids.setdefault(r["jid"], {}).update({"project": r.get("project"), "routed": True})
    for jid, c in (bridge_st.get("chats") or {}).items():
        if JID_RE.search(jid) and isinstance(c, dict):
            jids.setdefault(jid, {}).update({"project": c.get("project"), "lastAt": 0})
    for h in (bridge_st.get("history") or [])[-200:]:
        jid = str(h.get("chat") or "")
        if JID_RE.search(jid):
            cur = jids.setdefault(jid, {})
            cur["lastAt"] = max(float(cur.get("lastAt") or 0), float(h.get("at") or 0))
            cur.setdefault("project", h.get("project"))
    for jid in policy["chats"]:
        if JID_RE.search(jid):
            jids.setdefault(jid, {})

    chats_out = []
    for jid, v in jids.items():
        proj = (route_by_jid.get(jid) or {}).get("project") or v.get("project") or cfg.get("defaultProject")
        res = resolve(task="", project=proj, chat=jid, mode="run", cfg=cfg, policy=policy, smart=smart, usual_chain=_usual_chain(cfg, proj), cooldowns=cooldowns, quotas=quotas)
        res = preview(cfg, res, (bridge_st.get("chats") or {}).get(jid), "")
        chats_out.append({
            "jid": jid,
            "name": names.get(jid) or policy["chats"].get(jid, {}).get("name") or jid.split("@")[0],
            "group": jid.endswith("@g.us"),
            "project": proj,
            "routed": bool(v.get("routed")),
            "lastAt": v.get("lastAt") or 0,
            "rule": policy["chats"].get(jid),
            "effective": {"mode": res["mode"], "source": res["source"], "first": res["first"]},
        })
    chats_out.sort(key=lambda c: (bool(c["rule"]), c["lastAt"]), reverse=True)

    projects_out = []
    for name in cfg.get("projects") or {}:
        uchain = _usual_chain(cfg, name)
        res = resolve(task="", project=name, chat=None, mode="run", cfg=cfg, policy=policy, smart=smart, usual_chain=uchain, cooldowns=cooldowns, quotas=quotas)
        projects_out.append({
            "name": name,
            "usual": uchain[0] if uchain else None,
            "rule": policy["projects"].get(name),
            "private": name in policy["privateProjects"],
            "isDefault": name == cfg.get("defaultProject"),
            "effective": {"mode": res["mode"], "source": res["source"], "first": res["first"]},
        })

    lane_info = lanes(cfg)
    ids = list(dict.fromkeys([*(["freellmapi"] if lane_info["free"] else []), *(s["provider"] for s in lane_info["included"]), "claudeAgent"]))
    strip = []
    for pid in ids:
        q = (quotas.get("providers") or {}).get(pid) or {}
        windows = q.get("windows") or []
        worst = max(windows, key=lambda w: float(w.get("usedPct") or 0), default=None)
        p_info = paused.get(pid)
        strip.append({
            "id": pid,
            "lane": _lane_of(pid),
            "usedPct": round(float(worst["usedPct"])) if worst and worst.get("usedPct") is not None else None,
            "window": (worst.get("label") or worst.get("key") or "") if worst else "",
            "resetsAt": worst.get("resetsAt") if worst else None,
            "quotaOk": bool(q.get("ok")),
            "paused": {"until": p_info["until"], "reason": redact(p_info.get("reason") or "")[:140], "quota": bool(p_info.get("quota"))} if p_info else None,
        })

    recent = [
        {**r, "chatName": names.get(r.get("chat"), "") if r.get("chat") else "", "lane": _lane_of(r.get("provider") or ("claudeAgent" if "claude" in str(r.get("model") or "") else ""))}
        for r in (rt.get("recent") or [])[:80]
    ]
    return {
        "policy": policy,
        "revision": _revision(policy),
        "modes": [{"id": m, "name": MODE_NAME[m], "what": MODE_WHAT[m]} for m in MODES],
        "projects": projects_out,
        "chats": chats_out[:60],
        "providers": strip,
        "lanes": {"free": lane_info["free"], "included": lane_info["included"], "paid": smart["tiers"]},
        "models": {"claude": list(MODELS), "efforts": list(EFFORTS)},
        "quotasAt": quotas.get("at") or 0,
        "recent": recent,
        "savings": {"total": len(recent), "offPaid": sum(1 for r in recent if r["lane"] != "paid")},
        "bridgeError": bridge_st.get("error"),
        "help": HELP,
    }


@router.put("/api/control/rule")
async def put_control_rule(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    cfg = st.store.read()
    scope = str(body.get("scope") or "")
    key = "" if body.get("key") is None else str(body["key"])
    raw_rule = body.get("rule")
    rule = None if (raw_rule is None or raw_rule == "inherit") else ({"mode": raw_rule} if isinstance(raw_rule, str) else dict(raw_rule))
    if isinstance(rule, dict) and rule.get("mode") == "fixed" and rule.get("provider") not in _known_providers(cfg):
        raise HTTPException(status_code=400, detail=f'unknown provider "{str(rule.get("provider") or "")[:40]}"')
    if scope == "project" and key not in (cfg.get("projects") or {}):
        raise HTTPException(status_code=400, detail="no such project")
    if isinstance(rule, dict):
        rule.update({"by": st.auth.session_user(request) or "dashboard", "at": int(time.time() * 1000)})
        if body.get("name"):
            rule["name"] = str(body["name"])
    policy = load_policy(st.cfg.policy_path)
    _check_revision(body, policy)
    try:
        nxt = save_policy(set_rule(policy, scope=scope, key=key, rule=rule), st.cfg.policy_path)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    st.auth.audit(request, "control.rule", {"scope": scope, "key": key.split("@")[0][-6:] if scope == "chat" else key, "mode": rule["mode"] if rule else "inherit"})
    return {"ok": True, "policy": nxt}


@router.put("/api/control/private")
async def put_control_private(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    cfg = st.store.read()
    projs = [str(p) for p in (body.get("projects") or []) if str(p) in (cfg.get("projects") or {})]
    policy = load_policy(st.cfg.policy_path)
    _check_revision(body, policy)
    nxt = save_policy({**policy, "privateProjects": projs}, st.cfg.policy_path)
    st.auth.audit(request, "control.private", {"projects": projs})
    return {"ok": True, "policy": nxt}


@router.post("/api/control/try")
async def post_control_try(request: Request, st: BackendState = Depends(get_state)) -> dict[str, Any]:
    body = await request.json()
    task = str(body.get("task") or "")[:4000]
    if not task.strip():
        raise HTTPException(status_code=400, detail="type a message first")
    cfg = st.store.read()
    proj = body.get("project") if body.get("project") in (cfg.get("projects") or {}) else cfg.get("defaultProject")
    chat = str(body.get("chat")) if JID_RE.search(str(body.get("chat") or "")) else None
    try:
        bridge_st = await st.bridge.request("/admin/state")
    except Exception:
        bridge_st = {}
    previous = (bridge_st.get("chats") or {}).get(chat)
    if chat and not body.get("project"):
        proj = (
            next(
                (x.get("project") for x in cfg.get("chatRoutes", []) if x.get("jid") == chat and x.get("project")), None
            )
            or (previous or {}).get("project")
            or proj
        )
    quotas = await st.providers.quotas(cfg)
    r = resolve(
        task=task,
        project=proj,
        chat=chat,
        mode="run",
        cfg=cfg,
        policy=load_policy(st.cfg.policy_path),
        smart=smart_settings(cfg.get("smartRouting")),
        usual_chain=_usual_chain(cfg, proj),
        cooldowns=bridge_st.get("providerCooldowns") or {},
        quotas=quotas,
    )
    r = balance(r, quotas.get("providers", {}), Preferences.load(st.cfg.state_dir))
    if previous and previous.get("project") == proj and previous.get("mode") == "run":
        r = preview(cfg, r, previous, task)
    return {**r, "project": proj, "lanes": [_lane_of(s["provider"]) for s in r["chain"]], "text": describe(r)}
