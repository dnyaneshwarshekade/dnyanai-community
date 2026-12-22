"""In-process CPU embedding service replacing the separate :8796 HTTP sidecar."""
from __future__ import annotations

import asyncio
import threading
from typing import Protocol

import numpy as np

from .security import sanitize_utf8

MAX_TEXTS = 64
MAX_CHARS = 4000


class EmbedderProtocol(Protocol):
    dim: int
    model_name: str

    async def embed(self, texts: list[str]) -> list[list[float]]: ...


def to_blob(vec: list[float] | np.ndarray) -> bytes:
    return np.asarray(vec, dtype=np.float32).tobytes()


def from_blob(blob: bytes | bytearray | memoryview) -> np.ndarray:
    return np.frombuffer(blob, dtype=np.float32).copy()


class FastEmbedder:
    """Thread-safe singleton wrapper around fastembed.TextEmbedding."""

    def __init__(
        self,
        model_name: str = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
        threads: int = 2,
        dim: int = 384,
    ) -> None:
        self.model_name = model_name
        self.threads = threads
        self.dim = dim
        self._model = None
        self._lock = threading.Lock()

    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        with self._lock:
            if self._model is not None:
                return
            from fastembed import TextEmbedding

            model = TextEmbedding(self.model_name, threads=self.threads)
            probe = next(iter(model.embed(["dim probe"])))
            self.dim = len(probe)
            self._model = model

    def embed_sync(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        self._ensure_loaded()
        out: list[list[float]] = []
        for i in range(0, len(texts), 32):
            batch = [sanitize_utf8(t, MAX_CHARS) for t in texts[i : i + 32]]
            with self._lock:
                vecs = [v.tolist() for v in self._model.embed(batch)]
            out.extend(vecs)
        return out

    async def embed(self, texts: list[str]) -> list[list[float]]:
        return await asyncio.to_thread(self.embed_sync, texts)
