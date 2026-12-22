"""Authenticated inspection controls for the five-engine dashboard."""

import asyncio

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from app.api.deps import BackendState, get_state, require_auth
from app.services import engine_store as store
from app.services import inspections, learning, plan_advisor, reasoning, team_review

router = APIRouter(dependencies=[Depends(require_auth)])


def public_run(run):
    value = {k: v for k, v in run.items() if not k.startswith("_")}
    if run.get("assessment") and (facts := team_review.packet(run)):
        value["reviewFacts"] = facts
    return value


def snapshot(st, response):
    response.headers["Cache-Control"] = "private, no-store"
    with store.transaction(st.cfg.state_dir) as state:
        projects = inspections.projects(st)
        return {
            **state,
            "learning": learning.dashboard(st, state, store.now(), projects),
            "runs": [public_run(run) for run in state["runs"]],
            "baselines": [
                {
                    "id": b["id"],
                    "project": b["project"],
                    "objective": b["objective"],
                    "title": b.get("title"),
                    "at": b["at"],
                    "flagged": [inspections.CHECKS[k][0] for k, v in b["checks"].items() if v["attention"]],
                }
                for b in state["baselines"]
            ],
            "projects": projects,
            "objectives": {key: inspections.plan_for(key) for key in inspections.OBJECTIVES},
            "budget": inspections.BUDGET,
            "advisor": plan_advisor.profile(st),
        }


@router.get("/api/engines")
async def dashboard(response: Response, st: BackendState = Depends(get_state)):
    return snapshot(st, response)


@router.post("/api/engines/reason")
async def reason(goal: reasoning.Goal, response: Response, st: BackendState = Depends(get_state)):
    response.headers["Cache-Control"] = "private, no-store"
    preview = reasoning.analyze(goal, inspections.projects(st))
    with store.transaction(st.cfg.state_dir) as state:
        return reasoning.recommend(preview, goal.project, state["runs"])


@router.post("/api/engines/advice")
async def advice(
    body: plan_advisor.AdviceRequest, request: Request, response: Response, st: BackendState = Depends(get_state)
):
    response.headers["Cache-Control"] = "private, no-store"
    if st.advisor_lock.locked():
        raise HTTPException(409, "Another draft is in progress.")
    async with st.advisor_lock:
        with store.transaction(st.cfg.state_dir) as state:
            store.require(not state["paused"], "Planning is paused.")
            plan_advisor.permit(st, body)
            st.auth.audit(request, "engines.advice", {"project": body.project, "target": body.target})
        result = await plan_advisor.draft(st, body)
        with store.transaction(st.cfg.state_dir) as state:
            store.require(not state["paused"], "Planning is paused.")
        return result


@router.post("/api/engines")
async def command(
    cmd: store.Command,
    request: Request,
    response: Response,
    st: BackendState = Depends(get_state),
    actor: str = Depends(require_auth),
):
    with store.transaction(st.cfg.state_dir) as state:
        run = store.apply(state, cmd, actor, inspections.projects(st), st)
        st.auth.audit(request, "engines." + cmd.action, {"id": state["events"][0]["id"]})
    if run:

        def active():
            with store.transaction(st.cfg.state_dir) as current:
                return (
                    not current["paused"]
                    and any(r["id"] == run["id"] and r["status"] == "running" for r in current["runs"])
                    and run["project"] in inspections.projects(st)
                )

        checks = []
        error = ""
        try:
            checks = await inspections.execute(st, run, active)
        except TimeoutError:
            error = "inspection timed out"
        except asyncio.CancelledError:
            error = "request interrupted"
            raise
        except Exception:
            # Provider exceptions can contain private payloads.
            error = "inspection interrupted"
        finally:
            with store.transaction(st.cfg.state_dir) as state:
                store.finish(state, run["id"], checks, inspections.projects(st), error, st)
    return snapshot(st, response)
