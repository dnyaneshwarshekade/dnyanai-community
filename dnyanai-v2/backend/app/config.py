"""Backend configuration loader, validator, atomic saver, and backup manager."""
from __future__ import annotations

import fcntl
import json
import os
import re
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from app.rules import ROLES, rule_errors
from app.security.auth import atomic_write

MASK = "••••••••"
UNITS = ("dnyanai-bridge", "wacli-sync", "t3code", "dnyanadmin")
UNIT_ALIASES = {"wa-t3-bridge": "dnyanai-bridge", "wa-admin": "dnyanadmin", "dnyanai-backend": "dnyanadmin"}
HM_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
SSH_TARGET_RE = re.compile(r"^(?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9_][\w.-]*$")


def install_dir(parent: Path, name: str, legacy: str) -> Path:
    """Use an existing installation without splitting its state across directories."""
    current = parent / name
    old = parent / legacy
    return old if not current.exists() and old.exists() else current


def admin_env(key: str, default: str | Path) -> str:
    return os.environ.get(f"DNYANADMIN_{key}", os.environ.get(f"WA_ADMIN_{key}", str(default)))


def expand_path(p: str | Path, home: Path | None = None) -> str:
    h = str(home or Path.home())
    return re.sub(r"^~(?=/|$)", h, str(p or ""))


@dataclass
class BackendConfig:
    host: str = "127.0.0.1"
    port: int = 8790
    bridge_url: str = "http://127.0.0.1:8787"
    brain_url: str = "http://127.0.0.1:8797"
    config_path: Path = field(default_factory=lambda: install_dir(Path.home() / ".config", "dnyanai", "wa-t3-bridge") / "config.json")
    auth_path: Path = field(default_factory=lambda: install_dir(Path.home() / ".config", "dnyanai", "wa-t3-bridge") / "admin-auth.json")
    policy_path: Path = field(default_factory=lambda: install_dir(Path.home() / ".config", "dnyanai", "wa-t3-bridge") / "routing.json")
    state_dir: Path = field(default_factory=lambda: install_dir(Path.home() / ".local/state", "dnyanadmin", "wa-admin"))
    ledger_dir: Path = field(default_factory=lambda: install_dir(Path.home() / ".local/state", "dnyanai-bridge", "wa-t3-bridge") / "ledger")
    t3_db_path: Path = field(default_factory=lambda: Path.home() / ".t3" / "userdata" / "statev2.sqlite")
    t3_settings_path: Path = field(default_factory=lambda: Path.home() / ".t3" / "userdata" / "settings.json")
    web_out_dir: Path = field(default_factory=lambda: install_dir(Path.home() / "apps", "dnyanai", "wa-t3-bridge") / "admin" / "web" / "out")
    bridge_state_path: Path | None = None
    private_projects: list[str] = field(default_factory=lambda: ["local"])
    raw: dict[str, Any] = field(default_factory=dict)

    @property
    def config_dir(self) -> Path:
        return self.config_path.parent

    @property
    def projects_dir(self) -> Path:
        return self.config_dir / "projects"


def load_backend_config(config_path: str | Path | None = None) -> BackendConfig:
    home = Path.home()
    cfg_file = Path(config_path or os.environ.get("BRIDGE_CONFIG", install_dir(home / ".config", "dnyanai", "wa-t3-bridge") / "config.json"))
    raw: dict[str, Any] = {}
    if cfg_file.is_file():
        raw = json.loads(cfg_file.read_text(encoding="utf-8"))

    brain_raw = raw.get("brain") or {}
    return BackendConfig(
        host=admin_env("HOST", os.environ.get("BACKEND_HOST", "127.0.0.1")),
        port=int(admin_env("PORT", os.environ.get("BACKEND_PORT", 8790))),
        bridge_url=os.environ.get("BRIDGE_URL", "http://127.0.0.1:8787").rstrip("/"),
        brain_url=os.environ.get("BRAIN_URL", str(brain_raw.get("url") or "http://127.0.0.1:8797")).rstrip("/"),
        config_path=cfg_file,
        auth_path=Path(admin_env("AUTH", cfg_file.parent / "admin-auth.json")),
        policy_path=Path(os.environ.get("ROUTING_POLICY", cfg_file.parent / "routing.json")),
        state_dir=Path(admin_env("STATE", install_dir(home / ".local/state", "dnyanadmin", "wa-admin"))),
        ledger_dir=Path(os.environ.get("BRIDGE_LEDGER_DIR", install_dir(home / ".local/state", "dnyanai-bridge", "wa-t3-bridge") / "ledger")),
        t3_db_path=Path(os.environ.get("T3_STATE_DB", home / ".t3" / "userdata" / "statev2.sqlite")),
        t3_settings_path=Path(os.environ.get("T3_SETTINGS", home / ".t3" / "userdata" / "settings.json")),
        web_out_dir=Path(admin_env("PUBLIC_DIR", install_dir(home / "apps", "dnyanai", "wa-t3-bridge") / "admin" / "web" / "out")),
        bridge_state_path=Path(os.environ.get("BRIDGE_STATE_FILE", install_dir(home / ".local/state", "dnyanai-bridge", "wa-t3-bridge") / "state.json")),
        private_projects=list((raw.get("qa") or {}).get("privateProjects") or ["local"]),
        raw=raw,
    )


