"""Secret detection, redaction, and bot-loop helpers (ported from wa-t3-bridge/lib.js)."""
from __future__ import annotations

import hashlib
import re
from typing import Any

BOT_PREFIXES = (
    "🤖", "⏳", "✅", "❌", "❓", "⏹", "📸", "📎", "🪽", "📋", "🛑", "🔒", "⚠️",
    "📜", "📝", "👀", "🔁", "🛠", "🧪", "🚀", "🔧", "📊", "🎤", "🔎", "💡", "🧠",
    "⏰", "🎯", "⛔", "✋", "🔍",
)
BOT_PREFIX_RE = re.compile(r"^\s*(?:" + "|".join(re.escape(p) for p in BOT_PREFIXES) + ")")

TOKEN_PATTERNS = [
    re.compile(r"\bsk-[A-Za-z0-9_-]{20,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}"),
    re.compile(r"\bgithub_pat_\w{20,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}"),
    re.compile(r"\bxox[baprs]-[\w-]{10,}"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"\beyJ[\w-]{15,}\.[\w-]{15,}\.[\w-]{10,}"),
    re.compile(r"\bgsk_[A-Za-z0-9]{20,}"),
    re.compile(r"\bhf_[A-Za-z0-9]{30,}"),
    re.compile(r"\bglpat-[\w-]{20,}"),
    re.compile(r"\bnpm_[A-Za-z0-9]{30,}"),
    re.compile(r"\bASIA[0-9A-Z]{16}\b"),
]

PEM_BLOCK_RE = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)")
AUTH_SCHEME_RE = re.compile(r"\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}")
URL_CRED_RE = re.compile(r"\b([a-z][a-z0-9+.-]*://[^\s:/@\"'`]+:)[^\s@/\"'`]+@", re.IGNORECASE)
ENV_ASSIGN_RE = re.compile(
    r"\b([A-Za-z0-9_.-]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?)"
    r"[A-Za-z0-9_.-]*[\"']?\s*[=:]\s*)([\"']?)([^\s\"',;}]{4,})",
    re.IGNORECASE,
)
ENV_NOT_SECRET_RE = re.compile(
    r"^(?:\d+|true|false|null|none|undefined|\$.*|process\.env.*|os\.environ.*|<[^>]*>?|\*+|•+|x+|\.\.\.|\{\{.*)$",
    re.IGNORECASE,
)
KEYWORD = r"(?:sudo\s+)?(?:pass(?:word|wd|code)?|pwd|otp|pin|token|secret|api[\s_-]?key|access[\s_-]?key|private[\s_-]?key)"
KEY_ASSIGN_RE = re.compile(rf"\b{KEYWORD}\b\s*(?:is|=|:|->|-)\s*[\"'`]?(\S{{4,}})", re.IGNORECASE)
KEY_THEN_RE = re.compile(rf"\b{KEYWORD}\b[\s\"'`]+(\S{{6,}})", re.IGNORECASE)
KEY_REDACT_RE = re.compile(rf"(\b{KEYWORD}\b\s*(?:is|=|:|->|-)?[\s\"'`]*)(\S{{4,}})", re.IGNORECASE)
NOT_SECRET_RE = re.compile(
    r"^(?:required|wrong|incorrect|reset|resets|field|fields|not|missing|change|changes|update|updated|"
    r"login|page|screen|form|policy|expired|invalid|from|for|and|the|with|without|should|must|isn't|is|"
    r"was|also|feature|flow|option|validation|generation|generate|verify|verification|input|box|based|"
    r"via|using|still|again|please|section|module|setting|settings)$",
    re.IGNORECASE,
)
T3_LINK_RE = re.compile(r"https?://app\.t3\.codes/\S*")


def is_bot_text(text: str | None) -> bool:
    return bool(BOT_PREFIX_RE.match(str(text or "")))


def exclude_from_context(text: str | None) -> bool:
    """The chat index and night summaries must both skip private notebook traffic."""
    return is_bot_text(text) or bool(re.search(r"(?i)\bteam\s+[-\w]+\s+(?:remember|ask)\b", text or ""))


def _looks_secret(tok: str) -> bool:
    tok = re.sub(r"[.,;)]+$", "", tok)
    if len(tok) < 6 or NOT_SECRET_RE.match(tok) or tok.lower().startswith(("http:", "https:")):
        return False
    classes = sum(
        bool(re.search(pat, tok))
        for pat in (r"[a-z]", r"[A-Z]", r"[0-9]", r"[^A-Za-z0-9]")
    )
    return classes >= 3 or (len(tok) >= 16 and bool(re.search(r"\d", tok)) and bool(re.search(r"[A-Za-z]", tok)))


def detect_secret(text: str | None) -> str | None:
    t = str(text or "")
    for pat in TOKEN_PATTERNS:
        if pat.search(t):
            return "an API key / token"
    for m_env in ENV_ASSIGN_RE.finditer(t):
        val = m_env.group(3)
        if not ENV_NOT_SECRET_RE.match(val) and not NOT_SECRET_RE.match(val):
            return "a password / secret"
    m = KEY_ASSIGN_RE.search(t)
    if m and not NOT_SECRET_RE.match(re.sub(r"[.,;)\"'`]+$", "", m.group(1))):
        return "a password / secret"
    m2 = KEY_THEN_RE.search(t)
    if m2 and _looks_secret(m2.group(1)):
        return "a password / secret"
    return None


def redact(text: str | None) -> str:
    t = str(text or "")
    t = PEM_BLOCK_RE.sub("•••", t)
    for pat in TOKEN_PATTERNS:
        t = pat.sub("•••", t)
    t = AUTH_SCHEME_RE.sub(r"\1 •••", t)
    t = URL_CRED_RE.sub(r"\1•••@", t)
    t = ENV_ASSIGN_RE.sub(
        lambda m: m.group(0)
        if (ENV_NOT_SECRET_RE.match(m.group(3)) or NOT_SECRET_RE.match(m.group(3)))
        else f"{m.group(1)}{m.group(2)}•••",
        t,
    )
    t = KEY_REDACT_RE.sub(
        lambda m: m.group(0) if NOT_SECRET_RE.match(m.group(2)) else f"{m.group(1)}•••",
        t,
    )
    return t


def redact_deep(value: Any) -> Any:
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, list):
        return [redact_deep(v) for v in value]
    if isinstance(value, dict):
        return {k: redact_deep(v) for k, v in value.items()}
    return value


def sanitize_utf8(text: Any, max_len: int | None = None) -> str:
    s = str(text or "")
    if max_len is not None:
        s = s[:max_len]
    # Replace any lone UTF-16 surrogates so ONNX tokenizers never fail
    return s.encode("utf-8", "replace").decode("utf-8")


def clean_memory_text(text: Any, max_len: int | None = 1500) -> str:
    s = redact(str(text or ""))
    s = T3_LINK_RE.sub("", s)
    s = re.sub(r"\s+\n", "\n", s).strip()
    return sanitize_utf8(s, max_len)


def sha16(text: Any) -> str:
    return hashlib.sha1(str(text).encode("utf-8", "replace")).hexdigest()[:16]
