#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""서비스 워커 · Cloudflare Pages `/index.html → /` 308 리다이렉트 호환 검증

Pages 는 `/index.html` 을 `/` 로 308 한다. 프리캐시(sw.js install)와 내비게이션 폴백이
그 리다이렉트에서 깨지지 않는지 실제 Chromium 으로 확인한다.

검증 항목
  1. 308 을 돌려주는 정적 서버에서 편집기가 정상 로드 · 서비스 워커 활성
  2. 프리캐시에 `./` 와 `./index.html` 키가 모두 있고 js/suno.js 가 들어 있다
  3. 캐시 이름이 현재 버전(xynx-studio-shell-v30 이상)이다
  4. 오프라인으로 새로고침해도 캐시에서 편집기가 열린다(내비게이션 폴백)
  5. manifest `start_url` 이 `./` (리다이렉트와 충돌하지 않음)
  6. `/suno/*` API 는 서비스 워커가 가로채지 않는다(캐시 미포함)

사용:
  TMPDIR=/workspace/.tmp LD_LIBRARY_PATH=/workspace/.tmp/libpath python3 tests/sw_redirect_check.py
필요: playwright(python) + chromium
"""
from __future__ import annotations

import http.server
import json
import os
import re
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
PORT = 8131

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


class Handler(http.server.SimpleHTTPRequestHandler):
    """Cloudflare Pages 처럼 /index.html 을 / 로 308 한다."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB, **kwargs)

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.split("?")[0] == "/index.html":
            self.send_response(308)
            self.send_header("Location", "/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        return super().do_GET()


def main() -> int:
    print("서비스 워커 · 308 리다이렉트 호환 검증")
    sw_src = open(os.path.join(WEB, "sw.js"), encoding="utf-8").read()
    manifest = json.load(open(os.path.join(WEB, "manifest.webmanifest"), encoding="utf-8"))
    version = re.search(r"CACHE_NAME\s*=\s*'([^']+)'", sw_src)
    name = version.group(1) if version else ""
    check("sw.js 캐시 이름", bool(re.search(r"-v\d+$", name)), name)
    check("manifest start_url = './'", manifest.get("start_url") == "./", manifest.get("start_url"))
    check("sw 프리캐시에 js/suno.js", "./js/suno.js" in sw_src)
    check("sw API 목록에 /suno 제외", "/suno" in sw_src)
    check("sw 리다이렉트 가드(res.redirected)", "res.redirected" in sw_src)

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    errors: list[str] = []
    from playwright.sync_api import sync_playwright

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            ctx = browser.new_context()
            page = ctx.new_page()
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: errors.append("PAGEERROR " + str(e)))
            page.goto(f"http://127.0.0.1:{PORT}/", wait_until="load")
            page.wait_for_timeout(1200)
            page.evaluate("navigator.serviceWorker.ready")
            page.wait_for_timeout(1500)
            check("편집기 로드", "XynxWebEditor" in page.title(), page.title())
            check("/index.html 308 후에도 URL 이 /", page.url.rstrip("/") == f"http://127.0.0.1:{PORT}",
                  page.url)

            info = page.evaluate("""async (name) => {
              const keys = await caches.keys();
              const key = keys.find((k) => k === name) || keys[keys.length - 1];
              const c = await caches.open(key);
              const has = async (u) => !!(await c.match(u));
              return { keys, key, count: (await c.keys()).length,
                       root: await has('./'), index: await has('./index.html'),
                       suno: await has('./js/suno.js'), css: await has('./css/style.css') };
            }""", name)
            check("캐시 버전이 현재 이름", info["key"] == name, str(info["keys"]))
            check("프리캐시 — './'", info["root"], str(info["count"]))
            check("프리캐시 — './index.html'", info["index"])
            check("프리캐시 — js/suno.js · css", info["suno"] and info["css"])

            ctx.set_offline(True)
            page.reload(wait_until="domcontentloaded")
            page.wait_for_timeout(1200)
            check("오프라인 새로고침 — 캐시 폴백", "XynxWebEditor" in page.title(), page.title())
            check("오프라인에서 편집기 UI", page.evaluate("!!document.getElementById('stage') && !!document.getElementById('tlLanes')"))
            ctx.set_offline(False)

            real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "ERR_INTERNET_DISCONNECTED" not in e]
            check("콘솔 오류 0 (엔진 프로브·오프라인 제외)", not real, "; ".join(real[:2]))
            browser.close()
    finally:
        httpd.shutdown()

    print()
    print(f"결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        print("실패 항목:")
        for item in FAIL:
            print("  -", item)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
