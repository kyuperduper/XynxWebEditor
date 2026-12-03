#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""iOS PWA 전체화면 검증 — 아이폰 크기 + safe-area 인셋을 재현해 레이아웃을 확인한다.

Chromium 의 CDP `Emulation.setSafeAreaInsetsOverride` 로 iOS 의
env(safe-area-inset-top/bottom/left/right) 를 실제 값으로 만들어 검사한다.
(그 CDP 메서드가 없는 Chromium 빌드에서는 :root 의 --sat/--sab/--sal/--sar CSS 변수를
 같은 값으로 덮어써 동일한 레이아웃을 만든다 — 앱 CSS 가 그 변수를 safe-area 폴백으로 쓴다.)

  · 상단 .topbar 가 상태바(노치) 높이만큼 안쪽에서 시작하고, 배경은 화면 맨 위까지 깔린다
  · index.html 의 apple-mobile-web-app-status-bar-style 은 black (불투명 검정 — v40 부터)
  · html/body 가 화면 전체 높이를 채운다(위아래 빈 여백 없음)
  · 하단 .context-bar 가 화면 바닥까지 이어지고 홈 인디케이터를 padding 으로 품는다
  · 가로 모드에서 노치 좌우(47px)를 비켜난다

사용:
  python3 tests/ios_pwa_check.py [--shot]
