#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor — Suno MCP 클라이언트 (표준 라이브러리 전용)

공식 Suno MCP 서버(https://api.suno.com/mcp)는 **Streamable HTTP** 전송과
**OAuth 2.0 + PKCE(S256)** 인증을 쓴다. 이 모듈은 그 둘을 Python 3 표준
라이브러리만으로 구현해 로컬/TX2 엔진이 다음을 할 수 있게 한다.

  1) OAuth 2.0 PKCE
     · /.well-known/oauth-protected-resource(/{mcp path}) → 인가 서버 찾기
     · /.well-known/oauth-authorization-server → authorize/token/register/revoke
     · 동적 클라이언트 등록(RFC 7591) 또는 환경변수 SUNO_CLIENT_ID
     · S256 code_challenge · state 검증 · 콜백 코드 교환 · refresh_token 갱신
     · 토큰은 ~/.xynx/suno-auth.json (0600) 에만 저장한다
  2) Streamable HTTP MCP
     · initialize → notifications/initialized → tools/list → tools/call
     · Mcp-Session-Id 유지, application/json 과 text/event-stream(SSE) 모두 파싱
     · 액세스 토큰 만료(401) 시 refresh 후 1회 재시도
  3) 음악 생성
     · audio-create 계열 툴 호출 → audio-wait/audio-retrieve 로 완료 확인
     · audio-download/audio_url 로 오디오를 로컬 캐시에 내려받기

툴 이름은 Suno 가 공개하지 않으므로(2026-12 기준) tools/list 결과에서
이름·입력 스키마를 보고 후보를 고른다 — 하이픈/밑줄 표기를 모두 받는다.

사용 예
  python3 -c "import suno_mcp; print(suno_mcp.status())"
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

SERVICE = "xynx-suno"
VERSION = "1.0.0"

DEFAULT_RESOURCE = (os.environ.get("XYNX_SUNO_RESOURCE") or "https://api.suno.com/mcp").strip()
# Suno 공식 MCP 문서(2026-11/12)가 쓰는 범위. offline_access 가 refresh_token 을 준다.
DEFAULT_SCOPE = "api:v0 credits:spend download library:read library:search library:write offline_access profile:read"
PROTOCOL_VERSION = "2025-06-18"
CLIENT_NAME = "XynxWebEditor Local Engine"

CALLBACK_PATH = "/suno/auth/callback"
STATE_TTL = 15 * 60          # 인가 URL 유효 시간(초)
TOKEN_SKEW = 60              # 만료 60초 전에 미리 갱신
HTTP_TIMEOUT = 30
MAX_BODY = 8 * 1024 * 1024

# 오디오 CDN — 여기로만 내려받는다(토큰을 다른 호스트로 보내지 않는다)
AUDIO_HOST_SUFFIXES = (".suno.ai", "suno.ai", ".suno.com", "suno.com", ".sunocdn.com", "sunocdn.com")
# 테스트·사내 미러용 추가 허용 호스트 (쉼표 구분, 예: 127.0.0.1)
AUDIO_HOST_EXTRA = tuple(
    h.strip().lower() for h in (os.environ.get("XYNX_SUNO_AUDIO_HOSTS") or "").split(",") if h.strip())


