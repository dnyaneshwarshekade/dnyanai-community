"""Short-lived approval for exactly one background inspection."""

import hmac
import json
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class Schedule(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    priority: Literal["normal", "high"] = "normal"
    delayMinutes: int = Field(default=0, ge=0, le=60)
    budgetSeconds: int = Field(default=60, ge=10, le=120)
    stepSeconds: int = Field(default=8, ge=1, le=15)
    maxAttempts: int = Field(default=2, ge=1, le=3)


def signature(st, run):
    cfg = st.store.read()
    scope = {k: run[k] for k in ("id", "project", "objective", "plan", "retry", "followup", "reference", "schedule")}
    # Bind approval to the configured resources without copying their details into storage.
    project = cfg["projects"].get(run["project"], {})
    scope["resources"] = [
        project.get("repos"),
        project.get("deployBranch"),
        (cfg.get("brain") or {}).get("url") or st.cfg.brain_url,
        st.cfg.bridge_url,
    ]
    return st.auth.sign("inspection-read-v1:" + json.dumps(scope, sort_keys=True))


def actor_allowed(st, actor):
    if actor != "token":
        prefix, _, login = actor.partition(":")
        if prefix != "github" or not login or login.lower() not in (st.auth.auth_cfg().get("allowedGithubUsers") or []):
            return False
    return True


def authorized(st, run):
    return actor_allowed(st, run["schedule"]["actor"]) and hmac.compare_digest(
        run.get("_approval", ""), signature(st, run)
    )
