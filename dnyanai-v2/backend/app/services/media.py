"""Local extraction and explicit retention of reviewed, project-scoped excerpts."""

import asyncio
import hashlib
import hmac
import json
import os
import re
import shutil
import signal
import sqlite3
import sys
import tempfile
import time
import uuid
from contextlib import closing, contextmanager
from pathlib import Path

from fastapi import HTTPException

from app.security.redact import redact
from app.services import inspections, plan_advisor

MAX_BYTES = 12 * 1024**2
LIMIT = 40
WORKER = Path(__file__).with_name("media_worker.py")


def transcriber():
    return Path.home() / ".local" / "bin" / "transcribe"


def capabilities():
    return {
        "ocr": bool(shutil.which("tesseract")),
        "speech": os.access(transcriber(), os.X_OK),
        "maxBytes": MAX_BYTES,
        "limit": LIMIT,
    }


def scope(st, project):
    cfg = st.store.read()
    item = cfg.get("projects", {}).get(project)
    if not isinstance(item, dict) or project == "none" or not re.fullmatch(r"[\w-]{1,40}", project):
        raise HTTPException(409, "Choose a configured project.")
    return hashlib.sha256(json.dumps([project, item.get("repos")], sort_keys=True).encode()).hexdigest()


def proof(st, purpose, key, payload):
    return st.auth.sign("media-" + purpose + "-v1:" + key + json.dumps(payload, sort_keys=True))


def check_proof(st, purpose, key, payload, signature):
    if not signature.isascii() or not hmac.compare_digest(proof(st, purpose, key, payload), signature):
        raise HTTPException(409, "The project or evidence changed. Review again.")


