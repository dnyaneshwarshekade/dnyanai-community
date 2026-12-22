"""Standalone Python daemon for BridgeCore (wacli webhook + /admin/* loopback API + scheduler loop)."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import PlainTextResponse, Response

from app.bridge.access import access, matches
from app.bridge.commands import SelfNotice, schedule_command
from app.bridge.core import BridgeCore
from app.bridge.monitoring import scan
from app.bridge.quota_alerts import notify_daily, notify_resets
from app.bridge.recovery import reconcile
from app.bridge.team_memory import automatic_note, save_automatic
from app.bridge.waiting import drop_expired_plans, plan_expired
from app.channels.whatsapp import is_audio_placeholder, is_bot_text, norm_id
from app.config import BackendConfig, ConfigStore, load_backend_config
from app.routing.continuity import prepare_compaction
from app.routing.fast_path import INDEPENDENT_READS
from app.security.auth import AuthManager
from app.services.integrations import systemctl_user


def parse_task_prefix(body: str, projects: dict[str, Any] | None = None) -> tuple[str | None, bool, bool, str]:
    """Extract optional `new`, `plan`, and `@project` flags from task prefix."""
    words = body.strip().split()
    project: str | None = None
    fresh = False
    wants_plan = False
    proj_map = {k.lower(): k for k in (projects or {})}
    for _ in range(3):
        if not words:
            break
        low = words[0].lower()
        if low == "new":
            fresh = True
            words.pop(0)
        elif low == "plan":
            wants_plan = True
            words.pop(0)
        elif low.startswith("@") and low[1:] in proj_map:
            project = proj_map[low[1:]]
            fresh = True
            words.pop(0)
        else:
            break
    return project, fresh, wants_plan, " ".join(words).strip()


def verify_wacli_signature(secret: str, raw_body: bytes, sig_header: str) -> bool:
    if not secret or not sig_header:
        return False
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig_header.strip(), expected)


def create_bridge_admin_app(
    core: BridgeCore,
    auth: AuthManager,
    *,
    webhook_fn: Any = None,
) -> FastAPI:
    """Create the internal loopback HTTP server matching DnyanAI Bridge /health, POST / webhook, and /admin/*."""
    app = FastAPI(title="dnyanai-bridge-internal", version="2.7.0", openapi_url=None)

    def _check_token(x_admin_token: str | None = Header(default=None)) -> None:
        tok = (x_admin_token or "").strip()
        expected = auth.token()
        if not tok or not hmac.compare_digest(tok.encode("utf-8"), expected.encode("utf-8")):
            raise HTTPException(status_code=401, detail="invalid internal admin token")

    @app.get("/health")
    @app.get("/admin/healthz")
    async def admin_healthz() -> dict[str, Any]:
        return {
            "ok": True,
            "mode": "dry-run" if core.t3.dry_run else "live",
            "schedules": len(core.state["schedules"]),
            "pending": len(core.state["pending"]),
        }

    @app.post("/mcp")
    async def agent_health(request: Request):
        """Read-only MCP over loopback. Only a dedicated service token can read queue depth."""
        path = os.getenv("DNYAN_MCP_TOKEN_FILE")
        if not path or request.headers.get("origin") or not request.client or request.client.host != "127.0.0.1":
            raise HTTPException(403, "Forbidden")
        token = Path(path).read_text().strip()
        if not token or not hmac.compare_digest(
            request.headers.get("authorization", "").encode(), ("Bearer " + token).encode()
        ):
            raise HTTPException(401, "Unauthorized")
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, "Bad request") from exc
        if not isinstance(body, dict) or body.get("jsonrpc") != "2.0":
            raise HTTPException(400, "Bad request")
        method = body.get("method")
        version = "2025-06-18"
        envelope = {"jsonrpc": "2.0", "id": body.get("id")}
        if method == "initialize":
            result = {"protocolVersion": version, "capabilities": {"tools": {}},
                      "serverInfo": {"name": "dnyanai-bridge", "version": "1"}}
        elif request.headers.get("mcp-protocol-version") != version:
            raise HTTPException(400, "Unsupported protocol")
        elif method == "notifications/initialized":
            return Response(status_code=202)
        elif method == "tools/list":
            result = {"tools": [{"name": "bridge.health", "description": "Read bridge queue depth",
                                 "inputSchema": {"type": "object", "additionalProperties": False}}]}
        elif method == "tools/call" and body.get("params") == {"name": "bridge.health", "arguments": {}}:
            data = {"pending": len(core.state["pending"])}
            result = {"structuredContent": data, "content": [{"type": "text", "text": json.dumps(data)}]}
        else:
            return {**envelope, "error": {"code": -32601, "message": "Unsupported call"}}
        return {**envelope, "result": result}

    @app.post("/")
    async def wacli_webhook(request: Request) -> PlainTextResponse:
        raw = await request.body()
        secret = str((core.store.read() or {}).get("webhookSecret") or "")
        sig = request.headers.get("x-wacli-signature", "")
        if not verify_wacli_signature(secret, raw, sig):
            raise HTTPException(status_code=401, detail="invalid webhook signature")
        if webhook_fn is not None:
            try:
                evt = json.loads(raw.decode("utf-8"))
            except (ValueError, UnicodeError) as exc:
                raise HTTPException(400, "Invalid message") from exc
            if not isinstance(evt, dict):
                raise HTTPException(400, "Invalid event")
            await webhook_fn(evt)
        return PlainTextResponse("ok")

    @app.api_route("/admin/{subpath:path}", methods=["GET", "POST"], dependencies=[Depends(_check_token)])
    async def admin_dispatch(subpath: str, request: Request) -> Any:
        route = f"/admin/{subpath}"
        body: dict[str, Any] | None = None
        if request.method == "POST":
            raw = await request.body()
            if raw:
                try:
                    parsed = json.loads(raw.decode("utf-8"))
                    body = parsed if isinstance(parsed, dict) else {}
                except json.JSONDecodeError as exc:
                    raise HTTPException(status_code=400, detail="invalid JSON body") from exc
        try:
            return await core.handle_admin_request(route, method=request.method, body=body)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc

    return app


class BridgeDaemon:
    """Coordinates wacli webhooks, fallback DB polling, scheduler ticks, waiting reminders, and /admin/* API."""

    def __init__(
        self,
        *,
        cfg: BackendConfig | None = None,
        dry_run: bool = False,
        shadow: bool = False,
        poll_interval_s: float = 0.5,
        tick_interval_s: float = 30.0,
        seed_seen_on_init: bool = True,
    ) -> None:
        self.cfg = cfg or load_backend_config()
        self.store = ConfigStore(self.cfg)
        self.auth = AuthManager(
            config_dir=self.cfg.config_dir, state_dir=self.cfg.state_dir, auth_path=self.cfg.auth_path
        )
        self.dry_run = dry_run or shadow
        self.shadow = shadow
        self.poll_interval_s = poll_interval_s
        self.tick_interval_s = tick_interval_s
        self.core = BridgeCore(cfg=self.cfg, store=self.store, dry_run=self.dry_run)
        self._legacy_seen = set(self.core.state.get("seen") or []) if self.core.journal.cursor() is None else set()
        self._seen_msgs: set[str] = set(self._legacy_seen)
        self._sent_ids: set[str] = set(str(x) for x in (self.core.state.get("sentIds") or []) if x)
        self._seed_on_start = seed_seen_on_init
        if seed_seen_on_init:
            self.seed_seen()
        self._last_tick_at = 0.0
        self._workers: dict[tuple[str, bool], asyncio.Task[int]] = {}
        self.admin_app = create_bridge_admin_app(self.core, self.auth, webhook_fn=self.accept_webhook)

    def seed_seen(self, limit: int = 50) -> None:
        """Mark existing wacli.db messages as seen at boot so historical messages are never replayed."""
        if self.core.journal.cursor() is not None:
            return
        position = self.core.whatsapp.latest_position()
        if position is None:
            return
        self.core.journal.advance(position)
        for m in self.core.whatsapp.list_recent_messages(limit=limit):
            if m.get("id"):
                self._legacy_seen.add(str(m["id"]))

    def _record_seen(self, mid: str) -> None:
        self._seen_msgs.add(mid)
        seen_list = list(self.core.state.get("seen") or [])
        if mid not in seen_list:
            seen_list.append(mid)
            self.core.state["seen"] = seen_list[-3000:]
        if len(self._seen_msgs) > 5000:
            self._seen_msgs = set(list(self._seen_msgs)[-3000:])

    async def _process_incoming(
        self,
        *,
        mid: str,
        chat: str,
        chat_name: str,
        sender_raw: str,
        who: str,
        from_me: bool,
        text: str,
        is_group: bool,
        quoted_id: str = "",
        auto_project: str | None = None,
    ) -> bool:
        if not mid or mid in self._legacy_seen:
            return False
        if self.core.whatsapp.withdrawn(chat, mid):
            return False
        if from_me and (mid in self._sent_ids or mid in self.core.state.get("sentIds", [])):
            return False
        cfg = self.store.read()
        resolved_sender = self.core.whatsapp.resolve_sender(sender_raw)
        sender = "me" if from_me else resolved_sender
        grant = access(cfg, chat, sender, chat_name)
        if not grant:
            return False
        role, route = grant
        if auto_project is not None:
            if (not from_me or is_group or quoted_id or role != "admin"
                    or chat != self.core.assessments.verified_owner() or is_bot_text(text)):
                return False
            selection = automatic_note(cfg, text)
            if not selection or selection[0] != auto_project:
                return False
            self._record_seen(mid)
            answer = await save_automatic(self.core.brain, selection)
            await self.core.deliver(f"command:{chat}:{mid}", chat, answer, mid)
            return True
        raw_text = str(text or "").strip()
        if is_audio_placeholder(raw_text) or not raw_text:
            stt = cfg.get("transcribe") or {}
            if not stt.get("enabled") or (
                is_group and not route and chat not in (stt.get("chats") or []) and chat not in self.core.state["chats"]
            ):
                return False
            raw_text = await self.core.whatsapp.voice(chat, mid)
        if not raw_text or is_bot_text(raw_text):
            return False
        quoted = self.core.whatsapp.lookup(chat, quoted_id) if quoted_id else None
        if quoted and quoted.get("fromMe") and matches(chat, cfg.get("selfIds")):
            from app.teams.capture import private_statement
            if private_statement(quoted.get("text")):
                quoted = None
        if quoted and re.search(r"(?i)^(?:🧠 |.*\bteam\s+[-\w]+\s+(?:remember|ask)\b)", quoted.get("text") or ""):
            quoted = None
        own_other = from_me and not is_group and not matches(chat, cfg.get("selfIds"))
        triggers = [re.escape(str(t).lstrip("@")) for t in cfg.get("triggerWords") or ["dnyan"] if t]
        pattern = r"^@?(?:" + "|".join(triggers) + r")(?=$|[\s,:.-])[\s,:.-]*"
        match = re.match(pattern, raw_text, re.I)
        mention = next(
            (
                f"@{norm_id(i)}"
                for i in cfg.get("selfIds") or []
                if norm_id(i) and re.search(r"@" + norm_id(i) + r"\b", raw_text)
            ),
            None,
        )
        route_senders = route.get("senders") if isinstance(route, dict) else None
        route_sender_ok = bool(
            route.get("noTrigger")
            and (
                matches(resolved_sender, route_senders)
                or (from_me and any(matches(sid, route_senders) for sid in (cfg.get("selfIds") or [])))
            )
        )
        dm_no_trigger = bool(
            not from_me
            and not is_group
            and cfg.get("dmNoTrigger") is not False
            and matches(resolved_sender, cfg.get("dmNoTriggerSenders"))
        )
        quoted_bot = bool(
            quoted
            and quoted["fromMe"]
            and (quoted_id in self.core.state.get("sentIds", []) or is_bot_text(quoted.get("text")))
        )
        if match and (not own_other or raw_text.startswith("@")):
            body = raw_text[match.end() :].strip()
        elif mention and not own_other:
            body = raw_text.replace(mention, "").strip()
        elif dm_no_trigger or route_sender_ok or quoted_bot:
            body = raw_text
        else:
            return False
        self._record_seen(mid)
        body = body or "status"
        project, fresh, wants_plan, cleaned_task = parse_task_prefix(body, cfg.get("projects"))
        if project and role != "admin" and project != (route.get("project") or cfg.get("defaultProject")):
            return False
        plan_first = (
            (route or {}).get("planFirst") if (route and "planFirst" in route) else cfg.get("planFirstForDev", True)
        )
        mode = "ask" if role == "ask" else ("plan" if (wants_plan or (role == "dev" and plan_first)) else "run")

        origin = dict(
            chat=chat,
            sender=sender,
            who=who or sender,
            role=role,
            project=project or route.get("project") or cfg.get("defaultProject"),
            mode=mode,
            msgId=mid,
            chatName=chat_name,
            source="whatsapp",
        )
        if re.search(r"(?i)\bteam\s+[-\w]+\s+(?:remember|ask)\b", cleaned_task) and not re.match(
            r"^team\s+", cleaned_task, re.I
        ):
            # Never fall through to a model when a private note has an invalid project prefix.
            if from_me and not is_group and chat == self.core.assessments.verified_owner():
                await self.core.deliver(f"command:{chat}:{mid}", chat, "🧠 Check the project and team prefix.", mid)
            return True
        if re.match(r"^teams?(?:\s|$)", cleaned_task, re.I):
            if is_group or not from_me or role != "admin" or chat != self.core.assessments.verified_owner():
                return True
            from .team_memory import team_command
            answer = await team_command(self.core.brain, origin["project"], cleaned_task)
        else:
            answer = await schedule_command(self.core, cleaned_task or body, origin)
        if answer is not None:
            if isinstance(answer, SelfNotice):
                owner = self.core.assessments.verified_owner()
                if owner:
                    await self.core.deliver(f"command:{chat}:{mid}", owner, answer, mid if chat == owner else None)
                return True
            await self.core.deliver(f"command:{chat}:{mid}", chat, answer, mid)
            return True
        words = body.lower().split()
        if words[0] in {"go", "reject", "skip"} and len(words) <= 2:
            plans = self.core.state["plans"]

            async def plan_gone() -> bool:
                text = (
                    "⌛ That plan has expired or was already closed, so I did not start it. Send the task again if you still need it."
                    if words[0] == "go"
                    else "👍 Nothing to drop: that plan has expired or was already closed."
                )
                await self.core.deliver(f"no-plan:{chat}:{mid}", chat, text, mid)
                return True

            if len(words) == 2:
                if role != "ask" and words[1] not in plans and re.fullmatch(r"[0-9a-f]{12}", words[1]):
                    return await plan_gone()
                candidates = [
                    rid
                    for rid, plan in plans.items()
                    if plan.get("chat") == chat
                    and plan.get("sender") == sender
                    and plan.get("workflow") == "task_graph"
                    and rid == words[1]
                ]
                if role == "ask" or len(candidates) != 1:
                    return False
            else:
                if role == "ask":
                    return False
                expired = drop_expired_plans(cfg, self.core.state, time.time() * 1000)
                if expired:
                    self.core.persist_state()
                # The quoted message names one plan. Never act on a different one.
                named = re.search(r"dnyan (?:go|reject) ([0-9a-f]{12})\b", str((quoted or {}).get("text") or ""))
                if named and named[1] not in plans:
                    return await plan_gone()
                candidates = [
                    rid
                    for rid, plan in plans.items()
                    if plan.get("chat") == chat
                    and (plan.get("sender") == sender or (plan.get("sender") is None and role == "admin"))
                    and (plan.get("workflow") == "task_graph" or plan.get("workflow") is None)
                ]
                if len(candidates) > 1 and quoted and quoted.get("text"):
                    qtxt = quoted["text"]
                    by_quote = [
                        rid
                        for rid in candidates
                        if rid in qtxt or (plans[rid].get("task") and plans[rid]["task"][:40] in qtxt)
                    ]
                    if len(by_quote) == 1:
                        candidates = by_quote
                if len(candidates) > 1:
                    opts = "\n".join(f"• `{rid}` — {str(plans[rid].get('task') or '')[:60]}" for rid in candidates[:5])
                    await self.core.deliver(
                        f"choose-plan:{chat}:{mid}",
                        chat,
                        f"📋 Multiple plans are waiting. Reply *dnyan {words[0]} <id>*:\n{opts}",
                        mid,
                    )
                    return True
                if not candidates:
                    await self.core.deliver(
                        f"no-plan:{chat}:{mid}", chat, "🤖 No pending plan waiting in this chat.", mid
                    )
                    return True

            rid = candidates[0]
            plan = plans[rid]
            if plan.get("role", role) != role or (role != "admin" and plan.get("project") != origin["project"]):
                return False
            fresh = not plan_expired(cfg, plan, time.time() * 1000)
            approved = words[0] == "go" and fresh
            await self.core.resume_task(rid, approved=approved, reply_to=mid)
            if not approved:
                await self.core.deliver(f"decision:{rid}", chat, "Plan rejected." if fresh else "Plan expired.", mid)
            return True

        logging.getLogger(__name__).info(
            "intake accepted chat=%s role=%s project=%s task=%r",
            chat,
            role,
            project or (route or {}).get("project"),
            (cleaned_task or body)[:80],
        )

        await self.core.handle_message(
            chat=chat,
            sender=sender,
            who=who or sender,
            task=cleaned_task or body,
            verified_owner=bool(from_me and role == "admin" and not is_group and
                                chat == self.core.assessments.verified_owner()),
            sender_jid=sender_raw,
            msg_id=mid,
            project=project or (route or {}).get("project"),
            mode=mode,
            role=role,
            is_group=is_group,
            chat_name=chat_name,
            fresh=fresh,
            quoted=quoted,
        )
        self._sent_ids = set(self.core.state.get("sentIds") or [])
        return True

    def _queue(self, message: dict[str, Any], *, mentions=(), forwarded=False, media=False) -> bool:
        mid, chat = message["mid"], message["chat"]
        if not mid or not chat or mid in self._legacy_seen:
            return False
        cfg = self.store.read()
        if self.core.assessments.reserve(message, cfg, mentions, forwarded):
            return False
        resolved_sender = self.core.whatsapp.resolve_sender(message["sender_raw"])
        sender = "me" if message["from_me"] else resolved_sender
        grant = access(cfg, chat, sender, message["chat_name"])
        if not grant:
            return False
        text = message["text"].strip().lower().lstrip("@")
        triggers = cfg.get("triggerWords") or ["dnyan"]
        dm_ok = (
            not message["is_group"]
            and not message["from_me"]
            and cfg.get("dmNoTrigger") is not False
            and matches(resolved_sender, cfg.get("dmNoTriggerSenders"))
        )
        if not (
            any(text.startswith(str(t).lower().lstrip("@")) for t in triggers)
            or message.get("quoted_id")
            or dm_ok
            or grant[1].get("noTrigger")
            or is_audio_placeholder(text)
            or any(f"@{norm_id(i)}" in message["text"] for i in cfg.get("selfIds") or [])
        ):
            if (not message["from_me"] or message["is_group"] or forwarded or media or mentions
                    or not matches(chat, cfg.get("selfIds")) or is_bot_text(message["text"])
                    or mid in self._sent_ids or mid in self.core.state.get("sentIds", [])):
                return False
            selection = automatic_note(cfg, message["text"])
            if not selection or chat != self.core.assessments.verified_owner():
                return False
            message = {**message, "auto_project": selection[0]}
        key = "wa:" + hashlib.sha256(json.dumps([chat, mid]).encode()).hexdigest()
        # Persist the lane so a config refresh cannot move a queued request between workers.
        # Restrict overtaking to explicit, unquoted reads in private conversations.
        trigger, _, body = text.partition(" ")
        if (not message["is_group"] and not message.get("quoted_id")
                and trigger in {str(t).lower().lstrip("@") for t in triggers}
                and body.strip() in INDEPENDENT_READS):
            message = {**message, "_independent": True}
        return self.core.journal.enqueue(key, "inbox", message)

    async def accept_webhook(self, evt: dict[str, Any]) -> None:
        if evt.get("Revoked") or evt.get("DeletedForMe") or evt.get("Edited"):
            key = (
                "wa:"
                + hashlib.sha256(
                    json.dumps([str(evt.get("Chat") or ""), str(evt.get("ID") or "")]).encode()
                ).hexdigest()
            )
            self.core.journal.withdraw(key)
            self.core.assessments.withdraw(str(evt.get("Chat") or ""), str(evt.get("ID") or ""))
            return
        if evt.get("UnhandledPayload"):
            # WhatsApp can deliver a group key first, then the real text under the same ID.
            # Queuing the empty event would use up that ID and drop the real message.
            return
        chat = str(evt.get("Chat") or "")
        queued = self._queue(
            dict(
                mid=str(evt.get("ID") or ""),
                chat=chat,
                chat_name=str(evt.get("ChatName") or ""),
                sender_raw=str(evt.get("SenderJID") or ""),
                who=str(evt.get("PushName") or ""),
                from_me=evt.get("FromMe") is True,
                text=str(evt.get("Text") or evt.get("MediaCaption") or evt.get("Caption") or ""),
                is_group=chat.endswith("@g.us"),
                quoted_id=str(evt.get("ReplyToID") or evt.get("QuotedMsgID") or evt.get("QuotedID") or ""),
            ),
            mentions=evt.get("MentionedJIDs"),
            forwarded=bool(evt.get("IsForwarded") or evt.get("ForwardingScore")),
            media=bool(evt.get("MediaType") or not evt.get("Text")),
        )
        if queued:
            self._start_workers()

    @staticmethod
    def _worker_key(message):
        return message["chat"], bool(message.get("_independent"))

    def _start_workers(self):
        for _, message in self.core.journal.queued("inbox"):
            lane = self._worker_key(message)
            if lane not in self._workers:
                self._workers[lane] = asyncio.create_task(self._consume(lane))

    async def _consume(self, lane: tuple[str, bool]) -> int:
        handled = 0
        try:
            while True:
                batch = [(k, m) for k, m in self.core.journal.queued("inbox") if self._worker_key(m) == lane]
                if not batch:
                    return handled
                for key, message in batch:
                    if not self.core.journal.claim(key):
                        continue
                    try:
                        message.pop("_independent", None)
                        accepted = await self._process_incoming(**message)
                    except Exception:
                        self.core.journal.finish(key, "uncertain")
                        logging.getLogger(__name__).exception("Intake needs reconciliation %s", key)
                    else:
                        handled += int(accepted)
                        self.core.journal.finish(key, "completed" if accepted else "ignored")
        finally:
            self._workers.pop(lane, None)

    async def drain_inbox(self) -> int:
        self._start_workers()
        return sum(await asyncio.gather(*self._workers.values()))

    async def tick_once(self, *, now_ms: float | None = None) -> dict[str, int]:
        self.core.assessments.purge()
        prepare_compaction(self.core,now_ms)
        if not self.dry_run:
            for action in (notify_resets, notify_daily, reconcile, scan):
                try:
                    await action(self.core)
                except Exception:
                    logging.getLogger(__name__).exception("Bridge monitor failed: %s", action.__name__)
        dispatched = await self.core.dispatch.tick()
        reminders = await self.core.reminder_tick(now_ms=now_ms)
        self.core.persist_state()
        return {"due_dispatched": dispatched, "reminders_sent": reminders}

    async def poll_whatsapp_once(self, limit: int = 20, *, background: bool = False) -> int:
        if self._seed_on_start and self.core.journal.cursor() is None:
            self.seed_seen()
            if self.core.journal.cursor() is None:
                return 0
        cursor = self.core.journal.cursor() or 0
        msgs = self.core.whatsapp.list_recent_messages(limit=limit, after=cursor)
        for m in msgs:
            self._queue(
                dict(
                    mid=m["id"],
                    chat=m["chat"],
                    chat_name=m["chatName"],
                    sender_raw=m.get("senderJid") or m["sender"],
                    who=m["who"],
                    from_me=m["fromMe"],
                    text=m["text"],
                    is_group=m["isGroup"],
                    quoted_id=m.get("quoted_id", ""),
                ),
                forwarded=m.get("forwarded", False),
                media=m.get("media", False),
            )
        if msgs:
            self.core.journal.advance(msgs[-1]["pos"])
        if background:
            self._start_workers()
            return 0
        return await self.drain_inbox()

    async def check_sync_service(self) -> None:
        status = await systemctl_user(["show", "wacli-sync.service", "--property=ActiveState", "--value"], timeout_s=2)
        if status.strip() == "active":
            self.core.wacli_down_since = None
        elif not self.core.wacli_down_since:
            self.core.wacli_down_since = int(time.time() * 1000)

    async def _poll_messages(self):
        while True:
            try:
                await self.poll_whatsapp_once(background=True)
            except Exception:
                logging.getLogger(__name__).exception("WhatsApp poll failed")
            await asyncio.sleep(self.poll_interval_s)

    async def background_loops(self, *, enable_wacli_poll: bool = False) -> None:
        # A long scheduled task must not stall the fallback inbox reader.
        async with asyncio.TaskGroup() as group:
            if enable_wacli_poll:
                group.create_task(self._poll_messages())
            next_sync_check = 0.0
            while True:
                now = time.monotonic()
                if now - self._last_tick_at >= self.tick_interval_s:
                    try:
                        await self.tick_once()
                    except Exception:
                        logging.getLogger(__name__).exception("Scheduler tick failed")
                    self._last_tick_at = now
                if enable_wacli_poll and now >= next_sync_check:
                    next_sync_check = now + 15.0
                    with contextlib.suppress(Exception):
                        await self.check_sync_service()
                await asyncio.sleep(self.poll_interval_s)

    async def run(self, *, host: str = "127.0.0.1", port: int = 8787, enable_wacli_poll: bool = False) -> None:
        self.core.journal.recover()
        self.core.assessments.recover()
        self._start_workers()
        for key, pending in self.core.journal.queued("outbox"):
            try:
                await self.core.send_queued(key, pending)
            except Exception:
                logging.getLogger(__name__).exception("Outbox requires reconciliation")
        for job in self.core.state["scheduleRuns"]:
            if job.get("status") == "running" and self.core.journal.status(job.get("key")) == "uncertain":
                job["status"] = "uncertain"
                if job.get("kind") == "assessment":
                    for entry in self.core.state["scheduleDone"]:
                        if entry["id"] == job["id"]:
                            entry["endReason"] = "uncertain"
        srv = uvicorn.Server(
            uvicorn.Config(
                self.admin_app,
                host=host,
                port=port,
                log_level=os.environ.get("LOG_LEVEL", "info"),
                access_log=False,
            )
        )
        bg = asyncio.create_task(self.background_loops(enable_wacli_poll=enable_wacli_poll))
        try:
            await srv.serve()
        finally:
            workers = [bg, *self._workers.values()]
            if self.core.assessments.worker:
                workers.append(self.core.assessments.worker)
            for worker in workers:
                worker.cancel()
            await asyncio.gather(*workers, return_exceptions=True)


def main() -> None:
    logging.basicConfig(
        level=getattr(logging, os.environ.get("LOG_LEVEL", "INFO").upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    dry = os.environ.get("BRIDGE_DRY_RUN", "1").lower() in ("1", "true", "yes")
    shadow = os.environ.get("BRIDGE_SHADOW", "").lower() in ("1", "true", "yes")
    poll = os.environ.get("WACLI_POLL", "0").lower() in ("1", "true", "yes")
    host = os.environ.get("BRIDGE_HOST", "127.0.0.1")
    port = int(os.environ.get("BRIDGE_PORT", "8787"))
    daemon = BridgeDaemon(dry_run=dry, shadow=shadow)
    asyncio.run(daemon.run(host=host, port=port, enable_wacli_poll=poll))


if __name__ == "__main__":
    main()
