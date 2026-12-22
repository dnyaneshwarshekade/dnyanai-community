"""Fast-path pre-router: routes deterministic commands and factual Q&A before booting T3 sessions."""
from __future__ import annotations

import re
from dataclasses import dataclass

from app.routing.intent import QUESTION, normalize, risk

# Only self-contained reads may run while another turn owns this chat.
LOCAL_READS = frozenset({
    "status", "help", "list projects", "usage", "spend", "hi", "hello", "hey", "agent health",
})
INDEPENDENT_READS = LOCAL_READS | {
    "health", "tasks", "quota", "quotas", "resets", "best", "alerts", "failed", "why",
    "schedules", "list schedules", "monitors", "projects", "chat", "usage today", "usage week",
}

DETERMINISTIC_RE = re.compile(
    r"^(?:status|health|usage(?:\s+today)?|spend|quota|quotas|help|stop|pause|resume|list\s+projects)$",
    re.IGNORECASE,
)
RAG_QA_RE = re.compile(
    r"^(?:what|who|when|where|why|how|did\s+we|is\s+there|which)\b.+\??$",
    re.IGNORECASE,
)
MUTATING_OR_DEEP_RE = re.compile(
    r"\b(?:fix|edit|update|refactor|implement|build|deploy|restart|delete|remove|audit|iam|migrate|create|run|test|debug|investigate|check\s+why)\b",
    re.IGNORECASE,
)
READ_ONLY_RE = re.compile(r"^(?:please\s+)?(?:do\s+a\s+|run\s+a\s+)?read[- ]only\b")
CHECK_RE = re.compile(
    r"^(?:please\s+)?(?:check|verify|report|show|list|count|compare|summari[sz]e|look\s+at|see\s+(?:if|whether))\b"
)
# Words that turn a "check ..." into work: a changed server, or a message to someone else.
ACTION_RE = re.compile(
    r"\b(?:fix|edit|update|change|refactor|implement|build|create|add|install|upgrade|downgrade|resize|increase|decrease|"
    r"reduce|scale|expand|extend|clean(?:\s*up)?|cleanup|clear|free|kill|start|enable|disable|reset|set|rotate|run|prune|"
    r"tag|reply|message|post|notify|ask|tell|email|comment|commit|write|move|copy|replace|close|open|revoke|grant|attach|detach)\b"
)


@dataclass(frozen=True)
class RouteDecision:
    intent: str
    lane: str
    use_brain_qa: bool
    requires_plan_gate: bool
    est_startup_tokens: int


def classify_fast_path(text: str, *, project: str | None = None, private_projects: tuple[str, ...] = ("local",)) -> RouteDecision:
    """Classify an incoming request to avoid unnecessary 50k-token T3 session launches."""
    clean = str(text or "").strip()
    if DETERMINISTIC_RE.match(clean):
        return RouteDecision(
            intent="deterministic_cmd",
            lane="zero_llm_backend",
            use_brain_qa=False,
            requires_plan_gate=False,
            est_startup_tokens=0,
        )

    is_private = (project or "").lower() in {p.lower() for p in private_projects}
    normalized = normalize(clean)
    high_risk = risk(normalized) != "read"
    factual = RAG_QA_RE.match(clean) or QUESTION.search(normalized) or re.search(
        r"\b(?:kya (?:solution|fix|decision|hua|kiya|reason)|last time|pichli baar|kitne baje)\b"
        r"|किती वाजता|काय उपाय|काय झाल|कसा सोडव|काय निर्णय|क्या हुआ|क्या समाधान|कितने बजे|कब हो|कब चल|कब है|कैसे हुआ|किस समय"
        r"|^(?:is|was) (?:the )?(?:whatsapp |dnyanai )?(?:bridge|redis|dashboard|brain|whatsapp|rag|backend)\b",
        normalized,
    )
    if factual and not high_risk and not MUTATING_OR_DEEP_RE.search(normalized):
        return RouteDecision(
            intent="rag_qa",
            lane="brain_direct_haiku" if is_private else "brain_direct_freellm_or_haiku",
            use_brain_qa=True,
            requires_plan_gate=False,
            est_startup_tokens=1_270,
        )

    if high_risk or re.search(r"\b(?:production|prod|iam|terraform)\b", normalized):
        return RouteDecision(
            intent="deep_engineering",
            lane="t3_opus_or_advisor",
            use_brain_qa=False,
            requires_plan_gate=True,
            est_startup_tokens=50_320,
        )

    return RouteDecision(
        intent="standard_engineering",
        lane="t3_opus_or_advisor" if is_private else "t3_lean_sonnet_or_freellm",
        use_brain_qa=False,
        requires_plan_gate=False,
        est_startup_tokens=50_320 if is_private else 21_320,
    )


def schedule_gate(task: str, mode: str = "run") -> str:
    """How a scheduled task may start: "free", "read-only" (nobody needs to approve a check) or "go"."""
    if mode == "ask" or not (mode == "plan" or classify_fast_path(task).requires_plan_gate):
        return "free"
    clean = normalize(task)
    check = READ_ONLY_RE.match(clean) or (
        CHECK_RE.match(clean) and risk(clean) == "read" and not ACTION_RE.search(clean)
    )
    return "read-only" if check else "go"
