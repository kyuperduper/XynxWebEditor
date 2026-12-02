#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Suno MCP 연동 자동 검증 — OAuth 2.0 PKCE + Streamable HTTP + /suno/* 라우트

검증 항목
  1.  RFC 9728 보호 자원 메타데이터 · RFC 8414 인가 서버 메타데이터 주소 규칙
  2.  동적 클라이언트 등록(RFC 7591) · PKCE S256 (verifier ↔ challenge)
  3.  인가 URL 파라미터(state·redirect_uri·resource·scope) · 콜백 코드 교환
  4.  refresh_token 갱신 · 401 재시도 · 토큰 파일 권한(0600, POSIX 한정 — Windows 는 건너뜀)
  5.  Streamable HTTP: initialize · Mcp-Session-Id · notifications/initialized(202)
  6.  tools/list — application/json 과 text/event-stream(SSE) 둘 다 파싱
  7.  tools/call — 하이픈/밑줄 툴 이름 후보 선택 · 결과(JSON·텍스트) 해석
  8.  곡 생성 → audio-wait 폴링 → audio_url · 오디오 내려받기/캐시 · 호스트 제한
  9.  local/server.py /suno/* — status · auth/start · callback · tools · generate ·
      poll · fetch · audio · logout (모의 Suno 로 실제 HTTP 왕복)
 10.  로그아웃 후 토큰 삭제 · 로그인 없이 생성하면 401(loginRequired)

사용:
  TMPDIR=/workspace/.tmp python3 tests/test_suno_mcp.py [--keep]
필요: python3 표준 라이브러리만 (외부 네트워크·Suno 계정 불필요)
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL = os.path.join(ROOT, "local")

PASS: list[str] = []
FAIL: list[str] = []
SKIP: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    tag = "" if not detail else " — " + detail
    if cond:
        PASS.append(name + tag)
        print(f"  ✅ {name}{tag}")
    else:
        FAIL.append(name + tag)
        print(f"  ❌ {name}{tag}")
    return bool(cond)


def skip(name: str, detail: str = "") -> None:
    tag = "" if not detail else " — " + detail
    SKIP.append(name + tag)
    print(f"  ⏭  {name}{tag} (건너뜀)")


def section(title: str) -> None:
    print(f"\n[{title}]")


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


# ---------------------------------------------------------------------------
# 모의 Suno (OAuth 인가 서버 + MCP + 오디오 CDN)
# ---------------------------------------------------------------------------

AUDIO_BYTES = b"ID3\x03\x00\x00\x00" + bytes(range(256)) * 40   # 약 10KB 가짜 MP3


class MockSuno:
    def __init__(self):
        self.port = 0
        self.clients: dict = {}
        self.codes: dict = {}
        self.access = "at-initial"
        self.refresh = "rt-initial"
        self.access_serial = 0
        self.calls: list = []
        self.authorize_hits: list = []
        self.token_hits: list = []
        self.revoked: list = []
        self.mcp_unauthorized = 0

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def issue(self, refresh: bool = True) -> tuple[str, str]:
        self.access_serial += 1
        self.access = f"at-{self.access_serial}"
        if refresh:
            self.refresh = f"rt-{self.access_serial}"
        return self.access, self.refresh


def make_handler(mock: MockSuno):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        # --- helpers ---------------------------------------------------
        def _json(self, payload, status=200, extra=None):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _body(self) -> bytes:
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            return self.rfile.read(n) if n else b""

        def _sse(self, payload, status=200):
            data = "event: message\ndata: " + json.dumps(payload, ensure_ascii=False) + "\n\n"
            raw = data.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        # --- GET -------------------------------------------------------
        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            path, query = parsed.path, urllib.parse.parse_qs(parsed.query)
            if path == "/.well-known/oauth-protected-resource/mcp":
                return self._json({
                    "resource": mock.base + "/mcp",
                    "authorization_servers": [mock.base + "/oauth"],
                    "bearer_methods_supported": ["header"],
                    "scopes_supported": ["api:v0", "credits:spend", "download", "library:read",
                                         "offline_access", "profile:read"],
                })
            if path == "/oauth/.well-known/oauth-authorization-server":
                return self._json({
                    "issuer": mock.base + "/oauth",
                    "authorization_endpoint": mock.base + "/oauth/authorize/",
                    "token_endpoint": mock.base + "/oauth/token/",
                    "registration_endpoint": mock.base + "/oauth/register/",
                    "revocation_endpoint": mock.base + "/oauth/revoke_token/",
                    "response_types_supported": ["code"],
                    "grant_types_supported": ["authorization_code", "refresh_token"],
                    "code_challenge_methods_supported": ["S256"],
                    "token_endpoint_auth_methods_supported": ["none"],
                    "scopes_supported": ["api:v0", "credits:spend", "download", "library:read",
                                         "offline_access", "profile:read"],
                })
            if path == "/oauth/authorize/":
                mock.authorize_hits.append(query)
                code = "code-" + b64url(os.urandom(6))
                mock.codes[code] = {
                    "client_id": (query.get("client_id") or [""])[0],
                    "redirect_uri": (query.get("redirect_uri") or [""])[0],
                    "challenge": (query.get("code_challenge") or [""])[0],
                    "scope": (query.get("scope") or [""])[0],
                    "method": (query.get("code_challenge_method") or [""])[0],
                }
                state = (query.get("state") or [""])[0]
                redirect = mock.codes[code]["redirect_uri"]
                location = redirect + "?" + urllib.parse.urlencode({"code": code, "state": state})
                self.send_response(302)
                self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if path.startswith("/audio/"):
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(len(AUDIO_BYTES)))
                self.end_headers()
                self.wfile.write(AUDIO_BYTES)
                return
            return self._json({"ok": False, "error": "not found", "path": path}, 404)

        # --- POST ------------------------------------------------------
        def do_POST(self):
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            raw = self._body()
            if path == "/oauth/register/":
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    return self._json({"error": "invalid_client_metadata"}, 400)
                client_id = "dcr-" + b64url(os.urandom(6))
                mock.clients[client_id] = body
                return self._json({
                    "client_id": client_id,
                    "client_name": body.get("client_name", ""),
                    "redirect_uris": body.get("redirect_uris", []),
                    "grant_types": body.get("grant_types", []),
                    "response_types": body.get("response_types", []),
                    "token_endpoint_auth_method": "none",
                    "scope": body.get("scope", ""),
                }, 201)
            if path == "/oauth/token/":
                form = urllib.parse.parse_qs(raw.decode("utf-8"))
                grant = (form.get("grant_type") or [""])[0]
                mock.token_hits.append(form)
                if grant == "authorization_code":
                    code = (form.get("code") or [""])[0]
                    entry = mock.codes.get(code)
                    if not entry:
                        return self._json({"error": "invalid_grant"}, 400)
                    verifier = (form.get("code_verifier") or [""])[0]
                    challenge = b64url(hashlib.sha256(verifier.encode("ascii")).digest())
                    if challenge != entry["challenge"] or (form.get("redirect_uri") or [""])[0] != entry["redirect_uri"]:
                        return self._json({"error": "invalid_grant", "error_description": "PKCE 실패"}, 400)
                    mock.codes.pop(code, None)
                    at, rt = mock.issue()
                    return self._json({"access_token": at, "refresh_token": rt, "token_type": "Bearer",
                                       "expires_in": 3600, "scope": entry["scope"]})
                if grant == "refresh_token":
                    if (form.get("refresh_token") or [""])[0] != mock.refresh:
                        return self._json({"error": "invalid_grant"}, 400)
                    at, rt = mock.issue()
                    return self._json({"access_token": at, "refresh_token": rt, "token_type": "Bearer",
                                       "expires_in": 3600, "scope": "api:v0 offline_access"})
                return self._json({"error": "unsupported_grant_type"}, 400)
            if path == "/oauth/revoke_token/":
                form = urllib.parse.parse_qs(raw.decode("utf-8"))
                mock.revoked.append(form)
                return self._json({})
            if path == "/mcp":
                return self._mcp(raw)
            return self._json({"ok": False, "error": "not found", "path": path}, 404)

        def _mcp(self, raw: bytes):
            auth = self.headers.get("Authorization") or ""
            if auth != "Bearer " + mock.access:
                mock.mcp_unauthorized += 1
                return self._json({"error": "sign in to Suno to use this server"}, 401,
                                  {"WWW-Authenticate": 'Bearer resource_metadata="%s/.well-known/oauth-protected-resource/mcp"' % mock.base})
            try:
                msg = json.loads(raw.decode("utf-8"))
            except ValueError:
                return self._json({"jsonrpc": "2.0", "id": None,
                                   "error": {"code": -32700, "message": "parse error"}}, 400)
            method = msg.get("method")
            mid = msg.get("id")
            mock.calls.append({"method": method, "params": msg.get("params"), "session": self.headers.get("Mcp-Session-Id")})
            if method == "initialize":
                return self._json({"jsonrpc": "2.0", "id": mid, "result": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "mock-suno", "version": "1.0"},
                }}, 200, {"Mcp-Session-Id": "sess-1"})
            if method == "notifications/initialized":
                self.send_response(202)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if method == "tools/list":
                tools = [
                    {"name": "audio-create", "description": "Create a song",
                     "inputSchema": {"type": "object", "required": ["prompt"], "properties": {
                         "prompt": {"type": "string"}, "tags": {"type": "string"},
                         "lyrics": {"type": "string"}, "title": {"type": "string"},
                         "make_instrumental": {"type": "boolean"}}}},
                    {"name": "audio-wait", "description": "Wait for clips",
                     "inputSchema": {"type": "object", "properties": {
                         "ids": {"type": "array", "items": {"type": "string"}},
                         "timeout": {"type": "number"}}}},
                    {"name": "audio-retrieve", "description": "Get a clip",
                     "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}}}},
                    {"name": "audio-download", "description": "Download mp3",
                     "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}}}},
                    {"name": "account-usage", "description": "Credits",
                     "inputSchema": {"type": "object", "properties": {}}},
                ]
                return self._sse({"jsonrpc": "2.0", "id": mid, "result": {"tools": tools}})
            if method == "tools/call":
                params = msg.get("params") or {}
                name = params.get("name")
                args = params.get("arguments") or {}
                if name == "audio-create":
                    if not args.get("prompt"):
                        return self._json({"jsonrpc": "2.0", "id": mid, "result": {
                            "isError": True, "content": [{"type": "text", "text": "prompt is required"}]}})
                    clips = {"clips": [{"id": "clip-1", "status": "processing", "title": args.get("title") or "Mock"}],
                             "batch_id": "batch-1"}
                    return self._json({"jsonrpc": "2.0", "id": mid, "result": {
                        "content": [{"type": "text", "text": json.dumps(clips)}]}})
                if name == "audio-wait":
                    ids = args.get("ids") or []
                    clips = [{"id": i, "status": "complete", "audio_url": mock.base + "/audio/test.mp3",
                              "title": "Mock Track", "duration": 12.5,
                              "image_url": mock.base + "/audio/cover.jpg"} for i in ids] or []
                    return self._sse({"jsonrpc": "2.0", "id": mid, "result": {
                        "content": [{"type": "text", "text": json.dumps({"clips": clips})}]}})
                if name == "audio-retrieve":
                    cid = args.get("id") or "clip-1"
                    return self._json({"jsonrpc": "2.0", "id": mid, "result": {
                        "structuredContent": {"id": cid, "status": "complete",
                                              "audio_url": mock.base + "/audio/test.mp3",
                                              "duration": 9, "title": "Retrieved"}}})
                return self._json({"jsonrpc": "2.0", "id": mid, "result": {
                    "content": [{"type": "text", "text": "{\"credits\": 42}"}]}})
            return self._json({"jsonrpc": "2.0", "id": mid,
                               "error": {"code": -32601, "message": "method not found"}}, 200)

    return Handler


def start_mock(mock: MockSuno) -> ThreadingHTTPServer:
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(mock))
    httpd.daemon_threads = True
    mock.port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirect)


def http_no_redirect(url: str, timeout: float = 20):
    """302 를 따라가지 않고 상태·헤더만 본다 (OAuth 인가 화면 확인용)."""
    try:
        with _NO_REDIRECT_OPENER.open(urllib.request.Request(url), timeout=timeout) as res:
            return res.status, dict(res.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers or {})


def http_json(url: str, method: str = "GET", body=None, headers=None, timeout: float = 20):
    data = None
    hdrs = dict(headers or {})
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read()
            try:
                return res.status, json.loads(raw), dict(res.headers)
            except ValueError:
                return res.status, raw, dict(res.headers)
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        try:
            return exc.code, json.loads(raw), dict(exc.headers)
        except ValueError:
            return exc.code, raw, dict(exc.headers)


# ---------------------------------------------------------------------------
# 본문
# ---------------------------------------------------------------------------

def main() -> int:
    keep = "--keep" in sys.argv
    work = tempfile.mkdtemp(prefix="xynx-suno-test-")
    mock = MockSuno()
    httpd = start_mock(mock)
    os.environ["XYNX_SUNO_HOME"] = os.path.join(work, "home")
    os.environ["XYNX_SUNO_RESOURCE"] = mock.base + "/mcp"
    os.environ["XYNX_SUNO_AUDIO_HOSTS"] = "127.0.0.1,localhost"
    os.environ.pop("SUNO_CLIENT_ID", None)
    sys.path.insert(0, LOCAL)
    import suno_mcp  # noqa: E402
    import server  # noqa: E402

    print("Suno MCP 연동 검증")
    print(f"  모의 Suno: {mock.base}")

    # 1) 메타데이터 주소 규칙
    section("메타데이터 · PKCE")
    check("/mcp → 보호 자원 메타데이터 경로",
          suno_mcp.resource_metadata_url("https://api.suno.com/mcp")
          == "https://api.suno.com/.well-known/oauth-protected-resource/mcp",
          suno_mcp.resource_metadata_url("https://api.suno.com/mcp"))
    check("/mcp/v2 → 경로 유지",
          suno_mcp.resource_metadata_url("https://api.suno.com/mcp/v2")
          == "https://api.suno.com/.well-known/oauth-protected-resource/mcp/v2")

    disco = suno_mcp.discover()
    check("discover — 인가 서버", disco["authorization_servers"] == [mock.base + "/oauth"], str(disco))
    meta = suno_mcp.auth_server_metadata(disco["authorization_servers"][0])
    check("인가 서버 메타데이터 — token/registration/revocation",
          meta["token_endpoint"].endswith("/oauth/token/") and meta["registration_endpoint"]
          and meta["revocation_endpoint"], meta["token_endpoint"])
    check("PKCE S256 지원 확인", "S256" in meta["code_challenge_methods_supported"])

    verifier, challenge = suno_mcp.make_pkce()
    check("PKCE — verifier S256 == challenge",
          b64url(hashlib.sha256(verifier.encode()).digest()) == challenge)

    section("OAuth 로그인 흐름")
    origin = "http://127.0.0.1:" + str(free_port())
    begun = suno_mcp.begin_auth(origin, app_origin="https://kyuperduper.github.io")
    check("begin_auth — authUrl", begun.get("authUrl", "").startswith(mock.base + "/oauth/authorize/"), begun.get("authUrl", "")[:90])
    qs = urllib.parse.parse_qs(urllib.parse.urlparse(begun["authUrl"]).query)
    check("인가 URL — state·PKCE·resource·scope",
          bool(qs.get("state")) and qs.get("code_challenge_method") == ["S256"]
          and qs.get("resource") == [mock.base + "/mcp"] and "offline_access" in qs.get("scope", [""])[0])
    check("redirect_uri 는 엔진 오리진", qs.get("redirect_uri") == [origin + "/suno/auth/callback"], str(qs.get("redirect_uri")))
    check("동적 클라이언트 등록 — client_id", begun.get("clientId", "").startswith("dcr-"), begun.get("clientId", ""))

    # authorize (사용자 승인 화면 대신 302)
    status, headers = http_no_redirect(begun["authUrl"])
    check("authorize 302", status in (302, 200), str(status))
    location = headers.get("Location") or headers.get("location") or ""
    cb = urllib.parse.parse_qs(urllib.parse.urlparse(location).query)
    code = (cb.get("code") or [""])[0]
    check("authorize → 코드 발급", bool(code), location[:80])
    check("state 왕복", (cb.get("state") or [""])[0] == qs["state"][0])

    done = suno_mcp.complete_auth(code, qs["state"][0])
    check("코드 → 토큰 교환", done.get("ok") and done.get("resource") == mock.base + "/mcp", str(done))
    tokens = suno_mcp.connection()
    check("토큰 저장(연결됨·refresh 보유)", tokens["connected"] and tokens["hasRefreshToken"], str(tokens)[:120])
    token_file = suno_mcp.token_path()
    if os.name == "posix":
        mode = os.stat(token_file).st_mode & 0o777
        check("토큰 파일 권한 0600", mode == 0o600, oct(mode))
    else:
        # Windows 에는 POSIX 권한 비트가 없다 — os.stat 은 0o666 같은 합성값을 돌려준다.
        # 실제 보호는 ACL(소유자 전용)로 확인해야 하므로 여기서 실패로 만들지 않는다.
        skip("토큰 파일 권한 0600", f"{os.name} — POSIX 비트 없음(ACL 별도 확인)")
    raw = open(token_file, encoding="utf-8").read()
    check("토큰 파일에 access/refresh 만 저장(비밀번호 없음)",
          "at-" in raw and "rt-" in raw and "password" not in raw)
    check("appOrigin 보존", done.get("appOrigin") == "https://kyuperduper.github.io", str(done.get("appOrigin")))

    # 잘못된 state
    try:
        suno_mcp.complete_auth("code-x", "wrong-state")
        check("state 불일치 거부", False)
    except suno_mcp.SunoError as exc:
        check("state 불일치 거부", exc.code == "bad_state", exc.code)

    # 2) MCP
    section("Streamable HTTP MCP")
    client = suno_mcp.McpClient()
    info = client.initialize()
    check("initialize — serverInfo", info.get("serverInfo", {}).get("name") == "mock-suno", str(info))
    check("Mcp-Session-Id 유지", client.session_id == "sess-1", client.session_id)
    check("notifications/initialized 전송", any(c["method"] == "notifications/initialized" for c in mock.calls))

    tools = client.list_tools(refresh=True)
    names = [t["name"] for t in tools]
    check("tools/list — SSE 파싱", "audio-create" in names and len(tools) == 5, ",".join(names))
    picked = suno_mcp.pick_tool(tools, suno_mcp.CREATE_NAMES, ("create", "audio"))
    check("툴 이름 후보 선택(하이픈)", picked and picked["name"] == "audio-create")
    check("밑줄 표기도 인식", suno_mcp.pick_tool(
        [{"name": "audio_create"}, {"name": "other"}], suno_mcp.CREATE_NAMES)["name"] == "audio_create")
    args = suno_mcp.build_generate_args(picked, {"prompt": "밤 도시", "style": "synthpop", "instrumental": True,
                                                 "title": "Midnight", "bpm": 92})
    check("입력 스키마에 맞춘 인자(tags·make_instrumental)",
          args.get("prompt") == "밤 도시" and args.get("tags") == "synthpop"
          and args.get("make_instrumental") is True and args.get("title") == "Midnight", json.dumps(args, ensure_ascii=False))
    check("인스트루멘탈이면 가사 제거", "lyrics" not in args)

    result = client.call_tool("account-usage", {})
    check("tools/call — 텍스트 결과 해석", suno_mcp.extract_payload(result).get("credits") == 42)

    section("곡 생성 · 오디오")
    gen = suno_mcp.generate({"prompt": "새벽 도시 신스팝", "style": "synthpop", "instrumental": True, "title": "Midnight"})
    check("generate — 곡 id", gen.get("ids") == ["clip-1"], str(gen.get("ids")))
    check("generate — 툴 이름 기록", gen.get("tool") == "audio-create", str(gen.get("tool")))
    call = [c for c in mock.calls if c["method"] == "tools/call" and (c["params"] or {}).get("name") == "audio-create"]
    check("audio-create 인자 전달", call and call[-1]["params"]["arguments"].get("prompt") == "새벽 도시 신스팝",
          json.dumps(call[-1]["params"]["arguments"], ensure_ascii=False) if call else "")

    poll = suno_mcp.poll(["clip-1"], timeout=5)
    check("poll — 완료·audio_url", poll.get("done") and poll["clips"][0]["audioUrl"].endswith("/audio/test.mp3"),
          str(poll["clips"][0])[:120])
    check("poll — 길이(초)", abs(poll["clips"][0]["duration"] - 12.5) < 0.01)

    audio = suno_mcp.download_audio(poll["clips"][0]["audioUrl"], name="Midnight")
    check("오디오 내려받기", os.path.getsize(audio["path"]) == len(AUDIO_BYTES), audio["path"])
    check("오디오 캐시 조회", suno_mcp.cached_audio(audio["id"]) == audio["path"])
    cache_before = mtime_before = os.stat(audio["path"]).st_mtime_ns
    again = suno_mcp.download_audio(poll["clips"][0]["audioUrl"])
    check("같은 URL 은 캐시 재사용", os.stat(again["path"]).st_mtime_ns == mtime_before)
    check("Suno 가 아닌 호스트 거부", _raises(lambda: suno_mcp.download_audio("https://evil.example/x.mp3"), "bad_audio_url"))

    section("토큰 갱신")
    store = suno_mcp.STORE.load()
    store["tokens"]["expiresAt"] = time.time() - 10
    suno_mcp.STORE.save()
    old_access = mock.access
    fresh = suno_mcp.access_token()
    check("만료 토큰 자동 갱신", fresh != old_access and fresh == mock.access, f"{old_access} → {fresh}")
    store = suno_mcp.STORE.load()
    store["tokens"]["expiresAt"] = time.time() + 3600
    suno_mcp.STORE.save()

    # 401 → refresh 재시도
    mock.access = "at-server-rotated"
    mock.refresh = "rt-server-rotated"
    store = suno_mcp.STORE.load()
    store["tokens"]["accessToken"] = "at-stale"
    store["tokens"]["refreshToken"] = "rt-server-rotated"
    store["tokens"]["expiresAt"] = time.time() + 1800
    suno_mcp.STORE.save()
    tools = suno_mcp.McpClient().list_tools(refresh=True)
    check("401 → refresh 후 재시도", len(tools) == 5 and mock.mcp_unauthorized >= 1,
          f"401 {mock.mcp_unauthorized}회")

    # 3) server.py 라우트
    section("/suno/* 라우트 (local/server.py)")
    cache_dir = os.path.join(work, "cache")
    httpd2 = server.build_server("127.0.0.1", 0, cache_dir=cache_dir)
    port = httpd2.server_address[1]
    threading.Thread(target=httpd2.serve_forever, daemon=True).start()
    api = f"http://127.0.0.1:{port}"

    status, body, _ = http_json(api + "/suno")
    check("GET /suno — 안내", status == 200 and body.get("ok") and "authUrl" not in str(body))

    status, body, _ = http_json(api + "/suno/status")
    check("GET /suno/status — 연결됨", status == 200 and body.get("connected") is True
          and body.get("backend") == "engine", str(body)[:140])
    check("status — 콜백 오리진 계산", body.get("callbackOrigin", "").startswith("http://127.0.0.1:"), body.get("callbackOrigin", ""))

    status, body, _ = http_json(api + "/suno/tools")
    check("GET /suno/tools — 툴 목록", status == 200 and body.get("count") == 5 and body.get("generate") == "audio-create",
          str(body.get("count")))

    status, body, _ = http_json(api + "/suno/generate", "POST",
                                {"prompt": "로파이 비트", "style": "lofi", "instrumental": True})
    check("POST /suno/generate — id", status == 200 and body.get("ids") == ["clip-1"], str(body)[:120])
    ids = ",".join(body.get("ids") or [])
    status, body, _ = http_json(api + "/suno/generate?ids=" + urllib.parse.quote(ids) + "&timeout=5")
    check("GET /suno/generate?ids — 완료", status == 200 and body.get("done") and body["clips"][0]["audioUrl"],
          str(body)[:120])

    audio_url = body["clips"][0]["audioUrl"]
    status, payload, headers = http_json(api + "/suno/fetch", "POST", {"url": audio_url, "name": "로파이"})
    check("POST /suno/fetch — 로컬 캐시", status == 200 and payload.get("size") == len(AUDIO_BYTES), str(payload)[:120])
    audio_path = api + payload.get("url", "")
    req = urllib.request.Request(audio_path)
    with urllib.request.urlopen(req, timeout=10) as res:
        data = res.read()
        ctype = res.headers.get("Content-Type")
        suno_id = res.headers.get("X-Suno-Audio-Id")
    check("GET /suno/audio/<id> — 바이트/타입", data == AUDIO_BYTES and ctype == "audio/mpeg", ctype)
    check("X-Suno-Audio-Id 노출", bool(suno_id), str(suno_id))
    status, _body, _ = http_json(api + "/suno/audio?url=" + urllib.parse.quote("https://evil.example/a.mp3"))
    check("GET /suno/audio?url= — 외부 호스트 거부", status == 400, str(status))
    status, _body, _ = http_json(api + "/suno/audio/deadbeef")
    check("없는 오디오 id → 404", status == 404, str(status))

    # 로그아웃 → 로그인 필요
    status, body, _ = http_json(api + "/suno/auth/logout", "POST", {})
    check("POST /suno/auth/logout", status == 200 and body.get("ok") is True, str(body)[:100])
    status, body, _ = http_json(api + "/suno/tools")
    check("로그아웃 후 /suno/tools → 401", status == 401 and body.get("loginRequired") is True, str(status))
    status, body, _ = http_json(api + "/suno/generate", "POST", {"prompt": "x"})
    check("로그아웃 후 생성 → 401", status == 401, str(status))
    check("로그아웃 시 토큰 삭제", suno_mcp.connection()["connected"] is False)

    # 4) 로그인 시작·콜백 라우트
    section("로그인 시작 · 콜백 라우트")
    app_origin = "https://kyuperduper.github.io"
    status, body, _ = http_json(api + "/suno/auth/start", "POST",
                                {"origin": app_origin, "redirect": f"http://127.0.0.1:{port}"})
    check("POST /suno/auth/start", status == 200 and body.get("authUrl", "").startswith(mock.base),
          str(body)[:120])
    check("콜백은 엔진 오리진", body.get("redirectUri") == f"http://127.0.0.1:{port}/suno/auth/callback",
          str(body.get("redirectUri")))
    qs2 = urllib.parse.parse_qs(urllib.parse.urlparse(body["authUrl"]).query)
    state2 = qs2["state"][0]
    status, headers = http_no_redirect(body["authUrl"])
    location = headers.get("Location") or ""
    code2 = (urllib.parse.parse_qs(urllib.parse.urlparse(location).query).get("code") or [""])[0]

    with urllib.request.urlopen(api + "/suno/auth/callback?" + urllib.parse.urlencode(
            {"code": code2, "state": state2}), timeout=20) as res:
        page = res.read().decode("utf-8")
        ptype = res.headers.get("Content-Type")
    check("GET /suno/auth/callback — HTML", ptype.startswith("text/html") and "Suno" in page, ptype)
    check("콜백 페이지 — opener postMessage", "postMessage" in page and "xynx-suno-auth" in page)
    check("콜백 페이지 — 편집기 오리진으로만 전송", app_origin in page, app_origin)
    check("콜백 → 토큰 저장", suno_mcp.connection()["connected"] is True)

    with urllib.request.urlopen(api + "/suno/auth/callback?code=x&state=bad", timeout=20) as res:
        page = res.read().decode("utf-8")
    check("잘못된 state 콜백 — 실패 안내", "연결 실패" in page or "만료" in page)

    # 5) 엔진 CORS (정적 호스팅 편집기에서 호출)
    req = urllib.request.Request(api + "/suno/status", headers={"Origin": app_origin})
    with urllib.request.urlopen(req, timeout=10) as res:
        check("CORS — Origin 반사", res.headers.get("Access-Control-Allow-Origin") == app_origin,
              str(res.headers.get("Access-Control-Allow-Origin")))

    httpd2.shutdown()

    # 정리
    httpd.shutdown()
    print()
    print(f"통과 {len(PASS)} · 실패 {len(FAIL)} · 건너뜀 {len(SKIP)}")
    if FAIL:
        print("\n실패 목록:")
        for item in FAIL:
            print("  -", item)
    if not keep:
        shutil.rmtree(work, ignore_errors=True)
    return 0 if not FAIL else 1


def _raises(fn, code: str) -> bool:
    try:
        fn()
        return False
    except Exception as exc:  # noqa: BLE001
        return getattr(exc, "code", "") == code


if __name__ == "__main__":
    raise SystemExit(main())
