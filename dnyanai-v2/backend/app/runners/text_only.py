"""Restricted text generation for T3 provider profiles. Routing belongs to the task graph."""

import asyncio
import hashlib
import json
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from app.channels.presentation import readable
from app.security.redact import redact, strip_t3_links
from app.services.quotas import antigravity_binary


async def generate_text(settings_path, config_dir, cand, prompt):
    """Use the selected T3 profile in a fresh, non-interactive process.

    't3 thread start' has no no-tools switch. Never send untrusted input to
    a workspace agent, even if the prompt says read-only.
    """
    provider = cand["provider"]
    instances = json.loads(settings_path.read_text()).get("providerInstances", {})
    instance = instances.get(provider, {})
    driver = instance.get("driver", provider)
    if instance.get("enabled") is False:
        return None
    config = instance.get("config") or {}
    env = {"HOME": str(Path.home()), "PATH": os.environ["PATH"]}
    options = dict(o.split("=", 1) for o in cand.get("options", []) if "=" in o)
    if driver == "antigravity":
        return await antigravity(settings_path.parent, provider, cand["model"], options, prompt)
    if driver == "codex":
        home = config.get("shadowHomePath") or config.get("homePath")
        if provider != "codex" and not home:
            return None
        if home:
            env["CODEX_HOME"] = home
        args = [
            "codex",
            "exec",
            "--model",
            cand["model"],
            "--ephemeral",
            "--skip-git-repo-check",
            "--ignore-user-config",
            "-s",
            "read-only",
            "-c",
            'web_search="disabled"',
            "-c",
            "project_doc_max_bytes=0",
        ]
        for feature in (
            "shell_tool",
            "unified_exec",
            "apps",
            "plugins",
            "hooks",
            "multi_agent",
            "view_image",
            "image_generation",
            "computer_use",
            "browser_use",
            "goals",
        ):
            args.extend(["--disable", feature])
        if "reasoningEffort" in options:
            args.extend(["-c", "model_reasoning_effort=" + json.dumps(options["reasoningEffort"])])
        args.append("-")
    elif driver == "claudeAgent" and provider in ("claudeAgent", "freellmapi"):
        if provider == "freellmapi":
            # T3 redacts this profile's auth token in its settings export.
            gateway = json.loads((config_dir / "freellmapi.json").read_text())
            base = gateway["baseUrl"]
            profile = {e["name"]: e["value"] for e in instance.get("environment", [])}
            if base != profile.get("ANTHROPIC_BASE_URL") or urlsplit(base).hostname not in (
                "localhost",
                "127.0.0.1",
                "::1",
            ):
                return None
            env.update(ANTHROPIC_BASE_URL=base, ANTHROPIC_AUTH_TOKEN=gateway["apiKey"])
        if config.get("homePath"):
            env["CLAUDE_CONFIG_DIR"] = config["homePath"]
        args = [
            "claude",
            "-p",
            "--model",
            cand["model"],
            "--tools",
            "",
            "--strict-mcp-config",
            "--safe-mode",
            "--disable-slash-commands",
            "--permission-mode",
            "dontAsk",
            "--no-session-persistence",
            "--output-format",
            "json",
        ]
        if "effort" in options:
            args.extend(["--effort", options["effort"]])
    else:
        return None
    with tempfile.TemporaryDirectory() as cwd:
        proc = await asyncio.create_subprocess_exec(
            *args,
            cwd=cwd,
            env=env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            out, _ = await proc.communicate(prompt.encode())
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
    if proc.returncode:
        return None
    reply = out.decode().strip()
    if driver == "claudeAgent":
        data = json.loads(reply)
        reply = "" if data.get("is_error") else data.get("result")
    return reply.strip() if isinstance(reply, str) else None


async def antigravity(root, provider, model, options, prompt):
    """ACP client. Accept only text deltas, never grant permission or implement a tool."""
    binary = antigravity_binary(root.parent / "tools")
    token = (
        root
        / "providers/antigravity"
        / hashlib.sha256(provider.encode()).hexdigest()
        / "antigravity-acp/antigravity-oauth-token"
    )
    if not binary or not token.is_file():
        return None
    with tempfile.TemporaryDirectory() as home:
        # No workspace, hooks, MCP configuration or retained conversation.
        cwd = Path(home) / "work"
        cwd.mkdir()
        profile = Path(home) / "antigravity-acp"
        profile.mkdir()
        (profile / token.name).symlink_to(token)
        proc = await asyncio.create_subprocess_exec(
            binary,
            "acp",
            "--gemini-dir",
            home,
            "--app-data-dir",
            profile.name,
            "--include-default-customizations=false",
            "--disable-telemetry",
            env=dict(
                HOME=home,
                PATH=os.environ["PATH"],
                GEMINI_HOME=home,
                AGY_ACP_FORCE_FILE_STORAGE="1",
                AGY_CLI_DISABLE_AUTO_UPDATE="true",
                BROWSER="/bin/false",
                SSH_CONNECTION="127.0.0.1 0 127.0.0.1 0",
            ),
            cwd=cwd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        chunks = []
        seq = 0

        async def request(method, **params):
            nonlocal seq
            seq += 1
            msg = dict(jsonrpc="2.0", id=seq, method=method, params=params)
            proc.stdin.write((json.dumps(msg) + "\n").encode())
            await proc.stdin.drain()
            async for line in proc.stdout:
                event = json.loads(line)
                if "id" in event:
                    if "method" in event or event["id"] != seq or "error" in event:
                        raise ValueError("ACP request denied or failed")
                    return event["result"]
                if event.get("method") == "session/update":
                    update = event["params"]["update"]
                    kind = update["sessionUpdate"]
                    if kind.startswith("tool_call"):
                        raise ValueError("Tools disabled")
                    if kind == "agent_message_chunk" and method == "session/prompt":
                        chunks.append(update["content"]["text"])
            raise ValueError("ACP disconnected")

        try:
            # Route file and terminal operations to this client so they fail closed.
            await request(
                "initialize",
                protocolVersion=1,
                clientCapabilities=dict(fs=dict(readTextFile=True, writeTextFile=True), terminal=True),
            )
            await request("authenticate", methodId="oauth-personal")
            session = await request("session/new", cwd=str(cwd), mcpServers=[])
            sid = session["sessionId"]
            for key in ("model", "thought_level"):
                value = model if key == "model" else options.get(key)
                if value:
                    await request("session/set_config_option", sessionId=sid, configId=key, value=value)
            result = await request("session/prompt", sessionId=sid, prompt=[dict(type="text", text=prompt)])
            return "".join(chunks).strip() if result["stopReason"] == "end_turn" else None
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()


def safe_assessment(reply):
    """Validate before choosing a winner so a refused answer can fail over."""
    text = strip_t3_links(readable(str(reply or "")[:3000]))
    if (
        not text.strip()
        or redact(text) != text
        or re.search(r"https?://|\b(?:sudo|ssh|kubectl|rm -|curl|systemctl)\b", text, re.I)
    ):
        return ""
    return "\n".join(line.strip() for line in text.splitlines() if line.strip())[:1750]
