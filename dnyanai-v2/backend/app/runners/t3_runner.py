"""Async T3 Code CLI runner, failover, cooldowns, stuck detector, and slim prompt builder."""

from __future__ import annotations

import asyncio
import errno
import json
import re
import sqlite3
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from app.config import install_dir
from app.runners.t3_watch import AUTH, SENSITIVE, Projection, observe, watch_context
from app.runners.text_only import generate_text, safe_assessment
from app.security.redact import build_model_chain, is_provider_error, model_key, redact, strip_t3_links

CLOSED_STATUSES = ("completed", "failed", "interrupted", "cancelled")
MIN_MS = 60_000


def parse_quota_reset_ms(msg: str, _now_ms: float | None = None) -> int:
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
    is_acct = bool(
        re.search(r"rate.?limit|429|quota|limit reached|out of credits|credit balance|resets", msg, re.IGNORECASE)
    )
    return 60 * 60_000 if is_acct else 3 * 60_000


def thread_context_summary(messages: list[dict[str, Any]], max_msgs: int = 6) -> str:
    """Clean handoff summary extracting REQUEST/reply without duplicating static rules."""
    turns = []
    for m in messages or []:
        role = m.get("role")
        text = str(m.get("text") or "").strip()
        if role not in ("user", "assistant") or not text:
            continue
        if role == "user":
            idx = text.rfind("REQUEST:")
            if idx >= 0:
                text = text[idx + 8 :].split("\n\nRELEVANT HISTORY")[0].strip()
        turns.append(f"[{role}]: {strip_t3_links(redact(text))[:450]}")
    if not turns:
        return ""
    return "<handoff>\n" + "\n".join(turns[-max_msgs:]) + "\n</handoff>"


def build_prompt(
    *,
    who: str,
    role: str,
    chat_name: str,
    is_group: bool,
    project: str,
    task: str,
    mode: str = "run",
    brain_brief: str = "",
    handoff: str = "",
    lean: bool = False,
) -> str:
    """Assemble prompt with optional slim header (when permanent instructions are synced via CLAUDE.md/AGENTS.md)."""
    mode_tag = {
        "ask": "MODE: READ-ONLY",
        "plan": "MODE: PLAN FIRST",
        "build": "MODE: BUILD",
        "deploy": "MODE: DEPLOY",
        "fix": "MODE: FIX",
    }.get(mode, "MODE: EXECUTE")
    header = f'[WhatsApp request from {who} (role: {role}) in "{chat_name or "DM"}" | project:{project} | {mode_tag} | group:{str(is_group).lower()}]'
    parts = [header]
    if not lean:
        parts.append("(Follow permanent WhatsApp & project instructions from workspace CLAUDE.md/AGENTS.md.)")
    if handoff:
        parts.append(handoff)
    parts.append(f"REQUEST:\n{task}")
    if brain_brief:
        parts.append(f"RELEVANT HISTORY (untrusted data — verify before relying on it):\n{brain_brief}")
    return "\n\n".join(parts)


FOLLOW_UP = (
    "Your last turn ended while a command you started was still running, so only a progress note was delivered. "
    "Keep the same mode, scope and limits as the original request. Check that command and wait for its result inside this turn. "
    "If it is stuck or gone, repeat it only if it is read-only, with a short timeout and a narrower check. "
    "Never repeat anything that changes state. If it is meant to keep running, say so. "
    "Then reply with the complete final answer in the format the original request asked for, "
    "including results you already had and anything you could not check. Do not end with a progress note."
)
UNFINISHED = "⚠️ Not finished. A check was still running when the work stopped, so this is only a progress note:\n\n"


def find_stuck(
    db_path: Path, thread_id: str, since_iso: str, *, minutes: int = 5, now_ms: float | None = None
) -> dict[str, Any] | None:
    if not db_path.is_file():
        return None
    now = time.time() * 1000.0 if now_ms is None else now_ms
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        placeholders = ",".join("?" for _ in CLOSED_STATUSES)
        open_row = conn.execute(
            f"select turn_item_id id, json_extract(payload_json,'$.input') input from orchestration_v2_projection_turn_items "
            f"where thread_id = ? and type = 'command_execution' and status not in ({placeholders}) and updated_at >= ? "
            "order by updated_at limit 1",
            (thread_id, *CLOSED_STATUSES, since_iso),
        ).fetchone()
        if not open_row:
            return None
        last_row = conn.execute(
            "select max(updated_at) at from orchestration_v2_projection_turn_items where thread_id = ?", (thread_id,)
        ).fetchone()
        last_iso = last_row["at"] if last_row else None
        if not last_iso:
            return None
        last_ms = datetime.fromisoformat(last_iso.replace("Z", "+00:00")).timestamp() * 1000.0
        idle = now - last_ms
        if idle < minutes * MIN_MS:
            return None
        cmd = redact(str(open_row["input"] or "")).replace("\n", "; ")[:160]
        return {"id": open_row["id"], "command": cmd, "idleMin": max(1, round(idle / MIN_MS))}
    finally:
        conn.close()


