"""Authentication, healthz, and OAuth routes."""
from __future__ import annotations

import secrets
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse

from app.api.deps import BackendState, get_state, now_ms, require_auth
from app.security.auth import safe_eq
from app.version import BUILD

router = APIRouter()


@router.get("/healthz")
async def healthz(st: BackendState = Depends(get_state)) -> JSONResponse:
    cache = st.healthz_cache
    if not (cache["at"] and now_ms() - cache["at"] < 15_000):
        bridge_st = None
        try:
            bridge_st = await st.bridge.request("/admin/state")
        except Exception:
            bridge_st = None
        ok = bool(bridge_st) and not bridge_st.get("wacliDownSince")
        cache["at"] = now_ms()
        cache["body"] = {"ok": ok, "bridge": bool(bridge_st), "whatsapp": bool(bridge_st) and not bridge_st.get("wacliDownSince")}
        cache["code"] = 200 if ok else 503
    return JSONResponse(status_code=cache["code"], content={**cache["body"], "version": BUILD.version, "commit": BUILD.commit[:7]}, headers={"Cache-Control": "no-store"})


@router.get("/api/version", dependencies=[Depends(require_auth)])
async def version():
    return JSONResponse(content=BUILD.model_dump(), headers={"Cache-Control": "private, no-store"})


@router.get("/api/auth-options")
async def auth_options(request: Request, st: BackendState = Depends(get_state)) -> dict[str, bool]:
    if getattr(request.app.state, "setup_only", False):
        return {"github": False, "token": not st.auth.is_public(request)}
    return {"github": st.auth.github_enabled(), "token": not st.auth.is_public(request)}


@router.get("/auth/github")
async def auth_github(request: Request, st: BackendState = Depends(get_state)) -> Response:
    if not st.auth.github_enabled():
        return PlainTextResponse("GitHub login is not configured", status_code=404)
    state = secrets.token_urlsafe(18)
    q = urlencode({
        "client_id": st.auth.auth_cfg()["githubClientId"],
        "redirect_uri": st.auth.public_url(request) + "/auth/github/callback",
        "scope": "read:user",
        "state": state,
        "allow_signup": "false",
    })
    resp = RedirectResponse(url="https://github.com/login/oauth/authorize?" + q, status_code=302)
    sec = "; Secure" if st.auth.is_public(request) else ""
    resp.headers["cache-control"] = "no-store"
    resp.headers["set-cookie"] = f"wa_oauth_state={state}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=600{sec}"
    return resp


@router.get("/auth/github/callback")
async def auth_github_callback(
    request: Request,
    code: str = "",
    state: str = "",
    st: BackendState = Depends(get_state),
) -> Response:
    def fail(msg: str) -> Response:
        st.auth.audit_oauth_failure(request, msg)
        resp = PlainTextResponse(
            f"GitHub sign-in failed: {msg}\n\nGo back to {st.auth.public_url(request)}/ and try again.",
            status_code=403,
        )
        resp.headers["set-cookie"] = "wa_oauth_state=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0"
        return resp

    a = st.auth.auth_cfg()
    cookie_state = request.cookies.get("wa_oauth_state", "")
    if not st.auth.github_enabled():
        return fail("GitHub login is not configured")
    if not code or not cookie_state or not safe_eq(state, cookie_state):
        return fail("invalid or expired state")

    async with httpx.AsyncClient(timeout=15.0) as client:
        tr = await client.post(
            "https://github.com/login/oauth/access_token",
            headers={"accept": "application/json", "content-type": "application/json"},
            json={
                "client_id": a["githubClientId"],
                "client_secret": a["githubClientSecret"],
                "code": code,
                "redirect_uri": st.auth.public_url(request) + "/auth/github/callback",
            },
        )
        tr_json = tr.json() if tr.is_success else {}
        tok = tr_json.get("access_token")
        if not tok:
            return fail(tr_json.get("error_description") or tr_json.get("error") or "no access token")
        ur = await client.get(
            "https://api.github.com/user",
            headers={"authorization": f"Bearer {tok}", "accept": "application/vnd.github+json", "user-agent": "DnyanAdmin"},
        )
        ur_json = ur.json() if ur.is_success else {}

    login = str(ur_json.get("login") or "")
    uid = ur_json.get("id")
    if not login or not st.auth.owner_ok(login, uid) or login.lower() not in (a.get("allowedGithubUsers") or []):
        return fail(f'GitHub user "{login or "?"}" (id {uid or "?"}) is not allowed')

    st.auth.audit(request, "login.github", {"user": login})
    html = (
        '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/">'
        '<title>Signed in</title><p>Signed in – <a href="/">continue</a>.</p>'
    )
    resp = HTMLResponse(content=html, status_code=200)
    resp.headers["cache-control"] = "no-store"
    resp.headers.append("set-cookie", st.auth.build_session_cookie(request, f"github:{login}:{uid}"))
    resp.headers.append("set-cookie", "wa_oauth_state=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0")
    return resp


@router.post("/api/login")
async def api_login(request: Request, st: BackendState = Depends(get_state)) -> Response:
    if st.auth.is_public(request):
        raise HTTPException(status_code=403, detail="token sign-in only works through the SSH tunnel; use GitHub")
    st.auth.check_login_rate()
    body = await request.json()
    if not safe_eq(str((body or {}).get("token") or "").strip(), st.auth.token()):
        st.auth.record_failed_login()
        st.auth.audit(request, "login.failed")
        raise HTTPException(status_code=401, detail="wrong token")
    st.auth.audit(request, "login.token")
    resp = JSONResponse(content={"ok": True}, status_code=200)
    resp.headers["set-cookie"] = st.auth.build_session_cookie(request, "token")
    return resp


@router.post("/api/logout")
async def api_logout(request: Request, st: BackendState = Depends(get_state)) -> Response:
    if st.auth.session_user(request):
        st.auth.audit(request, "logout")
        st.auth.revoke_session(request)
    sec = "; Secure" if st.auth.is_public(request) else ""
    resp = JSONResponse(content={"ok": True}, status_code=200)
    resp.headers["set-cookie"] = f"wa_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0{sec}"
    return resp


@router.get("/api/me")
async def api_me(request: Request, user: str = Depends(require_auth), st: BackendState = Depends(get_state)) -> dict[str, object]:
    result = {"ok": True, "user": user, "public": st.auth.is_public(request)}
    if getattr(request.app.state, "setup_only", False):
        result["setupOnly"] = True
    return result
