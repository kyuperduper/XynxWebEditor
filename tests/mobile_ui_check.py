#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""모바일(iPhone 세로) UI 검증 — 캡컷식 하단 툴바 · 프리뷰 풀블리드 · 트랙 헤더 크기

390×844 · 375×812 화면에서 (320 · 430 은 넘침만) safe-area 인셋(상단 47/50 · 하단 34)을
:root{--sat/--sab} 로 재현해 다음을 확인한다.

  · 하단 툴바가 화면 바닥(홈 인디케이터)까지 이어지고 아래에 빈 여백이 없다
  · 툴바가 좌우 스크롤되고, 한 화면에 5~6개만 크게 보인다 (아이콘 24px · 버튼 60px)
  · 스크롤 끝에서는 오른쪽 페이드(스와이프 힌트)가 사라진다
  · 프리뷰가 카드 테두리·여백 없이 화면 폭을 꽉 채운다
  · 재생 44px · 트랙 토글 22px 등 터치 타깃이 커졌다
  · 가로 넘침(docScrollWidth > innerWidth)이 없다
  · 눈금자·플레이헤드 ▼ 손잡이를 손가락으로 끌면 재생 위치가 따라오고,
    타임라인 가로 스크롤과 섞이지 않는다 (v15 — 드래그 스크럽)
  · 스크럽 중 두 번째 손가락이 내려와도 줌 배율·스크롤이 변하지 않고(v16),
    플레이헤드는 손가락에 1:1 로 따라오고 비디오 탐색(seek)은 프레임당 1회로 합쳐진다
  · 핀치 줌은 스크럽 중이 아닐 때 그대로 동작한다
  · UI 글씨(눈금자·타임코드·툴바)는 드래그해도 선택되지 않고, 입력창은 그대로 선택·입력된다
  · 데스크톱(1280×800) 레이아웃은 그대로 — 툴바 11개가 한 줄에 모두 보인다

사용:
  python3 tests/mobile_ui_check.py [--shot]