async def process(args, cwd, raw, seconds):
    env = {k: os.environ[k] for k in ("PATH", "HOME", "TESSDATA_PREFIX", "DNYAN_OCR_LANG") if k in os.environ}
    env.update(HF_HUB_OFFLINE="1", OPENBLAS_NUM_THREADS="1")
    child = await asyncio.create_subprocess_exec(
        *args,
        cwd=cwd,
        env=env,
        start_new_session=True,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        out, _ = await asyncio.wait_for(child.communicate(raw), timeout=seconds)
    finally:
        if child.returncode is None:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await child.wait()
    if child.returncode or len(out) > 256_000:
        raise ValueError
    return json.loads(out)


async def extract(raw, text):
    with tempfile.TemporaryDirectory(prefix="dnyan-media-") as directory:
        try:
            info = await process(
                [sys.executable, "-I", str(WORKER.resolve()), "text" if text else "binary"], directory, raw, 45
            )
        except TimeoutError:
            raise HTTPException(504, "Media processing timed out.") from None
        except (OSError, ValueError):
            raise HTTPException(422, "Unsupported, damaged or oversized media. Check the file and limits.") from None
        if info["seconds"]:
            try:
                speech = await process([str(transcriber()), "speech.wav"], directory, b"", 90)
                transcript = speech["text"].strip()
                if not transcript:
                    raise ValueError
                info["parts"].append([f"Audio · {info['seconds']:.1f}s", transcript[:4000]])
            except (KeyError, TypeError, AttributeError, ValueError, OSError, TimeoutError):
                info["notes"].append("Speech could not be transcribed. Check the local speech model and recording.")
    if not info["parts"]:
        raise HTTPException(422, " ".join(info["notes"]) or "No readable content found.")
    return {
        "kind": info["kind"],
        "notes": info["notes"],
        "parts": [{"location": loc, "text": redact(value)} for loc, value in info["parts"]],
    }


def preview(st, key, extracted):
    data = {**extracted, "id": uuid.uuid4().hex, "expires": int(time.time()) + 600}
    return {"preview": data, "proof": proof(st, "preview", key, data)}


@contextmanager
def database(st):
    root = st.cfg.state_dir
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    file = root / "media.sqlite"
    if not file.exists():
        file.touch(mode=0o600, exist_ok=True)
    with closing(sqlite3.connect(file, timeout=1)) as db, db:
        db.execute("PRAGMA secure_delete=ON")
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS sources (
            id TEXT PRIMARY KEY, scope TEXT NOT NULL, created INTEGER NOT NULL,
            title TEXT NOT NULL, kind TEXT NOT NULL, parts TEXT NOT NULL)""")
        db.execute("CREATE TABLE IF NOT EXISTS spent (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)")
        db.execute("DELETE FROM spent WHERE expires <= ?", (int(time.time()),))
        yield db


def save(db, st, key, cmd):
    p = cmd.preview
    if not cmd.consent or not p or not cmd.title.strip() or not cmd.selected:
        raise HTTPException(400, "Review and select excerpts before saving.")
    check_proof(st, "preview", key, p, cmd.proof)
    if p["expires"] <= time.time() or db.execute("SELECT 1 FROM spent WHERE id=?", (p["id"],)).fetchone():
        raise HTTPException(409, "Preview expired or already saved.")
    if len(set(cmd.selected)) != len(cmd.selected) or any(i < 0 or i >= len(p["parts"]) for i in cmd.selected):
        raise HTTPException(400, "Select valid excerpts.")
    if db.execute("SELECT count(*) FROM sources WHERE scope=?", (key,)).fetchone()[0] >= LIMIT:
        raise HTTPException(409, "Remove a source before adding another.")
    parts = [p["parts"][i] for i in sorted(cmd.selected)]
    db.execute("INSERT INTO spent VALUES (?,?)", (p["id"], p["expires"]))
    db.execute(
        "INSERT INTO sources VALUES (?,?,?,?,?,?)",
        (p["id"], key, int(time.time() * 1000), redact(cmd.title.strip()), p["kind"], json.dumps(parts)),
    )


def library(db, key):
    return [
        {"id": i, "title": title, "kind": kind, "created": at, "count": n}
        for i, title, kind, at, n in db.execute(
            "SELECT id,title,kind,created,json_array_length(parts) FROM sources WHERE scope=? ORDER BY created DESC",
            (key,),
        )
    ]


def source(db, key, source_id):
    row = db.execute("SELECT title,kind,parts FROM sources WHERE scope=? AND id=?", (key, source_id)).fetchone()
    if not row:
        raise HTTPException(404, "Source no longer available.")
    return {"id": source_id, "title": row[0], "kind": row[1], "parts": json.loads(row[2])}


def tokens(text):
    return {s for s in re.findall(r"[\w\u0900-\u097f]+", text.casefold()) if len(s) > 1} - {
        "is",
        "what",
        "are",
        "of",
        "for",
        "the",
        "in",
        "to",
        "on",
        "and",
        "from",
        "does",
        "show",
        "compare",
        "which",
        "was",
        "how",
    }


def search(st, key, question):
    terms = tokens(question)
    if not terms:
        raise HTTPException(400, "Enter a specific topic.")
    ranked = []
    with database(st) as db:
        for item in library(db, key):
            best = None
            for part in source(db, key, item["id"])["parts"]:
                for offset in range(0, len(part["text"]), 500):
                    text = part["text"][offset : offset + 600].strip()
                    matches = len(terms & tokens(text))
                    if matches and (not best or matches > best[0]):
                        best = (
                            matches,
                            {
                                "source": item["id"],
                                "title": item["title"],
                                "kind": item["kind"],
                                "location": part["location"],
                                "text": text,
                            },
                        )
            if best:
                ranked.append(best)
    ranked.sort(key=lambda r: -r[0])
    return [hit for _, hit in ranked[:6]]


def compare(hits):
    fields = {}
    for i, hit in enumerate(hits, 1):
        for line in hit["text"].splitlines():
            pair = re.fullmatch(r"([\w\u0900-\u097f .-]{2,50})\s*[:=]\s*(.{1,100})", line.strip())
            if pair:
                values = fields.setdefault(pair[1].strip().casefold(), {}).setdefault(i, [])
                value = pair[2].strip()
                if value not in values:
                    values.append(value)
    return [
        {
            "field": field,
            "values": values,
            "different": len({v.casefold() for entries in values.values() for v in entries}) > 1,
        }
        for field, values in fields.items()
        if len(values) > 1
    ][:10]


async def brain_hits(st, project, question):
    try:
        result = await inspections.memory(st, project, question)
        hits = []
        for cid, parent in zip(result["citations"], result.get("_ids", []), strict=True):
            status, row = await st.brain.fetch("/citation?id=" + cid)
            if status != 200 or row["project"] != project or row["id"] != parent or not row["text"].strip():
                raise ValueError
            hits.append(
                {
                    "source": cid,
                    "title": "DnyanBrain",
                    "kind": "memory",
                    "location": "Citation " + cid[:8],
                    "text": redact(row["text"])[:600],
                }
            )
        return hits
    except (HTTPException, ValueError, OSError, KeyError, TypeError, AttributeError):
        raise HTTPException(502, "Brain references could not be verified. Try media search alone.") from None


def target(st, project):
    profile = plan_advisor.profile(st)
    return profile["target"] if profile and project in profile["projects"] else None
