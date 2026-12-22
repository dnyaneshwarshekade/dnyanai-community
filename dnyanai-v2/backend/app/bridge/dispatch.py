"""One dispatch path shared by manual actions and timer ticks."""

from __future__ import annotations

import re
import time
import uuid
from typing import TYPE_CHECKING

from fastapi import HTTPException

from app.bridge.access import access
from app.bridge.scheduler import HOUR_MS, check_report
from app.routing.capacity import defer_until
from app.routing.fast_path import schedule_gate

if TYPE_CHECKING:
    from app.bridge.core import BridgeCore


class Dispatch:
    def __init__(self, core: BridgeCore):
        self.core = core

    def queue(self, entry, *, manual=False):
        if not entry.get("chat") or not str(entry.get("task") or "").strip():
            raise HTTPException(409, "Schedule has no destination or task")
        if entry.get("repeat") == "every" and int(entry.get("everyMs") or 0) < 120000:
            raise HTTPException(409, "Invalid schedule interval")
        if entry.get("kind") == "assessment" and entry.get("endedAt"):
            raise HTTPException(409, "Use a new owner request to repeat an assessment")
        sid = str(entry["id"])
        runs = self.core.state["scheduleRuns"]
        if any(
            str(r.get("id")) == sid and r.get("status") in ("running", "queued", "retrying", "uncertain") for r in runs
        ):
            raise HTTPException(409, "Schedule is busy or needs reconciliation")
        occurrence = entry["at"]
        if manual and (entry["repeat"] != "once" or entry.get("endedAt")):
            occurrence = uuid.uuid4().hex
        key = f"schedule:{sid}:{occurrence}"
        job = {
            "key": key,
            "id": sid,
            "entry": dict(entry),
            "manual": manual,
            "createdAt": int(time.time() * 1000),
            "status": "queued",
            "attempt": 1,
            "task": entry["task"],
            "chat": entry["chat"],
            "kind": entry.get("kind", "task"),
            "dueAt": int(time.time() * 1000) if manual else entry["at"],
        }
        if not self.core.journal.enqueue(key, "schedule", job):
            raise HTTPException(409, "Occurrence already recorded")
        return job

    async def run(self, job):
        core = self.core
        key, entry = job["key"], job["entry"]
        runs = core.state["scheduleRuns"]
        existing = next((r for r in runs if r.get("key") == key), None)
        if existing is None:
            runs.append(job)
        else:
            job = existing
        live = next((e for e in core.state["schedules"] if str(e["id"]) == job["id"]), None)
        if not core.journal.claim(key):
            return False
        monitor = entry.get("kind") == "monitor"
        if not live and entry.get("endedAt"):
            live = dict(entry)
            live.pop("endReason", None)
        if monitor:
            job["check"] = entry.get("checks", 0) + 1
            job["final"] = bool(entry.get("endedAt")) or entry["at"] >= entry["until"]
            if live:
                live["checks"] = job["check"]
        if (
            live
            and not entry.get("endedAt")
            and live["at"] == entry["at"]
            and (not job["manual"] or entry["repeat"] == "once")
        ):
            if entry.get("kind") == "assessment":
                core.scheduler.archive(live, "running")
            else:
                core.scheduler.advance(live)
        job["status"] = "running"
        core.persist_state()
        max_fails = core.scheduler.limits()["pauseAfterFailures"]
        try:
            if entry.get("source") == "whatsapp":
                cfg = core.store.read()
                grant = access(cfg, entry["chat"], entry["sender"], entry.get("chatName", ""))
                if (
                    not grant
                    or grant[0] != entry["role"]
                    or (
                        entry["role"] != "admin"
                        and entry["project"] != (grant[1].get("project") or cfg.get("defaultProject"))
                    )
                ):
                    job["status"] = "denied"
                    if live:
                        live.update(paused=True, pausedWhy="Sender permissions changed")
                    return False
            if entry.get("kind") == "assessment":
                result = await core.assessments.scheduled(entry, key)
                job.update(result)
                delivered = result["delivery"] == "sent"
                job["status"] = "completed" if delivered and result["analysis"] == "llm" else "failed"
                if result["delivery"] == "unconfirmed":
                    job["status"] = "uncertain"
                job["summary"] = f"Assessment {result.get('analysis', 'held')} · Self {result['delivery']}"
                if result.get("receipt"):
                    job["summary"] += f" · receipt …{result['receipt']}"
                if delivered and result.get("analysis") == "fallback":
                    job["status"] = "fallback"
                return delivered
            if entry.get("kind") == "reminder":
                await core.deliver("reminder-run:" + key, entry["chat"], "⏰ " + entry["task"])
                job["status"] = "completed"
                return True
            mode = "ask" if monitor else entry.get("mode") or "run"
            if schedule_gate(entry["task"], mode) == "read-only":
                mode = "ask"
            rec = await core.handle_message(
                chat=entry["chat"],
                sender=str(entry.get("sender") or entry["chat"]),
                who=str(entry.get("who") or "scheduler"),
                task=entry["task"],
                project=entry.get("project"),
                role=entry.get("role") or "dev",
                mode=mode,
                approved=bool(entry.get("approved")),
                monitor=monitor,
                fresh=True,
                monitor_thread=entry.get("monitorThreadId") if monitor else None,
                scheduled=True,
                is_group=entry["chat"].endswith("@g.us"),
            )
            if rec is None:
                job["status"] = "failed"
            else:
                job["status"] = rec.status if rec.status != "completed" else rec.state.get("status", "completed")
                job["runId"] = str(rec.run_id)
                if rec.state.get("threadId"):
                    job["threadId"] = rec.state["threadId"]
                    if monitor and live:
                        live["monitorThreadId"] = job["threadId"]
                if job["status"] == "failed" and rec.error == "T3 CLI unavailable before launch" and job["attempt"] < 3:
                    job.update(status="retrying", retryAt=core.scheduler.now_fn() + 300000 * job["attempt"])
                    return False
                if job["status"] == "failed" and rec.error == "T3 CLI unavailable before launch" and not monitor:
                    await core.deliver(
                        "exhausted:" + key,
                        entry["chat"],
                        f"Schedule #{job['id']} could not start after three attempts.",
                    )
                if monitor and live and live.get("endReason") != "cancelled":
                    reply = str(rec.state.get("reply") or rec.error or "")
                    match = re.search(r"(?im)^CHECK:\s*(ok|changed|problem|done|unknown)\s*\|\s*(.+)$", reply)
                    previous = live.get("lastVerdict")
                    job.update(
                        verdict=match[1].lower() if match else "unknown", summary=(match[2] if match else reply)[:400]
                    )
                    fails = live.get("fails", 0) + 1 if job["status"] == "failed" else 0
                    live.update(
                        lastVerdict=job["verdict"],
                        lastSummary=job["summary"],
                        lastRunAt=job["createdAt"],
                        lastStatus=job["status"],
                        fails=fails,
                    )
                    if fails >= max_fails:
                        live.update(paused=True, pausedWhy="Repeated check failures")
                    if job["verdict"] == "done" and live in core.state["schedules"]:
                        core.scheduler.archive(live, "condition-met")
                    report = check_report(
                        entry=live,
                        run=job,
                        previous=previous,
                        paused=fails >= max_fails,
                        runs=[r for r in runs if str(r.get("id")) == job["id"]],
                        tz=core.store.read().get("timeZone") or "Asia/Kolkata",
                        max_fails=max_fails,
                    )
                    if report:
                        await core.deliver("monitor:" + key, entry["chat"], report)
        except Exception:
            job["status"] = "uncertain"
            raise
        finally:
            if job["status"] == "running":
                job["status"] = "uncertain"
            if job["status"] != "retrying":
                job["endedAt"] = int(time.time() * 1000)
            if live and entry.get("kind") == "assessment":
                live.update(endReason=job["status"], lastSummary=job.get("summary", "No confirmed result"))
            if live and not monitor and job["status"] in ("failed", "completed"):
                failures = live.get("fails", 0) + 1 if job["status"] == "failed" else 0
                live.update(lastRunAt=job["createdAt"], lastStatus=job["status"], fails=failures)
                if failures >= max_fails:
                    live.update(paused=True, pausedWhy="Repeated failures")
            if live and live.get("endedAt") is None and live.get("endReason"):
                done = next((x for x in reversed(core.state["scheduleDone"]) if x["id"] == live["id"]), None)
                if done:
                    done.update(live)
            core.persist_state()
            core.journal.finish(key, job["status"])
        return True

    async def tick(self):
        count = 0
        for run in list(self.core.state["scheduleRuns"]):
            if run.get("status") != "retrying" or run["retryAt"] > self.core.scheduler.now_fn():
                continue
            current = next((e for e in self.core.state["schedules"] if e["id"] == run["id"]), None)
            if current and current.get("paused"):
                continue
            retry = {**run, "key": run["key"] + ":retry", "attempt": run["attempt"] + 1, "status": "queued"}
            retry.pop("retryAt", None)
            self.core.journal.enqueue(retry["key"], "schedule", retry)
            run["status"] = "failed"
            self.core.persist_state()
        for _, job in self.core.journal.queued("schedule"):
            if job.get("attempt", 1) > 1:
                for previous in self.core.state["scheduleRuns"]:
                    if previous.get("key", "") + ":retry" == job["key"] and previous["status"] == "retrying":
                        previous["status"] = "failed"
            count += await self.run(job)
        for entry in self.core.scheduler.due_entries():
            try:
                if self.core.scheduler.now_fn() - entry["at"] > 6 * HOUR_MS:
                    self.core.state["scheduleRuns"].append(
                        {
                            "id": entry["id"],
                            "key": f"missed:{entry['id']}:{entry['at']}",
                            "status": "missed",
                            "dueAt": entry["at"],
                            "entry": dict(entry),
                        }
                    )
                    self.core.scheduler.advance(entry)
                    self.core.persist_state()
                    continue
                now = self.core.scheduler.now_fn()
                if entry.get("capacityCheck", 0) > now:
                    continue
                check = None if entry.get("kind") == "assessment" else defer_until(self.core, entry, now)
                if check:
                    entry["capacityCheck"] = check
                    self.core.persist_state()
                    continue
                entry.pop("capacityCheck", None)
                count += await self.run(self.queue(entry))
            except HTTPException as exc:
                self.core._activity(f"Schedule {entry['id']} deferred: {exc.detail}")
        return count
