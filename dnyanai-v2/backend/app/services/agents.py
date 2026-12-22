"""Read-only T3 statev2.sqlite observability: agents, timeline, replay, item detail, screenshots, usage."""
from __future__ import annotations

import base64
import json
import os
import re
import sqlite3
import time
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from app.config import admin_env
from app.security.redact import mask_acct, redact

ACTIVE_MS = 90_000
WINDOWS = {"live": 15 * 60_000, "1h": 3600_000, "6h": 6 * 3600_000, "24h": 86_400_000}
HELPER_TITLE = re.compile(r"^\s*(?:wa-bridge|wa-admin|DnyanAI Bridge|DnyanAdmin|dnyanbrain) helper(?:\s|:|$)", re.IGNORECASE)
MAX_AGENTS = 30
MAX_TARGETS = 40
RUN_ACTIVE = frozenset({"queued", "preparing", "starting", "running", "waiting"})
ITEM_OPEN = frozenset({"pending", "running", "waiting", "in_progress"})
VIEWABLE = frozenset({"command_execution", "dynamic_tool", "file_change", "web_search", "user_input_request", "secret_request", "subagent"})
MCP_LABEL = {
    "t3-code": "T3 Code",
    "aws-mcp": "AWS",
    "claude_ai_Microsoft_365": "Microsoft 365",
    "claude_ai_Claude_Docs": "Claude Docs",
    "dnyan-ai": "Dnyan AI",
    "grafana": "Grafana",
    "portainer": "Portainer",
}
SENSITIVE_HOSTS = {
    "console.aws.amazon.com", "signin.aws.amazon.com", "awsapps.com", "console.groq.com",
    "cloud.cerebras.ai", "openrouter.ai", "aistudio.google.com", "console.cloud.google.com",
    "console.anthropic.com", "platform.openai.com", "dash.cloudflare.com", "portal.azure.com",
}
SENSITIVE_PATHS = (re.compile(r"^aws\.amazon\.com/console"), re.compile(r"^github\.com/settings"))
SECRET_KEY_RE = re.compile(
    r"^(?:value|values|password|passwd|pass|secret|token|access_?token|refresh_?token|session_?token|"
    r"id_?token|api_?key|x-api-key|otp|pin|private_?key|client_?secret|authorization|proxy-authorization|"
    r"cookie|set-cookie|secret_?access_?key|aws_secret_access_key|aws_session_token|credentials?)$",
    re.IGNORECASE,
)
CAP = {"text": 20_000, "json": 50_000, "file": 30_000, "visible": 8_000}

ITEM_SQL = """select turn_item_id id, run_id run, type, status, updated_at updated, ordinal,
  json_extract(payload_json,'$.startedAt') started, json_extract(payload_json,'$.completedAt') completed,
  json_extract(payload_json,'$.title') title, json_extract(payload_json,'$.toolName') tool,
  substr(json_extract(payload_json,'$.input'),1,4000) input,
  substr(coalesce(json_extract(payload_json,'$.output'),''),1,900) output,
  substr(coalesce(json_extract(payload_json,'$.text'),json_extract(payload_json,'$.message'),json_extract(payload_json,'$.summary'),''),1,4000) text,
  substr(json_extract(payload_json,'$.result'),1,1500) result,
  json_extract(payload_json,'$.fileName') file,
  substr(json_extract(payload_json,'$.patterns'),1,600) patterns, json_extract(payload_json,'$.pattern') pattern,
  substr(json_extract(payload_json,'$.questions'),1,6000) questions,
  json_extract(payload_json,'$.label') label, json_extract(payload_json,'$.reason') reason,
  json_extract(payload_json,'$.secretStatus') secretStatus,
  substr(json_extract(payload_json,'$.failure'),1,900) failure,
  substr(json_extract(payload_json,'$.steps'),1,4000) steps,
  substr(json_extract(payload_json,'$.prompt'),1,600) prompt,
  json_extract(payload_json,'$.childThreadId') child,
  json_extract(payload_json,'$.toModel') toModel
  from orchestration_v2_projection_turn_items"""


def _clip(s: Any, n: int) -> str:
    txt = str(s if s is not None else "")
    return txt[: n - 1] + "…" if len(txt) > n else txt


def _red(s: Any, n: int = 600) -> str:
    return _clip(mask_acct(redact(str(s if s is not None else ""))), n)


def _one_line(s: Any) -> str:
    return re.sub(r"\s+", " ", str(s or "")).strip()


def _try_json(s: Any) -> Any:
    if s is None or not isinstance(s, str):
        return s
    try:
        return json.loads(s)
    except Exception:
        return None


def _target(tid: str, kind: str, label: str) -> dict[str, str]:
    return {"id": tid, "kind": kind, "label": label}


def _parse_iso_ms(val: Any) -> float:
    if not val:
        return 0.0
    try:
        return datetime.fromisoformat(str(val).replace("Z", "+00:00")).timestamp() * 1000.0
    except Exception:
        return 0.0


def is_sensitive_url(u: Any) -> bool:
    try:
        parsed = urlparse(str(u or ""))
    except Exception:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    extra = {h.strip().lower() for h in admin_env("SENSITIVE_HOSTS", "").split(",") if h.strip()}
    hosts = SENSITIVE_HOSTS | extra
    if any(host == s or host.endswith("." + s) for s in hosts):
        return True
    return any(pat.search(host + (parsed.path or "")) for pat in SENSITIVE_PATHS)


