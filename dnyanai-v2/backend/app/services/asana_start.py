"""Owner-only, preview-bound preparation of one assigned task."""

import hashlib
import json
import re
from datetime import date
from pathlib import Path
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from app.services.asana import AsanaService

Gid = Annotated[str, Field(pattern=r"^[0-9]{1,25}$")]
Label = Annotated[str, Field(min_length=1, max_length=200)]


class StartPolicy(BaseModel):
    """Operator-owned mapping. No workspace, project or field is selected implicitly."""

    model_config = ConfigDict(strict=True, extra="forbid", str_strip_whitespace=True)
    owner: Gid
    workspace: Gid
    project: Gid
    projectName: Label
    fields: dict[Gid, Label]
    statusField: Gid
    active: Gid
    activeName: Label
    dateFields: list[Gid] = Field(default_factory=list)
    inheritFields: list[Gid] = Field(default_factory=list)

    @model_validator(mode="after")
    def check_roles(self):
        ids = [self.statusField, *self.dateFields, *self.inheritFields]
        if len(set(ids)) != len(ids) or not set(ids) <= self.fields.keys():
            raise ValueError("Each mapped field must exist and have a single role")
        return self


DETAIL = (
    "workspace.gid,assignee.gid,completed,modified_at,parent.gid,projects.archived,"
    "custom_fields.enum_value.gid,custom_fields.date_value,custom_fields.display_value"
)
SETTINGS = (
    "custom_field.name,custom_field.resource_subtype,custom_field.enum_options.enabled,custom_field.enum_options.name"
)


def start_reference(text):
    """None means ordinary intake. Empty means an ambiguous work request."""
    if not re.search(r"\basana\b", text, re.I) or not re.search(
        r"^(?:please\s+)?(?:start|begin|work on|implement|fix|take up|pick up|resume)\b", text.strip(), re.I
    ):
        return None
    links = re.findall(r"https://app\.asana\.com/[^\s<>]+", text, re.I)
    if links:
        if len(links) != 1:
            return ""
        path = urlsplit(links[0]).path.rstrip("/.,)")
        match = re.fullmatch(r"/(?:0/\d+|1/\d+/(?:project/\d+/)?task)/(\d{5,25})(?:/f)?", path)
        return match[1] if match else ""
    ids = re.findall(r"\b\d{5,25}\b", text)
    return ids[0] if len(ids) == 1 and re.search(r"\basana\s+(?:task\s+)?#?" + ids[0] + r"\b", text, re.I) else ""


def memberships(row):
    return {p["gid"] for p in row["projects"] if p.get("archived") is False}


async def settings(service, client, project):
    rows = await service._all(client, f"projects/{project}/custom_field_settings", opt_fields=SETTINGS)
    return {s["custom_field"]["gid"]: s["custom_field"] for s in rows}


def describe(task, parent, policy, schema):
    project = policy["project"]
    attached = project in memberships(task)
    if not attached and project not in memberships(parent):
        raise HTTPException(409, "No approved project match. Review the task in Asana.")
    if {k: f["name"] for k, f in schema.items()} != policy["fields"]:
        raise HTTPException(409, "Project fields changed. Refresh the preparation policy.")
    existing = {f["gid"]: f for f in task["custom_fields"]}
    source = {f["gid"]: f for f in parent["custom_fields"]} if project in memberships(parent) else {}
    blanks = []
    for gid, f in sorted(schema.items()):
        name = f["name"]
        if f["resource_subtype"] != ("date" if gid in policy["dateFields"] else "enum"):
            raise HTTPException(409, "Field type changed. Review in Asana.")
        row = existing.get(gid, {})
        key = "date_value" if f["resource_subtype"] == "date" else "enum_value"
        if key not in row and attached:
            raise HTTPException(409, "Field metadata incomplete. Recheck in Asana.")
        if row.get(key) is not None:
            if gid == policy["statusField"] and row[key]["gid"] != policy["active"]:
                raise HTTPException(409, "Existing status conflicts with starting work. Review in Asana.")
            continue
        options = {o["gid"]: o["name"] for o in f.get("enum_options") or [] if o["enabled"]}
        candidate = (source.get(gid, {}).get("enum_value") or {}).get("gid") if gid in policy["inheritFields"] else None
        if gid == policy["statusField"]:
            candidate = policy["active"]
            if options.get(candidate) != policy["activeName"]:
                raise HTTPException(409, "Start option changed. Review in Asana.")
            options = {candidate: policy["activeName"]}
        blanks.append(
            dict(
                id=gid,
                name=name,
                isStatus=gid == policy["statusField"],
                options=options,
                value=candidate if candidate in options else "",
                date=key == "date_value",
            )
        )
    digest = hashlib.sha256(
        json.dumps([task["gid"], task["modified_at"], policy, attached, blanks], sort_keys=True).encode()
    ).hexdigest()
    return dict(gid=task["gid"], project=policy["projectName"], attach=not attached, fields=blanks, revision=digest)


