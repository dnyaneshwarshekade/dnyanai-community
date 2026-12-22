"""Compile a supported goal into canonical inspection plans. No goal text is persisted."""

import re

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from app.routing.intent import normalize, risk
from app.security.redact import redact
from app.services.inspections import CHECKS, OBJECTIVES, plan_for

TOPICS = {
    "approval": (r"\b(?:approve|approved|approvals?|manzoori|manjuri)\b|मंज[ुू]", ("memory",)),
    "release": (r"\b(?:release|rollout|deployment|go[ -]live)\b|रिलीज|रिलिझ|डिप्लॉयमेंट", ("memory", "qa", "backup")),
    "qa": (r"\b(?:qa|test coverage|quality assurance)\b|क्यूए|चाचण|गुणवत्ता", ("qa",)),
    "backup": (r"\b(?:backups?|back up|recovery|restore)\b|बॅकअप|बैकअप|पुनर्प्राप्ती", ("backup",)),
    "monitor": (
        r"\b(?:alerts?|incidents?|monitoring|autopilot|outage|health|operations)\b|अलर्ट|सतर्कता|घटना|आरोग्य",
        ("monitor",),
    ),
    "memory": (
        r"\b(?:evidence|sources?|decisions?|history|memory|faisla)\b|निर्णय|इतिहास|पुराव|ठरवल",
        ("memory",),
    ),
}
QUERIES = {
    "approval": "approval decisions and who authorized the release",
    "release": "deployment decisions and rollback procedures",
    "qa": "quality assurance and test requirements",
    "backup": "backup decisions and recovery procedures",
    "monitor": "incident response and recovery procedures",
    "memory": "decisions and outstanding tasks",
}
EVIDENCE = {
    "memory": "Current project citations with matching parent IDs",
    "qa": "QA switch, repository list and deployment branch",
    "backup": "Latest status, matching run history and age of the last success",
    "monitor": "Latest scan time and open finding count",
}
AMBIGUOUS = re.compile(
    r"\b(?:or|except|without|not|skip|ignore|instead|exclude|avoid|unless|nahi|nahin|mat|ya)\b|"
    r"किंवा|नको|वगळ|सोडून|नाही|मत करो|नहीं|या फिर|don't|don’t"
)
MUTATION = re.compile(
    r"\b(?:create|fix|update|edit|modify|install|disable|enable|write|schedule|run|trigger|bana(?:o| do)|start)\b"
    r"|बनवा|चालवा|सुरू कर|दुरुस्त कर|बनाओ"
)


