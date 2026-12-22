"""Secret detection, redaction, and provider-error helpers (ported from lib.js & admin/server.js)."""
from __future__ import annotations

import re
from typing import Any

TOKEN_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{12,}"),
    re.compile(r"\bsk-ant-[A-Za-z0-9_-]{12,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}"),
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
)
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
KEY_REDACT_RE = re.compile(rf"(\b{KEYWORD}\b\s*(?:is|=|:|->|-)?[\s\"'`]*)(\S{{4,}})", re.IGNORECASE)
NOT_SECRET_RE = re.compile(
    r"^(?:required|wrong|incorrect|reset|resets|field|fields|not|missing|change|changes|update|updated|"
    r"login|page|screen|form|policy|expired|invalid|from|for|and|the|with|without|should|must|isn't|is|"
    r"was|also|feature|flow|option|validation|generation|generate|verify|verification|input|box|based|"
    r"via|using|still|again|please|section|module|setting|settings)$",
    re.IGNORECASE,
)
ADMIN_KV_REDACT_RE = re.compile(r"((?:secret|token|password|api[_-]?key)[\"']?\s*[:=]\s*[\"']?)[^\s\"',]{6,}", re.IGNORECASE)
T3_LINK_RE = re.compile(r"https?://app\.t3\.codes/\S*")
ACCT_RE = re.compile(r"\b\d{12}(?=\.signin\.aws\.amazon\.com)")

PROVIDER_ERR_RE = re.compile(
    r"all models failed|\b50[234]\b|\b529\b|overloaded|rate.?limit|too many requests|\b429\b|quota|"
    r"insufficient.?quota|resource.?exhausted|usage.?limit|5-?hour limit|weekly limit|\blimit reached\b|"
    r"resets (?:in \d|at \d|\d{1,2}(?::\d{2})?\s*(?:am|pm))|out of credits|credit balance|upgrade your subscription|"
    r"provider (?:error|unavailable)|model .*unavailable|no model available|capacity|"
    r"couldn'?t start the model connection|not connected to any AI provider",
    re.IGNORECASE,
)


def redact(text: Any) -> str:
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
    t = ADMIN_KV_REDACT_RE.sub(lambda m: m.group(0) if NOT_SECRET_RE.match(m.group(0)) else f"{m.group(1)}[redacted]", t)
    return t


# Words an agent writes after a credential keyword in ordinary security prose.
PROSE_RE = re.compile(
    r"^(?:rotation|rotate|rotated|protected|protection|manager|management|hash|hashes|hashed|hashing|storage|store|"
    r"stored|handling|authentication|auth|encryption|encrypted|entry|prompt|exchange|refresh|expiry|expires|lifetime|"
    r"audience|audiences|usage|route|scanning|scan|valid|present|absent|unset|needed|used|shared|separate|signed|rejected|accepted|supported|disabled|"
    r"enabled|unchanged|removed|delivery)$",
    re.IGNORECASE,
)
VALUE_RE = re.compile(r"(?=[^\s]*[A-Za-z])(?=[^\s]*\d)[A-Za-z0-9_+/=.-]{8,}")
SCHEME_PROSE_RE = re.compile(r"\b(?:Bearer|Basic|Token)\s+(?:auth[a-z]+|understanding|verification|connectivity)\b(?![._~+/=-]\w)")


def has_secret(text: Any) -> bool:
    """Whether a reply holds a credential, ignoring prose such as "separate token audiences"."""

    def prose(m: re.Match[str]) -> str:
        word = m.group(2).strip(".,;:!?()[]*_\"'`")
        plain = NOT_SECRET_RE.match(word) or PROSE_RE.match(word)
        if not re.fullmatch(rf"{KEYWORD}\s+", m.group(1), re.IGNORECASE):
            return m.group(0)
        # "OTP code: 123456" and "API key password: x" put the value after the plain word.
        if not plain or re.fullmatch(KEYWORD, word, re.IGNORECASE):
            return m.group(0)
        short = re.match(r"(?:otp|pin|pass)", m.group(1), re.IGNORECASE)
        after = m.string[m.end() :].split("\n", 1)[0].split()[:3]
        return m.group(0) if any(VALUE_RE.search(w) or (short and re.search(r"\d{4}", w)) for w in after) else " "

    if re.search(rf"\b{KEYWORD}\b\s*(?:[:=]|is\b|->)\s*\S{{4,}}", str(text or ""), re.IGNORECASE):
        return True
    t = SCHEME_PROSE_RE.sub(" ", str(text or ""))
    t = KEY_REDACT_RE.sub(prose, t)
    return redact(t) != t


def mask_acct(text: Any) -> str:
    return ACCT_RE.sub("••••••••••••", str(text or ""))


def redact_deep(value: Any, *, preserve_keys: frozenset[str] = frozenset({"id", "jid", "by"})) -> Any:
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, list):
        return [redact_deep(v, preserve_keys=preserve_keys) for v in value]
    if isinstance(value, dict):
        return {
            k: (v if k in preserve_keys else redact_deep(v, preserve_keys=preserve_keys))
            for k, v in value.items()
        }
    return value


def strip_t3_links(text: Any) -> str:
    s = T3_LINK_RE.sub("", str(text or ""))
    return re.sub(r"[ \t]+\n", "\n", s).strip()


def is_provider_error(msg: Any) -> bool:
    return bool(PROVIDER_ERR_RE.search(str(msg or "")))



def model_key(sel: dict[str, Any] | None) -> str:
    if sel and sel.get("provider") and sel.get("model"):
        return f"{sel['provider']}|{sel['model']}"
    return ""


def build_model_chain(primary: Any = None, fallbacks: Any = None, global_default: Any = None) -> list[dict[str, Any]]:
    fb_list = fallbacks if isinstance(fallbacks, list) else ([fallbacks] if fallbacks else [])
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in [primary, *fb_list, global_default]:
        if not isinstance(item, dict) or not item.get("provider") or not item.get("model"):
            continue
        k = model_key(item)
        if k in seen:
            continue
        seen.add(k)
        entry: dict[str, Any] = {
            "provider": item["provider"],
            "model": item["model"],
            "options": list(item.get("options") or []),
        }
        if item.get("label"):
            entry["label"] = item["label"]
        out.append(entry)
    return out
