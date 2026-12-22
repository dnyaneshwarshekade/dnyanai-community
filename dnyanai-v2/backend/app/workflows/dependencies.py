"""Dependency order and step checkpoints for restartable read-only workflows.

Call claim inside the same transaction as the workflow's decision and results.
The monotonically increasing attempt is a fencing token within a run and step.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class Attempt:
    run_id: str
    key: str
    number: int
    until: int

    def owns(self, progress, at):
        return (
            progress["status"] == "running"
            and progress["attempts"] == self.number
            and progress["leaseUntil"] == self.until
            and at < self.until
        )


def validate(steps, allowed):
    seen = set()
    for step in steps:
        key = step["key"]
        deps = step.get("dependsOn", [])
        if key not in allowed or key in seen or not isinstance(deps, list) or not set(deps) <= seen:
            raise ValueError("Invalid dependency order")
        seen.add(key)
    if not steps:
        raise ValueError("Missing steps")


def claim(run_id, key, progress, limits, at):
    until = min(at + 1000 * limits["stepSeconds"], limits["expires"])
    progress.update(status="running", attempts=progress["attempts"] + 1, started=at, leaseUntil=until)
    progress.pop("retryAt", None)
    return Attempt(run_id, key, progress["attempts"], until)


def retry(progress, limits, at, reason):
    progress.pop("leaseUntil", None)
    progress["lastError"] = reason
    next_try = at + 1000 * 2 ** (progress["attempts"] - 1)
    if progress["attempts"] >= limits["maxAttempts"] or next_try >= limits["expires"]:
        return False
    progress.update(status="retrying", retryAt=next_try)
    return True
