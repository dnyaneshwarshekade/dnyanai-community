"""Host sysmon metrics, remote SSH probe, and daily digest builder (sysmon.js + digest.js parity)."""

from __future__ import annotations

import asyncio
import logging
import os
import socket
import time
from pathlib import Path
from typing import Any

from app.config import SSH_TARGET_RE

REMOTE_SH = "head -1 /proc/stat; sleep 1; head -1 /proc/stat; echo ==; nproc; cat /proc/loadavg; echo ==; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; echo ==; df -P -B1 / | tail -1; echo ==; hostname; cat /proc/uptime"
FAIL_STATUSES = frozenset({"failed", "error", "interrupted"})


def _mem_info() -> dict[str, int]:
    m: dict[str, int] = {}
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                tok = v.strip().split()[0]
                m[k] = int(tok) * 1024
    except Exception:
        return {"total": 0, "available": 0, "used": 0, "cache": 0, "swapTotal": 0, "swapUsed": 0}
    total = m.get("MemTotal", 0)
    avail = m.get("MemAvailable", 0)
    return {
        "total": total,
        "available": avail,
        "used": max(0, total - avail),
        "cache": m.get("Cached", 0) + m.get("Buffers", 0),
        "swapTotal": m.get("SwapTotal", 0),
        "swapUsed": max(0, m.get("SwapTotal", 0) - m.get("SwapFree", 0)),
    }


def _disks(paths: list[str]) -> list[dict[str, Any]]:
    seen: set[tuple[int, int]] = set()
    out: list[dict[str, Any]] = []
    for p in paths:
        try:
            st = os.statvfs(p)
        except OSError:
            continue
        key = (st.f_blocks, st.f_bfree)
        if key in seen:
            continue
        seen.add(key)
        total = st.f_blocks * st.f_frsize
        free = st.f_bavail * st.f_frsize
        used = (st.f_blocks - st.f_bfree) * st.f_frsize
        pct = round((1000 * used) / max(used + free, 1)) / 10.0
        out.append({"path": p, "total": total, "used": used, "free": free, "pct": pct})
    return out


