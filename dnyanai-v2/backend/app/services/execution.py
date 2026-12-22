"""Read-only task timeline and per-model metrics. Never expose prompts or raw errors."""

import sqlite3
import time
from collections import defaultdict
from contextlib import closing
from statistics import median

from app.routing.ledger import list_ledger_rows, sent_tokens
from app.security.redact import redact
from app.services.quotas import read


def execution(cfg, hours):
    since = time.time() - hours * 3600
    path = cfg.state_dir / "workflows.sqlite"
    if not path.exists():
        return dict(runs=[], models=[], recommendations=[])
    measured = {}
    for row in list_ledger_rows(cfg.ledger_dir, since_ms=since * 1000, limit=50000):
        actual = row.get("actual") or {}
        if actual.get("basis") == "measured":
            measured[row["id"]] = sent_tokens(actual) + int(actual.get("out") or 0)
    recovered = read(cfg.state_dir / "observer-results.json")
    groups = defaultdict(list)
    runs = []
    notes = []
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute(
            """SELECT run_id,status,current_node,created_at,updated_at,
            json_extract(state_json,'$.project'),json_extract(state_json,'$.provider'),
            json_extract(state_json,'$.model'),json_extract(state_json,'$.status'),
            json_extract(state_json,'$.routeReason'),json_extract(state_json,'$.blocked')
            FROM workflow_runs WHERE graph_name='task_graph' AND created_at>=? ORDER BY created_at DESC""",
            (since,),
        )
        for (
            rid,
            status,
            node,
            start,
            end,
            project,
            provider,
            model,
            outcome,
            why,
            blocked,
        ) in rows:
            if blocked:
                status = "blocked"
            elif status == "completed" and outcome:
                status = outcome
            if rid in recovered and status in ("running", "failed", "timeout"):
                status = f"T3 {recovered[rid]} · check thread"
            tokens = measured.get("bridge-" + rid)
            seconds = round(max(0, end - start), 1)
            run = dict(
                id=rid,
                project=project,
                status=status,
                node=node,
                at=int(start * 1000),
                seconds=seconds,
                provider=provider,
                model=model,
                tokens=tokens,
                why=redact(why or "")[:200],
            )
            if provider and model and status in ("completed", "failed", "timeout"):
                groups[provider, model].append(run)
            if len(runs) < 40:
                runs.append(run)
        if runs:
            indexed = {r["id"]: r for r in runs}
            for rid, node, status, at in db.execute(
                f"""SELECT run_id,node_name,status,created_at FROM workflow_checkpoints
                    WHERE run_id IN ({",".join("?" for _ in indexed)}) ORDER BY id""",
                list(indexed),
            ):
                indexed[rid].setdefault("steps", []).append(dict(node=node, status=status, at=int(at * 1000)))
    models = []
    for (provider, model), items in groups.items():
        successes = [r for r in items if r["status"] == "completed"]
        values = [r["tokens"] for r in successes if r["tokens"] is not None]
        rate = len(successes) / len(items)
        duration = median(r["seconds"] for r in items)
        # Reliability dominates. A five-minute median earns half the speed points.
        score = round(80 * rate + 20 / (1 + duration / 300)) if len(items) >= 3 else None
        models.append(
            dict(
                provider=provider,
                model=model,
                count=len(items),
                success=len(successes),
                median=round(duration, 1),
                score=score,
                measured=len(values),
                tokens=round(sum(values) / len(values)) if values else None,
            )
        )
        if len(items) >= 3 and rate < 0.8:
            notes.append(
                f"Review {provider} / {model} before assigning more work. {len(items) - len(successes)} of {len(items)} runs failed or timed out."
            )
    models.sort(key=lambda m: (m["score"] or 0, m["count"]), reverse=True)
    if models and models[0]["score"] is not None:
        best = models[0]
        notes.append(
            f"For similar tasks, consider {best['provider']} / {best['model']}. It completed {best['success']} of {best['count']} runs with a {best['median']:g}s median."
        )
    return dict(models=models, runs=runs, recommendations=notes)
