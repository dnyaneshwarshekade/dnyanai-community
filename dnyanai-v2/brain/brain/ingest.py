"""Incremental ingestion from bridge state, git commits, wacli chats, T3 threads, and Claude memory."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import sqlite3
import time
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .capture import owner_chats, private_chat_note
from .config import BrainConfig
from .extract import (
    EXTRACT_SCHEMA,
    EXTRACT_SYSTEM,
    ask_claude,
    exchanges,
    memory_kind,
    new_messages,
    parse_memory_file,
    project_for,
    request_only,
    transcript_chunks,
    valid_memories,
)
from .index import PREFIX, STATS, BrainStore
from .lifecycle import changed
from .llm import resolve_brain_routes
from .night import resolve_chats
from .owner import OwnerEdits
from .security import clean_memory_text, exclude_from_context, sha16
from .threadlog import ThreadLog

log = logging.getLogger("dnyanai.ingest")
# "Hermes CLI" is the title old API-client threads still carry.
HELPER_THREAD_RE = re.compile(r"^(?:DnyanAI Bridge helper|DnyanAdmin helper|wa-bridge helper|wa-admin helper|dnyanbrain helper|API client|Hermes CLI)", re.IGNORECASE)


def _decode(v: Any) -> str:
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    return str(v) if v is not None else ""


def _parse_iso_ms(val: Any) -> int:
    if not val:
        return 0
    try:
        return int(datetime.fromisoformat(str(val).replace("Z", "+00:00")).timestamp() * 1000)
    except Exception:
        return 0


async def _run_cmd(cmd: str, args: list[str], *, timeout_s: float = 120.0) -> str:
    proc = await asyncio.create_subprocess_exec(
        cmd, *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out_b, err_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
    except TimeoutError as exc:
        proc.kill()
        await proc.wait()
        raise TimeoutError(f"{cmd} {args[0]} timed out") from exc
    if proc.returncode != 0:
        err = err_b.decode("utf-8", "replace")[:300]
        raise RuntimeError(f"{cmd} {args[0]}: {err}")
    return out_b.decode("utf-8", "replace")


def _reply_parts(text: str, size: int = 720) -> Iterator[str]:
    """Split redacted text near a word boundary without losing any characters."""
    start = 0
    while start < len(text):
        end = start + size
        if end < len(text):
            split = max(text.rfind(sep, end - 120, end) for sep in (" ", "\n"))
            if split >= start:
                end = split + 1
        yield text[start:end]
        start = end


async def _thread_messages(tid: str) -> list[dict[str, Any]]:
    # The CLI returns a suffix. Never checkpoint a partial history as complete.
    limit = 1000
    while True:
        raw = await _run_cmd("t3", ["thread", "show", tid, "--messages", str(limit), "--json"])
        data = json.loads(raw)
        messages = data.get("messages")
        if not isinstance(messages, list) or not messages or data.get("thread", {}).get("status") == "running":
            raise ValueError("no completed T3 snapshot")
        if len(messages) < limit:
            return messages
        limit *= 2


class BrainIngestor:
    """Orchestrates incremental ingestion across all local knowledge sources."""

    def __init__(
        self,
        *,
        cfg: BrainConfig,
        store: BrainStore,
        owner: OwnerEdits,
        thread_log: ThreadLog,
        llm: Any = None,
        on_new_data: Callable[[str], Any] | None = None,
    ) -> None:
        self.cfg = cfg
        self.store = store
        self.owner = owner
        self.thread_log = thread_log
        self.llm = llm
        self.on_new_data = on_new_data or (lambda _reason: None)
        self.ingesting = False
        self._thread_lock = asyncio.Lock()
        self.extracting = False

    async def _cursor(self, name: str, val: int | None = None) -> int:
        key = f"brain:cursor:{name}"
        if val is None:
            raw = await self.store.redis.get(key)
            return int(_decode(raw) or 0)
        await self.store.redis.set(key, str(val))
        return val

    async def ingest_bridge_history(self) -> int:
        if not self.cfg.bridge_state.is_file():
            return 0
        try:
            st = json.loads(self.cfg.bridge_state.read_text(encoding="utf-8"))
        except Exception:
            return 0
        docs: list[dict[str, Any]] = []
        for h in st.get("history") or []:
            undone = bool(h.get("undone"))
            failed = h.get("status") == "failed"
            kind = "correction" if (undone or failed) else "task"
            who = h.get("who") or "someone"
            task = clean_memory_text(h.get("task") or "", 80)
            title = (
                f"Undone WhatsApp task by {who}: {task}"
                if undone
                else (f"Failed WhatsApp task by {who}: {task}" if failed else f"WhatsApp task by {who} ({h.get('status')})")
            )
            commits = h.get("commits") or []
            commit_line = ""
            if commits:
                commit_line = "\nCommits: " + "; ".join(f"{c.get('sha')} {c.get('subject')}" for c in commits)
            status_str = "undone (reverted)" if undone else str(h.get("status") or "")
            docs.append({
                "id": ("correction:" if (undone or failed) else "task:") + sha16(f"{h.get('threadId')}:{h.get('at')}"),
                "kind": kind,
                "project": h.get("project") or "none",
                "chat": h.get("chat") or "none",
                "ts": h.get("at") or int(time.time() * 1000),
                "ref": h.get("threadId") or "",
                "title": title,
                "text": clean_memory_text(f"Request: {h.get('task')}\nStatus: {status_str}{commit_line}"),
            })
        return await self.store.upsert(docs, is_locked=self.owner.locked)

    async def ingest_lessons_and_facts(self) -> int:
        docs: list[dict[str, Any]] = []
        st: dict[str, Any] = {}
        bcfg: dict[str, Any] = {}
        if self.cfg.bridge_state.is_file():
            try:
                st = json.loads(self.cfg.bridge_state.read_text(encoding="utf-8"))
            except Exception:
                pass
        if self.cfg.bridge_config.is_file():
            try:
                bcfg = json.loads(self.cfg.bridge_config.read_text(encoding="utf-8"))
            except Exception:
                pass

        for lesson in (st.get("autopilot") or {}).get("lessons") or []:
            outcome = lesson.get("outcome")
            is_corr = outcome in ("rejected", "fix-failed", "not-fixed")
            finding = str(lesson.get("finding") or "")
            note = f"\nOwner note: {lesson['note']}" if lesson.get("note") else ""
            docs.append({
                "id": ("correction:lesson:" if is_corr else "lesson:") + sha16(f"{lesson.get('at')}:{finding}:{outcome}"),
                "kind": "correction" if is_corr else "lesson",
                "project": "wa-t3-bridge",
                "ts": lesson.get("at") or int(time.time() * 1000),
                "ref": finding,
                "title": f"Autopilot {outcome}: {clean_memory_text(finding, 80)}",
                "text": clean_memory_text(
                    f"Finding: {finding}\nAction: {lesson.get('action') or 'none'} ({lesson.get('command') or '-'})\n"
                    f"Outcome: {outcome}{note}"
                ),
            })

        people: dict[str, dict[str, Any]] = {}
        for h in st.get("history") or []:
            who = h.get("who")
            if not who or who == "me":
                continue
            rec = people.setdefault(who, {"sender": h.get("sender"), "projects": set(), "recent": [], "count": 0, "lastAt": 0})
            rec["count"] += 1
            if h.get("project"):
                rec["projects"].add(h["project"])
            if h.get("task"):
                rec["recent"].append(clean_memory_text(h["task"], 70))
            rec["lastAt"] = max(rec["lastAt"], int(h.get("at") or 0))

        roles = bcfg.get("roles") or {}
        default_role = bcfg.get("defaultRole") or "dev"
        for who, rec in people.items():
            slug = re.sub(r"[^a-z0-9]+", "_", who.lower()).strip("_")
            if not slug:
                continue
            role = roles.get(rec["sender"], default_role)
            projs = ", ".join(sorted(rec["projects"])) or "default"
            topics = " | ".join(rec["recent"][-4:])
            docs.append({
                "id": f"fact:person:{slug}",
                "kind": "fact",
                "project": "none",
                "ts": rec["lastAt"] or int(time.time() * 1000),
                "ref": rec["sender"] or who,
                "title": f"Teammate profile: {who} ({role})",
                "text": clean_memory_text(
                    f'{who} has role "{role}", {rec["count"]} tasks across projects [{projs}]. Recent topics: {topics}'
                ),
            })

        return await self.store.upsert(docs, is_locked=self.owner.locked)

    async def ingest_commits(self) -> int:
        n = 0
        for project, repo in self.cfg.repos.items():
            if not Path(repo).exists():
                continue
            try:
                out = await _run_cmd(
                    "git",
                    ["-C", repo, "log", f"--since={self.cfg.commit_days}.days", "--format=%x1e%H%x1f%an%x1f%at%x1f%s%x1f%b", "--name-only"],
                )
            except Exception as exc:
                log.warning("git log failed for %s: %s", project, exc)
                continue
            docs: list[dict[str, Any]] = []
            for rec in (r for r in out.split("\x1e") if r.strip()):
                lines = [ln for ln in rec.split("\n") if ln]
                if not lines:
                    continue
                parts = lines[0].split("\x1f")
                if len(parts) < 4:
                    continue
                commit_hash, author, at_s, subject = parts[0], parts[1], parts[2], parts[3]
                body = parts[4] if len(parts) > 4 else ""
                files = lines[1:26]
                docs.append({
                    "id": "commit:" + commit_hash[:12],
                    "kind": "commit",
                    "project": project,
                    "ts": int(float(at_s or 0) * 1000),
                    "ref": commit_hash[:7],
                    "title": f"Commit {commit_hash[:7]} by {author}: {subject}",
                    "text": clean_memory_text(f"{subject}\n{body}\nFiles: {', '.join(files)}"),
                })
            n += await self.store.upsert(docs, is_locked=self.owner.locked)
        return n

    async def ingest_threads(self) -> int:
        async with self._thread_lock:
            return await self._sync_conversations()

    async def _sync_conversations(self) -> int:
        # A per-thread revision allows backfill and retries independently of list order.
        key = self.thread_log.reply_key
        seen = {_decode(k): _decode(v) for k, v in (await self.store.redis.hgetall(key)).items()}
        n = 0
        for proj in self.cfg.t3_projects:
            try:
                raw = await _run_cmd("t3", ["thread", "list", "--project", proj, "--json"])
                parsed = json.loads(raw)
            except Exception as exc:
                log.warning("t3 list failed for %s: %s", proj, exc)
                continue
            threads = parsed if isinstance(parsed, list) else (parsed.get("threads") or [])
            # Retry failures after untouched work so a broken thread cannot block backfill.
            pending = [
                t for t in threads
                if not HELPER_THREAD_RE.match(t.get("title") or "")
                and t.get("status") != "running"
                and (not t.get("updatedAt") or seen.get(t["threadId"]) != t["updatedAt"])
            ]
            pending.sort(key=lambda t: seen.get(t["threadId"], ""))
            for t in pending[:80]:
                tid = t["threadId"]
                try:
                    msgs = await _thread_messages(tid)
                    hint = proj
                    if re.search(r"/apps/?$", proj):
                        hint = f"{t.get('title', '')} {json.dumps(msgs)[:4000]}"
                    project = project_for(hint)
                    docs = []
                    turns = exchanges(msgs, all_replies=True)
                    # A user-only snapshot is a valid read. Its first reply changes updatedAt.
                    if not turns and any(m.get("role") == "assistant" and m.get("text") for m in msgs):
                        raise ValueError("assistant text without a matching request")
                    for idx, turn in enumerate(turns):
                        base = f"t3:{sha16(tid)}:{idx}"
                        if await self.owner.locked(base):
                            continue
                        request = clean_memory_text(request_only(turn["text"]), 240)
                        reply = clean_memory_text(turn["reply"], None)
                        for part, passage in enumerate(_reply_parts(reply)):
                            docs.append({
                                "id": base if not part else f"{base}:{part}",
                                "kind": "conversation",
                                "source": "thread",
                                "project": project,
                                "ts": _parse_iso_ms(t.get("updatedAt")),
                                "ref": tid,
                                "title": f'T3 "{clean_memory_text(t.get("title"), 80)}"',
                                "text": f"T3 assistant: {passage}\nRequest: {request}",
                            })
                    for start in range(0, len(docs), 32):
                        n += await self.store.upsert(
                            docs[start:start + 32], is_locked=self.owner.locked, strict=True,
                        )
                    # Only a complete snapshot may remove obsolete ordinal suffixes.
                    if turns:
                        keep={d["id"] for d in docs}
                        async for old in self.store.redis.scan_iter(match=PREFIX+"t3:"+sha16(tid)+":*",count=500):
                            mid=_decode(old)[len(PREFIX):]
                            if mid not in keep and not await self.owner.locked(mid):
                                await self.store.redis.delete(old)
                                await changed(self.store.redis,mid,"remove")
                    if t.get("updatedAt"):
                        await self.store.redis.hset(key, tid, t["updatedAt"])
                except Exception as exc:
                    log.warning("T3 conversation %s failed: %s", tid, str(exc)[:160])
                    await self.store.redis.hset(key, tid, f"failed:{int(time.time())}")
        return n

    async def ingest_llm_memory(self) -> int:
        if not self.cfg.claude_projects.is_dir():
            return 0
        docs: list[dict[str, Any]] = []
        for slug_dir in self.cfg.claude_projects.iterdir():
            mem_dir = slug_dir / "memory"
            if not mem_dir.is_dir():
                continue
            for file_path in mem_dir.glob("*.md"):
                if file_path.name == "MEMORY.md":
                    continue
                try:
                    parsed = parse_memory_file(file_path.read_text(encoding="utf-8"))
                except Exception:
                    continue
                if not parsed or not parsed.get("body"):
                    continue
                docs.append({
                    "id": "llm:" + sha16(str(file_path)),
                    "kind": memory_kind(parsed["type"]),
                    "project": project_for(slug_dir.name),
                    "ts": round(file_path.stat().st_mtime * 1000),
                    "ref": "claude-memory:" + (parsed["name"] or file_path.name),
                    "title": f"Claude memory: {clean_memory_text(parsed['description'] or parsed['name'] or file_path.name, 150)}",
                    "text": clean_memory_text(f"{parsed['description']}\n{parsed['body']}", None),
                })

        keep = {PREFIX + d["id"] for d in docs}
        async for k in self.store.redis.scan_iter(match=PREFIX + "llm:*", count=1000):
            k_str = _decode(k)
            if k_str not in keep and not await self.owner.locked(k_str[len(PREFIX):]):
                # A missing file can mean a partial mount. Queue it for owner confirmation.
                await self.store.redis.sadd("brain:missing",k_str[len(PREFIX):])
        return await self.store.upsert(docs, is_locked=self.owner.locked)

    async def ingest_thread_memories(
        self,
        limit: int | None = None,
        *,
        via: str = "day",
        sync_replies: bool = False,
        on_progress: Callable[[int, int, str, int], Any] | None = None,
    ) -> int:
        x = self.cfg.extract
        if not x.enabled or self.extracting:
            return 0
        self.extracting = True
        per_run = limit if limit is not None else x.per_run
        try:
            if sync_replies:
                await self.ingest_threads()
            raw_seen = await self.store.redis.hgetall(self.thread_log.read_key)
            seen = {_decode(k): _decode(v) for k, v in (raw_seen or {}).items()}
            queue: list[dict[str, Any]] = []
            now_ms = time.time() * 1000.0
            for proj in x.projects:
                try:
                    raw = await _run_cmd("t3", ["thread", "list", "--project", proj, "--json"])
                    parsed = json.loads(raw)
                except Exception as exc:
                    log.warning("t3 list failed: %s", exc)
                    continue
                for t in parsed if isinstance(parsed, list) else (parsed.get("threads") or []):
                    prev = json.loads(seen.get(t["threadId"], "{}") or "{}")
                    if (
                        HELPER_THREAD_RE.match(t.get("title") or "")
                        or t.get("status") == "running"
                        or prev.get("updatedAt") == t.get("updatedAt")
                    ):
                        continue
                    updated_ms = _parse_iso_ms(t.get("updatedAt"))
                    if now_ms - updated_ms < x.idle_minutes * 60_000:
                        continue
                    queue.append({**t, "proj": proj, "prev": prev, "updatedMs": updated_ms})

            # Oldest successful cursor first. Keep delayed retries behind fresh work.
            queue.sort(key=lambda t: (t["prev"].get("retryAt", 0), t["updatedMs"]))
            x.work_dir.mkdir(parents=True, exist_ok=True)
            n = 0
            failed_in_row = 0
            waiting = len(queue)
            batch = [t for t in queue if t["prev"].get("retryAt", 0) <= now_ms][:per_run]
            await self.thread_log.set_pending(waiting)

            for idx, t in enumerate(batch):
                if on_progress:
                    on_progress(idx, len(batch), clean_memory_text(t.get("title") or "Untitled thread", 120), n)
                try:
                    msgs = await _thread_messages(t["threadId"])
                    fresh = new_messages(msgs, t["prev"].get("runId"))
                    proj_hint = (
                        f"{t.get('title', '')} {json.dumps(msgs)[:4000]}"
                        if re.search(r"/apps/?$", t["proj"])
                        else t["proj"]
                    )
                    project = project_for(proj_hint)
                    chunks = transcript_chunks(fresh)
                    learned: list[dict[str, str]] = []
                    used_llm: dict[str, Any] = {"provider": x.provider, "model": x.model}
                    progress_key="brain:extract:batch:"+sha16(t["threadId"])
                    for ch in chunks:
                        batch_id=sha16(project+"|"+ch)
                        if await self.store.redis.sismember(progress_key,batch_id):
                            continue
                        prompt = f"Session title: {clean_memory_text(t.get('title'), 120)}\nProject: {project}\n\n{clean_memory_text(ch, 30_000)}"
                        if self.llm is not None:
                            res_json, used_llm = await self.llm.run_json(
                                "learn",
                                prompt,
                                chain=([s for s in resolve_brain_routes(self.cfg)["learn"]["chain"] if s["provider"]!="freellmapi"] if project.lower() in {p.lower() for p in self.cfg.qa.private_projects} else None),
                                system=EXTRACT_SYSTEM,
                                schema=EXTRACT_SCHEMA,
                                cwd=x.work_dir,
                            )
                            found = valid_memories(res_json.get("memories"))
                        else:
                            found = await ask_claude(
                                prompt,
                                model=x.model,
                                cwd=x.work_dir,
                                provider=x.provider,
                                options=x.options,
                                fallbacks=x.fallbacks,
                            )
                        for m in found:
                            text = clean_memory_text(m["text"], 900)
                            doc = {
                                "legacyId": "distilled:" + sha16(text),
                                "id": "distilled:" + sha16(project+"|"+t["threadId"]+"|"+text),
                                "kind": m["kind"],
                                "project": project,
                                "ts": t["updatedMs"],
                                "ref": t["threadId"],
                                "source": "thread",
                                "title": clean_memory_text(m["title"], 160),
                                "text": text,
                            }
                            if await self.store.save_distilled(doc, is_locked=self.owner.locked):
                                n += 1
                                learned.append({"id": doc["id"], "kind": doc["kind"], "title": doc["title"]})

                        await self.store.redis.sadd(progress_key,batch_id)
                    last_run = msgs[-1].get("runId") if msgs else t["prev"].get("runId")
                    await self.store.redis.hset(
                        self.thread_log.read_key,
                        t["threadId"],
                        json.dumps({"updatedAt": t.get("updatedAt"), "runId": last_run}),
                    )
                    await self.store.redis.delete(progress_key)
                    if chunks:
                        await self.thread_log.add({
                            "at": int(time.time() * 1000),
                            "threadId": t["threadId"],
                            "title": clean_memory_text(t.get("title") or "Untitled thread", 120),
                            "project": project,
                            "turns": len(exchanges(fresh)),
                            "calls": len(chunks),
                            "via": via,
                            "provider": used_llm.get("provider"),
                            "model": used_llm.get("model"),
                            "memories": learned,
                        })
                    waiting -= 1
                    await self.thread_log.set_pending(waiting)
                    failed_in_row = 0
                except Exception as exc:
                    log.warning("extract %s failed: %s", t["threadId"], str(exc)[:200])
                    fails = int(t["prev"].get("fails") or 0) + 1
                    rec_val = {
                        **t["prev"], "fails": fails,
                        "retryAt": int(time.time() * 1000) + min(3600, 60 * 2 ** min(fails, 6)) * 1000,
                    }
                    await self.store.redis.hset(self.thread_log.read_key, t["threadId"], json.dumps(rec_val))
                    failed_in_row += 1
                    if failed_in_row >= 3:
                        raise RuntimeError(f"stopped after 3 failures: {str(exc)[:100]}") from exc
            return n
        finally:
            self.extracting = False

    async def catch_up_threads(self, on_progress: Callable[[int, int, str, int], Any] | None = None) -> int:
        for _ in range(120):
            if not self.extracting:
                break
            await asyncio.sleep(5.0)
        if self.extracting:
            raise RuntimeError("the 15-minute run is still reading threads")
        return await self.ingest_thread_memories(
            self.cfg.night.max_threads, via="night", sync_replies=True, on_progress=on_progress,
        )

    async def ingest_chats(self) -> int:
        if not self.cfg.chats or not self.cfg.wacli_db.is_file():
            return 0
        db = sqlite3.connect(f"file:{self.cfg.wacli_db}?mode=ro", uri=True)
        n = 0
        try:
            owners = owner_chats(self.cfg.bridge_config)
            for c in resolve_chats(db, self.cfg.chats):
                jid = c["jid"]
                project = c["project"]
                since = max(await self._cursor("chats:" + jid), int(time.time()) - self.cfg.chat_days * 86400)
                tie_key="brain:cursor:chats:"+jid+":tie"
                tie=_decode(await self.store.redis.get(tie_key))
                rows = db.execute(
                    "SELECT msg_id, sender_name, from_me, ts, text FROM messages "
                    "WHERE chat_jid = ? AND (ts,msg_id) > (?,?) AND text != '' ORDER BY ts,msg_id LIMIT 5000",
                    (jid, since,tie),
                ).fetchall()
                windows: list[dict[str, Any]] = []
                for msg_id, sender_name, from_me, ts, text in rows:
                    if exclude_from_context(text) or private_chat_note(owners, jid, from_me, text):
                        continue
                    row_obj = {"msg_id": msg_id, "sender_name": sender_name, "from_me": from_me, "ts": ts, "text": text}
                    if windows and ts - windows[-1]["last"] < 1800 and len(windows[-1]["lines"]) < 40:
                        windows[-1]["lines"].append(row_obj)
                        windows[-1]["last"] = ts
                    else:
                        windows.append({"lines": [row_obj], "last": ts})


                docs = [
                    {
                        "id": "chat:" + sha16(jid + w["lines"][0]["msg_id"]),
                        "kind": "chat",
                        "project": project,
                        "chat": jid,
                        "ts": w["lines"][0]["ts"] * 1000,
                        "ref": w["lines"][0]["msg_id"],
                        "title": f"WhatsApp discussion ({len(w['lines'])} msgs)",
                        "text": clean_memory_text(
                            "\n".join(
                                f"{'me' if r['from_me'] else (r['sender_name'] or 'someone')}: {r['text']}"
                                for r in w["lines"]
                            ),
                            None,
                        ),
                    }
                    for w in windows

                ]
                n += await self.store.upsert(docs, is_locked=self.owner.locked,strict=True)
                if rows:
                    await self._cursor("chats:" + jid, rows[-1][3])
                    await self.store.redis.set(tie_key,str(rows[-1][0]))
        finally:
            db.close()
        return n

    async def ingest_all(self, reason: str) -> dict[str, Any]:
        if self.ingesting:
            return {"skipped": True}
        self.ingesting = True
        t0 = time.monotonic()
        res: dict[str, Any] = {}
        try:
            steps = (
                ("history", self.ingest_bridge_history),
                ("lessonsAndFacts", self.ingest_lessons_and_facts),
                ("commits", self.ingest_commits),
                ("chats", self.ingest_chats),
                ("threads", self.ingest_threads),
                ("llmMemory", self.ingest_llm_memory),
                ("threadMemories", self.ingest_thread_memories),
            )
            for name, fn in steps:
                try:
                    res[name] = await fn()
                except Exception as exc:
                    res[name] = "error: " + str(exc)[:120]
                    log.warning("ingest %s failed: %s", name, exc)
            await self.store.redis.hset(
                STATS,
                mapping={
                    "last_ingest_at": datetime.now(UTC).isoformat(),
                    "last_ingest": json.dumps(res),
                },
            )
            log.info("ingest (%s) in %.1fs: %s", reason, time.monotonic() - t0, res)
            if any(isinstance(v, int) and v > 0 for v in res.values()):
                self.on_new_data("after ingest")
            return res
        finally:
            self.ingesting = False
