"""Authenticated observational endpoints. No runner, bridge action or messaging imports."""

from __future__ import annotations

import csv
import io
import sqlite3
from typing import Literal
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from app.api.deps import BackendState, get_state, require_auth
from app.teams.privacy import FIELDS, META_FIELDS, encode
from app.teams.store import CorrectionConflict

HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}


class OfficeRoute(APIRoute):
    """Suppress Pydantic input echoes without changing existing API errors."""

    def get_route_handler(self):
        handle = super().get_route_handler()

        async def validated(request: Request):
            try:
                return await handle(request)
            except RequestValidationError:
                return JSONResponse({"error": "Invalid Team Office request"}, status_code=422, headers=HEADERS)

        return validated


router = APIRouter(dependencies=[Depends(require_auth)], tags=["Team Office"], route_class=OfficeRoute)


def _call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except CorrectionConflict as exc:
        raise HTTPException(409, "Classification changed. Reload and review the latest decision.") from exc
    except LookupError as exc:
        raise HTTPException(404, "Unknown task, operation or department") from exc
    except ValueError as exc:
        raise HTTPException(400, "Invalid time range, classification or office configuration") from exc
    except (RuntimeError, OSError, sqlite3.Error, ImportError) as exc:
        raise HTTPException(503, "Team Office is temporarily unavailable") from exc


def _params(
    window: str = Query("live", pattern=r"^(live|1h|6h|24h|7d|30d|custom|all)$"),
    start: int | None = Query(None, ge=0, le=253402300799999),
    end: int | None = Query(None, ge=0, le=253402300799999),
    helpers: bool = False,
    after: int = Query(0, ge=0, le=2**63 - 1),
    limit: int = Query(1500, ge=1, le=5000),
    snapshot: int | None = Query(None, ge=0, le=2**63 - 1),
    since: int | None = Query(None, ge=0, le=2**63 - 1),
    thread: str | None = Query(None, max_length=300),
    team: str | None = Query(None, max_length=32),
):
    return dict(
        window=window,
        start=start,
        end=end,
        helpers=helpers,
        after=after,
        limit=limit,
        snapshot=snapshot,
        since=since,
        thread=thread,
        team=team,
    )


@router.get("/api/teams")
def catalog(st: BackendState = Depends(get_state)):
    """Configured departments, source availability, synchronization watermark and retention."""
    return JSONResponse(_call(st.office.read, "status"), headers=HEADERS)


def _timeline(st: BackendState, params: dict, consistent: bool):
    # On revision churn, allow a bounded single SQLite snapshot. Never truncate silently.
    if consistent:
        params["limit"] = 25_000
    page = _call(st.office.read, **params)
    if consistent and page.get("more"):
        raise HTTPException(409, "History exceeds 25,000 events. Choose a smaller time range.")
    return JSONResponse(page, headers=HEADERS)


@router.get("/api/teams/map")
def office_page(consistent: bool = False, params: dict = Depends(_params), st: BackendState = Depends(get_state)):
    """The same sanitized, versioned timeline powers map, lists, analytics and replay."""
    return _timeline(st, params, consistent)


@router.get("/api/team-tasks/{task_id}")
def task_page(task_id: str, consistent: bool = False, params: dict = Depends(_params),
              st: BackendState = Depends(get_state)):
    """A full retained task, independent of display windows. Pass end for an as-of read."""
    return _timeline(st, {**params, "task": task_id}, consistent)


class Correction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    record: str = Field(pattern=r"^[a-f0-9]{32}$")
    teams: list[str] = Field(max_length=60)
    expected: int | None = Field(None, ge=0, le=2**63 - 1)
    requestId: str | None = Field(None, pattern=r"^[a-f0-9]{32}$")


@router.patch("/api/team-tasks/{task_id}/classification")
def classify(task_id: str, change: Correction, request: Request, st: BackendState = Depends(get_state)):
    """Append a manual correction or restore automatic attribution with an empty list."""
    data = _call(lambda: st.office.store.correct(
        task_id, change.record, change.teams, expected=change.expected, request_id=change.requestId,
    ))
    st.auth.audit(request, "teams.classification", data)
    return JSONResponse(data, headers=HEADERS)


@router.post("/api/teams/sync")
def refresh(request: Request, backfill: bool = False, st: BackendState = Depends(get_state)):
    """Synchronize local evidence only. A backfill never reruns a source workflow."""
    st.auth.audit(request, "teams.sync", {"backfill": backfill})
    return JSONResponse(_call(st.office.sync, backfill=backfill), headers=HEADERS)


class TableExport(BaseModel):
    model_config = ConfigDict(extra="forbid")
    table: Literal["tasks", "agents", "teams"]
    format: Literal["csv", "json"]
    rows: int = Field(ge=0, le=10_000_000)


@router.post("/api/teams/export")
def authorize_table(request: Request, export: TableExport, st: BackendState = Depends(get_state)):
    """Recheck the session and audit before serializing the filtered, already sanitized table in the client."""
    if not st.office.enabled:
        raise HTTPException(503, "Team Office is disabled")
    st.auth.audit(request, "teams.table.export", export.model_dump())
    return JSONResponse({"ok": True}, headers=HEADERS)


def _cell(value):
    if value is None:
        return ""
    if isinstance(value, (dict, list)):
        value = encode(value)
    value = str(value).replace("\x00", "").replace("\r", " ").replace("\n", " ").replace("\t", " ")
    if value.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")):
        return "\t" + value.lstrip()
    return value


@router.get("/api/teams/export")
def export_page(
    request: Request,
    format: Literal["csv", "json"] = "json",
    task: str | None = None,
    params: dict = Depends(_params),
    st: BackendState = Depends(get_state),
):
    """Download one bounded raw observation page, with explicit continuation and snapshot headers."""
    if params["after"] and (params["snapshot"] is None or params["end"] is None):
        raise HTTPException(409, "Continue exports with the original revision and window end.")
    page = _call(st.office.read, task=task, **params)
    if page.get("retry"):
        raise HTTPException(409, "History changed. Restart the export.")
    events = page["events"]
    st.auth.audit(request, "teams.events.export", {"format": format, "rows": len(events)})
    headers = {
        **HEADERS,
        "Content-Disposition": f'attachment; filename="team-activity.{format}"',
        "X-Office-Window-End": str(page["windowEnd"]),
        "X-Office-Revision": str(page["revision"]),
        "X-Office-Next": str(page.get("more") or ""),
    }
    if page.get("more"):
        scope = {key: value for key, value in params.items() if value is not None}
        if task:
            scope["task"] = task
        query = urlencode({
            **scope, "format": format, "after": page["more"], "snapshot": page["revision"], "end": page["windowEnd"]
        })
        headers["Link"] = f'</api/teams/export?{query}>; rel="next"'
    if format == "json":
        return JSONResponse(events, headers=headers)
    buf = io.StringIO(newline="")
    writer = csv.writer(buf, quoting=csv.QUOTE_ALL)
    columns = list(FIELDS.values()) + list(META_FIELDS.values()) + ["teams", "evidence", "link"]
    writer.writerow(columns)
    for event in events:
        writer.writerow([_cell(event.get(k)) for k in columns])
    return Response(buf.getvalue(), media_type="text/csv", headers=headers)
