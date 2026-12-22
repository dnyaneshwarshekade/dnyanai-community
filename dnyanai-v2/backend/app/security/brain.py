"""Shared credential for loopback Brain requests. Never forward it to remote URLs."""

import os
from pathlib import Path
from urllib.parse import urlsplit


def brain_headers(base: str) -> dict[str, str]:
    path = Path(os.getenv("BRAIN_TOKEN_FILE", str(Path.home() / ".config/dnyanbrain/internal.token")))
    if not path.is_file():
        return {}
    if urlsplit(base).hostname not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("Brain credential requires a loopback URL")
    return {"X-Brain-Token": path.read_text().strip()}
