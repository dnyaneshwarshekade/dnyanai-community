"""Personal task dashboard. Recheck assignment before every mutation."""

from __future__ import annotations

import asyncio
import html
import os
import re
import time
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from fastapi import HTTPException

from app.security.redact import redact
from app.services.analysis_jobs import AnalysisJobs

FIELDS = (
    "name,notes,due_on,permalink_url,created_at,modified_at,completed,completed_at,"
    "projects.name,memberships.project.name,memberships.section.name,num_subtasks,parent.name,created_by.name,"
    "custom_fields.gid,custom_fields.name,custom_fields.display_value,custom_fields.date_value,assignee.gid"
)
LOCAL = UTC
HANDED_FIELDS = FIELDS + ",assignee.name"
REPLY_FIELDS = "name,permalink_url,modified_at,completed,projects.name,assignee.gid,assignee.name"
SPRINT = re.compile(r"^sprint\D*(\d+)", re.I)
# Service accounts that comment on almost every task. Kept apart so they do not hide what people wrote.
BOTS: set[str] = set()
# The id in a mention's link is a membership id, not the user's, so only html_text says who is meant.
MENTION = re.compile(r'<a href="([^"]+)" data-asana-gid="(\d+)"[^>]*data-asana-type="user"[^>]*>([^<]*)</a>')
REPLY_DAYS = 7


def is_bot(name):
    return (name or "").strip().lower() in BOTS


def due_of(task, fallback_gid=None):
    """A native due date always takes precedence over an optional mapped date."""
    if task.get("due_on"):
        return task["due_on"], "due"
    for field in task.get("custom_fields") or []:
        if fallback_gid and field.get("gid") == fallback_gid:
            day = (field.get("date_value") or {}).get("date")
            if day and re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
                return day, "custom"
    return None, None


def places(task):
    """Home project, current sprint, number of sprints so far and section. Asana lists projects in no useful order."""
    names = [p.get("name") for p in task.get("projects") or [] if p.get("name")]
    sprints = sorted((n for n in names if SPRINT.match(n)), key=lambda n: int(SPRINT.match(n)[1]))
    home = next((n for n in names if not SPRINT.match(n)), None)
    sprint = sprints[-1] if sprints else None
    sections = {
        (m.get("project") or {}).get("name"): (m.get("section") or {}).get("name")
        for m in task.get("memberships") or []
    }
    found = [sections.get(n) for n in (home, sprint) if n]
    named = [s for s in found if s and s.lower() != "untitled section"]
    return home or sprint, sprint, len(sprints), next(iter(named), None)


def shape(task, today, due_gid=None, context_gid=None):
    due, due_from = due_of(task, due_gid)
    context = next((f.get("display_value") for f in task.get("custom_fields") or []
                    if context_gid and f.get("gid") == context_gid), None)
    done = bool(task.get("completed"))
    bucket = (
        "done"
        if done
        else "nodate"
        if not due
        else "overdue"
        if due < today
        else "today"
        if due == today
        else "upcoming"
    )
    project, sprint, sprints, section = places(task)
    return {
        "gid": task["gid"],
        "name": task.get("name") or "(no name)",
        "url": task.get("permalink_url"),
        "due": due,
        "dueFrom": due_from,
        "contextLabel": str(context)[:60] if context else None,
        "completed": done,
        "bucket": bucket,
        "completedAt": task.get("completed_at"),
        "createdAt": task.get("created_at"),
        "modifiedAt": task.get("modified_at"),
        "section": section,
        "project": project,
        "sprint": sprint,
        "sprints": sprints,
        "createdBy": (task.get("created_by") or {}).get("name"),
        "parent": (task.get("parent") or {}).get("name"),
        "subtasks": task.get("num_subtasks") or 0,
        "fields": {
            f["name"]: str(f["display_value"])[:60] for f in task.get("custom_fields") or [] if f.get("display_value")
        },
        "snippet": " ".join(redact(task.get("notes") or "").split())[:200],
    }


def comment_text(story, me=None):
    """A comment as plain text, with names where Asana puts profile links."""
    text = story["text"]
    for href, gid, label in MENTION.findall(story.get("html_text") or ""):
        text = text.replace(href, "@me" if gid == me else html.unescape(label))
    return redact(text.strip())


