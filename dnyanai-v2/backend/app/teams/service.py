"""One incremental collector shared by both Uvicorn listeners."""

from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from functools import lru_cache, partial
from pathlib import Path

from app.config import BackendConfig
from app.services.agents import AgentsService
from app.teams.catalog import load_catalog
from app.teams.labels import Labels
from app.teams.store import OfficeStore


def local_similarity(path: Path, catalog):
    """Optional offline model. Never look up or download a model on a cache miss."""
    if not (path / "model_optimized.onnx").is_file() or not (path / "tokenizer.json").is_file():
        raise ValueError("Missing local embedding model")
    import numpy as np
    from fastembed import TextEmbedding

    model = TextEmbedding(
        "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
        threads=1,
        local_files_only=True,
        specific_model_path=str(path),
    )
    ids = list(catalog)
    vectors = np.asarray(list(model.embed([catalog[k].responsibilities for k in ids])))
    vectors /= np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-8)

    @lru_cache(maxsize=1024)
    def score(words):
        vector = next(iter(model.embed([" ".join(words)])))
        ranks = vectors @ (vector / max(float(np.linalg.norm(vector)), 1e-8))
        winner = int(np.argmax(ranks))
        if len(ranks) > 1 and ranks[winner] - np.partition(ranks, -2)[-2] < 0.08:
            return None
        return ids[winner], min(float(ranks[winner]), 1.0)

    return score


def make_store(cfg: BackendConfig, agents: AgentsService | None = None):
    config = os.environ.get("DNYANADMIN_TEAM_CATALOG")
    catalog = load_catalog(Path(config) if config else None)
    days = int(os.environ.get("DNYANADMIN_TEAM_RETENTION_DAYS", "180"))
    if not 0 <= days <= 36500:
        raise ValueError("Invalid Team Office retention")
    path = os.environ.get("DNYANADMIN_TEAM_MODEL_DIR")
    semantic = local_similarity(Path(path), catalog) if path else None
    env = (agents or AgentsService(cfg.t3_db_path)).environment_id()
    wacli = getattr(cfg, "wacli_db_path", None) or os.environ.get("DNYANADMIN_WACLI_DB")
    labels = Labels(
        cfg.t3_db_path,
        cfg.state_dir / "workflows.sqlite",
        Path(wacli) if wacli else cfg.state_dir.parent / "wacli" / "wacli.db",
        cfg.bridge_state_path,
    )
    return OfficeStore(cfg.state_dir, catalog, retention_days=days, semantic=semantic, environment=env, labels=labels)


class OfficeService:
    def __init__(self, cfg, agents=None, collector=None):
        self.cfg = cfg
        self.agents = agents
        self.collector = collector
        self._lock = threading.RLock()
        self._store = None
        self._poller = None
        self._listeners = 0
        self._last = 0
        self._error = False
        self._last_result = None
        self._source_success = {}
        self.enabled = os.environ.get("DNYANADMIN_TEAM_OFFICE", "1").lower() not in ("0", "false", "off")

    @property
    def store(self):
        if not self.enabled:
            raise RuntimeError("Collection disabled")
        if self._store is None:
            with self._lock:
                if self._store is None:
                    self._store = make_store(self.cfg, self.agents)
        return self._store

    def sync(self, *, backfill=False):
        with self._lock:
            if self._last_result and not backfill and time.monotonic() - self._last < 0.65:
                return {**self._last_result, "changed": 0, "pruned": 0, "cached": True}
            if self.collector is None:
                from app.teams.sources import collect

                self.collector = partial(collect, self.cfg)
            result = self.store.sync(self.collector, backfill=backfill)
            self._source_success = {
                **self._source_success,
                **{name: result["syncedAt"] for name, status in result["sources"].items() if status == "ready"},
            }
            self._last_result = result
            self._last = time.monotonic()
            self._error = False
            return result

    def fresh(self, max_age: float = 30.0) -> bool:
        """Sync when the last collection is older than max_age seconds. Never raises."""
        if not self.enabled:
            return False
        try:
            if self._last_result is None or time.monotonic() - self._last > max_age:
                self.sync()
            return True
        except Exception as exc:
            if not self._error:
                logging.getLogger(__name__).warning("Team Office refresh failed (%s)", type(exc).__name__)
            self._error = True
            return False

    def read(self, method="page", **kwargs):
        if self._last_result is None:
            try:
                self.sync()
            except Exception:
                # A transient adapter outage must not hide retained history.
                self._error = True
        result = getattr(self.store, method)(**kwargs)
        result["sourceSuccess"] = self._source_success
        if self._error:
            result["syncFailed"] = True
            result["warnings"].append("Sync unavailable. Showing retained history.")
        return result

    async def _watch(self):
        while True:
            try:
                await asyncio.to_thread(self.sync)
            except Exception as exc:
                if not self._error:
                    logging.getLogger(__name__).warning("Team Office collection paused (%s)", type(exc).__name__)
                self._error = True
            await asyncio.sleep(5 if self._error else 1.0)

    def start(self):
        if self.enabled:
            self._listeners += 1
            if self._poller is None or self._poller.done():
                self._poller = asyncio.create_task(self._watch())

    async def stop(self):
        if self.enabled:
            self._listeners -= 1
            if not self._listeners and self._poller:
                task, self._poller = self._poller, None
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
