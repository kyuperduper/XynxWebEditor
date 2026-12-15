#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor — 로컬 FFmpeg 렌더 서버

127.0.0.1:4789 에서 열리는 HTTP 서버. GitHub Pages 등 외부에 올린 웹 편집기에서
fetch 로 호출할 수 있도록 CORS 를 허용한다.

엔드포인트
  GET  /health                       상태/ffmpeg/폰트/업로드 캐시 정보 (토큰 설정 시 최소 응답)
  GET  /media-dir/list?path=&q=      지정 미디어 폴더 목록 (--media-dir)
  GET  /upload/check?key=&name=&size=  이미 올린 미디어인지 확인 (해시 키)
  POST /upload/chunk                4MB 청크 업로드 (헤더 X-Upload-*)
       → 마지막 조각이 도착하면 서버가 조립하고 mediaId 를 돌려준다
  POST /render                      렌더링
  POST /render?job=<id>&cancel=1    대기·실행 중인 렌더 취소
       - application/json: {project, media:{clip.mediaId: uploadMediaId}, bgm, name}
       - multipart/form-data: project + clip_0..clip_N [+ bgm] (업로드 API 없는 클라이언트)
       - ?async=1 : 즉시 {"job": "..."} 반환 후 진행률 조회
  POST /extract-audio               오디오만 추출 (multipart: video + start + end + format)
  POST /preview/heic                HEIC/HEIF 사진 → 고화질 JPEG (브라우저 미리보기용)
       - multipart(file) 또는 application/json {mediaId|path}
       - pillow-heif → macOS sips → ffmpeg 순서로 변환해 image/jpeg 로 돌려준다
  POST /preview/proxy               프리뷰용 저해상 사본(프록시) — application/json {mediaId, height}
       - 짧은 변 360/540/720px H.264 · 0.5초 키프레임 · 캐시 재사용. 렌더는 언제나 원본을 쓴다.
  POST /ai/chat                     내장 AI 편집 채팅용 LLM 프록시
       - { provider, baseUrl, apiKey, model, messages, system }
       - apiKey 는 로그·디스크에 남기지 않는다
  POST /mcp                         MCP(JSON-RPC 2.0) — 원격 AI 클라이언트 연결
  GET  /suno/status                 Suno MCP 연결 상태(로그인·만료·스코프)
  POST /suno/auth/start             Suno OAuth PKCE 로그인 URL 발급
  GET  /suno/auth/callback          Suno OAuth 콜백 → 토큰 교환 후 팝업 종료
  POST /suno/auth/logout            Suno 연결 해제(토큰 폐기 + 로컬 삭제)
  GET  /suno/tools                  Suno MCP 도구 목록(tools/list)
  POST /suno/generate               곡 생성 요청 → 클립 id 반환 (웹앱이 폴링)
  GET  /suno/generate?ids=a,b       생성 상태/오디오 URL 확인
  POST /suno/fetch                  완성된 Suno 오디오를 로컬 캐시로 내려받기
  GET  /suno/audio/<id>             캐시된 Suno 오디오 스트리밍
  GET  /render?job=<id>             진행률/결과 상태
  GET  /render?job=<id>&download=1  완성된 MP4 다운로드
  GET  /                            사용 안내

사용 예
  python3 server.py
  python3 server.py --port 5000 --cache-dir ~/.cache/xynx-media
  python3 server.py --host 0.0.0.0 --auth-token $XYNX_TOKEN --media-dir ~/Videos

터널 노출(Cloudflare Tunnel · Tailscale Funnel)
  --auth-token <TOKEN> 또는 XYNX_AUTH_TOKEN 이 있으면 /health·정적 편집기·Suno 콜백을
  제외한 모든 엔드포인트가 `Authorization: Bearer <TOKEN>` 또는 `X-Xynx-Token: <TOKEN>`
  을 요구한다 (hmac.compare_digest). 토큰이 없으면 지금까지와 똑같이 동작한다.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from mcp_server import handle_payload as mcp_handle_payload  # noqa: E402
from mcp_server import SERVICE as MCP_SERVICE  # noqa: E402
import suno_mcp  # noqa: E402  — Suno MCP(OAuth PKCE + Streamable HTTP) 클라이언트
import media_dir as MediaDir  # noqa: E402  — --media-dir 허용 폴더 조회
from mcp_server import TOOLS as MCP_TOOLS, VERSION as MCP_VERSION  # noqa: E402
import ai as AI  # noqa: E402  (배경 제거 · 자동 자막)
import proxy as Proxy  # noqa: E402  (v69 — 프리뷰용 저해상 사본)
from render import (  # noqa: E402
    ASPECTS,
    AUDIO_FORMATS,
    DEFAULT_ASPECT,
    DEFAULT_MIN_SILENCE,
    DEFAULT_NOISE_DB,
    DEFAULT_PAD,
    HEIC_EXTENSIONS,
    HEIC_MIME,
    RenderError,
    detect_font,
    extract_audio,
    ffmpeg_version,
    find_ffmpeg,
    find_ffprobe,
    find_font_file,
    heic_engines,
    heic_to_jpeg,
    is_heic_path,
    probe_media as R_probe,
    render,
    sdr_chain,
    silencedetect_support,
    detect_silence,
    subtitle_filter_support,
)

SERVICE = "xynx-editor-renderer"
VERSION = "1.10.0"
HOST_DEFAULT = "127.0.0.1"
PORT_DEFAULT = 4789

# 웹 편집기 정적 파일 (엔진과 같은 오리진에서 열기 위한 /app/ 경로)
WEB_DIR = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "web"))
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
}
MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024   # 8GB
MAX_JSON_BYTES = 16 * 1024 * 1024
MAX_MCP_BYTES = 8 * 1024 * 1024
MAX_AI_BYTES = 512 * 1024 * 1024            # /auto-captions · /remove-bg 업로드 상한
MAX_PREVIEW_BYTES = 64 * 1024 * 1024        # /preview/heic 업로드 상한
MAX_AI_CHAT_BYTES = 512 * 1024              # /ai/chat 요청 상한 (대화 몇 턴 + 시스템 프롬프트)
AI_CHAT_TIMEOUT = 60.0                      # LLM 응답 대기(초)
JOB_TTL_SECONDS = 60 * 60
CHUNK_MAX_BYTES = 64 * 1024 * 1024          # 청크 한 개 상한

# ---------------------------------------------------------------------------
# MCP 접근 보호 (네트워크에 노출해도 인증 없이 편집 권한이 열리지 않게)
#   · XYNX_MCP_TOKEN 이 있으면 Authorization: Bearer <토큰> 을 요구한다
#   · 토큰이 없으면 루프백(127.0.0.1·::1) 요청만 허용한다
#   · Host / Origin 이 허용 목록 밖이면 거부한다 (DNS 리바인딩·교차 사이트 호출 차단)
#   · 허용 호스트·오리진은 XYNX_ALLOWED_HOSTS · XYNX_ALLOWED_ORIGINS (쉼표 구분)로 넓힌다
# ---------------------------------------------------------------------------

def _env_list(name: str) -> list[str]:
    raw = os.environ.get(name) or ""
    return [item.strip().lower() for item in raw.split(",") if item.strip()]


def mcp_token() -> str:
    return (os.environ.get("XYNX_MCP_TOKEN") or "").strip()


# ---------------------------------------------------------------------------
# 터널용 인증 토큰 (--auth-token · XYNX_AUTH_TOKEN)
#   · 토큰이 있으면 공개 경로(/health·정적 편집기·Suno 콜백)를 뺀 모든 엔드포인트가
#     Authorization: Bearer <토큰> 또는 X-Xynx-Token: <토큰> 을 요구한다.
#   · 토큰이 없으면 지금까지처럼 그대로 동작한다 (로컬 단독 실행 100% 호환).
#   · 값 비교는 hmac.compare_digest 로 한다 (길이·문자 비교 타이밍 차이 제거).
# ---------------------------------------------------------------------------

# 로그인 없이 열려야 하는 경로: 브라우저가 헤더를 붙일 수 없는 것들
PUBLIC_PATHS = frozenset({
    "/", "/index.html",
    "/health", "/api/health",
    "/app", "/app/",
    "/js/engine-config.js", "/app/js/engine-config.js", "/web/js/engine-config.js",
    "/favicon.ico",
    # Suno OAuth 콜백 — Suno 가 브라우저를 이 주소로 되돌려 보낸다 (헤더를 못 붙임).
    #   일회용 state(PKCE)로만 통과하므로 토큰 없이 열어도 안전하다.
    "/suno/auth/callback",
})
PUBLIC_PREFIXES = ("/app/",)


def auth_token() -> str:
    """지정된 액세스 토큰 (CLI --auth-token > STATE > XYNX_AUTH_TOKEN)."""
    return (STATE.get("authToken") or os.environ.get("XYNX_AUTH_TOKEN") or "").strip()


def auth_required() -> bool:
    return bool(auth_token())


def token_matches(given: str, expected: str) -> bool:
    if not expected:
        return False
    try:
        return hmac.compare_digest(str(given or "").encode("utf-8"), expected.encode("utf-8"))
    except (TypeError, ValueError):
        return False


def request_token(headers) -> str:
    """요청 헤더의 토큰 — Authorization: Bearer 또는 X-Xynx-Token."""
    auth = str(headers.get("Authorization") or "").strip()
    if auth.lower().startswith("bearer "):
        given = auth[7:].strip()
        if given:
            return given
    return str(headers.get("X-Xynx-Token") or "").strip()


def request_authorized(headers) -> bool:
    """토큰이 없거나, 설정된 토큰과 일치하면 True."""
    expected = auth_token()
    if not expected:
        return True
    given = request_token(headers)
    if token_matches(given, expected):
        return True
    return bool(mcp_token()) and token_matches(given, mcp_token())


def is_public_path(path: str) -> bool:
    p = str(path or "")
    if p in PUBLIC_PATHS:
        return True
    return any(p.startswith(prefix) for prefix in PUBLIC_PREFIXES)


def auth_error(headers) -> tuple[int, str] | None:
    """일반 엔드포인트의 인증 검사 — 거부면 (status, message), 통과면 None."""
    if request_authorized(headers):
        return None
    return (401, "인증 토큰이 필요합니다 — Authorization: Bearer <토큰> 또는 X-Xynx-Token 헤더로 보내세요.")


def client_is_loopback(addr: str) -> bool:
    try:
        ip = ipaddress.ip_address(str(addr or "").split("%")[0])
    except ValueError:
        return False
    if ip.is_loopback:
        return True
    mapped = getattr(ip, "ipv4_mapped", None)
    return bool(mapped and mapped.is_loopback)


def host_is_allowed(host_header: str) -> bool:
    """Host 헤더가 루프백·로컬 이름 또는 명시 허용 목록인지."""
    host = str(host_header or "").strip().lower()
    if not host:
        return False
    if host.startswith("["):
        name = host[: host.find("]") + 1].strip("[]")
    else:
        name = host.split(":")[0]
    if name in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
        return True
    if name in ("host.docker.internal", "gateway.docker.internal"):
        return True
    return name in _env_list("XYNX_ALLOWED_HOSTS")


def origin_is_allowed(origin: str) -> bool:
    """Origin 헤더 — 없으면(비브라우저 클라이언트) 통과, 있으면 목록/루프백/동일 호스트만."""
    raw = str(origin or "").strip().lower()
    if not raw or raw == "null":
        return not raw
    parsed = urlparse(raw)
    name = (parsed.hostname or "").lower()
    if name in ("localhost", "127.0.0.1", "::1"):
        return True
    allowed = _env_list("XYNX_ALLOWED_ORIGINS")
    if raw in allowed or (name and name in allowed):
        return True
    return name in _env_list("XYNX_ALLOWED_HOSTS")


# ---------------------------------------------------------------------------
# 일반 엔드포인트의 Origin 가드 (교차 사이트 렌더·다운로드 차단)
#   토큰이 없는 엔진(맥 서비스 기본값)은 127.0.0.1 에 떠 있기만 하면 사용자가 연
#   아무 웹페이지가 fetch 로 /render · /upload · /suno · /auto-captions 를 부를 수 있었다.
#   Origin 헤더를 보내는 브라우저 요청은 아래 오리진만 통과시킨다.
#     · 루프백 오리진 (엔진의 /app/, node server.js 개발 서버, wrangler pages dev)
#     · 배포된 편집기 오리진 (EDITOR_ORIGINS — GitHub Pages)
#     · XYNX_ALLOWED_ORIGINS · XYNX_ALLOWED_HOSTS 로 지정한 오리진
#   Origin 이 없는 요청(curl·스크립트)은 그대로 통과하고, 토큰이 켜져 있으면 토큰이 관문이다.
# ---------------------------------------------------------------------------

# 이 저장소의 편집기가 배포되는 오리진 (https://kyuperduper.github.io/XynxWebEditor/web/)
EDITOR_ORIGINS = frozenset({"https://kyuperduper.github.io"})


def editor_origin_allowed(origin) -> bool:
    """일반 엔드포인트·CORS 용 Origin 검사 — 없으면 통과, 'null'·외부 사이트는 거부."""
    raw = str(origin or "").strip().lower().rstrip("/")
    if not raw:
        return True
    if raw == "null":
        return False
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return False
    if raw in EDITOR_ORIGINS:
        return True
    return origin_is_allowed(raw)


def cors_origin_allowed(origin) -> bool:
    """CORS 응답에 Origin 을 돌려줘도 되는지.
    토큰이 켜진 엔진은 토큰이 관문이라(외부 사이트는 토큰을 모른다) 기존처럼 어떤 오리진이든 허용한다."""
    if auth_required():
        return str(origin or "").strip().lower() != "null"
    return editor_origin_allowed(origin)


def origin_error(headers) -> tuple[int, str] | None:
    """일반 엔드포인트의 Origin 검사 — 거부면 (status, message), 통과면 None."""
    if auth_required() and request_authorized(headers):
        return None          # 맞는 토큰을 가진 요청 (터널 편집기 등)
    if editor_origin_allowed(headers.get("Origin")):
        return None
    return (403, "허용되지 않은 Origin 입니다 — 다른 사이트에서는 이 엔진을 부를 수 없습니다. "
                 "편집기 주소를 XYNX_ALLOWED_ORIGINS 로 허용하거나 --auth-token 을 쓰세요.")


def mcp_auth_error(headers, remote_addr: str) -> tuple[int, str] | None:
    """MCP 요청을 거부해야 하면 (status, message), 통과면 None."""
    # 토큰(터널용 액세스 토큰 또는 XYNX_MCP_TOKEN)이 설정돼 있으면 토큰이 1차 관문이다.
    #   맞는 토큰을 가진 요청은 Host/Origin 검사 없이 통과한다 — Cloudflare Tunnel 같은
    #   임의 호스트 이름으로 들어와도 --auth-token 하나로 쓸 수 있게 하기 위해서다.
    #   (토큰을 모르는 DNS 리바인딩 요청은 여기서 401 로 끝난다)
    general = auth_token()
    token = mcp_token()
    if general or token:
        given = request_token(headers)
        if token_matches(given, general) or token_matches(given, token):
            return None
        return (401, "MCP 인증이 필요합니다 — Authorization: Bearer <토큰> 또는 X-Xynx-Token 헤더로 보내세요.")
    if not host_is_allowed(headers.get("Host")):
        return (403, "허용되지 않은 Host 입니다 — XYNX_ALLOWED_HOSTS 로 허용할 호스트를 지정하세요.")
    if not origin_is_allowed(headers.get("Origin")):
        return (403, "허용되지 않은 Origin 입니다 — XYNX_ALLOWED_ORIGINS 로 허용할 오리진을 지정하세요.")
    if not client_is_loopback(remote_addr):
        return (403, "원격 MCP 접근은 XYNX_MCP_TOKEN 을 설정해야 합니다 (미설정 시 루프백만 허용).")
    return None