def deep_red(v: Any, budget: list[int] | None = None, depth: int = 0) -> Any:
    b = budget if budget is not None else [CAP["json"]]
    if b[0] <= 0:
        return "…"
    if v is None or isinstance(v, (bool, int, float)):
        return v
    if isinstance(v, str):
        s = _red(v, max(16, min(len(v) + 1, b[0], 4000)))
        b[0] -= len(s)
        return s
    if depth > 8:
        return "…"
    if isinstance(v, list):
        out = []
        for x in v:
            if b[0] <= 0:
                out.append("…")
                break
            out.append(deep_red(x, b, depth + 1))
        return out
    if isinstance(v, dict):
        out = {}
        for k, x in v.items():
            if b[0] <= 0:
                out["…"] = "…"
                break
            b[0] -= len(k)
            out[k] = "••••••" if (SECRET_KEY_RE.match(k) and x not in (None, "")) else deep_red(x, b, depth + 1)
        return out
    return _red(str(v), 200)


def fs_root(p: Any, is_dir: bool = False) -> dict[str, str] | None:
    s = str(p or "").strip().strip("\"'")
    if not s:
        return None
    home = str(Path.home())
    if s.startswith("~"):
        s = home + s[1:]
    if re.match(r"^/tmp/claude-[^/]+/", s) or re.search(r"/scratchpad(/|$)", s):
        return _target("files:scratchpad", "files", "Scratchpad (tmp)")
    if not s.startswith("/"):
        return None
    parts = [x for x in s.split("/") if x]
    home_parts = [x for x in home.split("/") if x]
    if parts[: len(home_parts)] == home_parts:
        rel = parts[len(home_parts) :]
        if not rel:
            return _target("files:~", "files", "~")
        n = 1
        if rel[0] == "apps":
            n = 2
        elif rel[0] == ".t3" and len(rel) > 1 and rel[1] == "projects":
            n = 3
        elif rel[0] in (".t3", ".claude"):
            n = 2
        elif rel[0] in (".config", ".local"):
            n = 3 if (len(rel) > 1 and rel[1] in ("state", "share")) else 2
        depth = len(rel) if is_dir else max(1, len(rel) - 1)
        key = "~/" + "/".join(rel[: min(n, depth)])
        return _target("files:" + key, "files", key)
    depth = len(parts) if is_dir else max(1, len(parts) - 1)
    key = "/" + "/".join(parts[: min(2, depth)])
    return _target("files:" + key, "files", key)


def command_target(cmd: Any) -> dict[str, str]:
    c = str(cmd or "")
    m = re.search(r"(?:^|[\s;&|(])(?:ssh|scp|rsync)\s+(?:-[A-Za-z]+(?:\s+(?!\S*@)\S+)?\s+)*(?:[\w.-]+@)([A-Za-z0-9][\w.-]*)", c)
    if m:
        return _target("server:" + m.group(1), "server", m.group(1))
    m = re.search(r"(?:^|[\s;&|(])aws\s+[a-z0-9-]+", c)
    if m:
        pm = re.search(r"--profile[ =][\"']?([\w.-]+)|AWS_PROFILE=[\"']?([\w.-]+)", c)
        prof = (pm.group(1) or pm.group(2)) if pm else "default"
        return _target("aws:" + prof, "aws", "AWS · " + prof)
    if re.search(r"(?:^|[\s;&|(])(?:sudo\s+)?docker(?:-compose)?\b", c):
        return _target("docker:local", "docker", "Docker (local)")
    if re.search(r"(?:^|[\s;&|(])wacli\b", c):
        return _target("whatsapp", "whatsapp", "WhatsApp")
    if re.search(r"(?:^|[\s;&|(])gh\s+\w|\bgit\s+(?:push|pull|fetch|clone|ls-remote)\b", c):
        return _target("github", "git", "GitHub")
    m = re.search(r"(?:^|[\s;&|(])(psql|mysql|redis-cli|mongosh|sqlite3)\b", c)
    if m:
        return _target("db:" + m.group(1), "db", m.group(1))
    m = re.search(r"\b(?:curl|wget|http|fetch)\b[^|;&]*?https?://([^/\s:'\"]+)(?::(\d+))?", c)
    if m:
        host = m.group(1)
        if re.match(r"^(?:127\.|localhost$|0\.0\.0\.0$)", host):
            return _target(f"svc:{host}:{m.group(2) or '80'}", "service", f"local :{m.group(2) or '80'}")
        return _target("web:" + host, "web", host)
    m = re.search(r"\b(?:systemctl|journalctl)\b(?:\s+--user)?(?:\s+-\w+)*(?:\s+(?:status|restart|start|stop|reload|cat|is-active|show))?\s+(?:-u\s+)?([\w@.-]+\.?(?:service|timer)?)", c)
    if m and not m.group(1).startswith("-"):
        unit = re.sub(r"\.service$", "", m.group(1))
        return _target("svc:" + unit, "service", unit)
    m = re.search(r"(?:^|\s)((?:~|/home|/etc|/var|/opt|/tmp)/[\w./@-]+)", c)
    if m:
        r = fs_root(m.group(1))
        if r:
            return r
    return _target("shell", "shell", "Local shell")


