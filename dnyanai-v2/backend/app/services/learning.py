"""Owner-reviewed, project-scoped forecasts for read-only inspection findings."""

import json
import uuid

from fastapi import HTTPException

from app.services import predictions, team_review
from app.services.inspections import CHECKS
from app.services.reasoning import compile_plan

TTL = 30 * 86400_000
MIN_CASES = 3
TEST_SIZE = 3
MAX_CASES = 20
MAX_GROUPS = 40
ACTIONS = predictions.ACTIONS | {"learn", "forgetCase", "evaluate", "promote", "discardTrial", "rollback"}


def require(ok, reason="This learning cycle changed. Refresh and try again."):
    if not ok:
        raise HTTPException(409, reason)


def scope(st, project, objective, cfg):
    """Invalidate history when the project, service endpoints, plan or signing key changes."""
    resource = cfg.get("projects", {}).get(project)
    if not isinstance(resource, dict):
        return None
    try:
        plan = compile_plan(objective)
    except HTTPException:
        return None
    values = [
        project,
        objective,
        plan,
        resource.get("repos"),
        resource.get("deployBranch"),
        (cfg.get("brain") or {}).get("url") or st.cfg.brain_url,
        st.cfg.bridge_url,
    ]
    return st.auth.sign("inspection-learning-v1:" + json.dumps(values, sort_keys=True))


def matching(state, key):
    return next((g for g in state.get("learning", []) if key and g["_scope"] == key), None)


def bind(st, state, run):
    if run["retry"] or run["followup"]:
        return
    key = scope(st, run["project"], run["objective"], st.store.read())
    run["_learningScope"] = key
    group = matching(state, key)
    if not state["paused"]:
        predictions.bind(group, run)
    trial = group and group.get("trial")
    if trial and trial["status"] in ("testing", "active"):
        # Assignment at plan creation prevents retroactively selecting test results.
        run["_trial"] = [trial["id"], trial["status"]]


def still_scoped(st, run):
    original = run.get("_learningScope")
    if not original:
        return False
    if original != scope(st, run["project"], run["objective"], st.store.read()):
        run.pop("_learningScope", None)
        return False
    return True


def outcome(run):
    if not run.get("assessment") or run.get("retry") or run.get("followup") or not team_review.packet(run):
        return None
    checks = run["checks"]
    if run["status"] == "verified" and all(c["verified"] for c in checks):
        return {"kind": "verified", "keys": [c["key"] for c in checks if c["advice"]]}
    if run["status"] == "failed":
        gaps = [c["key"] for c in checks if not c["verified"] and not c.get("blockedBy")]
        if gaps:
            return {"kind": "gap", "keys": gaps}
    return None


def proposal(group):
    cases = [c for c in group["cases"] if c["kind"] == "verified"]
    counts = {key: sum(key in c["keys"] for c in cases) for key in group["keys"]}
    warnings = [key for key, count in counts.items() if count and count * 3 >= 2 * len(cases)]
    return {"samples": len(cases), "counts": counts, "warnings": warnings}


def score(warnings, rows):
    actual = sum(len(r["keys"]) for r in rows)
    hits = sum(len(set(warnings).intersection(r["keys"])) for r in rows)
    false = len(warnings) * len(rows) - hits
    # The existing preflight issues no learned warnings. It misses every subsequent finding.
    return {
        "hits": hits,
        "falseAlarms": false,
        "misses": actual - hits,
        "errors": actual - hits + false,
        "baselineErrors": actual,
        "runs": len(rows),
    }


def passing(trial):
    rows = trial["tests"]
    metrics = score(trial["warnings"], rows)
    return (
        len(rows) == TEST_SIZE
        and metrics["errors"] < metrics["baselineErrors"]
        and all(sum(key in r["keys"] for r in rows) * 3 >= 2 * TEST_SIZE for key in trial["warnings"])
    )