# ---------------------------------------------------------------------------
# AI 편집 채팅 프록시 (POST /ai/chat)
#   브라우저는 Anthropic 처럼 CORS 를 막는 API 를 직접 부를 수 없다. 편집기가
#   { provider, baseUrl, apiKey, model, messages, system } 을 보내면 엔진이 대신
#   호출해 { ok, reply, ... } 로 돌려준다.
#     · apiKey 는 요청 본문에서만 쓰고 로그·디스크·응답에 남기지 않는다.
#     · Host/Origin/토큰 가드(mcp_auth_error)를 그대로 적용한다.
#     · baseUrl 은 http/https 만, 자격 증명이 들어간 URL·클라우드 메타데이터 주소는 거부한다.
#     · 리다이렉트는 따라가지 않는다(SSRF 피벗 방지).
# ---------------------------------------------------------------------------

AI_CHAT_PROVIDERS = {
    "openai": {"endpoint": "https://api.openai.com/v1/chat/completions"},
    "anthropic": {"endpoint": "https://api.anthropic.com/v1/messages", "version": "2023-06-01"},
    "custom": {},
}
AI_CHAT_BLOCKED_HOSTS = {
    "metadata", "metadata.google.internal", "instance-data",
    "metadata.azure.com", "100.100.100.200",
}


def ai_chat_endpoint(provider: str, base_url: str = "") -> str:
    """제공자 · 커스텀 주소 → 실제로 부를 채팅 완성 엔드포인트. 없으면 ""."""
    provider = str(provider or "openai").strip().lower()
    preset = AI_CHAT_PROVIDERS.get(provider)
    if preset is None:
        return ""
    if provider != "custom":
        return preset["endpoint"]
    base = str(base_url or "").strip().rstrip("/")
    if not base:
        return ""
    if base.endswith("/chat/completions"):
        return base
    if re.search(r"/v\d+$", base):
        return base + "/chat/completions"
    return base + "/v1/chat/completions"


