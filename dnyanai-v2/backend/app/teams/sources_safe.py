"""Allowlisted operational facts shared by read-only Team Office source adapters.

Free text stays on the source side. An existing generic secret filter cannot prove a
customer name, private hostname, code fragment or part of a WhatsApp prompt is safe.
"""

from __future__ import annotations

import hashlib
import json
import re
import shlex
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import urlsplit

from app.security.redact import redact

TECHNICAL = frozenset(
    """
dns ping traceroute nslookup dig mtr routing route firewall connectivity vpn network iptables
ufw tcp udp dhcp tls subnet vpc gateway proxy networking ec2 s3 iam kms eks ecr rds cloud
aws awscli azure gcp cloudformation lambda cloudwatch cloudfront elasticache elb elbv2 sqs sns
terraform infrastructure capacity containers instance instances cluster storage postgres postgresql
mysql mongodb sql sqlite sqlite3 redis psql replication backup recovery schema migration database
indexes query queries security vulnerability vulnerabilities cve scan access review audit compliance
encryption permissions policy role code coding python python3 javascript typescript java rust go api
apis fastapi node react nextjs threejs webgl webgpu web dashboard backend frontend debugging
debug application feature defect bug fix errors http https 429 500 502 503 504 deployment deploy
docker docker-compose kubectl kubernetes helm jenkins ci cd pipeline release rollback systemctl
journalctl monitoring metrics prometheus grafana nginx logs log build regression test tests pytest
testing validation validate verify verification jest playwright smoke lint ruff mypy unit integration
qa acceptance documentation documents report sop rca markdown docs notes requirements impact
analysis criteria planning plan prioritization priority escalation approval approvals assignment
delegate delegation management technical research search searches evaluate evaluation benchmark
performance investigation investigate alert incident dependency dependency-chain blocker waiting
dependency resolution architecture design implementation delivery installation troubleshooting
""".split()
)
QUERY_WORDS = TECHNICAL | frozenset(
    """
a an the on of in to for with by how why what can is are from and at as use using configure
configuration setup example tutorial guide reference official documentation docs manual best
practices troubleshooting failure failed error debug timeout connection refused target health
check checks load balancer instance group status bad upstream server response code container
healthcheck healthchecks service services cli sdk client example examples list describe create
read write request requests network test tests certificate policy permissions authentication
authorization restore table index slow deadlock explain optimize optimization memory cost issues
path paths pathfinding collision avoidance 3d 2d interactive virtual office isometric office
map graph layout visualization monitoring real time realtime rendering instancing instanced
mesh meshes gltf glb animations animation skeleton character walking command commands version
performance latency browser compatibility three js pixijs drei fiber github microsoft google
public service redis python postgresql kubernetes webgl2 route53 cache caching page pages
""".split()
)
PUBLIC_HOSTS = frozenset(
    """
aws.amazon.com docs.aws.amazon.com repost.aws developer.mozilla.org python.org docs.python.org
pypi.org fastapi.tiangolo.com postgresql.org www.postgresql.org dev.mysql.com redis.io sqlite.org
www.sqlite.org docs.docker.com kubernetes.io helm.sh jenkins.io www.jenkins.io grafana.com
prometheus.io nginx.org docs.nginx.com learn.microsoft.com cloud.google.com docs.cloud.google.com
github.com docs.github.com nodejs.org react.dev nextjs.org threejs.org docs.pmnd.rs pixijs.com
doc.babylonjs.com d3js.org reactflow.dev web.dev w3.org www.w3.org developer.chrome.com
openai.com platform.openai.com developers.openai.com openai.github.io docs.langchain.com
docs.crewai.com microsoft.github.io docs.workadventu.re support.gather.town docs.omniverse.nvidia.com
developer.nvidia.com owasp.org csrc.nist.gov stackoverflow.com
""".split()
)
KNOWN_FILES = frozenset(
    """
README.md CONTRIBUTING.md CHANGELOG.md LICENSE Dockerfile docker-compose.yml docker-compose.yaml
compose.yaml Makefile Jenkinsfile package.json package-lock.json yarn.lock pnpm-lock.yaml tsconfig.json
pyproject.toml requirements.txt requirements-dev.txt setup.py pytest.ini uv.lock index.html app.py
main.py server.py nginx.conf Dockerfile.dev Dockerfile.prod
""".split()
)
FILE_WORDS = TECHNICAL | frozenset(
    """
app main server client src db users models model routes controllers services views view page
router index config settings common utils util core tests test helpers helper admin health jobs
tasks task team teams office agents agent data state main readme styles style base dependencies
deps main application schedule scheduler event events source sources graph engine auth endpoint
healthcheck component components command dashboard controller security api handler error errors
""".split()
)
FILE_EXTENSIONS = frozenset("py js jsx ts tsx java rb c cpp h go rs sh css html md txt sql toml json yaml yml".split())
PROVIDERS = frozenset(
    """
openai codex claude claudeagent anthropic gemini google googleai geminicli microsoft azure antigravity freellmapi
bedrock ollama groq cerebras openrouter opencode copilot mistral vertexai deepseek
""".split()
)
MODEL_RE = re.compile(
    r"(?:gpt|o1|o3|o4|claude|gemini|llama|deepseek|mistral|qwen|codex|sonnet|haiku|opus)"
    r"(?:[-_.](?:\d{1,3}[bo]?|\d{8}|pro|mini|nano|codex|astra|lite|flash|thinking|haiku|sonnet|opus|"
    r"preview|beta|exp|latest|turbo|instruct|fast|reasoning|chat|max|low|high|medium|plus|hydrogen|v\d{1,2})){0,12}",
    re.I,
)
ROOT_TITLES = {
    "T3": "T3 request",
    "Bridge": "Bridge workflow",
    "WhatsApp": "WhatsApp request",
    "Schedule": "Scheduled task",
    "Monitoring": "Monitoring check",
    "Dashboard": "Dashboard request",
    "GitHub": "GitHub issue",
    "Manual": "Manual request",
}
# Real T3 thread IDs include percent-encoded delimiters and nested thread IDs.
UUID = r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
THREAD_RE = re.compile(
    rf"(?:(?:mcp:)?{UUID}|thread:subagent:[a-f0-9]{{16,32}}|"
    rf"thread:[a-zA-Z0-9_-]{{1,24}}:(?:mcp%3[Aa])?{UUID}:{UUID}|"
    r"(?:t|tid|thread|parent|child|root|helper|agent|test|live|demo|run|subagent|wa)(?:[-_]?(\d{1,6}|[a-z]))?)"
)
TOOL_NAMES = frozenset(
    """
Read Write Edit MultiEdit NotebookRead NotebookEdit LS Glob Grep WebSearch WebFetch Bash
exec_command apply_patch view_image search_query web_search web_fetch file_search
delegate_task spawn_agent send_message wait_agent update_plan t3_thread_read t3_thread_wait
t3_thread_send t3_thread_launch preview_status preview_open preview_snapshot preview_close
preview_click preview_screenshot preview_type preview_navigate preview_evaluate preview_action
preview_record preview_set_viewport html_preview html_render pull_request_read pull_request_list
pull_request_create ci_logs ci_rerun task_status request_secret request_user_input_async
""".split()
)
COMMANDS = frozenset(
    """
dig nslookup ping traceroute mtr host curl wget ssh scp rsync nc netstat ss ip route iptables ufw
aws az gcloud terraform docker docker-compose kubectl helm systemctl journalctl nginx gh git
psql mysql redis-cli mongosh sqlite3 python python3 node ruby npm npx pnpm yarn java go cargo
pytest jest playwright ruff mypy eslint tsc make mvn gradle pip uv grep rg find ls stat cat
head tail sed awk jq bash sh date pwd echo printf test chmod mkdir cd touch cp mv rm du df free
top ps htop wc sort diff tar gzip unzip openssl ansible ansible-playbook trivy
""".split()
)
COMMAND_ACTIONS = frozenset(
    """
get list describe show read write logs status start stop restart reload check version build test
run lint install deploy apply plan init validate output diff add push pull fetch merge rebase branch
commit clone checkout switch reset restore log grep docker compose exec ps inspect images rollout
config top wait up down services events create update remove delete scan migrations migrate api
pr issue workflow repo ci -m pytest playwright ruff unit smoke jest dev regression secrets audit
describe-instances describe-target-health describe-load-balancers list-buckets list-objects-v2
get-object describe-security-groups get-function list-users list-roles get-role get-caller-identity
describe-clusters describe-db-instances get-metric-statistics describe-alarms
""".split()
)
AWS_SERVICES = frozenset(
    """
ec2 s3 s3api iam eks ecr rds lambda sts sqs sns kms cloudformation cloudwatch logs ssm ecs
elb elbv2 route53 cloudfront dynamodb autoscaling elasticache organizations
""".split()
)


