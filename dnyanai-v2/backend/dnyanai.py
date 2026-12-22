"""Small public API for validating and preparing a local DnyanAI configuration."""
import secrets
from pathlib import Path

from app.config import mask_config, validate_config

__all__ = ["create_config", "mask_config", "validate_config"]


def create_config(workspace: str | Path) -> dict:
    """Return a fresh local configuration without creating any files.

    Treat the return value as private. It includes a random webhook secret.
    """
    return {
        "webhookSecret": secrets.token_urlsafe(32), "triggerWords": ["dnyan"],
        "defaultProject": "local", "projects": {"local": {"path": str(Path(workspace).resolve())}},
        "timeZone": "UTC", "maxConcurrent": 1, "allowedSenders": [], "roles": {},
        "defaultRole": "ask", "dmNoTrigger": False, "planFirstForDev": True,
        "brain": {"mode": "off"}, "autopilot": {"enabled": False},
    }