class Preparation:
    def __init__(self, state_dir: Path, dry_run=False):
        self.service = AsanaService(state_dir)
        self.path = state_dir / "asana-start.json"
        self.dry_run = dry_run

    async def prepare(self, gid, revision=None, values=None):
        if self.dry_run or not self.path.is_file():
            raise HTTPException(409, "Asana preparation is disabled.")
        try:
            policy = StartPolicy.model_validate_json(self.path.read_bytes()).model_dump()
        except (OSError, ValidationError) as exc:
            raise HTTPException(409, "Invalid Asana preparation policy. Review the local mapping.") from exc
        s = self.service
        creds = s._credentials()
        async with s.lock, s._client(creds) as c:
            me, w = await s._identity(c, creds)
            if (me["gid"], w["gid"]) != (policy["owner"], policy["workspace"]):
                raise HTTPException(403, "Asana identity changed.")
            if not isinstance(gid, str) or not re.fullmatch(r"[0-9]{5,25}", gid):
                raise HTTPException(400, "Use one Asana task link or ID.")
            project = policy["project"]
            target = (await s._call(c, "GET", f"projects/{project}", params={
                "opt_fields": "name,workspace.gid,archived"
            }))["data"]
            if (target.get("gid") != project or target.get("name") != policy["projectName"]
                    or (target.get("workspace") or {}).get("gid") != w["gid"]
                    or target.get("archived") is not False):
                raise HTTPException(409, "Project changed. Review the local mapping.")

            async def read(key):
                r = (await s._call(c, "GET", f"tasks/{key}", params={"opt_fields": DETAIL}))["data"]
                if r["gid"] != key or (r.get("workspace") or {}).get("gid") != w["gid"]:
                    raise HTTPException(404, "Task unavailable.")
                if key == gid and (
                    (r.get("assignee") or {}).get("gid") != me["gid"] or r.get("completed") is not False
                ):
                    raise HTTPException(409, "Task must be open and assigned to you.")
                return r

            task = await read(gid)
            parent_id = (task.get("parent") or {}).get("gid")
            parent = await read(parent_id) if parent_id else {"projects": [], "custom_fields": []}
            schema = await settings(s, c, project)
            preview = describe(task, parent, policy, schema)
            if revision is None:
                return preview
            if revision != preview["revision"]:
                raise HTTPException(409, "Task or suggestions changed. Preview again.")
            choices = {f["id"]: f["value"] for f in preview["fields"]}
            if values is not None:
                if not isinstance(values, dict) or not values.keys() <= choices.keys():
                    raise HTTPException(400, "Invalid fields.")
                choices.update(values)
            patch = {}
            for f in preview["fields"]:
                value = choices[f["id"]]
                if not isinstance(value, str) or not value:
                    raise HTTPException(409, "Fill the remaining fields before starting.")
                if f["date"]:
                    try:
                        if date.fromisoformat(value).isoformat() != value:
                            raise ValueError
                    except ValueError as exc:
                        raise HTTPException(400, "Use YYYY-MM-DD.") from exc
                    patch[f["id"]] = {"date": value}
                elif value in f["options"]:
                    patch[f["id"]] = value
                else:
                    raise HTTPException(400, "Invalid project option.")

            before = memberships(task)
            if preview["attach"]:
                if (await read(gid))["modified_at"] != task["modified_at"]:
                    raise HTTPException(409, "Task changed. Preview again.")
                await s._call(c, "POST", f"tasks/{gid}/addProject", json={"data": {"project": project}})
                task = await read(gid)
                if project not in memberships(task):
                    raise HTTPException(409, "Attachment unconfirmed. Refresh before retrying.")
                schema = await settings(s, c, project)
                if describe(task, parent, policy, schema)["fields"] != preview["fields"]:
                    raise HTTPException(409, "Project attached. Fields changed, review again.")
            if patch:
                latest = await read(gid)
                if (
                    latest["modified_at"] != task["modified_at"]
                    or project not in memberships(latest)
                    or describe(latest, parent, policy, schema)["fields"] != preview["fields"]
                ):
                    raise HTTPException(409, "Task changed. Review again.")
                await s._call(c, "PUT", f"tasks/{gid}", json={"data": {"custom_fields": patch}})
            final = await read(gid)
            actual = {f["gid"]: f for f in final["custom_fields"]}
            if not (before | {project}) <= memberships(final):
                raise HTTPException(409, "Membership changed. Review in Asana.")
            for key, value in patch.items():
                field = actual.get(key, {})
                found = (
                    (field.get("date_value") or {}).get("date")
                    if isinstance(value, dict)
                    else (field.get("enum_value") or {}).get("gid")
                )
                if found != choices[key]:
                    raise HTTPException(409, "Field update unconfirmed. Review in Asana.")
            if describe(final, parent, policy, schema)["fields"]:
                raise HTTPException(409, "Fields still incomplete. Review in Asana.")
            return dict(ready=True, attached=preview["attach"], filled=len(patch), project=policy["projectName"])
