"""Providers snapshot, model catalog, routing config mutations, quotas, and live thread switch."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import re
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.security.auth import atomic_write
from app.security.redact import redact
from app.services.agents import AgentsService
from app.services.quota_monitor import record
from app.services.quotas import probe

ID_RE = re.compile(r"^[\w.:-]{1,80}$")
OPT_RE = re.compile(r"^[\w.-]{1,40}=[\w.-]{1,40}$")
QUOTA_TTL_MS = 5 * 60_000


def _opt_list(o: Any) -> list[str]:
    if not isinstance(o, list):
        return []
    out: list[str] = []
    for x in o:
        if isinstance(x, str):
            out.append(x)
        elif isinstance(x, dict) and x.get("id") is not None:
            out.append(f"{x['id']}={x.get('value', '')}")
    return [v for v in out if v]


def _sel(x: Any) -> dict[str, Any] | None:
    if not isinstance(x, dict) or not x.get("provider") or not x.get("model"):
        return None
    out: dict[str, Any] = {
        "provider": x["provider"],
        "model": x["model"],
        "options": _opt_list(x.get("options")),
        "label": x.get("label") or "",
    }
    if x.get("mode"):
        out["mode"] = x["mode"]
    return out


BRAIN_SCOPES: dict[str, tuple[str, str]] = {
    "brainRead": ("read", "readFallbacks"),
    "brainLearn": ("learn", "learnFallbacks"),
    "brainQa": ("qa", "qaFallbacks"),
}


def routing_summary(cfg: dict[str, Any]) -> dict[str, Any]:
    fbs = cfg.get("fallbacks") if isinstance(cfg.get("fallbacks"), list) else [cfg.get("fallback")]
    br = cfg.get("brain") if isinstance(cfg.get("brain"), dict) else {}
    return {
        "global": {"primary": _sel(cfg), "fallbacks": [s for f in fbs if (s := _sel(f))]},
        "helper": {
            "primary": _sel(cfg.get("helper")),
            "fallbacks": [s for f in (cfg.get("helperFallbacks") or []) if (s := _sel(f))],
        },
        "qa": {
            "primary": _sel(cfg.get("qa")),
            "fallbacks": [s for f in (cfg.get("qaFallbacks") or []) if (s := _sel(f))],
            "enabled": (cfg.get("qa") or {}).get("enabled") is not False,
        },
        "brainRead": {
            "primary": _sel(br.get("read")),
            "fallbacks": [s for f in (br.get("readFallbacks") or []) if (s := _sel(f))],
        },
        "brainLearn": {
            "primary": _sel(br.get("learn")),
            "fallbacks": [s for f in (br.get("learnFallbacks") or []) if (s := _sel(f))],
        },
        "brainQa": {
            "primary": _sel(br.get("qa")),
            "fallbacks": [s for f in (br.get("qaFallbacks") or []) if (s := _sel(f))],
        },
        "projects": {k: {"primary": _sel(p), "path": p.get("path")} for k, p in (cfg.get("projects") or {}).items()},
    }


def check_sel(s: Any, what: str) -> dict[str, Any]:
    if not isinstance(s, dict):
        raise ValueError(f"{what}: choose a provider and model")
    if not ID_RE.fullmatch(str(s.get("provider") or "")) or not ID_RE.fullmatch(str(s.get("model") or "")):
        raise ValueError(f"{what}: provider and model must be plain ids")
    opts = [str(x).strip() for x in (s.get("options") or []) if str(x).strip()]
    for o in opts:
        if not OPT_RE.fullmatch(o):
            raise ValueError(f'{what}: option "{o}" must look like key=value')
    out: dict[str, Any] = {"provider": s["provider"], "model": s["model"], "options": opts}
    if s.get("label"):
        out["label"] = str(s["label"])[:80]
    return out


def apply_routing(cfg: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    next_cfg = copy.deepcopy(cfg)
    scope = payload.get("scope")
    project = payload.get("project")
    primary = payload.get("primary")
    fallbacks = payload.get("fallbacks")
    fb = None if fallbacks is None else [check_sel(f, f"fallback {i + 1}") for i, f in enumerate(fallbacks or [])]

    if scope == "project":
        p = (next_cfg.get("projects") or {}).get(project)
        if not p:
            raise ValueError(f'unknown project "{project}"')
        if not primary:
            p.pop("provider", None)
            p.pop("model", None)
            p.pop("options", None)
        else:
            s = check_sel(primary, "primary")
            p.update({"provider": s["provider"], "model": s["model"], "options": s["options"]})
        return next_cfg

    if scope in BRAIN_SCOPES:
        key, fb_key = BRAIN_SCOPES[scope]
        br = dict(next_cfg.get("brain") or {})
        if not primary:
            br.pop(key, None)
            if fb is not None:
                if fb:
                    br[fb_key] = fb
                else:
                    br.pop(fb_key, None)
        else:
            s = check_sel(primary, "primary")
            br[key] = {"provider": s["provider"], "model": s["model"], "options": s["options"]}
            if fb is not None:
                br[fb_key] = fb
        next_cfg["brain"] = br
        return next_cfg

    s = check_sel(primary, "primary")
    if scope == "global":
        next_cfg.update({"provider": s["provider"], "model": s["model"], "options": s["options"]})
        if fb is not None:
            next_cfg["fallbacks"] = fb
            next_cfg.pop("fallback", None)
        return next_cfg
    if scope in ("helper", "qa"):
        next_cfg[scope] = {
            **(next_cfg.get(scope) or {}),
            "provider": s["provider"],
            "model": s["model"],
            "options": s["options"],
        }
        if fb is not None:
            next_cfg[scope + "Fallbacks"] = fb
        return next_cfg
    raise ValueError("scope must be global, project, helper, qa, brainRead, brainLearn or brainQa")


class ProvidersService:
    """Provides T3 provider metrics, catalog, cached quotas, and live thread switching."""

    def __init__(self, agents: AgentsService, t3_dir: Path, state_dir: Path) -> None:
        self.agents = agents
        self.t3_dir = t3_dir
        self.state_dir = state_dir
        self.quota_file = state_dir / "quotas.json"
        self._snap_cache: tuple[float, str, dict[str, Any]] | None = None
        self._quota_lock = asyncio.Lock()
        self._refresh_task = None
        self._last_probe = 0.0
        self._quota_cache: dict[str, Any] = self._read_json(self.quota_file) or {"at": 0, "providers": {}}

    @staticmethod
    def _read_json(path: Path) -> Any:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return None

    def snapshot(self, *, hours: int = 24, thread_ids: list[str] | None = None) -> dict[str, Any]:
        h = max(1, min(int(hours or 24), 24 * 30))
        tids_arg = thread_ids or []
        key = f"{h}:{','.join(tids_arg)}"
        if self._snap_cache and self._snap_cache[1] == key and time.time() * 1000.0 - self._snap_cache[0] < 3000:
            return self._snap_cache[2]

        conn = self.agents.open_db()
        try:
            env = self.agents.environment_id()
            since = datetime.fromtimestamp(time.time() - h * 3600, tz=UTC).isoformat().replace("+00:00", "Z")
            runs = conn.execute(
                "select r.thread_id, coalesce(r.provider_instance_id, r.provider) inst, r.provider driver, "
                "r.status, r.requested_at, r.completed_at from orchestration_v2_projection_runs r "
                "where r.requested_at >= ? order by r.requested_at",
                (since,),
            ).fetchall()
            buckets = min(h, 48)
            usage: dict[str, dict[str, Any]] = {}
            tids: set[str] = set(tid for tid in tids_arg if ID_RE.fullmatch(tid))
            now_s = time.time()
            for r in runs:
                inst = r["inst"]
                u = usage.setdefault(
                    inst,
                    {
                        "instance": inst,
                        "driver": r["driver"],
                        "runs": 0,
                        "failed": 0,
                        "active": 0,
                        "interrupted": 0,
                        "threads": set(),
                        "lastAt": "",
                        "models": {},
                        "ms": 0.0,
                        "done": 0,
                        "hourly": [0] * buckets,
                    },
                )
                u["runs"] += 1
                if r["status"] == "failed":
                    u["failed"] += 1
                elif r["status"] in ("interrupted", "cancelled"):
                    u["interrupted"] += 1
                elif r["status"] in ("queued", "preparing", "starting", "running", "waiting"):
                    u["active"] += 1
                u["threads"].add(r["thread_id"])
                if (r["requested_at"] or "") > u["lastAt"]:
                    u["lastAt"] = r["requested_at"]
                if r["completed_at"] and r["requested_at"]:
                    try:
                        d = (
                            datetime.fromisoformat(r["completed_at"].replace("Z", "+00:00")).timestamp()
                            - datetime.fromisoformat(r["requested_at"].replace("Z", "+00:00")).timestamp()
                        ) * 1000.0
                        if 0 < d < 6 * 3600_000:
                            u["ms"] += d
                            u["done"] += 1
                    except Exception:
                        pass
                try:
                    req_s = datetime.fromisoformat(r["requested_at"].replace("Z", "+00:00")).timestamp()
                    b = int((now_s - req_s) // 3600)
                    if 0 <= b < buckets:
                        u["hourly"][buckets - 1 - b] += 1
                except Exception:
                    pass

            h_rows = conn.execute(
                "select context_handoff_id id, thread_id, target_run_id, strategy, status, updated_at, payload_json "
                "from orchestration_v2_projection_context_handoffs order by updated_at desc limit 60"
            ).fetchall()
            handoffs = []
            for r in h_rows:
                p = json.loads(r["payload_json"] or "{}")
                msgs = (p.get("history") or {}).get("messages") or []
                last_u = next((m for m in reversed(msgs) if m.get("role") == "user"), None)
                handoffs.append(
                    {
                        "id": r["id"],
                        "threadId": r["thread_id"],
                        "link": f"https://app.t3.codes/threads/{env}/{r['thread_id']}" if env else "",
                        "at": p.get("createdAt") or r["updated_at"],
                        "updatedAt": r["updated_at"],
                        "status": r["status"],
                        "strategy": r["strategy"],
                        "delivery": (p.get("delivery") or {}).get("status") or "",
                        "covered": p.get("coveredRunOrdinals"),
                        "run": None,
                        "from": [
                            {"provider": m.group(1), "model": ""}
                            for m in re.finditer(r"from-provider-instance:([\w.-]+)", str(r["id"]))
                        ],
                        "to": {
                            "provider": (re.search(r"to-provider-instance:([\w.-]+)", str(r["id"])) or [None, ""])[1],
                            "model": "",
                        },
                        "messages": len(msgs),
                        "userMessages": sum(1 for m in msgs if m.get("role") == "user"),
                        "lastUser": redact(str(last_u.get("text") or ""))[:220] if last_u else "",
                        "summary": redact(
                            " · ".join(
                                ln
                                for ln in str(p.get("summaryText") or "").splitlines()
                                if not ln.startswith("Source item range")
                            )
                        )[:300],
                    }
                )

            transfers = [
                {"type": r["type"], "status": r["status"], "n": r["n"], "last": r["last"]}
                for r in conn.execute(
                    "select type, status, count(*) n, max(updated_at) last from orchestration_v2_projection_context_transfers group by type, status"
                ).fetchall()
            ]
            usage_list = sorted(
                [
                    {
                        **{k: v for k, v in u.items() if k not in ("ms", "done")},
                        "threads": len(u["threads"]),
                        "avgSec": round(u["ms"] / u["done"] / 1000.0) if u["done"] else None,
                    }
                    for u in usage.values()
                ],
                key=lambda x: x["runs"],
                reverse=True,
            )
            threads = {}
            for tid in tids:
                row = conn.execute(
                    """SELECT title,updated_at,coalesce(provider_instance_id,default_provider),payload_json
                       FROM orchestration_v2_projection_threads WHERE thread_id=? AND deleted_at IS NULL
                       AND archived_at IS NULL""",
                    (tid,),
                ).fetchone()
                if row:
                    sel = json.loads(row[3] or "{}").get("modelSelection") or {}
                    threads[tid] = dict(
                        threadId=tid,
                        title=redact(row[0] or ""),
                        updatedAt=row[1],
                        provider=sel.get("instanceId") or row[2],
                        model=sel.get("model"),
                        options=_opt_list(sel.get("options")),
                        link=f"https://app.t3.codes/threads/{env}/{tid}" if env else "",
                    )
            data = {
                "hours": h,
                "environmentId": env,
                "usage": usage_list,
                "handoffs": handoffs,
                "transfers": transfers,
                "threads": threads,
                "stats": {
                    "handoffs": len(handoffs),
                    "handoffsInWindow": sum(1 for x in handoffs if (x["at"] or "") >= since),
                    "runs": len(runs),
                    "failed": sum(1 for r in runs if r["status"] == "failed"),
                },
            }
            self._snap_cache = (time.time() * 1000.0, key, data)
            return data
        finally:
            conn.close()

    def catalog(self, cfg: dict[str, Any], snap: dict[str, Any]) -> dict[str, list[str]]:
        m: dict[str, set[str]] = {}
        r = routing_summary(cfg)
        for s in (r["global"], r["helper"], r["qa"], r["brainRead"], r["brainLearn"], r["brainQa"]):
            for item in [s.get("primary"), *(s.get("fallbacks") or [])]:
                if item and item.get("provider") and item.get("model"):
                    m.setdefault(item["provider"], set()).add(item["model"])
        for p in r["projects"].values():
            if p.get("primary"):
                m.setdefault(p["primary"]["provider"], set()).add(p["primary"]["model"])
        for u in snap.get("usage") or []:
            for mod in u.get("models") or {}:
                m.setdefault(u["instance"], set()).add(mod)
        return {k: sorted(v) for k, v in sorted(m.items())}

    def models(self, cfg: dict[str, Any], snap: dict[str, Any]) -> dict[str, Any]:
        settings = self._read_json(self.t3_dir / "settings.json") or {}
        manifest = ((self._read_json(self.t3_dir / "model-manifest.json") or {}).get("manifest") or {}).get(
            "providers"
        ) or {}
        inst: dict[str, dict[str, Any]] = {
            "claudeAgent": {"id": "claudeAgent", "driver": "claudeAgent", "label": "Claude", "enabled": True}
        }
        for pid, v in (settings.get("providerInstances") or {}).items():
            dname = v.get("driver") or pid
            disp = v.get("displayName")
            lbl = f"{disp}{' ' + pid.split('_')[-1] if re.search(r'_\d+$', pid) else ''}" if disp else pid
            inst[pid] = {"id": pid, "driver": dname, "label": lbl, "enabled": v.get("enabled") is not False}
        seen = self.catalog(cfg, snap)
        for pid in seen:
            inst.setdefault(pid, {"id": pid, "driver": re.sub(r"_\d+$", "", pid), "label": pid, "enabled": True})
        out: dict[str, list[dict[str, Any]]] = {}
        for i in inst.values():
            man = manifest.get(i["driver"]) or {}
            lst: list[dict[str, Any]] = []
            seen_slugs: set[str] = set()
            for m in man.get("models") or []:
                slug = m.get("slug")
                if not slug or slug in seen_slugs:
                    continue
                seen_slugs.add(slug)
                profile = (man.get("profiles") or {}).get(m.get("profile")) or {}
                caps = m.get("capabilities") or profile.get("capabilities") or {}
                options = []
                for desc in caps.get("optionDescriptors") or []:
                    choices = desc.get("options") or []
                    if not desc.get("id") or (not choices and desc.get("type") not in ("boolean", "toggle")):
                        continue
                    options.append({
                        "id": desc["id"], "label": desc.get("label") or desc["id"],
                        "values": [str(item["id"]) for item in choices if "id" in item],
                        "def": next((item.get("id") for item in choices if item.get("isDefault")), None),
                    })
                lst.append(
                    {"slug": slug, "name": m.get("name") or slug, "status": m.get("status") or "current", "options": options}
                )
            for slug in seen.get(i["id"], []):
                if slug not in seen_slugs:
                    seen_slugs.add(slug)
                    lst.insert(0, {"slug": slug, "name": slug, "status": "in use", "options": []})
            out[i["id"]] = lst
        return {"instances": list(inst.values()), "models": out}

    async def quotas(self, cfg: dict[str, Any], *, force: bool = False) -> dict[str, Any]:
        if not force and (
            self._last_probe
            and time.monotonic() - self._last_probe < QUOTA_TTL_MS / 1000
            or time.time() * 1000 - float(self._quota_cache.get("at") or 0) < QUOTA_TTL_MS
        ):
            return self._quota_cache
        if not self._refresh_task or self._refresh_task.done():
            self._refresh_task = asyncio.create_task(self._refresh(cfg))
        if force:
            return await asyncio.shield(self._refresh_task)
        return {**self._quota_cache, "stale": True, "refreshing": True}

    async def _refresh(self, cfg):
        async with self._quota_lock:
            self._quota_cache = await probe(self.t3_dir, cfg, self._quota_cache.get("providers") or {})
            self._last_probe = time.monotonic()
            atomic_write(self.quota_file, json.dumps(self._quota_cache))
            try:
                await asyncio.to_thread(record, self.quota_file.parent, self._quota_cache)
            except Exception:
                logging.getLogger(__name__).exception("Recording quota history failed")
            return self._quota_cache

    async def t3_exec(self, args: list[str], input_text: str, timeout_s: float = 180.0) -> dict[str, Any]:
        proc = await asyncio.create_subprocess_exec(
            "t3",
            *args,
            "--json",
            cwd=str(Path.home()),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out_b, err_b = await asyncio.wait_for(proc.communicate(input=input_text.encode("utf-8")), timeout=timeout_s)
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        stdout = out_b.decode("utf-8", "replace")
        try:
            return json.loads(stdout)
        except Exception as exc:
            err = err_b.decode("utf-8", "replace") or stdout or str(exc)
            raise RuntimeError(redact(err)[:400]) from exc

    async def switch_thread(
        self, cfg: dict[str, Any], *, thread_id: str, target: Any, cooldowns: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        if not ID_RE.fullmatch(str(thread_id or "")):
            raise ValueError("bad threadId")
        s = check_sel(target, "target")
        r = routing_summary(cfg)
        chain = [x for x in [r["helper"]["primary"], *r["helper"]["fallbacks"]] if x]
        now_ms = time.time() * 1000.0
        chain = [h for h in chain if float(((cooldowns or {}).get(h["provider"]) or {}).get("until") or 0) <= now_ms]
        if not chain:
            raise RuntimeError("every helper model is in cooldown; try again later")
        proj = (cfg.get("helper") or {}).get("project") or str(Path.home() / "apps")
        model_sel = {
            "instanceId": s["provider"],
            "model": s["model"],
            "options": [{"id": o.split("=")[0], "value": o.split("=", 1)[1]} for o in s["options"]],
        }
        prompt = f'Call t3_thread_configure with threadId "{thread_id}" and modelSelection {json.dumps(model_sel)}, then verify.'
        last_err: Exception = RuntimeError("switch failed")
        for h in chain:
            args = [
                "thread",
                "start",
                proj,
                "-",
                "--title",
                "DnyanAdmin helper: switch provider",
                "--provider",
                h["provider"],
                "--model",
                h["model"],
                "--wait",
            ]
            for o in h.get("options") or []:
                args.extend(["--option", o])
            try:
                out = await self.t3_exec(args, prompt, 240.0)
                self._snap_cache = None
                actual = self.snapshot(thread_ids=[thread_id])["threads"].get(thread_id) or {}
                if (
                    actual.get("provider") == s["provider"]
                    and actual.get("model") == s["model"]
                    and set(s["options"]).issubset(actual.get("options") or [])
                ):
                    return {
                        "ok": True,
                        "provider": actual["provider"],
                        "model": actual["model"],
                        "helper": f"{h['model']} ({h['provider']})",
                        "helperThreadId": out.get("threadId"),
                    }
                raise ValueError("T3 did not confirm the requested model. Refresh before retrying.")
            except (TimeoutError, ValueError):
                raise RuntimeError("Switch unconfirmed. Refresh before retrying.") from None
            except Exception as exc:
                last_err = exc
        raise last_err
