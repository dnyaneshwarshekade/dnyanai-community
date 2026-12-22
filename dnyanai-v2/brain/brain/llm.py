"""Multi-provider LLM execution, cooldowns, failover, and live routing for DnyanBrain."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any

import httpx

from .agent import record_usage
from .config import BrainConfig
from .security import redact

log = logging.getLogger("dnyanai.llm")

PROVIDER_ERROR_RE = re.compile(
    r"rate.?limit|quota|429|limit reached|credit balance|out of credits|resets? in|overloaded|"
    r"503|529|resource_exhausted|too many requests|usage limit|capacity",
    re.IGNORECASE,
)


def is_provider_error(msg: str) -> bool:
    return bool(PROVIDER_ERROR_RE.search(str(msg or "")))


def parse_quota_reset_ms(msg: str) -> int:
    if not is_provider_error(msg):
        return 0
    m_rel = re.search(
        r"(?:resets?|retry(?:\s+after)?|try\s+again)\s+in\s+(?:(\d+)\s*d\w*\s*)?(?:(\d+)\s*h\w*\s*)?(?:(\d+)\s*m\w*\s*)?(?:(\d+)\s*s\w*)?",
        msg,
        re.IGNORECASE,
    )
    if m_rel and any(m_rel.groups()):
        ms = (
            (int(m_rel.group(1) or 0) * 86400)
            + (int(m_rel.group(2) or 0) * 3600)
            + (int(m_rel.group(3) or 0) * 60)
            + int(m_rel.group(4) or 0)
        ) * 1000
        if ms > 0:
            return min(max(ms + 30_000, 60_000), 2 * 3600_000)
    is_acct = bool(re.search(r"rate.?limit|429|quota|limit reached|credit balance|out of credits|resets", msg, re.IGNORECASE))
    return 60 * 60_000 if is_acct else 3 * 60_000


def normalize_step(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    provider = str(raw.get("provider") or "").strip()
    model = str(raw.get("model") or "").strip()
    if not provider or not model:
        return None
    opts: list[str] = []
    for o in raw.get("options") or []:
        if isinstance(o, str) and o.strip():
            opts.append(o.strip())
        elif isinstance(o, dict) and o.get("id") is not None:
            opts.append(f"{o['id']}={o.get('value', '')}")
    return {"provider": provider, "model": model, "options": opts}


def make_chain(primary: dict[str, Any] | None, fallbacks: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    chain: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in [primary, *(fallbacks or [])]:
        s = normalize_step(item)
        if not s:
            continue
        key = f"{s['provider']}:{s['model']}:{','.join(s['options'])}"
        if key not in seen:
            seen.add(key)
            chain.append(s)
    return chain


def extract_json_object(text: str) -> dict[str, Any]:
    s = str(text or "").strip()
    if not s:
        raise ValueError("empty LLM output")
    clean = re.sub(r"^```(?:json)?\s*|\s*```$", "", s, flags=re.IGNORECASE).strip()
    try:
        parsed = json.loads(clean)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    start = clean.find("{")
    end = clean.rfind("}")
    if start >= 0 and end > start:
        parsed = json.loads(clean[start : end + 1])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError(f"invalid JSON output: {clean[:160]}")


def _read_json(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def resolve_brain_routes(cfg: BrainConfig, *, overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    """Resolve effective Read, Learn, and QA chains from wa-t3-bridge config overlaid on BrainConfig."""
    bcfg = _read_json(cfg.bridge_config)
    br = bcfg.get("brain") if isinstance(bcfg.get("brain"), dict) else {}

    if overrides is not None:
        br = overrides
    read_primary = normalize_step(br.get("read"))
    read_fbs = [s for f in (br.get("readFallbacks") or []) if (s := normalize_step(f))]
    if not read_primary:
        read_primary = normalize_step({
            "provider": cfg.night.provider,
            "model": cfg.night.model,
            "options": cfg.night.options,
        })
        if not read_fbs:
            read_fbs = [s for f in cfg.night.fallbacks if (s := normalize_step(f))]

    learn_raw = normalize_step(br.get("learn"))
    learn_fbs = [s for f in (br.get("learnFallbacks") or []) if (s := normalize_step(f))]
    if learn_raw:
        learn_primary = learn_raw
        learn_inherited = False
    elif br.get("read"):
        learn_primary = dict(read_primary) if read_primary else None
        learn_fbs = list(read_fbs)
        learn_inherited = True
    else:
        learn_primary = normalize_step({
            "provider": cfg.extract.provider,
            "model": cfg.extract.model,
            "options": cfg.extract.options,
        })
        if not learn_fbs:
            learn_fbs = [s for f in cfg.extract.fallbacks if (s := normalize_step(f))]
        learn_inherited = False

    qa_raw = normalize_step(br.get("qa"))
    qa_fbs = [s for f in (br.get("qaFallbacks") or []) if (s := normalize_step(f))]
    if qa_raw:
        qa_primary = qa_raw
        qa_inherited = False
    elif br.get("read"):
        qa_primary = dict(read_primary) if read_primary else None
        qa_fbs = list(read_fbs)
        qa_inherited = True
    else:
        qa_primary = normalize_step({
            "provider": cfg.qa.public_provider,
            "model": cfg.qa.public_model,
            "options": cfg.qa.public_options,
        })
        if not qa_fbs:
            qa_fbs = [s for f in cfg.qa.fallbacks if (s := normalize_step(f))]
        qa_inherited = False

    helper_proj = (bcfg.get("helper") or {}).get("project") if isinstance(bcfg.get("helper"), dict) else None
    project_path = str(
        helper_proj
        or (cfg.t3_projects[0] if cfg.t3_projects else "")
        or (Path.home() / "apps")
    )

    return {
        "read": {
            "primary": read_primary,
            "fallbacks": read_fbs,
            "chain": make_chain(read_primary, read_fbs),
            "inherited": False,
        },
        "learn": {
            "primary": learn_primary,
            "fallbacks": learn_fbs,
            "chain": make_chain(learn_primary, learn_fbs),
            "inherited": learn_inherited,
        },
        "qa": {
            "primary": qa_primary,
            "fallbacks": qa_fbs,
            "chain": make_chain(qa_primary, qa_fbs),
            "inherited": qa_inherited,
        },
        "projectPath": project_path,
    }


def _freellm_settings(bridge_config_path: Path) -> tuple[str, str] | None:
    cfg_dir = bridge_config_path.parent
    fl_path = Path(os.environ.get("FREELLM_CONFIG_PATH", cfg_dir / "freellmapi.json"))
    data = _read_json(fl_path)
    base = str(data.get("baseUrl") or "").strip().rstrip("/")
    key = str(data.get("apiKey") or "").strip()
    if base and key:
        return base, key
    return None


class BrainLLMRunner:
    """Executes Brain Read/Learn/QA requests across any T3 provider with cooldowns & failover."""

    def __init__(self, cfg: BrainConfig, *, exec_fn: Any = None) -> None:
        self.cfg = cfg
        self._exec_fn = exec_fn
        self.cooldowns: dict[str, dict[str, Any]] = {}
        self.last_used: dict[str, dict[str, Any]] = {}

    def reload_config(self, cfg: BrainConfig) -> None:
        self.cfg = cfg

    def active_cooldowns(self) -> dict[str, dict[str, Any]]:
        now = time.time() * 1000.0
        return {k: v for k, v in self.cooldowns.items() if float(v.get("until") or 0) > now}

    def mark_cooldown(self, provider: str, err_text: str) -> None:
        ms = parse_quota_reset_ms(err_text) or 180_000
        self.cooldowns[provider] = {
            "until": int(time.time() * 1000) + ms,
            "reason": redact(err_text)[:140],
        }

    def summary(self) -> dict[str, Any]:
        routes = resolve_brain_routes(self.cfg)
        return {
            "read": {k: routes["read"][k] for k in ("primary", "fallbacks", "inherited")},
            "learn": {k: routes["learn"][k] for k in ("primary", "fallbacks", "inherited")},
            "qa": {k: routes["qa"][k] for k in ("primary", "fallbacks", "inherited")},
            "cooldowns": self.active_cooldowns(),
            "lastUsed": self.last_used,
        }

    async def _try_freellm_http(
        self,
        *,
        model: str,
        system: str,
        prompt: str,
        schema: dict[str, Any] | None,
        timeout_s: float,
    ) -> dict[str, Any] | str | None:
        creds = _freellm_settings(self.cfg.bridge_config)
        if not creds:
            return None
        base, api_key = creds
        user_msg = prompt
        if schema:
            user_msg = (
                f"{prompt}\n\nReturn ONLY a valid JSON object matching this JSON Schema:\n"
                f"{json.dumps(schema)}"
            )
        payload: dict[str, Any] = {
            "model": model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user_msg},
            ],
            "max_tokens": 1800 if schema else 400,
        }
        if schema:
            payload["response_format"] = {"type": "json_object"}
        async with httpx.AsyncClient(timeout=min(timeout_s, 45.0), trust_env=False) as client:
            resp = await client.post(
                f"{base}/v1/chat/completions",
                headers={"Authorization": f"Bearer {api_key}"},
                json=payload,
            )
        if resp.status_code in (429, 503, 529):
            raise RuntimeError(f"freellmapi HTTP {resp.status_code}: {resp.text[:200]}")
        if resp.status_code != 200:
            return None
        data = resp.json()
        record_usage(data)
        txt = ((data.get("choices") or [{}])[0].get("message") or {}).get("content")
        if not txt or not str(txt).strip():
            return None
        if schema:
            try:
                return extract_json_object(str(txt))
            except Exception:
                return None
        return str(txt).strip()

    async def _exec_t3(
        self,
        *,
        role: str,
        step: dict[str, Any],
        prompt: str,
        system: str,
        schema: dict[str, Any] | None,
        project_path: str,
        timeout_s: float,
    ) -> dict[str, Any] | str:
        provider = step["provider"]
        model = step["model"]
        options = step.get("options") or []

        if provider == "freellmapi" and not options:
            fast = await self._try_freellm_http(
                model=model,
                system=system,
                prompt=prompt,
                schema=schema,
                timeout_s=timeout_s,
            )
            if fast is not None:
                return fast

        schema_path: str | None = None
        if schema:
            with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as fh:
                json.dump(schema, fh)
                schema_path = fh.name

        full_prompt = f"SYSTEM INSTRUCTIONS:\n{system}\n\nINPUT:\n{prompt}"
        if schema:
            full_prompt += "\n\nReturn structured JSON matching the requested schema."

        args = [
            "thread",
            "start",
            project_path,
            "-",
            "--title",
            f"dnyanbrain helper: {role}",
            "--provider",
            provider,
            "--model",
            model,
        ]
        for opt in options:
            args.extend(["--option", opt])
        if schema_path:
            args.extend(["--output-schema", schema_path])
        args.extend(["--wait", "--json"])

        try:
            proc = await asyncio.create_subprocess_exec(
                "t3",
                *args,
                cwd=project_path if Path(project_path).is_dir() else str(Path.home()),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                stdout_b, stderr_b = await asyncio.wait_for(
                    proc.communicate(input=full_prompt.encode("utf-8", "replace")),
                    timeout=timeout_s,
                )
            except TimeoutError as exc:
                proc.kill()
                await proc.wait()
                raise TimeoutError(f"t3 {provider}/{model} timed out after {timeout_s}s") from exc

            stdout = stdout_b.decode("utf-8", "replace")
            stderr = stderr_b.decode("utf-8", "replace")
            try:
                parsed = json.loads(stdout)
            except json.JSONDecodeError as exc:
                raise RuntimeError(f"t3 {provider}/{model}: {redact(stderr or stdout or str(exc))[:200]}") from exc

            record_usage(parsed)
            err_obj = parsed.get("error")
            err_msg = str(err_obj.get("message") if isinstance(err_obj, dict) else (err_obj or ""))
            if parsed.get("status") == "failed" or (proc.returncode and not parsed.get("reply") and not parsed.get("output")):
                raise RuntimeError(f"t3 {provider}/{model}: {redact(err_msg or parsed.get('reply') or stderr or 'failed')[:220]}")

            if schema:
                if isinstance(parsed.get("output"), dict) and parsed["output"]:
                    return dict(parsed["output"])
                return extract_json_object(str(parsed.get("reply") or ""))

            reply = str(parsed.get("reply") or parsed.get("text") or "").strip()
            if not reply:
                raise RuntimeError(f"t3 {provider}/{model}: empty reply")
            return reply
        finally:
            if schema_path:
                Path(schema_path).unlink(missing_ok=True)

    async def _exec_claude_cli(
        self,
        *,
        model: str,
        prompt: str,
        system: str,
        schema: dict[str, Any] | None,
        cwd: str | Path,
        timeout_s: float,
        bin_path: str = "claude",
    ) -> dict[str, Any] | str:
        args = [
            bin_path, "-p", "--model", model, "--tools", "", "--strict-mcp-config",
            "--setting-sources", "", "--no-session-persistence",
            "--output-format", "json", "--system-prompt", system,
        ]
        if schema:
            args.extend(["--json-schema", json.dumps(schema)])
        proc = await asyncio.create_subprocess_exec(
            *args,
            cwd=str(cwd),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout_b, stderr_b = await asyncio.wait_for(
                proc.communicate(input=prompt.encode("utf-8", "replace")),
                timeout=timeout_s,
            )
        except TimeoutError as exc:
            proc.kill()
            await proc.wait()
            raise TimeoutError(f"claude timed out after {timeout_s}s") from exc

        stdout = stdout_b.decode("utf-8", "replace")
        stderr = stderr_b.decode("utf-8", "replace")
        try:
            parsed = json.loads(stdout)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"claude: {(stderr or str(exc))[:200]}") from exc
        record_usage(parsed)
        if parsed.get("is_error"):
            detail = parsed.get("result") or parsed.get("subtype") or "error"
            raise RuntimeError(f"claude: {str(detail)[:200]}")
        if schema:
            if not parsed.get("structured_output"):
                if parsed.get("result"):
                    return extract_json_object(str(parsed["result"]))
                raise RuntimeError("claude: no structured output")
            return dict(parsed["structured_output"])
        if not parsed.get("result"):
            raise RuntimeError("claude: empty result")
        return str(parsed["result"]).strip()

    async def _run_chain(
        self,
        *,
        role: str,
        prompt: str,
        system: str,
        schema: dict[str, Any] | None,
        chain: list[dict[str, Any]],
        project_path: str,
        cwd: str | Path,
        timeout_s: float,
        bin_path: str = "claude",
    ) -> tuple[dict[str, Any] | str, dict[str, Any]]:
        if not chain:
            raise RuntimeError(f"no LLM provider configured for {role}")

        cd = self.active_cooldowns()
        ordered = [s for s in chain if s["provider"] not in cd] or chain
        last_err: Exception = RuntimeError(f"all providers failed for {role}")

        for index, step in enumerate(ordered):
            # Keep the full deadline for the last available provider and for background work.
            quick = role == "qa" and step["provider"] == "freellmapi" and index + 1 < len(ordered)
            attempt_timeout = min(8.0, timeout_s) if quick else timeout_s
            try:
                if self._exec_fn is not None:
                    res = await self._exec_fn(
                        role=role,
                        step=step,
                        prompt=prompt,
                        system=system,
                        schema=schema,
                        project_path=project_path,
                        timeout_s=attempt_timeout,
                    )
                else:
                    try:
                        res = await self._exec_t3(
                            role=role,
                            step=step,
                            prompt=prompt,
                            system=system,
                            schema=schema,
                            project_path=project_path,
                            timeout_s=attempt_timeout,
                        )
                    except FileNotFoundError:
                        if step["provider"] != "claudeAgent":
                            raise
                        res = await self._exec_claude_cli(
                            model=step["model"],
                            prompt=prompt,
                            system=system,
                            schema=schema,
                            cwd=cwd,
                            timeout_s=attempt_timeout,
                            bin_path=bin_path,
                        )
                self.last_used[role] = {
                    "provider": step["provider"],
                    "model": step["model"],
                    "at": int(time.time() * 1000),
                    "ok": True,
                }
                return res, {"provider": step["provider"], "model": step["model"]}
            except Exception as exc:
                err_s = str(exc)
                if is_provider_error(err_s):
                    self.mark_cooldown(step["provider"], err_s)
                log.warning("brain %s failed on %s/%s: %s", role, step["provider"], step["model"], err_s[:180])
                last_err = exc

        self.last_used[role] = {
            "provider": ordered[-1]["provider"],
            "model": ordered[-1]["model"],
            "at": int(time.time() * 1000),
            "ok": False,
            "error": redact(str(last_err))[:180],
        }
        raise last_err

    async def run_json(
        self,
        role: str,
        input_text: str,
        *,
        system: str,
        schema: dict[str, Any],
        chain: list[dict[str, Any]] | None = None,
        cwd: str | Path | None = None,
        timeout_s: float = 180.0,
        bin_path: str = "claude",
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        routes = resolve_brain_routes(self.cfg)
        use_chain = chain if chain is not None else routes[role]["chain"]
        res, used = await self._run_chain(
            role=role,
            prompt=input_text,
            system=system,
            schema=schema,
            chain=use_chain,
            project_path=routes["projectPath"],
            cwd=cwd or self.cfg.extract.work_dir,
            timeout_s=timeout_s,
            bin_path=bin_path,
        )
        if not isinstance(res, dict):
            res = extract_json_object(str(res))
        return res, used

    async def run_text(
        self,
        role: str,
        prompt: str,
        *,
        system: str,
        chain: list[dict[str, Any]] | None = None,
        cwd: str | Path | None = None,
        timeout_s: float = 60.0,
    ) -> tuple[str, dict[str, Any]]:
        routes = resolve_brain_routes(self.cfg)
        use_chain = chain if chain is not None else routes[role]["chain"]
        res, used = await self._run_chain(
            role=role,
            prompt=prompt,
            system=system,
            schema=None,
            chain=use_chain,
            project_path=routes["projectPath"],
            cwd=cwd or self.cfg.extract.work_dir,
            timeout_s=timeout_s,
        )
        return str(res).strip(), used
