"""Multi-bind Uvicorn launcher for dnyanai-backend (loopback + DNYANADMIN_EXTRA_HOSTS)."""
from __future__ import annotations

import asyncio
import logging
import os
import socket
from pathlib import Path

import uvicorn

from app.config import admin_env, load_backend_config
from app.main import create_app


def _can_bind(host: str, port: int) -> bool:
    sock = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def resolve_listen_hosts(primary: str, extra_raw: str | None = None) -> list[str]:
    extras = [h.strip() for h in (extra_raw or admin_env("EXTRA_HOSTS", "")).split(",") if h.strip()]
    seen: list[str] = []
    for host in [primary, *extras]:
        if host not in seen:
            seen.append(host)
    return seen


async def serve_multi(
    *,
    config_path: str | Path | None = None,
    standalone_bridge: bool | None = None,
) -> None:
    cfg = load_backend_config(config_path)
    standalone = (
        standalone_bridge
        if standalone_bridge is not None
        else os.environ.get("DNYANAI_STANDALONE_BRIDGE", "").lower() in ("1", "true", "yes")
    )
    app = create_app(config=cfg, standalone_bridge=standalone)
    hosts = resolve_listen_hosts(cfg.host)
    bindable = [h for h in hosts if h == cfg.host or _can_bind(h, cfg.port)]
    servers = [
        uvicorn.Server(
            uvicorn.Config(
                app,
                host=h,
                port=cfg.port,
                log_level=os.environ.get("LOG_LEVEL", "info"),
                access_log=False,
            )
        )
        for h in bindable
    ]
    # Both listeners share one provider cache and one polling task.
    async def monitor_quotas():
        backend = app.state.backend
        while True:
            try:
                await backend.providers.quotas(backend.store.read(), force=True)
            except Exception:
                logging.getLogger(__name__).exception("Provider quota refresh failed")
            await asyncio.sleep(300)

    monitor = asyncio.create_task(monitor_quotas())
    try:
        await asyncio.gather(*(srv.serve() for srv in servers))
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)


def main() -> None:
    asyncio.run(serve_multi())


if __name__ == "__main__":
    main()
