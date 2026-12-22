"""Integrations: Asana, Backup, Permanent Instructions, Systemd/Logs."""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from app.config import UNIT_ALIASES, UNITS, BackendConfig, expand_path
from app.security.auth import atomic_write
from app.services.asana import AsanaService as AsanaService

BEGIN_GLOBAL = "<!-- BEGIN WA-T3 PERMANENT INSTRUCTIONS -->"
END_GLOBAL = "<!-- END WA-T3 PERMANENT INSTRUCTIONS -->"
BEGIN_PROJECT = "<!-- BEGIN WA-T3 PROJECT INSTRUCTIONS -->"
END_PROJECT = "<!-- END WA-T3 PROJECT INSTRUCTIONS -->"
PLUGIN_NAME = "wa-t3-instructions"
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")


async def run_cmd(cmd: str, args: list[str], *, timeout_s: float = 30.0, env: dict[str, str] | None = None, input_text: str | None = None) -> str:
    proc = await asyncio.create_subprocess_exec(
        cmd, *args,
        cwd=str(Path.home()),
        env=env,
        stdin=asyncio.subprocess.PIPE if input_text is not None else None,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out_b, err_b = await asyncio.wait_for(
            proc.communicate(input=input_text.encode("utf-8") if input_text is not None else None),
            timeout=timeout_s,
        )
    except TimeoutError as exc:
        proc.kill()
        await proc.wait()
        raise HTTPException(status_code=502, detail=f"{Path(cmd).name} timed out") from exc
    out = out_b.decode("utf-8", "replace")
    err = err_b.decode("utf-8", "replace")
    if proc.returncode != 0:
        raise RuntimeError(f"{Path(cmd).name} {args[0] if args else ''}: {(err or out).strip()[-600:]}")
    return out


def service_unit(name: str) -> str:
    unit = name.removesuffix(".service")
    target = UNIT_ALIASES.get(unit, unit)
    if target == "dnyanadmin":
        target = "dnyanai-backend"
    return target + (".service" if name.endswith(".service") else "")


async def systemctl_user(args: list[str], *, timeout_s: float = 30.0) -> str:
    mapped = [service_unit(arg) for arg in args]
    try:
        return await run_cmd("systemctl", ["--user", *mapped], timeout_s=timeout_s)
    except RuntimeError as e:
        if "not found" in str(e) or "Unit" in str(e):
            return "ignored-missing-unit"
        raise


async def service_status() -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for u in UNITS:
        try:
            txt = await systemctl_user([
                "show", f"{u}.service", "--timestamp=unix", "-p",
                "ActiveState,SubState,ActiveEnterTimestamp,MainPID,MemoryCurrent,NRestarts,UnitFileState,Description",
            ])
            p = dict(ln.split("=", 1) for ln in txt.strip().splitlines() if "=" in ln)
            ts_raw = p.get("ActiveEnterTimestamp", "")
            since = (
                datetime.fromtimestamp(int(ts_raw[1:]), tz=UTC).isoformat().replace("+00:00", "Z")
                if re.fullmatch(r"@\d+", ts_raw)
                else ts_raw
            )
            mem_raw = p.get("MemoryCurrent", "")
            pid_raw = p.get("MainPID", "")
            out.append({
                "unit": u,
                "description": p.get("Description", ""),
                "active": p.get("ActiveState", "unknown"),
                "sub": p.get("SubState", ""),
                "since": since,
                "pid": int(pid_raw) if pid_raw.isdigit() and int(pid_raw) > 0 else None,
                "memory": int(mem_raw) if mem_raw.isdigit() else None,
                "restarts": int(p.get("NRestarts") or 0),
                "enabled": p.get("UnitFileState", ""),
            })
        except Exception as exc:
            out.append({"unit": u, "active": "unknown", "error": str(exc)[:200]})
    return out


# ---------- Permanent instructions ----------
def pi_settings(raw: Any = None) -> dict[str, bool]:
    r = raw if isinstance(raw, dict) else {}
    return {
        "enabled": bool(r.get("enabled", False)),
        "syncGlobalClaude": bool(r.get("syncGlobalClaude", True)),
        "syncProjectFiles": bool(r.get("syncProjectFiles", True)),
    }


def default_instructions(cfg: dict[str, Any]) -> str:
    home = str(Path.home())
    render = cfg.get("renderBin") or f"{home}/.local/bin/render-visual"
    shot = cfg.get("shotBin") or f"{home}/.local/bin/shot"
    max_docs = cfg.get("maxDocsPerReply") or 6
    return (
        "# Permanent WhatsApp -> T3 Bridge Instructions\n\n"
        "## 1. Confidentiality (Applies Everywhere)\n"
        "- Never expose credentials, passwords, tokens, OTPs, or private keys.\n"
        "- Never expose bot/bridge internals in group chats.\n\n"
        f"## 5. WhatsApp Outbox & Visuals\n- Render: `{render}`\n- Shot: `{shot}` (max 6 images, {max_docs} docs)."
    )


def _upsert_block(existing: str, begin: str, end: str, body: str) -> str:
    block = f"{begin}\n{body.strip()}\n{end}"
    pat = re.compile(rf"{re.escape(begin)}[\s\S]*?{re.escape(end)}", re.MULTILINE)
    if pat.search(existing):
        return pat.sub(lambda _: block, existing).rstrip("\n") + "\n"
    trimmed = existing.rstrip()
    return f"{trimmed}\n\n{block}\n" if trimmed else f"{block}\n"


def _remove_block(existing: str, begin: str, end: str) -> str:
    kept = re.sub(rf"\n*{re.escape(begin)}[\s\S]*?{re.escape(end)}\n*", "\n\n", existing).strip("\n")
    return kept + "\n" if kept else ""


def _extract_block(existing: str, begin: str, end: str) -> str | None:
    m = re.search(rf"{re.escape(begin)}\n([\s\S]*?)\n{re.escape(end)}", existing or "", re.MULTILINE)
    return m.group(1).strip() if m else None


def read_permanent_text(bcfg: BackendConfig, cfg: dict[str, Any]) -> str:
    f = bcfg.config_dir / "permanent-instructions.md"
    if f.is_file():
        txt = f.read_text(encoding="utf-8").strip()
        if txt:
            return txt
    return default_instructions(cfg)


def write_permanent_text(bcfg: BackendConfig, content: str) -> Path:
    f = bcfg.config_dir / "permanent-instructions.md"
    if f.is_file():
        shutil.copy2(f, f.with_suffix(".md.bak"))
    atomic_write(f, content.rstrip() + "\n", mode=0o644)
    return f


def _claude_targets(bcfg: BackendConfig) -> list[dict[str, Any]]:
    home = Path.home()
    seen: set[Path] = set()
    out: list[dict[str, Any]] = []

    def add(label: str, d: str | Path) -> None:
        resolved = Path(expand_path(d, home)).resolve()
        if resolved in seen:
            return
        seen.add(resolved)
        out.append({"id": f"claude:{resolved}", "label": label, "kind": "claude", "file": str(resolved / "CLAUDE.md")})

    add("Claude global (~/.claude)", home / ".claude")
    if bcfg.t3_settings_path.is_file():
        try:
            s = json.loads(bcfg.t3_settings_path.read_text(encoding="utf-8"))
            for inst_id, inst in (s.get("providerInstances") or {}).items():
                hp = (inst.get("config") or {}).get("homePath") or inst.get("homePath")
                if hp:
                    add(f"Claude ({inst_id})", hp)
        except Exception:
            pass
    return out


def _antigravity_targets(bcfg: BackendConfig) -> list[dict[str, Any]]:
    """The rules file of our Antigravity plugin, in every Antigravity home where the plugin is installed."""
    rules = f"plugins/{PLUGIN_NAME}/rules/AGENTS.md"
    files = sorted((bcfg.t3_settings_path.parent / "providers" / "antigravity").glob(f"*/config/{rules}"))
    files.append(Path.home() / ".gemini" / "config" / rules)
    return [
        {"id": f"antigravity:{f}", "label": "Antigravity rules", "kind": "antigravity", "file": str(f)}
        for f in files if f.is_file()
    ]


def _project_groups(bcfg: BackendConfig, cfg: dict[str, Any]) -> list[dict[str, Any]]:
    home = Path.home()
    by_dir: dict[Path, list[dict[str, str]]] = {}
    for name, p in (cfg.get("projects") or {}).items():
        if not isinstance(p, dict) or not p.get("path"):
            continue
        raw = expand_path(p["path"], home)
        if ".." in raw:
            continue
        d = Path(raw).resolve()
        entries_here = by_dir.setdefault(d, [])
        brief = str(p.get("instructions") or "").strip()
        pf = Path(expand_path(p["instructionsFile"], home)).resolve() if p.get("instructionsFile") else (bcfg.projects_dir / f"{name}.md").resolve()
        if bcfg.projects_dir.resolve() in pf.parents and pf.suffix == ".md" and pf.is_file():
            ftxt = pf.read_text(encoding="utf-8").strip()
            if ftxt:
                brief = f"{brief}\n{ftxt}" if brief else ftxt
        if brief:
            entries_here.append({"name": name, "text": brief.strip()})

    out: list[dict[str, Any]] = []
    for d, entries in by_dir.items():
        if not entries:
            block = ""
        elif len(entries) == 1:
            block = f"## Permanent Project Instructions ({entries[0]['name']})\n{entries[0]['text']}"
        else:
            secs = [f"### Project: {e['name']}\n{e['text']}" for e in entries]
            block = "## Permanent Project Instructions\nWhen a prompt header includes `project:<name>`, apply ONLY the matching section below:\n\n" + "\n\n".join(secs)
        names = ", ".join(e["name"] for e in entries)
        out.append({
            "dir": str(d),
            "names": [e["name"] for e in entries],
            "block": block,
            "files": [
                {"id": f"proj-claude:{d}", "label": f"Project CLAUDE.md ({names})", "kind": "project-claude", "file": str(d / "CLAUDE.md")},
                {"id": f"proj-agents:{d}", "label": f"Project AGENTS.md ({names})", "kind": "project-agents", "file": str(d / "AGENTS.md")},
            ],
        })
    return out


def _targets(bcfg: BackendConfig, cfg: dict[str, Any], text: str) -> list[dict[str, Any]]:
    """Every file the instructions are written to, with the text each one should hold ("" means none)."""
    s = pi_settings(cfg.get("permanentInstructions"))
    general = text if s["enabled"] and s["syncGlobalClaude"] else ""
    out = [{**t, "want": general, "marks": (BEGIN_GLOBAL, END_GLOBAL)} for t in _claude_targets(bcfg)]
    # The Antigravity file belongs to our own plugin, so it holds nothing but the text.
    out += [{**t, "want": general, "marks": None} for t in _antigravity_targets(bcfg)]
    for grp in _project_groups(bcfg, cfg):
        want = grp["block"] if s["enabled"] and s["syncProjectFiles"] else ""
        out += [{**t, "want": want, "marks": (BEGIN_PROJECT, END_PROJECT), "dir": grp["dir"]} for t in grp["files"]]
    return out


def _target_status(t: dict[str, Any]) -> str:
    fp = Path(t["file"])
    raw = fp.read_text(encoding="utf-8") if fp.is_file() else ""
    has = (_extract_block(raw, *t["marks"]) if t["marks"] else raw.strip()) or ""
    if has == t["want"]:
        return "synced" if has else "off"
    if not t["want"]:
        return "left_over"
    return "out_of_date" if has else "missing"


def inspect_permanent(bcfg: BackendConfig, cfg: dict[str, Any]) -> dict[str, Any]:
    text = read_permanent_text(bcfg, cfg)
    targets = []
    for t in _targets(bcfg, cfg, text):
        status = _target_status(t)
        targets.append({
            **{k: t[k] for k in ("id", "label", "kind", "file")}, "dir": t.get("dir"),
            "exists": Path(t["file"]).is_file(), "status": status, "synced": status in ("synced", "off"),
        })
    return {
        "settings": pi_settings(cfg.get("permanentInstructions")),
        "text": text,
        "file": str(bcfg.config_dir / "permanent-instructions.md"),
        "targets": targets,
    }


def sync_permanent(bcfg: BackendConfig, cfg: dict[str, Any]) -> dict[str, Any]:
    """Make every file hold the current text. Text outside the managed block is never touched."""
    for t in _targets(bcfg, cfg, read_permanent_text(bcfg, cfg)):
        fp = Path(t["file"])
        if _target_status(t) in ("synced", "off") or not fp.parent.is_dir():
            continue
        cur = fp.read_text(encoding="utf-8") if fp.is_file() else ""
        if not t["marks"]:
            new = t["want"] + "\n" if t["want"] else ""
        elif t["want"]:
            new = _upsert_block(cur, *t["marks"], t["want"])
        else:
            new = _remove_block(cur, *t["marks"])
        atomic_write(fp, new, mode=0o644)
    return inspect_permanent(bcfg, cfg)


# ---------- Backup ----------
class BackupService:
    """Reads backup state written by dnyan-backup and starts systemd backup units."""

    def __init__(self, state_dir: Path | None = None, pass_file: Path | None = None) -> None:
        home = Path.home()
        self.state = state_dir or Path(os.environ.get("DNYAN_BACKUP_STATE", home / ".local/state/dnyan-backup"))
        self.passfile = pass_file or Path(os.environ.get("DNYAN_BACKUP_PASSFILE", home / ".config/dnyan-backup/passphrase"))

    def read_status(self) -> dict[str, Any] | None:
        sf = self.state / "status.json"
        if not sf.is_file():
            return None
        try:
            s = json.loads(sf.read_text(encoding="utf-8"))
            s.pop("pid", None)
            return s
        except Exception:
            return None

    def read_history(self, n: int = 30) -> list[dict[str, Any]]:
        hf = self.state / "history.jsonl"
        if not hf.is_file():
            return []
        lines = [ln for ln in hf.read_text(encoding="utf-8").splitlines() if ln.strip()][-n:]
        out = []
        for ln in reversed(lines):
            try:
                out.append(json.loads(ln))
            except Exception:
                continue
        return out

    async def snapshot(self) -> dict[str, Any]:
        status = self.read_status()
        history = self.read_history()
        pass_set = self.passfile.is_file() and self.passfile.stat().st_size > 0
        timer = {"active": False, "next": None}
        try:
            raw = await systemctl_user(["list-timers", "dnyan-backup.timer", "--all", "--output=json"], timeout_s=10.0)
            arr = json.loads(raw)
            if arr and arr[0].get("next"):
                timer = {"active": True, "next": datetime.fromtimestamp(arr[0]["next"] / 1e6, tz=UTC).isoformat().replace("+00:00", "Z")}
        except Exception:
            pass
        return {
            "status": status,
            "history": history,
            "timer": timer,
            "passphraseSet": pass_set,
            "lastGood": next((h for h in history if h.get("mode") == "run" and h.get("state") == "success"), None),
            "observations": [],
        }

    async def start(self, mode: str) -> dict[str, Any]:
        units = {"run": "dnyan-backup.service", "verify": "dnyan-backup-verify.service"}
        if mode not in units:
            raise HTTPException(status_code=400, detail="unknown mode")
        if (self.read_status() or {}).get("state") == "running":
            raise HTTPException(status_code=409, detail="a backup is already running")
        await systemctl_user(["start", "--no-block", units[mode]], timeout_s=15.0)
        return {"ok": True, "started": mode}

