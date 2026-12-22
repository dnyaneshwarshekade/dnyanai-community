"""BridgeCore: orchestrates WhatsApp intake, Task/Goal/Autopilot DAGs, Scheduler, and Reminders."""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import time
from collections import Counter, deque
from contextlib import asynccontextmanager, nullcontext
from contextvars import ContextVar
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from app.bridge import monitoring
from app.bridge.assessments import Assessments
from app.bridge.commands import book_from_reply
from app.bridge.controls import decide
from app.bridge.dispatch import Dispatch
from app.bridge.journal import Journal
from app.bridge.quota_report import reconcile_history
from app.bridge.recovery import track
from app.bridge.review import evaluate
from app.bridge.scheduler import BridgeScheduler
from app.bridge.waiting import drop_expired_plans, tick_reminders
from app.channels.presentation import readable
from app.channels.whatsapp import WhatsAppChannel, chunk_reply, is_bot_text, norm_id
from app.config import BackendConfig, ConfigStore
from app.routing.continuity import summary, topic
from app.routing.fast_path import LOCAL_READS
from app.routing.ledger import list_ledger_rows, summarize_ledger
from app.routing.meter import record
from app.routing.smart_model import token_settings
from app.rules import limits
from app.runners.direct_llm import DirectBrainRunner
from app.runners.t3_runner import T3Runner
from app.runners.t3_watch import Watch, interrupt_confirmed, watch_context
from app.security.redact import redact, strip_t3_links
from app.services.asana_start import Preparation
from app.workflows.engine import RunRecord, SqliteCheckpointer
from app.workflows.goal_graph import build_goal_graph
from app.workflows.task_graph import build_task_graph

_feedback = ContextVar("whatsapp_feedback", default=None)
ACK_DELAY = 1.25


