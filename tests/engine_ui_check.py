#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""엔진 설정 팝오버 브라우저 검증 — 로컬 우선 + 외부 서버 원클릭 전환 · 자동 폴백

실제 Chromium 으로 다음을 확인한다.
  · (데스크톱 1280×800) 팝오버가 화면 안에 들어오고 모드 칩 3개·외부 서버 주소·자동 폴백 토글·상태가 보인다
  · 칩을 한 번 누르면 모드가 저장되고 즉시 다시 연결된다 (자동 ↔ 로컬만 ↔ 외부 서버)
  · 외부 서버 주소를 입력·Enter 하면 xynx_remote_engine_url 에 저장된다
  · 자동 폴백 토글이 xynx_engine_fallback 을 '1'/'0' 으로 저장한다
  · auto 모드: 로컬(127.0.0.1:4789)이 켜져 있으면 로컬로, 끄면 저장된 외부 서버로 자동 전환,
    다시 켜면 로컬로 복귀한다 (배지·상태 문구로 확인)
  · '로컬만' 은 로컬이 꺼져 있으면 외부 서버로 가지 않는다
  · (모바일 390×844) 팝오버가 화면 밖으로 넘치지 않고 칩 3개가 한 줄에 들어간다
  · 콘솔 페이지 오류 0

사용:
  python3 tests/engine_ui_check.py [--shot] [--keep]
필요: playwright(python) + chromium
환경변수: XYNX_CHROME (chromium 실행 파일 경로) · XYNX_CHROME_ARGS (추가 실행 인자)
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import socket
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "tests", "out")
CHROME = os.environ.get("XYNX_CHROME", "/workspace/.tools/chrome-linux64/chrome")
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]
LOCAL_PORT = 4789
UA_IPHONE = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
             "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")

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


class Quiet(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


class Engine(http.server.BaseHTTPRequestHandler):
    """가짜 FFmpeg 엔진 — /health 만 응답한다 (CORS 허용)."""

    def log_message(self, *a):
        pass

    def _cors(self, code: int = 200, ctype: str = "application/json"):
        body = json.dumps({
            "status": "ok", "service": "xynx-editor-renderer", "version": "1.7.0",
            "ffmpegVersion": "ffmpeg version 6.1 Copyright (c) 2000-2023",
            "font": {"family": "sans-serif", "file": ""}, "upload": True, "warnings": [],
            "features": {"multiClip": True, "subtitlesAss": True, "assFilter": True,
                         "subtitlesFilter": True, "bgm": True, "pip": True},
        }, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._cors()

    def do_GET(self):
        if self.path.split("?")[0].rstrip("/") == "/health":
            self._cors()
        else:
            self._cors(200)


def serve_engine(port: int):
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), Engine)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def serve_web(port: int):
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), Quiet)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


PROBE = """() => {
  const box = (sel) => { const e = document.querySelector(sel); if (!e) return null;
    const b = e.getBoundingClientRect();
    return {x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1),
            top: +b.top.toFixed(1), bottom: +b.bottom.toFixed(1), left: +b.left.toFixed(1), right: +b.right.toFixed(1)}; };
  const chips = [...document.querySelectorAll('#enginePopover .engine-mode')].map(c => {
    const b = c.getBoundingClientRect();
    return {mode: c.dataset.mode, on: c.classList.contains('on'), pressed: c.getAttribute('aria-pressed'),
            text: c.textContent.trim(), top: +b.top.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1)};
  });
  return {
    vw: innerWidth, vh: innerHeight,
    docW: document.documentElement.scrollWidth,
    card: box('#enginePopover .popover-card'),
    chips,
    remote: box('#engineRemote'),
    fallback: box('#engineFallback'),
    status: (document.getElementById('engineStatus') || {}).textContent || '',
    statusCls: (document.getElementById('engineStatus') || {}).className || '',
    badge: (document.getElementById('engineBadge') || {}).className || '',
    badgeTitle: (document.getElementById('engineBadge') || {}).title || '',
    ls: {
      url: localStorage.getItem('xynx_engine_url'),
      remote: localStorage.getItem('xynx_remote_engine_url'),
      mode: localStorage.getItem('xynx_engine_mode'),
      fallback: localStorage.getItem('xynx_engine_fallback'),
    },
    active: SE.exporters.activeEngine(),
  };
}"""