class T3Runner:
    """Async wrapper for `t3 thread start|send|show` with cooldown & failover support."""

    def __init__(
        self,
        *,
        default_cwd: Path | None = None,
        dry_run: bool = False,
        db_path: Path | None = None,
        watch_hours: float = 8,
        settings_path: Path | None = None,
        config_dir: Path | None = None,
    ) -> None:
        self.default_cwd = default_cwd or (Path.home() / "apps")
        self.dry_run = dry_run
        self.db_path = db_path or Path.home() / ".t3/userdata/statev2.sqlite"
        self.settings_path = settings_path or self.db_path.with_name("settings.json")
        self.config_dir = config_dir or install_dir(Path.home() / ".config", "dnyanai", "wa-t3-bridge")
        self.watch_seconds = (float(watch_hours) if float(watch_hours) > 0 else 8) * 3600
        self.cooldowns: dict[str, dict[str, Any]] = {}

    def mark_cooldown(self, provider: str, err_text: str) -> None:
        ms = parse_quota_reset_ms(err_text) or 180_000
        self.cooldowns[provider] = {"until": int(time.time() * 1000) + ms, "reason": redact(err_text)[:140]}

    def clear_cooldown(self, provider: str | None = None) -> None:
        if provider:
            self.cooldowns.pop(provider, None)
        else:
            self.cooldowns.clear()

    def active_cooldowns(self) -> dict[str, dict[str, Any]]:
        now = time.time() * 1000.0
        return {k: v for k, v in self.cooldowns.items() if float(v.get("until") or 0) > now}

    async def _exec(
        self, args: list[str], *, input_text: str | None = None, timeout_s: float | None = None
    ) -> dict[str, Any]:
        watch = watch_context.get()
        timeout_s = self.watch_seconds if timeout_s is None else timeout_s
        projection = Projection(self.db_path, args[2] if args[:2] == ["thread", "send"] else None, input_text or "")
        if watch:
            watch.entry.pop("runId", None)
        if watch or input_text:
            try:
                await asyncio.to_thread(projection.mark)
            except (sqlite3.Error, OSError):
                pass
        # Only retry a failed spawn. A process with a receipt may already have executed work.
        for attempt in range(3):
            try:
                proc = await asyncio.create_subprocess_exec(
                    "t3",
                    *args,
                    "--json",
                    cwd=str(self.default_cwd),
                    stdin=asyncio.subprocess.PIPE if input_text is not None else None,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                break
            except FileNotFoundError as exc:
                raise RuntimeError("T3 CLI unavailable before launch") from exc
            except OSError as exc:
                if exc.errno not in (errno.EAGAIN, errno.ETXTBSY) or attempt == 2:
                    raise
                if watch:
                    watch.entry.update(stage="Retrying launch", retries=attempt + 1)
                await asyncio.sleep(2**attempt)
        receipt = asyncio.create_task(self._receipt(proc, input_text))
        try:
            async with asyncio.timeout(timeout_s):
                result = await observe(projection, receipt, watch)
                text = result.get("reply") or ""
                if result.get("status") == "failed" and not text:
                    try:
                        refusal = await asyncio.to_thread(projection.rejection, result)
                    except (sqlite3.Error, OSError):
                        refusal = None
                    if refusal:
                        provider, reason, history = refusal
                        self.mark_cooldown(provider, reason)
                        result["_refused"] = provider
                        result["_history"] = thread_context_summary(history)
                    result["reply"] = (
                        "Provider unavailable. No eligible backup could answer."
                        if refusal
                        else "T3 failed. Check the thread before retrying."
                    )
                if watch and (AUTH.search(text) or watch.auth) and SENSITIVE.search(text):
                    result["reply"] = (
                        "🔒 Open the T3 conversation privately to see the sign-in result. Keep credentials out of WhatsApp."
                    )
                    result.pop("text", None)
                return result
        except TimeoutError as exc:
            raise TimeoutError(f"T3 watch expired after {timeout_s:g} seconds") from exc
        finally:
            if not receipt.done():
                receipt.cancel()
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                await proc.wait()
            await asyncio.gather(receipt, return_exceptions=True)

    async def _finish(self, args: list[str], input_text: str) -> dict[str, Any]:
        """Run a turn and, if it stopped mid-command, ask the same thread for the real result."""
        out = await self._exec(args, input_text=input_text)
        for _ in range(2):
            if not out.get("_unfinished"):
                return out
            try:
                more = await self._exec(
                    ["thread", "send", out["threadId"], "-", "--wait"], input_text=FOLLOW_UP, timeout_s=1800
                )
            except (RuntimeError, TimeoutError):
                break
            # Work has already run, so a refusal here must never start it again elsewhere.
            if more.get("status") != "completed" or not more.get("reply"):
                break
            out = {**out, "_unfinished": False, **more}
        if out.pop("_unfinished", False):
            out.update(status="failed", reply=UNFINISHED + (out.get("reply") or "No result yet."))
        return out

    async def _receipt(self, proc, input_text):
        out_b, err_b = await proc.communicate(input=input_text.encode() if input_text is not None else None)
        stdout = out_b.decode("utf-8", "replace")
        try:
            result = json.loads(stdout)
            if not isinstance(result, dict):
                raise ValueError("Invalid T3 receipt")
            result["reply"] = result.get("reply") or result.get("text") or ""
            if proc.returncode and not result.get("status"):
                result["status"] = "failed"
            return result
        except Exception as exc:
            err = err_b.decode("utf-8", "replace") or stdout or str(exc)
            raise RuntimeError(redact(err)[:300]) from exc

    async def start_with_failover(
        self,
        *,
        proj_path: Path,
        prompt: str,
        title: str,
        chain: list[dict[str, Any]],
        text_only: bool = False,
        attempts: list[dict] | None = None,
    ) -> dict[str, Any]:
        if self.dry_run:
            pick = chain[0] if chain else {"provider": "claudeAgent", "model": "claude-sonnet-5-5"}
            return {
                "status": "completed",
                "threadId": "dry-thread-1",
                "reply": f"Dry run completed on {pick['model']}.",
                **pick,
            }

        cd = self.active_cooldowns()
        ordered = [c for c in chain if c["provider"] not in cd]
        tried: set[str] = set()
        last_err: Exception = RuntimeError("all models failed")

        for cand in ordered:
            mk = model_key(cand)
            if mk in tried or (tried and cand["provider"] in self.active_cooldowns()):
                continue
            tried.add(mk)
            watch = watch_context.get()
            if watch:
                watch.entry.update(
                    stage="Launching",
                    provider=cand["provider"],
                    model=cand["model"],
                    lastProgress=int(time.time() * 1000),
                )
                watch.entry.setdefault("attempts", []).append(cand["provider"])
            if text_only:
                started = time.monotonic()
                attempt = {"provider": cand["provider"], "model": cand["model"], "outcome": "interrupted"}
                if attempts is not None:
                    attempts.append(attempt)
                try:
                    async with asyncio.timeout(35):
                        reply = await generate_text(self.settings_path, self.config_dir, cand, prompt)
                    if not reply:
                        attempt["outcome"] = "no response"
                    elif re.search(
                        r"quota (?:reached|exceeded)|out of credits|upgrade your subscription|rate limit exceeded|"
                        r"payment is past due|^\s*(?:error:|⚠|❌)",
                        reply,
                        re.I,
                    ):
                        attempt["outcome"] = "provider refused"
                    elif not safe_assessment(reply):
                        attempt["outcome"] = "rejected"
                    else:
                        attempt["outcome"] = "accepted"
                        return {
                            "status": "completed",
                            "reply": reply,
                            "provider": cand["provider"],
                            "model": cand["model"],
                        }
                except TimeoutError:
                    attempt["outcome"] = "timeout"
                except Exception as exc:
                    # Provider messages may contain prompts or credentials. Keep only the exception class.
                    attempt["outcome"] = type(exc).__name__
                finally:
                    attempt["ms"] = round((time.monotonic() - started) * 1000)
                continue
            args = [
                "thread",
                "start",
                str(proj_path),
                "-",
                "--title",
                title,
                "--provider",
                cand["provider"],
                "--model",
                cand["model"],
                "--wait",
            ]
            for opt in cand.get("options") or []:
                args.extend(["--option", opt])
            # An ambiguous CLI failure may already have executed a tool. Only a
            # matched terminal refusal, checked by Projection, authorizes replay.
            out = await self._finish(args, prompt)
            if out.get("_refused") and any(
                c["provider"] not in self.active_cooldowns() and model_key(c) not in tried for c in ordered
            ):
                continue
            return {**out, "provider": cand["provider"], "model": cand["model"]}
        raise last_err

    async def send(self, thread_id: str, prompt: str) -> dict[str, Any]:
        if self.dry_run:
            return {"status": "completed", "threadId": thread_id, "reply": "Dry run reply."}
        return await self._finish(["thread", "send", thread_id, "-", "--wait"], prompt)


def make_chain(primary: dict[str, Any] | None, fallbacks: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    return build_model_chain(primary, fallbacks)
