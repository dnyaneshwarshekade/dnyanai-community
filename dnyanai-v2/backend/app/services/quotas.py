"""Read provider usage without running a model."""

import asyncio
import hashlib
import json
import os
import platform
import time
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import httpx

from app.config import install_dir


def read(path):
    try:
        obj = json.loads(path.read_text())
        return obj if isinstance(obj, dict) else {}
    except (OSError, ValueError):
        return {}


async def codex(client, directory):
    tokens = read(directory / "auth.json")["tokens"]
    headers = {"Authorization": "Bearer " + tokens["access_token"]}
    if tokens.get("account_id"):
        headers["ChatGPT-Account-Id"] = tokens["account_id"]
    response = await client.get("https://chatgpt.com/backend-api/wham/usage", headers=headers)
    raw = response.raise_for_status().json()
    windows = []
    limits = raw.get("rate_limit") or {}
    for key in ("primary_window", "secondary_window"):
        window = limits.get(key) or {}
        if window.get("used_percent") is None:
            continue
        seconds = window.get("limit_window_seconds")
        label = {18000: "5-hour session", 604800: "Weekly"}.get(seconds, key.replace("_", " ").title())
        reset = window.get("reset_at")
        used = float(window["used_percent"])
        if not 0 <= used <= 100:
            raise ValueError
        windows.append(
            dict(
                key=key,
                label=label,
                usedPct=used,
                resetsAt=datetime.fromtimestamp(reset, UTC).isoformat() if reset else None,
            )
        )
    if not windows:
        raise ValueError
    return dict(kind="codex", plan=raw.get("plan_type"), windows=windows)


async def claude(client, home):
    data = read(home / ".claude/.credentials.json")["claudeAiOauth"]
    r = await client.get(
        "https://api.anthropic.com/api/oauth/usage",
        headers={"authorization": "Bearer " + data["accessToken"], "anthropic-beta": "oauth-2025-04-20"},
    )
    raw = r.raise_for_status().json()
    windows = []
    for key, label in (
        ("five_hour", "5-hour session"),
        ("seven_day", "Weekly (all models)"),
        ("seven_day_opus", "Weekly Opus"),
        ("seven_day_sonnet", "Weekly Sonnet"),
    ):
        w = raw.get(key) or {}
        if w.get("utilization") is not None:
            windows.append(
                dict(
                    key=key,
                    label=label,
                    usedPct=float(w.get("utilization_precise") or w["utilization"]),
                    resetsAt=w.get("resets_at"),
                    locked=w.get("locked_reason"),
                )
            )
    if not windows:
        raise ValueError
    return dict(
        kind="claude",
        windows=windows,
        plan=" · ".join(filter(None, [data.get("subscriptionType"), data.get("rateLimitTier")])),
    )


def antigravity_binary(tools):
    arch = {"aarch64": "arm64", "x86_64": "x64"}.get(platform.machine())
    return max(
        (tools / f"antigravity-acp/linux-{arch}/versions").glob("*/antigravity"),
        key=lambda p: p.stat().st_mtime,
        default=None,
    )


async def refresh_session(path, tools):
    """Ask the installed client to refresh an existing session without starting a conversation."""

    def fresh():
        expiry = read(path).get("token", {}).get("expiry")
        return expiry and datetime.fromisoformat(expiry).timestamp() > time.time() + 60

    if fresh():
        return
    binary = antigravity_binary(tools)
    if not binary:
        return
    home = path.parent.parent
    proc = await asyncio.create_subprocess_exec(
        str(binary),
        "acp",
        "--gemini-dir",
        str(home),
        "--app-data-dir",
        "antigravity-acp",
        cwd=home,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
        env={
            "HOME": str(Path.home()),
            "PATH": os.environ["PATH"],
            "GEMINI_HOME": str(home),
            "AGY_ACP_FORCE_FILE_STORAGE": "1",
            "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
            "BROWSER": "/bin/false",
            "SSH_CONNECTION": "127.0.0.1 0 127.0.0.1 0",
        },
    )
    try:
        for index, (method, params) in enumerate(
            [
                ("initialize", {"protocolVersion": 1, "clientCapabilities": {}}),
                ("authenticate", {"methodId": "oauth-personal"}),
            ],
            1,
        ):
            proc.stdin.write((json.dumps(dict(jsonrpc="2.0", id=index, method=method, params=params)) + "\n").encode())
        await proc.stdin.drain()
        for _ in range(40):
            if fresh() or proc.returncode is not None:
                break
            await asyncio.sleep(0.25)
    finally:
        if proc.returncode is None:
            proc.kill()
        await proc.wait()