def digest(*parts: object) -> str:
    raw = json.dumps(parts, ensure_ascii=False, separators=(",", ":"), default=str)
    return hashlib.sha256(raw.encode("utf-8", "replace")).hexdigest()[:32]


def thread_id(value: Any) -> str | None:
    if not isinstance(value, str) or len(value) > 300 or redact(value) != value:
        return None
    return value if THREAD_RE.fullmatch(value) else None


def provider(value: Any) -> str | None:
    # Instance suffixes can identify a specific person or account.
    family = value.partition("_")[0] if isinstance(value, str) else ""
    return family if family.lower() in PROVIDERS else None


def model(value: Any) -> str | None:
    if not isinstance(value, str) or len(value) > 80:
        return None
    name = value.rsplit("/", 1)[-1]
    return name if MODEL_RE.fullmatch(name) else None


def hints(*values: Any) -> list[str]:
    """Classifier input contains only deduplicated technical tokens, never arbitrary text."""
    terms = {}
    for value in values:
        if isinstance(value, str):
            for term in re.findall(r"[a-z0-9]+", value[:2000].lower()):
                if term in TECHNICAL:
                    terms[term] = None
                    if len(terms) >= 24:
                        return list(terms)
    return list(terms)


def query(value: Any) -> str | None:
    """Keep a complete public technical query or withhold it in full."""
    if not isinstance(value, str) or len(value) > 180 or not re.fullmatch(r"[a-zA-Z0-9 -]+", value):
        return None
    words = value.lower().split()
    if not words or len(words) > 22 or any(word not in QUERY_WORDS for word in words):
        return None
    return " ".join(value.split())