async def _top_procs() -> list[dict[str, Any]]:
    try:
        proc = await asyncio.create_subprocess_exec(
            "ps",
            "-eo",
            "pid,pcpu,pmem,rss,comm",
            "--sort=-rss",
            "--no-headers",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        out_b, _ = await asyncio.wait_for(proc.communicate(), timeout=3.0)
        lines = out_b.decode("utf-8", "replace").strip().splitlines()[:6]
        out: list[dict[str, Any]] = []
        for ln in lines:
            parts = ln.strip().split()
            if len(parts) < 5:
                continue
            out.append(
                {
                    "pid": int(parts[0]),
                    "cpu": float(parts[1]),
                    "mem": float(parts[2]),
                    "rss": int(parts[3]) * 1024,
                    "name": " ".join(parts[4:]),
                }
            )
        return out
    except Exception:
        return []


def _cpu_counts() -> tuple[int, int, int]:
    with Path("/proc/stat").open() as stream:
        # Guest ticks are already included in user/nice.
        ticks = [int(x) for x in stream.readline().split()[1:9]]
    return sum(ticks), ticks[3] + ticks[4], ticks[4]


def _net_counts() -> tuple[int, int] | None:
    rx = tx = 0
    try:
        for line in Path("/proc/net/dev").read_text().splitlines()[2:]:
            name, counters = line.strip().split(":", 1)
            if name.startswith(("lo", "docker", "veth", "br-", "virbr")):
                continue
            fields = counters.split()
            rx += int(fields[0])
            tx += int(fields[8])
    except (OSError, ValueError, IndexError):
        return None
    return rx, tx


def parse_remote(output: str) -> dict[str, Any]:
    cpu, system, memory, disk, identity = output.split("==\n")
    before, after = [[int(x) for x in line.split()[1:9]] for line in cpu.strip().splitlines()]
    delta = sum(after) - sum(before)
    idle = sum(after[3:5]) - sum(before[3:5])
    cpus, load = system.strip().splitlines()
    mem = {line.split(":")[0]: int(line.split()[1]) * 1024 for line in memory.strip().splitlines()}
    total, used, free = map(int, disk.split()[1:4])
    host, uptime = identity.strip().splitlines()
    return {
        "host": host,
        "uptime": float(uptime.split()[0]),
        "cpus": int(cpus),
        "load": [float(x) for x in load.split()[:3]],
        "cpu": round(100 * (1 - idle / delta), 1) if delta > 0 else None,
        "mem": {
            "total": mem["MemTotal"],
            "used": mem["MemTotal"] - mem["MemAvailable"],
            "swapTotal": mem.get("SwapTotal", 0),
            "swapUsed": mem.get("SwapTotal", 0) - mem.get("SwapFree", 0),
        },
        "disk": {
            "path": "/",
            "total": total,
            "used": used,
            "free": free,
            "pct": round(100 * used / max(1, used + free), 1),
        },
    }


class SysmonService:
    """Host telemetry and daily digest builder."""

    def __init__(self) -> None:
        self._previous: tuple[float, tuple[int, int, int], tuple[int, int] | None] | None = None
        self._history: list[dict[str, Any]] = []
        self._remote_cache: dict[str, tuple[float, dict[str, Any]]] = {}

    def sample(self) -> None:
        stamp = time.monotonic()
        cpu, net = _cpu_counts(), _net_counts()
        previous = self._previous
        self._previous = stamp, cpu, net
        if previous is None:
            return
        then, old_cpu, old_net = previous
        elapsed, total = stamp - then, cpu[0] - old_cpu[0]
        if elapsed <= 0 or total <= 0:
            return
        busy = total - (cpu[1] - old_cpu[1])
        wait = cpu[2] - old_cpu[2]
        rx = tx = None
        if net is not None and old_net is not None:
            rx = max(0, net[0] - old_net[0]) / elapsed
            tx = max(0, net[1] - old_net[1]) / elapsed
        mem = _mem_info()
        disks = _disks(["/"])
        self._history.append(
            {
                "at": int(time.time() * 1000),
                "cpu": round(100 * min(total, max(0, busy)) / total, 1),
                "iowait": round(100 * min(total, max(0, wait)) / total, 1),
                "mem": round(100 * mem["used"] / mem["total"], 1) if mem["total"] else None,
                "disk": disks[0]["pct"] if disks else None,
                "load": os.getloadavg()[0],
                "rxps": rx,
                "txps": tx,
            }
        )
        del self._history[:-360]

    async def monitor(self) -> None:
        while True:
            try:
                self.sample()
            except (OSError, ValueError, IndexError):
                logging.getLogger(__name__).warning("Host sample unavailable", exc_info=True)
            await asyncio.sleep(10 if self._history else 1)

    async def snapshot(self, cfg: dict[str, Any]) -> dict[str, Any]:
        extra = ((cfg.get("autopilot") or {}).get("sensors") or {}).get("diskPaths") or []
        m = _mem_info()
        disks = _disks(["/", *extra])
        load = os.getloadavg() if hasattr(os, "getloadavg") else (0.0, 0.0, 0.0)
        sensors = (cfg.get("autopilot") or {}).get("sensors") or {}
        return {
            "host": socket.gethostname(),
            "cpus": os.cpu_count() or 1,
            "model": "",
            "uptime": float(Path("/proc/uptime").read_text(encoding="utf-8").split()[0])
            if Path("/proc/uptime").is_file()
            else 0.0,
            "load": list(load),
            "now": self._history[-1] if self._history else None,
            "mem": m,
            "disks": disks,
            "history": list(self._history),
            "every": 10_000,
            "top": await _top_procs(),
            "warn": {
                "disk": sensors.get("diskWarnPct") or 85,
                "diskCrit": sensors.get("diskCritPct") or 95,
                "mem": sensors.get("memWarnPct") or 90,
            },
        }

    async def remote(self, cfg: dict[str, Any]) -> dict[str, Any]:
        hosts = [
            h
            for h in ((cfg.get("sysmon") or {}).get("hosts") or [])
            if isinstance(h, dict) and h.get("name") and h.get("ssh")
        ][:12]
        out: list[dict[str, Any]] = []
        for h in hosts:
            ssh = str(h["ssh"])
            if not SSH_TARGET_RE.fullmatch(ssh):
                out.append(
                    {
                        "name": h["name"],
                        "ok": False,
                        "error": "invalid ssh destination (use user@host)",
                        "at": int(time.time() * 1000),
                    }
                )
                continue
            args = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=yes"]
            if h.get("port"):
                args.extend(["-p", str(h["port"])])
            args.extend(["--", ssh, REMOTE_SH])
            try:
                proc = await asyncio.create_subprocess_exec(
                    *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
                )
                try:
                    out_b, err_b = await asyncio.wait_for(proc.communicate(), timeout=12.0)
                except (TimeoutError, asyncio.CancelledError):
                    if proc.returncode is None:
                        proc.kill()
                    await proc.wait()
                    raise
                if proc.returncode != 0:
                    raise RuntimeError(err_b.decode("utf-8", "replace").strip().splitlines()[-1][:200])
                out.append(
                    {
                        "name": h["name"],
                        "ok": True,
                        **parse_remote(out_b.decode("utf-8", "replace")),
                        "at": int(time.time() * 1000),
                    }
                )
            except Exception as exc:
                out.append({"name": h["name"], "ok": False, "error": str(exc)[:200], "at": int(time.time() * 1000)})
        return {"hosts": out}


def build_digest(
    *, state: dict[str, Any], sys: dict[str, Any] | None, quotas: dict[str, Any] | None, hours: int = 24
) -> dict[str, Any]:
    now_ms = int(time.time() * 1000)
    since = now_ms - hours * 3600_000
    b = state.get("bridge") or {}
    hist = [h for h in (b.get("history") or []) if float(h.get("at") or 0) >= since]
    proj_counts: dict[str, int] = {}
    for h in hist:
        k = h.get("project") or "—"
        proj_counts[k] = proj_counts.get(k, 0) + 1
    top_projects = [{"name": k, "n": n} for k, n in sorted(proj_counts.items(), key=lambda x: x[1], reverse=True)[:5]]
    failures = [
        {
            "at": h.get("at"),
            "status": h.get("status"),
            "task": str(h.get("task") or "")[:120],
            "project": h.get("project") or "",
        }
        for h in reversed(hist)
        if h.get("status") in FAIL_STATUSES
    ][:5]
    quota_rows = []
    for k, v in ((quotas or {}).get("providers") or {}).items():
        used = max([0.0, *(float(w.get("usedPct") or 0) for w in (v.get("windows") or []))])
        resets = sorted(w.get("resetsAt") for w in (v.get("windows") or []) if w.get("resetsAt"))
        quota_rows.append(
            {
                "provider": k,
                "left": max(0, round(100 - used)),
                "resetsAt": resets[0] if resets else None,
                "ok": v.get("ok") is not False,
            }
        )
    quota_rows.sort(key=lambda x: x["left"])
    root_disk = (sys or {}).get("disks", [None])[0]
    mem = (sys or {}).get("mem") or {}
    d = {
        "at": now_ms,
        "since": since,
        "hours": hours,
        "tasks": {
            "total": len(hist),
            "completed": sum(1 for h in hist if h.get("status") == "completed"),
            "failed": sum(1 for h in hist if h.get("status") in FAIL_STATUSES),
            "plans": sum(1 for h in hist if h.get("status") == "plan"),
        },
        "running": len(b.get("pending") or []),
        "questions": len(b.get("questions") or []),
        "qa": len(b.get("qa") or []),
        "projects": top_projects,
        "failures": failures,
        "quota": quota_rows,
        "server": (
            {
                "host": sys["host"],
                "cpu": (sys.get("now") or {}).get("cpu"),
                "mem": (100.0 * mem["used"] / mem["total"]) if mem.get("total") else None,
                "disk": root_disk.get("pct") if root_disk else None,
                "diskFree": root_disk.get("free") if root_disk else None,
                "load": (sys.get("load") or [None])[0],
            }
            if sys
            else None
        ),
        "findings": state.get("findings"),
        "whatsapp": "down" if b.get("wacliDownSince") else "up",
    }
    d["text"] = (
        f"🌅 *Dnyan AI · last {hours} h*\n\n✅ {d['tasks']['completed']} done · ❌ {d['tasks']['failed']} failed · 📝 {d['tasks']['plans']} plans ({d['tasks']['total']} total)"
    )
    return d