def ai_chat_target_error(url: str) -> str:
    """AI 서버 주소 검사 — 문제가 있으면 이유, 괜찮으면 ""."""
    if not url:
        return "AI 서버 주소가 비었습니다."
    try:
        parsed = urlparse(url)
        port = parsed.port
    except ValueError:
        return "AI 서버 주소의 호스트와 포트를 확인하세요."
    if port == 0:
        return "AI 서버 주소의 포트를 확인하세요."
    if parsed.scheme not in ("http", "https"):
        return "AI 서버 주소는 http 또는 https 여야 합니다."
    if parsed.username or parsed.password:
        return "AI 서버 주소에 사용자·비밀번호를 넣을 수 없습니다."
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        return "AI 서버 주소에 호스트가 없습니다."
    if host in AI_CHAT_BLOCKED_HOSTS:
        return f"{host} 는 클라우드 메타데이터 주소라 부를 수 없습니다."
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return ""          # 이름은 urllib 이 DNS 로 푼다
    ip = getattr(ip, "ipv4_mapped", None) or ip
    if str(ip) in AI_CHAT_BLOCKED_HOSTS or ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved:
        return f"{host} 는 링크로컬·예약 주소라 부를 수 없습니다."
    return ""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """리다이렉트를 따라가지 않는다 — 다른 호스트로 넘겨 SSRF 피벗하는 것을 막는다."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401,ANN001
        return None


def ai_http_json(url: str, headers: dict, payload: dict | None = None,
                 timeout: float = AI_CHAT_TIMEOUT) -> tuple[int, dict]:
    """AI 제공자에 JSON GET 또는 POST를 보내고 상태와 본문을 반환한다."""
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, headers=headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    limit = 4 * 1024 * 1024
    status = 0
    raw = b""
    try:
        with opener.open(req, timeout=timeout) as res:
            status = int(getattr(res, "status", 200) or 200)
            raw = res.read(limit + 1)
    except urllib.error.HTTPError as exc:
        status = int(exc.code or 0)
        try:
            raw = exc.read(1500)
        except Exception:  # noqa: BLE001
            raw = b""
    except (urllib.error.URLError, OSError, ValueError) as exc:
        reason = getattr(exc, "reason", exc)
        raise RenderError(f"AI 서버에 연결하지 못했습니다: {reason}") from exc
    if len(raw) > limit:
        raise RenderError("AI 서버 응답이 너무 큽니다.")
    try:
        body = json.loads(raw.decode("utf-8")) if raw else {}
    except (ValueError, UnicodeDecodeError):
        body = {"raw": raw[:1500].decode("utf-8", "replace")}
    if not isinstance(body, dict):
        body = {"raw": body}
    return status, body


def ai_reply_text(provider: str, body: dict) -> str:
    """제공자 응답 → 평문 답변(JSON 액션이 들어 있는 문자열)."""
    if provider == "anthropic":
        parts = body.get("content") if isinstance(body.get("content"), list) else []
        text = "\n".join(str(p.get("text") or "") for p in parts
                          if isinstance(p, dict) and p.get("type") == "text").strip()
        if text:
            return text
        if body.get("completion"):
            return str(body["completion"])
    choices = body.get("choices") if isinstance(body.get("choices"), list) else []
    if choices:
        first = choices[0] if isinstance(choices[0], dict) else {}
        message = first.get("message") if isinstance(first.get("message"), dict) else {}
        if isinstance(message.get("content"), str):
            return message["content"]
        if isinstance(first.get("text"), str):
            return first["text"]
    if isinstance(body.get("reply"), str):
        return body["reply"]
    return ""


def ai_upstream_error(provider: str, status: int, body: dict) -> str:
    """업스트림 오류 → 사람이 읽을 한 줄 (키·헤더는 절대 넣지 않는다)."""
    detail = ""
    err = body.get("error")
    if isinstance(err, dict):
        detail = str(err.get("message") or err.get("type") or "")
    elif isinstance(err, str):
        detail = err
    if not detail:
        detail = str(body.get("message") or body.get("raw") or "")[:300]
    name = {"openai": "OpenAI", "anthropic": "Anthropic"}.get(provider, "AI 서버")
    return f"{name} 응답 {status}" + (f" — {detail}" if detail else "")


STATE = {
    "ffmpeg": None,
    "ffmpeg_version": "unknown",
    "ffprobe": None,
    "font_family": "sans-serif",
    "font_file": None,
    "started_at": time.time(),
    "renders": 0,
    "extracts": 0,
    "uploads": 0,
    "uploadBytes": 0,
    "uploadHits": 0,
    "lastUpload": None,
    "cacheDir": "",
    "cacheCount": 0,
    "authToken": "",        # 터널용 액세스 토큰 (--auth-token · XYNX_AUTH_TOKEN)
    "mediaDir": "",          # 지정 미디어 폴더 (--media-dir · XYNX_MEDIA_DIR)
}
JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()
RENDER_SLOTS = threading.Semaphore(2)

# ---------------------------------------------------------------------------
# 미디어 캐시 (Cyberduck 식 청크 업로드)
# ---------------------------------------------------------------------------

CACHE_LOCK = threading.RLock()
CACHE_INDEX: dict[str, dict] = {}
PARTS: dict[str, set[int]] = {}


def init_cache(cache_dir: str) -> None:
    """캐시 폴더를 준비한다. 쓸 수 없으면 홈/임시 폴더로 자동 폴백."""
    global CACHE_INDEX
    candidates = [cache_dir,
                  os.path.join(os.path.expanduser("~"), ".cache", "xynx-editor"),
                  os.path.join(tempfile.gettempdir(), "xynx-editor-cache")]
    chosen = None
    for cand in candidates:
        try:
            os.makedirs(cand, exist_ok=True)
            probe = os.path.join(cand, ".write-test")
            with open(probe, "w") as fh:
                fh.write("ok")
            os.remove(probe)
            chosen = cand
            break
        except OSError:
            continue
    if not chosen:
        raise RenderError("미디어 캐시 폴더를 만들 수 없습니다. --cache-dir 로 쓰기 가능한 경로를 지정하세요.")
    os.makedirs(os.path.join(chosen, "parts"), exist_ok=True)
    os.makedirs(os.path.join(chosen, "media"), exist_ok=True)
    STATE["cacheDir"] = chosen
    index_path = os.path.join(chosen, "index.json")
    try:
        with open(index_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            CACHE_INDEX = data
    except (OSError, json.JSONDecodeError):
        CACHE_INDEX = {}
    # 사라진 파일 정리
    for key in list(CACHE_INDEX.keys()):
        entry = CACHE_INDEX[key]
        if not entry.get("path") or not os.path.isfile(entry["path"]):
            CACHE_INDEX.pop(key, None)
    STATE["cacheCount"] = len(CACHE_INDEX)


def _save_index() -> None:
    path = os.path.join(STATE["cacheDir"], "index.json")
    tmp = path + ".tmp"
    try:
        makedirs = os.path.dirname(path)
        if makedirs:
            os.makedirs(makedirs, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(CACHE_INDEX, fh, ensure_ascii=False)
        os.replace(tmp, path)
        STATE["cacheCount"] = len(CACHE_INDEX)
    except OSError:
        traceback.print_exc()


def _key_id(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]


def _media_id(key: str) -> str:
    return "up_" + hashlib.sha1(key.encode("utf-8")).hexdigest()[:12]


def _safe_name(name: str) -> str:
    base = os.path.basename(name or "media.bin")
    return re.sub(r"[^\w.\-가-힣]+", "_", base)[:80] or "media.bin"


# ---------------------------------------------------------------------------
# HEIC/HEIF 미리보기 요청 검사
#   변환기(pillow-heif → macos sips → ffmpeg)는 render.py 가 갖고 있다 —
#   편집기 미리보기와 렌더 입력 준비가 같은 변환을 쓰도록 한 곳에 두었다.
# ---------------------------------------------------------------------------

HEIC_JPEG_QUALITY = 90


def heic_looks_like(src: str) -> bool:
    """확장자 또는 파일 앞부분(ftyp 박스)으로 HEIC/HEIF 인지 확인한다.
    업로드된 임시 파일은 이름이 _body.bin 처럼 바뀔 수 있어 내용도 본다."""
    try:
        with open(src, "rb") as fh:
            head = fh.read(64)
    except OSError:
        return False
    if b"ftyp" not in head[:32]:
        return is_heic_path(src)
    return any(brand in head for brand in (b"heic", b"heix", b"hevc", b"heim", b"heis",
                                           b"hevm", b"hevs", b"mif1", b"msf1", b"mif2"))


# ---------------------------------------------------------------------------
# 미디어 경로 제한
#   /render 의 videoPath·bgmPath 처럼 '서버 파일 경로'를 직접 받는 자리는
#   그대로 두면 /etc/passwd 같은 임의 파일을 렌더·추출 파이프라인에 넣을 수 있다.
#   업로드 캐시·작업 폴더·XYNX_MEDIA_ROOT 안의 '미디어 확장자'만 허용한다.
#   (..·심볼릭 링크로 빠져나가는 경로는 realpath 로 막는다)
# ---------------------------------------------------------------------------

MEDIA_EXTENSIONS = {
    ".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi", ".mts", ".m2ts", ".ts",
    ".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".oga", ".opus",
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".heic", ".heif",
    ".tif", ".tiff",
}
DENIED_MEDIA_SEGMENTS = {".ssh", ".aws", ".gnupg", ".kube", ".docker", ".password-store",
                         ".config", ".mozilla", ".gnome", ".git", ".npmrc"}


def media_roots() -> list[str]:
    """미디어로 열 수 있는 폴더 목록 (realpath)."""
    roots: list[str] = []
    cache_dir = str(STATE.get("cacheDir") or "")
    if cache_dir:
        try:
            roots.append(os.path.realpath(cache_dir))
        except OSError:
            pass
    raw = (os.environ.get("XYNX_MEDIA_ROOT") or "").strip()
    if raw:
        # 쉼표/세미콜론 구분 — Windows 드라이브 문자(C:\...)의 ":" 를 쪼개지 않는다
        for item in re.split(r"[,;\n]+", raw):
            item = item.strip()
            if not item:
                continue
            try:
                roots.append(os.path.realpath(os.path.abspath(os.path.expanduser(item))))
            except OSError:
                continue
        return roots
    for cand in (os.getcwd(), os.path.dirname(os.path.abspath(__file__)),
                 os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                 os.path.expanduser("~"), tempfile.gettempdir()):
        try:
            roots.append(os.path.realpath(cand))
        except OSError:
            continue
    return roots


def guard_media_path(path: str, field: str = "path") -> str:
    """서버 파일 경로를 검사해 절대 경로를 돌려준다 (허용 밖이면 RenderError)."""
    full = os.path.abspath(os.path.expanduser(str(path or "")))
    if not full:
        raise RenderError(f"{field} 가 비었습니다.")
    ext = os.path.splitext(full)[1].lower()
    if ext not in MEDIA_EXTENSIONS:
        raise RenderError(f"{field} 는 미디어 파일이어야 합니다 (받은 경로: {full}) — "
                          "media 업로드(mediaId)를 쓰거나 미디어 확장자 경로를 지정하세요.")
    real = os.path.realpath(full)
    for part in real.split(os.sep):
        if part.lower() in DENIED_MEDIA_SEGMENTS:
            raise RenderError(f"{field} 는 자격 증명·설정 폴더 안의 파일을 열 수 없습니다: {real}")
    roots = media_roots()
    for root in roots:
        if real == root or real.startswith(root.rstrip(os.sep) + os.sep):
            return full
    shown = ", ".join(roots[:4]) or "(없음)"
    raise RenderError(f"{field} 가 허용된 미디어 폴더 밖입니다: {real} — 허용: {shown} … "
                      "다른 폴더를 쓰려면 XYNX_MEDIA_ROOT 로 지정하세요.")


# ---------------------------------------------------------------------------
# 렌더 요청의 fontDir · fontFile 제한
#   fontDir 은 ffmpeg 필터 문자열(fontsdir=…)에 들어가고 fontFile 은 작업 폴더로 복사된다.
#   요청이 아무 경로나 넣지 못하도록 폰트 폴더 안의 폰트만 받는다.
#   추가 폴더는 XYNX_FONT_ROOT (쉼표/세미콜론 구분).
# ---------------------------------------------------------------------------

FONT_EXTENSIONS = (".ttf", ".otf", ".ttc")
_FILTER_SPECIAL = re.compile(r"[:,;\[\]'\\=\r\n]")


def font_roots() -> list[str]:
    here = os.path.dirname(os.path.abspath(__file__))
    cands = [os.path.join(here, "fonts"),
             os.path.join(os.path.dirname(here), "web", "fonts"),
             "/System/Library/Fonts", "/Library/Fonts", os.path.expanduser("~/Library/Fonts"),
             "/usr/share/fonts", "/usr/local/share/fonts", os.path.expanduser("~/.fonts"),
             os.path.expanduser("~/.local/share/fonts"), "C:\\Windows\\Fonts"]
    if STATE.get("font_file"):
        cands.append(os.path.dirname(str(STATE["font_file"])))
    raw = (os.environ.get("XYNX_FONT_ROOT") or "").strip()
    if raw:
        cands.extend(item.strip() for item in re.split(r"[,;\n]+", raw) if item.strip())
    roots: list[str] = []
    for cand in cands:
        try:
            real = os.path.realpath(os.path.abspath(os.path.expanduser(cand)))
        except OSError:
            continue
        if real not in roots:
            roots.append(real)
    return roots


def _inside_font_roots(real: str) -> bool:
    for root in font_roots():
        if real == root or real.startswith(root.rstrip(os.sep) + os.sep):
            return True
    return False


def guard_font_query(font_dir: str | None, font_file: str | None) -> tuple[str | None, str | None]:
    """렌더 요청의 fontDir/fontFile 을 검사한다 (허용 밖이면 RenderError → 400)."""
    out_dir = None
    out_file = None
    if font_dir:
        real = os.path.realpath(os.path.abspath(os.path.expanduser(str(font_dir))))
        if _FILTER_SPECIAL.search(re.sub(r"^[A-Za-z]:", "", real)):   # Windows 드라이브 문자(C:)는 허용
            raise RenderError("fontDir 에 쓸 수 없는 문자가 있습니다 (: , ; [ ] ' = \\).")
        if not os.path.isdir(real) or not _inside_font_roots(real):
            raise RenderError("fontDir 는 폰트 폴더 안이어야 합니다 — 다른 폴더는 XYNX_FONT_ROOT 로 지정하세요.")
        out_dir = real
    if font_file:
        real = os.path.realpath(os.path.abspath(os.path.expanduser(str(font_file))))
        if os.path.splitext(real)[1].lower() not in FONT_EXTENSIONS:
            raise RenderError("fontFile 은 .ttf · .otf · .ttc 폰트 파일이어야 합니다.")
        if not os.path.isfile(real) or not _inside_font_roots(real):
            raise RenderError("fontFile 은 폰트 폴더 안의 파일이어야 합니다 — 다른 폴더는 XYNX_FONT_ROOT 로 지정하세요.")
        out_file = real
    return out_dir, out_file


def cache_lookup(key: str) -> dict | None:
    with CACHE_LOCK:
        entry = CACHE_INDEX.get(key)
        if not entry:
            return None
        if not entry.get("path") or not os.path.isfile(entry["path"]):
            CACHE_INDEX.pop(key, None)
            _save_index()
            return None
        return dict(entry)


def cache_by_media_id(media_id: str) -> dict | None:
    with CACHE_LOCK:
        for entry in CACHE_INDEX.values():
            if entry.get("mediaId") == media_id and os.path.isfile(entry.get("path") or ""):
                entry["used"] = time.time()   # 오래 안 쓴 것부터 지우는 기준 (저장은 다음 색인 갱신 때)
                return dict(entry)
    return None


# 업로드 캐시 상한 (M1)
#   · 조각 폴더는 (키, 조각 수, 파일 크기)로 나눈다 — 조각 크기가 달라진 업로드가
#     예전 조각과 섞여 엉뚱한 파일로 조립되지 않게 한다.
#   · 조립에 실패하면(크기·내용 해시가 다르면) 조각을 지워 다음 업로드가 처음부터 다시 받게 한다.
#   · 오래 방치된 미완성 조각은 지우고, 완성본은 전체 크기 상한을 넘으면 오래 안 쓴 것부터 지운다.
PART_MAX_AGE_SEC = float(os.environ.get("XYNX_PART_MAX_AGE_SEC") or 24 * 3600)
CACHE_MAX_BYTES = int(float(os.environ.get("XYNX_CACHE_MAX_BYTES") or 20 * 1024 ** 3))
CACHE_EVICT_GRACE_SEC = 15 * 60    # 막 쓰인 미디어는 렌더 중일 수 있어 지우지 않는다
_LAST_PART_SWEEP = [0.0]


def _part_id(key: str, total: int, size: int) -> str:
    return _key_id(f"{key}|{int(total)}|{int(size)}")


def _part_dir(key: str, total: int, size: int) -> str:
    return os.path.join(STATE["cacheDir"], "parts", _part_id(key, total, size))


def _write_part(key: str, total: int, size: int, index: int, data_path: str) -> bool:
    """청크 하나를 저장한다. 조립은 바깥에서 (락을 잡고) 한다."""
    part_dir = _part_dir(key, total, size)
    os.makedirs(part_dir, exist_ok=True)
    part_path = os.path.join(part_dir, f"{index:05d}.part")
    tmp = part_path + ".tmp"
    shutil.move(data_path, tmp)
    os.replace(tmp, part_path)
    with CACHE_LOCK:
        PARTS.setdefault(_part_id(key, total, size), set()).add(index)
    return True


def _existing_parts(key: str, total: int, size: int) -> set[int]:
    d = _part_dir(key, total, size)
    found: set[int] = set()
    if not os.path.isdir(d):
        return found
    for name in os.listdir(d):
        if name.endswith(".part"):
            try:
                idx = int(name.split(".")[0])
            except ValueError:
                continue
            if 0 <= idx < total:
                found.add(idx)
    return found


def _drop_parts(key: str, total: int, size: int) -> None:
    shutil.rmtree(_part_dir(key, total, size), ignore_errors=True)
    PARTS.pop(_part_id(key, total, size), None)


def _file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def sweep_stale_parts(now: float | None = None, force: bool = False) -> int:
    """PART_MAX_AGE_SEC 동안 새 조각이 오지 않은 미완성 업로드 폴더를 지운다."""
    now = time.time() if now is None else now
    if not force and now - _LAST_PART_SWEEP[0] < 600:
        return 0
    _LAST_PART_SWEEP[0] = now
    root = os.path.join(STATE["cacheDir"], "parts")
    removed = 0
    if not os.path.isdir(root):
        return 0
    with CACHE_LOCK:
        for name in os.listdir(root):
            d = os.path.join(root, name)
            if not os.path.isdir(d):
                continue
            try:
                newest = max([os.path.getmtime(d)] +
                             [os.path.getmtime(os.path.join(d, f)) for f in os.listdir(d)])
            except OSError:
                continue
            if now - newest > PART_MAX_AGE_SEC:
                shutil.rmtree(d, ignore_errors=True)
                PARTS.pop(name, None)
                removed += 1
    return removed


def enforce_cache_limit(keep_key: str = "", now: float | None = None) -> int:
    """완성된 미디어 합계가 CACHE_MAX_BYTES 를 넘으면 오래 안 쓴 것부터 지운다."""
    now = time.time() if now is None else now
    removed = 0
    with CACHE_LOCK:
        total = sum(int(e.get("size") or 0) for e in CACHE_INDEX.values())
        if total <= CACHE_MAX_BYTES:
            return 0
        order = sorted(CACHE_INDEX.items(),
                       key=lambda kv: float(kv[1].get("used") or kv[1].get("created") or 0))
        for key, entry in order:
            if total <= CACHE_MAX_BYTES:
                break
            if key == keep_key:
                continue
            if now - float(entry.get("used") or entry.get("created") or 0) < CACHE_EVICT_GRACE_SEC:
                continue
            try:
                if entry.get("path") and os.path.isfile(entry["path"]):
                    os.remove(entry["path"])
            except OSError:
                continue
            CACHE_INDEX.pop(key, None)
            total -= int(entry.get("size") or 0)
            removed += 1
        if removed:
            _save_index()
    return removed


def assemble_if_ready(key: str, total: int, expected_size: int, name: str) -> dict | None:
    """모든 조각이 모였으면 하나의 파일로 조립하고 색인에 등록한다.
    크기나 (sha256: 키라면) 내용 해시가 맞지 않으면 조각을 지우고 RenderError."""
    with CACHE_LOCK:
        existing = cache_lookup(key)
        if existing:
            return existing
        have = _existing_parts(key, total, expected_size)
        if len(have) < total:
            return None
        d = _part_dir(key, total, expected_size)
        media_id = _media_id(key)
        target = os.path.join(STATE["cacheDir"], "media", f"{media_id}_{_safe_name(name)}")
        tmp = target + ".assembling"
        written = 0
        try:
            with open(tmp, "wb") as out:
                for i in range(total):
                    part = os.path.join(d, f"{i:05d}.part")
                    if not os.path.isfile(part):
                        raise RenderError(f"청크 {i} 가 없습니다.")
                    with open(part, "rb") as fh:
                        shutil.copyfileobj(fh, out, length=1024 * 1024)
                    written += os.path.getsize(part)
            if expected_size and written != expected_size:
                raise RenderError(f"조립된 크기가 다릅니다 ({written} != {expected_size}). "
                                  "받은 조각을 지웠으니 다시 올려 주세요.")
            if key.startswith("sha256:"):
                want = key[len("sha256:"):].strip().lower()
                got = _file_sha256(tmp)
                if want and got != want:
                    raise RenderError("조립된 파일의 내용 해시가 업로드 키와 다릅니다. "
                                      "받은 조각을 지웠으니 다시 올려 주세요.")
            os.replace(tmp, target)
        except Exception:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
            # 잘못 섞인 조각을 남겨 두면 이어올리기가 같은 실패를 되풀이한다
            _drop_parts(key, total, expected_size)
            raise
        now = time.time()
        entry = {
            "mediaId": media_id,
            "path": target,
            "name": _safe_name(name),
            "size": written,
            "total": total,
            "created": now,
            "used": now,
        }
        CACHE_INDEX[key] = entry
        _save_index()
        _drop_parts(key, total, expected_size)
    enforce_cache_limit(keep_key=key)
    return entry


def resolve_uploads(project: dict, media_map: dict) -> tuple[list[str], str | None, dict, dict]:
    """project.clips 순서대로 업로드된 파일 경로 + BGM + PIP + v3 트랙 아이템 경로를 찾는다."""
    clips = project.get("clips") or []
    paths: list[str] = []
    for i, clip in enumerate(clips):
        # v63 — 모션 카드는 업로드할 원본이 없다. 자리만 '' 로 남겨 클립 순서를 지킨다.
        if str((clip or {}).get("kind") or "") == "motion":
            paths.append("")
            continue
        mid = str((clip or {}).get("mediaId") or "")
        up_id = media_map.get(mid) or media_map.get(str(i)) or mid
        entry = cache_by_media_id(str(up_id)) if up_id else None
        if not entry:
            raise RenderError(f"클립 {i + 1} 의 업로드된 미디어를 찾을 수 없습니다 ({mid or 'mediaId 없음'}).")
        paths.append(entry["path"])
    bgm_id = str(media_map.get("__bgm__") or "")
    bgm_entry = cache_by_media_id(bgm_id) if bgm_id else None
    pip_paths: dict[str, str] = {}
    for pip in project.get("pips") or []:
        if not isinstance(pip, dict):
            continue
        mid = str(pip.get("mediaId") or "")
        if not mid:
            continue
        up_id = media_map.get(mid) or mid
        entry = cache_by_media_id(str(up_id)) if up_id else None
        if entry:
            pip_paths[mid] = entry["path"]

    # v3 자유 트랙(V2·A2…) 아이템의 미디어
    track_paths: dict[str, str] = {}
    for t in project.get("tracks") or []:
        if not isinstance(t, dict):
            continue
        if str(t.get("type") or "") not in ("video", "audio"):
            continue
        for it in t.get("items") or []:
            if not isinstance(it, dict):
                continue
            mid = str(it.get("mediaId") or "")
            if not mid or mid in track_paths:
                continue
            up_id = media_map.get(mid) or mid
            entry = cache_by_media_id(str(up_id)) if up_id else None
            if entry:
                track_paths[mid] = entry["path"]
    return paths, (bgm_entry["path"] if bgm_entry else None), pip_paths, track_paths


# ---------------------------------------------------------------------------
# 멀티파트 파싱 (표준 라이브러리만, 대용량은 디스크로 스풀)
# ---------------------------------------------------------------------------

def _scan_boundaries(path: str, boundary: bytes) -> list[int]:
    marker = b"--" + boundary
    positions: list[int] = []
    overlap = len(marker) + 4
    with open(path, "rb") as fh:
        tail = b""
        pos = 0
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            buf = tail + chunk
            start = 0
            while True:
                idx = buf.find(marker, start)
                if idx < 0:
                    break
                absolute = pos - len(tail) + idx
                if absolute == 0 or buf[max(0, idx - 2):idx] == b"\r\n":
                    positions.append(absolute)
                start = idx + len(marker)
            pos += len(chunk)
            tail = buf[-overlap:]
    return positions


def _parse_headers(blob: bytes) -> dict[str, str]:
    headers: dict[str, str] = {}
    for line in blob.split(b"\r\n"):
        if b":" not in line:
            continue
        key, _, value = line.partition(b":")
        headers[key.decode("latin-1").strip().lower()] = value.decode("utf-8", "replace").strip()
    return headers


def _disposition_param(value: str, name: str) -> str | None:
    m = re.search(rf'{name}="([^"]*)"', value) or re.search(rf"{name}=([^;]+)", value)
    return m.group(1).strip() if m else None


def parse_multipart_file(path: str, boundary: bytes, dest_dir: str) -> dict:
    positions = _scan_boundaries(path, boundary)
    if len(positions) < 2:
        raise RenderError("멀티파트 본문을 해석하지 못했습니다 (boundary 없음).")

    fields: dict[str, str] = {}
    files: dict[str, tuple[str, str]] = {}
    for i in range(len(positions) - 1):
        start = positions[i]
        end = positions[i + 1]
        with open(path, "rb") as fh:
            fh.seek(start)
            head = fh.read(min(8192, end - start))
        if head.startswith(b"--"):
            nl = head.find(b"\r\n")
            head = head[nl + 2:] if nl >= 0 else b""
        sep = head.find(b"\r\n\r\n")
        if sep < 0:
            continue
        headers = _parse_headers(head[:sep])
        disp = headers.get("content-disposition", "")
        name = _disposition_param(disp, "name")
        if not name:
            continue
        filename = _disposition_param(disp, "filename")

        with open(path, "rb") as fh:
            fh.seek(start)
            prefix = fh.read(max(0, min(end - start, 16384)))
        marker_nl = prefix.find(b"\r\n")
        body_start = start + (marker_nl + 2 if marker_nl >= 0 else 0) + sep + 4
        body_end = max(body_start, end - 2)

        if filename is not None:
            safe = re.sub(r"[^\w.\-가-힣]+", "_", os.path.basename(filename)) or "upload.bin"
            out_path = os.path.join(dest_dir, f"{uuid.uuid4().hex[:8]}_{safe}")
            with open(path, "rb") as src, open(out_path, "wb") as dst:
                src.seek(body_start)
                remaining = body_end - body_start
                while remaining > 0:
                    chunk = src.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    dst.write(chunk)
                    remaining -= len(chunk)
            files[name] = (filename, out_path)
        else:
            with open(path, "rb") as fh:
                fh.seek(body_start)
                raw = fh.read(max(0, body_end - body_start))
            fields[name] = raw.decode("utf-8", "replace")
    return {"fields": fields, "files": files}


# ---------------------------------------------------------------------------
# 작업(Job)
# ---------------------------------------------------------------------------

def _cleanup_jobs() -> None:
    now = time.time()
    with JOBS_LOCK:
        for job_id in [j for j, v in JOBS.items() if v["state"] not in ("running", "queued")
                       and now - v.get("updated", now) > JOB_TTL_SECONDS]:
            info = JOBS.pop(job_id, None)
            if info:
                workdir = info.get("workdir")
                if workdir and os.path.isdir(workdir):
                    shutil.rmtree(workdir, ignore_errors=True)


def _new_job() -> str:
    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {"state": "queued", "progress": 0.0, "message": "대기 중",
                        "created": time.time(), "updated": time.time()}
    return job_id


def _set_job(job_id: str, **kwargs) -> None:
    with JOBS_LOCK:
        if job_id in JOBS and JOBS[job_id]["state"] != "cancelled":
            JOBS[job_id].update(kwargs)
            JOBS[job_id]["updated"] = time.time()


def _cancel_job(job_id: str) -> bool:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return False
        if job["state"] in ("queued", "running"):
            job.update(state="cancelled", message="렌더링 취소", updated=time.time())
            proc = job.get("process")
            if proc and proc.poll() is None:
                proc.kill()
        return True


def _run_job(job_id: str, media_paths: list[str], project: dict, out_path: str,
             font_family: str | None, font_dir: str | None, font_file: str | None,
             bgm_path: str | None = None, pip_paths: dict | None = None,
             track_paths: dict | None = None) -> None:
    with RENDER_SLOTS:
        def on_process(proc):
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job or job["state"] == "cancelled":
                    proc.kill()
                else:
                    job["process"] = proc

        def on_progress(pct: float) -> None:
            _set_job(job_id, progress=round(min(0.99, max(0.01, pct)), 3))

        try:
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job or job["state"] == "cancelled":
                    return
                job.update(state="running", message="렌더링 중", progress=0.01, updated=time.time())
            result = render(media_paths, project, out_path, ffmpeg=STATE["ffmpeg"],
                            font_family=font_family, font_dir=font_dir,
                            font_file=font_file, progress_cb=on_progress, process_cb=on_process,
                            bgm=bgm_path, pip_paths=pip_paths or {},
                            track_paths=track_paths or {})
            _set_job(job_id, state="done", progress=1.0, message="완료",
                     result=result, out=out_path)
            with JOBS_LOCK:
                if JOBS.get(job_id, {}).get("state") == "done":
                    STATE["renders"] += 1
        except RenderError as exc:
            _set_job(job_id, state="error", message=str(exc), error=str(exc))
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            _set_job(job_id, state="error", message=f"렌더 실패: {exc}", error=str(exc))
        finally:
            with JOBS_LOCK:
                job = JOBS.get(job_id, {})
                job.pop("process", None)
                discarded = job.pop("workdir", None) if job.get("state") == "cancelled" else None
            if discarded:
                shutil.rmtree(discarded, ignore_errors=True)


# ---------------------------------------------------------------------------
# Suno OAuth 콜백 페이지
# ---------------------------------------------------------------------------

SUNO_CALLBACK_MESSAGE_MAX = 300


def script_json(value) -> str:
    """<script> 안에 넣어도 안전한 JSON — '</script>'·'<!--'·U+2028/2029 로 빠져나가지 못하게 한다."""
    text = json.dumps(value, ensure_ascii=False)
    return (text.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
            .replace("\u2028", "\\u2028").replace("\u2029", "\\u2029"))


def suno_callback_csp(nonce: str) -> str:
    """콜백 페이지 CSP — 이 페이지의 인라인 스크립트(nonce) 하나만 실행된다."""
    return (f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'unsafe-inline'; "
            "img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


def _suno_callback_html(ok: bool, message: str, app_origin: str, nonce: str = "") -> bytes:
    """Suno 로그인 팝업이 되는 페이지 — 결과를 opener(편집기)에 postMessage 하고 닫힌다.
    message 는 URL 의 error_description 처럼 외부 입력일 수 있어 길이를 자르고,
    스크립트 안에는 script_json 으로, 본문에는 HTML 이스케이프로 넣는다."""
    message = str(message or "")
    if len(message) > SUNO_CALLBACK_MESSAGE_MAX:
        message = message[:SUNO_CALLBACK_MESSAGE_MAX] + "…"
    target = app_origin if re.fullmatch(r"https?://[^/\s\"'<>]+", app_origin or "") else "*"
    payload = script_json({"type": "xynx-suno-auth", "ok": bool(ok), "message": message,
                           "targetOrigin": target})
    title = "Suno 연결 완료" if ok else "Suno 연결 실패"
    color = "#63e6a8" if ok else "#ff8fa3"
    html = """<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title>