class Goal(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    project: str = Field(min_length=1, max_length=40)
    goal: str = Field(min_length=2, max_length=600)


def compile_plan(objective: str) -> dict:
    if objective in OBJECTIVES:
        return plan_for(objective)
    parts = objective.split("/")
    if len(parts) != 3 or parts[0] != "guided" or parts[1] not in ("direct", "evidence"):
        raise HTTPException(409, "Unknown plan. Create a new plan.")
    topics = parts[2].split("+")
    if topics != [t for t in TOPICS if t in topics]:
        raise HTTPException(409, "Invalid plan topics.")
    needed = {k for t in topics for k in TOPICS[t][1]}
    gated = parts[1] == "evidence"
    if gated:
        needed.add("memory")
    steps = []
    for key, (name, scope, description) in CHECKS.items():
        if key in needed:
            steps.append(
                {
                    "key": key,
                    "name": name,
                    "scope": scope,
                    "description": description,
                    "evidence": EVIDENCE[key],
                    "dependsOn": ["memory"] if gated and key != "memory" else [],
                }
            )
    return {
        "title": " · ".join(s["name"] for s in steps),
        "strategy": "Evidence first" if gated else "Independent checks",
        "reason": (
            "Resolve project evidence first. If none is verified, skip dependent checks."
            if gated
            else "Check each selected source independently, even if another is unavailable."
        ),
        "query": "; ".join(QUERIES[t] for t in topics) if "memory" in needed else "",
        "steps": steps,
    }


def analyze(request: Goal, projects: list[str]) -> dict:
    if request.project not in projects:
        raise HTTPException(409, "Select a configured project.")
    text = normalize(request.goal)
    if redact(request.goal) != request.goal or redact(text) != text:
        raise HTTPException(400, "Remove credentials before planning.")
    kind = risk(text)
    if kind == "read" and MUTATION.search(text):
        kind = "change"

    def stop(status, message):
        return {"status": status, "risk": kind, "question": message, "options": []}

    if re.search(r"^(?:please )?approve\b|approve (?:karo|kar do)|मंजूर करा", text):
        kind = "change"
    if kind != "read":
        return stop("blocked", "This looks like a change. Which condition should I inspect without changing anything?")
    if any(
        p != request.project and re.search(r"(?<!\w)" + re.escape(p.casefold()) + r"(?!\w)", text) for p in projects
    ):
        return stop(
            "clarify", "The goal mentions a different configured project. Select one project and restate the goal."
        )
    topics = [t for t, (pattern, _) in TOPICS.items() if re.search(pattern, text)]
    if AMBIGUOUS.search(text):
        return stop(
            "clarify",
            "Which checks should I include? List only the checks you want, without exclusions or alternatives.",
        )
    if not topics:
        return {
            **stop(
                "clarify", "Which evidence do you need? Specify a release, QA, backup, incident, or project decision."
            ),
            "unsupported": len(text.split()) >= 4,
        }
    if set(topics) <= {"release", "approval", "memory"} and "approval" in topics:
        # An approval history question should not expand into server checks.
        topics = ["approval"]
    options = []
    for strategy in ("direct", "evidence"):
        key = f"guided/{strategy}/" + "+".join(topics)
        plan = compile_plan(key)
        if strategy == "evidence" and len(plan["steps"]) == 1:
            continue
        options.append({"objective": key, "plan": plan})
    return {
        "status": "ready",
        "risk": kind,
        "topics": topics,
        "options": options,
        "uncertainty": "These checks cover the matched topics only. Review scope, source relevance and any parts of your goal that are missing.",
    }


def recommend(preview, project, runs):
    """Prefer fresh information on the same subject, never borrow a different project's result."""
    options = preview["options"]
    if len(options) < 2:
        return preview
    direct, gated = options
    relevant = {o["objective"] for o in options}
    prior = max(
        (
            run
            for run in runs
            if run["project"] == project
            and run["objective"] in relevant
            and run.get("ended")
            and not run.get("retry")
            and not run.get("followup")
            and run["status"] in ("failed", "verified")
        ),
        key=lambda r: r["ended"],
        default=None,
    )
    selected = direct
    reason = "Independent checks give you the requested signals without waiting for project context."
    if "release" in preview["topics"]:
        selected = gated
        reason = "Check the project's release evidence before interpreting QA or recovery status."
    if prior:
        memory = next((c for c in prior["checks"] if c["key"] == "memory"), None)
        if memory and (not memory["verified"] or memory["advice"]):
            selected = direct
            reason = "The last comparable inspection lacked verified sources. Independent checks can still collect other evidence."
    return {**preview, "recommended": selected["objective"], "rationale": reason}


def narrow(plan, keys):
    """Keep prerequisites when retrying a failed check or a reviewed issue."""
    wanted = set(keys)
    for step in reversed(plan["steps"]):
        if step["key"] in wanted:
            wanted.update(step.get("dependsOn", []))
    plan["steps"] = [s for s in plan["steps"] if s["key"] in wanted]
    if not plan["steps"]:
        raise HTTPException(409, "There are no outstanding checks.")
    if "memory" not in wanted:
        plan["query"] = ""
    return plan


def assessment(checks):
    missing = [c["key"] for c in checks if not c["verified"]]
    findings = [c["key"] for c in checks if c["verified"] and c["advice"]]
    # A missing prerequisite is more actionable than the steps it blocked.
    priority = [c["key"] for c in checks if c["key"] in missing and not c.get("blockedBy")] + findings
    return {
        "decision": "Insufficient evidence" if missing else "Review findings" if findings else "Checks satisfied",
        "next": [
            {"key": k, "name": CHECKS[k][0], "action": next(c["advice"] for c in checks if c["key"] == k)}
            for k in priority
        ],
        "limit": "Reports describe the observed state only. They do not establish root cause or authorize a change.",
    }
