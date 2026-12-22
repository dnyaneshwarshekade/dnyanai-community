"""WhatsApp channel helpers: wacli SQLite reader, reply chunking, LID resolution, Whisper STT."""

from __future__ import annotations

import asyncio
import json
import re
import sqlite3
from pathlib import Path
from typing import Any

from app.security.redact import strip_t3_links
from app.teams.capture import private_statement

BOT_PREFIXES = (
    "🤖",
    "⏳",
    "✅",
    "❌",
    "❓",
    "⏹",
    "📸",
    "📎",
    "🪽",
    "📋",
    "🛑",
    "🔒",
    "⚠️",
    "📜",
    "📝",
    "👀",
    "🔁",
    "🛠",
    "🧪",
    "🚀",
    "🔧",
    "📊",
    "🎤",
    "🔎",
    "💡",
    "🧠",
    "⏰",
    "🎯",
    "⛔",
    "✋",
    "🔍",
)
BOT_PREFIX_RE = re.compile(r"^\s*(?:" + "|".join(re.escape(p) for p in BOT_PREFIXES) + ")")
AUDIO_PLACEHOLDER_RE = re.compile(r"^\s*\[(?:audio|voice(?: note| message)?|ptt)\]\s*$", re.IGNORECASE)


def norm_id(jid: Any) -> str:
    base = str(jid or "").split("@")[0].split(":")[0]
    return re.sub(r"[^0-9]", "", base)


def is_bot_text(text: Any) -> bool:
    return bool(BOT_PREFIX_RE.match(str(text or "")))


def is_audio_placeholder(text: Any) -> bool:
    return bool(AUDIO_PLACEHOLDER_RE.match(str(text or "")))


def chunk_reply(text: str, *, size: int = 3500, max_parts: int = 3) -> tuple[list[str], bool]:
    parts: list[str] = []
    rest = str(text or "").strip()
    while rest and len(parts) < max_parts:
        if len(rest) <= size:
            parts.append(rest)
            rest = ""
            break
        cut = rest.rfind("\n\n", 0, size)
        if cut < size * 0.5:
            cut = rest.rfind("\n", 0, size)
        if cut < size * 0.5:
            cut = rest.rfind(" ", 0, size)
        if cut < size * 0.5:
            cut = size
        parts.append(rest[:cut].strip())
        rest = rest[cut:].strip()
    return parts, bool(rest)


def route_for(cfg: dict[str, Any], chat: str, chat_name: str = "") -> dict[str, Any] | None:
    for r in cfg.get("chatRoutes") or []:
        if not isinstance(r, dict):
            continue
        if r.get("jid") and r["jid"] == chat:
            return r
        if (
            not r.get("jid")
            and r.get("nameMatch")
            and chat_name
            and re.search(r["nameMatch"], chat_name, re.IGNORECASE)
        ):
            return r
    return None


