"""Capacity decisions for new WhatsApp work. Never invent a model or destination."""

import time
from datetime import datetime

from app.routing.policy import load_policy, resolve, usual_chain
from app.services.quota_monitor import Preferences
from app.services.quotas import read


def remaining(q, now, model=""):
    if not q.get("ok") or q.get("stale") or not 0 <= now - (q.get("at") or 0) <= 600_000:
        return None
    for pool in q.get("pools", []):
        if model in pool["models"]:
            return pool["remainingPct"]
    levels = [
        max(0, 100 - w["usedPct"]) for w in q.get("windows", []) if w.get("usedPct") is not None and not w.get("locked")
    ]
    return min(levels, default=None)


def forecasts(samples, q, now):
    result = {}
    if remaining(q, now) is None:
        return result
    for w in q.get("windows", []):
        key = w["key"]
        points = []
        for t, left in samples.get(key, []):
            if t < now - 24 * 3600000:
                continue
            if points and (left > points[-1][1] or t - points[-1][0] > 900000):
                points = []
            points.append((t, left))
        if len(points) < 4 or now - points[-1][0] > 600000:
            continue
        t, left = points[-1]
        elapsed = t - points[0][0]
        loss = points[0][1] - left
        if elapsed < 900000 or loss < 1 or left <= 0:
            continue
        eta = int(t + left * elapsed / loss)
        reset = datetime.fromisoformat(w["resetsAt"]).timestamp() * 1000 if w.get("resetsAt") else None
        result[key] = dict(
            rate=round(loss * 3600000 / elapsed, 2), eta=eta, resetFirst=bool(reset and now < reset <= eta)
        )
    return result


def balance(route, providers, prefs, *, scheduled=False, loads=None, now=None):
    if not prefs.balance or route.get("source") == "message" or route["mode"] == "fixed":
        return route
    now = now or time.time() * 1000
    loads = loads or {}
    chain = list(route["chain"])
    # Additional account sharing requires explicit inclusion of both endpoints.
    if not route.get("private"):
        for step in route["chain"]:
            if step["provider"] not in prefs.rotateAccounts:
                continue
            kind = providers.get(step["provider"], {}).get("kind")
            for name in prefs.rotateAccounts:
                q = providers.get(name, {})
                if kind not in ("codex", "antigravity") or q.get("kind") != kind or remaining(q, now) is None:
                    continue
                if not any(s["provider"] == name and s["model"] == step["model"] for s in chain):
                    chain.append({**step, "provider": name})
    paused = {s["provider"] for s in route["skipped"]}
    reserve = prefs.backgroundReserve if scheduled else prefs.reserve

    def left(s):
        return remaining(providers.get(s["provider"], {}), now, s["model"])

    def band(s):
        pct = left(s)
        if s["provider"] in paused or pct == 0:
            return 2
        return int(pct is not None and pct <= reserve)

    def score(s):
        p = s["provider"]
        return (left(s) or 0) - 10 * loads.get(p, 0)

    # Compare like-for-like accounts only. Preserve policy ordering across tiers.
    ordered = sorted(chain, key=band)
    groups = {}
    for i, s in enumerate(ordered):
        kind = providers.get(s["provider"], {}).get("kind")
        if left(s) is not None and kind in ("antigravity", "codex"):
            groups.setdefault((kind, s["model"], band(s)), []).append(i)
    for indexes in groups.values():
        for i, candidate in zip(indexes, sorted([ordered[j] for j in indexes], key=score, reverse=True), strict=True):
            ordered[i] = candidate
    if not ordered:
        return route
    why = route["why"]
    if ordered != route["chain"]:
        why += f" · capacity order ({reserve}% reserve, active load and cooldowns)"
    return {**route, "chain": ordered, "first": ordered[0], "why": why, "constrained": bool(band(ordered[0]))}


def plan(cfg, policy_path, root, state, cooldowns, loads=None):
    project = state.get("project") or cfg.get("defaultProject") or "default"
    prefs = Preferences.load(root)
    quotas = read(root / "quotas.json")
    providers = quotas.get("providers", {})
    route = resolve(
        task=state.get("task", ""),
        project=project,
        chat=state.get("chat"),
        mode=state.get("mode", "run"),
        cfg=cfg,
        policy=load_policy(policy_path),
        usual_chain=usual_chain(cfg, project),
        quotas=quotas,
        cooldowns=cooldowns,
        monitor=bool(state.get("monitor")),
        allow_message_hint="assessment" not in state,
    )
    if "assessment" in state:
        return route
    if cooldowns:
        providers = {
            k: v for k, v in providers.items() if k not in cooldowns or any(s["provider"] == k for s in route["chain"])
        }
        route["skipped"].extend(
            {"provider": k} for k in cooldowns if not any(s["provider"] == k for s in route["skipped"])
        )
    return balance(route, providers, prefs, scheduled=bool(state.get("scheduled")), loads=loads)


def defer_until(core, entry, now):
    if entry.get("kind") in ("monitor", "reminder"):
        return None
    prefs = Preferences.load(core.cfg.state_dir)
    deadline = min(entry["at"] + prefs.delayMinutes * 60000, entry.get("until") or float("inf"))
    if entry.get("everyMs"):
        deadline = min(deadline, entry["at"] + entry["everyMs"] - 30000)
    if not prefs.balance or now >= deadline:
        return None
    route = plan(
        core.store.read(),
        core.cfg.policy_path,
        core.cfg.state_dir,
        {**entry, "scheduled": True},
        core.t3.active_cooldowns(),
    )
    if route.get("constrained"):
        return min(now + 300000, deadline)