def close(group, reason, at):
    trial = group.pop("trial")
    group["lastChange"] = {
        "at": at,
        "reason": reason,
        "id": trial["id"],
        "metrics": score(trial["warnings"], trial["tests"]),
        "live": score(trial["warnings"], trial["recent"]),
    }


def needs_fresh_case(group):
    last = group.get("lastChange")
    return bool(last) and not any(c["kind"] == "verified" and c["at"] > last["at"] for c in group["cases"])


def expire(state, at, record):
    for group in state.get("learning", [])[:]:
        stale = [c for c in group["cases"] if c["expires"] <= at]
        if not stale:
            continue
        if any(c["id"] in group.get("trial", {}).get("training", []) for c in stale):
            close(group, "Training case expired", at)
            record(state, "learning rule expired", "system", group["id"])
        group["cases"] = [c for c in group["cases"] if c["expires"] > at]
        predictions.prune(state, group, record)
        if not group["cases"]:
            state["learning"].remove(group)
        record(state, "learning cases expired", "system", group["id"])


def observe(st, state, run, record):
    """Checkpoint in the inspection's final transaction. Never trigger a new inspection."""
    if not still_scoped(st, run):
        return
    group = matching(state, run["_learningScope"])
    trial = group and group.get("trial")
    if not trial or run.get("_trial") != [trial["id"], trial["status"]]:
        return
    result = outcome(run)
    if not result or result["kind"] != "verified":
        return
    row = {"id": run["id"], "at": run["ended"], "keys": result["keys"]}
    if trial["status"] == "testing":
        run["learningUse"] = "Held-out evaluation"
        trial["tests"].append(row)
        if len(trial["tests"]) == TEST_SIZE:
            trial["status"] = "ready" if passing(trial) else "rejected"
        record(state, "learning evaluation " + trial["status"], "system", run["id"])
    elif trial["status"] == "active":
        rows = trial["recent"]
        rows.append(row)
        del rows[:-TEST_SIZE]
        # A majority of false alarms for even one specialist withdraws the whole rule.
        if len(rows) == TEST_SIZE and any(sum(k in r["keys"] for r in rows) * 2 < TEST_SIZE for k in trial["warnings"]):
            close(group, "Automatic rollback after repeated false alarms", run["ended"])
            record(state, "automatic learning rollback", "system", run["id"])