class SunoError(Exception):
    """Suno 연동 실패. code 는 API 응답용 짧은 식별자."""

    def __init__(self, message: str, code: str = "suno_error", status: int = 0, detail=None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.detail = detail

    def as_dict(self) -> dict:
        out = {"ok": False, "error": str(self), "code": self.code}
        if self.status:
            out["status"] = self.status
        if self.detail:
            out["detail"] = self.detail
        return out


class SunoAuthRequired(SunoError):
    """로그인이 필요하다(토큰 없음·만료·refresh 실패)."""

    def __init__(self, message: str = "Suno 로그인이 필요합니다.", code: str = "auth_required"):
        super().__init__(message, code=code, status=401)


# ---------------------------------------------------------------------------
# 작은 유틸
# ---------------------------------------------------------------------------

def _now() -> float:
    return time.time()


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _json_or_text(body: bytes):
    text = body.decode("utf-8", "replace").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def state_dir() -> str:
    """토큰·캐시를 두는 폴더. XYNX_SUNO_HOME 으로 바꿀 수 있다(테스트용)."""
    root = os.environ.get("XYNX_SUNO_HOME") or os.environ.get("XYNX_HOME") \
        or os.path.join(os.path.expanduser("~"), ".xynx")
    return os.path.abspath(root)


def token_path() -> str:
    return os.path.join(state_dir(), "suno-auth.json")


def cache_dir() -> str:
    path = os.path.join(state_dir(), "suno-cache")
    os.makedirs(path, exist_ok=True)
    return path


def http_json(method: str, url: str, payload=None, headers=None, timeout: int = HTTP_TIMEOUT,
              form: bool = False, allow_error: bool = False):
    """JSON/폼 요청. (status, headers, body_bytes, parsed) 를 돌려준다."""
    hdrs = {"Accept": "application/json", "User-Agent": f"{SERVICE}/{VERSION}"}
    data = None
    if payload is not None:
        if form:
            data = urllib.parse.urlencode(payload).encode("utf-8")
            hdrs["Content-Type"] = "application/x-www-form-urlencoded"
        else:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
    if headers:
        hdrs.update({k: v for k, v in headers.items() if v is not None})
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            body = res.read(MAX_BODY)
            return res.status, dict(res.headers), body, _json_or_text(body)
    except urllib.error.HTTPError as exc:
        body = b""
        try:
            body = exc.read(MAX_BODY)
        except Exception:  # noqa: BLE001
            pass
        parsed = _json_or_text(body)
        if allow_error:
            return exc.code, dict(exc.headers or {}), body, parsed
        detail = parsed if parsed is not None else body.decode("utf-8", "replace")[:400]
        raise SunoError(_error_text(exc.code, parsed, body), code="http_%d" % exc.code,
                        status=exc.code, detail=detail)
    except urllib.error.URLError as exc:
        raise SunoError(f"Suno 에 연결하지 못했습니다: {exc.reason}", code="network") from exc
    except TimeoutError as exc:
        raise SunoError("Suno 응답이 너무 늦습니다(시간 초과).", code="timeout") from exc


def _error_text(status: int, parsed, body: bytes) -> str:
    if isinstance(parsed, dict):
        for key in ("error_description", "error", "message", "detail"):
            val = parsed.get(key)
            if isinstance(val, str) and val.strip():
                return f"Suno 오류({status}): {val.strip()}"
    text = body.decode("utf-8", "replace").strip()[:200]
    return f"Suno 오류({status})" + (f": {text}" if text else "")


# ---------------------------------------------------------------------------
# 토큰 저장소
# ---------------------------------------------------------------------------

class Store:
    """~/.xynx/suno-auth.json — 토큰·클라이언트 등록·PKCE 대기 상태.

    파일은 0600 으로 만들고, 쓸 때는 임시 파일에 쓴 뒤 os.replace 로 바꾼다.
    """

    def __init__(self, path: str | None = None):
        self.path = path or token_path()
        self._lock = threading.RLock()
        self._data = None

    # --- 입출력 ---------------------------------------------------------
    def load(self) -> dict:
        with self._lock:
            if self._data is not None:
                return self._data
            data = {}
            try:
                with open(self.path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                if not isinstance(data, dict):
                    data = {}
            except (OSError, ValueError):
                data = {}
            data.setdefault("version", 1)
            data.setdefault("clients", {})
            data.setdefault("pending", [])
            data.setdefault("tokens", {})
            self._data = data
            return data

    def save(self) -> None:
        with self._lock:
            data = self._data or {}
            folder = os.path.dirname(self.path) or "."
            os.makedirs(folder, exist_ok=True)
            tmp = self.path + ".tmp"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump(data, fh, ensure_ascii=False, indent=2)
                os.replace(tmp, self.path)
            finally:
                try:
                    os.chmod(self.path, 0o600)
                except OSError:
                    pass

    # --- 조회/변경 -------------------------------------------------------
    def client_id_for(self, redirect_uri: str, register=None) -> str:
        """리다이렉트 URI 별 client_id. 없으면 register() 로 등록한다."""
        env = (os.environ.get("SUNO_CLIENT_ID") or "").strip()
        if env:
            return env
        data = self.load()
        with self._lock:
            hit = (data.get("clients") or {}).get(redirect_uri)
            if hit and hit.get("client_id"):
                return str(hit["client_id"])
        if register is None:
            raise SunoError("Suno OAuth 클라이언트가 없습니다. 다시 로그인해 주세요.", code="no_client")
        client_id = register(redirect_uri)
        self.remember_client(redirect_uri, client_id)
        return client_id

    def remember_client(self, redirect_uri: str, client_id: str, secret: str = "") -> None:
        data = self.load()
        with self._lock:
            data.setdefault("clients", {})[redirect_uri] = {
                "client_id": client_id,
                "client_secret": secret or "",
                "registeredAt": _iso(_now()),
            }
            self.save()

    def tokens(self) -> dict:
        return dict(self.load().get("tokens") or {})

    def set_tokens(self, tokens: dict) -> None:
        data = self.load()
        with self._lock:
            data["tokens"] = tokens
            # 대기 중이던 PKCE 는 한 번만 쓴다
            data["pending"] = []
            self.save()

    def clear_tokens(self) -> None:
        data = self.load()
        with self._lock:
            data["tokens"] = {}
            data["pending"] = []
            data.pop("account", None)
            self.save()

    # --- PKCE 대기 상태 ---------------------------------------------------
    def add_pending(self, entry: dict) -> None:
        data = self.load()
        cutoff = _now() - STATE_TTL
        with self._lock:
            alive = [p for p in data.get("pending", []) if float(p.get("createdAt") or 0) > cutoff]
            alive.append(entry)
            data["pending"] = alive[-4:]
            self.save()

    def pop_pending(self, state: str) -> dict | None:
        data = self.load()
        with self._lock:
            pending = data.get("pending") or []
            hit = next((p for p in pending if p.get("state") == state), None)
            if hit:
                data["pending"] = [p for p in pending if p is not hit]
                self.save()
            return dict(hit) if hit else None


STORE = Store()
_STORE_LOCK = threading.RLock()

# 진행 중인 로그인/생성 작업 (메모리) — 서버가 재시작하면 사라져도 무방하다
_TOOLS_CACHE: dict = {"at": 0.0, "tools": []}
_TOOLS_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# OAuth 2.0 PKCE
# ---------------------------------------------------------------------------

def resource_metadata_url(resource: str) -> str:
    """RFC 9728 — 보호 자원 메타데이터 주소. /mcp → /.well-known/oauth-protected-resource/mcp"""
    parsed = urllib.parse.urlparse(resource)
    origin = f"{parsed.scheme}://{parsed.netloc}"
    path = (parsed.path or "").rstrip("/")
    return f"{origin}/.well-known/oauth-protected-resource{path}"


def discover(resource: str = DEFAULT_RESOURCE) -> dict:
    """보호 자원 메타데이터 → {resource, authorization_servers, scopes_supported}"""
    url = resource_metadata_url(resource)
    try:
        status, _headers, _body, data = http_json("GET", url, allow_error=True)
    except SunoError as exc:
        raise SunoError(f"Suno OAuth 메타데이터를 읽지 못했습니다: {exc}", code="discovery") from exc
    if status != 200 or not isinstance(data, dict):
        raise SunoError("Suno OAuth 메타데이터가 올바르지 않습니다.", code="discovery", status=status)
    servers = data.get("authorization_servers") or []
    if not servers:
        raise SunoError("Suno OAuth 인가 서버를 찾지 못했습니다.", code="discovery")
    return {
        "resource": data.get("resource") or resource,
        "authorization_servers": [str(s).rstrip("/") for s in servers],
        "scopes_supported": data.get("scopes_supported") or [],
        "bearer_methods_supported": data.get("bearer_methods_supported") or ["header"],
    }


def auth_server_metadata(issuer: str) -> dict:
    """RFC 8414 — 인가 서버 메타데이터."""
    url = issuer.rstrip("/") + "/.well-known/oauth-authorization-server"
    status, _headers, _body, data = http_json("GET", url, allow_error=True)
    if status != 200 or not isinstance(data, dict):
        raise SunoError("Suno 인가 서버 메타데이터를 읽지 못했습니다.", code="discovery", status=status)
    out = {
        "issuer": data.get("issuer") or issuer,
        "authorization_endpoint": data.get("authorization_endpoint") or "",
        "token_endpoint": data.get("token_endpoint") or "",
        "registration_endpoint": data.get("registration_endpoint") or "",
        "revocation_endpoint": data.get("revocation_endpoint") or "",
        "code_challenge_methods_supported": data.get("code_challenge_methods_supported") or [],
        "scopes_supported": data.get("scopes_supported") or [],
        "token_endpoint_auth_methods_supported": data.get("token_endpoint_auth_methods_supported") or [],
    }
    if not out["authorization_endpoint"] or not out["token_endpoint"]:
        raise SunoError("Suno 인가 서버 주소가 비어 있습니다.", code="discovery")
    if "S256" not in out["code_challenge_methods_supported"]:
        raise SunoError("Suno 가 PKCE S256 을 지원하지 않습니다.", code="discovery")
    return out


def register_client(meta: dict, redirect_uris: list[str], client_name: str = CLIENT_NAME) -> dict:
    """RFC 7591 동적 클라이언트 등록 — 공개 클라이언트(token_endpoint_auth_method=none)."""
    endpoint = meta.get("registration_endpoint")
    if not endpoint:
        raise SunoError(
            "Suno 가 동적 클라이언트 등록을 제공하지 않습니다. SUNO_CLIENT_ID 를 설정하세요.",
            code="no_registration")
    payload = {
        "client_name": client_name,
        "redirect_uris": list(redirect_uris),
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "scope": DEFAULT_SCOPE,
    }
    status, _headers, _body, data = http_json("POST", endpoint, payload, allow_error=True)
    if status not in (200, 201) or not isinstance(data, dict) or not data.get("client_id"):
        raise SunoError(_error_text(status, data, _body if isinstance(_body, bytes) else b""),
                        code="registration", status=status, detail=data)
    return {"client_id": str(data["client_id"]), "client_secret": str(data.get("client_secret") or "")}


def make_pkce() -> tuple[str, str]:
    verifier = _b64url(secrets.token_bytes(48))
    challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())
    return verifier, challenge


def normalize_origin(origin: str) -> str:
    """콜백을 받을 오리진 검증 — 루프백(http) 또는 https 만 허용한다.

    로컬/TX2 엔진은 브라우저가 편집기를 열고 있는 오리진으로 돌아와야 하므로
    웹앱이 window.location.origin 을 넘긴다. 임의의 원격 http 오리진은 막는다.
    """
    raw = (origin or "").strip().rstrip("/")
    if not raw:
        raise SunoError("로그인을 시작할 오리진이 없습니다.", code="bad_origin")
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise SunoError("오리진 형식이 올바르지 않습니다.", code="bad_origin")
    if parsed.scheme == "http":
        host = (parsed.hostname or "").lower()
        if host not in ("127.0.0.1", "localhost", "::1", "[::1]"):
            raise SunoError("http 오리진은 127.0.0.1·localhost 에서만 허용됩니다.", code="bad_origin")
    if parsed.path not in ("", "/"):
        raise SunoError("오리진에 경로가 있으면 안 됩니다.", code="bad_origin")
    return f"{parsed.scheme}://{parsed.netloc}"


def _register_for(meta: dict, redirect_uri: str) -> str:
    uris = [redirect_uri]
    if "127.0.0.1" in redirect_uri:
        uris.append(redirect_uri.replace("127.0.0.1", "localhost", 1))
    return register_client(meta, uris)["client_id"]


def begin_auth(redirect_origin: str, app_origin: str = "",
               resource: str = DEFAULT_RESOURCE) -> dict:
    """Suno 로그인 URL 을 만든다. 웹앱이 팝업으로 열고, 콜백에서 토큰을 받는다.

    redirect_origin — 콜백(/suno/auth/callback)을 받을 백엔드(엔진)의 오리진.
    app_origin      — 콜백 페이지가 결과를 postMessage 할 편집기 오리진(정적 호스팅 포함).
    """
    redirect_base = normalize_origin(redirect_origin)
    app = normalize_origin(app_origin) if app_origin else redirect_base
    redirect_uri = redirect_base + CALLBACK_PATH
    resource_meta = discover(resource)
    issuer = resource_meta["authorization_servers"][0]
    meta = auth_server_metadata(issuer)
    client_id = STORE.client_id_for(redirect_uri, register=lambda uri: _register_for(meta, uri))
    scopes = DEFAULT_SCOPE
    supported = set(meta.get("scopes_supported") or resource_meta.get("scopes_supported") or [])
    if supported:
        scopes = " ".join([s for s in DEFAULT_SCOPE.split() if s in supported] or DEFAULT_SCOPE.split())
    verifier, challenge = make_pkce()
    state = _b64url(secrets.token_bytes(24))
    entry = {
        "state": state,
        "verifier": verifier,
        "redirectUri": redirect_uri,
        "appOrigin": app,
        "clientId": client_id,
        "resource": resource_meta["resource"],
        "issuer": issuer,
        "scope": scopes,
        "createdAt": _now(),
    }
    STORE.add_pending(entry)
    query = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "scope": scopes,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "resource": resource_meta["resource"],
    }
    url = meta["authorization_endpoint"] + ("&" if "?" in meta["authorization_endpoint"] else "?") \
        + urllib.parse.urlencode(query)
    return {
        "ok": True, "authUrl": url, "state": state, "redirectUri": redirect_uri,
        "appOrigin": app, "clientId": client_id, "issuer": issuer, "scope": scopes,
        "expiresIn": STATE_TTL,
    }