결과: 통과/실패 출력, --shot 이면 screenshots/26-ios-pwa-fullscreen.png 도 갱신
필요: playwright(python) + chromium
"""
from __future__ import annotations

import argparse
import http.server
import os
import re
import socket
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
SHOT = os.path.join(ROOT, "screenshots", "26-ios-pwa-fullscreen.png")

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


def free_port(start: int = 8231) -> int:
    for port in range(start, start + 40):
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", port)) != 0:
                return port
    raise RuntimeError("no free port")


PROBE_PORTRAIT = """() => {
  const r = (sel) => { const el = document.querySelector(sel); return el ? el.getBoundingClientRect().toJSON() : null; };
  const tb = document.querySelector('.topbar');
  const cs = getComputedStyle(tb);
  const main = getComputedStyle(document.querySelector('.app-main'));
  return {
    vw: innerWidth, vh: innerHeight,
    bodyH: document.body.getBoundingClientRect().height,
    bodyTop: document.body.getBoundingClientRect().top,
    scrollH: document.documentElement.scrollHeight,
    scrollW: document.documentElement.scrollWidth,
    topbar: r('.topbar'), padTop: cs.paddingTop, padLeft: cs.paddingLeft, padRight: cs.paddingRight,
    topbarBg: cs.backgroundColor,
    logo: r('.brand .logo'), appMain: r('.app-main'), ctxBar: r('#contextBar'),
    mainPadBottom: main.paddingBottom,
    ctxPadBottom: getComputedStyle(document.querySelector('#contextBar')).paddingBottom,
    htmlBg: getComputedStyle(document.documentElement).backgroundColor,
    atStatus: (document.elementFromPoint(innerWidth / 2, 20) || {}).className || '',
  };
}"""

PROBE_LANDSCAPE = """() => {
  const r = (sel) => { const el = document.querySelector(sel); return el ? el.getBoundingClientRect().toJSON() : null; };
  const cs = getComputedStyle(document.querySelector('.topbar'));
  return {padLeft: cs.paddingLeft, padRight: cs.paddingRight, logo: r('.brand .logo'),
          ctxBar: r('#contextBar'), bodyH: document.body.getBoundingClientRect().height, vh: innerHeight};
}"""


def check_pwa_meta() -> None:
    """index.html 의 iOS PWA 메타 — 상태바는 불투명 검정(black, v40).

    black-translucent 면 웹 콘텐츠가 상태바 뒤로 올라가 반투명 흐림이 보인다.
    black 은 상태바를 불투명 검정으로 그리므로 흐림이 없고, 콘텐츠는 상태바 아래에서 시작한다.
    """
    print("\n[index.html iOS PWA 메타]")
    with open(os.path.join(WEB, "index.html"), encoding="utf-8") as f:
        html = f.read()
    m = re.search(r'<meta\s+name="apple-mobile-web-app-status-bar-style"\s+content="([^"]*)"', html)
    check("상태바 스타일이 black", bool(m) and m.group(1) == "black",
          m.group(1) if m else "meta 없음")
    check("black-translucent 잔여 없음", "black-translucent" not in html)
    check("apple-mobile-web-app-capable=yes",
          bool(re.search(r'<meta\s+name="apple-mobile-web-app-capable"\s+content="yes"', html)))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="문서용 스크린샷도 갱신")
    args = ap.parse_args()

    check_pwa_meta()

    port = free_port()
    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=WEB, **kw)  # noqa: E731
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}/"

    from playwright.sync_api import sync_playwright
    errors: list[str] = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        ctx = browser.new_context(viewport={"width": 390, "height": 844},
                                  device_scale_factor=3, is_mobile=True, has_touch=True)
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        cdp = ctx.new_cdp_session(page)
        native_insets = {"ok": True}

        current = {"top": 0, "bottom": 0, "left": 0, "right": 0}

        def css_insets() -> None:
            """CDP 가 없을 때 — 앱 CSS 가 그대로 쓰는 :root 변수를 같은 값으로 덮어쓴다."""
            page.add_style_tag(content=(
                f":root{{--sat:{current['top']}px;--sab:{current['bottom']}px;"
                f"--sal:{current['left']}px;--sar:{current['right']}px}}"))

        def insets(top=0, bottom=0, left=0, right=0) -> None:
            """iOS 안전영역 인셋 — CDP 우선, 없으면 같은 값의 CSS 변수로 대체."""
            current.update({"top": top, "bottom": bottom, "left": left, "right": right})
            if native_insets["ok"]:
                try:
                    cdp.send("Emulation.setSafeAreaInsetsOverride",
                             {"insets": {"top": top, "bottom": bottom, "left": left, "right": right}})
                    return
                except Exception as exc:  # noqa: BLE001 — 이 빌드에 CDP 메서드가 없을 수 있다
                    native_insets["ok"] = False
                    print(f"  (CDP setSafeAreaInsetsOverride 없음 — CSS 변수 폴백: {str(exc)[:60]})")
            css_insets()

        def load(url: str) -> None:
            """페이지를 열고, 폴백 모드에서는 새 문서에 인셋 변수를 다시 심는다."""
            page.goto(url, wait_until="load")
            if not native_insets["ok"]:
                css_insets()

        print("\n[iOS 세로 390×844 · 인셋 상단 59 / 하단 34]")
        insets(top=59, bottom=34)
        load(base)
        page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
        page.wait_for_timeout(600)
        p = page.evaluate(PROBE_PORTRAIT)
        check("상단바가 상태바(59px)를 비켜남", p["padTop"] == "59px", p["padTop"])
        check("상단바 내용이 상태바 아래", p["logo"]["top"] >= 59, f"logo.y={p['logo']['top']:.1f}")
        check("상단바가 화면 맨 위(0px)부터", p["topbar"]["top"] == 0, str(p["topbar"]["top"]))
        check("상태바 뒤까지 상단바 배경", "topbar" in p["atStatus"], p["atStatus"])
        check("본문이 화면 전체 높이(빈 여백 없음)",
              abs(p["bodyH"] - p["vh"]) <= 1 and p["bodyTop"] == 0,
              f"body={p['bodyH']:.1f} / vh={p['vh']}")
        check("넘침 없음", p["scrollH"] <= p["vh"] + 1 and p["scrollW"] <= p["vw"] + 1,
              f"{p['scrollW']}x{p['scrollH']} / {p['vw']}x{p['vh']}")
        check("하단까지 꽉 참", abs(p["appMain"]["bottom"] - p["vh"]) <= 1,
              f"app-main.bottom={p['appMain']['bottom']:.1f}")
        # 모바일 하단 툴바는 풀블리드로 화면 바닥까지 이어지고, 홈 인디케이터(34px)는
        # 툴바 자신의 padding-bottom 으로 품는다 (아래에 빈 여백이 남지 않는다)
        check("하단 툴바가 화면 바닥 + 홈 인디케이터(34px)를 품는다",
              abs(p["ctxBar"]["bottom"] - p["vh"]) <= 1 and p["ctxPadBottom"] == "34px",
              f"ctx.bottom={p['ctxBar']['bottom']:.1f} / vh={p['vh']} · pad={p['ctxPadBottom']}")
        # 상태바(노치) 자리는 상단바 배경이 그대로 이어져야 한다 — html 배경이
        # 상단바 톤과 같으면 위쪽에 검은 띠가 생기지 않는다 (톤이 바뀌어도 이 비교는 유지된다)
        check("노치 자리 배경이 상단바 톤(검정 띠 없음)", p["htmlBg"] == p["topbarBg"],
              f"html={p['htmlBg']} topbar={p['topbarBg']}")

        print("\n[iOS 가로 844×390 · 노치 좌우 47]")
        insets(top=0, bottom=21, left=47, right=47)
        page.set_viewport_size({"width": 844, "height": 390})
        page.wait_for_timeout(500)
        l = page.evaluate(PROBE_LANDSCAPE)
        check("상단바·툴바가 노치(좌우 47px)를 비켜남",
              l["padLeft"] == "47px" and l["padRight"] == "47px"
              and l["logo"]["left"] >= 47 and l["ctxBar"]["left"] >= 47,
              f"pad={l['padLeft']}/{l['padRight']} logo.x={l['logo']['left']:.1f} ctx.x={l['ctxBar']['left']:.1f}")
        check("가로에서도 본문 높이 꽉 참", abs(l["bodyH"] - l["vh"]) <= 1,
              f"body={l['bodyH']:.1f} / vh={l['vh']}")

        print("\n[인셋 0 · 일반 브라우저]")
        insets()
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(400)
        n = page.evaluate("""() => ({padTop: getComputedStyle(document.querySelector('.topbar')).paddingTop,
                                    bodyH: document.body.getBoundingClientRect().height, vh: innerHeight})""")
        check("상단바 기본 여백 복귀", n["padTop"] == "7px" and abs(n["bodyH"] - n["vh"]) <= 1,
              f"pad={n['padTop']} body={n['bodyH']:.1f}/{n['vh']}")

        if args.shot:
            insets(top=59, bottom=34)
            if os.path.isfile(CLIP_P):
                page.set_input_files("#fileMedia", [CLIP_P])
                page.wait_for_function("window.__shorts.project.clips.length === 1", timeout=30000)
                page.wait_for_timeout(1200)
                page.evaluate("window.__shorts.player.seek(0.6)")
                page.evaluate("SE.ui.addSubtitleAtPlayhead()")
                page.wait_for_timeout(500)
                page.evaluate("SE.ui.closeSheet()")
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.wait_for_timeout(400)
            os.makedirs(os.path.dirname(SHOT), exist_ok=True)
            page.screenshot(path=SHOT)
            print("  · 스크린샷:", os.path.relpath(SHOT, ROOT))

        real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
        check("콘솔 오류 0", not real, "; ".join(real[:3]))
        ctx.close()
        browser.close()
    httpd.shutdown()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