def reply_item(task, comments, me, since):
    """The newest unanswered comment on a task. A person's comment wins over a later one from a bot."""

    def author(c):
        return (c.get("created_by") or {}).get("gid")

    def name(c):
        return (c.get("created_by") or {}).get("name")

    comments = sorted(comments, key=lambda c: c["created_at"])
    last_mine = max((i for i, c in enumerate(comments) if author(c) == me["gid"]), default=-1)
    unanswered = [c for c in comments[last_mine + 1 :] if c["created_at"] >= since]
    if not unanswered:
        return None
    people = [c for c in unanswered if not is_bot(name(c))]
    last = (people or unanswered)[-1]
    mentioned = any(
        gid == me["gid"] for c in people or unanswered for _, gid, _ in MENTION.findall(c.get("html_text") or "")
    )
    text = comment_text(last, me["gid"])
    owner = task.get("assignee") or {}
    return {
        "gid": task["gid"],
        "name": task.get("name") or "(no name)",
        "url": task.get("permalink_url"),
        "project": places(task)[0],
        "completed": bool(task.get("completed")),
        "mine": owner.get("gid") == me["gid"],
        "assignee": owner.get("name"),
        "by": name(last),
        "bot": not people,
        "at": last["created_at"],
        "text": text[:600],
        "count": len(people or unanswered),
        "mentioned": mentioned,
    }