class WhatsAppChannel:
    """Interfaces with wacli CLI, wacli.db (read-only), and local faster-whisper STT."""

    def __init__(self, *, wacli_db: Path, transcribe_bin: Path | None = None, dry_run: bool = False) -> None:
        self.wacli_db = wacli_db
        self.transcribe_bin = transcribe_bin or (Path.home() / ".local" / "bin" / "transcribe")
        self.dry_run = dry_run
        self.self_ids: set[str] = set()
        self.sent_log: list[dict[str, Any]] = []

    def _open_db(self) -> sqlite3.Connection | None:
        if not self.wacli_db.is_file():
            return None
        conn = sqlite3.connect(f"file:{self.wacli_db}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        return conn

    def withdrawn(self, chat, mid):
        db = self._open_db()
        if not db:
            return False
        try:
            row = db.execute("SELECT * FROM messages WHERE chat_jid=? AND msg_id=?", (chat, mid)).fetchone()
            return bool(row and any(dict(row).get(f) for f in ("revoked", "deleted_for_me", "edited")))
        finally:
            db.close()

    def recent_chat_context(self, chat: str, exclude_msg_id: str | None = None, limit: int = 4) -> list[dict[str, str]]:
        conn = self._open_db()
        if not conn:
            return []
        try:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
            visible = "".join(f" AND {c}=0" for c in ("revoked", "deleted_for_me", "edited") if c in cols)
            rows = conn.execute(
                "SELECT msg_id, sender_name, from_me, text FROM messages WHERE chat_jid = ? AND text != '' "
                + visible
                + " ORDER BY ts DESC LIMIT 20",
                (chat,),
            ).fetchall()
            out = []
            for r in rows:
                if r["from_me"] and norm_id(chat) in self.self_ids and private_statement(r["text"]):
                    continue
                if r["msg_id"] == exclude_msg_id or is_bot_text(r["text"]) or re.search(r"(?i)\bteam\s+[-\w]+\s+(?:remember|ask)\b", r["text"]):
                    continue
                out.append(
                    {"who": "me" if r["from_me"] else (r["sender_name"] or "user"), "text": str(r["text"])[:200]}
                )
                if len(out) >= limit:
                    break
            return list(reversed(out))
        finally:
            conn.close()

    def latest_position(self) -> int | None:
        conn = self._open_db()
        if not conn:
            return None
        try:
            return conn.execute("SELECT COALESCE(MAX(rowid),0) FROM messages").fetchone()[0]
        finally:
            conn.close()

    def list_recent_messages(self, limit: int = 20, *, after: int | None = None) -> list[dict[str, Any]]:
        conn = self._open_db()
        if not conn:
            return []
        try:
            columns = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
            visible = " AND deleted_for_me = 0" if "deleted_for_me" in columns else ""
            caption = "media_caption" if "media_caption" in columns else "''"
            quote = "quoted_msg_id" if "quoted_msg_id" in columns else "''"
            flags = " OR ".join(
                f"coalesce({field},0)>0" for field in ("is_forwarded", "forwarding_score") if field in columns
            ) or "0"
            media = "media_type" if "media_type" in columns else "''"
            ordering = "ORDER BY ts DESC" if after is None else "AND rowid > ? ORDER BY rowid ASC"
            rows = conn.execute(
                "SELECT rowid AS pos, msg_id, chat_jid, chat_name, sender_jid, sender_name, from_me, text, ts, "
                f"{caption} AS caption,{quote} AS quoted, ({flags}) AS forwarded, {media} AS media "
                f"FROM messages WHERE (text != '' OR {caption} != '') AND revoked = 0"
                + visible
                + " "
                + ordering
                + " LIMIT ?",
                (limit,) if after is None else (after, limit),
            ).fetchall()
            return [
                {
                    "pos": r["pos"],
                    "id": str(r["msg_id"] or ""),
                    "chat": str(r["chat_jid"] or ""),
                    "chatName": str(r["chat_name"] or ""),
                    "senderJid": str(r["sender_jid"] or ""),
                    "sender": self.resolve_sender(str(r["sender_jid"] or "")),
                    "who": "me" if r["from_me"] else str(r["sender_name"] or ""),
                    "fromMe": bool(r["from_me"]),
                    "text": str(r["text"] or r["caption"] or ""),
                    "quoted_id": str(r["quoted"] or ""),
                    "forwarded": bool(r["forwarded"]),
                    "media": bool(r["media"] or not r["text"]),
                    "ts": r["ts"],
                    "isGroup": str(r["chat_jid"] or "").endswith("@g.us"),
                }
                for r in rows
            ]
        except Exception:
            return []
        finally:
            conn.close()

    def lookup(self, chat, mid):
        db = self._open_db()
        if not db:
            return None
        try:
            row = db.execute(
                "SELECT * FROM messages WHERE chat_jid=? AND msg_id=? AND revoked=0", (chat, mid)
            ).fetchone()
            if not row or dict(row).get("deleted_for_me"):
                return None
            return {
                "text": str(row["text"] or dict(row).get("media_caption") or "")[:1200],
                "fromMe": bool(row["from_me"]),
                "who": row["sender_name"] or "",
            }
        finally:
            db.close()

    async def voice(self, chat, mid):
        db = self._open_db()
        if not db:
            return ""
        try:
            row = db.execute(
                "SELECT * FROM messages WHERE chat_jid=? AND msg_id=? AND revoked=0", (chat, mid)
            ).fetchone()
            data = dict(row) if row else {}
        finally:
            db.close()
        if (
            data.get("deleted_for_me")
            or data.get("media_type") not in ("audio", "ptt", "voice")
            or not data.get("local_path")
        ):
            return ""
        path = (self.wacli_db.parent / data["local_path"]).resolve()
        if not path.is_relative_to((self.wacli_db.parent / "media").resolve()):
            return ""
        return await self.transcribe(path)

    def resolve_sender(self, jid: str) -> str:
        num = norm_id(jid)
        if not jid.endswith("@lid"):
            return num
        conn = self._open_db()
        if not conn:
            return num
        try:
            row = conn.execute("SELECT phone FROM lid_map WHERE lid = ? OR jid = ? LIMIT 1", (jid, jid)).fetchone()
            return norm_id(row["phone"]) if row and row["phone"] else num
        except Exception:
            return num
        finally:
            conn.close()

    async def transcribe(self, audio_path: Path) -> str:
        if not self.transcribe_bin.is_file() or not audio_path.is_file():
            return ""
        proc = await asyncio.create_subprocess_exec(
            str(self.transcribe_bin),
            str(audio_path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out_b, _ = await asyncio.wait_for(proc.communicate(), timeout=90.0)
        except (TimeoutError, asyncio.CancelledError):
            proc.kill()
            await proc.wait()
            raise
        if proc.returncode:
            return ""
        raw = out_b.decode("utf-8", "replace").strip()
        try:
            return str(json.loads(raw)["text"]).strip()
        except (ValueError, TypeError, KeyError):
            return raw

    def _lock_wait(self) -> str:
        # wacli delegates to the connected sync process only after the store lock attempt.
        return "0s" if self.wacli_db.with_name(".send.sock").is_socket() else "5s"

    async def react_started(self, chat: str, mid: str, sender_jid: str) -> bool:
        if "@" not in chat or norm_id(chat) in self.self_ids:
            return False
        args = [
            "send",
            "react",
            "--to",
            chat,
            "--id",
            mid,
            "--reaction",
            "👀",
            "--lock-wait",
            self._lock_wait(),
            "--post-send-wait",
            "0s",
            "--json",
        ]
        if chat.endswith("@g.us"):
            if "@" not in sender_jid:
                return False
            args.extend(["--sender", sender_jid])
        if self.dry_run:
            self.sent_log.append({"chat": chat, "reaction": "👀", "reply_to": mid})
            return True
        proc = await asyncio.create_subprocess_exec(
            "wacli", *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL
        )
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=10)
        except (TimeoutError, asyncio.CancelledError):
            if proc.returncode is None:
                proc.kill()
            await proc.wait()
            raise
        return proc.returncode == 0 and json.loads(out).get("success") is True

    async def send_text(
        self, chat: str, text: str, *, reply_to: str | None = None, max_parts: int = 3, acknowledgment: bool = False
    ) -> list[str]:
        clean = strip_t3_links(text)
        parts, truncated = chunk_reply(clean, max_parts=max_parts)
        if truncated and parts:
            parts[-1] = parts[-1][:3450] + "\n…(truncated)"
        if self.dry_run:
            for p in parts:
                self.sent_log.append({"chat": chat, "text": p, "reply_to": reply_to})
            return [f"dry-{len(self.sent_log)}"]
        sent_ids: list[str] = []
        for idx, p in enumerate(parts):
            wait = self._lock_wait()
            args = ["send", "text", "--to", chat, "--message", p, "--json", "--lock-wait", wait, "--no-preview"]
            # The persistent sync process stays connected to handle retry receipts.
            if acknowledgment or wait == "0s":
                args.extend(["--post-send-wait", "0s"])
            if norm_id(chat) in self.self_ids:
                args.append("--allow-self")
            if idx == 0 and reply_to:
                args.extend(["--reply-to", reply_to])
            proc = await asyncio.create_subprocess_exec(
                "wacli", *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
            )
            try:
                out_b, _ = await asyncio.wait_for(proc.communicate(), timeout=30.0)
            except (TimeoutError, asyncio.CancelledError):
                if proc.returncode is None:
                    proc.kill()
                await proc.wait()
                raise
            if proc.returncode:
                raise RuntimeError("wacli did not confirm delivery")
            result = json.loads(out_b)
            data = result.get("data") or result
            mid = next(
                (data[k] for k in ("id", "ID", "message_id", "messageId", "MsgID", "msg_id") if data.get(k)), None
            )
            if not mid or result.get("success") is False:
                raise RuntimeError("Missing WhatsApp message receipt")
            sent_ids.append(str(mid))
        return sent_ids