<style>
:root{{color-scheme:dark}}
body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d12;
color:#e8ebf2;font:15px/1.6 system-ui,-apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif}}
.card{{width:min(420px,88vw);padding:28px 26px;border-radius:18px;background:#141823;
border:1px solid #232a3a;box-shadow:0 18px 50px rgba(0,0,0,.45);text-align:center}}
.mark{{width:46px;height:46px;border-radius:14px;margin:0 auto 14px;display:grid;place-items:center;
background:{color}1f;color:{color};font-size:26px;font-weight:700}}
h1{{font-size:17px;margin:0 0 8px;letter-spacing:-.01em}}
p{{margin:0;color:#9aa4b8;font-size:13px;word-break:break-word}}
button{{margin-top:18px;padding:9px 18px;border-radius:10px;border:1px solid #2d3750;background:#1b2233;
color:#dfe6f5;font-size:13px;cursor:pointer}}
</style></head><body>
<div class="card"><div class="mark">{mark}</div><h1>{title}</h1><p>{message}</p>
<button id="close" type="button">창 닫기</button></div>
<script nonce="{nonce}">
(function(){{
  var payload = {payload};
  try {{
    if (window.opener && !window.opener.closed) window.opener.postMessage(payload, payload.targetOrigin);
    else if (window.parent && window.parent !== window) window.parent.postMessage(payload, payload.targetOrigin);
  }} catch (e) {{}}
  document.getElementById('close').addEventListener('click', function () {{ window.close(); }});
  if (payload.ok) setTimeout(function () {{ try {{ window.close(); }} catch (e) {{}} }}, 1100);
}})();
</script></body></html>"""
    return html.format(title=title, color=color, mark="✓" if ok else "!",
                       message=_html_escape(message), payload=payload,
                       nonce=_html_escape(nonce)).encode("utf-8")


def content_disposition(filename: str) -> str:
    """Content-Disposition — http.server 는 헤더를 latin-1 로만 보내므로 한글 이름은
    ASCII 대체 이름(filename=)과 RFC 5987 UTF-8 이름(filename*=)을 함께 보낸다 (RFC 6266)."""
    name = re.sub(r"[\x00-\x1f\x7f/\\]", "_", str(filename or "")).strip() or "download"
    stem, ext = os.path.splitext(name)
    ascii_ext = ext if re.fullmatch(r"\.[A-Za-z0-9]{1,8}", ext or "") else ""
    ascii_stem = re.sub(r"[^A-Za-z0-9._ -]+", "_", stem).strip(" ._") or "download"
    fallback = (ascii_stem + ascii_ext).replace('"', "_")
    if fallback == name:
        return f'attachment; filename="{fallback}"'
    encoded = urllib.parse.quote(name, safe="")
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"


def header_value(value) -> str:
    """응답 헤더 값 — 줄바꿈을 없애고 latin-1 로 못 보내는 글자는 퍼센트 인코딩한다."""
    text = re.sub(r"[\r\n]+", " ", str(value))
    try:
        text.encode("latin-1")
        return text
    except UnicodeEncodeError:
        return urllib.parse.quote(text, safe=" !\"#$&'()*+,-./:;<=>?@[]^_`{|}~")


def _html_escape(text: str) -> str:
    return (str(text or "").replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&quot;"))


# ---------------------------------------------------------------------------
# HTTP 핸들러
# ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = f"{SERVICE}/{VERSION}"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def _cors(self) -> None:
        origin = self.headers.get("Origin")
        self.send_header("Vary", "Origin")
        if origin and not cors_origin_allowed(origin):
            # 허용 밖 사이트에는 CORS 헤더를 주지 않는다 — 브라우저가 응답을 읽지 못한다
            return
        self.send_header("Access-Control-Allow-Origin", origin or "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "Content-Type, Accept, Range, Origin, Authorization, X-Requested-With, X-Xynx-Token, "
            "X-Upload-Key, X-Upload-Name, X-Upload-Index, X-Upload-Total, X-Upload-Size, "
            "Mcp-Protocol-Version, Mcp-Session-Id",
        )
        self.send_header("Access-Control-Expose-Headers",
                         "Content-Disposition, Content-Length, Content-Type, X-Render-Info, "
                         "Mcp-Session-Id, X-Proxy-Width, X-Proxy-Height, X-Proxy-Cached")
        self.send_header("Access-Control-Max-Age", "86400")
        if (self.headers.get("Access-Control-Request-Private-Network") or "").lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, payload: dict, status: int = 200, extra: dict | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _file_headers(self, content_type: str, length: int, filename: str | None,
                      extra: dict | None) -> list[tuple[str, str]]:
        """응답 헤더를 send_response 전에 모두 만든다 — 인코딩 문제가 있어도 상태 줄을
        보내기 전에 드러나서, 빈 200 대신 정상적인 오류 응답을 보낼 수 있다."""
        headers = [("Content-Type", content_type), ("Content-Length", str(length))]
        if filename:
            headers.append(("Content-Disposition", content_disposition(filename)))
        for k, v in (extra or {}).items():
            headers.append((k, header_value(v)))
        for k, v in headers:
            v.encode("latin-1")
        return headers

    def _send_bytes(self, data: bytes, content_type: str, filename: str | None = None,
                    extra: dict | None = None) -> None:
        headers = self._file_headers(content_type, len(data), filename, extra)
        self.send_response(200)
        for k, v in headers:
            self.send_header(k, v)
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def _send_file(self, path: str, filename: str, content_type: str = "video/mp4",
                   extra: dict | None = None) -> None:
        size = os.path.getsize(path)
        headers = self._file_headers(content_type, size, filename, extra)
        self.send_response(200)
        for k, v in headers:
            self.send_header(k, v)
        self._cors()
        self.end_headers()
        with open(path, "rb") as fh:
            shutil.copyfileobj(fh, self.wfile, length=1024 * 1024)

    # --- 라우팅 -----------------------------------------------------------
    def do_OPTIONS(self):  # noqa: N802
        if not cors_origin_allowed(self.headers.get("Origin")):
            # 외부 사이트의 사전 요청(preflight)은 거부 — 실제 요청이 나가지 않는다
            self.send_response(HTTPStatus.FORBIDDEN)
            self.send_header("Content-Length", "0")
            self.send_header("Vary", "Origin")
            self.end_headers()
            return
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def do_GET(self):  # noqa: N802
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)

        # 터널용 토큰이 설정되면 공개 경로 외에는 모두 인증이 필요하다
        if not is_public_path(parsed.path):
            denied = auth_error(self.headers)
            if denied:
                return self._send_json({"ok": False, "error": denied[1], "code": "unauthorized"},
                                       status=denied[0],
                                       extra={"WWW-Authenticate": 'Bearer realm="xynx-editor"'})
            # 다른 사이트에서 온 요청은 거부한다 (렌더 결과 다운로드·업로드 상태·Suno 등)
            denied = origin_error(self.headers)
            if denied:
                return self._send_json({"ok": False, "error": denied[1], "code": "origin_not_allowed"},
                                       status=denied[0])

        if parsed.path in ("/health", "/api/health"):
            return self._health()
        if parsed.path == "/media-dir/list":
            return self._media_dir_list(query)
        if parsed.path == "/upload/check":
            return self._upload_check(query)
        if parsed.path == "/upload/stats":
            return self._send_json({"ok": True, "stats": self._upload_stats()})
        if parsed.path == "/app":
            return self._redirect("/app/")
        if parsed.path in ("/js/engine-config.js", "/app/js/engine-config.js", "/web/js/engine-config.js"):
            return self._send_engine_config()
        if parsed.path.startswith("/app/"):
            return self._serve_app(parsed.path)
        if parsed.path == "/mcp":
            denied = mcp_auth_error(self.headers, self.client_address[0] if self.client_address else "")
            if denied:
                return self._send_json({"ok": False, "error": denied[1]}, status=denied[0])
            return self._send_json(
                {"ok": False, "error": "MCP 는 POST 로만 받습니다 (Streamable HTTP, SSE 스트림 없음).",
                 "hint": "POST /mcp  Content-Type: application/json"},
                status=405)
        if parsed.path in ("/suno", "/suno/"):
            return self._suno_help()
        if parsed.path == "/suno/status":
            return self._suno_status(query)
        if parsed.path == "/suno/tools":
            return self._suno_tools()
        if parsed.path == "/suno/generate":
            return self._suno_poll(query)
        if parsed.path == "/suno/auth/callback":
            return self._suno_callback(query)
        if parsed.path.startswith("/suno/audio"):
            return self._suno_audio(parsed.path, query)
        if parsed.path == "/render":
            job_id = (query.get("job") or [""])[0]
            if not job_id:
                return self._send_json(
                    {"ok": False, "error": "GET /render 는 job 파라미터가 필요합니다."}, status=400)
            return self._job_status(job_id, download=bool(query.get("download")))
        if parsed.path in ("/", "/index.html"):
            return self._help_page()
        return self._send_json({"ok": False, "error": "not found", "path": parsed.path}, status=404)

    def do_POST(self):  # noqa: N802
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        route = parsed.path
        if route.startswith("/api/"):
            route = route[4:]
        # 터널용 토큰이 설정되면 공개 경로 외에는 모두 인증이 필요하다 (/mcp 포함)
        if not is_public_path(parsed.path):
            denied = auth_error(self.headers)
            if denied:
                # 본문(업로드 청크)을 읽지 않고 거절하므로 연결을 닫아 다음 요청이 섞이지 않게 한다
                self.close_connection = True
                return self._send_json({"ok": False, "error": denied[1], "code": "unauthorized"},
                                       status=denied[0],
                                       extra={"WWW-Authenticate": 'Bearer realm="xynx-editor"',
                                              "Connection": "close"})
        # 다른 사이트에서 온 요청은 거부한다 — /render · /upload/chunk · /auto-captions · /suno/* …
        #   (CORS 단순 요청은 사전 요청 없이 바로 도착하므로 응답 헤더만으로는 막을 수 없다)
        denied = origin_error(self.headers)
        if denied:
            self.close_connection = True
            return self._send_json({"ok": False, "error": denied[1], "code": "origin_not_allowed"},
                                   status=denied[0], extra={"Connection": "close"})
        try:
            if route == "/render" and query.get("cancel") == ["1"]:
                job_id = (query.get("job") or [""])[0]
                if not _cancel_job(job_id):
                    return self._send_json({"ok": False, "error": "작업을 찾을 수 없습니다."}, status=404)
                return self._job_status(job_id)
            if route == "/upload/chunk":
                return self._upload_chunk()
            if route == "/mcp":
                return self._mcp_http()
            if route == "/remove-bg":
                return self._remove_bg(query)
            if route == "/auto-captions":
                return self._auto_captions(query)
            if route in ("/auto-cut", "/detect-silence"):
                return self._auto_cut(query)
            if route == "/preview/proxy":
                return self._preview_proxy(query)
            if route == "/preview/heic":
                return self._preview_heic(query)
            if route == "/ai/chat":
                return self._ai_chat()
            if route == "/suno/auth/start":
                return self._suno_auth_start()
            if route == "/suno/auth/logout":
                return self._suno_logout()
            if route == "/suno/generate":
                return self._suno_generate()
            if route == "/suno/fetch":
                return self._suno_fetch()
            if route == "/suno/tools":
                return self._suno_tools(refresh=True)
            if route not in ("/render", "/extract-audio"):
                return self._send_json({"ok": False, "error": "not found"}, status=404)
            ctype = (self.headers.get("Content-Type") or "").lower()
            if route == "/extract-audio":
                if not ctype.startswith("multipart/form-data"):
                    return self._send_json(
                        {"ok": False, "error": "extract-audio 는 multipart/form-data 만 지원합니다."},
                        status=415)
                return self._extract_audio_multipart(query)
            if ctype.startswith("application/json"):
                return self._render_json(query)
            if ctype.startswith("multipart/form-data"):
                return self._render_multipart(query)
            return self._send_json(
                {"ok": False, "error": "Content-Type 은 application/json 또는 multipart/form-data 여야 합니다."},
                status=415)
        except RenderError as exc:
            return self._send_json({"ok": False, "error": str(exc)}, status=400)
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return self._send_json({"ok": False, "error": f"서버 오류: {exc}"}, status=500)

    # --- 공통 ------------------------------------------------------------
    def _upload_stats(self) -> dict:
        return {
            "uploads": STATE["uploads"],
            "bytes": STATE["uploadBytes"],
            "hits": STATE["uploadHits"],
            "cachedFiles": STATE["cacheCount"],
            "lastUpload": STATE["lastUpload"],
        }

    def _auto_cut_feature(self) -> dict:
        """ /health features.autoCut — 무음 구간 자동 컷 지원 여부와 기본값 """
        ffmpeg = STATE.get("ffmpeg") or ""
        support = silencedetect_support(ffmpeg) if ffmpeg else {
            "available": False, "engine": "ffmpeg-silencedetect",
            "warning": "ffmpeg 를 찾지 못해 무음 구간 자동 컷을 쓸 수 없습니다.",
        }
        return {
            "installed": bool(support.get("available")),
            "engine": "ffmpeg-silencedetect",
            "warning": support.get("warning") or "",
            "endpoint": "/auto-cut",
            "defaults": {"noiseDb": DEFAULT_NOISE_DB, "minSilenceSec": DEFAULT_MIN_SILENCE,
                         "padSec": DEFAULT_PAD},
        }

    def _health(self) -> None:
        _cleanup_jobs()
        # 토큰이 설정된 서버(터널)는 토큰 없는 /health 에 최소 정보만 돌려준다.
        #   연결 확인·포트 찾기에는 충분하고, ffmpeg 경로·폰트·도구 목록은 내보내지 않는다.
        if auth_required() and not request_authorized(self.headers):
            return self._send_json({
                "status": "ok", "ok": True, "service": SERVICE, "version": VERSION,
                "auth": {"required": True, "scheme": "Bearer", "header": "X-Xynx-Token"},
            })
        with JOBS_LOCK:
            running = sum(1 for j in JOBS.values() if j["state"] in ("queued", "running"))
        sub_support = subtitle_filter_support(STATE["ffmpeg"]) if STATE.get("ffmpeg") else {
            "assFilter": False, "subtitlesFilter": False, "subtitlesAss": False,
            "filter": "", "ok": False, "warning": "ffmpeg 를 찾지 못했습니다."}
        payload = {
            "status": "ok",
            "ok": True,
            "service": SERVICE,
            "version": VERSION,
            "ffmpeg": STATE["ffmpeg"],
            "ffmpegVersion": STATE["ffmpeg_version"],
            "ffprobe": STATE.get("ffprobe"),
            "font": {"family": STATE["font_family"], "file": STATE["font_file"]},
            "warnings": [sub_support["warning"]] if sub_support.get("warning") else [],
            "features": {
                "multiClip": True,
                "imagePreview": ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "heic", "heif"],
                "heicPreview": heic_engines(),
                "clips": "영상 + 사진",
                "transitions": ["none", "fade", "dissolve", "wipeleft"],
                "filters": ["eq"],
                "freeSubtitlePos": True,
                "subtitlesAss": sub_support["assFilter"],
                "assFilter": sub_support["assFilter"],
                "subtitlesFilter": sub_support["subtitlesFilter"],
                "subtitleFilter": sub_support["filter"],
                "bgm": True,
                "visualEffects": ["none", "vignette", "blur", "glitch", "grain", "shake", "retro", "mirror"],
                "chromaKey": True,
                "pip": True,
                "sfx": ["whoosh", "pop", "click", "dingdong", "boing", "dun",
                        "glitch", "sparkle", "ring", "thud", "swish", "notify"],
                "keyframes": True,
                "subtitleAnim": ["none", "fade", "pop", "slideUp", "typewriter"],
                "audioFade": True,
                "voicePresets": ["none", "high", "low", "robot"],
                "denoise": True,
                "reverse": True,
                "freezeFrame": True,
                "extractAudio": list(AUDIO_FORMATS),
                "chunkedUpload": True,
                "chunkSizeHint": 4 * 1024 * 1024,
                "mcp": {"path": "/mcp", "transport": "streamable-http (POST, JSON 응답)",
                        "server": MCP_SERVICE, "version": MCP_VERSION,
                        "tools": [t["name"] for t in MCP_TOOLS]},
                "autoCaptions": {k: AI.stt_status()[k] for k in
                                 ("installed", "engine", "mocked", "model", "languages",
                                  "installCommand")},
                "backgroundRemoval": {k: AI.bg_status()[k] for k in
                                      ("installed", "engine", "mocked", "model", "modes",
                                       "installCommand")},
                "autoCut": self._auto_cut_feature(),
                "proxy": {"installed": bool(STATE.get("ffmpeg")), "endpoint": "/preview/proxy",
                          "heights": list(Proxy.PROXY_HEIGHTS)},
                "aiEditor": {"installed": True, "proxy": True, "endpoint": "/ai/chat",
                             "providers": sorted(AI_CHAT_PROVIDERS.keys()),
                             "note": "내장 AI 편집 채팅용 LLM 프록시 — 키는 저장하지 않습니다."},
                "suno": {"enabled": True, "endpoint": "/suno", "connected": suno_mcp.connection()["connected"],
                         "transport": "streamable-http", "auth": "oauth2-pkce",
                         "resource": suno_mcp.DEFAULT_RESOURCE,
                         "note": "공식 Suno MCP — 곡 생성은 Suno 크레딧을 씁니다."},
            },
            "upload": self._upload_stats(),
            "auth": {"required": auth_required(), "scheme": "Bearer", "header": "X-Xynx-Token"},
            "mediaDir": self._media_dir_health(),
            "output": {"width": ASPECTS[DEFAULT_ASPECT][0], "height": ASPECTS[DEFAULT_ASPECT][1],
                       "aspect": DEFAULT_ASPECT, "fps": 30,
                       "aspects": [{"id": k, "width": v[0], "height": v[1]} for k, v in ASPECTS.items()],
                       "video": "H.264 (libx264 / yuv420p)", "audio": "AAC 192k 48kHz"},
            "jobs": {"active": running, "totalRendered": STATE["renders"]},
            "uptimeSeconds": round(time.time() - STATE["started_at"], 1),
        }
        self._send_json(payload)

    # --- 지정 미디어 폴더 (--media-dir) ------------------------------------
    #  서버를 켤 때 한 폴더를 열어 두면 원격(MCP·웹)에서 그 폴더의 영상·사진·오디오를
    #  상대 경로로 찾아 바로 편집·렌더할 수 있다. 폴더 밖(../ · 절대경로 · 심볼릭 링크)은
    #  media_dir 모듈이 403 으로 막는다.
    def _media_dir_health(self) -> dict:
        if not STATE.get("mediaDir"):
            return {"enabled": False}
        return MediaDir.describe(STATE["mediaDir"])

    def _media_dir_list(self, query: dict) -> None:
        root = STATE.get("mediaDir") or ""
        if not root:
            return self._send_json(
                {"ok": False, "code": "media_dir_unset",
                 "error": "미디어 폴더가 지정되지 않았습니다 — 서버를 --media-dir <폴더> 로 실행하세요."},
                status=404)
        try:
            listing = MediaDir.list_media(
                root,
                sub=unquote((query.get("path") or query.get("dir") or [""])[0]),
                q=unquote((query.get("q") or [""])[0]),
                kind=(query.get("kind") or [""])[0],
                limit=(query.get("limit") or [MediaDir.DEFAULT_LIST_LIMIT])[0],
                recursive=(query.get("recursive") or ["1"])[0] not in ("0", "false", "no"),
            )
        except MediaDir.MediaDirError as exc:
            return self._send_json(exc.as_dict(), status=exc.status)
        # 폴더의 절대 경로는 내보내지 않는다 (이름만)
        listing.pop("root", None)
        listing["rootName"] = os.path.basename(root)
        self._send_json(listing)

    # --- Suno MCP (OAuth 2.0 PKCE + Streamable HTTP) ----------------------
    #  공식 Suno MCP(https://api.suno.com/mcp)를 로컬/TX2 엔진에서 대신 호출한다.
    #  · 토큰은 ~/.xynx/suno-auth.json (0600) 에만 쓰고 브라우저로 내보내지 않는다
    #  · 곡 생성은 Suno 크레딧을 쓰므로, 웹앱이 명시적으로 누를 때만 호출한다
    #  · 콜백(/suno/auth/callback)은 팝업으로 열려 결과를 postMessage 하고 스스로 닫힌다
    def _suno_json(self, fn) -> None:
        try:
            payload = fn()
        except suno_mcp.SunoAuthRequired as exc:
            body = exc.as_dict()
            body["loginRequired"] = True
            return self._send_json(body, status=401)
        except suno_mcp.SunoError as exc:
            status = exc.status if exc.status in (400, 403, 404, 405, 409, 413, 429) else 502
            return self._send_json(exc.as_dict(), status=status)
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return self._send_json({"ok": False, "error": f"Suno 연동 오류: {exc}",
                                    "code": "internal"}, status=500)
        self._send_json(payload)

    def _suno_body(self) -> dict | None:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            self._send_json({"ok": False, "error": "본문이 비었습니다."}, status=400)
            return None
        if length > 64 * 1024:
            self._send_json({"ok": False, "error": "요청이 너무 큽니다."}, status=413)
            return None
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            self._send_json({"ok": False, "error": f"JSON 본문을 해석하지 못했습니다: {exc}"}, status=400)
            return None
        if not isinstance(body, dict):
            self._send_json({"ok": False, "error": "JSON 객체가 필요합니다."}, status=400)
            return None
        return body

    def _suno_redirect_origin(self, explicit: str = "") -> str:
        """콜백을 받을 백엔드 오리진 — 살아있는 요청 Host 또는 웹앱이 알려준 엔진 주소."""
        if explicit:
            return suno_mcp.normalize_origin(explicit)
        host = (self.headers.get("Host") or "").strip()
        if not host_is_allowed(host):
            raise suno_mcp.SunoError("허용되지 않은 Host 입니다 — XYNX_ALLOWED_HOSTS 로 지정하세요.",
                                     code="bad_host", status=403)
        proto = (self.headers.get("X-Forwarded-Proto") or "").split(",")[0].strip().lower()
        if proto not in ("http", "https"):
            proto = "https" if (self.headers.get("X-Forwarded-Ssl") == "on") else "http"
        return suno_mcp.normalize_origin(f"{proto}://{host}")

    def _suno_help(self) -> None:
        self._send_json({
            "ok": True, "service": suno_mcp.SERVICE, "version": suno_mcp.VERSION,
            "resource": suno_mcp.DEFAULT_RESOURCE, "transport": "streamable-http",
            "auth": "oauth2-pkce (S256) — 동적 클라이언트 등록 또는 SUNO_CLIENT_ID",
            "endpoints": ["GET /suno/status", "POST /suno/auth/start", "GET /suno/auth/callback",
                          "POST /suno/auth/logout", "GET /suno/tools", "POST /suno/generate",
                          "GET /suno/generate?ids=", "POST /suno/fetch", "GET /suno/audio/<id>"],
            "note": "곡 생성은 연결된 Suno 계정의 크레딧을 씁니다.",
        })

    def _suno_status(self, query: dict) -> None:
        origin = unquote((query.get("origin") or [""])[0])
        deep = (query.get("deep") or ["0"])[0] in ("1", "true", "yes")

        def run():
            info = suno_mcp.status(origin=origin, deep=deep)
            info["backend"] = "engine"
            try:
                info["callbackOrigin"] = self._suno_redirect_origin(origin)
            except suno_mcp.SunoError:
                info["callbackOrigin"] = ""
            return info

        self._suno_json(run)

    def _suno_tools(self, refresh: bool = True) -> None:
        self._suno_json(lambda: dict(suno_mcp.discover_tools(refresh=refresh), ok=True))

    def _suno_auth_start(self) -> None:
        body = self._suno_body()
        if body is None:
            return
        app_origin = str(body.get("origin") or "").strip()
        redirect = str(body.get("redirect") or "").strip()

        def run():
            redirect_origin = self._suno_redirect_origin(redirect)
            return suno_mcp.begin_auth(redirect_origin, app_origin=app_origin)

        self._suno_json(run)

    def _suno_logout(self) -> None:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length > 0:
            try:
                self.rfile.read(min(length, 64 * 1024))
            except Exception:  # noqa: BLE001
                pass
        self._suno_json(lambda: dict(suno_mcp.logout(), status=suno_mcp.status()))

    def _suno_generate(self) -> None:
        body = self._suno_body()
        if body is None:
            return
        opts = {k: body.get(k) for k in ("prompt", "style", "lyrics", "title", "model")}
        opts["instrumental"] = bool(body.get("instrumental"))
        opts["bpm"] = body.get("bpm")
        opts["duration"] = body.get("duration")
        self._suno_json(lambda: suno_mcp.generate(opts))

    def _suno_poll(self, query: dict) -> None:
        raw = unquote((query.get("ids") or query.get("id") or [""])[0])
        ids = [x.strip() for x in re.split(r"[,\s]+", raw) if x.strip()]
        try:
            timeout = int((query.get("timeout") or ["20"])[0])
        except ValueError:
            timeout = 20
        self._suno_json(lambda: suno_mcp.poll(ids, timeout=timeout))

    def _suno_fetch(self) -> None:
        body = self._suno_body()
        if body is None:
            return
        url = str(body.get("url") or "").strip()
        name = str(body.get("name") or "").strip()

        def run():
            info = suno_mcp.download_audio(url, name=name)
            return {"ok": True, "id": info["id"], "size": info["size"],
                    "contentType": info["contentType"], "name": info["name"],
                    "url": f"/suno/audio/{info['id']}"}

        self._suno_json(run)

    def _suno_audio(self, path: str, query: dict) -> None:
        rest = path[len("/suno/audio"):].lstrip("/")
        try:
            if rest:
                audio_id = rest.split(".")[0]
                target = suno_mcp.cached_audio(audio_id)
                if not target:
                    return self._send_json({"ok": False, "error": "캐시된 오디오가 없습니다.",
                                            "id": audio_id}, status=404)
            else:
                url = unquote((query.get("url") or [""])[0])
                if not url:
                    return self._send_json({"ok": False, "error": "url 또는 id 가 필요합니다."}, status=400)
                target = suno_mcp.download_audio(url)["path"]
        except suno_mcp.SunoError as exc:
            return self._send_json(exc.as_dict(), status=400 if exc.code == "bad_audio_url" else 502)
        size = os.path.getsize(target)
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "private, max-age=86400")
        self.send_header("Accept-Ranges", "none")
        self.send_header("X-Suno-Audio-Id", header_value(os.path.splitext(os.path.basename(target))[0]))
        self._cors()
        self.end_headers()
        with open(target, "rb") as fh:
            shutil.copyfileobj(fh, self.wfile, length=256 * 1024)

    def _suno_callback(self, query: dict) -> None:
        """GET /suno/auth/callback — 코드를 토큰으로 바꾸고 팝업을 닫는 HTML 을 돌려준다."""
        code = unquote((query.get("code") or [""])[0])
        state = unquote((query.get("state") or [""])[0])
        err = unquote((query.get("error") or [""])[0])
        desc = unquote((query.get("error_description") or [""])[0])
        app_origin = ""
        ok = False
        message = ""
        if err:
            message = desc or err
        else:
            try:
                result = suno_mcp.complete_auth(code, state)
                ok = True
                app_origin = str(result.get("appOrigin") or "")
                message = "Suno 계정을 연결했습니다."
            except suno_mcp.SunoError as exc:
                message = str(exc)
            except Exception as exc:  # noqa: BLE001
                traceback.print_exc()
                message = f"연결 중 오류가 발생했습니다: {exc}"
        nonce = uuid.uuid4().hex
        self._send_bytes(_suno_callback_html(ok, message, app_origin, nonce),
                         "text/html; charset=utf-8",
                         extra={"Cache-Control": "no-store",
                                "Content-Security-Policy": suno_callback_csp(nonce),
                                "X-Content-Type-Options": "nosniff"})

    # --- MCP (Streamable HTTP) --------------------------------------------
    def _mcp_http(self) -> None:
        """POST /mcp — JSON-RPC 2.0 한 덩어리를 처리한다.

        · 요청(id 있음)  → 200 application/json (단일 또는 배치 응답)
        · 알림(id 없음)  → 202 Accepted, 본문 없음
        · 파싱 실패     → 400 + JSON-RPC -32700
        세션을 두지 않는 stateless 서버라 Mcp-Session-Id 를 요구하지 않는다.
        인증·Host·Origin 검사는 mcp_auth_error 가 담당한다(XYNX_MCP_TOKEN).
        """
        denied = mcp_auth_error(self.headers, self.client_address[0] if self.client_address else "")
        if denied:
            status, message = denied
            extra = {"WWW-Authenticate": 'Bearer realm="xynx-mcp"'} if status == 401 else None
            return self._send_json({"ok": False, "error": message}, status=status, extra=extra)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length > MAX_MCP_BYTES:
            return self._send_json({"ok": False, "error": "MCP 요청이 너무 큽니다."}, status=413)
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            body = json.dumps({"jsonrpc": "2.0", "id": None,
                               "error": {"code": -32700, "message": f"Parse error: {exc}"}},
                              ensure_ascii=False).encode("utf-8")
            self.send_response(400)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self._cors()
            self.end_headers()
            self.wfile.write(body)
            return
        response = mcp_handle_payload(payload)
        if response is None:
            self.send_response(HTTPStatus.ACCEPTED)
            self.send_header("Content-Length", "0")
            self._cors()
            self.end_headers()
            return
        body = json.dumps(response, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _redirect(self, location: str) -> None:
        self.send_response(HTTPStatus.FOUND)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def _send_engine_config(self) -> None:
        """같은 오리진에 엔진이 동봉돼 있음을 웹 앱에 알린다(정적 호스팅은 false).
        이 표시가 없으면 편집기는 같은 오리진 /health 를 확인하지 않는다(404 콘솔 오류 방지)."""
        body = (
            "/* XynxWebEditor 동봉 엔진 — 같은 오리진 /health 확인 허용 */\n"
            "window.XYNX_EMBEDDED_ENGINE = true;\n"
        ).encode("utf-8")
        self._send_bytes(body, "application/javascript; charset=utf-8",
                         extra={"Cache-Control": "no-store"})

    def _serve_app(self, path: str) -> None:
        """웹 편집기를 엔진과 같은 오리진(/app/)으로도 제공한다.
        공개 HTTPS 페이지에서 127.0.0.1 로 호출할 때 생기는 브라우저 차단을 피하는 길."""
        rel = unquote(path[len("/app"):]).lstrip("/") or "index.html"
        if rel.endswith("/"):
            rel += "index.html"
        target = os.path.abspath(os.path.join(WEB_DIR, rel))
        if not (target == WEB_DIR or target.startswith(WEB_DIR + os.sep)) or not os.path.isfile(target):
            return self._send_json({"ok": False, "error": "not found", "path": path}, status=404)
        ext = os.path.splitext(target)[1].lower()
        ctype = MIME_TYPES.get(ext, "application/octet-stream")
        with open(target, "rb") as fh:
            data = fh.read()
        self._send_bytes(data, ctype, extra={"Cache-Control": "no-cache" if ext in (".html", ".js", ".css") else "max-age=3600"})

    # --- 업로드 -----------------------------------------------------------
    def _upload_check(self, query: dict) -> None:
        key = unquote((query.get("key") or [""])[0])
        name = unquote((query.get("name") or [""])[0])
        size = int((query.get("size") or ["0"])[0] or 0)
        if not key:
            return self._send_json({"ok": False, "error": "key 가 필요합니다."}, status=400)
        entry = cache_lookup(key)
        if entry and (not size or int(entry.get("size") or 0) == size):
            STATE["uploadHits"] += 1
            return self._send_json({
                "ok": True, "cached": True, "mediaId": entry["mediaId"],
                "name": entry.get("name") or name, "size": entry.get("size") or size,
                "chunks": entry.get("total") or 1,
            })
        # 이어올리기: 이미 받은 조각이 있으면 알려준다
        # chunk: 클라이언트가 쓰는 조각 크기(기본 4MB). 조각 번호는 이 크기로 계산한다.
        try:
            chunk_size = int((query.get("chunk") or ["0"])[0] or 0)
        except ValueError:
            chunk_size = 0
        if chunk_size <= 0:
            chunk_size = 4 * 1024 * 1024
        total = 0
        if size > 0:
            total = max(1, (size + chunk_size - 1) // chunk_size)
        with CACHE_LOCK:
            have = sorted(_existing_parts(key, total, size)) if total else []
        return self._send_json({"ok": True, "cached": False, "haveParts": have,
                                "mediaId": "", "name": name, "size": size,
                                "chunkSize": chunk_size, "total": total})

    def _upload_chunk(self) -> None:
        key = unquote(self.headers.get("X-Upload-Key") or "")
        if not key:
            return self._send_json({"ok": False, "error": "X-Upload-Key 헤더가 필요합니다."}, status=400)
        try:
            index = int(self.headers.get("X-Upload-Index") or "0")
            total = int(self.headers.get("X-Upload-Total") or "1")
            file_size = int(self.headers.get("X-Upload-Size") or "0")
        except ValueError:
            return self._send_json({"ok": False, "error": "X-Upload-Index/Total/Size 가 숫자가 아닙니다."},
                                   status=400)
        name = unquote(self.headers.get("X-Upload-Name") or "media.bin")
        length = int(self.headers.get("Content-Length") or 0)
        if length < 0 or length > CHUNK_MAX_BYTES:
            return self._send_json({"ok": False, "error": "청크 크기가 허용 범위를 벗어났습니다."}, status=413)
        if total <= 0 or index < 0 or index >= total:
            return self._send_json({"ok": False, "error": "청크 번호가 잘못되었습니다."}, status=400)

        tmp_dir = tempfile.mkdtemp(prefix="xynx_chunk_")
        try:
            body_path = os.path.join(tmp_dir, "chunk.bin")
            remaining = length
            with open(body_path, "wb") as fh:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    remaining -= len(chunk)
            if remaining > 0:
                raise RenderError("청크 본문이 중간에 끊겼습니다.")
            sweep_stale_parts()
            _write_part(key, total, file_size, index, body_path)
            STATE["uploads"] += 1
            STATE["uploadBytes"] += length
            STATE["lastUpload"] = {"key": key[:80], "name": _safe_name(name), "index": index,
                                   "total": total, "bytes": length, "at": time.time()}
            entry = assemble_if_ready(key, total, file_size, name)
            with CACHE_LOCK:
                received = len(_existing_parts(key, total, file_size)) if not entry else total
            return self._send_json({
                "ok": True,
                "done": bool(entry),
                "mediaId": entry["mediaId"] if entry else "",
                "received": received,
                "total": total,
                "cached": bool(entry),
            })
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    # --- 렌더 ------------------------------------------------------------
    def _job_status(self, job_id: str, download: bool = False) -> None:
        _cleanup_jobs()
        with JOBS_LOCK:
            info = dict(JOBS.get(job_id) or {})
        if not info:
            return self._send_json({"ok": False, "error": "작업을 찾을 수 없습니다 (만료되었을 수 있음)."},
                                   status=404)
        if download:
            if info.get("state") != "done" or not info.get("out") or not os.path.isfile(info["out"]):
                return self._send_json({"ok": False, "state": info.get("state"),
                                        "error": "아직 결과 파일이 없습니다."}, status=409)
            result = info.get("result") or {}
            name = os.path.basename(info["out"])
            return self._send_file(info["out"], name, extra={
                "X-Render-Info": json.dumps({k: result.get(k) for k in
                                             ("width", "height", "fps", "duration", "bytes", "elapsed")})
            })
        public = {k: info.get(k) for k in ("state", "progress", "message", "result", "error")}
        public["ok"] = info.get("state") != "error"
        public["job"] = job_id
        return self._send_json(public)

    def _render_json(self, query: dict) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_JSON_BYTES:
            raise RenderError("요청 본문이 비었거나 너무 큽니다.")
        body = self.rfile.read(length)
        try:
            data = json.loads(body.decode("utf-8"))
        except json.JSONDecodeError as exc:
            raise RenderError(f"JSON 본문을 해석하지 못했습니다: {exc}") from exc

        project = data.get("project")
        if not isinstance(project, dict):
            raise RenderError("project(편집 내역 JSON)가 필요합니다.")

        if data.get("media") is not None:
            media_raw = data.get("media")
            if not isinstance(media_raw, dict):
                raise RenderError("media 는 {clip.mediaId: 업로드 mediaId} 객체여야 합니다.")
            media_map = dict(media_raw)
            media_map["__bgm__"] = data.get("bgm") or ""
            paths, bgm_path, pip_paths, track_paths = resolve_uploads(project, media_map)
            name = str(data.get("name") or "shorts")
            return self._start_render(query, paths, project, name, workdir=None,
                                      bgm_path=bgm_path, pip_paths=pip_paths,
                                      track_paths=track_paths)

        video_path = data.get("videoPath") or data.get("video")
        if not video_path:
            raise RenderError("media(업로드 mediaId 매핑) 또는 videoPath 가 필요합니다.")
        video_path = guard_media_path(video_path, "videoPath")
        if not os.path.isfile(video_path):
            raise RenderError(f"파일이 없습니다: {video_path}")
        bgm_path = data.get("bgmPath")
        if bgm_path:
            bgm_path = guard_media_path(bgm_path, "bgmPath")
            if not os.path.isfile(bgm_path):
                raise RenderError(f"BGM 파일이 없습니다: {bgm_path}")
        else:
            bgm_path = None
        self._start_render(query, [video_path], project, os.path.basename(video_path),
                           bgm_path=bgm_path)

    def _render_multipart(self, query: dict) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise RenderError("본문이 비어 있습니다.")
        if length > MAX_UPLOAD_BYTES:
            raise RenderError("업로드가 너무 큽니다.")
        ctype = self.headers.get("Content-Type") or ""
        m = re.search(r'boundary="?([^";]+)"?', ctype)
        if not m:
            raise RenderError("multipart boundary 를 찾지 못했습니다.")
        boundary = m.group(1).encode("latin-1")

        workdir = tempfile.mkdtemp(prefix="xynx_upload_")
        try:
            body_path = os.path.join(workdir, "_body.bin")
            remaining = length
            with open(body_path, "wb") as fh:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    remaining -= len(chunk)
            if remaining > 0:
                raise RenderError("업로드가 중간에 끊겼습니다. 다시 시도해 주세요.")
            parsed = parse_multipart_file(body_path, boundary, workdir)
            files = parsed["files"]
            fields = parsed["fields"]
            project_raw = fields.get("project") or fields.get("projectJson")
            if not project_raw:
                raise RenderError("project(편집 내역 JSON 문자열) 필드가 필요합니다.")
            try:
                project = json.loads(project_raw)
            except json.JSONDecodeError as exc:
                raise RenderError(f"project JSON 해석 실패: {exc}") from exc

            count = int(fields.get("clipCount") or 0)
            # v63 — 모션 카드 자리는 파일이 없다: 클라이언트가 인덱스를 알려 준다
            motion_idx = {int(x) for x in str(fields.get("motionIndices") or "").split(",")
                          if x.strip().isdigit()}
            paths: list[str] = []
            if count > 0:
                for i in range(count):
                    if i in motion_idx:
                        paths.append("")
                        continue
                    key = f"clip_{i}"
                    if key not in files:
                        raise RenderError(f"{key} 파일이 없습니다.")
                    paths.append(files[key][1])
            elif "video" in files:
                paths = [files["video"][1]]
            else:
                raise RenderError("clip_0… 또는 video 파일 필드가 필요합니다.")
            os.remove(body_path)
            bgm_file = files.get("bgm")
            bgm_path = bgm_file[1] if bgm_file else None
            pip_paths: dict[str, str] = {}
            for pip in project.get("pips") or []:
                if not isinstance(pip, dict):
                    continue
                key = f"pip_{len(pip_paths)}"
                if key in files:
                    pip_paths[str(pip.get("mediaId") or "")] = files[key][1]
            track_paths: dict[str, str] = {}
            track_ids = str(fields.get("trackIds") or "").split(",")
            for i, mid in enumerate(track_ids):
                mid = mid.strip()
                key = f"track_{i}"
                if mid and key in files:
                    track_paths[mid] = files[key][1]
            first_p = next((p for p in paths if p), "")
            self._start_render(query, paths, project, os.path.basename(first_p) or "shorts", workdir=workdir,
                               bgm_path=bgm_path, pip_paths=pip_paths,
                               track_paths=track_paths)
        except Exception:
            shutil.rmtree(workdir, ignore_errors=True)
            raise

    def _extract_audio_multipart(self, query: dict) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise RenderError("본문이 비었습니다.")
        if length > MAX_UPLOAD_BYTES:
            raise RenderError("업로드가 너무 큽니다.")
        ctype = self.headers.get("Content-Type") or ""
        m = re.search(r'boundary="?([^";]+)"?', ctype)
        if not m:
            raise RenderError("multipart boundary 를 찾지 못했습니다.")
        boundary = m.group(1).encode("latin-1")

        workdir = tempfile.mkdtemp(prefix="xynx_audio_")
        try:
            body_path = os.path.join(workdir, "_body.bin")
            remaining = length
            with open(body_path, "wb") as fh:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    remaining -= len(chunk)
            if remaining > 0:
                raise RenderError("업로드가 중간에 끊겼습니다. 다시 시도해 주세요.")
            parsed = parse_multipart_file(body_path, boundary, workdir)
            files, fields = parsed["files"], parsed["fields"]
            if "video" not in files:
                raise RenderError("video 파일 필드가 필요합니다.")
            original_name, video_path = files["video"]
            os.remove(body_path)

            fmt = str(fields.get("format") or (query.get("format") or ["m4a"])[0]).lower()
            start = fields.get("start")
            end = fields.get("end")
            s_val = float(start) if start not in (None, "") else 0.0
            e_val = float(end) if end not in (None, "") else None
            if start is None:
                project_raw = fields.get("project") or fields.get("projectJson")
                if project_raw:
                    try:
                        project = json.loads(project_raw)
                    except json.JSONDecodeError as exc:
                        raise RenderError(f"project JSON 해석 실패: {exc}") from exc
                    clips = project.get("clips") or []
                    if clips:
                        s_val = min(float((c or {}).get("start") or 0) for c in clips)
                        e_val = max(float((c or {}).get("end") or 0) for c in clips) or None

            out_path = os.path.join(workdir, f"audio.{fmt if fmt in AUDIO_FORMATS else 'm4a'}")
            result = extract_audio(video_path, out_path, s_val, e_val, fmt, ffmpeg=STATE["ffmpeg"])
            with JOBS_LOCK:
                STATE["extracts"] = STATE.get("extracts", 0) + 1
            ctype_out = "audio/mpeg" if result["format"] == "mp3" else (
                "audio/wav" if result["format"] == "wav" else "audio/mp4")
            with open(out_path, "rb") as fh:
                data = fh.read()
            name = f"{os.path.splitext(os.path.basename(original_name))[0] or 'audio'}_audio.{result['format']}"
            self._send_bytes(data, ctype_out, filename=name, extra={
                "X-Audio-Info": json.dumps({k: result.get(k) for k in
                                            ("format", "start", "end", "duration", "bytes")},
                                           ensure_ascii=False),
            })
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    # --- AI: 배경 제거 · 자동 자막 ---------------------------------------------
    def _ai_media(self, query: dict) -> tuple[str, str, dict, callable]:
        """JSON(mediaId|path) 또는 multipart(file) → (경로, 이름, 필드, 정리함수)"""
        ctype = (self.headers.get("Content-Type") or "").lower()
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise RenderError("본문이 비었습니다.")
        if length > MAX_AI_BYTES:
            raise RenderError("업로드가 너무 큽니다 (AI 요청 상한 512MB).")

        def noop():
            return None

        if ctype.startswith("multipart/form-data"):
            m = re.search(r'boundary="?([^";]+)"?', self.headers.get("Content-Type") or "")
            if not m:
                raise RenderError("multipart boundary 를 찾지 못했습니다.")
            boundary = m.group(1).encode("latin-1")
            workdir = tempfile.mkdtemp(prefix="xynx_ai_")
            body_path = os.path.join(workdir, "_body.bin")
            remaining = length
            with open(body_path, "wb") as fh:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    remaining -= len(chunk)
            if remaining > 0:
                shutil.rmtree(workdir, ignore_errors=True)
                raise RenderError("업로드가 중간에 끊겼습니다. 다시 시도해 주세요.")
            parsed = parse_multipart_file(body_path, boundary, workdir)
            files, fields = parsed["files"], parsed["fields"]
            key = "file" if "file" in files else ("media" if "media" in files else
                                                  ("video" if "video" in files else
                                                   ("image" if "image" in files else "")))
            if not key:
                shutil.rmtree(workdir, ignore_errors=True)
                raise RenderError("file(또는 media) 파일 필드가 필요합니다.")
            os.remove(body_path)
            name, path = files[key]
            return os.path.abspath(path), name, fields, lambda: shutil.rmtree(workdir, ignore_errors=True)

        raw = self.rfile.read(length) if length > 0 else b""
        try:
            payload = json.loads(raw.decode("utf-8")) if raw else {}
        except (ValueError, UnicodeDecodeError) as exc:
            raise RenderError(f"JSON 본문을 해석하지 못했습니다: {exc}") from exc
        if not isinstance(payload, dict):
            raise RenderError("JSON 본문은 객체여야 합니다.")
        fields = {k: v for k, v in payload.items() if k not in ("mediaId", "path")}
        path = ""
        media_id = str(payload.get("mediaId") or "")
        if media_id:
            entry = cache_by_media_id(media_id)
            if not entry:
                raise RenderError(f"mediaId 를 찾지 못했습니다: {media_id} — 먼저 /upload/chunk 로 올리세요.")
            path = str(entry.get("path") or "")
        elif payload.get("path"):
            path = guard_media_path(str(payload["path"]), "path")
        if not path or not os.path.isfile(path):
            raise RenderError("mediaId 또는 path(로컬 파일) 중 하나가 필요합니다.")
        return path, os.path.basename(path), fields, noop

    def _media_kind(self, path: str) -> str:
        ext = os.path.splitext(path)[1].lower()
        if ext in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".heic", ".heif", ".tif", ".tiff"):
            return "image"
        try:
            meta = R_probe(path)
            return "image" if meta.get("kind") == "image" else "video"
        except Exception:  # noqa: BLE001
            return "video"

    def _remove_bg(self, query: dict) -> None:
        """POST /remove-bg — 이미지는 누끼 PNG, 영상은 누끼 마스크 MP4(흑백)."""
        src, name, fields, cleanup = self._ai_media(query)
        try:
            status = AI.bg_status()
            if not status["available"]:
                return self._send_json({"ok": False, "status": "engine-missing",
                                        "error": status["hint"], **status})
            base = os.path.splitext(src)[0]
            kind = self._media_kind(src)
            if kind == "image":
                out = base + "-nukgi.png"
                result = AI.remove_background(src, out)
                result["maskPath"] = result["out"]
                result["source"] = src
                result["name"] = os.path.splitext(name)[0] + "-nukgi.png"
                fmt = str(fields.get("format") or (query.get("format") or ["png"])[0]).lower()
                if fmt == "json":
                    return self._send_json({"ok": True, **result})
                with open(result["out"], "rb") as fh:
                    data = fh.read()
                return self._send_bytes(data, "image/png", filename=result["name"], extra={
                    "X-BG-Engine": result["engine"], "X-BG-Mocked": str(result["mocked"]).lower(),
                    "X-BG-Info": json.dumps(result, ensure_ascii=False)})
            fps = float(fields.get("fps") or (query.get("fps") or [10])[0] or 10)
            out = base + ".matte.mp4"
            result = AI.make_matte(src, out, fps=max(2.0, min(30.0, fps)),
                                   max_side=int(fields.get("maxSide") or 480))
            result["maskPath"] = result["out"]
            result["source"] = src
            return self._send_json({"ok": True, **result})
        finally:
            cleanup()

    def _auto_captions(self, query: dict) -> None:
        """POST /auto-captions — 영상/오디오 → 타임코드 자막 JSON(+SRT)."""
        src, name, fields, cleanup = self._ai_media(query)
        try:
            language = str(fields.get("language") or (query.get("language") or ["auto"])[0]).lower()
            model = fields.get("model") or None
            status = AI.stt_status()
            if not status["available"]:
                return self._send_json({"ok": False, "status": "engine-missing",
                                        "error": status["hint"], **status})
            try:
                # v69 — 단어 시간(말하는 단어 강조·대본 편집용). words=false 로 끌 수 있다.
                want_words = str(fields.get("words", "true")).lower() not in ("0", "false", "no")
                result = AI.transcribe(src, language, model=str(model) if model else None,
                                       word_timestamps=want_words)
            except AI.AIUnavailable as exc:
                return self._send_json({"ok": False, "status": "engine-missing",
                                        "error": str(exc), **(exc.status or {})})
            result["srt"] = AI.segments_to_srt(result.get("segments") or [])
            result["source"] = src
            result["name"] = name
            return self._send_json({"ok": True, **result})
        finally:
            cleanup()

    def _auto_cut(self, query: dict) -> None:
        """POST /auto-cut (별칭 /detect-silence) — 무음 구간과 남길 구간을 돌려준다.

        ffmpeg silencedetect 만 쓴다 (추가 패키지 없음). mediaId / path 검증은 _ai_media 가
        /auto-captions · /remove-bg 와 똑같이 적용한다 (캐시 미디어만, 경로는 허용 폴더 안만).
        """
        src, name, fields, cleanup = self._ai_media(query)
        try:
            def pick(key: str, default: float, lo: float, hi: float) -> float:
                raw = fields.get(key)
                if raw is None:
                    raw = (query.get(key) or [None])[0]
                try:
                    val = float(raw)
                except (TypeError, ValueError):
                    val = float(default)
                return max(lo, min(hi, val))

            noise_db = pick("noiseDb", DEFAULT_NOISE_DB, -80.0, 0.0)
            min_sil = pick("minSilenceSec", DEFAULT_MIN_SILENCE, 0.05, 10.0)
            pad = pick("padSec", DEFAULT_PAD, 0.0, 2.0)
            ffmpeg = STATE.get("ffmpeg") or ""
            support = silencedetect_support(ffmpeg) if ffmpeg else {
                "available": False, "warning": "ffmpeg 를 찾지 못했습니다."}
            if not support.get("available"):
                return self._send_json({
                    "ok": False, "status": "engine-missing", "engine": "ffmpeg-silencedetect",
                    "error": support.get("warning") or "무음 구간 자동 컷을 쓸 수 없습니다.",
                    "hint": "표준 ffmpeg(silencedetect) 를 설치한 뒤 엔진을 다시 시작하세요.",
                })
            result = detect_silence(src, ffmpeg, noise_db=noise_db,
                                    min_silence=min_sil, pad=pad)
            result["source"] = src
            result["name"] = name
            return self._send_json(result)
        finally:
            cleanup()

    def _ai_request(self) -> dict | None:
        """AI 프록시 요청의 접근 권한과 JSON 본문을 확인한다."""
        denied = mcp_auth_error(self.headers, self.client_address[0] if self.client_address else "")
        if denied:
            status, message = denied
            extra = {"WWW-Authenticate": 'Bearer realm="xynx-ai"'} if status == 401 else None
            return self._send_json({
                "ok": False, "error": message,
                "hint": ("엔진은 기본적으로 루프백만 받습니다 — 원격에서 쓰려면 XYNX_MCP_TOKEN, "
                         "GitHub Pages 의 편집기에서 부르려면 XYNX_ALLOWED_ORIGINS 를 설정하세요."),
            }, status=status, extra=extra)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return self._send_json({"ok": False, "error": "본문이 비었습니다."}, status=400)
        if length > MAX_AI_CHAT_BYTES:
            return self._send_json({"ok": False, "error": "요청이 너무 큽니다 (대화를 줄여 주세요)."},
                                   status=413)
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            return self._send_json({"ok": False, "error": f"JSON 본문을 해석하지 못했습니다: {exc}"}, status=400)
        if not isinstance(body, dict):
            return self._send_json({"ok": False, "error": "JSON 본문은 객체여야 합니다."}, status=400)
        return body

    def _ai_chat(self) -> None:
        """POST /ai/chat — 내장 AI 편집 채팅용 LLM 프록시."""
        body = self._ai_request()
        if body is None:
            return

        provider = str(body.get("provider") or "openai").strip().lower()
        if provider not in AI_CHAT_PROVIDERS:
            return self._send_json({"ok": False, "error": f"지원하지 않는 제공자: {provider}",
                                    "providers": sorted(AI_CHAT_PROVIDERS)}, status=400)
        model = str(body.get("model") or "").strip()
        if not model:
            return self._send_json({"ok": False, "error": "model 이 필요합니다."}, status=400)
        api_key = str(body.get("apiKey") or "")
        system = str(body.get("system") or "")[:20000]
        messages = body.get("messages")
        if not isinstance(messages, list) or not messages:
            return self._send_json({"ok": False, "error": "messages 배열이 필요합니다."}, status=400)
        clean: list[dict] = []
        for item in messages[:24]:
            if not isinstance(item, dict):
                continue
            role = str(item.get("role") or "")
            if role not in ("user", "assistant"):
                continue
            content = item.get("content")
            if not isinstance(content, str) or not content.strip():
                continue
            clean.append({"role": role, "content": content[:8000]})
        if not clean:
            return self._send_json({"ok": False, "error": "쓸 수 있는 대화 메시지가 없습니다."}, status=400)

        url = ai_chat_endpoint(provider, str(body.get("baseUrl") or ""))
        if not url:
            return self._send_json({"ok": False, "error": "AI 서버 주소(Base URL)가 필요합니다."}, status=400)
        target_error = ai_chat_target_error(url)
        if target_error:
            return self._send_json({"ok": False, "error": target_error}, status=400)
        if provider in ("openai", "anthropic") and not api_key:
            return self._send_json({"ok": False, "error": f"{provider} API 키가 필요합니다."}, status=400)

        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if provider == "anthropic":
            payload = {"model": model, "max_tokens": 1600, "messages": clean}
            if system:
                payload["system"] = system
            headers["x-api-key"] = api_key
            headers["anthropic-version"] = AI_CHAT_PROVIDERS["anthropic"]["version"]
        else:
            msgs = ([{"role": "system", "content": system}] if system else []) + clean
            payload = {"model": model, "messages": msgs, "temperature": 0.2}
            if api_key:
                headers["Authorization"] = f"Bearer {api_key}"

        try:
            status, upstream = ai_http_json(url, headers, payload)
        except RenderError as exc:
            return self._send_json({"ok": False, "error": str(exc), "provider": provider}, status=502)

        if status < 200 or status >= 300:
            return self._send_json({
                "ok": False, "provider": provider, "model": model, "status": status,
                "error": ai_upstream_error(provider, status, upstream),
            }, status=502)

        reply = ai_reply_text(provider, upstream)
        if not reply:
            return self._send_json({
                "ok": False, "provider": provider, "model": model,
                "error": "AI 응답에 답변 텍스트가 없습니다.",
            }, status=502)
        out = {"ok": True, "proxy": True, "provider": provider,
               "model": str(upstream.get("model") or model), "reply": reply}
        if isinstance(upstream.get("usage"), dict):
            out["usage"] = upstream["usage"]
        return self._send_json(out)

    def _preview_proxy(self, query: dict) -> None:
        """POST /preview/proxy — 업로드해 둔 영상(mediaId)의 프리뷰용 저해상 사본.

        JSON {mediaId, height(360|540|720), format?} — 사본은 video/mp4 로 돌려주고,
        원본이 이미 작으면 {"ok": true, "skipped": true} 를 JSON 으로 준다.
        ?format=json 이면 사본 정보만 준다(파일은 엔진 캐시에 남는다)."""
        ctype = (self.headers.get("Content-Type") or "").lower()
        if not ctype.startswith("application/json"):
            return self._send_json({"ok": False, "error": "application/json {mediaId} 로 보내 주세요 (먼저 /upload/chunk)."}, status=415)
        try:
            src, name, fields, cleanup = self._ai_media(query)
        except RenderError as exc:
            return self._send_json({"ok": False, "error": str(exc)}, status=400)
        try:
            try:
                target = int(fields.get("height") or Proxy.DEFAULT_HEIGHT)
            except (TypeError, ValueError):
                target = Proxy.DEFAULT_HEIGHT
            if target not in Proxy.PROXY_HEIGHTS:
                target = Proxy.DEFAULT_HEIGHT
            meta = R_probe(src, STATE["ffmpeg"], "video")
            if meta.get("kind") != "video" or not meta.get("width"):
                return self._send_json({"ok": False, "error": "영상 파일이 아닙니다."}, status=415)
            sdr = sdr_chain(STATE["ffmpeg"]) if (meta.get("color") or {}).get("convert") else ""
            cache_dir = os.path.join(STATE["cacheDir"] or tempfile.gettempdir(), "proxies")
            with RENDER_SLOTS:
                res = Proxy.make_proxy(src, cache_dir, STATE["ffmpeg"], meta, target, sdr)
            if res.get("skipped"):
                return self._send_json({"ok": True, "skipped": True, "width": res["width"], "height": res["height"]})
            as_json = str(fields.get("format") or (query.get("format") or ["mp4"])[0]).lower() in ("json", "info")
            info = {"X-Proxy-Width": str(res["width"]), "X-Proxy-Height": str(res["height"]),
                    "X-Proxy-Cached": "1" if res.get("cached") else "0"}
            if as_json:
                return self._send_json({"ok": True, "width": res["width"], "height": res["height"],
                                        "cached": bool(res.get("cached")), "bytes": os.path.getsize(res["path"])})
            stem = os.path.splitext(os.path.basename(name or "video"))[0] or "video"
            return self._send_file(res["path"], f"{stem}_proxy{target}.mp4", extra=info)
        except (RenderError, RuntimeError) as exc:
            return self._send_json({"ok": False, "error": str(exc)}, status=422)
        finally:
            cleanup()

    def _preview_heic(self, query: dict) -> None:
        """POST /preview/heic — HEIC/HEIF 사진 → 고화질 JPEG (편집기 미리보기·썸네일용).

        multipart(file) 또는 JSON(mediaId|path) 로 받아 pillow-heif → sips → ffmpeg 순으로
        고화질 JPEG 을 만들고 image/jpeg 로 돌려준다. ?format=json 이면 변환 정보만 준다.
        변환은 요청마다 임시 폴더에서 하고 반드시 지운다."""
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return self._send_json({"ok": False, "error": "본문이 비었습니다."}, status=400)
        if length > MAX_PREVIEW_BYTES:
            return self._send_json(
                {"ok": False, "error": "HEIC 파일이 너무 큽니다 (미리보기 상한 64MB)."}, status=413)
        try:
            src, name, fields, cleanup = self._ai_media(query)
        except RenderError as exc:
            return self._send_json({"ok": False, "error": str(exc)}, status=400)
        workdir = tempfile.mkdtemp(prefix="xynx_heic_")
        try:
            if not heic_looks_like(src):
                return self._send_json(
                    {"ok": False, "error": "HEIC/HEIF 파일이 아닙니다."}, status=415)
            out = os.path.join(workdir, "preview.jpg")
            engine = heic_to_jpeg(src, out, STATE.get("ffmpeg"))
            size = os.path.getsize(out)
            as_json = str(fields.get("format") or (query.get("format") or ["jpeg"])[0]).lower() in ("json", "info")
            dims: dict = {}
            try:
                from PIL import Image  # noqa: WPS433
                with Image.open(out) as im:
                    dims = {"width": im.width, "height": im.height}
            except Exception:  # noqa: BLE001 — 크기 정보는 없어도 변환 결과를 준다
                dims = {}
            if as_json:
                return self._send_json({"ok": True, "engine": engine, "bytes": size,
                                        "name": os.path.basename(name or "image.heic"),
                                        "contentType": HEIC_MIME, **dims})
            with open(out, "rb") as fh:
                data = fh.read()
            stem = os.path.splitext(os.path.basename(name or "image"))[0] or "image"
            return self._send_bytes(data, HEIC_MIME, filename=stem + ".jpg", extra={
                "X-Preview-Engine": engine, "X-Preview-Bytes": str(size),
                "X-Preview-Source": os.path.basename(name or ""),
            })
        except RenderError as exc:
            return self._send_json({"ok": False, "error": str(exc)}, status=422)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)
            cleanup()

    def _start_render(self, query: dict, media_paths: list[str], project: dict,
                      original_name: str, workdir: str | None = None,
                      bgm_path: str | None = None, pip_paths: dict | None = None,
                      track_paths: dict | None = None) -> None:
        base = os.path.splitext(os.path.basename(original_name))[0] or "shorts"
        out_dir = workdir or tempfile.mkdtemp(prefix="xynx_out_")
        out_path = os.path.join(out_dir, f"{base}_shorts.mp4")
        font_family = (query.get("fontFamily") or [None])[0]
        font_dir, font_file = guard_font_query((query.get("fontDir") or [None])[0],
                                               (query.get("fontFile") or [None])[0])
        async_req = str((query.get("async") or ["0"])[0]).lower() in ("1", "true", "yes")

        if async_req:
            job_id = _new_job()
            with JOBS_LOCK:
                JOBS[job_id].update({"out": out_path, "workdir": out_dir})
            thread = threading.Thread(
                target=_run_job,
                args=(job_id, media_paths, project, out_path, font_family, font_dir, font_file,
                      bgm_path, pip_paths, track_paths),
                daemon=True)
            thread.start()
            return self._send_json({"ok": True, "job": job_id, "state": "queued",
                                    "poll": f"/render?job={job_id}"}, status=202)

        with RENDER_SLOTS:
            result = render(media_paths, project, out_path, ffmpeg=STATE["ffmpeg"],
                            font_family=font_family, font_dir=font_dir,
                            font_file=font_file, bgm=bgm_path, pip_paths=pip_paths or {},
                            track_paths=track_paths or {})
            with JOBS_LOCK:
                STATE["renders"] += 1
        try:
            self._send_file(out_path, os.path.basename(out_path), extra={
                "X-Render-Info": json.dumps(result)   # ASCII 로 — 헤더는 latin-1 만 된다
            })
        finally:
            shutil.rmtree(out_dir, ignore_errors=True)

    def _help_page(self) -> None:
        html = """<!doctype html><html lang="ko"><meta charset="utf-8">
<title>XynxWebEditor 로컬 렌더러</title>
<style>body{font-family:system-ui,-apple-system,'Malgun Gothic',sans-serif;background:#0e0f13;
color:#e7e9ee;margin:0;padding:48px;line-height:1.7}code{background:#1b1e26;padding:2px 6px;
border-radius:6px}a{color:#7cd8ff}h1{font-size:22px}li{margin:4px 0}</style>
<h1>XynxWebEditor 로컬 렌더러가 실행 중입니다</h1>
<p>이 서버는 이 컴퓨터(127.0.0.1)에서만 열려 있습니다.</p>
<p><b><a href="/app/">▶ 편집기 열기 (/app/)</a></b> — 엔진과 같은 오리진이라 브라우저의 로컬 네트워크 차단 없이 바로 렌더할 수 있습니다.</p>
<ul>
<li><code>GET /health</code> — 상태 확인 (업로드 캐시 통계 포함)</li>
<li><code>GET /media-dir/list?path=&amp;q=</code> — 지정 미디어 폴더 목록 (<code>--media-dir</code>)</li>
<li><code>GET /upload/check?key=…</code> — 이미 올린 미디어인지 확인</li>
<li><code>POST /upload/chunk</code> — 4MB 청크 업로드 (헤더 X-Upload-*)</li>
<li><code>POST /render</code> — JSON(media 매핑) 또는 multipart(clip_0…)</li>
<li><code>POST /extract-audio</code> — 오디오만 추출</li>
<li><code>POST /auto-cut</code> — 무음 구간 자동 컷</li>
<li><code>POST /ai/chat</code> — 내장 AI 편집 채팅용 LLM 프록시</li>
<li><code>POST /mcp</code> — MCP 서버 (Claude·Cursor 원격 연결, 툴 22종)</li>
<li><code>/suno/*</code> — 공식 Suno MCP 연동 (OAuth PKCE 로그인 · 곡 생성 · 오디오 캐시)</li>
<li><code>GET /render?job=ID</code> — 진행률, <code>&amp;download=1</code> — 결과 다운로드</li>
</ul>
<p>웹 편집기를 열고 상단 배지가 <b>FFmpeg 연결됨</b>으로 바뀌는지 확인하세요.</p>
<p>터널(Cloudflare Tunnel · Tailscale Funnel)로 열었다면 <code>--auth-token</code> 으로 켜 둔 토큰을
편집기의 <b>렌더 엔진 설정 → 액세스 토큰</b>에도 넣어야 렌더·업로드가 됩니다.</p>
</html>"""
        return self._send_bytes(html.encode("utf-8"), "text/html; charset=utf-8")


# ---------------------------------------------------------------------------
# 실행
# ---------------------------------------------------------------------------

def build_server(host: str = HOST_DEFAULT, port: int = PORT_DEFAULT,
                 ffmpeg: str | None = None, font_family: str | None = None,
                 font_dir: str | None = None, font_file: str | None = None,
                 cache_dir: str | None = None,
                 auth_token: str | None = None,
                 media_dir: str | None = None) -> ThreadingHTTPServer:
    STATE["ffmpeg"] = ffmpeg or find_ffmpeg()
    STATE["ffmpeg_version"] = ffmpeg_version(STATE["ffmpeg"])
    STATE["ffprobe"] = find_ffprobe(STATE["ffmpeg"])
    family, _fdir = detect_font(font_family, font_dir)
    STATE["font_family"] = family
    STATE["font_file"] = find_font_file(font_file)
    default_cache = os.environ.get("XYNX_CACHE_DIR") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), ".media_cache")
    init_cache(os.path.abspath(cache_dir or default_cache))
    # 터널용 인증 토큰 · 지정 미디어 폴더 (인자 > 환경변수 > 없음)
    STATE["authToken"] = str(auth_token if auth_token is not None
                             else os.environ.get("XYNX_AUTH_TOKEN") or "").strip()
    raw_media = str(media_dir if media_dir is not None
                    else os.environ.get("XYNX_MEDIA_DIR") or "").strip()
    if raw_media:
        STATE["mediaDir"] = MediaDir.media_root(raw_media)
        # MCP 툴(mcp_server.py)도 같은 폴더를 보도록 환경변수에 반영한다
        os.environ["XYNX_MEDIA_DIR"] = STATE["mediaDir"]
    else:
        STATE["mediaDir"] = ""
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    return httpd


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="XynxWebEditor 로컬 렌더 서버")
    ap.add_argument("--host", default=HOST_DEFAULT, help="바인드 주소 (기본 127.0.0.1)")
    ap.add_argument("--port", type=int, default=PORT_DEFAULT, help=f"포트 (기본 {PORT_DEFAULT})")
    ap.add_argument("--ffmpeg", help="ffmpeg 실행 파일 경로")
    ap.add_argument("--font-family", help="자막 폰트 패밀리")
    ap.add_argument("--font-dir", help="폰트 디렉터리")
    ap.add_argument("--font-file", help="자막용 폰트 파일 경로")
    ap.add_argument("--cache-dir", help="업로드 미디어 캐시 폴더 (기본 local/.media_cache)")
    ap.add_argument("--auth-token", metavar="TOKEN",
                    help="터널 노출용 액세스 토큰 (또는 XYNX_AUTH_TOKEN) — 설정하면 /health·"
                         "정적 편집기를 뺀 모든 요청에 Authorization: Bearer 또는 X-Xynx-Token 필요")
    ap.add_argument("--media-dir", metavar="PATH",
                    help="편집할 로컬 미디어 폴더 (또는 XYNX_MEDIA_DIR) — GET /media-dir/list · MCP list_media_dir")
    args = ap.parse_args(argv)

    try:
        httpd = build_server(args.host, args.port, args.ffmpeg,
                             args.font_family, args.font_dir, args.font_file, args.cache_dir,
                             auth_token=args.auth_token, media_dir=args.media_dir)
    except RenderError as exc:
        print(f"오류: {exc}", file=sys.stderr)
        return 2
    except MediaDir.MediaDirError as exc:
        print(f"오류: {exc}", file=sys.stderr)
        return 2
    except OSError as exc:
        if getattr(exc, "errno", None) in (48, 98, 10048):
            print(f"오류: 포트 {args.port} 가 이미 사용 중입니다. 다른 포트로 실행하세요.", file=sys.stderr)
        else:
            print(f"오류: {exc}", file=sys.stderr)
        return 1

    host, port = httpd.server_address[0], httpd.server_address[1]
    print(f"XynxWebEditor 로컬 렌더러 v{VERSION}")
    print(f"  주소: http://{host}:{port}/   (health: /health)")
    print(f"  ffmpeg: {STATE['ffmpeg']}")
    print(f"  자막 폰트: {STATE['font_family']} ({STATE['font_file'] or '시스템 기본'})")
    print(f"  미디어 캐시: {STATE['cacheDir']} ({STATE['cacheCount']}개)")
    print(f"  미디어 폴더: {STATE['mediaDir'] or '지정 안 됨 (--media-dir)'}")
    if STATE["authToken"]:
        print("  인증: 켜짐 — Authorization: Bearer <토큰> 또는 X-Xynx-Token 헤더 필요")
        if host not in ("127.0.0.1", "localhost", "::1"):
            print("  (터널 주소로 공개됩니다 — 토큰을 잊으면 서버를 다시 켜 새 토큰을 만드세요)")
    else:
        print("  인증: 꺼짐 — 로컬 단독 실행 (터널로 열 때는 --auth-token 을 쓰세요)")
        if host not in ("127.0.0.1", "localhost", "::1"):
            print("  ⚠ 주의: 토큰 없이 외부 주소에 바인딩하면 누구나 렌더·MCP 를 쓸 수 있습니다.")
    print("  중지: Ctrl+C")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n종료합니다.")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