def _tool_target(tool: Any, inp: Any, input_text: Any) -> dict[str, Any]:
    name = str(tool or "")
    obj = inp if isinstance(inp, dict) else {}
    server, fn = None, None
    m = re.match(r"^mcp__(.+?)__(.+)$", name) or re.match(r"^([\w-]+)\.([\w-]+)$", name)
    if m:
        server, fn = m.group(1), m.group(2)
    if server == "aws-mcp":
        prof = obj.get("aws_profile") or "default"
        return {"target": _target("aws:" + prof, "aws", "AWS · " + prof), "op": "call", "verb": f"AWS {fn.removeprefix('aws___')}", "detail": ""}
    if server == "t3-code":
        if re.match(r"^preview_|preview_close$", fn):
            return {"target": _target("browser", "web", "Headless browser"), "op": "call", "verb": fn.removeprefix("t3_"), "detail": str(obj.get("url") or obj.get("action") or "")}
        if fn == "request_secret":
            return {"target": _target("human", "human", "You (human)"), "op": "ask", "verb": "Asked for a secret", "detail": str(obj.get("label") or obj.get("reason") or ""), "ask": True}
        if fn == "send_to_user":
            return {"target": _target("human", "human", "You (human)"), "op": "call", "verb": "Messaged you", "detail": _clip(_one_line(obj.get("message")), 200)}
        return {"target": _target("t3", "t3", "T3 Code"), "op": "call", "verb": "T3 " + fn.removeprefix("t3_"), "detail": str(obj.get("query") or obj.get("title") or obj.get("threadId") or "")}
    if server:
        lbl = MCP_LABEL.get(server) or server.removeprefix("claude_ai_").replace("_", " ")
        det = str(obj.get("query") or obj.get("q") or obj.get("text") or obj.get("name") or obj.get("flow_id") or "")
        return {"target": _target("mcp:" + server, "mcp", lbl), "op": "call", "verb": fn, "detail": _clip(_one_line(det), 160)}
    if name in ("Read", "NotebookRead"):
        fp = obj.get("file_path") or obj.get("notebook_path") or ""
        return {"target": fs_root(fp), "op": "read", "verb": "Read", "detail": fp}
    if name in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
        fp = obj.get("file_path") or obj.get("notebook_path") or ""
        return {"target": fs_root(fp), "op": "write", "verb": "Wrote" if name == "Write" else "Edited", "detail": fp}
    if name in ("Glob", "Grep", "LS"):
        return {"target": fs_root(obj.get("path")) or _target("shell", "shell", "Local shell"), "op": "read", "verb": name, "detail": str(obj.get("pattern") or obj.get("path") or "")}
    if name == "WebFetch":
        host = urlparse(str(obj.get("url") or "")).hostname or "web"
        return {"target": _target("web:" + host, "web", host), "op": "read", "verb": "Fetched", "detail": str(obj.get("url") or "")}
    if name == "WebSearch":
        return {"target": _target("web:search", "web", "Web search"), "op": "read", "verb": "Searched the web", "detail": str(obj.get("query") or "")}
    return {"target": _target("tool:" + name, "mcp", name), "op": "call", "verb": name, "detail": ""}


ITEM_INPUT_CAP = 4000  # ITEM_SQL reads substr(input, 1, 4000); history must see the same text.
TARGETED = frozenset({"command_execution", "dynamic_tool", "file_change", "web_search", "file_search", "user_input_request", "secret_request"})


def item_target(rtype: Any, input_text: Any = None, tool: Any = None, file: Any = None) -> str | None:
    """The map target id classify_item gives one T3 item. Team Office stores only its digest.

    Sub-agent items are not covered: Team Office does not collect them.
    """
    inp = None if input_text is None else str(input_text)[:ITEM_INPUT_CAP]
    if rtype == "command_execution":
        return command_target(str(inp or ""))["id"]
    if rtype == "dynamic_tool":
        t = _tool_target(tool, _try_json(inp), inp)["target"]
        return t["id"] if t else None
    if rtype == "file_change":
        t = fs_root(file)
        return t["id"] if t else None
    if rtype in ("web_search", "file_search"):
        return "web:search"
    if rtype in ("user_input_request", "secret_request"):
        return "human"
    return None