def complete_auth(code: str, state: str) -> dict:
    """콜백 코드 → 토큰 교환. 성공하면 {ok, expiresAt, scope, resource}."""
    if not code:
        raise SunoError("인가 코드가 없습니다.", code="bad_callback")
    pending = STORE.pop_pending(state or "")
    if not pending:
        raise SunoError("로그인 상태(state)가 만료되었거나 일치하지 않습니다. 다시 시도해 주세요.",
                        code="bad_state")
    if _now() - float(pending.get("createdAt") or 0) > STATE_TTL:
        raise SunoError("로그인 요청이 만료되었습니다. 다시 시도해 주세요.", code="bad_state")
    meta = auth_server_metadata(pending.get("issuer") or "")
    form = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": pending["redirectUri"],
        "client_id": pending["clientId"],
        "code_verifier": pending["verifier"],
        "resource": pending.get("resource") or DEFAULT_RESOURCE,
    }
    status, _headers, body, data = http_json("POST", meta["token_endpoint"], form, form=True,
                                             allow_error=True)
    if status != 200 or not isinstance(data, dict) or not data.get("access_token"):
        raise SunoError(_error_text(status, data, body), code="token_exchange", status=status, detail=data)
    return _save_token_response(data, pending, meta)


def _save_token_response(data: dict, pending: dict, meta: dict) -> dict:
    now = _now()
    expires_in = float(data.get("expires_in") or 3600)
    prev = STORE.tokens()
    tokens = {
        "accessToken": str(data.get("access_token") or ""),
        "refreshToken": str(data.get("refresh_token") or prev.get("refreshToken") or ""),
        "tokenType": str(data.get("token_type") or "Bearer"),
        "scope": str(data.get("scope") or pending.get("scope") or DEFAULT_SCOPE),
        "expiresAt": now + expires_in,
        "obtainedAt": now,
        "resource": pending.get("resource") or DEFAULT_RESOURCE,
        "issuer": pending.get("issuer") or "",
        "tokenEndpoint": meta.get("token_endpoint") or "",
        "clientId": pending.get("clientId") or "",
        "redirectUri": pending.get("redirectUri") or "",
    }
    STORE.set_tokens(tokens)
    data_obj = STORE.load()
    data_obj["lastAuth"] = _iso(now)
    STORE.save()
    return {
        "ok": True,
        "expiresAt": _iso(tokens["expiresAt"]),
        "scope": tokens["scope"],
        "resource": tokens["resource"],
        "appOrigin": pending.get("appOrigin") or pending.get("redirectUri") or "",
    }