def apply(st, state, cmd, actor, at, projects, record):
    groups = state.setdefault("learning", [])
    if cmd.action == "forgetCase":
        group = next((g for g in groups if any(c["id"] == cmd.id for c in g["cases"])), None)
        require(group)
        if cmd.id in group.get("trial", {}).get("training", []):
            close(group, "Training case withdrawn", at)
        group["cases"] = [c for c in group["cases"] if c["id"] != cmd.id]
        predictions.prune(state, group, record)
        if not group["cases"]:
            groups.remove(group)
        return

    if cmd.action == "learn":
        run = next((r for r in state["runs"] if r["id"] == cmd.id), None)
        require(run and not state["paused"] and run["project"] in projects and not run.get("learningUse"))
        result = outcome(run)
        require(result and run["ended"] + TTL > at, "Choose a recent full inspection with a reviewed outcome.")
        key = scope(st, run["project"], run["objective"], st.store.read())
        require(key and key == run.get("_learningScope"), "Project or plan changed. Run a new inspection.")
        group = matching(state, key)
        if not group:
            require(len(groups) < MAX_GROUPS, "Withdraw unused cases first.")
            group = {
                "id": uuid.uuid4().hex,
                "_scope": key,
                "project": run["project"],
                "objective": run["objective"],
                "title": run["plan"]["title"],
                "keys": [s["key"] for s in run["plan"]["steps"]],
                "cases": [],
            }
            groups.insert(0, group)
        require(len(group["cases"]) < MAX_CASES, "Withdraw an older case first.")
        group["cases"].insert(
            0, {**result, "id": run["id"], "actor": actor, "at": run["ended"], "expires": run["ended"] + TTL}
        )
        run["learningUse"] = "Reviewed outcome" if result["kind"] == "verified" else "Verification gap"
        return

    group = next((g for g in groups if g["id"] == cmd.id), None)
    require(group)
    trial = group.get("trial")
    if cmd.action == "stopForecasts":
        predictions.stop(state, group)
        return
    if cmd.action in ("discardTrial", "rollback"):
        require(trial and (cmd.action == "rollback") == (trial["status"] == "active"))
        close(group, "Owner rollback" if cmd.action == "rollback" else "Evaluation discarded", at)
        return

    require(not state["paused"] and group["project"] in projects)
    require(group["_scope"] == scope(st, group["project"], group["objective"], st.store.read()))
    if cmd.action == "startForecasts":
        predictions.start(group, actor, at)
    elif cmd.action == "evaluate":
        require(not needs_fresh_case(group), "Review a fresh outcome before testing another candidate.")
        candidate = proposal(group)
        require(not trial and candidate["samples"] >= MIN_CASES and candidate["warnings"], "No recurring finding yet.")
        training = [c for c in group["cases"] if c["kind"] == "verified"]
        group["trial"] = {
            **candidate,
            "id": uuid.uuid4().hex,
            "status": "testing",
            "started": at,
            "actor": actor,
            "training": [c["id"] for c in training],
            "expires": min(c["expires"] for c in training),
            "tests": [],
            "recent": [],
        }
    elif cmd.action == "promote":
        require(trial and trial["status"] == "ready" and passing(trial) and trial["expires"] > at)
        sources = [c for c in group["cases"] if c["id"] in trial["training"]]
        tests = {t["id"] for t in trial["tests"]}
        require(len(tests) == TEST_SIZE and tests.isdisjoint(trial["training"]))
        require(len(sources) == len(trial["training"]) == trial["samples"] and len(sources) >= MIN_CASES)
        require(proposal({"keys": group["keys"], "cases": sources})["warnings"] == trial["warnings"])
        trial.update(status="active", promoted=at, promotedBy=actor)


def dashboard(st, state, at, projects):
    cfg = st.store.read()
    scopes = {}

    def current(item):
        pair = (item["project"], item["objective"])
        if pair not in scopes:
            scopes[pair] = scope(st, *pair, cfg) if item["project"] in projects else None
        return scopes[pair]

    groups = []
    for group in state.get("learning", []):
        view = {k: v for k, v in group.items() if k not in ("_scope", "forecasting")}
        view.update(
            available=group["_scope"] == current(group),
            proposal=proposal(group),
            needsFreshCase=needs_fresh_case(group),
        )
        view["forecast"] = predictions.dashboard(group, state, view["available"], at, outcome)
        trial = group.get("trial")
        if trial:
            view["trial"] = {
                **trial,
                "metrics": score(trial["warnings"], trial["tests"]),
                "live": score(trial["warnings"], trial["recent"]),
            }
        groups.append(view)

    previews = {}
    for run in state["runs"]:
        key = run.get("_learningScope")
        if not key or key != current(run):
            continue
        group = matching(state, key)
        preview = {"group": group["id"] if group else None}
        if group and run["status"] in ("planned", "running", "queued"):
            trial = group.get("trial")
            if trial and run.get("_trial") == [trial["id"], trial["status"]]:
                if trial["status"] == "active":
                    preview["watch"] = trial["warnings"]
                elif trial["status"] == "testing":
                    preview["evaluating"] = True
            gaps = [key for case in group["cases"] if case["kind"] == "gap" for key in case["keys"]]
            preview["gaps"] = {key: gaps.count(key) for key in group["keys"] if key in gaps}
        if not run.get("learningUse") and run.get("ended", 0) + TTL > at:
            preview["outcome"] = outcome(run)
        previews[run["id"]] = preview
    return {
        "groups": groups,
        "previews": previews,
        "minimum": MIN_CASES,
        "testSize": TEST_SIZE,
        "names": {k: v[0] for k, v in CHECKS.items()},
    }