def domain(value: Any) -> str | None:
    if not isinstance(value, str) or len(value) > 2048:
        return None
    try:
        parsed = urlsplit(value)
        host = parsed.hostname
    except ValueError:
        return None
    if parsed.scheme in {"http", "https"} and not parsed.username and not parsed.password and host in PUBLIC_HOSTS:
        return host
    return None


def filename(value: Any) -> str:
    if not isinstance(value, str) or not value or len(value) > 2048:
        return "File"
    name = PurePosixPath(value.replace("\\", "/")).name
    if name in KNOWN_FILES:
        return name
    base, _, ext = name.rpartition(".")
    if ext not in FILE_EXTENSIONS:
        return "File"
    if 0 < len(base) <= 60 and all(word in FILE_WORDS for word in re.split(r"[-_.]", base.lower())):
        return name
    return f".{ext} file"


def _argv(value: str) -> list[str]:
    # T3 normally records /bin/bash -lc 'cd ... && ...'. Parse the wrapper
    # without invoking a shell. Never descend into here-doc bodies or scripts.
    if re.match(r"^(?:\S*/)?(?:bash|sh|zsh)\s+-[a-z]*c\s", value):
        try:
            wrapped = shlex.split(value)
        except ValueError:
            wrapped = []
        if len(wrapped) >= 3:
            value = wrapped[2]
    # Skip only setup statements. Shell branches are not proof of execution.
    for _ in range(5):
        statement, delimiter, after = (
            re.split(r"(\n|&&|[;&|])", value, maxsplit=1) if re.search(r"[\n;&|]", value) else (value, "", "")
        )
        try:
            words = shlex.split(statement[:2048])
        except ValueError:
            words = statement[:2048].split()
        if delimiter in {"\n", "&&", ";"} and (not words or words[0] in {"cd", "set", "export", "source"}):
            value = after
            continue
        while words and (
            words[0] in {"sudo", "env", "time", "command"} or re.fullmatch(r"[A-Z_][A-Z_0-9]*=.*", words[0])
        ):
            words.pop(0)
        return words
    return []