def _refresh_locked(tokens: dict) -> dict:
    refresh = tokens.get("refreshToken")
    if not refresh:
        raise SunoAuthRequired("Suno 로그인이 만료되었습니다. 다시 로그인해 주세요.", code="token_expired")
    meta = {"token_endpoint": tokens.get("tokenEndpoint") or ""}
    if not meta["token_endpoint"]:
        meta = auth_server_metadata(tokens.get("issuer") or "")
    form = {
        "grant_type": "refresh_token",
        "refresh_token": refresh,
        "client_id": tokens.get("clientId") or "",
    }
    if tokens.get("resource"):
        form["resource"] = tokens["resource"]
    status, _headers, body, data = http_json("POST", meta["token_endpoint"], form, form=True,
                                             allow_error=True)
    if status == 400 or status == 401 or not isinstance(data, dict) or not data.get("access_token"):
        STORE.clear_tokens()
        raise SunoAuthRequired("Suno 로그인이 만료되었습니다. 다시 로그인해 주세요.", code="token_expired")
    pending = {
        "resource": tokens.get("resource"),
        "issuer": tokens.get("issuer"),
        "scope": tokens.get("scope"),
        "clientId": tokens.get("clientId"),
        "redirectUri": tokens.get("redirectUri"),
    }
    _save_token_response(data, pending, meta)
    return STORE.tokens()


def access_token(force_refresh: bool = False) -> str:
    """유효한 액세스 토큰. 만료 임박이면 refresh_token 으로 갱신한다."""
    with _STORE_LOCK:
        tokens = STORE.tokens()
        if not tokens.get("accessToken") and not tokens.get("refreshToken"):
            raise SunoAuthRequired()
        expires_at = float(tokens.get("expiresAt") or 0)
        if force_refresh or not tokens.get("accessToken") or expires_at - TOKEN_SKEW < _now():
            tokens = _refresh_locked(tokens)
        return str(tokens.get("accessToken") or "")


def connection() -> dict:
    tokens = STORE.tokens()
    return {
        "connected": bool(tokens.get("accessToken") or tokens.get("refreshToken")),
        "expiresAt": _iso(float(tokens["expiresAt"])) if tokens.get("expiresAt") else "",
        "expiresIn": int(max(0, float(tokens.get("expiresAt") or 0) - _now())) if tokens.get("expiresAt") else 0,
        "scope": tokens.get("scope") or "",
        "resource": tokens.get("resource") or DEFAULT_RESOURCE,
        "redirectUri": tokens.get("redirectUri") or "",
        "clientId": _mask(tokens.get("clientId") or ""),
        "hasRefreshToken": bool(tokens.get("refreshToken")),
        "lastAuth": STORE.load().get("lastAuth") or "",
    }


def _mask(value: str) -> str:
    if not value:
        return ""
    return value[:8] + "…" + value[-4:] if len(value) > 14 else value


