"""Opt-in estimates for findings on the next fully verified inspection."""

from fastapi import HTTPException

MINIMUM = 5
RECENT = 3
ACTIONS = {"startForecasts", "stopForecasts"}


def history(group):
    # Review order can differ from completion order.
    return sorted((c for c in group["cases"] if c["kind"] == "verified"), key=lambda c: (c["at"], c["id"]))


def estimate(rows):
    """Count inspections, not findings. Smooth both estimates with one case per outcome."""
    n = len(rows)
    if n < MINIMUM:
        return None
    hits = sum(bool(c["keys"]) for c in rows)
    recent = sum(bool(c["keys"]) for c in rows[-RECENT:])
    return {
        "samples": n,
        "hits": hits,
        "recent": recent,
        "probability": (hits + recent + 1) / (n + RECENT + 2),
        "reference": (hits + 1) / (n + 2),
        "expires": min(c["expires"] for c in rows),
        "checks": {k: sum(k in c["keys"] for c in rows) for k in sorted({k for c in rows for k in c["keys"]})},
    }


def start(group, actor, at):
    if group.get("forecasting") or len(history(group)) < MINIMUM:
        raise HTTPException(409, "Forecasting needs five reviewed, verified inspections and must be off.")
    group["forecasting"] = {"actor": actor, "since": at}


def stop(state, group):
    if not group.pop("forecasting", None):
        raise HTTPException(409, "Forecasting is already off.")
    for run in state["runs"]:
        if run.get("_prediction", {}).get("group") == group["id"]:
            run.pop("_prediction")


def prune(state, group, record):
    """Called on withdrawal and expiry, even if the original run has left the queue."""
    if not group.get("forecasting"):
        return
    valid = {c["id"] for c in history(group)}
    if len(valid) < MINIMUM:
        stop(state, group)
        record(state, "forecasting stopped · insufficient cases", "system", group["id"])
        return
    for run in state["runs"]:
        frozen = run.get("_prediction")
        if frozen and frozen["group"] == group["id"] and not valid.issuperset(frozen["training"]):
            run.pop("_prediction")
            record(state, "forecast withdrawn", "system", run["id"])


def bind(group, run):
    """Freeze both forecasts before the plan appears, never on approval or completion."""
    if not group or not group.get("forecasting"):
        return
    rows = history(group)
    value = estimate(rows)
    if value and value["expires"] > run["created"]:
        run["_prediction"] = {"group": group["id"], "training": [c["id"] for c in rows], **value}


def performance(rows):
    scored = [r for r in rows if r["actual"] is not None]
    pending = sum(r["status"] in ("planned", "queued", "running") for r in rows)
    result = {"scored": len(scored), "pending": pending, "excluded": len(rows) - len(scored) - pending}
    if scored:
        for key in ("probability", "reference"):
            result[key] = sum((r[key] - r["actual"]) ** 2 for r in scored) / len(scored)
    return result


def dashboard(group, state, available, at, outcome):
    view = {"minimum": MINIMUM, "recentSize": RECENT, "enabled": bool(group.get("forecasting"))}
    if not available or not view["enabled"]:
        return view
    cases = history(group)
    valid = {c["id"] for c in cases}
    rows = []
    for run in state["runs"]:
        frozen = run.get("_prediction")
        if not frozen or frozen["group"] != group["id"] or run.get("_learningScope") != group["_scope"]:
            continue
        if frozen["expires"] <= at or not valid.issuperset(frozen["training"]):
            continue
        result = outcome(run)
        actual = bool(result["keys"]) if result and result["kind"] == "verified" else None
        rows.append({**frozen, "id": run["id"], "at": run["created"], "status": run["status"], "actual": actual})
    view.update(**group["forecasting"], rows=rows, metrics=performance(rows))
    if not state["paused"] and all(c["expires"] > at for c in cases):
        view["next"] = estimate(cases)
    return view
