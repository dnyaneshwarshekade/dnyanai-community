"""Single-owner advisory team. Model calls never retry or resume automatically."""

import asyncio
import json
import logging
from contextlib import contextmanager

from app.runners.text_only import generate_text
from app.services import engine_store as store
from app.services import team_review as team

logger = logging.getLogger(__name__)


@contextmanager
def current(st, review_id):
    with store.transaction(st.cfg.state_dir) as state:
        run = next((r for r in state["runs"] if team.active(r) and r["review"]["id"] == review_id), None)
        if run and (state["paused"] or not team.permitted(st, run)):
            team.stop(run, store.now(), "Permission or helper changed.", "failed")
            store.record(state, "review denied", "system", run["id"])
            run = None
        yield state, run


def claim(st):
    with store.transaction(st.cfg.state_dir) as state:
        for run in state["runs"]:
            review = run.get("review")
            if not review or review["status"] != "queued":
                continue
            if state["paused"] or not team.permitted(st, run):
                team.stop(run, store.now(), "Permission or helper changed.", "failed")
                store.record(state, "review denied", "system", run["id"])
                return None
            review["status"] = "analyzing"
            store.record(state, "review started", "system", run["id"])
            return review["id"]
    return None


async def consult(st, review_id, role):
    with current(st, review_id) as (_, run):
        if not run:
            return
        review = run["review"]
        provider, model = review["target"].split(" / ", 1)
        facts = team.packet(run)
        peers = review["roles"] if role == "coordinator" else {}
        if role == "coordinator":
            if set(peers) != {"evidence", "risk"}:
                raise ValueError("Missing reviewer")
            peers = {key: team.validate(vote, facts, {}) for key, vote in peers.items()}
        limit = min(40, (review["expires"] - store.now()) / 1000)
    async with asyncio.timeout(limit):
        text = await generate_text(
            st.cfg.t3_settings_path,
            st.cfg.config_dir,
            {"provider": provider, "model": model},
            team.prompt(role, facts, peers),
        )
    if not text or len(text) > 1024:
        raise ValueError("Invalid response")
    ranking = team.validate(json.loads(text.strip().removeprefix("```json").removesuffix("```").strip()), facts, peers)
    with current(st, review_id) as (state, run):
        if not run:
            return
        review = run["review"]
        review["roles"][role] = ranking
        store.record(state, f"{role} ranked checks", "system", run["id"])
        if role == "coordinator":
            review.update(status="ready", ended=store.now())
            run.pop("_reviewGrant", None)
        elif len(review["roles"]) == 2:
            review["status"] = "coordinating"


async def coordinate(st, review_id):
    async with asyncio.TaskGroup() as group:
        for role in ("evidence", "risk"):
            group.create_task(consult(st, review_id, role))
    await consult(st, review_id, "coordinator")


async def tick(st):
    if st.advisor_lock.locked():
        return
    async with st.advisor_lock:
        review_id = claim(st)
        if not review_id:
            return
        try:
            async with asyncio.TaskGroup() as group:
                task = group.create_task(coordinate(st, review_id))
                while not task.done():
                    await asyncio.wait([task], timeout=0.5)
                    if not task.done():
                        with current(st, review_id) as (_, run):
                            if not run:
                                task.cancel()
                                break
        except Exception:
            # Do not log or persist raw model output or provider exceptions.
            with current(st, review_id) as (state, run):
                if run:
                    team.stop(run, store.now(), "Incomplete or invalid AI review. No handoff created.", "failed")
                    store.record(state, "review failed", "system", run["id"])


async def monitor(st):
    path = st.cfg.state_dir / "inspections.sqlite"
    while True:
        try:
            if path.exists():
                await tick(st)
        except Exception:
            logger.warning("Could not advance team reviews.")
        await asyncio.sleep(1)