def mask_config(c: dict[str, Any]) -> dict[str, Any]:
    return {**c, "webhookSecret": MASK if c.get("webhookSecret") else ""}


def validate_config(c: Any) -> list[str]:
    errs: list[str] = []
    if not isinstance(c, dict):
        return ["config must be a JSON object"]
    if not c.get("webhookSecret"):
        errs.append("webhookSecret is required")
    tw = c.get("triggerWords")
    if not isinstance(tw, list) or not tw or not all(isinstance(w, str) and re.fullmatch(r"[\w-]+", w) for w in tw):
        errs.append("triggerWords must be a non-empty list of single words")
    senders = c.get("allowedSenders")
    if not isinstance(senders, list) or not all(re.fullmatch(r"\d{6,20}", str(n)) for n in senders):
        errs.append("allowedSenders must be a list of numbers (digits only, international form, no +)")
    if "roles" in c and c["roles"] is not None:
        if not isinstance(c["roles"], dict) or not all(
            re.fullmatch(r"\d{6,20}", str(k)) and v in ROLES for k, v in c["roles"].items()
        ):
            errs.append(f"roles must map numbers to one of {'/'.join(ROLES)}")
    if c.get("defaultRole") and c["defaultRole"] not in ROLES:
        errs.append(f"defaultRole must be one of {'/'.join(ROLES)}")

    projects = c.get("projects")
    if not isinstance(projects, dict) or not projects:
        errs.append("projects must have at least one project")
    else:
        for k, p in projects.items():
            if not isinstance(p, dict) or not p.get("path"):
                errs.append(f"project {k} needs a path")
        if c.get("defaultProject") and c["defaultProject"] not in projects:
            errs.append(f'defaultProject "{c["defaultProject"]}" is not in projects')

    for k in ("maxConcurrent", "threadIdleHours"):
        if c.get(k) is not None and not (isinstance(c[k], (int, float)) and not isinstance(c[k], bool) and c[k] >= 0):
            errs.append(f"{k} must be a non-negative number")

    for k in ("fallbacks", "helperFallbacks", "qaFallbacks"):
        if k in c and c[k] is not None:
            if not isinstance(c[k], list) or not all(
                isinstance(f, dict) and isinstance(f.get("provider"), str) and isinstance(f.get("model"), str)
                for f in c[k]
            ):
                errs.append(f"{k} must be a list of {{provider, model}}")

    if c.get("helper") is not None:
        hlp = c["helper"]
        if not isinstance(hlp, dict) or not isinstance(hlp.get("provider"), str):
            errs.append("helper must be an object with {provider, ...}")
        elif hlp.get("project") is not None:
            hp = str(hlp["project"])
            if not (hp.startswith("/") or hp.startswith("~/")):
                errs.append("helper.project must be an absolute or ~ path")
            if ".." in hp:
                errs.append("helper.project must not contain ..")

    if c.get("brain") is not None:
        br = c["brain"]
        if not isinstance(br, dict) or (
            br.get("url") is not None and not re.fullmatch(r"https?://[\w.:-]+(/[\w./-]*)?", str(br["url"]))
        ):
            errs.append("brain.url must be an http(s) URL to a local service")
        elif isinstance(br, dict):
            for bk in ("read", "learn", "qa"):
                if br.get(bk) is not None:
                    b_sel = br[bk]
                    if (
                        not isinstance(b_sel, dict)
                        or not re.fullmatch(r"[\w.-]{2,40}", str(b_sel.get("provider") or ""))
                        or not re.fullmatch(r"[\w./:-]{2,100}", str(b_sel.get("model") or ""))
                    ):
                        errs.append(f"brain.{bk} must have valid provider and model")
            for fbk in ("readFallbacks", "learnFallbacks", "qaFallbacks"):
                if br.get(fbk) is not None:
                    if not isinstance(br[fbk], list) or not all(
                        isinstance(f, dict) and isinstance(f.get("provider"), str) and isinstance(f.get("model"), str)
                        for f in br[fbk]
                    ):
                        errs.append(f"brain.{fbk} must be a list of {{provider, model}}")

    if "autopilot" in c and c["autopilot"] is not None:
        a = c["autopilot"]
        if not isinstance(a, dict):
            errs.append("autopilot must be an object")
        else:
            if not isinstance(a.get("enabled"), bool):
                errs.append("autopilot.enabled must be true or false")
            if a.get("owner") and not re.fullmatch(r"\d{6,20}@(s\.whatsapp\.net|lid)", str(a["owner"])):
                errs.append("autopilot.owner must be a WhatsApp id like NUMBER@s.whatsapp.net")
            if "groupAssessments" in a:
                scope = a["groupAssessments"]
                if not isinstance(scope, dict) or scope.get("mode") not in ("off", "shadow", "self") or type(scope.get("since", 0)) is not int:
                    errs.append("autopilot.groupAssessments requires off, shadow or self mode and an integer start time")
            for k in ("delete_data", "secrets"):
                if (a.get("policy") or {}).get(k) and a["policy"][k] != "never":
                    errs.append(f'autopilot.policy.{k} must stay "never"')

    if c.get("sysmon") is not None:
        sm = c["sysmon"]
        if not isinstance(sm, dict):
            errs.append("sysmon must be an object")
        elif sm.get("hosts") is not None:
            hosts = sm["hosts"]
            if not isinstance(hosts, list) or not all(
                isinstance(h, dict)
                and isinstance(h.get("name"), str)
                and isinstance(h.get("ssh"), str)
                and SSH_TARGET_RE.fullmatch(h["ssh"])
                and (not h.get("port") or (isinstance(h["port"], int) and 0 < h["port"] <= 65535))
                for h in hosts
            ):
                errs.append('sysmon.hosts must be a list of {name, ssh: "user@host", port?}')

    return errs + rule_errors(c)


