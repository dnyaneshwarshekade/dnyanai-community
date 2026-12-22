"""Private WhatsApp shortcuts for the department catalog and scoped notebooks."""

import os
import re
from datetime import UTC, datetime
from pathlib import Path

from app.teams.catalog import load_catalog

NEEDS = {
    "command": "Priorities, escalation rules, cross-team decisions",
    "network": "Network zones, DNS ownership, connectivity runbooks",
    "cloud": "Account purpose, regions, cost limits, recovery plans",
    "security": "Control owners, review dates, incident procedures",
    "devops": "Release windows, deployment checks, rollback steps",
    "database": "Schema owners, retention, backup and restore checks",
    "development": "Service owners, API contracts, architecture decisions",
    "research": "Hypotheses, experiments, findings and sources",
    "qa": "Test environments, regression cases, release criteria",
    "analyst": "Metric definitions, source tables, reporting schedules",
    "management": "Milestones, dependencies, approvals and risks",
    "documentation": "Document owners, canonical links, review dates",
}


async def team_command(brain, project, command):
    parts = command.split(maxsplit=3)
    path = os.getenv("DNYANADMIN_TEAM_CATALOG")
    catalog = load_catalog(Path(path) if path else None)
    if len(parts) == 1:
        return (
            f"🧠 {len(catalog)} teams · {project}\n"
            + "\n".join(f"{k} — {NEEDS.get(k, d.short)}" for k, d in catalog.items())
            + "\n\ndnyan team devops · Private notes only. Never save secrets or personal data."
        )
    if command.lower() == "teams history":
        return await history_command(brain, project, "", "")
    team = parts[1].lower()
    if team not in catalog:
        return "🧠 Unknown team. Try dnyan teams."
    op = parts[2].lower() if len(parts) > 2 else "info"
    text = parts[3] if len(parts) > 3 else ""
    if op == "history":
        return await history_command(brain, project, team, text)
    header = f"🧠 Team {team} · {project}\n"
    usage = f"dnyan team {team} remember <note> / ask <question> / list [page] / history [keywords] / forget <id>"
    if op not in {"remember", "ask", "forget", "info", "list"} or (
        op != "list" and bool(text) != (op in {"remember", "ask", "forget"})
    ):
        return header + usage
    result = await brain.post(
        "/team-memory", dict(principal="me", project=project, team=team, operation=op, text=text), timeout_s=8
    )
    if not result:
        return (
            header
            + "Request unsuccessful. Check project access, note length (700 characters), sensitive content and capacity."
        )
    if op == "info":
        dept = catalog[team]
        return (
            header + f"{dept.name} · {result['count']}/512 notes\n{dept.responsibilities}\n"
            f"Store: {NEEDS.get(team, dept.responsibilities)}. Include the owner, source and review date.\n"
            "Keep secrets and personal data out. Notes stay until removed.\n" + usage
        )
    if op == "remember":
        return header + "Saved " + result["id"]
    if op == "forget":
        return header + ("Removed" if result["removed"] else "ID not found")
    next_page = f"\nMore · dnyan team {team} list {int(text or 1) + 1}" if result.get("more") else ""
    return (
        header
        + (
            "\n".join(
                f"{n['id']} · {datetime.fromtimestamp(n['saved'], UTC):%Y-%m-%d} · {n['text']}" for n in result["notes"]
            )
            or "No matching notes."
        )
        + next_page
    )


def automatic_note(cfg, text):
    """Only plain statements. Unknown project prefixes must never use the default."""
    from app.security.redact import redact
    from app.teams.capture import candidate

    if (cfg.get("brain") or {}).get("autoTeamMemory", True) is not True:
        return None
    text = text.strip()
    project = cfg.get("defaultProject")
    if text.startswith("@"):
        head, _, text = text.partition(" ")
        project = {k.lower(): k for k in cfg.get("projects", {})}.get(head[1:].lower())
    if not project or project not in (cfg.get("projects") or {}) or redact(text) != text:
        return None
    result = candidate(text)
    if not result:
        return None
    team, note = result
    path = os.getenv("DNYANADMIN_TEAM_CATALOG")
    catalog = load_catalog(Path(path) if path else None)
    if team not in catalog:
        return None
    return project, team, note


async def save_automatic(brain, selection):
    project, team, text = selection
    result = await brain.post(
        "/team-memory",
        dict(principal="me", project=project, team=team, operation="remember", text=text),
        timeout_s=8,
    )
    if not result or not result.get("id"):
        return "🧠 No confirmed save. Check team access, capacity or sensitive content."
    return f"🧠 Saved to {team} · {project}\nTo remove it, send dnyan @{project} team {team} forget {result['id']}"


async def history_command(brain, project, team, query):
    result = await brain.post(
        "/group-history", dict(principal="me", project=project, team=team, query=query), timeout_s=10
    )
    if not result:
        return "🧠 Group history unavailable. Use the default project in your self-chat."
    if not team:
        kinds = result.get("kinds", {})
        if result.get("contextReady"):
            summary = (
                "Conversations · "
                + str(sum(v for k, v in kinds.items() if k != "statement"))
                + " · "
                + " · ".join(f"{k} {v}" for k, v in sorted(kinds.items()) if k != "statement")
                + "\n"
            )
        else:
            summary = "Conversation analysis not ready.\n"
        discussions = result.get("discussionCounts", {})
        if discussions:
            summary += f"Additional discussions · {sum(discussions.values())} (unverified)\n"
        lines = [
            f"{key} · {result['counts'].get(key, 0)} findings"
            + (f" · {discussions[key]} discussions" if key in discussions else "")
            for key in sorted(result["counts"].keys() | discussions.keys())
        ]
        return (
            f"🧠 Group history · {result['groups']} groups · {result['scanned']} messages scanned\n"
            f"{result['contributing']} groups with matching statements\n"
            + summary
            + "\n".join(lines)
            + "\nTry dnyan team devops history discussions"
        )
    lines = [
        f"{datetime.fromtimestamp(n['saved'], UTC):%Y-%m-%d} · group {n['group']} · {'inferred discussion' if n.get('inferred') else n.get('kind', 'statement')} · {n['text']}"
        for n in result["notes"]
    ]
    if query.split() and query.split()[0].casefold() == "discussions":
        message = f"🧠 Team {team} · discussion only · outcome unverified\n" + (
            "\n".join(lines) or "No matching discussions."
        )
        if result.get("nextPage"):
            terms = re.sub(r"^discussions(?: page [1-9][0-9]{0,3})?(?: |$)", "", query, flags=re.I)
            message += f"\nMore · dnyan team {team} history discussions page {result['nextPage']} {terms}".rstrip()
        return message
    return f"🧠 Team {team} · unverified group statements\n" + ("\n".join(lines) or "No matching statements.")