def command(value: Any) -> tuple[str, str, list[str]]:
    """Return allowlisted command, resource family and safe classifier terms. No shell execution."""
    if not isinstance(value, str):
        return "Shell command", "Shell", []
    words = _argv(value[:8192])
    executable = PurePosixPath(words[0]).name if words else ""
    if executable not in COMMANDS:
        return "Shell command", "Shell", []
    label = [executable]
    resource = "Shell"
    if executable == "aws" and len(words) > 1 and words[1] in AWS_SERVICES:
        label.append(words[1])
        resource = f"AWS {words[1].upper()}"
        if len(words) > 2 and words[2] in COMMAND_ACTIONS:
            label.append(words[2])
    elif executable in {"curl", "wget"}:
        resource = next((host for word in words if (host := domain(word))), "Web endpoint")
    elif executable in {"cat", "head", "tail", "stat", "sed", "grep", "rg"}:
        resource = next(
            (name for word in words[1:] if not word.startswith("-") and (name := filename(word)) != "File"), "File"
        )
    elif executable in {
        "git",
        "gh",
        "kubectl",
        "helm",
        "docker",
        "docker-compose",
        "npm",
        "npx",
        "pnpm",
        "yarn",
        "python",
        "python3",
        "uv",
        "go",
        "cargo",
        "terraform",
        "systemctl",
        "journalctl",
        "az",
        "gcloud",
    }:
        for word in words[1:4]:
            if word not in COMMAND_ACTIONS:
                break
            label.append(word)
    label_text = " ".join(label)
    return (
        label_text,
        resource,
        hints(
            label_text,
            resource,
            *(
                {
                    "psql": ["postgresql"],
                    "mongosh": ["mongodb"],
                    "docker-compose": ["docker"],
                    "az": ["azure"],
                    "gcloud": ["gcp"],
                    "dig": ["dns"],
                    "host": ["dns"],
                    "nc": ["network"],
                    "netstat": ["network"],
                    "ss": ["network"],
                    "trivy": ["security"],
                    "eslint": ["lint"],
                    "tsc": ["typescript"],
                    "java": ["java"],
                    "mvn": ["java"],
                    "cargo": ["rust"],
                }.get(executable, [])
            ),
        ),
    )


def tool(value: Any) -> str:
    if not isinstance(value, str):
        return "Tool"
    name = value.rsplit("__", 1)[-1].rsplit(".", 1)[-1]
    if name in TOOL_NAMES:
        return name
    if value.startswith(("mcp__aws-mcp__", "mcp__aws_mcp__", "aws-mcp.")):
        return "AWS API"
    if value.startswith(("mcp__grafana__", "grafana.")):
        return "Grafana"
    if value.startswith(("mcp__portainer__", "portainer.")):
        return "Portainer"
    return "MCP tool" if value.startswith("mcp__") else "Tool"
