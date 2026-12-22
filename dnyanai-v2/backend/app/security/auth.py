"""HMAC session auth, GitHub OAuth owner lock, CSRF check, rate limiting, and audit log."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from pathlib import Path
from typing import Any

from fastapi import HTTPException, Request

SESSION_MS = 12 * 3600_000
RATE_WINDOW_MS = 60_000
RATE_MAX = 120
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "::ffff:127.0.0.1", "testclient"})


def safe_eq(a: str, b: str) -> bool:
    return hmac.compare_digest(str(a).encode("utf-8"), str(b).encode("utf-8"))


def atomic_write(path: Path, content: str, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}-{int(time.time() * 1000)}")
    tmp.write_text(content, encoding="utf-8")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def _read_or_create_token(path: Path) -> str:
    if path.is_file():
        val = path.read_text(encoding="utf-8").strip()
        if not val:
            raise ValueError("Empty token file")
        return val
    tok = secrets.token_urlsafe(24)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(tok + "\n")
        return tok
    except FileExistsError:
        raise RuntimeError("Token creation in progress. Retry.") from None


class AuthManager:
    """Manages DnyanAdmin tokens, HMAC session cookies, GitHub OAuth, rate limits, and audit log."""

    def __init__(
        self,
        *,
        config_dir: Path,
        state_dir: Path,
        auth_path: Path,
        admin_token: str | None = None,
        openai_token: str | None = None,
    ) -> None:
        self.config_dir = config_dir
        self.state_dir = state_dir
        self.auth_path = auth_path
        self.token_path = config_dir / "admin.token"
        self.openai_token_path = config_dir / "openai.token"
        self.revoked_path = state_dir / "revoked-sessions.json"
        self.audit_path = state_dir / "audit.log"
        self._fixed_admin_token = admin_token
        self._fixed_openai_token = openai_token
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self._revoked: dict[str, int] = self._load_revoked()
        self._failed_logins: list[float] = []
        self._failed_oauth: list[float] = []
        self._rate_buckets: dict[str, list[float]] = {}

    def _load_revoked(self) -> dict[str, int]:
        if not self.revoked_path.is_file():
            return {}
        try:
            raw = json.loads(self.revoked_path.read_text(encoding="utf-8"))
            return {str(k): int(v) for k, v in raw.items()}
        except Exception:
            return {}

    def token(self) -> str:
        if self._fixed_admin_token is not None:
            return self._fixed_admin_token
        return _read_or_create_token(self.token_path)

    def api_token(self) -> str:
        if self._fixed_openai_token is not None:
            return self._fixed_openai_token
        return _read_or_create_token(self.openai_token_path)

    def _session_key(self) -> bytes:
        return hashlib.sha256(("wa-admin-session:" + self.token()).encode("utf-8")).digest()

    def sign(self, value: str) -> str:
        digest = hmac.new(self._session_key(), value.encode("utf-8"), hashlib.sha256).digest()
        return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")

    @staticmethod
    def is_public(request: Request) -> bool:
        if request.headers.get("x-forwarded-for") or request.headers.get("x-real-ip"):
            host = request.client.host if request.client else ""
            if host not in LOOPBACK_HOSTS:
                return True
        host = request.client.host if request.client else "127.0.0.1"
        return host not in LOOPBACK_HOSTS

    def owner_ok(self, login: str, user_id: Any) -> bool:
        owner = self.auth_cfg().get("githubOwner")
        if not owner or isinstance(user_id, bool) or not str(user_id).isdecimal():
            return False
        return int(user_id) == owner["id"] and str(login).lower() == owner["login"]

    def auth_cfg(self) -> dict[str, Any]:
        if not self.auth_path.is_file():
            return {}
        try:
            a = json.loads(self.auth_path.read_text(encoding="utf-8"))
            owner = a["githubOwner"]
            login = owner["login"].lower()
            uid = owner["id"]
            if not re.fullmatch(r"[a-z0-9-]{1,39}", login) or type(uid) is not int or uid <= 0:
                return {}
            allowed = [str(u).lower() for u in (a.get("allowedGithubUsers") or []) if str(u).lower() == login]
            return {**a, "githubOwner": {"login": login, "id": uid}, "allowedGithubUsers": allowed}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return {}

    def github_enabled(self) -> bool:
        a = self.auth_cfg()
        return bool(a.get("githubClientId") and a.get("githubClientSecret") and a.get("allowedGithubUsers"))

    def public_url(self, request: Request) -> str:
        a = self.auth_cfg()
        if a.get("publicUrl"):
            return str(a["publicUrl"]).rstrip("/")
        host = request.headers.get("host") or "127.0.0.1:8790"
        return f"http://{host}".rstrip("/")

    def build_session_cookie(self, request: Request, user: str) -> str:
        exp = str(int(time.time() * 1000) + SESSION_MS)
        u_enc = base64.urlsafe_b64encode(user.encode("utf-8")).decode("ascii").rstrip("=")
        sig = self.sign(f"{exp}.{u_enc}")
        sec = "; Secure" if self.is_public(request) else ""
        return f"wa_admin={exp}.{u_enc}.{sig}; HttpOnly; SameSite=Strict; Path=/; Max-Age={SESSION_MS // 1000}{sec}"

    def revoke_session(self, request: Request) -> None:
        raw_cookie = request.cookies.get("wa_admin", "")
        parts = raw_cookie.split(".")
        if len(parts) < 3:
            return
        exp_str, _, sig = parts[0], parts[1], parts[2]
        now_ms = int(time.time() * 1000)
        self._revoked = {k: until for k, until in self._revoked.items() if until > now_ms}
        try:
            self._revoked[sig] = int(exp_str)
        except ValueError:
            self._revoked[sig] = now_ms + SESSION_MS
        atomic_write(self.revoked_path, json.dumps(self._revoked))

    def session_user(self, request: Request) -> str | None:
        c = request.cookies.get("wa_admin")
        if not c:
            return None
        parts = c.split(".")
        if len(parts) != 3:
            return None
        exp_s, u_enc, sig = parts
        try:
            exp = int(exp_s)
        except ValueError:
            return None
        if exp <= int(time.time() * 1000) or not u_enc or not safe_eq(sig, self.sign(f"{exp_s}.{u_enc}")):
            return None
        if sig in self._revoked:
            return None
        padded = u_enc + "=" * (-len(u_enc) % 4)
        try:
            user = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
        except Exception:
            return None
        if user.startswith("github:"):
            sub = user.split(":")
            if len(sub) < 3:
                return None
            _, login, uid = sub[0], sub[1], sub[2]
            if self.owner_ok(login, uid) and login.lower() in (self.auth_cfg().get("allowedGithubUsers") or []):
                return f"github:{login}"
            return None
        return user if (user == "token" and not self.is_public(request)) else None

    def require_auth(self, request: Request) -> str:
        user = self.session_user(request)
        if not user:
            raise HTTPException(status_code=401, detail="login required")
        if request.method != "GET" and request.headers.get("x-dnyanadmin", request.headers.get("x-wa-admin")) != "1":
            raise HTTPException(status_code=403, detail="missing x-dnyanadmin header")
        return user

    def rate_ok(self, request: Request) -> bool:
        ip = str(request.headers.get("x-real-ip") or (request.client.host if request.client else "?"))
        now = time.time() * 1000.0
        arr = self._rate_buckets.setdefault(ip, [])
        while arr and now - arr[0] > RATE_WINDOW_MS:
            arr.pop(0)
        if len(arr) >= RATE_MAX:
            return False
        arr.append(now)
        if len(self._rate_buckets) > 10_000:
            self._rate_buckets = {k: v for k, v in self._rate_buckets.items() if v and now - v[-1] <= RATE_WINDOW_MS}
        return True

    def check_login_rate(self) -> None:
        now = time.time() * 1000.0
        while self._failed_logins and now - self._failed_logins[0] > 15 * 60_000:
            self._failed_logins.pop(0)
        if len(self._failed_logins) >= 10:
            raise HTTPException(status_code=429, detail="too many failed logins, try again in 15 minutes")

    def record_failed_login(self) -> None:
        self._failed_logins.append(time.time() * 1000.0)

    def audit(self, request: Request, action: str, detail: dict[str, Any] | None = None) -> None:
        ip = (
            str(request.headers.get("x-real-ip") or (request.client.host if request.client else ""))
            if self.is_public(request)
            else (request.client.host if request.client else "127.0.0.1")
        )
        user = self.session_user(request)
        entry: dict[str, Any] = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "ip": ip,
            "action": action,
            **(detail or {}),
        }
        if user:
            entry["user"] = user
        with self.audit_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")

    def audit_oauth_failure(self, request: Request, reason: str) -> None:
        now = time.time() * 1000.0
        while self._failed_oauth and now - self._failed_oauth[0] > 15 * 60_000:
            self._failed_oauth.pop(0)
        if len(self._failed_oauth) >= 20:
            return
        self._failed_oauth.append(now)
        self.audit(request, "login.github.failed", {"reason": str(reason)[:200]})

    def read_audit(self, limit: int = 200) -> list[dict[str, Any]]:
        if not self.audit_path.is_file():
            return []
        lines = [ln for ln in self.audit_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
        out: list[dict[str, Any]] = []
        for ln in reversed(lines[-limit:]):
            try:
                out.append(json.loads(ln))
            except json.JSONDecodeError:
                continue
        return out
