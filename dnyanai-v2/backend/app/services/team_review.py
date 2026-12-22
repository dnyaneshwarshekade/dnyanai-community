"""Review completed observations. No role can create or approve work."""

import hmac
import json
import uuid
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from app.services import inspections, plan_advisor
from app.services.execution_policy import actor_allowed

ACTIVE = ("queued", "analyzing", "coordinating")
TTL_MS = 90_000
ROLES = {
    "evidence": "Rank evidence gaps and checks that unblock other specialists first.",
    "risk": "Rank regressions and shared operational exposure first.",
    "coordinator": "Reconcile the two independent rankings. Choose one of their first choices as your first priority.",
}
Key = Literal["memory", "qa", "backup", "monitor"]


class ReviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    mode: Literal["local", "ai"]
    target: str = Field(default="", max_length=160)
    consent: bool = False


class Ranking(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    order: list[Key] = Field(min_length=1, max_length=4)
    reason: Literal["unverified", "finding", "regression", "prerequisite", "server", "project"]


def active(run):
    return run.get("review", {}).get("status") in ACTIVE


def packet(run):
    """Only fixed identifiers and booleans cross the model boundary."""
    checks = run["checks"]
    keys = [c["key"] for c in checks]
    if keys != [s["key"] for s in run["plan"]["steps"]] or len(keys) != len(set(keys)):
        return {}
    blocked = {c["blockedBy"] for c in checks if c.get("blockedBy")}
    candidates = {}
    for check in checks:
        key = check["key"]
        if key not in inspections.CHECKS:
            return {}
        if check.get("blockedBy"):
            continue
        candidates[key] = {
            "unverified": not check["verified"],
            "finding": bool(check["advice"]) and check["verified"],
            "regression": check.get("change") == "New issue",
            "prerequisite": key in blocked,
            "server": inspections.CHECKS[key][1] == "Server",
            "project": inspections.CHECKS[key][1] == "Project",
        }
    issues = {k: v for k, v in candidates.items() if v["unverified"] or v["finding"]}
    return issues or candidates


def validate(payload, facts, peers):
    ranking = Ranking.model_validate(payload)
    if sorted(ranking.order) != sorted(facts) or not facts[ranking.order[0]][ranking.reason]:
        raise ValueError("Unsupported priority")
    if peers and ranking.order[0] not in [v["order"][0] for v in peers.values()]:
        raise ValueError("No nomination")
    return ranking.model_dump()


def local(facts):
    reviews = {}
    for role, flags in (
        ("evidence", ["prerequisite", "unverified", "finding", "project", "server"]),
        ("risk", ["regression", "server", "prerequisite", "finding", "unverified", "project"]),
    ):
        order = sorted(facts, key=lambda key: tuple(not facts[key][flag] for flag in flags))
        reason = next(flag for flag in flags if facts[order[0]][flag])
        reviews[role] = validate({"order": order, "reason": reason}, facts, {})
    # Equal weight for both ranks. Break ties in favour of the evidence reviewer.
    nominations = {r["order"][0] for r in reviews.values()}
    order = sorted(
        facts,
        key=lambda k: (
            k not in nominations,
            sum(r["order"].index(k) for r in reviews.values()),
            reviews["evidence"]["order"].index(k),
        ),
    )
    nominated = next(r for r in reviews.values() if r["order"][0] == order[0])
    reviews["coordinator"] = validate({"order": order, "reason": nominated["reason"]}, facts, reviews)
    return reviews


def prompt(role, facts, peers):
    return (
        f"Role: {role}. {ROLES[role]} Decide which observation deserves human rechecking first. "
        "Return only JSON with order (all supplied check keys exactly once, most important first) "
        "and reason (one flag name that is true for your first choice). "
        "No prose, commands, extra fields or additional checks. "
        "A server check is shared across projects. A prerequisite unlocks blocked work.\n"
        + json.dumps({"checks": facts, "rankings": peers}, sort_keys=True)
    )


def signature(st, run):
    review = run["review"]
    scope = {key: review[key] for key in ("id", "target", "actor", "expires")}
    scope.update(run=run["id"], project=run["project"], checks=packet(run))
    return st.auth.sign("inspection-review-v1:" + json.dumps(scope, sort_keys=True))


def eligible(st, run, target):
    profile = plan_advisor.profile(st)
    return bool(profile and profile["target"] == target and run["project"] in profile["projects"])


def permitted(st, run):
    review = run["review"]
    return (
        review["mode"] == "ai"
        and actor_allowed(st, review["actor"])
        and eligible(st, run, review["target"])
        and hmac.compare_digest(run.get("_reviewGrant", ""), signature(st, run))
    )


def start(st, run, request, actor, at):
    facts = packet(run)
    if not facts:
        raise HTTPException(409, "No reviewable observations.")
    review = {"id": uuid.uuid4().hex, "mode": request.mode, "actor": actor, "started": at, "roles": {}}
    if request.mode == "local":
        if request.target or request.consent:
            raise HTTPException(409, "Local review does not use a helper.")
        review.update(status="ready", roles=local(facts), ended=at)
        run["review"] = review
        return
    if not request.consent or not eligible(st, run, request.target) or not actor_allowed(st, actor):
        raise HTTPException(403, "This project requires consent and an eligible helper.")
    if len(facts) < 2:
        raise HTTPException(409, "Use local review for a single priority.")
    review.update(status="queued", target=request.target, expires=at + TTL_MS)
    run["review"] = review
    run["_reviewGrant"] = signature(st, run)


def stop(run, at, reason, status="cancelled"):
    run["review"].update(status=status, ended=at, reason=reason)
    run.pop("_reviewGrant", None)