class ConfigStore:
    """Thread/process-safe reader & atomic writer for DnyanAI Bridge config.json + backups."""

    def __init__(self, cfg: BackendConfig) -> None:
        self.cfg = cfg

    def read(self) -> dict[str, Any]:
        if not self.cfg.config_path.is_file():
            return {}
        return json.loads(self.cfg.config_path.read_text(encoding="utf-8"))

    def backups(self) -> list[dict[str, Any]]:
        if not self.cfg.config_dir.is_dir():
            return []
        out = [
            {"name": p.name, "mtime": p.stat().st_mtime * 1000.0}
            for p in self.cfg.config_dir.iterdir()
            if p.name.startswith("config.json.bak-") and p.is_file()
        ]
        out.sort(key=lambda x: x["mtime"], reverse=True)
        return out

    def save(self, nxt: dict[str, Any], *, expected: dict[str, Any] | None = None) -> None:
        self.cfg.config_dir.mkdir(parents=True, exist_ok=True)
        with (self.cfg.config_dir / ".config.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            cur = self.read()
            if expected is not None and cur != expected:
                raise FileExistsError("Configuration changed during review")
            self._write(nxt, cur)

    def _write(self, nxt: dict[str, Any], cur: dict[str, Any]) -> None:
        data = dict(nxt)
        if data.get("webhookSecret") == MASK or not data.get("webhookSecret"):
            data["webhookSecret"] = cur.get("webhookSecret", "")
        errs = validate_config(data)
        if errs:
            raise ValueError("; ".join(errs))
        if self.cfg.config_path.is_file():
            bak = self.cfg.config_dir / f"config.json.bak-{time.time_ns()}"
            shutil.copy2(self.cfg.config_path, bak)
            os.chmod(bak, 0o600)
            num_baks = [b for b in self.backups() if re.fullmatch(r"config\.json\.bak-\d+", b["name"])]
            for old in num_baks[20:]:
                (self.cfg.config_dir / old["name"]).unlink(missing_ok=True)
        atomic_write(self.cfg.config_path, json.dumps(data, indent=2) + "\n", mode=0o600)

    def project_file(self, name: str, p: dict[str, Any]) -> Path:
        base = self.cfg.projects_dir.resolve()
        raw = p.get("instructionsFile")
        target = Path(expand_path(raw)).resolve() if raw else (base / f"{name}.md").resolve()
        if base not in target.parents or target.suffix != ".md":
            raise ValueError(f"instructions file must be a .md file inside {base}")
        return target