def logout() -> dict:
    """토큰 폐기(가능하면) + 로컬 저장 삭제."""
    tokens = STORE.tokens()
    revoked = False
    if tokens.get("refreshToken") or tokens.get("accessToken"):
        endpoint = ""
        try:
            issuer = tokens.get("issuer") or discover(tokens.get("resource") or DEFAULT_RESOURCE)["authorization_servers"][0]
            endpoint = auth_server_metadata(issuer).get("revocation_endpoint") or ""
        except SunoError:
            endpoint = ""
        token = tokens.get("refreshToken") or tokens.get("accessToken")
        if endpoint and token:
            try:
                http_json("POST", endpoint, {"token": token,
                                             "token_type_hint": "refresh_token" if tokens.get("refreshToken") else "access_token",
                                             "client_id": tokens.get("clientId") or ""},
                          form=True, timeout=8, allow_error=True)
                revoked = True
            except SunoError:
                revoked = False
    STORE.clear_tokens()
    with _TOOLS_LOCK:
        _TOOLS_CACHE["tools"] = []
        _TOOLS_CACHE["at"] = 0.0
    return {"ok": True, "revoked": revoked}


# ---------------------------------------------------------------------------
# Streamable HTTP MCP 클라이언트
# ---------------------------------------------------------------------------