필요: playwright(python) + chromium
환경변수: XYNX_CHROME (chromium 실행 파일 경로) · XYNX_CHROME_ARGS (추가 실행 인자)
"""
from __future__ import annotations

import argparse
import http.server
import os
import socket
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
CHROME = os.environ.get("XYNX_CHROME", "")
# 메모리·스레드가 좁은 환경에서는 XYNX_CHROME_ARGS="--single-process --no-zygote" 로 띄운다
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]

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


def timeline_project() -> dict:
    """모바일 타임라인 스와이프 테스트용 프로젝트 — 클립 6개(V1) + V2 레이어 1개.
       미디어를 열지 않아도 블록·드래그 좌표는 그대로 계산된다."""
    clips = []
    for i in range(6):
        clips.append({
            "id": f"c{i}", "kind": "video", "mediaId": "", "name": f"clip{i}.mp4",
            "start": 0, "end": 3, "speed": 1,
            "crop": {"zoom": 1, "panX": 0, "panY": 0},
            "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
            "transition": {"type": "none", "duration": 0},
        })
    return {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 18, "preset": "medium"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0.3, "loop": True, "muted": False, "name": "", "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": clips, "subtitles": [], "pips": [], "sfx": [],
        "tracks": [
            {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
            {"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None, "items": [{
                "id": "L1", "kind": "video", "mediaId": "", "name": "layer.mp4",
                "start": 0, "end": 2, "speed": 1, "volume": 0, "muted": True,
                "crop": {"zoom": 1, "panX": 0, "panY": 0},
                "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                "transition": {"type": "none", "duration": 0},
                "tlStart": 1.0, "trackId": "v2", "x": 0.5, "y": 0.5, "scale": 0.5,
            }]},
            {"id": "s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles", "items": []},
            {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
            {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
        ],
    }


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
    fullscreen: (() => { const b = document.getElementById('btnFullscreen').getBoundingClientRect();
      return {left: +b.left.toFixed(1), right: +b.right.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1)}; })(),
    transportScroll: (() => { const t = document.querySelector('.transport');
      return {scrollW: t.scrollWidth, clientW: t.clientWidth}; })(),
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
        kw = {"args": CHROME_ARGS}
        if CHROME:
            kw["executable_path"] = CHROME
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
            check("전체화면 버튼이 잘리지 않는다",
                  p["fullscreen"]["right"] <= p["vw"] - 4 and p["fullscreen"]["left"] >= 0
                  and p["transportScroll"]["scrollW"] <= p["transportScroll"]["clientW"] + 1,
                  f"right={p['fullscreen']['right']} / vw={p['vw']} · "
                  f"transport {p['transportScroll']['scrollW']}/{p['transportScroll']['clientW']}")
            check("전체화면 버튼 터치 타깃 40px 이상",
                  p["fullscreen"]["w"] >= 40 and p["fullscreen"]["h"] >= 40,
                  f"{p['fullscreen']['w']}×{p['fullscreen']['h']}")
            check("트랙 토글 버튼 20px 이상", bool(p["tbtn"]) and p["tbtn"]["w"] >= 20,
                  f"{p['tbtn']}")
            check("가로·세로 넘침 없음", p["docW"] <= p["vw"] + 1 and p["docH"] <= p["vh"] + 1,
                  f"{p['docW']}×{p['docH']} / {p['vw']}×{p['vh']}")

            if args.shot and vp[0] == 390:
                os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
                page.screenshot(path=os.path.join(ROOT, "screenshots", "27-모바일-캡컷UI.png"))
                print("  · screenshots/27-모바일-캡컷UI.png")

        # 320~430px 어느 폭에서도 재생 바가 넘치지 않는다 (전체화면 버튼 잘림 0)
        print("\n[320 · 430px — 재생 바 가로 넘침 없음]")
        for vp, top in (((320, 700), 44), ((430, 932), 47)):
            page.set_viewport_size({"width": vp[0], "height": vp[1]})
            page.goto(base, wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
            page.add_style_tag(content=f":root{{--sat:{top}px;--sab:34px;--sal:0px;--sar:0px}}")
            page.wait_for_timeout(400)
            q = page.evaluate(PROBE)
            check(f"{vp[0]}px 전체화면 버튼이 잘리지 않는다",
                  q["fullscreen"]["right"] <= q["vw"] - 2 and q["fullscreen"]["left"] >= 0
                  and q["transportScroll"]["scrollW"] <= q["transportScroll"]["clientW"] + 1,
                  f"right={q['fullscreen']['right']} / vw={q['vw']} · "
                  f"transport {q['transportScroll']['scrollW']}/{q['transportScroll']['clientW']}")
            check(f"{vp[0]}px 가로 넘침 없음", q["docW"] <= q["vw"] + 1, f"{q['docW']}/{q['vw']}")

        print("\n[모바일 타임라인 — 손가락 가로 스와이프 스크롤 · 편집 유지]")
        page.set_viewport_size({"width": 375, "height": 812})
        page.goto(base, wait_until="load")
        page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
        page.add_style_tag(content=":root{--sat:50px;--sab:34px;--sal:0px;--sar:0px}")
        page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }", timeline_project())
        page.wait_for_timeout(400)
        cdp = ctx.new_cdp_session(page)

        tl = page.evaluate("""() => {
          const sc = document.getElementById('tlScroll');
          const blocks = [...document.querySelectorAll('[data-block]')].map(b => {
            const r = b.getBoundingClientRect();
            return {kind: b.dataset.block, id: b.dataset.id,
                    x: r.left + Math.min(24, r.width / 2), y: r.top + r.height / 2,
                    w: r.width, left: r.left, right: r.right};
          });
          const lanes = [...document.querySelectorAll('.tl-lane')].map(l => { const r = l.getBoundingClientRect();
            return {cls: l.className, x: r.left + 40, y: r.top + r.height / 2}; });
          return {scrollW: sc.scrollWidth, clientW: sc.clientWidth, left: sc.scrollLeft, blocks, lanes};
        }""")
        check("타임라인이 가로로 스크롤될 만큼 길다",
              tl["scrollW"] > tl["clientW"] + 40, f"{tl['scrollW']}/{tl['clientW']}")

        # 빈 레인은 하단 툴바에 가리지 않는 것(보통 PIP 레인)을 고른다
        empty_lane = None
        for lane in tl["lanes"]:
            hit = page.evaluate("""([x, y]) => { const el = document.elementFromPoint(x, y);
              if (!el) return null; const laneEl = el.closest('.tl-lane');
              return laneEl ? laneEl.className : (el.className || el.tagName); }""",
                                [lane["x"], lane["y"]])
            if hit and "tl-lane" in str(hit) and "lane-pip" in str(hit):
                empty_lane = lane
                break
        if empty_lane is None:
            for lane in tl["lanes"]:
                hit = page.evaluate("""([x, y]) => { const el = document.elementFromPoint(x, y);
                  if (!el) return null; const laneEl = el.closest('.tl-lane');
                  return laneEl ? laneEl.className : (el.className || el.tagName); }""",
                                    [lane["x"], lane["y"]])
                if hit and "tl-lane" in str(hit) and not any(
                        b["y"] and abs(b["y"] - lane["y"]) < 4 for b in tl["blocks"]):
                    empty_lane = lane
                    break
        clip_block = next((b for b in tl["blocks"] if b["kind"] == "clip"), None)

        def scroll_left() -> float:
            return page.evaluate("() => document.getElementById('tlScroll').scrollLeft")

        def touch_swipe(x: float, y: float, dx: float, steps: int = 14, hold: float = 0.02) -> None:
            cdp.send("Input.dispatchTouchEvent",
                     {"type": "touchStart", "touchPoints": [{"x": x, "y": y, "id": 1}]})
            for i in range(1, steps + 1):
                cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                    {"x": x + dx * i / steps, "y": y, "id": 1}]})
                time.sleep(hold)
            cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            page.wait_for_timeout(120)

        def run_scrub_checks() -> None:
            """v15 — 눈금자·플레이헤드 손가락 드래그 스크럽 · UI 글씨 선택 차단"""
            print("\n[모바일 — 눈금자·플레이헤드 드래그 스크럽 · UI 글씨 선택 차단]")
            cdp_s = ctx.new_cdp_session(page)
            touch_id = [10]

            def flick(x: float, y: float, dx: float, steps: int = 10, hold: float = 0.02) -> None:
                touch_id[0] += 1
                tid = touch_id[0]
                cdp_s.send("Input.dispatchTouchEvent",
                           {"type": "touchStart", "touchPoints": [{"x": x, "y": y, "id": tid}]})
                for i in range(1, steps + 1):
                    cdp_s.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                        {"x": x + dx * i / steps, "y": y, "id": tid}]})
                    time.sleep(hold)
                cdp_s.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                page.wait_for_timeout(150)

            style_probe = """() => {
              const info = (sel) => { const e = document.querySelector(sel); if (!e) return null;
                const cs = getComputedStyle(e);
                return {u: cs.userSelect, wu: cs.webkitUserSelect}; };
              const ruler = document.getElementById('tlRuler');
              const ph = document.getElementById('playhead');
              const hit = document.querySelector('.tl-playhead .ph-hit');
              const lane = document.querySelector('.tl-lane');
              const rb = ruler.getBoundingClientRect();
              const pb = ph.getBoundingClientRect();
              const hb = hit ? hit.getBoundingClientRect() : null;
              const lb = lane ? lane.getBoundingClientRect() : null;
              const hcs = hit ? getComputedStyle(hit) : null;
              return {
                rulerTouch: getComputedStyle(ruler).touchAction,
                phTouch: getComputedStyle(ph).touchAction,
                hitW: hb ? +hb.width.toFixed(1) : 0,
                hitPe: hcs ? hcs.pointerEvents : null,
                hitTouch: hcs ? hcs.touchAction : null,
                hitBottom: hb ? +hb.bottom.toFixed(1) : null,
                laneTop: lb ? +lb.top.toFixed(1) : null,
                rulerPt: {x: rb.left + Math.min(150, rb.width * 0.6), y: rb.top + rb.height / 2},
                ui: {ruler: info('#tlRuler'), tick: info('.tl-tick'), timecode: info('.timecode'),
                     cur: info('#timeCur'), ctx: info('.ctx-btn'), trackName: info('.track-name'),
                     head: info('.head')},
                input: info('#engineUrl'),
                textarea: info('textarea'),
              };
            }"""

            for label, vp, top in (("390×844", (390, 844), 47), ("375×812", (375, 812), 50)):
                page.set_viewport_size({"width": vp[0], "height": vp[1]})
                page.goto(base, wait_until="load")
                page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
                page.add_style_tag(content=f":root{{--sat:{top}px;--sab:34px;--sal:0px;--sar:0px}}")
                page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }", timeline_project())
                page.wait_for_timeout(450)
                st = page.evaluate(style_probe)

                check(f"{label} 눈금자 touch-action:none — 가로 스크롤에 안 빼앗긴다",
                      st["rulerTouch"] == "none", str(st["rulerTouch"]))
                check(f"{label} 플레이헤드 ▼ 손잡이 36px 투명 히트 영역",
                      st["hitPe"] == "auto" and st["hitTouch"] == "none" and st["hitW"] >= 32,
                      f"w={st['hitW']} pe={st['hitPe']} touch={st['hitTouch']}")
                check(f"{label} 히트 영역이 트랙 블록을 가리지 않는다 (눈금자 높이까지)",
                      st["hitBottom"] is not None and st["laneTop"] is not None
                      and st["hitBottom"] <= st["laneTop"] + 0.5,
                      f"hitBottom={st['hitBottom']} laneTop={st['laneTop']}")

                ui_items = {k: v for k, v in st["ui"].items() if v}
                bad_ui = [k for k, v in ui_items.items() if v["u"] != "none" or v["wu"] != "none"]
                check(f"{label} UI 글씨 선택 차단 (눈금자·눈금숫자·타임코드·툴바·트랙명)",
                      bool(ui_items) and not bad_ui, ", ".join(bad_ui) or f"{len(ui_items)}곳 확인")
                check(f"{label} 입력창(input·textarea)은 글자 선택 유지",
                      bool(st["input"]) and st["input"]["u"] == "text" and st["input"]["wu"] == "text",
                      f"input={st['input']} textarea={st['textarea']}")

                def now() -> float:
                    return page.evaluate("() => window.__shorts.player.currentTime()")

                def head_x() -> float:
                    return page.evaluate(
                        "() => { const b = document.getElementById('playhead').getBoundingClientRect();"
                        " return b.left + b.width / 2; }")

                # ① 눈금자 드래그 → 재생 위치가 손가락을 따라온다 · 스크롤은 그대로
                page.evaluate("() => { const s = window.getSelection(); if (s) s.removeAllRanges(); }")
                t0, s0 = now(), scroll_left()
                flick(st["rulerPt"]["x"], st["rulerPt"]["y"], 70)
                t1, s1 = now(), scroll_left()
                sel_text = page.evaluate("() => (window.getSelection() || {toString: () => ''}).toString()")
                check(f"{label} 눈금자를 끌면 재생 위치가 움직인다",
                      t1 > t0 + 0.4, f"{t0:.2f}s → {t1:.2f}s (플레이헤드 x {head_x():.0f})")
                check(f"{label} 눈금자 드래그 중 타임라인은 스크롤되지 않는다",
                      abs(s1 - s0) <= 1, f"scrollLeft {s0:.0f} → {s1:.0f}")
                check(f"{label} 눈금자를 끌어도 UI 글씨가 선택되지 않는다",
                      not str(sel_text).strip(), repr(str(sel_text)[:40]))

                # ② 플레이헤드 ▼ 손잡이 드래그 → 재생 위치 이동 · 스크롤 분리
                hx = head_x()
                hb = page.evaluate("() => { const b = document.getElementById('playhead').getBoundingClientRect();"
                                   " return {x: b.left + b.width / 2, y: b.top + 6}; }")
                t1, s1 = now(), scroll_left()
                flick(hb["x"], hb["y"], 60, steps=8)
                t2, s2 = now(), scroll_left()
                check(f"{label} 플레이헤드 ▼ 손잡이를 끌면 재생 위치가 움직인다",
                      t2 > t1 + 0.3, f"{t1:.2f}s → {t2:.2f}s (시작 x {hx:.0f})")
                check(f"{label} 플레이헤드 드래그 중 타임라인은 스크롤되지 않는다",
                      abs(s2 - s1) <= 1, f"scrollLeft {s1:.0f} → {s2:.0f}")

                # ③ 빈 레인 스와이프 → 종전대로 가로 스크롤 (스크럽과 분리)
                pt = page.evaluate("""() => { for (const l of document.querySelectorAll('.tl-lane')) {
                  if (!/lane-pip/.test(l.className)) continue;
                  const b = l.getBoundingClientRect();
                  const x = b.left + Math.min(140, b.width * 0.5), y = b.top + b.height / 2;
                  const el = document.elementFromPoint(x, y);
                  if (el && el.closest('.tl-lane')) return {x, y}; }
                  return null; }""")
                if pt:
                    page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 0; }")
                    page.wait_for_timeout(120)
                    t_before = now()
                    flick(pt["x"] + 100, pt["y"], -90)
                    t_after = now()
                    moved = scroll_left()
                    check(f"{label} 빈 레인 손가락 스와이프는 여전히 가로 스크롤",
                          moved > 20, f"scrollLeft 0 → {moved:.0f}")
                    check(f"{label} 빈 레인 스와이프로는 재생 위치가 바뀌지 않는다",
                          abs(t_after - t_before) <= 0.05, f"{t_before:.2f}s → {t_after:.2f}s")
                else:
                    check(f"{label} 빈 레인 손가락 스와이프는 여전히 가로 스크롤", False, "빈 레인을 찾지 못함")

        def run_scrub_guard_checks() -> None:
            """v16 — 스크럽 중 핀치 줌 간섭 0 · 플레이헤드 1:1 · seek rAF 스로틀

            사용자 피드백: 아이폰에서 눈금자를 끌면 "드래그는 되는데 느낌이 좀 이상하다".
            원인은 (1) 스크럽 도중 두 번째 손가락이 닿으면 핀치 줌이 발동해 줌 배율·scrollLeft·
            재생 위치가 한꺼번에 튀고 (2) pointermove 마다 seek 로 <video>.currentTime 을 바꾸던 것.
            """
            print("\n[모바일 — 스크럽 중 핀치 줌 간섭 차단 · 플레이헤드 1:1 · seek rAF 스로틀]")
            g = ctx.new_cdp_session(page)
            tid = [60]

            def new_id() -> int:
                tid[0] += 1
                return tid[0]

            def load_mobile() -> dict:
                page.set_viewport_size({"width": 390, "height": 844})
                page.goto(base, wait_until="load")
                page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
                page.add_style_tag(content=":root{--sat:47px;--sab:34px;--sal:0px;--sar:0px}")
                page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }", timeline_project())
                page.evaluate("""() => {
                  const pl = window.__shorts.player; const orig = pl.seek.bind(pl);
                  window.__seeks = [];
                  pl.seek = (t) => { window.__seeks.push(t); return orig(t); };
                }""")
                page.wait_for_timeout(450)
                return page.evaluate("""() => { const b = document.getElementById('tlRuler').getBoundingClientRect();
                  return {x: b.left + 60, y: b.top + b.height / 2}; }""")

            state_js = """() => ({
              zoom: window.__shorts.timeline.zoom,
              pps: window.__shorts.timeline.pps,
              scrollLeft: document.getElementById('tlScroll').scrollLeft,
              t: window.__shorts.player.currentTime(),
              head: parseFloat(document.getElementById('playhead').style.left || '0'),
              scrub: !!window.__shorts.timeline._scrub,
              pointers: window.__shorts.timeline._pointers.size,
              pinch: !!window.__shorts.timeline._pinch,
            })"""

            def expect_t(x: float) -> float:
                return page.evaluate(
                    "(x) => { const c = document.getElementById('tlContent').getBoundingClientRect();"
                    " return (x - c.left) / window.__shorts.timeline.pps; }", x)

            # ① 눈금자를 한 손가락으로 끌다가 두 번째 손가락으로 핀치 -> 줌·스크롤 불변
            pt = load_mobile()
            s0 = page.evaluate(state_js)
            f1 = new_id()
            g.send("Input.dispatchTouchEvent",
                   {"type": "touchStart", "touchPoints": [{"x": pt["x"], "y": pt["y"], "id": f1}]})
            for i in range(1, 6):
                g.send("Input.dispatchTouchEvent", {"type": "touchMove",
                       "touchPoints": [{"x": pt["x"] + i * 8, "y": pt["y"], "id": f1}]})
                time.sleep(0.03)
            mid = page.evaluate(state_js)
            check("스크럽이 손가락을 따라간다",
                  mid["t"] > s0["t"] + 0.3 and mid["scrub"],
                  f"{s0['t']:.2f}s → {mid['t']:.2f}s · 플레이헤드 {mid['head']:.0f}px")

            f2 = new_id()
            g.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
                {"x": pt["x"] + 40, "y": pt["y"], "id": f1},
                {"x": pt["x"] + 150, "y": pt["y"], "id": f2}]})
            time.sleep(0.03)
            for i in range(1, 7):
                g.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                    {"x": pt["x"] + 40, "y": pt["y"], "id": f1},
                    {"x": pt["x"] + 150 + i * 15, "y": pt["y"], "id": f2}]})
                time.sleep(0.03)
            pinch = page.evaluate(state_js)
            check("스크럽 중 두 번째 손가락(핀치)이 줌 배율을 바꾸지 않는다",
                  abs(pinch["zoom"] - s0["zoom"]) < 1e-6,
                  f"zoom {s0['zoom']:.2f} → {pinch['zoom']:.2f}")
            check("스크럽 중 두 번째 손가락이 타임라인을 스크롤시키지 않는다",
                  pinch["scrollLeft"] == mid["scrollLeft"],
                  f"scrollLeft {mid['scrollLeft']:.0f} → {pinch['scrollLeft']:.0f}")
            check("스크럽 중에는 핀치 상태·포인터 추적이 만들어지지 않는다",
                  pinch["pinch"] is False and pinch["pointers"] == 0,
                  f"pinch={pinch['pinch']} pointers={pinch['pointers']}")
            check("두 번째 손가락이 와도 플레이헤드는 첫 손가락 위치 그대로",
                  abs(pinch["head"] - mid["head"]) <= 1,
                  f"{mid['head']:.0f}px → {pinch['head']:.0f}px")

            g.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            page.wait_for_timeout(150)
            end = page.evaluate(state_js)
            finger1_t = expect_t(pt["x"] + 40)
            check("손을 뗀 뒤 재생 위치가 첫 손가락 위치로 확정된다",
                  not end["scrub"] and abs(end["t"] - finger1_t) <= 0.06,
                  f"{end['t']:.2f}s / 기대 {finger1_t:.2f}s · scrub={end['scrub']}")

            # ② 한 프레임에 몰린 pointermove -> 플레이헤드는 1:1, seek 은 프레임당 1회
            load_mobile()
            burst = page.evaluate("""() => {
              const tl = window.__shorts.timeline;
              const ruler = document.getElementById('tlRuler');
              const rect = document.getElementById('tlContent').getBoundingClientRect();
              const id = 4242;
              const mk = (type, x) => new PointerEvent(type, {
                bubbles: true, cancelable: true, clientX: x, clientY: rect.top + 8,
                pointerId: id, pointerType: 'touch', isPrimary: true,
              });
              const head = () => parseFloat(document.getElementById('playhead').style.left || '0');
              const x0 = rect.left + 60;
              ruler.dispatchEvent(mk('pointerdown', x0));
              const afterDown = {seeks: window.__seeks.length, head: head(), scrub: !!tl._scrub};
              const xs = [66, 72, 78, 84, 90].map(d => x0 + d);
              xs.forEach(x => document.dispatchEvent(mk('pointermove', x)));
              const inTask = {seeks: window.__seeks.length, head: head()};
              window.__lastX = xs[xs.length - 1];
              return {afterDown, inTask, lastX: xs[xs.length - 1], contentLeft: rect.left};
            }""")
            page.wait_for_timeout(140)
            settled = page.evaluate(state_js)
            settled_seeks = page.evaluate("() => window.__seeks.length")
            page.evaluate("""() => {
              document.dispatchEvent(new PointerEvent('pointerup', {
                bubbles: true, clientX: window.__lastX, clientY: 0,
                pointerId: 4242, pointerType: 'touch' }));
            }""")
            page.wait_for_timeout(80)
            committed = page.evaluate(state_js)
            want_px = burst["lastX"] - burst["contentLeft"]
            check("플레이헤드 DOM 은 손가락 위치에 즉시 1:1 로 따라온다",
                  abs(burst["inTask"]["head"] - want_px) <= 0.6,
                  f"헤드 {burst['inTask']['head']:.1f}px / 손가락 {want_px:.1f}px")
            check("한 프레임에 몰린 이동은 seek 을 한 번으로 합친다 (rAF 스로틀)",
                  burst["inTask"]["seeks"] == burst["afterDown"]["seeks"]
                  and settled_seeks - burst["afterDown"]["seeks"] == 1,
                  f"5회 이동 → 대기 {burst['inTask']['seeks'] - burst['afterDown']['seeks']}회 · "
                  f"한 프레임 뒤 {settled_seeks - burst['afterDown']['seeks']}회")
            check("프레임이 지나면 그 프레임의 마지막 손가락 위치로 탐색한다",
                  abs(settled["t"] - (want_px / settled["pps"])) <= 0.03,
                  f"{settled['t']:.3f}s / 기대 {want_px / settled['pps']:.3f}s")
            check("손을 뗀 뒤에도 마지막 위치로 정확히 확정된다",
                  not committed["scrub"]
                  and abs(committed["t"] - (want_px / committed["pps"])) <= 0.03,
                  f"{committed['t']:.3f}s · scrub={committed['scrub']}")

            # ③ 핀치 줌은 스크럽 중이 아닐 때 그대로 동작한다 (기능 유지)
            load_mobile()
            lane = page.evaluate("""() => {
              const l = document.querySelector('.tl-lane.lane-pip') || document.querySelector('.tl-lane');
              const b = l.getBoundingClientRect();
              return {x: b.left + Math.min(120, b.width * 0.4), y: b.top + b.height / 2}; }""")
            z0 = page.evaluate("() => window.__shorts.timeline.zoom")
            p1, p2 = new_id(), new_id()
            g.send("Input.dispatchTouchEvent",
                   {"type": "touchStart", "touchPoints": [{"x": lane["x"] - 30, "y": lane["y"], "id": p1}]})
            time.sleep(0.02)
            g.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
                {"x": lane["x"] - 30, "y": lane["y"], "id": p1},
                {"x": lane["x"] + 30, "y": lane["y"], "id": p2}]})
            time.sleep(0.02)
            for i in range(1, 8):
                g.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                    {"x": lane["x"] - 30 - i * 8, "y": lane["y"], "id": p1},
                    {"x": lane["x"] + 30 + i * 8, "y": lane["y"], "id": p2}]})
                time.sleep(0.02)
            z1 = page.evaluate("() => window.__shorts.timeline.zoom")
            g.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            page.wait_for_timeout(120)
            check("스크럽 중이 아닐 때 두 손가락 핀치 줌은 그대로 동작한다",
                  z1 > z0 + 0.3, f"zoom {z0:.2f} → {z1:.2f}")

        if empty_lane:
            before = scroll_left()
            touch_swipe(empty_lane["x"] + 120, empty_lane["y"], -110)
            after = scroll_left()
            check("빈 트랙을 손가락으로 밀면 타임라인이 스크롤된다",
                  after > before + 20, f"scrollLeft {before:.0f} → {after:.0f}")
            touch_swipe(empty_lane["x"] + 20, empty_lane["y"], 110)
            back = scroll_left()
            check("반대로 밀면 되돌아온다", back < after - 20, f"scrollLeft {after:.0f} → {back:.0f}")
            page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 0; }")
            page.wait_for_timeout(120)
        else:
            check("빈 트랙을 손가락으로 밀면 타임라인이 스크롤된다", False, "빈 레인을 찾지 못함")

        if clip_block:
            before = scroll_left()
            touch_swipe(clip_block["right"] - 8, clip_block["y"], -110)
            after = scroll_left()
            check("클립 블록 위를 밀어도 스크롤된다 (선택 전)",
                  after > before + 20, f"scrollLeft {before:.0f} → {after:.0f}")
            sel_after_swipe = page.evaluate("() => window.__shorts.selection")
            check("스와이프만으로는 클립이 선택되지 않는다",
                  not (sel_after_swipe or {}).get("kind"), str(sel_after_swipe))
            page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 0; }")
            page.wait_for_timeout(150)

            # 톡 = 선택
            box = page.evaluate("""() => { const b = document.querySelector('[data-block=\"clip\"]');
              const r = b.getBoundingClientRect();
              return {x: r.left + Math.min(30, r.width / 2), y: r.top + r.height / 2}; }""")
            page.touchscreen.tap(box["x"], box["y"])
            page.wait_for_timeout(250)
            sel = page.evaluate("() => window.__shorts.selection")
            check("손가락으로 톡 누르면 클립이 선택된다", (sel or {}).get("kind") == "clip", str(sel))
        else:
            check("클립 블록 위를 밀어도 스크롤된다 (선택 전)", False, "clip block 없음")

        # 선택된 레이어는 손가락으로 그대로 드래그된다 (편집 기능 유지)
        layer = page.evaluate("""() => { const b = document.querySelector('[data-block=\"layer\"]');
          if (!b) return null; const r = b.getBoundingClientRect();
          return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }""")
        if layer:
            page.touchscreen.tap(layer["x"], layer["y"])
            page.wait_for_timeout(250)
            sel = page.evaluate("() => window.__shorts.selection")
            check("레이어 톡 → 선택", (sel or {}).get("kind") == "layer", str(sel))
            before_ts = page.evaluate("""() => { const p = window.__shorts.project;
              for (const t of SE.state.tracksOf(p, 'video')) { if (t.legacy === 'clips') continue;
                const it = SE.state.trackItems(p, t).find(x => x.id === 'L1'); if (it) return it.tlStart; }
              return null; }""")
            box2 = page.evaluate("""() => { const b = document.querySelector('[data-block=\"layer\"]');
              const r = b.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }""")
            cdp.send("Input.dispatchTouchEvent",
                     {"type": "touchStart", "touchPoints": [{"x": box2["x"], "y": box2["y"], "id": 2}]})
            for i in range(1, 12):
                cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                    {"x": box2["x"] + 8 * i, "y": box2["y"], "id": 2}]})
                time.sleep(0.02)
            cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            page.wait_for_timeout(250)
            after_ts = page.evaluate("""() => { const p = window.__shorts.project;
              for (const t of SE.state.tracksOf(p, 'video')) { if (t.legacy === 'clips') continue;
                const it = SE.state.trackItems(p, t).find(x => x.id === 'L1'); if (it) return it.tlStart; }
              return null; }""")
            check("선택된 레이어는 손가락 드래그로 움직인다",
                  before_ts is not None and after_ts is not None and after_ts > before_ts + 0.05,
                  f"tlStart {before_ts} → {after_ts}")

        def run_empty_lane_checks() -> None:
            """v21 — 빈 레인 안내 문구(+ PIP 오버레이 · 자막 추가 · BGM 추가 · + 효과음)가
            타임라인을 가로로 스크롤하거나 줌을 키워도 늘 스크롤 창(.tl-scroll) 가운데에 머문다.

            사용자 피드백: 아이폰 실기 스크린샷에서 안내 문구가 화면 가운데가 아니라 오른쪽에
            박혀 있는 것처럼 보였다 — 종전에는 트랙 전체 길이의 가운데에 절대배치되어
            스크롤·줌에 따라 중앙을 벗어났다.
            """
            print("\n[타임라인 — 빈 레인 안내 문구가 스크롤 창 가운데에 고정 (v21)]")
            lane_probe = """() => {
              const sc = document.getElementById('tlScroll');
              const scr = sc.getBoundingClientRect();
              const cx = scr.left + scr.width / 2;
              const rows = [...document.querySelectorAll('.lane-empty')].map(e => {
                const sp = (e.querySelector('span') || e).getBoundingClientRect();
                const box = e.getBoundingClientRect();
                const hx = sp.left + sp.width / 2, hy = sp.top + sp.height / 2;
                const hit = document.elementFromPoint(hx, hy);
                return {txt: (e.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 18),
                        textCx: +hx.toFixed(1), textCy: +hy.toFixed(1),
                        boxLeft: +box.left.toFixed(1), boxRight: +box.right.toFixed(1),
                        asBtn: e.classList.contains('as-btn'),
                        hit: hit ? (hit.closest('.lane-empty') ? 'lane-empty' : (hit.className || hit.tagName)) : null};
              });
              return {cx: +cx.toFixed(1), left: +scr.left.toFixed(1), right: +scr.right.toFixed(1),
                      scrollLeft: +sc.scrollLeft.toFixed(1), scrollW: sc.scrollWidth, clientW: sc.clientWidth,
                      contentW: +document.getElementById('tlContent').getBoundingClientRect().width.toFixed(1),
                      rows};
            }"""

            def centered(tag: str, label: str, d: dict) -> None:
                if not d["rows"]:
                    check(f"{label} {tag} 빈 레인 안내 문구가 있다", False, ".lane-empty 없음")
                    return
                bad = [(r["txt"], round(r["textCx"] - d["cx"], 1)) for r in d["rows"]
                       if abs(r["textCx"] - d["cx"]) > 4]
                check(f"{label} {tag} 안내 문구가 스크롤 창 가운데 (±4px)",
                      not bad, ", ".join(f"{t} {dd:+.1f}px" for t, dd in bad)
                      or f"{len(d['rows'])}개 · 중앙 {d['cx']:.0f}")

            for label, vp, top in (("390×844", (390, 844), 47), ("1280×800", (1280, 800), 0)):
                page.set_viewport_size({"width": vp[0], "height": vp[1]})
                page.goto(base, wait_until="load")
                page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
                if top:
                    page.add_style_tag(content=f":root{{--sat:{top}px;--sab:34px;--sal:0px;--sar:0px}}")
                page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }",
                              timeline_project())
                page.wait_for_timeout(450)
                if vp[0] >= 1000:
                    # 데스크톱은 화면이 넓어 기본 줌에서 스크롤 여유가 100px 남짓이다 — 줌 2배로 길게 만든다
                    page.evaluate("() => { window.__shorts.timeline.setZoom(2, true); }")
                    page.wait_for_timeout(300)
                a = page.evaluate(lane_probe)
                check(f"{label} 긴 타임라인 (가로 스크롤 여유 {a['scrollW'] - a['clientW']}px)",
                      a["scrollW"] > a["clientW"] + 150, f"{a['scrollW']}/{a['clientW']}")
                centered("scrollLeft=0", label, a)

                page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 180; }")
                page.wait_for_timeout(250)
                b = page.evaluate(lane_probe)
                check(f"{label} 가로 스크롤 150px 이상 ", b["scrollLeft"] >= 150,
                      f"scrollLeft {a['scrollLeft']:.0f} → {b['scrollLeft']:.0f}")
                centered(f"scrollLeft={b['scrollLeft']:.0f}", label, b)
                check(f"{label} 스크롤해도 안내 문구는 같은 자리에 머문다",
                      bool(a["rows"]) and all(abs(x["textCx"] - y["textCx"]) <= 1
                                             for x, y in zip(a["rows"], b["rows"])),
                      f"최대 이동 {max((abs(x['textCx'] - y['textCx']) for x, y in zip(a['rows'], b['rows'])), default=-1):.1f}px")
                check(f"{label} 안내 문구가 스크롤 창 밖으로 나가지 않는다",
                      all(r["boxLeft"] >= b["left"] - 1 and r["boxRight"] <= b["right"] + 1
                          for r in b["rows"]),
                      f"창 {b['left']:.0f}~{b['right']:.0f} · 문구 " +
                      ", ".join(f"{r['boxLeft']:.0f}~{r['boxRight']:.0f}" for r in b["rows"][:2]))

                # 줌을 키워 콘텐츠가 길어져도 같은 자리 (scrollLeft 유지)
                page.evaluate("() => { window.__shorts.timeline.setZoom(2, true);"
                              " document.getElementById('tlScroll').scrollLeft = 300; }")
                page.wait_for_timeout(350)
                z = page.evaluate(lane_probe)
                check(f"{label} 줌 2배 · scrollLeft {z['scrollLeft']:.0f} 에서도 가운데",
                      bool(z["rows"]) and all(abs(r["textCx"] - z["cx"]) <= 4 for r in z["rows"]),
                      f"{z['scrollW']}/{z['clientW']} · " +
                      ", ".join(f"{r['txt']} {r['textCx'] - z['cx']:+.1f}px" for r in z["rows"][:2]))

                # 안내 문구 버튼은 스크롤한 뒤에도 손가락/마우스로 짚인다
                pip = next((r for r in b["rows"] if "PIP" in r["txt"]), None)
                check(f"{label} 스크롤한 뒤에도 PIP 안내 버튼이 눌린다 (히트 영역)",
                      bool(pip) and pip["asBtn"] and pip["hit"] == "lane-empty",
                      str(pip)[:120] if pip else "PIP 안내 없음")

            # 실제 손가락 톡 → PIP 파일 선택이 열린다 (모바일)
            page.set_viewport_size({"width": 390, "height": 844})
            page.goto(base, wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
            page.add_style_tag(content=":root{--sat:47px;--sab:34px;--sal:0px;--sar:0px}")
            page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }",
                          timeline_project())
            page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 180; }")
            page.wait_for_timeout(450)
            t = page.evaluate(lane_probe)
            pip = next((r for r in t["rows"] if "PIP" in r["txt"]), None)
            if pip:
                try:
                    with page.expect_file_chooser(timeout=4000):
                        page.touchscreen.tap(pip["textCx"], pip["textCy"])
                    opened = True
                except Exception:  # noqa: BLE001 - 열리지 않으면 실패로 기록
                    opened = False
                check("390×844 스크롤 뒤 빈 레인 안내를 톡하면 PIP 파일 선택이 열린다", opened,
                      f"톡 지점 {pip['textCx']:.0f},{pip['textCy']:.0f}")
            else:
                check("390×844 스크롤 뒤 빈 레인 안내를 톡하면 PIP 파일 선택이 열린다", False, "PIP 안내 없음")

        run_scrub_checks()
        run_scrub_guard_checks()
        run_empty_lane_checks()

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

        # 마우스 드래그는 종전과 동일 — 선택 전에도 바로 드래그된다
        print("\n[데스크톱 — 마우스 드래그 편집 유지]")
        page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }", timeline_project())
        page.wait_for_timeout(400)
        before_ts = page.evaluate("""() => { const p = window.__shorts.project;
          for (const t of SE.state.tracksOf(p, 'video')) { if (t.legacy === 'clips') continue;
            const it = SE.state.trackItems(p, t).find(x => x.id === 'L1'); if (it) return it.tlStart; }
          return null; }""")
        box = page.evaluate("""() => { const b = document.querySelector('[data-block=\"layer\"]');
          if (!b) return null; const r = b.getBoundingClientRect();
          return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }""")
        if box:
            page.mouse.move(box["x"], box["y"])
            page.mouse.down()
            for step in range(1, 11):
                page.mouse.move(box["x"] + step * 12, box["y"])
                page.wait_for_timeout(12)
            page.mouse.up()
            page.wait_for_timeout(250)
            after_ts = page.evaluate("""() => { const p = window.__shorts.project;
              for (const t of SE.state.tracksOf(p, 'video')) { if (t.legacy === 'clips') continue;
                const it = SE.state.trackItems(p, t).find(x => x.id === 'L1'); if (it) return it.tlStart; }
              return null; }""")
            check("마우스 드래그로 레이어가 움직인다",
                  before_ts is not None and after_ts is not None and after_ts > before_ts + 0.05,
                  f"tlStart {before_ts} → {after_ts}")
        else:
            check("마우스 드래그로 레이어가 움직인다", False, "레이어 블록 없음")

        # 눈금자 마우스 드래그 스크럽도 그대로 (터치 분기 회귀 방지)
        rr = page.evaluate("""() => { const b = document.getElementById('tlRuler').getBoundingClientRect();
          return {x: b.left + 40, y: b.top + b.height / 2}; }""")
        page.evaluate("() => window.__shorts.player.seek(0)")
        page.mouse.move(rr["x"], rr["y"])
        page.mouse.down()
        for step in range(1, 9):
            page.mouse.move(rr["x"] + step * 15, rr["y"])
            page.wait_for_timeout(12)
        page.mouse.up()
        page.wait_for_timeout(200)
        t_mouse = page.evaluate("() => window.__shorts.player.currentTime()")
        check("눈금자 마우스 드래그로도 스크럽된다", t_mouse > 0.4, f"{t_mouse:.2f}s")

        real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
        check("콘솔 오류 0", not real, "; ".join(real[:3]))
        ctx.close()
        browser.close()
    httpd.shutdown()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
