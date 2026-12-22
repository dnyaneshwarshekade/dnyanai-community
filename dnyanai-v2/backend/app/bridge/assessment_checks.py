"""Community assessments do not connect to private infrastructure."""
from dataclasses import dataclass


@dataclass(frozen=True)
class Findings:
    label: str = "Infrastructure diagnostics disabled"
    private: str = ""
    summary: str = ""
    scope: str = ""


async def diagnose(path, chat, text, *, trusted=False, enabled=(), dry_run=False):
    return Findings()