def main() -> int:
    ap = argparse.ArgumentParser(description="엔진 설정 팝오버 브라우저 검증")
    ap.add_argument("--shot", action="store_true", help="스크린샷 저장")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright 가 필요합니다: pip install playwright")
        return 2

    os.makedirs(OUT_DIR, exist_ok=True)
    web_port = free_port()
    remote_port = free_port()
    web = serve_web(web_port)
    base = f"http://127.0.0.1:{web_port}"

    local = None
    try:
        local = serve_engine(LOCAL_PORT)
    except OSError as exc:
        print(f"127.0.0.1:{LOCAL_PORT} 를 열 수 없습니다 ({exc}) — 로컬 엔진 서버를 끄고 다시 실행하세요.")
        web.shutdown()
        return 2
    remote = serve_engine(remote_port)
    remote_url = f"http://127.0.0.1:{remote_port}"

    print("=" * 72)
    print("XynxWebEditor 엔진 설정 팝오버 브라우저 검증")
    print(f"  편집기 {base}/web/index.html · 로컬 엔진 :{LOCAL_PORT} · 외부 엔진 :{remote_port}")
    print("=" * 72)

    def stop_local():
        nonlocal local
        if local is not None:
            local.shutdown()
            local.server_close()
            local = None

    def start_local():
        nonlocal local
        if local is None:
            local = serve_engine(LOCAL_PORT)
            time.sleep(0.2)

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=CHROME,
                                         args=["--no-sandbox", *CHROME_ARGS])
            page = browser.new_page(viewport={"width": 1280, "height": 800})
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"{base}/web/index.html", wait_until="load")
            page.wait_for_function("() => window.SE && SE.ui && window.__shorts", timeout=30000)
            page.evaluate("""async (url) => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                SE.exporters.setRemoteEngineUrl(url);
                SE.exporters.setEngineMode('auto');
                SE.exporters.setFallbackRemote(true);
                localStorage.removeItem('xynx_engine_url');
                await SE.ui.refreshEngine(false);
            }""", remote_url)
            page.evaluate("() => SE.ui.openEngineSettings()")
            page.wait_for_timeout(300)

            # ---------------------------------------------------------- 1) 데스크톱 레이아웃
            print("\n· [데스크톱 1280×800] 팝오버 레이아웃")
            st = page.evaluate(PROBE)
            card = st["card"] or {}
            check("팝오버가 보인다", page.locator("#enginePopover").is_visible())
            check("카드가 화면 안 (오른쪽·아래로 넘치지 않음)",
                  card and card["right"] <= st["vw"] + 0.5 and card["bottom"] <= st["vh"] + 0.5
                  and card["left"] >= 0 and card["top"] >= 0,
                  f"{card}")
            check("가로 넘침 없음", st["docW"] <= st["vw"], f"{st['docW']} > {st['vw']}")
            check("모드 칩 3개", [c["mode"] for c in st["chips"]] == ["auto", "local", "remote"],
                  str([c["text"] for c in st["chips"]]))
            check("칩이 한 줄에 나란히", len({c["top"] for c in st["chips"]}) == 1,
                  str([c["top"] for c in st["chips"]]))
            check("칩 터치 타깃 높이 30px 이상", all(c["h"] >= 30 for c in st["chips"]),
                  str([c["h"] for c in st["chips"]]))
            check("기본은 '자동(로컬 우선)' 선택", st["chips"][0]["on"] and st["chips"][0]["pressed"] == "true",
                  str(st["chips"][0]))
            check("외부 서버 주소 입력창이 있다", bool(st["remote"]) and st["remote"]["h"] >= 26, str(st["remote"]))
            check("자동 폴백 토글이 있다", bool(st["fallback"]), str(st["fallback"]))
            check("상태 문구에 현재 엔진 표시",
                  ("로컬 엔진" in st["status"]) and (":" + str(LOCAL_PORT)) in st["status"], st["status"][:120])
            check("자동 모드에서 로컬이 켜져 있으면 로컬로 붙는다",
                  st["active"]["source"] == "local" and st["active"]["url"].endswith(":" + str(LOCAL_PORT)),
                  str(st["active"]))
            check("배지가 로컬 엔진이라고 표시", "ok" in st["badge"] and "로컬 엔진" in page.inner_text("#engineText"),
                  f"{st['badge']} · {page.inner_text('#engineText')}")

            # ---------------------------------------------------------- 2) 자동 → 로컬 끔 → 외부 서버
            print("\n· [자동 폴백] 로컬 엔진을 끄면 저장된 외부 서버로 자동 전환된다")
            stop_local()
            page.evaluate("async () => { await SE.ui.refreshEngine(false); }")
            page.wait_for_timeout(200)
            st = page.evaluate(PROBE)
            check("로컬이 꺼지면 외부 서버로 자동 연결",
                  st["active"]["source"] == "remote" and st["active"]["url"] == remote_url, str(st["active"]))
            check("상태에 자동 전환 표시",
                  "외부 서버" in st["status"] and "자동 전환" in st["status"], st["status"][:140])
            check("배지가 외부 엔진", "ok" in st["badge"] and "외부 엔진" in page.inner_text("#engineText"),
                  f"{st['badge']} · {page.inner_text('#engineText')}")
            check("자동 전환이 저장 주소를 덮어쓰지 않는다", st["ls"]["url"] is None, str(st["ls"]))
            page.screenshot(path=os.path.join(OUT_DIR, "engine-auto-remote-1280.png")) if args.shot else None

            start_local()
            page.evaluate("async () => { await SE.ui.refreshEngine(false); }")
            page.wait_for_timeout(200)
            st = page.evaluate(PROBE)
            check("로컬이 돌아오면 다시 로컬로 복귀", st["active"]["source"] == "local", str(st["active"]))

            # ---------------------------------------------------------- 3) 모드 칩 원클릭 전환
            print("\n· [모드 칩] 한 번 누르면 저장되고 즉시 다시 연결된다")
            page.click("#enginePopover .engine-mode[data-mode='remote']")
            page.wait_for_timeout(400)
            st = page.evaluate(PROBE)
            check("'외부 서버' 칩이 선택됨", st["chips"][2]["on"] and st["chips"][2]["pressed"] == "true", str(st["chips"][2]))
            check("'외부 서버' 모드가 저장됨", st["ls"]["mode"] == "remote", str(st["ls"]))
            check("로컬이 켜져 있어도 외부 서버로 붙는다",
                  st["active"]["source"] == "remote" and st["active"]["url"] == remote_url, str(st["active"]))

            stop_local()
            page.click("#enginePopover .engine-mode[data-mode='local']")
            page.wait_for_timeout(500)
            st = page.evaluate(PROBE)
            check("'로컬만' 모드가 저장됨", st["ls"]["mode"] == "local", str(st["ls"]))
            check("'로컬만' — 로컬이 꺼져 있으면 외부 서버로 가지 않는다",
                  st["active"]["source"] == "none" and "연결 안 됨" in st["status"], st["status"][:140])
            check("'로컬만' 에서는 폴백 토글이 흐리게", page.evaluate(
                "() => document.getElementById('engineFallbackRow').classList.contains('disabled')"))

            start_local()
            page.click("#enginePopover .engine-mode[data-mode='auto']")
            page.wait_for_timeout(500)
            st = page.evaluate(PROBE)
            check("'자동' 으로 돌아오면 로컬 우선", st["ls"]["mode"] == "auto" and st["active"]["source"] == "local",
                  f"{st['ls']} · {st['active']}")

            # ---------------------------------------------------------- 4) 외부 서버 주소 · 폴백 토글 저장
            print("\n· [입력·토글] 외부 서버 주소와 자동 폴백이 저장된다")
            page.fill("#engineRemote", "tx2.tailnet.ts.net")
            page.press("#engineRemote", "Enter")
            page.wait_for_timeout(500)
            st = page.evaluate(PROBE)
            check("외부 서버 주소가 https:// 로 정규화되어 저장",
                  st["ls"]["remote"] == "https://tx2.tailnet.ts.net", str(st["ls"]["remote"]))
            check("입력창도 정규화된 주소로 갱신", page.input_value("#engineRemote") == "https://tx2.tailnet.ts.net",
                  page.input_value("#engineRemote"))

            page.click("#engineFallback")
            page.wait_for_timeout(300)
            st = page.evaluate(PROBE)
            check("자동 폴백 끄기가 저장됨", st["ls"]["fallback"] == "0", str(st["ls"]["fallback"]))
            stop_local()
            page.evaluate("async () => { await SE.ui.refreshEngine(false); }")
            page.wait_for_timeout(300)
            st = page.evaluate(PROBE)
            check("폴백을 끄면 로컬이 꺼져도 외부 서버로 가지 않는다",
                  st["active"]["source"] == "none", str(st["active"]))
            start_local()
            page.click("#engineFallback")
            page.wait_for_timeout(300)
            st = page.evaluate(PROBE)
            check("자동 폴백 켜기가 저장됨", st["ls"]["fallback"] == "1", str(st["ls"]["fallback"]))

            # ---------------------------------------------------------- 5) 저장 버튼 · 기본값 복원
            print("\n· [저장·복원] 저장 버튼과 기본값 복원")
            page.fill("#engineRemote", remote_url)
            page.click("#btnEngineSave")
            page.wait_for_timeout(400)
            check("저장을 누르면 팝오버가 닫힌다", not page.locator("#enginePopover").is_visible())
            check("저장한 외부 주소가 남아 있다",
                  page.evaluate("() => localStorage.getItem('xynx_remote_engine_url')") == remote_url)

            page.evaluate("() => SE.ui.openEngineSettings()")
            page.click("#btnEngineReset")
            page.wait_for_timeout(400)
            st = page.evaluate(PROBE)
            check("기본값 복원 — 모드 auto · 폴백 켜짐", st["ls"]["mode"] == "auto" and st["ls"]["fallback"] == "1",
                  str(st["ls"]))
            check("기본값 복원 — 외부 서버 주소는 남긴다", st["ls"]["remote"] == remote_url, str(st["ls"]["remote"]))
            page.evaluate("""() => {
                document.querySelectorAll('#toastWrap .toast').forEach(t => t.remove());
                SE.ui.openEngineSettings();
            }""")
            page.wait_for_timeout(300)
            check("복원 뒤에도 팝오버에는 현재 엔진이 보인다", page.locator("#enginePopover").is_visible()
                  and "로컬 엔진" in page.inner_text("#engineStatus"), page.inner_text("#engineStatus")[:80])
            page.screenshot(path=os.path.join(OUT_DIR, "engine-popover-1280.png")) if args.shot else None
            page.close()

            # ---------------------------------------------------------- 6) 모바일 390×844
            print("\n· [모바일 390×844] 팝오버 레이아웃")
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                      is_mobile=True, has_touch=True, user_agent=UA_IPHONE)
            m = ctx.new_page()
            m_errors: list[str] = []
            m.on("pageerror", lambda e: m_errors.append(str(e)))
            m.goto(f"{base}/web/index.html", wait_until="load")
            m.wait_for_function("() => window.SE && SE.ui && window.__shorts", timeout=30000)
            m.evaluate("""async (url) => {
                localStorage.clear();
                SE.exporters.setRemoteEngineUrl(url);
                SE.exporters.setEngineMode('auto');
                SE.exporters.setFallbackRemote(true);
                await SE.ui.refreshEngine(false);
            }""", remote_url)
            m.click("#engineBadge")
            m.wait_for_timeout(400)
            st = m.evaluate(PROBE)
            card = st["card"] or {}
            check("모바일 — 팝오버가 보인다", m.locator("#enginePopover").is_visible())
            check("모바일 — 카드가 화면 안 (넘침 없음)",
                  card and card["right"] <= st["vw"] + 0.5 and card["bottom"] <= st["vh"] + 0.5
                  and card["left"] >= 0, f"{card}")
            check("모바일 — 가로 넘침 없음", st["docW"] <= st["vw"], f"{st['docW']} > {st['vw']}")
            check("모바일 — 칩 3개가 한 줄", len(st["chips"]) == 3 and len({c["top"] for c in st["chips"]}) == 1,
                  str([(c["mode"], c["top"]) for c in st["chips"]]))
            check("모바일 — 칩 터치 타깃 34px 이상", all(c["h"] >= 34 for c in st["chips"]),
                  str([c["h"] for c in st["chips"]]))
            check("모바일 — 칩 글씨가 잘리지 않는다",
                  all(c["w"] >= 70 for c in st["chips"]) and "로컬 우선" in st["chips"][0]["text"],
                  str([(c["w"], c["text"]) for c in st["chips"]]))
            check("모바일 — 외부 서버 주소 입력창이 화면 안",
                  st["remote"] and st["remote"]["left"] >= 0 and st["remote"]["right"] <= st["vw"] + 0.5,
                  str(st["remote"]))
            check("모바일 — 외부 서버 우선으로 연결",
                  st["active"]["source"] == "remote" and st["active"]["url"] == remote_url, str(st["active"]))
            check("모바일 — 상태에 외부 서버 표시", "외부 서버" in st["status"], st["status"][:120])
            m.screenshot(path=os.path.join(OUT_DIR, "engine-popover-390.png")) if args.shot else None

            # 모바일에서도 칩 전환이 동작
            m.click("#enginePopover .engine-mode[data-mode='local']")
            m.wait_for_timeout(500)
            st = m.evaluate(PROBE)
            check("모바일 — '로컬만' 으로 전환되고 로컬 주소를 본다",
                  st["ls"]["mode"] == "local" and str(LOCAL_PORT) in st["status"], st["status"][:120])
            ctx.close()

            check("콘솔 페이지 오류 0 (데스크톱·모바일)", not errors and not m_errors,
                  "; ".join((errors + m_errors)[:3]))
            browser.close()
    finally:
        stop_local()
        remote.shutdown()
        web.shutdown()

    print("\n" + "=" * 72)
    print(f"결과: ✅ {len(PASS)} 통과 · ❌ {len(FAIL)} 실패")
    if FAIL:
        print("\n실패 항목")
        for item in FAIL:
            print("  ❌ " + item)
    print("=" * 72)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    raise SystemExit(main())
