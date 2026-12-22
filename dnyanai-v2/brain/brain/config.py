"""Configuration loader for dnyanai-brain (compatible with ~/.config/dnyanbrain/)."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


def bridge_dir(parent: Path, name: str) -> Path:
    legacy = parent / "wa-t3-bridge"
    current = parent / name
    return legacy if not current.exists() and legacy.exists() else current


@dataclass
class ExtractConfig:
    enabled: bool = False
    provider: str = "claudeAgent"
    model: str = "claude-haiku-5-5"
    options: list[str] = field(default_factory=list)
    fallbacks: list[dict[str, Any]] = field(default_factory=list)
    per_run: int = 5
    idle_minutes: int = 15
    projects: list[str] = field(default_factory=lambda: [])
    work_dir: Path = field(default_factory=lambda: Path.home() / ".local" / "state" / "dnyanbrain")


@dataclass
class NightConfig:
    enabled: bool = False
    at: str = "01:30"
    provider: str = "claudeAgent"
    model: str = "claude-haiku-5-5"
    options: list[str] = field(default_factory=list)
    fallbacks: list[dict[str, Any]] = field(default_factory=list)
    first_days: int = 3
    min_messages: int = 3
    similar: float = 0.6
    max_checks: int = 60
    max_profiles: int = 24
    max_threads: int = 40


@dataclass
class QAConfig:
    enabled: bool = True
    private_projects: list[str] = field(default_factory=lambda: ["local"])
    private_provider: str = "claudeAgent"
    private_model: str = "claude-haiku-4-5-20251001"
    private_options: list[str] = field(default_factory=list)
    public_provider: str = "claudeAgent"
    public_model: str = "claude-haiku-4-5-20251001"
    public_options: list[str] = field(default_factory=list)
    fallbacks: list[dict[str, Any]] = field(default_factory=list)
    freellm_url: str = "http://127.0.0.1:8790/v1/chat/completions"
    semantic_cache_threshold: float = 0.94
    semantic_cache_ttl_s: int = 1800
    max_context_tokens: int = 380


@dataclass
class BrainConfig:
    host: str = "127.0.0.1"
    port: int = 8797
    mode: str = "inject"
    top_k: int = 5
    min_score: float = 0.45
    dim: int = 384
    embed_model: str = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
    embed_threads: int = 2
    rag_v2: bool = True
    rag_token_budget: int = 380
    map_topics: int = 12
    ingest_minutes: int = 15
    commit_days: int = 120
    chat_days: int = 60
    redis_url: str = "redis://127.0.0.1:6380"
    bridge_state: Path = field(default_factory=lambda: bridge_dir(Path.home() / ".local/state", "dnyanai-bridge") / "state.json")
    bridge_config: Path = field(default_factory=lambda: bridge_dir(Path.home() / ".config", "dnyanai") / "config.json")
    wacli_db: Path = field(default_factory=lambda: Path.home() / ".local" / "state" / "wacli" / "wacli.db")
    claude_projects: Path = field(default_factory=lambda: Path.home() / ".claude" / "projects")
    repos: dict[str, str] = field(default_factory=dict)
    t3_projects: list[str] = field(default_factory=lambda: [])
    chats: list[Any] = field(default_factory=list)
    extract: ExtractConfig = field(default_factory=ExtractConfig)
    night: NightConfig = field(default_factory=NightConfig)
    qa: QAConfig = field(default_factory=QAConfig)


def _read_redis_env(path: Path) -> dict[str, str]:
    if not path.is_file():
        return {}
    out: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def load_config(config_path: str | Path | None = None, redis_env_path: str | Path | None = None) -> BrainConfig:
    home = Path.home()
    cfg_file = Path(config_path or os.environ.get("BRAIN_CONFIG", home / ".config" / "dnyanbrain" / "config.json"))
    raw: dict[str, Any] = {}
    if cfg_file.is_file():
        raw = json.loads(cfg_file.read_text(encoding="utf-8"))

    env_file = Path(redis_env_path or os.environ.get("BRAIN_REDIS_ENV", home / ".config" / "dnyanbrain" / "redis.env"))
    redis_env = _read_redis_env(env_file)

    t3_projects = raw.get("t3Projects", [])
    ext_raw = raw.get("extract", {})
    extract = ExtractConfig(
        enabled=bool(ext_raw.get("enabled", False)),
        provider=str(ext_raw.get("provider", "claudeAgent")),
        model=str(ext_raw.get("model", "claude-haiku-5-5")),
        options=list(ext_raw.get("options") or []),
        fallbacks=list(ext_raw.get("fallbacks") or []),
        per_run=int(ext_raw.get("perRun", 5)),
        idle_minutes=int(ext_raw.get("idleMinutes", 15)),
        projects=list(ext_raw.get("projects", t3_projects)),
        work_dir=Path(ext_raw.get("workDir", home / ".local" / "state" / "dnyanbrain")),
    )

    night_raw = raw.get("night", {})
    night = NightConfig(
        enabled=bool(night_raw.get("enabled", False)),
        at=str(night_raw.get("at", "01:30")),
        provider=str(night_raw.get("provider", extract.provider)),
        model=str(night_raw.get("model", extract.model)),
        options=list(night_raw.get("options") if night_raw.get("options") is not None else extract.options),
        fallbacks=list(night_raw.get("fallbacks") if night_raw.get("fallbacks") is not None else extract.fallbacks),
        first_days=int(night_raw.get("firstDays", 3)),
        min_messages=int(night_raw.get("minMessages", 3)),
        similar=float(night_raw.get("similar", 0.6)),
        max_checks=int(night_raw.get("maxChecks", 60)),
        max_profiles=int(night_raw.get("maxProfiles", 24)),
        max_threads=int(night_raw.get("maxThreads", 40)),
    )

    qa_raw = raw.get("qa", {})
    qa = QAConfig(
        enabled=bool(qa_raw.get("enabled", True)),
        private_projects=list(qa_raw.get("privateProjects", ["local"])),
        private_provider=str(qa_raw.get("privateProvider", "claudeAgent")),
        private_model=str(qa_raw.get("privateModel", "claude-haiku-4-5-20251001")),
        private_options=list(qa_raw.get("privateOptions") or []),
        public_provider=str(qa_raw.get("publicProvider", night.provider)),
        public_model=str(qa_raw.get("publicModel", "claude-haiku-4-5-20251001")),
        public_options=list(qa_raw.get("publicOptions") or []),
        fallbacks=list(qa_raw.get("fallbacks") or []),
        freellm_url=str(qa_raw.get("freellmUrl", "http://127.0.0.1:8790/v1/chat/completions")),
        semantic_cache_threshold=float(qa_raw.get("semanticCacheThreshold", 0.94)),
        semantic_cache_ttl_s=int(qa_raw.get("semanticCacheTtlS", 1800)),
        max_context_tokens=int(qa_raw.get("maxContextTokens", raw.get("ragTokenBudget", 380))),
    )

    repos_default = {
        "wa-t3-bridge": str(bridge_dir(home / "apps", "dnyanai")),  # Existing memory namespace
    }

    return BrainConfig(
        host=os.environ.get("BRAIN_HOST", str(raw.get("host", "127.0.0.1"))),
        port=int(os.environ.get("BRAIN_PORT", raw.get("port", 8797))),
        mode=os.environ.get("BRAIN_MODE", str(raw.get("mode", "shadow"))),
        top_k=int(raw.get("topK", 5)),
        min_score=float(raw.get("minScore", 0.45)),
        dim=int(raw.get("dim", 384)),
        embed_model=os.environ.get("EMBED_MODEL", str(raw.get("embedModel", "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"))),
        embed_threads=int(os.environ.get("EMBED_THREADS", raw.get("embedThreads", 2))),
        rag_v2=bool(raw.get("ragV2", True)),
        rag_token_budget=int(raw.get("ragTokenBudget", 380)),
        map_topics=int(raw.get("mapTopics", 12)),
        ingest_minutes=int(raw.get("ingestMinutes", 15)),
        commit_days=int(raw.get("commitDays", 120)),
        chat_days=int(raw.get("chatDays", 60)),
        redis_url=os.environ.get("BRAIN_REDIS_URL") or redis_env.get("REDIS_URL") or "redis://127.0.0.1:6380",
        bridge_state=Path(raw.get("bridgeState", bridge_dir(home / ".local/state", "dnyanai-bridge") / "state.json")),
        bridge_config=Path(raw.get("bridgeConfig", bridge_dir(home / ".config", "dnyanai") / "config.json")),
        wacli_db=Path(raw.get("wacliDb", home / ".local" / "state" / "wacli" / "wacli.db")),
        claude_projects=Path(raw.get("claudeProjects", home / ".claude" / "projects")),
        repos=dict(raw.get("repos", repos_default)),
        t3_projects=list(t3_projects),
        chats=list(raw.get("chats", [])),
        extract=extract,
        night=night,
        qa=qa,
    )