async def gravity(client, root, name, models):
    path = (
        root
        / "providers/antigravity"
        / hashlib.sha256(name.encode()).hexdigest()
        / "antigravity-acp/antigravity-oauth-token"
    )
    current = read(path)["token"]
    if current.get("access_token") and current.get("expiry"):
        await refresh_session(path, root.parent / "tools")
    token = read(path)["token"]["access_token"]

    async def request(method, body):
        r = await client.post(
            "https://daily-cloudcode-pa.googleapis.com/v1internal:" + method,
            headers={"authorization": "Bearer " + token, "user-agent": "antigravity"},
            json=body,
        )
        return r.raise_for_status().json()

    info = await request("loadCodeAssist", {"metadata": {"ideType": "ANTIGRAVITY"}})
    project = info.get("cloudaicompanionProject")
    data = await request("fetchAvailableModels", {"project": project} if project else {})
    grouped = {}
    for slug, v in data["models"].items():
        q = v.get("quotaInfo") or {}
        if slug.startswith("tab_") or slug.endswith("-disabled") or not q:
            continue
        reset = q.get("resetTime")
        pct = q.get("remainingFraction")
        if pct is None and not reset:
            continue
        left = round(100 * float(pct or 0), 1)
        grouped.setdefault((left, reset), dict(remainingPct=left, resetsAt=reset, models=[]))["models"].append(slug)
    pools = sorted(grouped.values(), key=lambda p: -len(p["models"]))
    main = next((p for p in pools if any(m in slug for m in models for slug in p["models"])), pools[0])
    tier = info.get("paidTier") or info.get("currentTier") or {}
    return dict(
        kind="antigravity",
        pools=pools,
        plan=tier.get("name") or tier.get("id"),
        windows=[
            dict(
                key="pool", label="Model quota", usedPct=round(100 - main["remainingPct"], 1), resetsAt=main["resetsAt"]
            )
        ],
    )


async def free_usage(client, home, instance):
    data = read(Path(os.environ.get("FREELLM_CONFIG_PATH", install_dir(home / ".config", "dnyanai", "wa-t3-bridge") / "freellmapi.json")))
    env = {x["name"]: x.get("value") for x in instance.get("environment") or []}
    url = (
        str(data.get("baseUrl") or env.get("ANTHROPIC_BASE_URL") or "http://127.0.0.1:3001")
        .rstrip("/")
        .removesuffix("/v1")
    )
    parsed = urlsplit(url)
    if parsed.scheme != "https" and parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError
    token = data.get("apiKey") or env["ANTHROPIC_AUTH_TOKEN"]
    r = await client.get(url + "/v1/usage", headers={"authorization": "Bearer " + token})
    usage = r.raise_for_status().json()
    count = int(usage["tokens"])
    cap = sum(int(k.get("tokenCap") or 0) for k in usage.get("byKey", []) if k.get("enabled"))
    windows = (
        [
            dict(
                key="monthly",
                label="Monthly tokens",
                usedPct=count * 100 / cap,
                used=count,
                limit=cap,
                remaining=max(0, cap - count),
                resetsAt=usage.get("resetsAt"),
            )
        ]
        if cap
        else []
    )
    return dict(
        kind="freellmapi",
        windows=windows,
        plan="Monthly usage",
        freellm=dict(
            tokensUsed=count,
            tokensLimit=cap or None,
            tokensRemaining=max(0, cap - count) if cap else None,
            requests=usage.get("requests"),
            month=usage.get("month"),
            resetsAt=usage.get("resetsAt"),
            providers=[],
        ),
    )


async def probe(root, cfg, previous, *, home=None, transport=None):
    settings = read(root / "settings.json").get("providerInstances") or {}
    home = home or Path.home()
    async with httpx.AsyncClient(timeout=4, transport=transport, trust_env=False) as client:

        async def one(name, call):
            try:
                result = await asyncio.wait_for(call, 18)
                return name, dict(**result, ok=True, at=int(time.time() * 1000))
            except (
                httpx.HTTPError,
                OSError,
                TimeoutError,
                ValueError,
                TypeError,
                KeyError,
                IndexError,
                AttributeError,
            ) as exc:
                return name, {
                    "at": 0,
                    "windows": [],
                    **(previous.get(name) or {}),
                    "ok": False,
                    "stale": True,
                    "error": f"Usage request returned HTTP {exc.response.status_code}"
                    if isinstance(exc, httpx.HTTPStatusError)
                    else "Provider usage unavailable",
                }

        jobs = [one("claudeAgent", claude(client, home))]
        for name, instance in settings.items():
            if instance.get("enabled") is False:
                continue
            if instance.get("driver") == "codex":
                config = instance.get("config") or {}
                directory = config.get("shadowHomePath") or config.get("homePath")
                jobs.append(one(name, codex(client, Path(directory).expanduser() if directory else home / ".codex")))
            elif instance.get("driver") == "antigravity":
                br = cfg.get("brain") if isinstance(cfg.get("brain"), dict) else {}
                choices = [
                    cfg,
                    cfg.get("qa"),
                    cfg.get("helper"),
                    br.get("read"),
                    br.get("learn"),
                    br.get("qa"),
                    *(cfg.get("projects") or {}).values(),
                    *(cfg.get("fallbacks") or []),
                    *(br.get("readFallbacks") or []),
                    *(br.get("learnFallbacks") or []),
                    *(br.get("qaFallbacks") or []),
                ]
                models = [
                    s["model"] for s in choices if isinstance(s, dict) and s.get("provider") == name and s.get("model")
                ]
                jobs.append(one(name, gravity(client, root, name, models)))
            elif name == "freellmapi":
                jobs.append(one(name, free_usage(client, home, instance)))
        results = dict(await asyncio.gather(*jobs))
    for name, instance in settings.items():
        if instance.get("enabled") is False:
            continue
        if (
            name not in results
            and instance.get("driver") == "claudeAgent"
            and not instance.get("environment")
            and not (instance.get("config") or {}).get("homePath")
        ):
            results[name] = {**results["claudeAgent"], "sharedWith": "claudeAgent"}
        if name in results:
            results[name]["displayName"] = instance.get("displayName") or name
    return {
        "at": max(v["at"] or 0 for v in results.values()),
        "stale": any(not v["ok"] for v in results.values()),
        "providers": results,
    }
