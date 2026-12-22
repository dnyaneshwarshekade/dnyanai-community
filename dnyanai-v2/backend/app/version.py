"""Capture backend release identity once at process start."""
import json
from pathlib import Path

from pydantic import BaseModel, ConfigDict


class BuildInfo(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    version: str
    commit: str
    branch: str | None = None
    builtAt: str | None = None
    dirty: bool = False


def load_build() -> BuildInfo:
    stamp = Path(__file__).with_name("_build.json")
    if stamp.is_file():
        return BuildInfo(**json.loads(stamp.read_text()))
    root_version = Path(__file__).resolve().parents[3] / "VERSION"
    version = root_version.read_text().strip() if root_version.is_file() else "0.0.0"
    return BuildInfo(version=version, commit="dev")


BUILD = load_build()
