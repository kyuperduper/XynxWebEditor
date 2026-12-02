#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""웹 편집기 → 터널 엔진 토큰 전송 브라우저 검증

실제 엔진(local/server.py --auth-token … --media-dir …)을 띄우고 편집기(/app/)를 열어 확인한다.

  · 토큰을 넣지 않으면 엔진이 401/최소 /health 로 답하고 편집기는 '토큰 필요' 상태를 보여 준다
  · 렌더 엔진 설정의 「액세스 토큰」에 값을 넣고 저장하면 바로 연결된다 (xynx_engine_token 저장)
  · 이후 엔진 호출(/upload/check · /media-dir/list)이 X-Xynx-Token 헤더로 200 을 받는다
  · 새로고침해도 저장된 토큰으로 다시 연결된다
  · 콘솔 페이지 오류 0

사용:
  python3 tests/tunnel_token_browser.py [--shot]
환경변수: XYNX_CHROME (chromium 실행 파일 경로 · 기본 playwright 내장)
"""
from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "tests", "out")
MEDIA_DIR = os.path.join(ROOT, "tests", "media")
TOKEN = "tok-browser-5d81"

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    if cond:
        PASS.append(name)
        print(f"  ✅ {name}{(' — ' + detail) if detail else ''}")
    else:
        FAIL.append(f"{name}{(' — ' + detail) if detail else ''}")
        print(f"  ❌ {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def start_engine(port: int) -> subprocess.Popen:
    cache = os.path.join(OUT_DIR, "tunnel-browser-cache")
    os.makedirs(cache, exist_ok=True)
    cmd = [sys.executable, os.path.join(ROOT, "local", "server.py"),
           "--port", str(port), "--auth-token", TOKEN,
           "--media-dir", MEDIA_DIR, "--cache-dir", cache]
    proc = subprocess.Popen(cmd, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    for _ in range(120):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as res:
                if res.status == 200:
                    return proc
        except (urllib.error.URLError, OSError):
            time.sleep(0.25)
    proc.terminate()
    raise SystemExit("엔진이 뜨지 않았습니다 — tests/out 로그를 확인하세요.")


def main() -> int:
    ap = argparse.ArgumentParser(description="터널 토큰 웹 편집기 검증")
    ap.add_argument("--shot", action="store_true", help="스크린샷 저장")
    args = ap.parse_args()

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright 가 필요합니다: pip install playwright")
        return 2

    os.makedirs(OUT_DIR, exist_ok=True)
    port = free_port()
    engine = start_engine(port)
    base = f"http://127.0.0.1:{port}"

    print("=" * 72)
    print("터널 엔진(토큰) 웹 편집기 연결 검증")
    print(f"  엔진 {base} · 편집기 {base}/app/")
    print("=" * 72)
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=os.environ.get("XYNX_CHROME") or None,
                                         args=["--no-sandbox"])
            page = browser.new_page(viewport={"width": 1280, "height": 860})
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            page.goto(f"{base}/app/", wait_until="load")
            page.wait_for_function("() => window.SE && SE.ui && window.__shorts", timeout=30000)

            page.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                SE.exporters.setEngineMode('auto');
                SE.exporters.setFallbackRemote(false);
                SE.exporters.resetEngineBase();
            }""")

            print("\n· 토큰 없이")
            res = page.evaluate("async () => await SE.ui.refreshEngine(false)")
            check("토큰 없으면 연결되지 않는다 — 401/최소 응답", res.get("ok") is False, str(res.get("error"))[:80])
            check("편집기가 '토큰 필요'를 알린다",
                  "토큰" in str(res.get("error") or "") and bool(res.get("needsToken")),
                  str(res.get("error"))[:100])
            page.evaluate("() => SE.ui.openEngineSettings()")
            page.wait_for_timeout(200)
            status = page.text_content("#engineStatus") or ""
            check("팝오버 상태 줄에도 토큰 안내", "토큰" in status, status[:120])
            check("액세스 토큰 입력칸이 보인다", page.locator("#engineToken").is_visible())

            raw = page.evaluate("""async () => {
                const r = await fetch(`${SE.exporters.engineBase()}/upload/check?key=k&name=a.mp4&size=1`);
                return r.status;
            }""")
            check("토큰 없이 /upload/check → 401", raw == 401, str(raw))

            print("\n· 토큰 저장")
            page.fill("#engineToken", TOKEN)
            page.click("#btnEngineSave")
            page.wait_for_timeout(1200)
            saved = page.evaluate("() => localStorage.getItem('xynx_engine_token')")
            check("토큰이 xynx_engine_token 에 저장된다", saved == TOKEN, str(saved))
            info = page.evaluate("""async () => {
                const res = await SE.exporters.checkEngine(2500);
                return { ok: res.ok, source: res.activeSource, url: res.url,
                         ffmpeg: (res.info || {}).ffmpegVersion || '', error: res.error || '' };
            }""")
            check("토큰을 넣으면 연결된다 — /health 전체 정보", info.get("ok") is True, str(info)[:120])
            check("같은 오리진 동봉 엔진으로 잡힌다", info.get("source") in ("embedded", "local"),
                  str(info.get("source")))
            badge = page.text_content("#engineText") or ""
            check("상단 배지가 엔진 연결을 보여 준다", "엔진" in badge and "확인 중" not in badge, badge)

            print("\n· 토큰이 붙은 엔진 호출")
            headers = page.evaluate("() => SE.exporters.engineHeaders()")
            check("engineHeaders() 가 X-Xynx-Token 을 만든다",
                  headers.get("X-Xynx-Token") == TOKEN, str(headers))
            statuses = page.evaluate("""async () => {
                const base = SE.exporters.engineBase();
                const h = SE.exporters.engineHeaders();
                const out = {};
                for (const path of ['/upload/check?key=k&name=a.mp4&size=1', '/media-dir/list?q=clip']) {
                    out[path] = (await fetch(base + path, { headers: h })).status;
                }
                out.plain = (await fetch(base + '/media-dir/list')).status;
                return out;
            }""")
            check("/upload/check 토큰 헤더 → 200",
                  statuses.get("/upload/check?key=k&name=a.mp4&size=1") == 200, str(statuses))
            check("/media-dir/list 토큰 헤더 → 200", statuses.get("/media-dir/list?q=clip") == 200,
                  str(statuses))
            check("/media-dir/list 헤더 없이 → 401", statuses.get("plain") == 401, str(statuses.get("plain")))
            listing = page.evaluate("""async () => {
                const r = await fetch(SE.exporters.engineBase() + '/media-dir/list?kind=video',
                                      { headers: SE.exporters.engineHeaders() });
                return await r.json();
            }""")
            check("미디어 폴더 목록에 영상이 보인다", listing.get("ok") is True and listing.get("count", 0) > 0,
                  f"count {listing.get('count')}")

            print("\n· 새로고침 뒤에도")
            page.reload(wait_until="load")
            page.wait_for_function("() => window.SE && SE.ui && window.__shorts", timeout=30000)
            page.wait_for_timeout(1500)
            again = page.evaluate("""async () => {
                const res = await SE.exporters.checkEngine(2500);
                return { ok: res.ok, token: SE.exporters.engineToken() };
            }""")
            check("저장된 토큰으로 다시 연결된다", again.get("ok") is True and again.get("token") == TOKEN,
                  str(again))

            print("\n· 토큰 지우기")
            page.evaluate("() => SE.exporters.setEngineToken('')")
            cleared = page.evaluate("""async (base) => {
                localStorage.removeItem('xynx_engine_url');
                const res = await SE.exporters.checkEngine(2500, base);
                return { ok: res.ok, needsToken: !!res.needsToken, error: res.error || '' };
            }""", base)
            check("토큰을 지우면 같은 주소에서 다시 토큰을 요구한다",
                  cleared.get("ok") is False and cleared.get("needsToken") is True,
                  str(cleared.get("error"))[:80])

            if args.shot:
                page.evaluate("() => SE.ui.openEngineSettings()")
                page.wait_for_timeout(300)
                path = os.path.join(OUT_DIR, "tunnel-token-engine.png")
                page.screenshot(path=path)
                print(f"  스크린샷: {path}")

            print("\n· 콘솔")
            # 자동 모드는 127.0.0.1:4789(꺼져 있음)도 먼저 확인하므로 연결 거부는 정상이다.
            # 토큰 없이 부르는 401 응답도 같은 이유로 남는다 — 그 둘만 걸러 낸다.
            ignored = ("ERR_CONNECTION_REFUSED", "Failed to load resource", "401 (Unauthorized)",
                       "net::ERR_NAME_NOT_RESOLVED")
            real = [e for e in errors if not any(k in e for k in ignored)]
            check("콘솔 페이지 오류 0 (엔진 프로브 제외)", len(real) == 0, " | ".join(real[:3])[:200])
            browser.close()
    finally:
        engine.terminate()
        try:
            engine.wait(timeout=10)
        except subprocess.TimeoutExpired:
            engine.kill()

    print("\n" + "=" * 72)
    print(f"통과 {len(PASS)} · 실패 {len(FAIL)}")
    if FAIL:
        for item in FAIL:
            print("  실패:", item)
        return 1
    print("모든 검증 통과")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
