"""Department configuration and evidence-based classification.

Only fixed category names and matched vocabulary go into evidence. Text used for
classification never becomes an event description or an export field.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field

from app.security.redact import redact


class Department(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    id: str = Field(pattern=r"^[a-z][a-z0-9-]{0,31}$")
    name: str = Field(min_length=2, max_length=72)
    short: str = Field(min_length=2, max_length=24)
    color: str = Field(pattern=r"^#[0-9A-Fa-f]{6}$")
    responsibilities: str = Field(min_length=3, max_length=400)
    lead: str | None = Field(None, max_length=60)
    roles: list[str] = Field(default_factory=list, max_length=16)
    keywords: list[str] = Field(default_factory=list, max_length=100)

    def public(self) -> dict:
        return self.model_dump(exclude={"keywords"}, exclude_none=True)


# A stable ID also identifies a workspace. Extra departments extend the floor.
DEFAULTS = [
    (
        "command",
        "DnyanAI Command Center",
        "DnyanAI",
        "#ff904e",
        "Interpret requests, delegate work, coordinate responses and consolidate final decisions.",
        "Coordinator",
        "coordination handoff delegate delegation orchestrate",
    ),
    (
        "network",
        "Network Team",
        "Network",
        "#52c6ff",
        "DNS, firewalls, routing, VPNs, connectivity and network diagnostics.",
        "Network engineer",
        "dns ping traceroute nslookup dig mtr routing firewall connectivity vpn network iptables ufw tcp udp dhcp subnet networking route53",
    ),
    (
        "cloud",
        "Cloud Team",
        "Cloud",
        "#83aaff",
        "AWS, Azure, cloud resources, infrastructure and capacity planning.",
        "Cloud engineer",
        "ec2 s3 iam kms eks ecr rds cloud aws awscli azure gcp cloudformation lambda cloudwatch cloudfront elasticache elb elbv2 sqs sns terraform infrastructure capacity vpc",
    ),
    (
        "security",
        "Security Team",
        "Security",
        "#ee91b3",
        "Access review, compliance, vulnerability assessment and security investigations.",
        "Security analyst",
        "security vulnerability vulnerabilities cve compliance encryption permissions trivy",
    ),
    (
        "devops",
        "DevOps Team",
        "DevOps",
        "#5cd5ba",
        "Delivery pipelines, deployments, containers, automation, logs and monitoring.",
        "Site reliability engineer",
        "deployment deploy docker kubectl kubernetes helm jenkins ci pipeline rollback systemctl journalctl monitoring metrics prometheus grafana nginx logs rollout ansible portainer",
    ),
    (
        "database",
        "Database Team",
        "Database",
        "#68dbde",
        "Database performance, queries, replication, backup and recovery.",
        "Database administrator",
        "postgres postgresql mysql mongodb sql sqlite sqlite3 redis psql replication backup recovery schema database indexes",
    ),
    (
        "development",
        "Development Team",
        "Development",
        "#849cff",
        "Application code, APIs, debugging, features and defect resolution.",
        "Software engineer",
        "coding python python3 javascript typescript java rust api apis fastapi node react nextjs threejs webgl webgpu frontend backend debugging debug application feature defect bug",
    ),
    (
        "research",
        "Research Team",
        "Research",
        "#bb9aff",
        "Technical discovery, web searches, solution evaluation and knowledge gathering.",
        "Researcher",
        "research evaluate evaluation searches benchmark",
    ),
    (
        "qa",
        "QA Team",
        "Quality",
        "#93d47f",
        "Testing, validation, regression analysis and acceptance verification.",
        "Test engineer",
        "regression test tests pytest testing validation validate verify verification jest playwright smoke lint ruff mypy eslint qa",
    ),
    (
        "analyst",
        "Business Analyst Team",
        "Business analysis",
        "#efbf72",
        "Requirements, business impact and acceptance criteria.",
        "Business analyst",
        "requirements criteria",
    ),
    (
        "management",
        "Management Team",
        "Management",
        "#f9b561",
        "Planning, priorities, approvals, escalations and progress tracking.",
        "Delivery manager",
        "planning plan prioritization priority escalation approval approvals assignment management",
    ),
    (
        "documentation",
        "Documentation Team",
        "Documentation",
        "#c6a1ce",
        "SOPs, root cause reports, release notes and technical knowledge management.",
        "Technical writer",
        "documentation documents report sop rca markdown",
    ),
]


def load_catalog(path: Path | None = None) -> dict[str, Department]:
    result = {
        k: Department(
            id=k,
            name=name,
            short=short,
            color=color,
            responsibilities=duties,
            lead="DnyanAI" if k == "command" else None,
            roles=[role],
            keywords=words.split(),
        )
        for k, name, short, color, duties, role, words in DEFAULTS
    }
    if path:
        overrides = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(overrides, list) or len(overrides) > 48:
            raise ValueError("Expected a list of department definitions")
        seen = set()
        for spec in overrides:
            if not isinstance(spec, dict) or not isinstance(spec.get("id"), str):
                raise ValueError("Each entry must contain a department ID")
            original = result.get(spec["id"])
            dept = Department.model_validate({**(original.model_dump() if original else {}), **spec})
            if dept.id in seen or dept.id in {"constructor", "prototype", "tostring"}:
                raise ValueError("Invalid or duplicate department ID")
            if not all(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,30}", word) for word in dept.keywords):
                raise ValueError("Keywords must be lowercase single terms")
            if not all(0 < len(role) <= 64 for role in dept.roles):
                raise ValueError("Invalid role name")
            labels = [dept.id, dept.name, dept.short, dept.responsibilities, *dept.roles, *dept.keywords]
            if dept.lead is not None:
                labels.append(dept.lead)
            if any(not text.strip() or not text.isprintable() or redact(text) != text for text in labels):
                raise ValueError("Use printable, non-sensitive department labels")
            seen.add(dept.id)
            result[dept.id] = dept
    return result


@dataclass(frozen=True)
class Decision:
    teams: tuple[str, ...] = ()
    method: str = "unclassified"
    confidence: float | None = None
    evidence: tuple[str, ...] = ()
    suggested: tuple[str, ...] = ()


_SOURCE_FILE = re.compile(r"\.(?:ts|tsx|js|jsx|py|java|go|rs|cpp|c|h|rb|css|html)(?: file)?$")
_MANIFEST = {
    "package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "tsconfig.json",
    "pyproject.toml", "requirements.txt", "requirements-dev.txt", "setup.py", "uv.lock", "makefile",
}
_INFRA_FILE = {
    "dockerfile", "dockerfile.dev", "dockerfile.prod", "docker-compose.yml",
    "docker-compose.yaml", "compose.yaml", "jenkinsfile", "nginx.conf",
}


def _file_evidence(filename: str, matched: dict[str, list[str]]) -> None:
    # Readers and editors can refer to the same allowlisted file label.
    # A generic redacted extension is still useful evidence of the file type.
    if filename in _MANIFEST:
        matched.pop("analyst", None)  # requirements.txt is a package manifest.
        matched["development"] = ["Package or build manifest"]
    elif filename in _INFRA_FILE:
        matched["devops"] = ["Deployment configuration"]
    elif _SOURCE_FILE.search(filename):
        matched["development"] = ["Source file"]
    elif re.search(r"\.md(?: file)?$", filename):
        matched["documentation"] = ["Markdown file"]
    elif re.search(r"\.sql(?: file)?$", filename):
        matched["database"] = ["SQL file"]


def _command_evidence(tool: str, words: set[str], matched: dict[str, list[str]]) -> None:
    executable = tool.partition(" ")[0]
    if executable == "terraform":
        matched.pop("management", None)  # terraform plan
        matched.pop("qa", None)  # terraform validate
    if executable in {"python", "python3", "node", "java", "go", "cargo"} and words & {
        "pytest", "test", "ruff", "jest", "lint", "mypy", "playwright"
    }:
        # Interpreter names describe the test runner, not independent coding work.
        matched.pop("development", None)
    if executable == "test" and words <= {"test", "shell"}:
        matched.pop("qa", None)  # POSIX test, e.g. test -f
    if executable in {"ip", "route", "nc", "ss", "netstat", "host"}:
        matched["network"] = ["Network diagnostic command"]
    if executable == "npm" and "audit" in words:
        matched["security"] = ["Package audit"]
    if executable == "aws" and "describe-security-groups" in words:
        matched.pop("security", None)  # Listing groups alone does not establish an audit.
    if executable in {"aws", "az", "gcloud"}:
        matched["cloud"] = ["Cloud CLI"]
        if matched.get("development") == ["api"]:
            matched.pop("development")


class Classifier:
    def __init__(self, catalog: dict[str, Department], semantic=None):
        self.catalog = catalog
        self.semantic = semantic
        self.vocab = {k: set(v.keywords) for k, v in catalog.items()}

    def classify(self, event: dict) -> Decision:
        meta = event.get("metadata_json")
        if not isinstance(meta, dict):
            meta = {}
        assigned = event.get("team_ids")
        if not isinstance(assigned, (list, tuple)) or not assigned:
            assigned = [event.get("team_id")]
        explicit = tuple(dict.fromkeys(k for k in assigned if isinstance(k, str) and k in self.catalog))
        if explicit:
            return Decision(explicit, "recorded", 1.0, ("Recorded department metadata",))
        kind = event.get("activity_type")
        if not isinstance(kind, str) or kind in {
            "usage", "think", "thinking", "result", "response", "message", "error",
            "ask", "question", "system", "notification", "status",
        }:
            return Decision()
        tool = event.get("tool_name")
        tool = tool.lower() if isinstance(tool, str) else ""
        resource = event.get("resource_name")
        resource = resource.lower() if isinstance(resource, str) else ""
        hints = event.get("_hints")
        if not isinstance(hints, (tuple, list)):
            hints = []
        words = set()
        for hint in [*hints[:32], tool, resource]:
            if isinstance(hint, str):
                for token in re.findall("[a-z0-9]+(?:-[a-z0-9]+)*", hint[:120].lower()):
                    words.add(token)
                    words.update(token.split("-"))
        matched = {k: sorted(words & vocab) for k, vocab in self.vocab.items() if words & vocab}
        if "iam" in words and words & {"audit", "review", "access", "policy", "roles", "get-role", "list-users"}:
            matched["security"] = ["IAM review"]
        if {"impact", "analysis"} <= words or {"acceptance", "criteria"} <= words:
            matched["analyst"] = ["Requirements analysis"]
        if "release" in words and "notes" in words:
            matched["documentation"] = ["Release notes"]
        if kind in {"file", "file_change", "file_search", "read", "write", "command"}:
            _file_evidence(resource, matched)
        if kind in {"command", "tool"}:
            _command_evidence(tool, words, matched)
        # An intent, a response, or a web query mentioning AWS is not evidence of an AWS call.
        ordered = tuple(sorted(matched, key=lambda k: -len(matched[k])))
        if kind in {"run", "request", "user", "input"}:
            return Decision(suggested=ordered)
        if kind in {"web", "web_search", "research_query"} or meta.get("research") is True:
            return Decision(("research",), "rule", 0.99, ("Recorded web research",))
        if kind == "brain":
            return Decision(("research",), "rule", 0.92, ("Recorded knowledge recall",))
        if kind in {"plan", "approval"} or event.get("event_type") == "approval":
            return Decision(("management",), "rule", 0.97, ("Plan or approval step",))
        if kind in {"validation", "test"}:
            return Decision(("qa",), "rule", 0.97, ("Recorded validation step",))
        if kind in {"delegation", "handoff"}:
            return Decision(("command",), "rule", 0.98, ("Delegation or handoff",))
        if ordered:
            evidence = tuple(self.catalog[k].short + " · " + ", ".join(matched[k][:4]) for k in ordered)
            return Decision(ordered, "rule", 0.92 if len(ordered) == 1 else 0.82, evidence)
        if self.semantic and words:
            guess = self.semantic(tuple(sorted(words)))
            if guess and guess[0] in self.catalog and 0.72 <= guess[1] <= 1:
                return Decision((guess[0],), "semantic", round(guess[1], 3), ("Local embedding similarity",))
        return Decision()
