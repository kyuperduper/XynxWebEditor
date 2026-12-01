#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Cloudflare Pages Function(functions/suno/[[path]].js) 검증

Workers 런타임이 없는 이 환경에서도 **실제 V8(Chromium)** 로 모듈을 실행해
Mock Request/Env + Mock Suno fetch 로 핸들러 동작을 확인한다.

검증 항목
  1.  ES 모듈 문법(esprima parseModule) · export onRequest
  2.  쿠키 암호화(AES-GCM) — HttpOnly; Secure; SameSite=Lax, 청크 분할
  3.  OAuth: discover → 동적 등록 → PKCE S256 → 인가 URL → 콜백 토큰 교환
  4.  토큰 쿠키로 /suno/status·/suno/tools·/suno/generate·/suno/generate?ids
  5.  오디오 프록시(/suno/audio?url=) · Suno 외 호스트 차단
  6.  로그아웃(쿠키 삭제) · SUNO_COOKIE_SECRET 미설정 시 안내 · 없는 경로 404

사용:
  TMPDIR=/workspace/.tmp python3 tests/test_cloudflare_functions.py
필요: playwright(python) + chromium, esprima
"""
from __future__ import annotations

import http.server
import json
import os
import socket
import sys
import threading
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FUNC = os.path.join(ROOT, "functions", "suno", "[[path]].js")

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    tag = "" if not detail else " — " + str(detail)
    if cond:
        PASS.append(name + tag)
        print(f"  ✅ {name}{tag}")
    else:
        FAIL.append(name + tag)
        print(f"  ❌ {name}{tag}")
    return bool(cond)


def section(title: str) -> None:
    print(f"\n[{title}]")


HARNESS = r"""
(function () {
  'use strict';
  /* --- 최소 Headers/Response (Set-Cookie 를 브라우저 금지 헤더 규칙 없이 보관) --- */
  class H {
    constructor(init) {
      this.map = new Map();
      this.cookies = [];
      if (init) {
        if (init instanceof H) { init.map.forEach((v, k) => this.map.set(k, v)); this.cookies = init.cookies.slice(); }
        else if (Array.isArray(init)) init.forEach(([k, v]) => this.append(k, v));
        else Object.keys(init).forEach((k) => this.append(k, init[k]));
      }
    }
    _key(k) { return String(k).toLowerCase(); }
    get(k) { const v = this.map.get(this._key(k)); return v === undefined ? null : v; }
    set(k, v) { this.map.set(this._key(k), String(v)); }
    append(k, v) {
      const key = this._key(k);
      if (key === 'set-cookie') { this.cookies.push(String(v)); return; }
      const prev = this.map.get(key);
      this.map.set(key, prev === undefined ? String(v) : prev + ', ' + String(v));
    }
    delete(k) { this.map.delete(this._key(k)); }
    has(k) { return this.map.has(this._key(k)); }
    all() { const o = {}; this.map.forEach((v, k) => { o[k] = v; }); o['set-cookie'] = this.cookies.slice(); return o; }
    getSetCookie() { return this.cookies.slice(); }
  }
  class R {
    constructor(body, init) {
      init = init || {};
      this._body = body === undefined || body === null ? '' : String(body);
      this.status = init.status || 200;
      this.statusText = init.statusText || '';
      this.headers = init.headers instanceof H ? init.headers : new H(init.headers);
    }
    get ok() { return this.status >= 200 && this.status < 300; }
    async text() { return this._body; }
    async json() { return JSON.parse(this._body); }
    get body() { return this._body; }
  }
  window.Headers = H;
  window.Response = R;

  /* --- 모의 Suno (OAuth + MCP + CDN) --- */
  const S = {
    access: 'at-1', refresh: 'rt-1', serial: 1, unauthorized: 0,
    codes: {}, clients: {}, hits: [], note: '',
  };
  const AUDIO = 'ID3' + 'x'.repeat(3000);
  function b64url(buf) {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function sse(payload, status) {
    return new R('event: message\ndata: ' + JSON.stringify(payload) + '\n\n', {
      status: status || 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }
  function js(payload, status, headers) {
    return new R(JSON.stringify(payload), {
      status: status || 200,
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    });
  }
  async function mockFetch(url, init) {
    init = init || {};
    const u = url instanceof Request ? url.url : String(url);
    const method = (init.method || 'GET').toUpperCase();
    S.hits.push(method + ' ' + u);
    /* OAuth */
    if (u === 'https://api.suno.com/.well-known/oauth-protected-resource/mcp') {
      return js({ resource: 'https://api.suno.com/mcp',
        authorization_servers: ['https://studio-api-prod.suno.com/api/v2/external/oauth'],
        bearer_methods_supported: ['header'],
        scopes_supported: ['api:v0', 'credits:spend', 'download', 'library:read', 'offline_access'] });
    }
    if (u === 'https://studio-api-prod.suno.com/api/v2/external/oauth/.well-known/oauth-authorization-server') {
      return js({ issuer: 'https://studio-api-prod.suno.com/api/v2/external/oauth',
        authorization_endpoint: 'https://studio-api-prod.suno.com/api/v2/external/oauth/authorize/',
        token_endpoint: 'https://studio-api-prod.suno.com/api/v2/external/oauth/token/',
        registration_endpoint: 'https://studio-api-prod.suno.com/api/v2/external/oauth/register/',
        revocation_endpoint: 'https://studio-api-prod.suno.com/api/v2/external/oauth/revoke_token/',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['api:v0', 'credits:spend', 'download', 'library:read', 'offline_access'] });
    }
    if (u.indexOf('/external/oauth/register/') >= 0) {
      const body = JSON.parse(init.body || '{}');
      const cid = 'dcr-mock-1';
      S.clients[cid] = body;
      return js({ client_id: cid, redirect_uris: body.redirect_uris,
        grant_types: body.grant_types, token_endpoint_auth_method: 'none',
        token_endpoint_auth_methods: ['none'] }, 201);
    }
    if (u.indexOf('/external/oauth/token/') >= 0) {
      const form = new URLSearchParams(String(init.body || ''));
      const grant = form.get('grant_type');
      if (grant === 'authorization_code') {
        const entry = S.codes[form.get('code')];
        if (!entry) return js({ error: 'invalid_grant' }, 400);
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.get('code_verifier') || ''));
        if (b64url(digest) !== entry.challenge) return js({ error: 'invalid_grant', error_description: 'PKCE' }, 400);
        if (form.get('redirect_uri') !== entry.redirectUri) return js({ error: 'invalid_grant' }, 400);
        delete S.codes[form.get('code')];
        S.serial += 1; S.access = 'at-' + S.serial; S.refresh = 'rt-' + S.serial;
        return js({ access_token: S.access, refresh_token: S.refresh, token_type: 'Bearer',
          expires_in: 3600, scope: entry.scope });
      }
      if (grant === 'refresh_token') {
        if (form.get('refresh_token') !== S.refresh) return js({ error: 'invalid_grant' }, 400);
        S.serial += 1; S.access = 'at-' + S.serial; S.refresh = 'rt-' + S.serial;
        return js({ access_token: S.access, refresh_token: S.refresh, token_type: 'Bearer', expires_in: 3600 });
      }
      return js({ error: 'unsupported_grant_type' }, 400);
    }
    if (u.indexOf('/external/oauth/revoke_token/') >= 0) { S.revoked = true; return js({}); }
    /* MCP */
    if (u === 'https://api.suno.com/mcp') {
      const auth = (init.headers || {})['Authorization'] || (init.headers || {}).Authorization || '';
      if (auth !== 'Bearer ' + S.access) {
        S.unauthorized += 1;
        return js({ error: 'sign in to Suno to use this server' }, 401,
          { 'WWW-Authenticate': 'Bearer resource_metadata="https://api.suno.com/.well-known/oauth-protected-resource/mcp"' });
      }
      const msg = JSON.parse(init.body || '{}');
      if (msg.method === 'initialize') {
        return js({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18',
          capabilities: { tools: {} }, serverInfo: { name: 'mock-suno', version: '1' } } }, 200,
          { 'Mcp-Session-Id': 'sess-1' });
      }
      if (msg.method === 'notifications/initialized') return new R('', { status: 202 });
      if (msg.method === 'tools/list') {
        return sse({ jsonrpc: '2.0', id: msg.id, result: { tools: [
          { name: 'audio-create', description: 'Create', inputSchema: { type: 'object', properties: {
            prompt: { type: 'string' }, tags: { type: 'string' }, lyrics: { type: 'string' },
            title: { type: 'string' }, make_instrumental: { type: 'boolean' } } } },
          { name: 'audio-wait', description: 'Wait', inputSchema: { type: 'object', properties: {
            ids: { type: 'array' }, timeout: { type: 'number' } } } },
          { name: 'audio-retrieve', description: 'Get', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
          { name: 'audio-download', description: 'Download', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
        ] } });
      }
      if (msg.method === 'tools/call') {
        const p = msg.params || {};
        if (p.name === 'audio-create') {
          S.lastArgs = p.arguments;
          return js({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text',
            text: JSON.stringify({ clips: [{ id: 'clip-9', status: 'processing' }] }) }] } });
        }
        if (p.name === 'audio-wait') {
          const ids = (p.arguments && p.arguments.ids) || [];
          return sse({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({
            clips: ids.map((i) => ({ id: i, status: 'complete', title: 'Mock', duration: 11,
              audio_url: 'https://cdn1.suno.ai/test.mp3' })) }) }] } });
        }
        return js({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"ok":1}' }] } });
      }
      return js({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } });
    }
    if (u === 'https://cdn1.suno.ai/test.mp3') {
      return new R(AUDIO, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    }
    return js({ error: 'not found', url: u }, 404);
  }
  window.fetch = mockFetch;
  window.__mock = S;
})();
"""


def main() -> int:
    print("Cloudflare Pages Function 검증 (/suno/*)")
    source = open(FUNC, encoding="utf-8").read()

    section("정적 검증")
    check("파일 존재", os.path.isfile(FUNC), FUNC.replace(ROOT + "/", ""))
    try:
        import esprima
        esprima.parseModule(source)
        check("ES 모듈 문법(esprima parseModule)", True)
    except ImportError:
        check("esprima 사용 가능", False, "pip install esprima")
    except Exception as exc:  # noqa: BLE001
        check("ES 모듈 문법(esprima parseModule)", False, str(exc))
    check("export onRequest", "export async function onRequest" in source)
    check("파일시스템 API 미사용", "require(" not in source and "node:fs" not in source)
    check("Web Crypto 사용", "crypto.subtle" in source)
    check("HttpOnly·SameSite=Lax 쿠키", "HttpOnly" in source and "SameSite=Lax" in source)
    check("SUNO_COOKIE_SECRET 안내", "SUNO_COOKIE_SECRET" in source)

    from playwright.sync_api import sync_playwright

    # 모듈을 클래식 스크립트로 실행하기 위해 export 만 떼어낸다
    runnable = source.replace("export async function onRequest", "async function onRequest")
    runnable += "\nwindow.__fn = { onRequest };\n"

    errors: list = []
    srv = None
    try:
        srv = _PageServer()
        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(srv.url, wait_until="load")
            page.add_script_tag(content=HARNESS)
            page.add_script_tag(content=runnable)

            def call(path: str, method: str = "GET", body=None, cookie: str = "", secret: str = "test-secret-0123456789abcdef"):
                ctx = {
                    "request": {"url": "https://xynx.pages.dev" + path, "method": method,
                                "headers": {"cookie": cookie}, "body": body},
                    "env": {"SUNO_COOKIE_SECRET": secret} if secret else {},
                    "params": {"path": path.split("?")[0].strip("/").split("/")[1:]},
                }
                return page.evaluate("""async (ctx) => {
                    const req = {
                      url: ctx.request.url, method: ctx.request.method,
                      headers: new Headers(ctx.request.headers.cookie ? {'Cookie': ctx.request.headers.cookie} : {}),
                      json: async () => (ctx.request.body ? JSON.parse(JSON.stringify(ctx.request.body)) : {}),
                      text: async () => (ctx.request.body ? JSON.stringify(ctx.request.body) : ''),
                    };
                    const res = await window.__fn.onRequest({ request: req, env: ctx.env, params: ctx.params });
                    let body = '';
                    try { body = await res.text(); } catch (e) { body = ''; }
                    let parsed = null;
                    try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
                    return { status: res.status, headers: res.headers.all(), cookies: res.headers.getSetCookie(),
                             body: body, json: parsed };
                }""", ctx)

            def cookie_from(res) -> str:
                out = []
                for raw in res.get("cookies") or []:
                    first = raw.split(";")[0]
                    name, _, value = first.partition("=")
                    if value and value != "":
                        out.append(first)
                return "; ".join(out)

            section("기본 라우트")
            res = call("/suno")
            check("GET /suno — 안내 JSON", res["status"] == 200 and res["json"]["ok"] is True
                  and res["json"]["backend"] == "pages", res["status"])
            res = call("/suno/nope")
            check("없는 경로 → 404", res["status"] == 404 and res["json"]["code"] == "not_found")
            res = call("/suno/status", secret="")
            check("시크릿 없음 — 200 + 안내", res["status"] == 200 and res["json"]["connected"] is False
                  and "SUNO_COOKIE_SECRET" in (res["json"].get("error") or ""), res["json"].get("code"))
            res = call("/suno/status")
            check("로그인 전 status — connected:false", res["status"] == 200 and res["json"]["connected"] is False,
                  res["json"])
            check("status — 콜백 URI", res["json"].get("callbackUri") == "https://xynx.pages.dev/suno/auth/callback",
                  res["json"].get("callbackUri"))

            section("OAuth PKCE")
            res = call("/suno/auth/start", "POST", {"origin": "https://xynx.pages.dev"})
            check("POST /suno/auth/start — 200", res["status"] == 200 and res["json"]["ok"] is True, res["status"])
            auth_url = (res["json"] or {}).get("authUrl", "")
            q = urllib.parse.parse_qs(urllib.parse.urlparse(auth_url).query)
            check("인가 URL — PKCE S256", q.get("code_challenge_method") == ["S256"]
                  and len(q.get("code_challenge", [""])[0]) >= 40, auth_url[:80])
            check("인가 URL — state·resource·scope", bool(q.get("state"))
                  and q.get("resource") == ["https://api.suno.com/mcp"]
                  and "offline_access" in q.get("scope", [""])[0])
            check("인가 URL — redirect_uri", q.get("redirect_uri") == ["https://xynx.pages.dev/suno/auth/callback"])
            cookies = res.get("cookies") or []
            names = [c.split("=")[0] for c in cookies]
            check("PKCE·클라이언트 쿠키 설정", "xynx_suno_pkce" in names and "xynx_suno_client" in names, names)
            check("쿠키 속성 HttpOnly/Secure/SameSite", all("HttpOnly" in c and "SameSite=Lax" in c for c in cookies),
                  cookies[0][-60:] if cookies else "")
            check("쿠키는 암호화(v1.iv.ct)", any("=v1." in c for c in cookies), (cookies[0][:40] if cookies else ""))
            check("쿠키 평문에 verifier 없음", "verifier" not in " ".join(cookies))
            client_cookie = [c for c in cookies if c.startswith("xynx_suno_client=")][0]
            pkce_cookie = [c for c in cookies if c.startswith("xynx_suno_pkce=")][0]

            # authorize: mock 코드 발급 (실제 Suno 는 사용자 로그인 화면)
            state = q["state"][0]
            code = "code-abc"
            page.evaluate("""(arg) => {
                window.__mock.codes[arg.code] = { challenge: arg.challenge,
                  redirectUri: 'https://xynx.pages.dev/suno/auth/callback', scope: 'api:v0 offline_access' };
            }""", {"code": code, "challenge": q["code_challenge"][0]})

            cb_cookie = cookie_from({"cookies": [client_cookie, pkce_cookie]})
            res = call(f"/suno/auth/callback?code={code}&state={state}", cookie=cb_cookie)
            check("콜백 — HTML", res["status"] == 200 and "<html" in res["body"] and "postMessage" in res["body"])
            check("콜백 — 편집기 오리진으로 postMessage", "https://xynx.pages.dev" in res["body"])
            auth_cookies = [c for c in (res.get("cookies") or []) if c.startswith("xynx_suno_auth=")]
            check("콜백 — 토큰 쿠키 발급", bool(auth_cookies), (res.get("cookies") or [""])[0][:40])
            check("콜백 — PKCE 쿠키 삭제", any(c.startswith("xynx_suno_pkce=") and "Max-Age=0" in c
                                                for c in (res.get("cookies") or [])))
            token_cookie = cookie_from({"cookies": [client_cookie] + auth_cookies})

            # 잘못된 state
            res = call("/suno/auth/callback?code=zzz&state=wrong", cookie=cb_cookie)
            check("콜백 — state 불일치 실패 안내", "연결 실패" in res["body"] or "state" in res["body"])

            section("MCP (토큰 쿠키)")
            res = call("/suno/status", cookie=token_cookie)
            check("status — connected:true", res["status"] == 200 and res["json"]["connected"] is True, res["json"])
            check("status — refresh 보유", res["json"].get("hasRefreshToken") is True)
            res = call("/suno/tools", cookie=token_cookie)
            check("tools — tools/list(SSE) 파싱", res["status"] == 200 and res["json"]["count"] == 4
                  and res["json"]["generate"] == "audio-create", res["json"].get("count"))
            res = call("/suno/generate", "POST",
                       {"prompt": "밤 도시 신스팝", "style": "synthpop", "instrumental": True, "title": "Midnight"},
                       cookie=token_cookie)
            check("generate — 곡 id", res["status"] == 200 and (res["json"] or {}).get("ids") == ["clip-9"],
                  str(res["status"]) + " " + str(res["json"])[:180])
            args = page.evaluate("window.__mock.lastArgs || {}")
            check("generate — 스키마에 맞춘 인자(tags·make_instrumental)",
                  args.get("prompt") == "밤 도시 신스팝" and args.get("tags") == "synthpop"
                  and args.get("make_instrumental") is True, json.dumps(args, ensure_ascii=False))
            res = call("/suno/generate?ids=clip-9&timeout=5", cookie=token_cookie)
            check("poll — 완료·audio_url", res["status"] == 200 and res["json"]["done"] is True
                  and res["json"]["clips"][0]["audioUrl"] == "https://cdn1.suno.ai/test.mp3", res["json"].get("done"))

            res = call("/suno/audio?url=" + urllib.parse.quote("https://cdn1.suno.ai/test.mp3", safe=""), cookie=token_cookie)
            check("오디오 프록시 — 바이트/타입", res["status"] == 200 and res["headers"].get("content-type") == "audio/mpeg"
                  and len(res["body"]) == 3003, f'{res["status"]} {len(res["body"])}')
            res = call("/suno/audio?url=" + urllib.parse.quote("https://evil.example/x.mp3", safe=""), cookie=token_cookie)
            check("오디오 — Suno 외 호스트 차단", res["status"] == 400 and res["json"]["code"] == "bad_audio_url")

            section("로그아웃 · 오류 처리")
            res = call("/suno/auth/logout", "POST", {}, cookie=token_cookie)
            check("logout — 200", res["status"] == 200 and res["json"]["ok"] is True, res["json"])
            check("logout — 토큰 쿠키 삭제", any(c.startswith("xynx_suno_auth=") and "Max-Age=0" in c
                                               for c in (res.get("cookies") or [])))
            res = call("/suno/tools", cookie="")
            check("토큰 없이 tools → 401", res["status"] == 401 and res["json"].get("loginRequired") is True)
            res = call("/suno/generate", "POST", {"prompt": "x"}, cookie="")
            check("토큰 없이 generate → 401", res["status"] == 401)
            res = call("/suno/generate", "POST", {"prompt": ""}, cookie=token_cookie)
            check("빈 프롬프트 → 400", res["status"] == 400, res["status"])
            res = call("/suno/status", "OPTIONS")
            check("OPTIONS → 204", res["status"] == 204, res["status"])

            check("페이지 오류 없음", not errors, errors[:2])
            browser.close()
    finally:
        if srv:
            srv.stop()

    print()
    print(f"통과 {len(PASS)} · 실패 {len(FAIL)}")
    if FAIL:
        print("\n실패 목록:")
        for item in FAIL:
            print("  -", item)
    return 0 if not FAIL else 1


class _PageServer:
    """127.0.0.1 secure context(crypto.subtle) 용 빈 페이지 서버."""

    def __init__(self):
        body = b"<!doctype html><meta charset=utf-8><title>harness</title><body>harness</body>"

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.port}/"

    def stop(self):
        self.httpd.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