class BridgeCore:
    """Standalone Python replacement for DnyanAI Bridge (bridge.js) core orchestration."""

    def __init__(
        self,
        *,
        cfg: BackendConfig,
        store: ConfigStore,
        checkpointer: SqliteCheckpointer | None = None,
        whatsapp: WhatsAppChannel | None = None,
        brain: DirectBrainRunner | None = None,
        t3: T3Runner | None = None,
        dry_run: bool = False,
    ) -> None:
        self.wacli_down_since: int | None = None
        self._booted_at = int(time.time() * 1000)
        self._log: deque[dict[str, str]] = deque(maxlen=300)
        self.cfg = cfg
        self.store = store
        self.checkpointer = checkpointer or SqliteCheckpointer(cfg.state_dir / "workflows.sqlite")
        self.whatsapp = whatsapp or WhatsAppChannel(
            wacli_db=Path.home() / ".local/state/wacli/wacli.db", dry_run=dry_run
        )
        self.whatsapp.self_ids = {norm_id(x) for x in store.read().get("selfIds", [])}
        self.brain = brain or DirectBrainRunner(
            base_url=cfg.brain_url, mode=(store.read().get("brain") or {}).get("mode") or "inject"
        )
        self.t3 = t3 or T3Runner(
            dry_run=dry_run,
            db_path=cfg.t3_db_path,
            watch_hours=store.read().get("maxWatchHours") or 8,
            settings_path=cfg.t3_settings_path,
            config_dir=cfg.config_dir,
        )
        loaded: dict[str, Any] = {}
        if cfg.bridge_state_path and cfg.bridge_state_path.is_file():
            loaded = json.loads(cfg.bridge_state_path.read_text(encoding="utf-8"))
        # Early Python versions persisted the dashboard response instead of runtime state.
        for key in ("pending", "questions", "qa"):
            rows = loaded.get(key)
            if isinstance(rows, list):
                loaded[key] = {
                    str(row["threadId"]): row for row in rows if isinstance(row, dict) and row.get("threadId")
                }
        for key in ("hermes", "hermesSessions", "hermesProvider"):  # left over from a removed integration
            loaded.pop(key, None)
        self.state: dict[str, Any] = {
            **loaded,
            "chats": loaded.get("chats") if isinstance(loaded.get("chats"), dict) else {},
            "pending": loaded.get("pending") if isinstance(loaded.get("pending"), dict) else {},
            "plans": loaded.get("plans") if isinstance(loaded.get("plans"), dict) else {},
            "qa": loaded.get("qa") if isinstance(loaded.get("qa"), dict) else {},
            "questions": loaded.get("questions") if isinstance(loaded.get("questions"), dict) else {},
            "approvals": loaded.get("approvals") if isinstance(loaded.get("approvals"), dict) else {},
            "history": loaded.get("history") if isinstance(loaded.get("history"), list) else [],
            "autopilot": loaded.get("autopilot")
            if isinstance(loaded.get("autopilot"), dict)
            else {"open": [], "goals": {}, "paused": False},
            "msgThread": loaded.get("msgThread") if isinstance(loaded.get("msgThread"), dict) else {},
            "undelivered": loaded.get("undelivered") if isinstance(loaded.get("undelivered"), list) else [],
            "chatNames": loaded.get("chatNames") if isinstance(loaded.get("chatNames"), dict) else {},
        }
        if not isinstance(self.state["autopilot"].get("open"), list):
            self.state["autopilot"]["open"] = []
        try:
            reconcile_history(cfg.state_dir, self.state["history"])
        except (OSError, sqlite3.Error):
            logging.getLogger(__name__).warning("Could not reconcile previous history")
        self.journal = Journal(cfg.state_dir / ("bridge-dry.sqlite" if dry_run else "bridge-journal.sqlite"))
        self.dispatch = Dispatch(self)
        self.scheduler = BridgeScheduler(self.state, limits_fn=lambda: limits(self.store.read()))
        self.assessments = Assessments(self)
        self.preparation = Preparation(cfg.state_dir, dry_run)
        self.task_graph = build_task_graph(
            prepare=self.preparation.prepare,
            checkpointer=self.checkpointer,
            cfg_fn=self.store.read,
            loads_fn=lambda: Counter(job.get("provider") for job in self._active.values()),
            policy_path=cfg.policy_path,
            brain=self.brain,
            t3=self.t3,
            deterministic_fn=self._handle_deterministic,
            on_start=self._start_feedback,
            qa_review_fn=lambda state: evaluate(self, state),
        )
        self.goal_graph = build_goal_graph(
            checkpointer=self.checkpointer,
            plan_fn=self._default_goal_plan,
            build_fn=lambda state: monitoring.repair(self, state),
            verify_fn=monitoring.verify,
        )
        self.sensor_lock = asyncio.Lock()
        self.t3.cooldowns = {
            p: c
            for p, c in (self.state.get("providerCooldowns") or {}).items()
            if isinstance(c, dict) and isinstance(c.get("until"), (int, float))
        }
        self._activity("Python bridge initialized")
        self._active = {}
        self._capacity = asyncio.Condition()
        self._inflight = 0

    @asynccontextmanager
    async def slot(self):
        async with self._capacity:
            while self._inflight >= max(1, int(self.store.read().get("maxConcurrent") or 3)):
                try:
                    await asyncio.wait_for(self._capacity.wait(), 1)
                except TimeoutError:
                    continue
            self._inflight += 1
        try:
            self.t3.watch_seconds = max(1, float(self.store.read().get("maxWatchHours") or 8) * 3600)
            yield
        finally:
            async with self._capacity:
                self._inflight -= 1
                self._capacity.notify_all()

    def _activity(self, text: str) -> None:
        self._log.append({"at": datetime.now(UTC).isoformat(), "text": text})

    async def _handle_deterministic(self, state: dict[str, Any]) -> str:
        t = state["task"].strip().lower()
        if t in ("usage", "usage today", "spend"):
            if state.get("role") != "admin":
                return "Usage is available to the owner."
            start = datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0)
            rows = list_ledger_rows(self.cfg.ledger_dir, since_ms=start.timestamp() * 1000)
            summary = summarize_ledger(rows)
            if not summary["measuredRows"]:
                return "No measured usage recorded today."
            usage = summary["measured"]
            return f"📊 Recorded today: {usage['tokens']} tokens, USD {usage['usd']:.4f} ({summary['measuredRows']} measured rows)"
        if t == "help":
            return "Commands: status, health, usage today, schedules, remind me in 1 hour to …, pause schedule <id>, go schedule <id>, go <run>, reject <run>, skip <run>."
        if t == "list projects" and state.get("role") == "admin":
            return "Projects: " + ", ".join(sorted(self.store.read().get("projects") or {}))
        if t in ("status", "health"):
            return f"✅ Bridge v2 ready · active tasks: {len(self.state['pending'])} · schedules: {len(self.state['schedules'])}"
        return f"Command {t} is unavailable."

    @staticmethod
    async def _default_goal_plan(state: dict[str, Any]) -> dict[str, Any]:
        return {
            "steps": [f"Execute goal: {state.get('title', '')}"],
            "actionClass": state.get("actionClass", "modify_code"),
            "critical": bool(state.get("critical")),
        }

    async def _start_feedback(self, state):
        context = _feedback.get()
        if context is None or (state.get("requiresPlanGate") and not state.get("useBrainQA")) or state.get("asanaRef"):
            return await self._acknowledge(state)
        group, finished = context

        async def if_slow():
            try:
                await asyncio.wait_for(finished.wait(), ACK_DELAY)
            except TimeoutError:
                if not finished.is_set():
                    await self._acknowledge(state)

        # Neither retrieval nor model startup needs to wait for a WhatsApp send.
        group.create_task(if_slow())

    async def _acknowledge(self, state):
        mid = state.get("msgId")
        if not mid or state.get("scheduled") or state.get("monitor"):
            return
        chat = state["chat"]
        try:
            key = f"reaction:{chat}:{mid}"
            if not self.journal.enqueue(key, "reaction", {}) or not self.journal.claim(key):
                return
            try:
                reacted = await self.whatsapp.react_started(chat, mid, state.get("senderJid", ""))
            except (OSError, ValueError, TimeoutError):
                self.journal.finish(key, "uncertain")
            else:
                self.journal.finish(key, "completed" if reacted else "ignored")
                if reacted:
                    return
            async with asyncio.timeout(12):
                await self.deliver(f"ack:{chat}:{mid}", chat, "⏳ I’m on it.", mid)
        except Exception:
            logging.getLogger(__name__).warning("WhatsApp acknowledgment unconfirmed")

    async def deliver(self, key: str, chat: str, text: str, reply_to: str | None = None) -> None:
        if key.startswith(("result:", "monitor:", "prompt:")):
            text = readable(text)
        parts, truncated = chunk_reply(strip_t3_links(text))
        if not parts:
            raise ValueError("Empty reply")
        if truncated:
            parts[-1] = parts[-1][:3450] + "…(truncated)"
        job = {"chat": chat, "parts": parts, "reply": reply_to}
        if self.journal.enqueue(key, "outbox", job):
            await self.send_queued(key, job)

    async def send_queued(self, key: str, job: dict[str, Any]) -> None:
        if not self.journal.claim(key):
            return
        try:
            for index, part in enumerate(job["parts"]):
                ids = await self.whatsapp.send_text(
                    job["chat"],
                    part,
                    reply_to=job["reply"] if not index else None,
                    acknowledgment=key.startswith("ack:"),
                )
                if not ids:
                    raise RuntimeError("Missing send receipt")
                self.state["sentIds"] = [*(self.state.get("sentIds") or []), *ids][-2000:]
                self.persist_state()
        except (Exception, asyncio.CancelledError):
            self.journal.finish(key, "uncertain")
            self.state["undelivered"].append(
                {
                    "key": key,
                    "chat": job["chat"],
                    "confirmedParts": index,
                    "at": int(time.time() * 1000),
                    "status": "uncertain",
                }
            )
            self.persist_state()
            raise
        self.journal.finish(key, "completed")

    async def _tracked(self, state, run_id=None, approved=False):
        import uuid

        started = time.monotonic()
        key = run_id or uuid.uuid4().hex[:12]
        prev = state.get("previous") if isinstance(state.get("previous"), dict) else {}
        entry = {
            "pendingKey": key,
            "threadId": str(state.get("threadId") or prev.get("threadId") or ""),
            "chat": str(state.get("chat") or ""),
            "chatName": str(state.get("chatName") or ""),
            "who": str(state.get("who") or ""),
            "sender": str(state.get("sender") or ""),
            "project": str(state.get("project") or ""),
            "mode": str(state.get("mode") or "run"),
            "task": redact(str(state.get("task") or ""))[:200],
            "prompt": redact(str(state.get("task") or ""))[:4000],
            "since": int(time.time() * 1000),
            "resume": bool(prev.get("sid") or prev.get("threadId")),
            "stopped": False,
            "waitingForAnswer": False,
            "_task": asyncio.current_task(),
        }
        self._active[key] = entry
        cfg = self.store.read()

        async def notify(stage, text):
            if state.get("scheduled") or state.get("monitor") or not entry["chat"]:
                return
            async with asyncio.timeout(15):
                await self.deliver(f"notice:{key}:{stage}", entry["chat"], text, state.get("msgId"))

        observer = Watch(
            entry,
            notify,
            private=state.get("sender") == "me"
            and norm_id(entry["chat"]) in self.whatsapp.self_ids
            and not state.get("isGroup"),
            on_match=None if self.t3.dry_run else lambda thread, run: track(self.cfg.state_dir, key, thread, run),
            interval=float(cfg.get("progressMinutes", 5)) * 60,
            limit=int(cfg.get("maxProgressMessages", 3)),
        )
        token = watch_context.set(observer)
        try:
            if run_id:
                decision = "qaFixApproved" if state.get("qaReview") else "planApproved"
                rec = await self.task_graph.resume(run_id, {decision: approved})
            else:
                finished = asyncio.Event()
                async with asyncio.TaskGroup() as group:
                    feedback_token = _feedback.set((group, finished))
                    try:
                        rec = await self.task_graph.run(state, run_id=key)
                    finally:
                        finished.set()
                        _feedback.reset(feedback_token)
            logging.getLogger("dnyanai.agent").info("%s", json.dumps({
                "run": key, "brain": rec.state.get("traceId"), "lane": rec.state.get("lane"),
                "status": "blocked" if rec.state.get("blocked") else rec.state.get("status") or rec.status,
                "ms": round((time.monotonic()-started)*1000, 2),
            }))
            attempts = entry.get("attempts", [])
            if len(set(attempts)) > 1:
                outcome = rec.state.get("status") or rec.status
                self._activity(f"Auto-switch: {' → '.join(attempts)} ({outcome})")
            elif attempts and attempts[-1] in self.t3.active_cooldowns():
                self._activity(f"Provider cooldown: {attempts[-1]}")
            if len(set(attempts)) > 1 and not self.t3.dry_run:
                from app.bridge.recovery import switch_notice

                try:
                    await switch_notice(self, key, entry["attempts"])
                except Exception:
                    self._activity("Account switch notification unconfirmed")
            if observer.matched_run and rec.status not in ("timeout", "failed"):
                try:
                    (self.cfg.state_dir / "observers" / (key + ".json")).unlink(missing_ok=True)
                except OSError:
                    self._activity("Observer cleanup failed")
            if not self.t3.dry_run and rec.state.get("threadId") and rec.status == "completed":
                try:
                    tokens = token_settings((cfg.get("smartRouting") or {}).get("tokens"))
                    if tokens["ledger"]["enabled"]:
                        rec.state["contextTokens"] = await asyncio.to_thread(record, self.cfg, rec, entry["since"])
                except Exception:
                    self._activity("Usage could not be recorded")
            return rec
        except asyncio.CancelledError:
            if entry.get("stopped"):
                self._activity(f"Task stopped ({key})")
                stopped = await self.checkpointer.load_run(key)
                if stopped and stopped.status == "running":
                    stopped.status = "stopped"
                    stopped.state["status"] = "stopped"
                    stopped.updated_at = time.time()
                    await self.checkpointer.save_run(stopped)
                    return stopped
                return RunRecord(
                    run_id=key,
                    graph_name="task_graph",
                    status="stopped",
                    current_node="execute",
                    state={**state, "status": "stopped"},
                )
            raise
        finally:
            watch_context.reset(token)
            self._active.pop(key, None)

    @staticmethod
    def failure_message(rec):
        if (rec.error or "").startswith("T3 watch expired after "):
            return (
                f"⏳ Task {rec.run_id} · {rec.error}. The task may still be running. "
                "Check Dnyan AI → Live before retrying."
            )
        if rec.status == "timeout":
            return f"⏳ Task {rec.run_id} timed out. Check Dnyan AI → Live before retrying."
        return f"❌ Task {rec.run_id} failed. Check the bridge logs."

    def remember(self, rec):
        state = rec.state
        self.state["providerCooldowns"] = self.t3.active_cooldowns()
        if (
            rec.status != "completed"
            or state.get("scheduled")
            or state.get("monitor")
            or not (state.get("threadId") or state.get("sid"))
        ):
            return
        key = "chats"
        row = {
            k: state.get(k)
            for k in (
                "threadId",
                "sid",
                "project",
                "role",
                "sender",
                "mode",
                "provider",
                "model",
                "selection",
                "lane",
                "chat",
                "status",
            )
        }
        row["at"] = int(time.time() * 1000)
        if state.get("status") == "completed":
            old = state.get("previous") or {}
            opts = token_settings((self.store.read().get("smartRouting") or {}).get("tokens"))
            keep = opts["freellm"]["lastTurns"] if row.get("provider") == "freellmapi" else 3
            turns = [*old.get("turns", []), summary(state)][-keep:] if keep else []
            self.state[key][state["chat"]] = {
                **row,
                "turns": turns,
                "summary": "\n".join(turns),
                "contextTokens": state.get("contextTokens"),
                "topic": topic(state.get("task", "")),
            }
        route = {
            **row,
            "mode": state.get("routeMode"),
            "source": state.get("routeSource"),
            "why": state.get("routeReason"),
            "task": redact(state.get("task") or "")[:140],
            "action": "continue" if state.get("previous") else "move",
        }
        self.state["routingHistory"] = [*(self.state.get("routingHistory") or [])[-199:], route]
        self.persist_state()

    async def assess_message(self, *, owner: str, task: str, quoted: str, evidence: str, attempts=None) -> RunRecord:
        """Run the WhatsApp graph using Self's policy, without ordinary chat side effects."""
        async with self.slot():
            return await self.task_graph.run(
                dict(
                    chat=owner,
                    task=task,
                    quoted=quoted,
                    mode="ask",
                    role="ask",
                    fresh=True,
                    assessment=evidence,
                    attempts=attempts,
                ),
                persist=False,
            )

    async def handle_message(
        self,
        *,
        chat: str,
        sender: str,
        who: str,
        task: str,
        msg_id: str | None = None,
        sender_jid: str = "",
        project: str | None = None,
        mode: str = "run",
        role: str = "dev",
        is_group: bool = False,
        chat_name: str = "",
        monitor: bool = False,
        monitor_thread: str | None = None,
        scheduled: bool = False,
        fresh: bool = False,
        verified_owner: bool = False,
        quoted: dict | None = None,
        approved: bool = False,
    ) -> RunRecord | None:
        if is_bot_text(task):
            return None
        local = not (monitor or scheduled) and task.strip().lower() in LOCAL_READS
        async with nullcontext() if local else self.slot():
            cfg = self.store.read()
            project = project or cfg.get("defaultProject") or "default"
            previous = None if local else self.state["chats"].get(chat)
            scope = dict(sender=sender, project=project, role=role, mode=mode, selection=None, chat=chat)
            if (
                fresh
                or monitor
                or not isinstance(previous, dict)
                or any(previous.get(k) != v for k, v in scope.items())
            ):
                previous = None
            recent = [] if fresh or local else await asyncio.to_thread(
                self.whatsapp.recent_chat_context, chat, exclude_msg_id=msg_id
            )
            if chat and chat_name:
                self.state.setdefault("chatNames", {})[chat] = chat_name
            rec = await self._tracked(
                {
                    "chat": chat,
                    "sender": sender,
                    "who": who,
                    "task": task,
                    "msgId": msg_id,
                    "senderJid": sender_jid,
                    "project": project,
                    "mode": mode,
                    "role": role,
                    "isGroup": is_group,
                    "chatName": chat_name,
                    "recent": recent,
                    "verifiedOwner": verified_owner,
                    "previous": {"threadId": monitor_thread} if monitor and monitor_thread else previous,
                    "scheduled": scheduled,
                    "selection": None,
                    "monitor": monitor,
                    "quoted": quoted,
                    "fresh": fresh,
                    **({"planApproved": True} if approved else {}),
                }
            )
            self.remember(rec)
            if monitor:
                return rec
            self.record_history(rec)
            if rec.status == "stopped":
                await self.deliver(f"stopped:{rec.run_id}", chat, "🛑 Stopped.", msg_id)
                self._activity("Task stopped")
                self.persist_state()
                return rec
            if rec.status == "interrupted" and rec.interrupt_prompt:
                self.state["plans"][rec.run_id] = {
                    "chat": chat,
                    "sender": sender,
                    "workflow": "task_graph",
                    "qaReview": rec.interrupt_kind == "qa_review",
                    "msgId": msg_id,
                    "isGroup": is_group,
                    "role": role,
                    "project": rec.state.get("project"),
                    "task": task,
                    "at": int(time.time() * 1000),
                }
                self.persist_state()
                prompt = (
                    rec.interrupt_prompt.split("Reply *dnyan go*")[0]
                    + f"Reply *dnyan go {rec.run_id}* or *dnyan reject {rec.run_id}*."
                )
                await self.deliver(f"prompt:{rec.run_id}", chat, prompt, msg_id)
            elif rec.status in ("failed", "timeout") and not (
                scheduled and rec.error == "T3 CLI unavailable before launch"
            ):
                await self.deliver(f"failure:{rec.run_id}", chat, self.failure_message(rec), msg_id)
            elif rec.state.get("reply"):
                await self.deliver(f"result:{rec.run_id}", chat, book_from_reply(self, rec.state, msg_id), msg_id)
            self.persist_state()
            return rec

    def record_history(self, rec):
        s = rec.state
        status = rec.status
        if status == "completed":
            status = "blocked" if s.get("blocked") else s.get("status") or status
        row = {k: s.get(k) for k in ("chat", "who", "project", "lane", "provider", "model", "threadId", "attempts")}
        row.update(at=int(time.time() * 1000), runId=rec.run_id, status=status, task=redact(s.get("task") or "")[:200])
        self.state["history"] = [h for h in self.state["history"] if h.get("runId") != rec.run_id][-499:] + [row]
        self._activity(f"Task {status}")

    def persist_state(self) -> None:
        if self.cfg.bridge_state_path:
            from app.security.auth import atomic_write

            atomic_write(self.cfg.bridge_state_path, json.dumps(self.state, indent=2), mode=0o600)

    async def resume_task(self, run_id: str, *, approved: bool = True, reply_to: str | None = None) -> RunRecord:
        async with self.slot():
            rec = await self._tracked(self.state["plans"].get(run_id, {}), run_id, approved)
        self.remember(rec)
        self.record_history(rec)
        plan = self.state["plans"].pop(run_id, None)
        if rec.interrupt_kind == "qa_review" and plan:
            self.state["plans"][run_id] = {**plan, "qaReview": True, "at": int(time.time() * 1000)}
            self.persist_state()
            await self.deliver(
                f"qa:{run_id}:{rec.state['qaAttempt']}",
                plan["chat"],
                f"{rec.interrupt_prompt} Reply *dnyan go {run_id}* to fix or *dnyan reject {run_id}*.",
                reply_to,
            )
            return rec
        self.persist_state()
        if rec.status in ("failed", "timeout") and rec.state.get("chat"):
            await self.deliver(f"failure:{run_id}", rec.state["chat"], self.failure_message(rec), reply_to)
        elif rec.state.get("reply") and rec.state.get("chat") and approved:
            await self.deliver(f"result:{run_id}", rec.state["chat"], book_from_reply(self, rec.state), reply_to)
        return rec

    async def reminder_tick(self, now_ms: float | None = None) -> int:
        cfg = self.store.read()

        async def _send(w: dict[str, Any], text: str) -> None:
            if w.get("chat"):
                await self.deliver(f"reminder:{w['key']}:{self.state['reminded'][w['key']]}", w["chat"], text)

        now_ms = time.time() * 1000 if now_ms is None else now_ms
        if drop_expired_plans(cfg, self.state, now_ms):
            self.persist_state()
        return await tick_reminders(cfg=cfg, state=self.state, send_fn=_send, now_ms=now_ms)

    def admin_state_snapshot(self) -> dict[str, Any]:
        cfg = self.store.read()
        chat_names = dict(self.state.get("chatNames") or {})
        pending_rows: list[dict[str, Any]] = []
        seen_tids: set[str] = set()
        for key, j in list(self._active.items()):
            if j.get("chat") and j.get("chatName"):
                chat_names.setdefault(j["chat"], j["chatName"])
            tid = str(j.get("threadId") or "")
            if tid:
                seen_tids.add(tid)
            pending_rows.append(
                {
                    "pendingKey": j.get("pendingKey") or key,
                    "threadId": tid or None,
                    "chat": j.get("chat"),
                    "who": j.get("who"),
                    "sender": j.get("sender"),
                    "project": j.get("project"),
                    "mode": j.get("mode") or "run",
                    "task": j.get("task") or "",
                    "prompt": j.get("prompt") or "",
                    "since": j.get("since"),
                    "stopped": bool(j.get("stopped")),
                    "waitingForAnswer": bool(j.get("waitingForAnswer")),
                    **{
                        k: j.get(k)
                        for k in (
                            "stage",
                            "provider",
                            "model",
                            "routeReason",
                            "lastProgress",
                            "attempts",
                            "retries",
                        )
                    },
                }
            )
        for tid, j in self.state["pending"].items() if isinstance(self.state["pending"], dict) else []:
            if tid in seen_tids:
                continue
            pending_rows.append(
                {
                    "threadId": tid,
                    "chat": j.get("chat"),
                    "who": j.get("who"),
                    "sender": j.get("sender"),
                    "since": j.get("since"),
                    "project": j.get("project"),
                    "mode": j.get("mode"),
                    "task": redact(str(j.get("task") or ""))[:200],
                    "prompt": redact(str(j.get("prompt") or ""))[:4000],
                    "stopped": bool(j.get("stopped")),
                    "waitingForAnswer": bool(j.get("waitingForAnswer") or j.get("askedAt")),
                }
            )
        return {
            "log": list(self._log),
            "chats": {
                chat: {k: v for k, v in row.items() if k not in ("summary", "turns", "topic")}
                for chat, row in self.state["chats"].items()
            },
            "chatNames": chat_names,
            "history": [{**row, "task": redact(row.get("task") or "")} for row in self.state["history"][-200:]],
            "now": int(time.time() * 1000),
            "bootedAt": self._booted_at,
            "active": len(pending_rows),
            "maxConcurrent": int(cfg.get("maxConcurrent") or 3),
            "waiting": len(self.state["plans"]) + len(self.state["questions"]) + len(self.state["approvals"]),
            "wacliDownSince": self.wacli_down_since,
            "undelivered": len(self.state.get("undelivered", []))
            if isinstance(self.state.get("undelivered"), list)
            else 0,
            "queuedByChat": dict(Counter(m["chat"] for _, m in self.journal.queued("inbox"))),
            "providerCooldowns": self.t3.active_cooldowns(),
            "schedules": self.scheduler.snapshot()["schedules"],
            "pending": pending_rows,
            "questions": [
                {"threadId": tid, **q}
                for tid, q in (self.state["questions"].items() if isinstance(self.state["questions"], dict) else [])
            ],
            "qa": [
                *[
                    dict(runId=rid, chat=p["chat"], project=p.get("project"), task=redact(p.get("task") or "")[:200])
                    for rid, p in self.state["plans"].items()
                    if p.get("qaReview")
                ],
                *[
                    {"threadId": tid, **q}
                    for tid, q in (self.state["qa"].items() if isinstance(self.state["qa"], dict) else [])
                ],
            ],
        }

    def autopilot_snapshot(self) -> dict[str, Any]:
        """Adapt persisted Node dictionaries and Python sensor results for the dashboard."""
        state = self.state["autopilot"]
        config = self.store.read().get("autopilot") or {}
        sensors = config.get("sensors") or {}

        def rows(key: str) -> list[dict[str, Any]]:
            items = state.get(key) or {}
            return list(items.values()) if isinstance(items, dict) else list(items)

        def latest(key: str, limit: int) -> list[dict[str, Any]]:
            return sorted(rows(key), key=lambda x: x.get("createdAt") or 0, reverse=True)[:limit]

        findings = rows("findings")
        opened = (
            state["open"]
            if state.get("lastRunAt") or state["open"]
            else [f for f in findings if f.get("status") == "open"]
        )
        mutes = state.get("mutes") or {}
        ideas = latest("ideas", 60)
        return {
            "enabled": sensors.get("enabled", True),
            "intervalSeconds": sensors.get("intervalSeconds"),
            "checks": state.get("checks") or {},
            "lastRun": {"at": state["lastRunAt"]} if state.get("lastRunAt") else None,
            "open": [{**f, "mutedUntil": mutes.get(f.get("key"), f.get("mutedUntil"))} for f in opened],
            "resolved": sorted(
                [f for f in findings if f.get("status") == "resolved"] + state.get("resolvedV2", []),
                key=lambda f: f.get("resolvedAt") or 0,
                reverse=True,
            )[:50],
            "events": rows("events")[-100:][::-1],
            "autopilot": {
                "enabled": bool(config.get("enabled")),
                "paused": bool(state.get("paused")),
                "sentToday": (state.get("sent") or {}).get("n", 0),
                "cap": config.get("maxOwnerMessagesPerDay", 15),
                "policy": {**(config.get("policy") or {}), **(state.get("policyOverrides") or {})},
                "proposals": latest("proposals", 60),
                "lessons": rows("lessons")[-30:][::-1],
                "ideas": {"ideas": ideas, "lastReviewAt": state.get("lastReviewAt")},
                "goals": {"goals": [{k: v for k, v in g.items() if k != "context"} for g in latest("goals", 40)]},
            },
        }

    def save_snapshot(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.admin_state_snapshot(), indent=2), encoding="utf-8")

    async def handle_admin_request(
        self,
        route: str,
        *,
        method: str = "GET",
        body: dict[str, Any] | None = None,
    ) -> Any:
        """Serve internal /admin/* routes in-process for standalone Python backend execution."""
        result = await self._admin(route, method, body or {})
        if method == "POST":
            self.persist_state()
        return result

    async def _admin(self, route: str, method: str, payload: dict[str, Any]) -> Any:
        if route == "/admin/asana/prepare" and method == "POST":
            return await self.preparation.prepare(payload.get("gid"), payload.get("revision"), payload.get("values"))
        if route == "/admin/thread-model" and method == "POST":
            for row in self.state["chats"].values():
                if row.get("threadId") == payload["threadId"]:
                    row.update(provider=payload["provider"], model=payload["model"])
            return {"ok": True}
        if route == "/admin/state":
            return self.admin_state_snapshot()
        if route == "/admin/routing":
            return {
                "recent": list(self.state.get("routingHistory", []))[-50:],
                "providerCooldowns": self.t3.active_cooldowns(),
            }
        if route == "/admin/autopilot/assessments" and method == "GET":
            return await self.assessments.snapshot()
        if route == "/admin/autopilot":
            return self.autopilot_snapshot()
        if route == "/admin/schedules":
            snap = self.scheduler.snapshot()
            return {
                **snap,
                "active": snap["schedules"],
                "now": int(time.time() * 1000),
                "runs": snap["runs"][::-1],
                "done": snap["done"][::-1],
            }
        if route == "/admin/schedules/action" and method == "POST":
            sid = str(payload.get("id") or "")
            action = str(payload.get("action") or "")
            entry = next((s for s in self.state["schedules"] if str(s.get("id")) == sid), None)
            if not entry and action == "run":
                entry = next((s for s in reversed(self.state["scheduleDone"]) if str(s.get("id")) == sid), None)
                if entry and self.scheduler.now_fn() - entry["endedAt"] < 5000:
                    raise HTTPException(409, "Schedule just finished. Wait before running again.")
            if not entry:
                raise HTTPException(404, "Schedule not found")
            if action == "pause":
                entry["paused"] = True
            elif action == "resume":
                entry.pop("paused", None)
                entry.pop("pausedWhy", None)
                entry["fails"] = 0
            elif action in ("delete", "cancel"):
                self.scheduler.archive(entry, "cancelled")
                for run in self.state["scheduleRuns"]:
                    if str(run.get("id")) == sid and run.get("status") in ("queued", "retrying"):
                        run["status"] = "cancelled"
                        self.journal.finish(run["key"], "cancelled")
            elif action == "run":
                job = self.dispatch.queue(entry, manual=True)
                await self.dispatch.run(job)
            else:
                raise HTTPException(400, "Unknown schedule action")
            return {"ok": True, **await self._admin("/admin/schedules", "GET", {})}
        if route == "/admin/stop" and method == "POST":
            chat = payload.get("chat")
            if not chat:
                raise HTTPException(400, "Chat required")
            stopped = 0
            for job in list(self._active.values()):
                if job.get("chat") != chat:
                    continue
                if not self.t3.dry_run:
                    observed = job.get("runId")
                    if not await interrupt_confirmed(self.t3, self.store.read(), job):
                        raise HTTPException(
                            409, "Stop unconfirmed. Check the current run in T3. Work may still be running."
                        )
                    if job.get("runId") != observed:
                        raise HTTPException(409, "The active run changed. Refresh before retrying.")
                job["stopped"] = True
                task_handle = job.get("_task")
                if task_handle is not None and not task_handle.done() and task_handle is not asyncio.current_task():
                    task_handle.cancel()
                stopped += 1
            matched = [tid for tid, job in self.state["pending"].items() if job.get("chat") == chat]
            if matched and not self.t3.dry_run and not stopped:
                raise HTTPException(503, "T3 cancellation unavailable. Pending tasks preserved.")
            for tid in matched:
                for key in ("pending", "questions", "approvals"):
                    self.state[key].pop(tid, None)
            stopped += len(matched)
            for key, item in self.journal.queued("inbox"):
                if item.get("chat") == chat:
                    self.journal.finish(key, "cancelled")
                    stopped += 1
            for rid, plan in list(self.state["plans"].items()):
                if plan.get("chat") == chat and plan.get("workflow") == "task_graph":
                    await self.resume_task(rid, approved=False)
                    stopped += 1
            return {"ok": True, "stopped": bool(stopped), "count": stopped}
        if route == "/admin/cooldowns/clear" and method == "POST":
            prov = payload.get("provider")
            self.t3.clear_cooldown(str(prov) if prov else None)
            self.state["providerCooldowns"] = self.t3.active_cooldowns()
            return {"ok": True, "providerCooldowns": self.t3.active_cooldowns()}
        if route == "/admin/autopilot/run" and method == "POST":
            await monitoring.scan(self, manual=True)
            return {**self.autopilot_snapshot(), "ok": True, "findings": len(self.state["autopilot"]["open"])}
        if route == "/admin/autopilot/pause" and method == "POST":
            paused = bool(payload.get("paused"))
            self.state["autopilot"]["paused"] = paused
            return {"ok": True, "paused": paused}
        if route == "/admin/autopilot/mute" and method == "POST":
            key = str(payload.get("key") or "")
            minutes = int(payload.get("minutes") or 0)
            mutes = self.state["autopilot"].setdefault("mutes", {})
            if minutes > 0 and key:
                mutes[key] = int(time.time() * 1000) + minutes * 60_000
            elif key:
                mutes.pop(key, None)
            return {"ok": True, "mutes": mutes}
        if route in (
            "/admin/autopilot/decide",
            "/admin/autopilot/policy",
            "/admin/autopilot/ideas/review",
            "/admin/autopilot/ideas/decide",
        ):
            if method != "POST":
                raise HTTPException(405, "POST required")
            if route.endswith("/review"):
                return await monitoring.review(self)
            if route == "/admin/autopilot/decide" and payload.get("decision") in ("approve", "retry"):
                return await monitoring.approve(self, payload)
            if route.endswith("/ideas/decide") and payload.get("decision") == "pick":
                ap = self.state["autopilot"]
                idea = (ap.get("ideas") or {}).get(str(payload.get("id")))
                if not idea or idea["status"] != "backlog":
                    raise HTTPException(409, "Idea unavailable")
                finding = next((f for f in ap["open"] if f.get("key") == idea.get("findingKey")), None)
                if not finding:
                    raise HTTPException(409, "This issue is no longer open. Run review again.")
                monitoring.proposal(ap, finding, int(time.time() * 1000))
                idea.update(status="proposed", decidedAt=int(time.time() * 1000))
                return {"ok": True, "msg": "Linked to the finding proposal"}
            return decide(self.state["autopilot"], route.removeprefix("/admin/autopilot/"), payload)
        raise ValueError(f"unsupported admin route: {method} {route}")