class AsanaService(AnalysisJobs):
    def __init__(self, state_dir: Path, *, transport=None):
        self.cred_file = Path(os.environ.get("ASANA_CREDENTIALS", Path.home() / ".asana/credentials"))
        super().__init__(state_dir)
        self.transport = transport
        self.cache = None
        self.lock = asyncio.Lock()
        self.side = {}  # handed over and replies: slower to build, so kept longer than the snapshot
        self.side_lock = asyncio.Lock()
        self.stories = {}  # gid -> (modified_at, comments)

    def _credentials(self):
        try:
            lines = self.cred_file.read_text().splitlines()
        except OSError as exc:
            raise HTTPException(503, "Asana credentials unavailable") from exc
        values = {}
        for line in lines:
            key, _, val = line.partition("=")
            values[key.strip().lower()] = val.strip()
        if not values.get("token"):
            raise HTTPException(503, "Asana token missing")
        return values

    def _client(self, creds):
        return httpx.AsyncClient(
            base_url="https://app.asana.com/api/1.0/",
            timeout=20,
            headers={"authorization": "Bearer " + creds["token"]},
            transport=self.transport,
        )

    async def _call(self, client, method, path, **kwargs):
        try:
            response = await client.request(method, path, **kwargs)
            response.raise_for_status()
            result = response.json()
            if not isinstance(result, dict) or not isinstance(result.get("data"), (dict, list)):
                raise ValueError("Missing data")
            return result
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(502, "Asana response unavailable or unconfirmed") from exc

    async def _all(self, client, path, **params):
        rows = []
        for _ in range(10):
            result = await self._call(client, "GET", path, params={**params, "limit": 100})
            if not isinstance(result["data"], list):
                raise HTTPException(502, "Invalid Asana list")
            rows.extend(result["data"])
            offset = (result.get("next_page") or {}).get("offset")
            if not offset:
                return rows
            params["offset"] = offset
        raise HTTPException(502, "Asana pagination exceeded 1000 rows")

    async def _search(self, client, workspace, key, **params):
        """Every match of a task search. The search has no offset, so each page starts before the last row."""
        rows = {}
        for _ in range(12):
            page = (
                await self._call(
                    client,
                    "GET",
                    f"workspaces/{workspace}/tasks/search",
                    params={**params, "sort_by": key, "sort_ascending": "false", "limit": 100},
                )
            )["data"]
            if not isinstance(page, list):
                raise HTTPException(502, "Invalid Asana list")
            if not page:  # a short page is not the last one: Asana filters after it cuts the page
                return list(rows.values())
            rows.update((r["gid"], r) for r in page)
            params[f"{key}.before"] = page[-1][key]
        raise HTTPException(502, "Asana search exceeded 1000 rows")

    async def _identity(self, client, creds):
        me = (await self._call(client, "GET", "users/me", params={"opt_fields": "name,workspaces.name"}))["data"]
        spaces = me.get("workspaces") or []
        wanted = creds.get("default_workspace_gid")
        workspace = next((w for w in spaces if not wanted or w.get("gid") == wanted), None)
        if not me.get("gid") or not workspace or not workspace.get("gid"):
            raise HTTPException(502, "Asana account or workspace unavailable")
        return me, workspace

    async def _mine(self, client, creds, gid):
        if not isinstance(gid, str) or not re.fullmatch(r"[0-9]{5,25}", gid):
            raise HTTPException(400, "Bad task ID")
        me, workspace = await self._identity(client, creds)
        row = (await self._call(client, "GET", f"tasks/{gid}", params={"opt_fields": FIELDS + ",workspace.gid"}))[
            "data"
        ]
        if (
            row.get("gid") != gid
            or (row.get("assignee") or {}).get("gid") != me["gid"]
            or (row.get("workspace") or {}).get("gid") != workspace["gid"]
        ):
            raise HTTPException(404, "Task unavailable for this account")
        return row

    async def snapshot(self, *, force=False):
        creds = self._credentials()
        today = datetime.now(LOCAL).date().isoformat()
        async with self.lock:
            if (
                not force
                and self.cache
                and self.cache[0] == self.cred_file.stat().st_mtime_ns
                and self.cache[1] + 60 > time.monotonic()
                and self.cache[2]["today"] == today
            ):
                return {**self.cache[2], "job": self._job}
            async with self._client(creds) as client:
                me, workspace = await self._identity(client, creds)
                rows = await self._all(
                    client,
                    "tasks",
                    assignee="me",
                    workspace=workspace["gid"],
                    completed_since=(datetime.now(UTC) - timedelta(days=7)).isoformat(),
                    opt_fields=FIELDS,
                )
            tasks = [shape(t, today, creds.get("due_field_gid"), creds.get("context_field_gid")) for t in rows if (t.get("assignee") or {}).get("gid") == me["gid"]]
            opened = sorted((t for t in tasks if not t["completed"]), key=lambda t: t["due"] or "9999")
            done = sorted((t for t in tasks if t["completed"]), key=lambda t: t["completedAt"] or "", reverse=True)
            result = {
                "me": me.get("name"),
                "workspace": workspace.get("name"),
                "today": today,
                "fetchedAt": int(time.time() * 1000),
                "open": opened,
                "done": done,
                "triage": self.saved(opened),
                "job": self._job,
            }
            self.cache = (self.cred_file.stat().st_mtime_ns, time.monotonic(), result)
            return result

    async def _sided(self, name, build, force):
        creds = self._credentials()
        today = datetime.now(LOCAL).date().isoformat()
        stamp = (self.cred_file.stat().st_mtime_ns, today)
        async with self.side_lock:
            kept = self.side.get(name)
            if not force and kept and kept[0] == stamp and kept[1] + 300 > time.monotonic():
                return kept[2]
            async with self._client(creds) as client:
                me, workspace = await self._identity(client, creds)
                result = {**await build(client, me, workspace["gid"], today, creds.get("due_field_gid"), creds.get("context_field_gid")), "fetchedAt": int(time.time() * 1000)}
            self.side[name] = (stamp, time.monotonic(), result)
            return result

    async def handed(self, *, force=False):
        """Open tasks I assigned to someone else. Read only."""

        async def build(client, me, workspace, today, due_gid, context_gid):
            rows = await self._search(
                client,
                workspace,
                "created_at",
                **{"assigned_by.any": me["gid"], "assignee.not": me["gid"], "completed": "false"},
                opt_fields=HANDED_FIELDS,
            )
            tasks = []
            for row in rows:
                who = (row.get("assignee") or {}).get("name")
                tasks.append({**shape(row, today, due_gid, context_gid), "assignee": who, "bot": is_bot(who)})
            return {"tasks": sorted(tasks, key=lambda t: t["due"] or "9999")}

        return await self._sided("handed", build, force)

    async def _comments(self, client, gate, task):
        kept = self.stories.get(task["gid"])
        if kept and kept[0] == task.get("modified_at"):
            return kept[1]
        async with gate:
            rows = await self._all(
                client, f"tasks/{task['gid']}/stories", opt_fields="type,text,html_text,created_at,created_by.name"
            )
        comments = [r for r in rows if r.get("type") == "comment" and r.get("text") and r.get("created_at")]
        self.stories[task["gid"]] = (task.get("modified_at"), comments)
        return comments

    async def replies(self, *, force=False):
        """Comments by others after my last word, on my tasks and on open tasks I follow. Read only."""

        async def build(client, me, workspace, today, due_gid, context_gid):
            since = (datetime.now(UTC) - timedelta(days=REPLY_DAYS)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
            mine, followed = await asyncio.gather(
                self._all(
                    client, "tasks", assignee="me", workspace=workspace, completed_since=since, opt_fields=REPLY_FIELDS
                ),
                self._search(
                    client,
                    workspace,
                    "modified_at",
                    **{"followers.any": me["gid"], "completed": "false", "modified_at.after": since},
                    opt_fields=REPLY_FIELDS,
                ),
            )
            tasks = list({t["gid"]: t for t in [*mine, *followed] if (t.get("modified_at") or "") >= since}.values())
            gate = asyncio.Semaphore(10)
            found = await asyncio.gather(*(self._comments(client, gate, t) for t in tasks), return_exceptions=True)
            for error in found:
                if isinstance(error, BaseException) and not isinstance(error, HTTPException):
                    raise error
            keep = {t["gid"] for t in tasks}
            self.stories = {gid: kept for gid, kept in self.stories.items() if gid in keep}
            items = [
                item
                for task, comments in zip(tasks, found, strict=True)
                if not isinstance(comments, BaseException) and (item := reply_item(task, comments, me, since))
            ]
            return {
                "days": REPLY_DAYS,
                "checked": len(tasks),
                "missing": sum(isinstance(c, BaseException) for c in found),
                "items": sorted(items, key=lambda i: i["at"], reverse=True),
            }

        return await self._sided("replies", build, force)

    async def task_detail(self, gid):
        creds = self._credentials()
        async with self._client(creds) as client:
            task = await self._mine(client, creds, gid)
            subs, stories = await asyncio.gather(
                self._all(client, f"tasks/{gid}/subtasks", opt_fields="name,completed,due_on,permalink_url"),
                self._all(client, f"tasks/{gid}/stories", opt_fields="type,text,html_text,created_at,created_by.name"),
            )
        return {
            **shape(task, datetime.now(LOCAL).date().isoformat(), creds.get("due_field_gid"), creds.get("context_field_gid")),
            "notes": redact(task.get("notes") or "")[:4000],
            "subtaskList": [
                {
                    "gid": s["gid"],
                    "name": s.get("name"),
                    "completed": bool(s.get("completed")),
                    "due": s.get("due_on"),
                    "url": s.get("permalink_url"),
                }
                for s in subs
            ],
            "comments": [
                {
                    "text": comment_text(s)[:1000],
                    "by": (s.get("created_by") or {}).get("name"),
                    "at": s.get("created_at"),
                }
                for s in stories
                if s.get("type") == "comment" and s.get("text")
            ][-10:],
        }

    async def do_action(self, action, gid, payload: dict[str, Any]):
        if action not in ("complete", "reopen", "comment", "due", "snooze") or not isinstance(payload, dict):
            raise HTTPException(400, "Invalid Asana action")
        creds = self._credentials()
        async with self.lock, self._client(creds) as client:
            task = await self._mine(client, creds, gid)
            if action == "comment":
                text = payload.get("text")
                if not isinstance(text, str) or not 1 <= len(text.strip()) <= 2000:
                    raise HTTPException(400, "Invalid comment")
                data = {"text": text.strip()}
            elif action == "due":
                try:
                    day = date.fromisoformat(payload["due_on"])
                    if day.isoformat() != payload["due_on"]:
                        raise ValueError
                except (KeyError, ValueError, TypeError) as exc:
                    raise HTTPException(400, "Use YYYY-MM-DD") from exc
                data = {"due_on": day.isoformat()}
            elif action == "snooze":
                days = payload.get("days")
                if type(days) is not int or not 1 <= days <= 30:
                    raise HTTPException(400, "Snooze requires 1–30 days")
                today = datetime.now(LOCAL).date()
                base = max(today, date.fromisoformat(task["due_on"])) if task.get("due_on") else today
                data = {"due_on": (base + timedelta(days=days)).isoformat()}
            else:
                data = {"completed": action == "complete"}
            self.cache = None
            self.side.clear()
            if action == "comment":
                receipt = (await self._call(client, "POST", f"tasks/{gid}/stories", json={"data": data}))["data"]
                verified = isinstance(receipt, dict) and receipt.get("gid")
            else:
                receipt = (
                    await self._call(
                        client, "PUT", f"tasks/{gid}", params={"opt_fields": ",".join(data)}, json={"data": data}
                    )
                )["data"]
                verified = (
                    isinstance(receipt, dict)
                    and receipt.get("gid") == gid
                    and all(receipt.get(k) == v for k, v in data.items())
                )
            if not verified:
                raise HTTPException(502, "Asana mutation unconfirmed. Refresh before retrying.")
            return {"ok": True, "action": action, "gid": gid, "due_on": data.get("due_on")}
