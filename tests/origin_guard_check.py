#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""로컬 엔진 교차 사이트 요청 차단 회귀 검증 (local/server.py)

  · 토큰이 없는 엔진은 Origin 이 루프백 · 배포 편집기(GitHub Pages) · XYNX_ALLOWED_ORIGINS 일 때만
    일반 엔드포인트(/render · /upload/* · /suno/* · /auto-captions …)를 통과시킨다
  · 다른 사이트 · Origin: null 의 사전 요청(OPTIONS)과 실제 요청은 403, CORS 헤더도 주지 않는다
  · Origin 이 없는 요청(curl·스크립트)과 토큰이 맞는 요청은 그대로 통과한다

사용:
  python3 tests/origin_guard_check.py
"""
from __future__ import annotations

import json
import os
import sys
import threading
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))

import server as SRV  # noqa: E402

PASS: list[str] = []
FAIL: list[str] = []
EVIL = "https://evil.example"
PAGES = "https://kyuperduper.github.io"


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def call(base: str, method: str, path: str, headers: dict | None = None, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(base + path, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, dict(res.headers)
    except urllib.error.HTTPError as exc:
        exc.read()
        return exc.code, dict(exc.headers)


def preflight(base: str, path: str, origin: str):
    return call(base, "OPTIONS", path, {"Origin": origin, "Access-Control-Request-Method": "POST",
                                        "Access-Control-Request-Headers": "content-type"})


def main() -> int:
    print("=" * 72)
    print("로컬 엔진 Origin 가드 검증")
    print("=" * 72)
    saved = {k: os.environ.pop(k) for k in list(os.environ)
             if k in ("XYNX_ALLOWED_ORIGINS", "XYNX_ALLOWED_HOSTS", "XYNX_AUTH_TOKEN", "XYNX_MCP_TOKEN")}

    print("\n· 순수 함수")
    check("Origin 없음 통과", SRV.editor_origin_allowed(""))
    check("루프백 오리진 통과", SRV.editor_origin_allowed("http://127.0.0.1:4789")
          and SRV.editor_origin_allowed("http://localhost:3000"))
    check("배포 편집기(GitHub Pages) 통과", SRV.editor_origin_allowed(PAGES))
    check("외부 사이트 거부", not SRV.editor_origin_allowed(EVIL))
    check("Origin: null 거부", not SRV.editor_origin_allowed("null"))
    check("비슷한 이름 거부", not SRV.editor_origin_allowed("https://kyuperduper.github.io.evil.example")
          and not SRV.editor_origin_allowed("http://kyuperduper.github.io"))
    check("다른 github.io 사용자 거부", not SRV.editor_origin_allowed("https://attacker.github.io"))

    httpd = SRV.build_server("127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    routes = [("POST", "/render?async=1"), ("POST", "/upload/chunk"), ("POST", "/auto-captions"),
              ("POST", "/suno/generate"), ("POST", "/extract-audio"), ("GET", "/upload/stats"),
              ("GET", "/render?job=x&download=1"), ("GET", "/suno/status"), ("GET", "/media-dir/list")]
    try:
        print("\n· 다른 사이트 → 403, CORS 헤더 없음")
        for method, path in routes:
            st, hdrs = call(base, method, path, {"Origin": EVIL}, {} if method == "POST" else None)
            check(f"{method} {path.split('?')[0]} 외부 Origin → 403",
                  st == 403 and "Access-Control-Allow-Origin" not in hdrs, f"status {st}")
        st, hdrs = preflight(base, "/render", EVIL)
        check("외부 Origin 사전 요청 → 403", st == 403 and "Access-Control-Allow-Origin" not in hdrs,
              f"status {st}")
        st, hdrs = preflight(base, "/render", "null")
        check("Origin: null 사전 요청 → 403", st == 403, f"status {st}")
        st, hdrs = call(base, "GET", "/health", {"Origin": EVIL})
        check("/health 는 열리지만 외부 사이트에는 CORS 없음",
              st == 200 and "Access-Control-Allow-Origin" not in hdrs, f"status {st}")

        print("\n· 정상 편집기 오리진 → 통과")
        for origin in (PAGES, "http://127.0.0.1:4789", "http://localhost:3000"):
            st, hdrs = preflight(base, "/render", origin)
            check(f"{origin} 사전 요청 → 204 + Origin 반사",
                  st == 204 and hdrs.get("Access-Control-Allow-Origin") == origin, f"status {st}")
            st, hdrs = call(base, "GET", "/upload/stats", {"Origin": origin})
            check(f"{origin} GET /upload/stats → 200", st == 200
                  and hdrs.get("Access-Control-Allow-Origin") == origin, f"status {st}")
        st, hdrs = call(base, "GET", "/upload/stats")
        check("Origin 없음(curl) → 200, ACAO *", st == 200 and hdrs.get("Access-Control-Allow-Origin") == "*",
              f"status {st}")

        print("\n· 설정으로 넓히기")
        os.environ["XYNX_ALLOWED_ORIGINS"] = "https://myeditor.pages.dev"
        st, hdrs = call(base, "GET", "/upload/stats", {"Origin": "https://myeditor.pages.dev"})
        check("XYNX_ALLOWED_ORIGINS 오리진 통과", st == 200, f"status {st}")
        os.environ.pop("XYNX_ALLOWED_ORIGINS")

        os.environ["XYNX_AUTH_TOKEN"] = "tok-origin"
        st, hdrs = preflight(base, "/render", "https://tunnel-editor.example")
        check("토큰 켜짐 — 사전 요청은 통과(토큰이 관문)", st == 204, f"status {st}")
        st, _ = call(base, "GET", "/upload/stats", {"Origin": EVIL})
        check("토큰 켜짐 — 토큰 없는 외부 요청 401", st == 401, f"status {st}")
        st, _ = call(base, "GET", "/upload/stats", {"Origin": "https://tunnel-editor.example",
                                                    "X-Xynx-Token": "tok-origin"})
        check("토큰 켜짐 — 맞는 토큰이면 어느 오리진이든 200", st == 200, f"status {st}")
        os.environ.pop("XYNX_AUTH_TOKEN")
    finally:
        httpd.shutdown()
        os.environ.update(saved)

    print()
    print(f"결과: {len(PASS)} 통과 / {len(FAIL)} 실패")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