class McpClient:
    """Streamable HTTP MCP — JSON 응답과 SSE(text/event-stream) 를 모두 처리한다."""

    def __init__(self, url: str = DEFAULT_RESOURCE, timeout: int = HTTP_TIMEOUT):
        self.url = url
        self.timeout = timeout
        self.session_id = ""
        self.protocol = PROTOCOL_VERSION
        self.server_info: dict = {}
        self.capabilities: dict = {}
        self._initialized = False
        self._next_id = 0

    # --- 전송 -----------------------------------------------------------
    def _headers(self) -> dict:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {access_token()}",
            "MCP-Protocol-Version": self.protocol,
            "User-Agent": f"{SERVICE}/{VERSION}",
        }
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        return headers

    def _post(self, payload: dict, retry_auth: bool = True):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(self.url, data=body, headers=self._headers(), method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                status = res.status
                headers = dict(res.headers)
                raw = res.read(MAX_BODY)
        except urllib.error.HTTPError as exc:
            raw = b""
            try:
                raw = exc.read(MAX_BODY)
            except Exception:  # noqa: BLE001
                pass
            if exc.code == 401 and retry_auth:
                access_token(force_refresh=True)
                return self._post(payload, retry_auth=False)
            if exc.code == 404 and self.session_id and retry_auth:
                self.session_id = ""
                self._initialized = False
                return self._post(payload, retry_auth=False)
            parsed = _json_or_text(raw)
            raise SunoError(_error_text(exc.code, parsed, raw), code="mcp_http_%d" % exc.code,
                            status=exc.code, detail=parsed)
        except urllib.error.URLError as exc:
            raise SunoError(f"Suno MCP 에 연결하지 못했습니다: {exc.reason}", code="network") from exc

        session = headers.get("Mcp-Session-Id") or headers.get("mcp-session-id")
        if session:
            self.session_id = session
        if status == 202 or not raw:
            return None
        ctype = (headers.get("Content-Type") or headers.get("content-type") or "").lower()
        if "text/event-stream" in ctype:
            return self._parse_sse(raw, payload.get("id"))
        parsed = _json_or_text(raw)
        if parsed is None:
            raise SunoError("Suno MCP 응답을 해석하지 못했습니다.", code="bad_response",
                            detail=raw[:300].decode("utf-8", "replace"))
        return parsed

    @staticmethod
    def _parse_sse(raw: bytes, want_id):
        """SSE 스트림에서 JSON-RPC 메시지를 꺼낸다. 응답 id 가 없으면 마지막 메시지."""
        text = raw.decode("utf-8", "replace")
        messages = []
        data_lines: list[str] = []
        for line in text.splitlines():
            if line == "":
                if data_lines:
                    chunk = "\n".join(data_lines)
                    data_lines = []
                    try:
                        messages.append(json.loads(chunk))
                    except ValueError:
                        continue
                continue
            if line.startswith(":"):
                continue
            if line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
        if data_lines:
            try:
                messages.append(json.loads("\n".join(data_lines)))
            except ValueError:
                pass
        for msg in messages:
            if isinstance(msg, dict) and msg.get("id") == want_id and ("result" in msg or "error" in msg):
                return msg
        for msg in reversed(messages):
            if isinstance(msg, dict) and ("result" in msg or "error" in msg):
                return msg
        return None

    # --- JSON-RPC -------------------------------------------------------
    def _rpc(self, method: str, params: dict | None = None, notify: bool = False):
        payload = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        if not notify:
            self._next_id += 1
            payload["id"] = self._next_id
        msg = self._post(payload)
        if notify:
            return None
        if not isinstance(msg, dict):
            raise SunoError(f"Suno MCP 응답이 비었습니다 ({method}).", code="bad_response")
        if msg.get("error"):
            err = msg["error"] if isinstance(msg["error"], dict) else {"message": str(msg["error"])}
            raise SunoError("Suno MCP 오류: " + str(err.get("message") or err), code="mcp_error",
                            detail=err)
        return msg.get("result")

    def initialize(self) -> dict:
        if self._initialized and self.session_id:
            return {"serverInfo": self.server_info, "protocolVersion": self.protocol}
        result = self._rpc("initialize", {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": CLIENT_NAME, "version": VERSION},
        })
        result = result or {}
        self.server_info = result.get("serverInfo") or {}
        self.capabilities = result.get("capabilities") or {}
        if result.get("protocolVersion"):
            self.protocol = str(result["protocolVersion"])
        self._initialized = True
        try:
            self._rpc("notifications/initialized", {}, notify=True)
        except SunoError:
            # 알림 실패는 치명적이지 않다 — 다음 요청에서 세션을 다시 잡는다
            pass
        return {"serverInfo": self.server_info, "protocolVersion": self.protocol,
                "capabilities": self.capabilities}

    def list_tools(self, refresh: bool = False) -> list[dict]:
        with _TOOLS_LOCK:
            if not refresh and _TOOLS_CACHE["tools"] and _now() - _TOOLS_CACHE["at"] < 600:
                return list(_TOOLS_CACHE["tools"])
        self.initialize()
        tools: list[dict] = []
        cursor = None
        for _ in range(20):
            params = {"cursor": cursor} if cursor else {}
            result = self._rpc("tools/list", params) or {}
            batch = result.get("tools") or []
            tools.extend([t for t in batch if isinstance(t, dict)])
            cursor = result.get("nextCursor")
            if not cursor:
                break
        with _TOOLS_LOCK:
            _TOOLS_CACHE["tools"] = tools
            _TOOLS_CACHE["at"] = _now()
        return tools

    def call_tool(self, name: str, arguments: dict | None = None) -> dict:
        self.initialize()
        result = self._rpc("tools/call", {"name": name, "arguments": arguments or {}}) or {}
        if result.get("isError"):
            raise SunoError("Suno 도구가 오류를 돌려줬습니다: " + _short(result), code="tool_error",
                            detail=result)
        return result


def _short(result: dict) -> str:
    text = extract_text(result)
    return (text or json.dumps(result, ensure_ascii=False))[:300]


def extract_text(result: dict) -> str:
    """MCP 도구 결과의 content[].text 를 하나의 문자열로."""
    parts = []
    for item in (result or {}).get("content") or []:
        if isinstance(item, dict) and item.get("type") in (None, "text") and item.get("text"):
            parts.append(str(item["text"]))
    return "\n".join(parts).strip()


def extract_payload(result: dict):
    """도구 결과에서 쓸 만한 값(JSON)을 꺼낸다.

    structuredContent → content[].text(JSON) → {"text": ...} 순서.
    Suno 는 도구마다 모양이 달라서, 문자열이면 JSON 으로 한 번 더 시도한다.
    """
    if not isinstance(result, dict):
        return result
    structured = result.get("structuredContent")
    if structured not in (None, "", {}, []):
        return structured
    text = extract_text(result)
    if text:
        try:
            return json.loads(text)
        except ValueError:
            return {"text": text}
    return result


# ---------------------------------------------------------------------------
# 오디오 클립 찾기
# ---------------------------------------------------------------------------

_AUDIO_KEYS = ("audio_url", "audioUrl", "streamAudioUrl", "stream_audio_url", "url", "mp3_url", "mp3Url")
_IMAGE_KEYS = ("image_url", "imageUrl", "image_large_url", "cover_url", "coverUrl")
_ID_KEYS = ("id", "clip_id", "clipId", "audio_id", "audioId", "song_id")
_STATUS_KEYS = ("status", "state", "task_status", "processing_state")
_TITLE_KEYS = ("title", "name", "song_title")


def _first(d: dict, keys) -> str:
    for k in keys:
        v = d.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return ""


def _duration(v) -> float:
    if isinstance(v, (int, float)) and v > 0:
        return float(v)
    if isinstance(v, str):
        m = re.match(r"^(\d+):(\d{1,2}(?:\.\d+)?)$", v.strip())
        if m:
            return int(m.group(1)) * 60 + float(m.group(2))
        try:
            return float(v)
        except ValueError:
            return 0.0
    return 0.0


def _clip_from(obj: dict) -> dict:
    clip_id = _first(obj, _ID_KEYS)
    audio = _first(obj, _AUDIO_KEYS)
    clip = {
        "id": clip_id,
        "title": _first(obj, _TITLE_KEYS),
        "status": (_first(obj, _STATUS_KEYS) or ("complete" if audio else "processing")).lower(),
        "audioUrl": audio,
        "imageUrl": _first(obj, _IMAGE_KEYS),
        "duration": _duration(obj.get("duration") or obj.get("audio_duration") or obj.get("length")),
        "tags": obj.get("tags") or obj.get("style") or "",
        "raw": obj,
    }
    if clip["audioUrl"] and clip["status"] in ("processing", "queued", "pending", "submitted", "running"):
        clip["status"] = "complete"
    return clip


def _walk_clips(value, out: list, depth: int = 0) -> None:
    """도구 결과 어디에 있든 오디오 클립처럼 생긴 dict 를 모은다."""
    if depth > 6:
        return
    if isinstance(value, dict):
        if any(k in value for k in _AUDIO_KEYS) and any(k in value for k in _ID_KEYS):
            out.append(value)
            return
        for key in ("clips", "data", "items", "songs", "results", "audio", "clip", "result", "output"):
            if key in value:
                _walk_clips(value[key], out, depth + 1)
        return
    if isinstance(value, list):
        for item in value:
            _walk_clips(item, out, depth + 1)


def _ids_from(value) -> list[str]:
    """도구 결과 어디에 있든 곡 id 를 모은다 (id/clip_id/ids/clips[].id)."""
    found: list[str] = []

    def take(text: str) -> None:
        text = str(text).strip()
        if text and len(text) <= 128 and re.match(r"^[A-Za-z0-9_.:-]+$", text) and text not in found:
            found.append(text)

    def walk(v, depth=0):
        if depth > 6:
            return
        if isinstance(v, str):
            take(v)
            return
        if isinstance(v, list):
            for item in v:
                walk(item, depth + 1)
            return
        if isinstance(v, dict):
            for key in ("id", "clip_id", "clipId", "audio_id", "song_id", "ids", "clip_ids",
                        "clipIds", "audio_ids", "song_ids"):
                if key in v:
                    walk(v[key], depth + 1)
            for key in ("clips", "data", "result", "output", "items"):
                if key in v and not any(k in v for k in _AUDIO_KEYS):
                    walk(v[key], depth + 1)

    walk(value)
    return found


# ---------------------------------------------------------------------------
# 툴 선택
# ---------------------------------------------------------------------------

CREATE_NAMES = ("audiocreate", "createaudio", "audiogenerate", "generateaudio", "generate",
                "createsong", "songcreate", "musicsgenerate", "generatemusic", "songscreate")
WAIT_NAMES = ("audiowait", "waitaudio", "waitforaudio", "audioswait", "songswait", "wait")
RETRIEVE_NAMES = ("audioretrive", "audioretrieve", "getaudio", "audioget", "audioinfo",
                  "songsretrieve", "retrieveaudio", "songget")
DOWNLOAD_NAMES = ("audiodownload", "downloadaudio", "download", "songdownload")
USAGE_NAMES = ("accountusage", "usage", "credits", "accountme", "me", "profile")


def _norm(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(name or "").lower())


def pick_tool(tools: list[dict], candidates, contains: tuple[str, ...] = ()) -> dict | None:
    """정확히 일치 → 후보 포함 → contains 힌트 순서로 고른다."""
    exact = {}
    for tool in tools:
        exact.setdefault(_norm(tool.get("name")), tool)
    for cand in candidates:
        if cand in exact:
            return exact[cand]
    for key, tool in exact.items():
        if any(cand in key for cand in candidates):
            return tool
    for key, tool in exact.items():
        if all(hint in key for hint in contains):
            return tool
    return None


def tool_names(tools: list[dict]) -> list[str]:
    return [str(t.get("name") or "") for t in tools if isinstance(t, dict)]


def _schema_props(tool: dict) -> dict:
    schema = (tool or {}).get("inputSchema") or (tool or {}).get("input_schema") or {}
    props = schema.get("properties") or {}
    return props if isinstance(props, dict) else {}


def _map_args(props: dict, desired: dict, aliases: dict) -> dict:
    """우리가 가진 값(desired)을 도구 스키마의 실제 속성 이름으로 옮긴다."""
    out: dict = {}
    if not props:
        return dict(desired)
    lower = {str(k).lower(): k for k in props}
    for key, value in desired.items():
        if value in (None, "", []):
            continue
        names = [key] + list(aliases.get(key) or [])
        for name in names:
            real = lower.get(name.lower())
            if real:
                out[real] = value
                break
    return out


GENERATE_ALIASES = {
    "prompt": ["idea", "description", "input", "text", "concept"],
    "style": ["tags", "genre", "styles", "caption", "music_style"],
    "lyrics": ["custom_lyrics", "song_lyrics", "words", "text"],
    "title": ["name", "song_title"],
    "instrumental": ["make_instrumental", "is_instrumental", "instrumental_only"],
    "bpm": ["tempo", "bpm_value"],
    "duration": ["length", "duration_seconds", "seconds"],
    "model": ["model_id", "model_name"],
}


def build_generate_args(tool: dict, opts: dict) -> dict:
    props = _schema_props(tool)
    desired = {
        "prompt": opts.get("prompt") or opts.get("idea") or "",
        "style": opts.get("style") or opts.get("tags") or "",
        "lyrics": "" if opts.get("instrumental") else (opts.get("lyrics") or ""),
        "title": opts.get("title") or "",
        "instrumental": True if opts.get("instrumental") else None,
        "bpm": opts.get("bpm") or None,
        "duration": opts.get("duration") or None,
        "model": opts.get("model") or None,
    }
    args = _map_args(props, desired, GENERATE_ALIASES)
    if not args.get("prompt") and not args.get("lyrics") and not args.get("style"):
        # 스키마가 낯설어 아무것도 못 옮겼다면 최소한 프롬프트는 보낸다
        args["prompt"] = opts.get("prompt") or opts.get("style") or "instrumental background music"
    return args


# ---------------------------------------------------------------------------
# 음악 생성
# ---------------------------------------------------------------------------

def _client() -> McpClient:
    tokens = STORE.tokens()
    return McpClient(tokens.get("resource") or DEFAULT_RESOURCE)


def discover_tools(refresh: bool = False) -> dict:
    tools = _client().list_tools(refresh=refresh)
    return {
        "tools": [{"name": t.get("name"), "description": (t.get("description") or "")[:400],
                   "inputSchema": t.get("inputSchema") or {}} for t in tools],
        "generate": (pick_tool(tools, CREATE_NAMES, ("create", "audio")) or {}).get("name") or "",
        "wait": (pick_tool(tools, WAIT_NAMES, ("wait",)) or {}).get("name") or "",
        "retrieve": (pick_tool(tools, RETRIEVE_NAMES, ("retrieve",)) or {}).get("name") or "",
        "download": (pick_tool(tools, DOWNLOAD_NAMES, ("download",)) or {}).get("name") or "",
        "count": len(tools),
    }


def generate(opts: dict) -> dict:
    """곡 생성 요청. 완료를 기다리지 않고 클립 id·상태를 돌려준다(웹앱이 폴링)."""
    opts = dict(opts or {})
    prompt = str(opts.get("prompt") or "").strip()
    style = str(opts.get("style") or "").strip()
    lyrics = str(opts.get("lyrics") or "").strip()
    if not prompt and not style and not lyrics:
        raise SunoError("분위기나 장르, 가사를 하나 이상 적어 주세요.", code="empty_prompt")
    client = _client()
    tools = client.list_tools()
    create = pick_tool(tools, CREATE_NAMES, ("create", "audio"))
    if not create:
        raise SunoError("Suno MCP 에서 곡 생성 도구를 찾지 못했습니다.", code="no_tool",
                        detail={"tools": tool_names(tools)})
    args = build_generate_args(create, opts)
    result = client.call_tool(str(create.get("name")), args)
    payload = extract_payload(result)
    clips: list[dict] = []
    found: list[dict] = []
    _walk_clips(payload, found)
    for raw in found:
        clip = _clip_from(raw)
        if clip["id"]:
            clips.append(clip)
    ids = [c["id"] for c in clips] or _ids_from(payload)
    return {
        "ok": True,
        "tool": create.get("name"),
        "arguments": args,
        "ids": ids,
        "clips": clips,
        "raw": payload if not clips else None,
        "message": "Suno 에서 곡을 만들고 있습니다. 보통 1~3분 걸립니다.",
    }


def poll(ids: list[str], timeout: int = 20) -> dict:
    """클립 상태 확인. wait 툴이 있으면 짧게 기다리고, 없으면 retrieve 로 조회한다."""
    ids = [i for i in (ids or []) if i]
    if not ids:
        raise SunoError("확인할 곡 id 가 없습니다.", code="bad_ids")
    client = _client()
    tools = client.list_tools()
    wait_tool = pick_tool(tools, WAIT_NAMES, ("wait",))
    retrieve = pick_tool(tools, RETRIEVE_NAMES, ("retrieve",))
    payload = None
    tool = ""
    if wait_tool:
        props = _schema_props(wait_tool)
        desired = {"ids": ids, "id": ids[0], "timeout": max(5, min(50, timeout)),
                   "wait_seconds": max(5, min(50, timeout))}
        args = _map_args(props, desired, {"ids": ["clip_ids", "clipIds", "audio_ids"],
                                          "timeout": ["timeout_seconds", "wait", "max_wait"]})
        if not props:
            args = {"ids": ids}
        tool = str(wait_tool.get("name"))
        payload = extract_payload(client.call_tool(tool, args))
    elif retrieve:
        tool = str(retrieve.get("name"))
        props = _schema_props(retrieve)
        merged = []
        for clip_id in ids[:6]:
            args = _map_args(props, {"id": clip_id, "ids": [clip_id]},
                             {"id": ["clip_id", "audio_id", "song_id"]}) or {"id": clip_id}
            try:
                merged.append(extract_payload(client.call_tool(tool, args)))
            except SunoError as exc:
                if exc.code == "tool_error":
                    continue
                raise
        payload = {"clips": merged}
    else:
        raise SunoError("Suno MCP 에서 곡 상태 도구를 찾지 못했습니다.", code="no_tool")

    found: list[dict] = []
    _walk_clips(payload, found)
    clips = []
    seen = set()
    for raw in found:
        clip = _clip_from(raw)
        if clip["id"] and clip["id"] not in seen:
            seen.add(clip["id"])
            clips.append(clip)
    if not clips:
        # 아직 클립 모양이 아니면 id 만이라도 돌려준다
        clips = [{"id": i, "status": "unknown", "audioUrl": "", "title": "", "duration": 0,
                  "imageUrl": ""} for i in ids]
    done = all(c["audioUrl"] or c["status"] in ("complete", "completed", "error", "failed")
               for c in clips)
    return {"ok": True, "tool": tool, "clips": clips, "done": done}


def is_audio_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(url)
        host = (parsed.hostname or "").lower()
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    if any(host == extra or host.endswith("." + extra) for extra in AUDIO_HOST_EXTRA):
        return True
    if parsed.scheme != "https":
        return False
    return any(host == suffix.lstrip(".") or host.endswith(suffix) for suffix in AUDIO_HOST_SUFFIXES)


def download_audio(url: str, name: str = "") -> dict:
    """Suno CDN 의 오디오를 로컬 캐시로 내려받는다(토큰은 CDN 에 보내지 않는다)."""
    if not url or not is_audio_url(url):
        raise SunoError("Suno 오디오 주소가 아닙니다.", code="bad_audio_url")
    digest = hashlib.sha1(url.encode("utf-8")).hexdigest()[:16]
    ext = ".mp3"
    path = os.path.join(cache_dir(), digest + ext)
    if not os.path.exists(path) or os.path.getsize(path) < 1024:
        req = urllib.request.Request(url, headers={"User-Agent": f"{SERVICE}/{VERSION}",
                                                   "Accept": "audio/*,*/*"})
        try:
            with urllib.request.urlopen(req, timeout=90) as res:
                tmp = path + ".part"
                with open(tmp, "wb") as fh:
                    while True:
                        chunk = res.read(256 * 1024)
                        if not chunk:
                            break
                        fh.write(chunk)
                os.replace(tmp, path)
                ctype = res.headers.get("Content-Type") or "audio/mpeg"
        except urllib.error.HTTPError as exc:
            raise SunoError(f"오디오를 내려받지 못했습니다(HTTP {exc.code}).", code="download",
                            status=exc.code) from exc
        except urllib.error.URLError as exc:
            raise SunoError(f"오디오를 내려받지 못했습니다: {exc.reason}", code="download") from exc
    else:
        ctype = "audio/mpeg"
    size = os.path.getsize(path)
    if size < 1024:
        raise SunoError("내려받은 오디오가 비었습니다.", code="download")
    return {"id": digest, "path": path, "size": size, "contentType": ctype or "audio/mpeg",
            "name": (name or "suno-music") + ext, "url": url}


def cached_audio(audio_id: str) -> str | None:
    if not re.match(r"^[0-9a-f]{8,32}$", audio_id or ""):
        return None
    path = os.path.join(cache_dir(), audio_id + ".mp3")
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return path
    return None


def status(origin: str = "", deep: bool = False) -> dict:
    """웹앱이 쓰는 연결 상태. deep=True 면 MCP tools/list 까지 확인한다."""
    conn = connection()
    out = {
        "ok": True,
        "backend": "engine",
        "resource": conn["resource"],
        "connected": conn["connected"],
        "expiresAt": conn["expiresAt"],
        "expiresIn": conn["expiresIn"],
        "scope": conn["scope"],
        "redirectUri": conn["redirectUri"],
        "clientId": conn["clientId"],
        "hasRefreshToken": conn["hasRefreshToken"],
        "lastAuth": conn["lastAuth"],
        "authUrl": (normalize_origin(origin) + CALLBACK_PATH) if origin else "",
        "stateDir": state_dir(),
    }
    if deep and conn["connected"]:
        try:
            info = discover_tools(refresh=True)
            out.update({"server": "suno", "tools": info["count"],
                        "generateTool": info["generate"], "waitTool": info["wait"],
                        "retrieveTool": info["retrieve"], "downloadTool": info["download"]})
        except SunoAuthRequired:
            out.update({"connected": False, "error": "Suno 로그인이 만료되었습니다.", "code": "auth_required"})
        except SunoError as exc:
            out.update({"error": str(exc), "code": exc.code})
    return out
