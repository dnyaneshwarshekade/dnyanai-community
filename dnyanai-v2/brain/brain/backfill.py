"""Explicit opt-in, resumable, local Redis passage build. Does not change the active index."""

import argparse
import asyncio
import os
from urllib.parse import urlsplit

import redis.asyncio as redis

from .config import load_config
from .embeddings import FastEmbedder
from .passages import Passages, PassageSplitter


async def prepare(client, model, dim):
    await model.embed(["readiness"])
    if dim != model.dim:
        raise ValueError("configured embedding dimensions differ from probe")
    passages = Passages(client, model, PassageSplitter(model._model.model.tokenizer))
    await passages.ensure()
    return passages


async def main(percent):
    cfg = load_config()
    if urlsplit(cfg.redis_url).hostname not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("local Redis required")
    async with redis.Redis.from_url(cfg.redis_url) as r:
        model = FastEmbedder(cfg.embed_model, threads=1)
        passages = await prepare(r, model, cfg.dim)
        async with r.lock("brain:passage-build", timeout=86400, blocking_timeout=1):
            print(await passages.rebuild(percent))


if __name__ == "__main__":
    os.environ["HF_HUB_OFFLINE"] = "1"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--percent", required=True, type=int, choices=(10, 100))
    asyncio.run(main(parser.parse_args().percent))
