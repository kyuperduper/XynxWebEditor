#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""모바일(iPhone 세로) UI 검증 — 캡컷식 하단 툴바 · 프리뷰 풀블리드 · 트랙 헤더 크기

390×844 · 375×812 두 화면에서 safe-area 인셋(상단 47/50 · 하단 34)을
:root{--sat/--sab} 로 재현해 다음을 확인한다.

  · 하단 툴바가 화면 바닥(홈 인디케이터)까지 이어지고 아래에 빈 여백이 없다
  · 툴바가 좌우 스크롤되고, 한 화면에 5~6개만 크게 보인다 (아이콘 24px · 버튼 60px)
  · 스크롤 끝에서는 오른쪽 페이드(스와이프 힌트)가 사라진다
  · 프리뷰가 카드 테두리·여백 없이 화면 폭을 꽉 채운다
  · 재생 44px · 트랙 토글 22px 등 터치 타깃이 커졌다
  · 가로 넘침(docScrollWidth > innerWidth)이 없다
  · 데스크톱(1280×800) 레이아웃은 그대로 — 툴바 11개가 한 줄에 모두 보인다

사용:
  python3 tests/mobile_ui_check.py [--shot]
필요: playwright(python) + chromium
환경변수: XYNX_CHROME (chromium 실행 파일 경로)
"""
from __future__ import annotations

import argparse
import http.server
import os
import socket
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
CHROME = os.environ.get("XYNX_CHROME", "")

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


def free_port(start: int = 8251) -> int:
    for port in range(start, start + 40):
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", port)) != 0:
                return port
    raise RuntimeError("no free port")


PROBE = """() => {
  const r = (sel) => { const e = document.querySelector(sel); if (!e) return null;
    const b = e.getBoundingClientRect();
    return {top: +b.top.toFixed(1), bottom: +b.bottom.toFixed(1), h: +b.height.toFixed(1),
            w: +b.width.toFixed(1), left: +b.left.toFixed(1), right: +b.right.toFixed(1)}; };
  const bar = document.getElementById('contextBar');
  const sc = document.getElementById('ctxScroll');
  const btns = [...document.querySelectorAll('.ctx-btn')].map(b => b.getBoundingClientRect());
  const cs = getComputedStyle(bar);
  const svg = document.querySelector('.ctx-btn svg').getBoundingClientRect();
  const tbtn = document.querySelector('.tbtn') && document.querySelector('.tbtn').getBoundingClientRect();
  return {
    vw: innerWidth, vh: innerHeight,
    body: r('body'), ctx: r('#contextBar'), scroll: r('.preview-wrap'),
    preview: r('#preview'), transport: r('.transport'), dock: r('.dock'),
    ctxPadBottom: cs.paddingBottom, ctxBorderRadius: cs.borderTopLeftRadius,
    ctxLeft: r('#contextBar').left, ctxWidth: r('#contextBar').w,
    iconSize: {w: +svg.width.toFixed(1), h: +svg.height.toFixed(1)},
    btn: btns[0] ? {w: +btns[0].width.toFixed(1), h: +btns[0].height.toFixed(1)} : null,
    btnCount: btns.length,
    fullyVisible: btns.filter(b => b.left >= -0.5 && b.right <= innerWidth + 0.5).length,
    scrollW: sc.scrollWidth, clientW: sc.clientWidth, scrollLeft: sc.scrollLeft,
    scrollOverflowX: getComputedStyle(sc).overflowX,
    atEnd: bar.dataset.end,
    fadeOpacity: getComputedStyle(document.getElementById('ctxFade')).opacity,
    tbtn: tbtn ? {w: +tbtn.width.toFixed(1), h: +tbtn.height.toFixed(1)} : null,
    play: (() => { const b = document.querySelector('.play-btn').getBoundingClientRect();
      return {w: +b.width.toFixed(1), h: +b.height.toFixed(1)}; })(),
    docW: document.documentElement.scrollWidth, docH: document.documentElement.scrollHeight,
    previewRadius: getComputedStyle(document.querySelector('.preview-wrap')).borderTopLeftRadius,
    previewBorder: getComputedStyle(document.querySelector('.preview-wrap')).borderTopWidth,
  };
}"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="문서용 스크린샷도 갱신")
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    port = free_port()
    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=WEB, **kw)  # noqa: E731
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}/"

    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {"executable_path": CHROME} if CHROME else {}
        browser = pw.chromium.launch(**kw)
        ctx = browser.new_context(viewport={"width": 390, "height": 844},
                                  device_scale_factor=2, is_mobile=True, has_touch=True)
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))

        for label, vp, top in (("390×844", (390, 844), 47), ("375×812", (375, 812), 50)):
            page.set_viewport_size({"width": vp[0], "height": vp[1]})
            page.goto(base, wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
            page.add_style_tag(content=f":root{{--sat:{top}px;--sab:34px;--sal:0px;--sar:0px}}")
            page.wait_for_timeout(500)
            p = page.evaluate(PROBE)

            print(f"\n[iPhone 세로 {label} · 인셋 하단 34px]")
            check("하단 툴바가 화면 바닥까지 (빈 여백 없음)",
                  abs(p["ctx"]["bottom"] - p["vh"]) <= 1 and p["ctx"]["h"] >= 60 + 34 - 1,
                  f"ctx {p['ctx']['top']:.0f}~{p['ctx']['bottom']:.0f} / vh={p['vh']} h={p['ctx']['h']:.0f}")
            check("홈 인디케이터 여백을 툴바가 품는다", p["ctxPadBottom"] == "34px", p["ctxPadBottom"])
            check("툴바가 풀블리드 (좌우 여백·모서리 없음)",
                  p["ctxLeft"] == 0 and abs(p["ctxWidth"] - p["vw"]) <= 1 and p["ctxBorderRadius"] == "0px",
                  f"left={p['ctxLeft']} w={p['ctxWidth']} r={p['ctxBorderRadius']}")
            check("툴바 아이콘 24px 이상", p["iconSize"]["w"] >= 24 and p["iconSize"]["h"] >= 24,
                  f"{p['iconSize']['w']}×{p['iconSize']['h']}")
            check("툴바 버튼 높이 60px · 좌우 60px 이상",
                  p["btn"]["h"] >= 60 and p["btn"]["w"] >= 60, f"{p['btn']['w']}×{p['btn']['h']}")
            check("한 화면에 5~6개만 크게 보인다", 5 <= p["fullyVisible"] <= 6, f"{p['fullyVisible']}개")
            check("툴바가 좌우 스크롤된다",
                  p["scrollW"] > p["clientW"] and p["scrollOverflowX"] in ("auto", "scroll"),
                  f"{p['scrollW']}/{p['clientW']} · {p['scrollOverflowX']}")
            check("처음에는 스와이프 힌트(페이드)가 보인다", p["atEnd"] == "0" and p["fadeOpacity"] != "0",
                  f"end={p['atEnd']} opacity={p['fadeOpacity']}")

            page.evaluate("""() => { const sc = document.getElementById('ctxScroll');
              sc.scrollLeft = sc.scrollWidth; }""")
            page.wait_for_timeout(250)
            q = page.evaluate("""() => { const bar = document.getElementById('contextBar');
              const sc = document.getElementById('ctxScroll');
              return {atEnd: bar.dataset.end, op: getComputedStyle(document.getElementById('ctxFade')).opacity,
                      left: sc.scrollLeft, max: sc.scrollWidth - sc.clientWidth}; }""")
            check("끝까지 밀면 페이드가 사라지고 마지막 버튼까지 닿는다",
                  q["atEnd"] == "1" and q["op"] == "0" and q["left"] >= q["max"] - 2,
                  f"end={q['atEnd']} op={q['op']} left={q['left']:.0f}/{q['max']}")

            check("프리뷰가 화면 폭을 꽉 채운다 (카드 테두리·여백 없음)",
                  abs(p["scroll"]["w"] - p["vw"]) <= 1 and p["scroll"]["left"] == 0
                  and p["previewRadius"] == "0px" and p["previewBorder"] == "0px",
                  f"w={p['scroll']['w']} left={p['scroll']['left']} r={p['previewRadius']} b={p['previewBorder']}")
            check("프리뷰가 충분히 크다 (높이 260px↑)", p["scroll"]["h"] >= 260, f"{p['scroll']['h']:.0f}px")
            check("재생 버튼 44px", p["play"]["w"] >= 44 and p["play"]["h"] >= 44,
                  f"{p['play']['w']}×{p['play']['h']}")
            check("트랙 토글 버튼 20px 이상", bool(p["tbtn"]) and p["tbtn"]["w"] >= 20,
                  f"{p['tbtn']}")
            check("가로·세로 넘침 없음", p["docW"] <= p["vw"] + 1 and p["docH"] <= p["vh"] + 1,
                  f"{p['docW']}×{p['docH']} / {p['vw']}×{p['vh']}")

            if args.shot and vp[0] == 390:
                os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
                page.screenshot(path=os.path.join(ROOT, "screenshots", "27-모바일-캡컷UI.png"))
                print("  · screenshots/27-모바일-캡컷UI.png")

        print("\n[데스크톱 1280×800 — 기존 레이아웃 유지]")
        page.set_viewport_size({"width": 1280, "height": 800})
        page.goto(base, wait_until="load")
        page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
        page.wait_for_timeout(500)
        d = page.evaluate(PROBE)
        check("툴바 11개가 한 줄에 모두 보인다",
              d["fullyVisible"] == 11 and d["scrollW"] <= d["clientW"] + 1,
              f"{d['fullyVisible']}개 · {d['scrollW']}/{d['clientW']}")
        check("데스크톱 툴바는 카드형 그대로", d["ctxBorderRadius"] != "0px", d["ctxBorderRadius"])
        check("데스크톱 가로 넘침 없음", d["docW"] <= d["vw"] + 1, f"{d['docW']}/{d['vw']}")

        real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
        check("콘솔 오류 0", not real, "; ".join(real[:3]))
        ctx.close()
        browser.close()
    httpd.shutdown()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
