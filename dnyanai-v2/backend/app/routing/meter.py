"""Record only usage reported by the provider during a bridge run."""

import json
import os
import re
import sqlite3
import time
from contextlib import closing
from datetime import datetime
from pathlib import Path

from app.routing.ledger import PRICE, day_of, sent_tokens


def measure(file, start, end):
    calls = {}
    with file.open(encoding="utf-8") as stream:
        for line in stream:
            try:
                event = json.loads(line)
                if event.get("type") != "assistant":
                    continue
                msg = event["message"]
                key = msg.get("id") or event["uuid"]
                stamp = datetime.fromisoformat(event["timestamp"]).timestamp() * 1000
                if not start <= stamp <= end or msg["model"] == "<synthetic>":
                    continue
                u = msg["usage"]
                calls[key] = (
                    msg["model"],
                    {
                        "in": int(u["input_tokens"]),
                        "out": int(u["output_tokens"]),
                        "read": int(u.get("cache_read_input_tokens") or 0),
                        "write": int(u.get("cache_creation_input_tokens") or 0),
                    },
                )
            except (ValueError, TypeError, KeyError, AttributeError):
                continue
    if not calls:
        return {"basis": "not recorded"}
    result = {"basis": "measured", "calls": len(calls), "models": {}, "usd": 0.0}
    for model, usage in calls.values():
        rates = next((v for k, v in PRICE.items() if k in model.lower()), {})
        for k, v in usage.items():
            result[k] = result.get(k, 0) + v
            result["usd"] += v * rates.get(k, 0) / 1e6
        if not rates:
            result["priceUnknown"] = True
        result["contextLast"] = sent_tokens(usage)
        result.setdefault("contextFirst", result["contextLast"])
        result["models"][model] = result["models"].get(model, 0) + sum(usage.values())
    result["usd"] = round(result["usd"], 6)
    return result


def measure_codex(file, start, end, model):
    """Rate-limit updates can repeat the last usage. Count each cumulative total once."""
    seen = set()
    result = {"basis": "measured", "calls": 0, "in": 0, "read": 0, "write": 0, "out": 0, "priceUnknown": True}
    with file.open(encoding="utf-8") as stream:
        for line in stream:
            if '"token_count"' not in line:
                continue
            try:
                event = json.loads(line)
                payload = event["payload"]
                if event["type"] != "event_msg" or payload.get("type") != "token_count":
                    continue
                info = payload["info"]
                total = int(info["total_token_usage"]["total_tokens"])
                if total in seen:
                    continue
                stamp = datetime.fromisoformat(event["timestamp"]).timestamp() * 1000
                seen.add(total)
                if not start <= stamp <= end:
                    continue
                usage = info["last_token_usage"]
                inputs = int(usage["input_tokens"])
                cached = int(usage.get("cached_input_tokens") or 0)
                # Cached inputs and reasoning are already in the reported totals.
                outputs = int(usage["total_tokens"]) - inputs
                if min(inputs - cached, cached, outputs) < 0 or inputs + outputs == 0:
                    continue
            except (ValueError, TypeError, KeyError, AttributeError):
                continue
            result["in"] += inputs - cached
            result["read"] += cached
            result["out"] += outputs
            result["calls"] += 1
            result.setdefault("contextFirst", inputs)
            result["contextLast"] = inputs
    if not result["calls"]:
        return {"basis": "not recorded"}
    result["models"] = {model or "codex": sent_tokens(result) + result["out"]}
    return result


def actual(cfg, tid, start, end, model=None):
    with closing(sqlite3.connect(cfg.t3_db_path.as_uri() + "?mode=ro", uri=True)) as db:
        row = db.execute(
            """SELECT json_extract(payload_json,'$.nativeThreadRef.nativeId'),
        json_extract(payload_json,'$.providerInstanceId') FROM orchestration_v2_projection_provider_threads
        WHERE thread_id=? ORDER BY updated_at DESC LIMIT 1""",
            (tid,),
        ).fetchone()
    if not row or not re.fullmatch(r"[0-9a-fA-F-]{36}", row[0] or ""):
        return {"basis": "not recorded"}
    instance = json.loads(cfg.t3_settings_path.read_text()).get("providerInstances", {}).get(row[1], {})
    if instance.get("driver") == "codex":
        config = instance.get("config") or {}
        home = Path(config.get("shadowHomePath") or config.get("homePath") or "~/.codex").expanduser()
        path = next((home / "sessions").glob("*/*/*/*-" + row[0] + ".jsonl"), None)
        return measure_codex(path, start, end, model) if path else {"basis": "not recorded"}
    home = Path((instance.get("config") or {}).get("homePath") or instance.get("homePath") or "~/.claude").expanduser()
    path = next((home / "projects").glob("*/" + row[0] + ".jsonl"), None)
    return measure(path, start, end) if path else {"basis": "not recorded"}


def record(cfg, run, start):
    end = int(time.time() * 1000)
    s = run.state
    try:
        data = actual(cfg, s["threadId"], start, end, s.get("model"))
    except (sqlite3.Error, ValueError, KeyError, TypeError, OSError):
        data = {"basis": "not recorded"}
    row = {
        "ts": end,
        "id": "bridge-" + run.run_id,
        "actual": data,
        "action": s.get("lane"),
        "trigger": "monitor" if s.get("monitor") else "whatsapp",
        **{k: s.get(k) for k in ("project", "chat", "provider", "model", "threadId", "status")},
    }
    cfg.ledger_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = cfg.ledger_dir / (day_of(end) + ".jsonl")
    with os.fdopen(os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600), "a") as file:
        file.write(json.dumps(row) + "\n")
    return data.get("contextLast")