def classify_item(r: dict[str, Any], *, long: bool = False) -> dict[str, Any] | None:
    at = r.get("completed") or r.get("started") or r.get("updated")
    open_flag = r.get("status") in ITEM_OPEN
    d_lim = 1500 if long else 400
    ev: dict[str, Any] = {
        "id": r["id"], "run": r.get("run"), "type": r["type"], "status": r.get("status"),
        "open": open_flag, "at": at, "started": r.get("started") or r.get("updated"),
        "kind": "system", "verb": "", "label": "", "detail": "", "target": None, "op": "",
    }
    rtype = r["type"]
    if rtype == "command_execution":
        cmd = str(r.get("input") or "")
        ev.update(kind="do", op="exec", verb="Running" if open_flag else "Ran", label=_red(r.get("title") or _one_line(cmd), 160), detail=_red(cmd, d_lim), target=command_target(cmd))
        if r.get("output"):
            ev["output"] = _red(r["output"], 900 if long else 240)
    elif rtype == "dynamic_tool":
        inp = _try_json(r.get("input"))
        t = _tool_target(r.get("tool"), inp, r.get("input"))
        ev.update(
            kind="ask" if t.get("ask") else ("do" if t["op"] == "write" else "access"),
            op=t["op"], verb=t["verb"], tool=r.get("tool"),
            label=_red(f"{t['verb']}: {_one_line(t['detail'])}" if t["detail"] else (r.get("title") or t["verb"]), 180),
            detail=_red(r.get("input") if isinstance(r.get("input"), str) else "", d_lim),
            target=t["target"],
        )
        if r.get("output"):
            ev["output"] = _red(r["output"], 900 if long else 240)
        if not t["target"]:
            ev["kind"] = "system"
    elif rtype == "file_change":
        ev.update(kind="do", op="write", verb="Changed file", label=_red(r.get("file"), 200), detail=_red(r.get("file"), 300), target=fs_root(r.get("file")))
    elif rtype == "web_search":
        pats = _try_json(r.get("patterns")) or []
        ev.update(kind="access", op="read", verb="Web", label=_red(", ".join(pats) or r.get("title"), 200), target=_target("web:search", "web", "Web search"))
    elif rtype == "file_search":
        ev.update(kind="access", op="read", verb="Searched", label=_red(r.get("pattern") or r.get("title"), 200), target=_target("web:search", "web", "Web search"))
    elif rtype == "user_input_request":
        qs = [
            {"header": _red(q.get("header"), 40), "question": _red(q.get("question"), 500), "options": [_red(o.get("label"), 120) for o in (q.get("options") or [])]}
            for q in (_try_json(r.get("questions")) or [])
        ]
        ev.update(kind="ask", op="ask", verb="Waiting for your answer" if open_flag else "Asked", label=_red((qs[0]["question"] if qs else "Question"), 240), questions=qs, target=_target("human", "human", "You (human)"))
    elif rtype == "secret_request":
        ev.update(kind="ask", op="ask", verb="Waiting for a secret" if (open_flag or r.get("secretStatus") == "requested") else "Asked for a secret", label=_red(r.get("label") or r.get("title"), 160), detail=_red(r.get("reason"), 300), secretStatus=r.get("secretStatus") or "", target=_target("human", "human", "You (human)"))
    elif rtype == "assistant_message":
        ev.update(kind="result", verb="Said", label=_red(_one_line(r.get("text")), 200), text=_red(r.get("text"), 4000 if long else 1000))
    elif rtype == "user_message":
        ev.update(kind="user", verb="Request", label=_red(_one_line(r.get("text")), 200), text=_red(r.get("text"), 4000 if long else 800))
    elif rtype == "reasoning":
        ev.update(kind="think", verb="Thinking", label=_red(_one_line(r.get("text")), 200))
    elif rtype == "subagent":
        ev.update(kind="agent", op="call", verb="Sub-agent working" if open_flag else "Sub-agent finished", label=_red(r.get("title") or r.get("prompt"), 160), detail=_red(r.get("prompt"), d_lim), text=_red(r.get("result"), 800), target=_target("agent:" + str(r.get("child") or r["id"]), "agent", _clip(r.get("title") or "Sub-agent", 40)))
    elif rtype == "todo_list":
        steps = [{"text": _red(s.get("text"), 160), "status": s.get("status")} for s in (_try_json(r.get("steps")) or [])]
        done_cnt = sum(1 for s in steps if s.get("status") == "completed")
        ev.update(kind="plan", verb="Plan", label=f"{done_cnt}/{len(steps)} steps", steps=steps)
    elif rtype == "error":
        f = _try_json(r.get("failure")) or {}
        ev.update(kind="error", verb="Error", label=_red(r.get("title") or f.get("message"), 200), detail=_red(f.get("message"), 400))
    elif rtype in ("run_interrupt_request", "run_interrupt_result"):
        ev.update(kind="error", verb="Stopped", label=_red(r.get("text") or r.get("title"), 200))
    elif rtype == "handoff":
        ev.update(kind="system", verb="Handoff", label=_red("Provider handoff" + (f" → {r['toModel']}" if r.get("toModel") else ""), 120))
    elif rtype in ("compaction", "notification", "system_notice"):
        ev.update(kind="system", verb="Compacted" if rtype == "compaction" else "Notice", label=_red(r.get("text") or r.get("title"), 200))
    else:
        return None
    return ev


class AgentsService:
    """Read-only SQLite observability service over T3's statev2.sqlite."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._event_cache: dict[str, list[dict[str, Any]]] = {}
        self._replay_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._usage_cache: tuple[float, dict[str, Any]] | None = None

    def open_db(self) -> sqlite3.Connection:
        if not self.db_path.is_file():
            raise FileNotFoundError(f"T3 state DB not found at {self.db_path}")
        conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 2000")
        return conn

    def environment_id(self) -> str:
        env_file = self.db_path.parent / "environment-id"
        try:
            return env_file.read_text(encoding="utf-8").strip()
        except Exception:
            return ""

    def _artifact_path(self, p: Any) -> Path | None:
        if not p:
            return None
        art = Path(os.environ.get("T3_BROWSER_ARTIFACTS", self.db_path.parent / "browser-artifacts"))
        try:
            base = art.resolve(strict=True)
            real = Path(str(p)).resolve(strict=True)
            if base in real.parents and real.suffix == ".png":
                return real
        except Exception:
            return None
        return None

    def _browser_facts(self, conn: sqlite3.Connection, ids: list[str]) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for item_id in ids:
            row = conn.execute(
                "select json_extract(payload_json,'$.output.structuredContent.url') url, "
                "json_extract(payload_json,'$.output.structuredContent.title') title, "
                "json_extract(payload_json,'$.output.structuredContent.screenshotPath') sp, "
                "json_extract(payload_json,'$.output.structuredContent.toolIcon.pageUrl') icon, "
                "json_extract(payload_json,'$.input.url') iurl, "
                "instr(payload_json, '\"type\":\"image\"') > 0 img "
                "from orchestration_v2_projection_turn_items where turn_item_id = ?",
                (item_id,),
            ).fetchone()
            if not row:
                continue
            url = next((x for x in (row["url"], row["iurl"], row["icon"]) if x), "")
            shot = bool(self._artifact_path(row["sp"]) or row["img"])
            out[item_id] = {"url": _red(url, 600), "title": _red(row["title"], 200), "shot": shot, "sensitive": is_sensitive_url(url)}
        return out

    def snapshot(self, *, window: str = "live", helpers: bool = False) -> dict[str, Any]:
        key = f"{window}|{helpers}"
        hit = self._cache.get(key)
        if hit and time.time() * 1000.0 - hit[0] < 2000:
            return hit[1]
        data = self._compute(window, helpers, key)
        self._cache[key] = (time.time() * 1000.0, data)
        return data

    def _load_threads(self, conn: sqlite3.Connection, since: str) -> list[dict[str, Any]]:
        rows = conn.execute(
            "select t.thread_id id, t.title, t.updated_at updated, t.created_at created, t.archived_at archived, "
            "json_extract(t.payload_json,'$.modelSelection.model') model, coalesce(t.provider_instance_id, t.default_provider) provider, "
            "json_extract(t.payload_json,'$.lineage.parentThreadId') parent, json_extract(t.payload_json,'$.lineage.relationshipToParent') rel, "
            "json_extract(t.payload_json,'$.runtimeMode') runtime, json_extract(t.payload_json,'$.branch') branch, "
            "p.title project, p.workspace_root root "
            "from orchestration_v2_projection_threads t left join projection_projects p on p.project_id = t.project_id "
            "where t.deleted_at is null and (t.updated_at >= ? or t.thread_id in "
            "(select thread_id from orchestration_v2_projection_runs where status in ('queued','preparing','starting','running','waiting'))) "
            "order by t.updated_at desc",
            (since,),
        ).fetchall()
        # Apply the display cap after classification so helper bursts cannot hide ordinary work.
        return [dict(r, helper=bool(HELPER_TITLE.match(r["title"] or ""))) for r in rows]

    def _compute(self, window: str, helpers: bool, key: str) -> dict[str, Any]:
        conn = self.open_db()
        try:
            now_ms = time.time() * 1000.0
            span = WINDOWS.get(window, WINDOWS["live"])
            since = datetime.fromtimestamp((now_ms - span) / 1000.0, tz=UTC).isoformat().replace("+00:00", "Z")
            threads = self._load_threads(conn, since)
            helper_count = sum(t["helper"] for t in threads)
            if not helpers:
                threads = [t for t in threads if not t["helper"]]

            env = self.environment_id()
            agents_list: list[dict[str, Any]] = []
            targets: dict[str, dict[str, Any]] = {}
            links: dict[str, dict[str, Any]] = {}
            feed: list[dict[str, Any]] = []
            all_ev: list[dict[str, Any]] = []

            for t in threads[:MAX_AGENTS]:
                run_row = conn.execute(
                    "select run_id id, ordinal, status, requested_at requested, completed_at completed, provider "
                    "from orchestration_v2_projection_runs where thread_id = ? order by ordinal desc limit 1",
                    (t["id"],),
                ).fetchone()
                run = dict(run_row) if run_row else {}
                cnt_row = conn.execute("select count(*) n from orchestration_v2_projection_runs where thread_id = ?", (t["id"],)).fetchone()
                runs_count = int(cnt_row["n"]) if cnt_row else 0
                item_rows = conn.execute(
                    f"{ITEM_SQL} where thread_id = ? and type <> 'checkpoint' and (run_id = ? or updated_at >= ?) order by ordinal desc limit 300",
                    (t["id"], run.get("id") or "", since),
                ).fetchall()
                events = [ev for r in item_rows if (ev := classify_item(dict(r))) is not None]
                in_run = [e for e in events if e.get("run") == run.get("id")]
                live = run.get("status") in RUN_ACTIVE
                open_asks = [e for e in in_run if e["kind"] == "ask" and (e["open"] or e.get("secretStatus") == "requested")]
                doing_ev = next((e for e in in_run if e["open"] and e["kind"] != "ask"), None) if live else None
                last_think = next((e for e in in_run if e["kind"] == "think"), None) if live else None
                result = next((e for e in in_run if e["kind"] == "result"), None) or next((e for e in events if e["kind"] == "result"), None)
                request = next((e for e in reversed(in_run) if e["kind"] == "user"), None)
                plan = next((e for e in in_run if e["kind"] == "plan"), None)
                last_action = next((e for e in in_run if e["kind"] in ("do", "access", "agent")), None)

                acc: dict[str, dict[str, Any]] = {}
                for e in events:
                    if not e.get("target"):
                        continue
                    tid = e["target"]["id"]
                    a = acc.setdefault(tid, {**e["target"], "count": 0, "lastAt": "", "ops": {}, "open": False})
                    a["count"] += 1
                    op_k = e["op"] or "call"
                    a["ops"][op_k] = a["ops"].get(op_k, 0) + 1
                    if not a["lastAt"] or (e["at"] or "") > a["lastAt"]:
                        a["lastAt"] = e["at"] or ""
                    if e["open"]:
                        a["open"] = True

                counts = {
                    "commands": sum(1 for e in in_run if e["type"] == "command_execution"),
                    "tools": sum(1 for e in in_run if e["type"] == "dynamic_tool"),
                    "files": sum(1 for e in in_run if e["type"] == "file_change" or e.get("op") == "write"),
                    "web": sum(1 for e in in_run if (e.get("target") or {}).get("kind") == "web"),
                    "asks": sum(1 for e in in_run if e["kind"] == "ask"),
                    "errors": sum(1 for e in in_run if e["kind"] == "error"),
                    "results": sum(1 for e in in_run if e["kind"] == "result"),
                }
                rs = run.get("status") or ""
                status = (
                    "asking" if open_asks
                    else ("working" if doing_ev else "thinking") if rs in RUN_ACTIVE
                    else "failed" if rs == "failed"
                    else "stopped" if rs in ("interrupted", "cancelled")
                    else "done" if rs == "completed"
                    else (rs or "idle")
                )
                title = _red(t.get("title") or "(untitled)", 120)
                accessing = sorted(acc.values(), key=lambda x: (x["open"], x["lastAt"]), reverse=True)
                agent_obj = {
                    "threadId": t["id"], "title": title, "project": t.get("project") or "", "root": t.get("root") or "",
                    "provider": run.get("provider") or t.get("provider") or "", "model": t.get("model") or "",
                    "runtime": t.get("runtime") or "", "branch": t.get("branch") or "",
                    "parentThreadId": t.get("parent"), "relationship": t.get("rel"),
                    "helper": t["helper"],
                    "archived": bool(t.get("archived")),
                    "status": status, "runStatus": rs, "runs": runs_count,
                    "runStartedAt": run.get("requested") or t.get("created"), "runCompletedAt": run.get("completed"),
                    "updatedAt": t.get("updated"), "link": f"https://app.t3.codes/threads/{env}/{t['id']}" if env else "",
                    "request": {"text": request["text"], "at": request["at"]} if request else None,
                    "doing": (
                        {"verb": doing_ev["verb"], "label": doing_ev["label"], "kind": doing_ev["kind"], "since": doing_ev["started"], "target": doing_ev["target"]}
                        if doing_ev
                        else ({"verb": "Thinking", "label": (last_think or {}).get("label") or "Planning the next step…", "kind": "think", "since": (last_think or {}).get("started") or run.get("requested"), "target": None} if live else None)
                    ),
                    "lastAction": {"verb": last_action["verb"], "label": last_action["label"], "at": last_action["at"], "target": last_action["target"], "status": last_action["status"]} if last_action else None,
                    "asking": [{"verb": e["verb"], "label": e["label"], "questions": e.get("questions"), "detail": e.get("detail") or "", "at": e["started"]} for e in open_asks],
                    "result": {"text": result["text"], "at": result["at"], "final": (not live and result.get("run") == run.get("id"))} if result else None,
                    "plan": {"steps": plan["steps"], "done": sum(1 for s in plan["steps"] if s.get("status") == "completed"), "total": len(plan["steps"])} if plan else None,
                    "accessing": accessing,
                    "counts": counts,
                    "strip": [{"kind": e["kind"], "tk": (e.get("target") or {}).get("kind", ""), "label": e["label"], "at": e["at"], "open": e["open"]} for e in events if e["kind"] not in ("think", "system")][:24],
                }
                agents_list.append(agent_obj)

                for e in events:
                    if e.get("target"):
                        all_ev.append({"id": e["id"], "threadId": t["id"], "agent": title, "at": e["at"], "open": e["open"], "status": e["status"], "kind": e["kind"], "verb": e["verb"], "label": e["label"], "type": e["type"], "tool": e.get("tool"), "target": e["target"]})
                    if e["kind"] not in ("think", "system") and len(feed) < 400:
                        feed.append({**e, "threadId": t["id"], "agent": title})
                for x in accessing:
                    tgt = targets.setdefault(x["id"], {"id": x["id"], "kind": x["kind"], "label": x["label"], "count": 0, "agents": [], "lastAt": "", "active": False})
                    tgt["count"] += x["count"]
                    tgt["agents"].append(t["id"])
                    if x["lastAt"] > tgt["lastAt"]:
                        tgt["lastAt"] = x["lastAt"]
                    active = bool(x["open"] or (now_ms - _parse_iso_ms(x["lastAt"]) < ACTIVE_MS))
                    if active:
                        tgt["active"] = True
                    links[f"{t['id']}|{x['id']}"] = {"agent": t["id"], "target": x["id"], "count": x["count"], "lastAt": x["lastAt"], "ops": x["ops"], "active": active}

            feed.sort(key=lambda e: e.get("at") or "", reverse=True)
            all_ev.sort(key=lambda e: e.get("at") or "", reverse=True)
            self._event_cache[key] = all_ev
            tl = sorted(targets.values(), key=lambda a: (a["active"], len(a["agents"]), a["count"]), reverse=True)
            keep_ids = {t["id"] for t in tl[:MAX_TARGETS]}
            shown = [t for t in tl if t["id"] in keep_ids]
            agent_ids = {a["threadId"] for a in agents_list}
            agent_links = [{"from": a["parentThreadId"], "to": a["threadId"], "rel": a.get("relationship") or "child"} for a in agents_list if a.get("parentThreadId") and a["parentThreadId"] in agent_ids]
            slim_feed = [{k: v for k, v in e.items() if k not in ("detail", "text", "questions", "steps")} for e in feed[:80]]
            return {
                "now": int(now_ms), "window": window, "since": since, "db": str(self.db_path),
                "agents": agents_list, "helperCount": helper_count, "targets": shown, "hiddenTargets": len(tl) - len(shown),
                "links": [lnk for lnk in links.values() if lnk["target"] in keep_ids], "agentLinks": agent_links,
                "feed": slim_feed,
                "stats": {
                    "agents": len(agents_list),
                    "live": sum(1 for a in agents_list if a["status"] in ("working", "thinking", "asking")),
                    "asking": sum(1 for a in agents_list if a["status"] == "asking"),
                    "targets": len(targets),
                    "activeLinks": sum(1 for lnk in links.values() if lnk["active"]),
                    "actions": sum(1 for e in feed if e["kind"] in ("do", "access")),
                    "errors": sum(1 for e in feed if e["kind"] == "error"),
                    "results": sum(1 for e in feed if e["kind"] == "result"),
                },
            }
        finally:
            conn.close()

    def timeline(self, thread_id: str) -> dict[str, Any]:
        if not thread_id:
            raise ValueError("id required")
        conn = self.open_db()
        try:
            rows = conn.execute(f"{ITEM_SQL} where thread_id = ? and type <> 'checkpoint' order by ordinal desc limit 400", (thread_id,)).fetchall()
            events = [ev for r in rows if (ev := classify_item(dict(r), long=True)) is not None]
            facts = self._browser_facts(conn, [e["id"] for e in events if e.get("tool") and re.search(r"(^|[._])(preview_[a-z_]+|t3_preview_close)$", str(e["tool"]))])
            for e in events:
                e["viewable"] = e["type"] in VIEWABLE
                if e["id"] in facts:
                    e.update(facts[e["id"]])
            return {"threadId": thread_id, "events": events}
        finally:
            conn.close()

    def replay(self, *, window: str = "6h", helpers: bool = False) -> dict[str, Any]:
        key = f"{window}|{helpers}"
        hit = self._replay_cache.get(key)
        if hit and time.time() * 1000.0 - hit[0] < 15_000:
            return hit[1]
        conn = self.open_db()
        try:
            now_ms = time.time() * 1000.0
            span = WINDOWS.get(window, WINDOWS["6h"])
            since = datetime.fromtimestamp((now_ms - span) / 1000.0, tz=UTC).isoformat().replace("+00:00", "Z")
            threads = self._load_threads(conn, since)
            if not helpers:
                threads = [t for t in threads if not t["helper"]]
            ev: list[dict[str, Any]] = []
            truncated = len(threads) > MAX_AGENTS
            nodes = [
                {
                    "threadId": t["id"], "title": _red(t.get("title") or "(untitled)", 120),
                    "project": t.get("project") or "", "parentThreadId": t.get("parent"),
                    "relationship": t.get("rel"), "created": t.get("created"), "helper": t["helper"],
                }
                for t in threads[:MAX_AGENTS]
            ]
            for t in threads[:MAX_AGENTS]:
                rows = conn.execute(f"{ITEM_SQL} where thread_id = ? and type <> 'checkpoint' and updated_at >= ? order by updated_at desc, ordinal desc limit 2001", (t["id"], since)).fetchall()
                truncated = truncated or len(rows) > 2000
                for r in reversed(rows[:2000]):
                    e = classify_item(dict(r))
                    if not e:
                        continue
                    at = _parse_iso_ms(e.get("at"))
                    if not at or at < now_ms - span:
                        continue
                    if e.get("target") or e["kind"] in ("error", "ask", "result"):
                        target = e.get("target")
                        ev.append({
                            "a": t["id"], "t": (target or {}).get("id"), "k": e["kind"], "at": int(at),
                            "op": e.get("op"), "status": e.get("status"), "verb": e.get("verb"),
                            "target": {k: target.get(k) for k in ("id", "kind", "label")} if target else None,
                        })
            ev.sort(key=lambda x: x["at"])
            data = {"from": int(now_ms - span), "to": int(now_ms), "nodes": nodes, "truncated": truncated or len(ev) > 8000, "events": ev[-8000:]}
            self._replay_cache[key] = (now_ms, data)
            return data
        finally:
            conn.close()

    def target_events(self, target_id: str, *, window: str = "live", helpers: bool = False, limit: int = 40) -> dict[str, Any]:
        if not target_id:
            raise LookupError("id required")
        self.snapshot(window=window, helpers=helpers)
        lim = max(1, min(int(limit or 40), 120))
        all_ev = [e for e in self._event_cache.get(f"{window}|{helpers}", []) if (e.get("target") or {}).get("id") == target_id][:lim]
        return {
            "target": target_id,
            "window": window,
            "events": [
                {
                    "id": e["id"], "threadId": e["threadId"], "agent": e["agent"], "at": e["at"], "open": e["open"],
                    "status": e["status"], "kind": e["kind"], "verb": e["verb"], "label": e["label"],
                    "type": e["type"], "tool": e.get("tool") or "", "viewable": e["type"] in VIEWABLE,
                }
                for e in all_ev
            ],
        }

    def detail(self, item_id: str, *, reveal: bool = False) -> dict[str, Any]:
        if not item_id or len(item_id) > 600:
            raise LookupError("id required")
        conn = self.open_db()
        try:
            meta_row = conn.execute(f"{ITEM_SQL} where turn_item_id = ?", (item_id,)).fetchone()
            if not meta_row:
                raise LookupError("item not found")
            row = conn.execute("select thread_id thread, payload_json p from orchestration_v2_projection_turn_items where turn_item_id = ?", (item_id,)).fetchone()
            p = _try_json(row["p"]) or {}
            ev = classify_item(dict(meta_row), long=True) or {"id": item_id, "kind": "system", "verb": p.get("type"), "label": "", "target": None, "at": None}
            dur = None
            if p.get("startedAt") and p.get("completedAt"):
                dur = round(_parse_iso_ms(p["completedAt"]) - _parse_iso_ms(p["startedAt"]))
            base = {
                "id": item_id, "threadId": row["thread"], "type": p.get("type"), "tool": p.get("toolName") or "",
                "status": p.get("status"), "kind": ev["kind"], "verb": ev["verb"], "label": ev["label"],
                "target": ev.get("target"), "startedAt": p.get("startedAt"), "completedAt": p.get("completedAt"),
                "at": ev.get("at"), "durationMs": dur,
            }
            ptype = p.get("type")
            if ptype == "command_execution":
                return {**base, "viewer": "terminal", "command": _red(p.get("input"), 4000), "output": _red(p.get("output"), CAP["text"]), "exitCode": p.get("exitCode")}
            if ptype == "file_change":
                return {**base, "viewer": "file", "path": _red(p.get("fileName"), 400), "change": True}
            if ptype == "web_search":
                return {**base, "viewer": "web", "queries": [_red(q, 400) for q in (_try_json(p.get("patterns")) or [])], "results": [{"url": _red(r.get("url"), 600), "title": _red(r.get("title"), 200), "snippet": _red(r.get("snippet"), 600)} for r in (p.get("results") or [])[:20]]}
            if ptype == "user_input_request":
                return {**base, "viewer": "ask", "questions": deep_red(p.get("questions") or []), "answer": deep_red(p.get("questionAnswer"))}
            if ptype == "secret_request":
                return {**base, "viewer": "ask", "secret": {"label": _red(p.get("label"), 200), "reason": _red(p.get("reason"), 500), "status": p.get("secretStatus") or ""}}
            if ptype == "subagent":
                return {**base, "viewer": "agent", "prompt": _red(p.get("prompt"), 6000), "result": _red(p.get("result"), CAP["text"]), "childThreadId": p.get("childThreadId")}
            if ptype != "dynamic_tool":
                return {**base, "viewer": "text", "text": _red(p.get("text") or p.get("message") or p.get("summary") or p.get("title") or "", CAP["text"])}

            inp = _try_json(p.get("input")) or p.get("input")
            out_raw = p.get("output")
            out_obj = _try_json(out_raw) if isinstance(out_raw, str) else out_raw
            if isinstance(out_obj, dict) and is_sensitive_url((out_obj.get("structuredContent") or {}).get("url") or (inp.get("url") if isinstance(inp, dict) else "")):
                return {**base, "viewer": "browser", "sensitive": True, "withheld": not reveal, "visibleText": "", "console": [], "network": [], "value": None}
            return {**base, "viewer": "mcp", "server": (ev.get("target") or {}).get("label") or "", "input": deep_red(inp, [20_000]), "output": deep_red(out_obj) if isinstance(out_obj, dict) else None, "outputText": "" if isinstance(out_obj, dict) else _red(out_raw, CAP["json"]), "hasImage": False}
        finally:
            conn.close()

    def shot(self, item_id: str) -> dict[str, Any]:
        conn = self.open_db()
        try:
            row = conn.execute("select payload_json p from orchestration_v2_projection_turn_items where turn_item_id = ?", (item_id,)).fetchone()
            if not row:
                raise LookupError("item not found")
            p = json.loads(row["p"])
            out_raw = p.get("output")
            out_obj = _try_json(out_raw) if isinstance(out_raw, str) else (out_raw or {})
            sc = (out_obj.get("structuredContent") or {}) if isinstance(out_obj, dict) else {}
            url = sc.get("url") or (_try_json(p.get("input")) or {}).get("url") or ""
            art = self._artifact_path(sc.get("screenshotPath"))
            if art:
                return {"buf": art.read_bytes(), "mime": "image/png", "sensitive": is_sensitive_url(url), "url": url}
            for c in (out_obj.get("content") or []) if isinstance(out_obj, dict) else []:
                if isinstance(c, dict) and c.get("type") == "image" and (c.get("source") or {}).get("data"):
                    return {"buf": base64.b64decode(c["source"]["data"]), "mime": c["source"].get("media_type") or "image/png", "sensitive": is_sensitive_url(url), "url": url}
            raise LookupError("no screenshot for this step")
        finally:
            conn.close()

    def usage_snapshot(self) -> dict[str, Any]:
        if self._usage_cache and time.time() * 1000.0 - self._usage_cache[0] < 60_000:
            return self._usage_cache[1]
        conn = self.open_db()
        try:
            now_dt = datetime.now(timezone(timedelta(hours=5, minutes=30)))
            since = (datetime.now(UTC) - timedelta(days=16)).isoformat().replace("+00:00", "Z")
            turns = conn.execute(
                "SELECT t.provider_turn_id id, t.thread_id thread, t.provider_thread_id pthread, t.started_at at, "
                "json_extract(t.payload_json,'$.tokenUsage.usedTokens') ctx, "
                "json_extract(r.payload_json,'$.modelSelection.model') model "
                "FROM orchestration_v2_projection_provider_turns t "
                "LEFT JOIN orchestration_v2_projection_run_attempts ra ON ra.attempt_id = t.run_attempt_id "
                "LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = ra.run_id "
                "WHERE t.started_at >= ? AND ctx > 0 ORDER BY t.provider_thread_id, t.started_at",
                (since,),
            ).fetchall()
            call_rows = conn.execute(
                "SELECT provider_turn_id id, count(*) n FROM orchestration_v2_projection_turn_items "
                "WHERE type IN ('command_execution','dynamic_tool','file_change','file_search','web_search','subagent','todo_list') "
                "AND provider_turn_id IS NOT NULL AND updated_at >= ? GROUP BY 1",
                (since,),
            ).fetchall()
            calls_map = {r["id"]: int(r["n"]) for r in call_rows}
            days = [{"date": (now_dt - timedelta(days=13 - i)).strftime("%Y-%m-%d"), "opus": 0, "sonnet": 0, "haiku": 0} for i in range(14)]
            by_date = {d["date"]: i for i, d in enumerate(days)}
            price = {"opus": 0.20, "sonnet": 0.10, "haiku": 0.01, "haikuLong": 0.05}
            week = {"tokens": 0, "turns": 0, "opus": 0, "sonnet": 0, "haiku": 0, "whatsapp": 0, "cost": 0.0, "allOpus": 0.0}
            before = dict(week)
            prev: dict[str, int] = {}
            for t in turns:
                mod = str(t["model"] or "")
                fam = "opus" if ("opus" in mod or "fable" in mod) else ("sonnet" if "sonnet" in mod else ("haiku" if "haiku" in mod else None))
                day_str = str(t["at"])[:10]
                ctx = int(t["ctx"] or 0)
                last = prev.get(t["pthread"])
                prev[t["pthread"]] = ctx
                if not fam or day_str not in by_date:
                    continue
                idx = by_date[day_str]
                start = min(last, ctx) if last is not None else min(40_000, ctx)
                toks = round((calls_map.get(t["id"], 0) + 1) * (start + ctx) / 2.0)
                days[idx][fam] += toks
                w = week if idx >= 7 else before
                w["tokens"] += toks
                w["turns"] += 1
                w[fam] += toks
                if str(t["thread"]).startswith("mcp:"):
                    w["whatsapp"] += toks
                w["cost"] += toks * (price["haikuLong"] if (fam == "haiku" and ctx > 100_000) else price[fam])
                w["allOpus"] += toks * price["opus"]

            def _done(w: dict[str, Any]) -> dict[str, Any]:
                cp = {k: v for k, v in w.items() if k not in ("cost", "allOpus")}
                cp["cheaperThanOpus"] = round((1.0 - w["cost"] / w["allOpus"]) * 100) if w["allOpus"] else 0
                return cp

            val = {"days": days, "week": _done(week), "before": _done(before)}
            self._usage_cache = (time.time() * 1000.0, val)
            return val
        finally:
            conn.close()
