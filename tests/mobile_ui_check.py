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
  · (v23) 플레이헤드가 래인 가로 가운데에 고정되고, 타임라인을 좌우로 밀면 재생 시간이 따라온다
    (스크롤 → seek 되먹임 0 · rAF 스로틀 · 0초/끝까지 중앙에 정확히 · 핀치 줌은 시간을 바꾸지 않는다)
  · 데스크톱은 종전 그대로 — 플레이헤드가 시간 위치로 움직이고 눈금자 드래그 스크럽이 동작한다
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
  const btns = [...document.querySelectorAll('.ctx-btn')].filter(b => !b.hidden)
    .map(b => b.getBoundingClientRect());   /* 분할 직후에만 보이는 맥락 '삭제'(#btnSplitDelete)는 숨김 상태에선 세지 않는다 */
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

        def run_center_playhead_checks() -> None:
            """v23 — 모바일 중앙 고정 플레이헤드 (캡컷식)

            <=820px 에서는 플레이헤드 세로선이 래인 영역의 가로 가운데에 고정되고,
            타임라인 트랙을 좌우로 밀면(scrollLeft) 재생 시간이 따라온다.
            · 눈금자·빈 레인의 스와이프는 스크럽이 아니라 타임라인 가로 스크롤이다
            · 좌우 패딩 덕분에 0.00초와 총 길이 끝도 중앙에 정확히 온다
            · 외부 seek(t)·재생은 scrollLeft 를 그 시간으로 맞춘다
            · UI 글씨는 드래그해도 선택되지 않는다 (입력창은 그대로)
            """
            print("\n[모바일 — 중앙 고정 플레이헤드 · 트랙을 밀면 시간이 따라온다 (v23)]")
            g = ctx.new_cdp_session(page)
            tid = [120]

            style_probe = """() => {
              const info = (sel) => { const e = document.querySelector(sel); if (!e) return null;
                const cs = getComputedStyle(e);
                return {u: cs.userSelect, wu: cs.webkitUserSelect}; };
              const sc = document.getElementById('tlScroll');
              const c = document.getElementById('tlContent');
              const ph = document.getElementById('playhead');
              const heads = document.getElementById('trackHeads');
              const hit = document.querySelector('.tl-playhead .ph-hit');
              const sr = sc.getBoundingClientRect(), cr = c.getBoundingClientRect();
              const hr = heads.getBoundingClientRect(), pr = ph.getBoundingClientRect();
              const tl = window.__shorts.timeline;
              const lane = document.querySelector('.tl-lane');
              const lb = lane ? lane.getBoundingClientRect() : null;
              const hb = hit ? hit.getBoundingClientRect() : null;
              const hcs = hit ? getComputedStyle(hit) : null;
              return {
                centerOn: !!tl._centerOn(), pps: tl.pps, total: tl.total,
                cls: c.className,
                headW: +hr.width.toFixed(1), pad: tl._centerPad(),
                marginLeft: parseFloat(getComputedStyle(c).marginLeft || '0'),
                contentW: +cr.width.toFixed(1),
                scrollW: sc.scrollWidth, clientW: sc.clientWidth,
                phX: +(pr.left + pr.width / 2).toFixed(1),
                laneCenter: +((hr.right + sr.right) / 2).toFixed(1),
                scrollCenter: +(sr.left + sr.width / 2).toFixed(1),
                rulerTouch: getComputedStyle(document.getElementById('tlRuler')).touchAction,
                hitDisplay: hcs ? getComputedStyle(hit).display : null,
                hitBottom: hb ? +hb.bottom.toFixed(1) : null,
                laneTop: lb ? +lb.top.toFixed(1) : null,
                rulerPt: {x: sr.left + hr.width + 120, y: sr.top + 13},
                ui: {ruler: info('#tlRuler'), tick: info('.tl-tick'), timecode: info('.timecode'),
                     cur: info('#timeCur'), ctx: info('.ctx-btn'), trackName: info('.track-name'),
                     head: info('.head')},
                input: info('#engineUrl'),
                textarea: info('textarea'),
              };
            }"""

            def state() -> dict:
                return page.evaluate("""() => ({
                  t: window.__shorts.player.currentTime(),
                  s: document.getElementById('tlScroll').scrollLeft,
                  pps: window.__shorts.timeline.pps,
                  max: (() => { const sc = document.getElementById('tlScroll');
                    return sc.scrollWidth - sc.clientWidth; })(),
                  ph: parseFloat(document.getElementById('playhead').style.left || '0'),
                })""")

            def head_probe() -> dict:
                return page.evaluate("""() => {
                  const ph = document.getElementById('playhead').getBoundingClientRect();
                  const heads = document.getElementById('trackHeads').getBoundingClientRect();
                  const sc = document.getElementById('tlScroll').getBoundingClientRect();
                  return {phX: ph.left + ph.width / 2, laneCenter: (heads.right + sc.right) / 2};
                }""")

            for label, vp, top in (("390×844", (390, 844), 47), ("375×812", (375, 812), 50)):
                page.set_viewport_size({"width": vp[0], "height": vp[1]})
                page.goto(base, wait_until="load")
                page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
                page.add_style_tag(content=f":root{{--sat:{top}px;--sab:34px;--sal:0px;--sar:0px}}")
                page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }", timeline_project())
                page.wait_for_timeout(450)
                st = page.evaluate(style_probe)

                check(f"{label} 중앙 고정 플레이헤드 모드", st["centerOn"] and "center-head" in st["cls"],
                      f"centerOn={st['centerOn']} cls={st['cls']}")
                check(f"{label} 플레이헤드가 래인 가로 가운데에 고정",
                      abs(st["phX"] - st["laneCenter"]) <= 1.5,
                      f"playhead {st['phX']:.1f} · lane center {st['laneCenter']:.1f}")
                check(f"{label} 좌우 패딩 = (스크롤창 − 트랙헤더)/2",
                      abs(st["pad"] - (st["clientW"] - st["headW"]) / 2) <= 1
                      and abs(st["marginLeft"] - st["pad"]) <= 1,
                      f"pad {st['pad']} margin {st['marginLeft']} (head {st['headW']} / 창 {st['clientW']})")
                check(f"{label} 스크롤 최대값 = 총 길이 × pps (0초·끝까지 중앙에 온다)",
                      abs(st["scrollW"] - st["clientW"] - st["total"] * st["pps"]) <= 2,
                      f"{st['scrollW'] - st['clientW']} vs {st['total'] * st['pps']:.0f}")
                check(f"{label} 눈금자는 손가락 가로 스크롤(pan-x) — 스크럽 아님",
                      st["rulerTouch"] == "pan-x", str(st["rulerTouch"]))
                check(f"{label} 플레이헤드 ▼ 드래그 손잡이는 숨김", st["hitDisplay"] == "none",
                      str(st["hitDisplay"]))
                ui_items = {k: v for k, v in st["ui"].items() if v}
                bad_ui = [k for k, v in ui_items.items() if v["u"] != "none" or v["wu"] != "none"]
                check(f"{label} UI 글씨 선택 차단 (눈금자·눈금숫자·타임코드·툴바·트랙명)",
                      bool(ui_items) and not bad_ui, ", ".join(bad_ui) or f"{len(ui_items)}곳 확인")
                check(f"{label} 입력창(input·textarea)은 글자 선택 유지",
                      bool(st["input"]) and st["input"]["u"] == "text" and st["input"]["wu"] == "text",
                      f"input={st['input']} textarea={st['textarea']}")

                # ① 빈 레인을 왼쪽으로 밀면 시간이 앞으로 간다 (스크럽이 아니라 스크롤)
                lane = page.evaluate("""() => {
                  const sc = document.getElementById('tlScroll').getBoundingClientRect();
                  const heads = document.getElementById('trackHeads').getBoundingClientRect();
                  for (const l of document.querySelectorAll('.tl-lane')) {
                    if (!/lane-pip/.test(l.className)) continue;
                    const b = l.getBoundingClientRect();
                    /* 레인은 타임라인 길이만큼 넓다 — 화면 안(랜인 영역)에 들어오게 자른다 */
                    const x = Math.min(b.left + 150, sc.right - 60);
                    return {x: Math.max(x, sc.left + heads.width + 40), y: b.top + b.height / 2}; }
                  return null; }""")
                if lane:
                    page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 0; }")
                    page.wait_for_timeout(200)
                    s0 = state()
                    t0 = s0["t"]
                    page.evaluate("() => { const s = window.getSelection(); if (s) s.removeAllRanges(); }")
                    # 눈금자 위를 미는 것도 스크럽이 아니라 타임라인 스크롤이다
                    touch_swipe(st["rulerPt"]["x"], st["rulerPt"]["y"], -90)
                    s1 = state()
                    sel_text = page.evaluate("() => (window.getSelection() || {toString: () => ''}).toString()")
                    check(f"{label} 트랙을 밀면 타임라인이 스크롤된다",
                          s1["s"] > s0["s"] + 40, f"scrollLeft {s0['s']:.0f} → {s1['s']:.0f}")
                    check(f"{label} 민 만큼 재생 시간이 따라온다 (scrollLeft ÷ pps)",
                          abs(s1["t"] - s1["s"] / s1["pps"]) <= 0.06 and s1["t"] > t0 + 0.4,
                          f"t {s1['t']:.2f}s / 기대 {s1['s'] / s1['pps']:.2f}s")
                    h1 = head_probe()
                    check(f"{label} 미는 동안에도 플레이헤드는 가운데 고정",
                          abs(h1["phX"] - h1["laneCenter"]) <= 1.5,
                          f"playhead {h1['phX']:.1f} · center {h1['laneCenter']:.1f}")

                    # ①-a 손가락으로 미는 동안·관성 스크롤 동안 플레이헤드는 1px 도 흔들리지 않는다
                    #      (페이지 안 rAF 샘플러로 스와이프와 같은 시간대의 x 를 모은다)
                    page.evaluate("""() => {
                      window.__phSamples = [];
                      const t0 = performance.now();
                      const tick = () => {
                        const r = document.getElementById('playhead').getBoundingClientRect();
                        window.__phSamples.push(+(r.left + r.width / 2).toFixed(2));
                        if (performance.now() - t0 < 1000) requestAnimationFrame(tick);
                      };
                      requestAnimationFrame(tick);
                    }""")
                    touch_swipe(st["rulerPt"]["x"], st["rulerPt"]["y"], -70)
                    page.wait_for_timeout(700)
                    samples = page.evaluate("() => window.__phSamples || []")
                    spread = (max(samples) - min(samples)) if samples else 999
                    check(f"{label} 스크롤(관성 포함) 중 플레이헤드 흔들림 0px",
                          len(samples) > 5 and spread < 1.0,
                          f"샘플 {len(samples)}개 · 흔들림 {spread:.2f}px ({min(samples) if samples else 0}~{max(samples) if samples else 0})")

                    # ①-b 여러 스크롤 위치에서도 화면 좌표는 고정 (순수 CSS 위치)
                    xs = []
                    for x in range(0, 9):
                        page.evaluate(f"() => {{ document.getElementById('tlScroll').scrollLeft = {x * 41}; }}")
                        page.wait_for_timeout(30)
                        xs.append(page.evaluate("() => { const r = document.getElementById('playhead').getBoundingClientRect(); return +(r.left + r.width / 2).toFixed(2); }"))
                    check(f"{label} 스크롤 9곳 모두 플레이헤드 x 동일",
                          max(xs) - min(xs) < 1.0, f"{min(xs):.1f}~{max(xs):.1f} (폭 {max(xs) - min(xs):.2f}px)")
                    # 다음 단계(반대로 밀기)가 이어서 비교할 수 있게 스와이프 직후 위치로 되돌린다
                    page.evaluate(f"() => {{ document.getElementById('tlScroll').scrollLeft = {s1['s']:.0f}; }}")
                    page.wait_for_timeout(260)
                    check(f"{label} 트랙을 밀어도 UI 글씨가 선택되지 않는다",
                          not str(sel_text).strip(), repr(str(sel_text)[:40]))

                    # ② 반대로 밀면 시간이 뒤로 (빈 레인 안내 버튼 위에서 밀어도 스크롤)
                    touch_swipe(lane["x"], lane["y"], 70)
                    s2 = state()
                    check(f"{label} 반대로 밀면 재생 시간이 뒤로 간다",
                          s2["s"] < s1["s"] - 30 and s2["t"] < s1["t"] - 0.2,
                          f"scrollLeft {s1['s']:.0f} → {s2['s']:.0f} · t {s1['t']:.2f} → {s2['t']:.2f}")

                    # ③ 끝까지 밀면 총 길이, 처음으로 밀면 0초
                    page.evaluate("() => { const sc = document.getElementById('tlScroll'); sc.scrollLeft = sc.scrollWidth; }")
                    page.wait_for_timeout(300)
                    e1 = state()
                    check(f"{label} 끝까지 밀면 재생 시간이 총 길이",
                          abs(e1["t"] - st["total"]) <= 0.06 and abs(e1["s"] - e1["max"]) <= 1
                          and abs(e1["s"] / e1["pps"] - st["total"]) <= 0.05,
                          f"t {e1['t']:.2f}s / 총 {st['total']:.2f}s · s {e1['s']:.0f}/{e1['max']:.0f}")
                    he = head_probe()
                    check(f"{label} 마지막 순간에도 플레이헤드는 가운데", abs(he["phX"] - he["laneCenter"]) <= 1.5,
                          f"{he['phX']:.1f} vs {he['laneCenter']:.1f}")
                    page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 0; }")
                    page.wait_for_timeout(300)
                    e0 = state()
                    check(f"{label} 처음으로 밀면 0초", e0["t"] <= 0.03 and e0["s"] <= 1,
                          f"t {e0['t']:.2f}s s {e0['s']:.0f}")

                    # ④ 외부 seek(t) → scrollLeft 가 그 시간으로 (부드럽게) 따라온다
                    page.evaluate("() => window.__shorts.player.seek(7.5)")
                    page.wait_for_timeout(600)
                    k = state()
                    hk = head_probe()
                    check(f"{label} seek(7.5) → scrollLeft 가 7.5초 지점", abs(k["s"] - 7.5 * k["pps"]) <= 2,
                          f"s {k['s']:.0f} / 기대 {7.5 * k['pps']:.0f}")
                    check(f"{label} seek 뒤에도 플레이헤드는 가운데", abs(hk["phX"] - hk["laneCenter"]) <= 1.5,
                          f"{hk['phX']:.1f} vs {hk['laneCenter']:.1f}")

                    # ⑤ 두 손가락 핀치 줌 — 시간은 그대로, 중심도 그대로
                    hx = page.evaluate("""() => {
                      const sc = document.getElementById('tlScroll').getBoundingClientRect();
                      const heads = document.getElementById('trackHeads').getBoundingClientRect();
                      const l = document.querySelector('.tl-lane.lane-pip') || document.querySelector('.tl-lane');
                      const b = l.getBoundingClientRect();
                      const x = Math.min(b.left + 150, sc.right - 70);
                      return {x: Math.max(x, sc.left + heads.width + 70), y: b.top + b.height / 2}; }""")
                    z0 = page.evaluate("() => window.__shorts.timeline.zoom")
                    t_before = page.evaluate("() => window.__shorts.player.currentTime()")
                    tid[0] += 1
                    p1 = tid[0]
                    tid[0] += 1
                    p2 = tid[0]
                    g.send("Input.dispatchTouchEvent",
                           {"type": "touchStart", "touchPoints": [{"x": hx["x"] - 30, "y": hx["y"], "id": p1}]})
                    time.sleep(0.02)
                    g.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
                        {"x": hx["x"] - 30, "y": hx["y"], "id": p1},
                        {"x": hx["x"] + 30, "y": hx["y"], "id": p2}]})
                    time.sleep(0.02)
                    for i in range(1, 8):
                        g.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                            {"x": hx["x"] - 30 - i * 8, "y": hx["y"], "id": p1},
                            {"x": hx["x"] + 30 + i * 8, "y": hx["y"], "id": p2}]})
                        time.sleep(0.02)
                    g.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                    page.wait_for_timeout(300)
                    z1 = page.evaluate("() => window.__shorts.timeline.zoom")
                    t_after = page.evaluate("() => window.__shorts.player.currentTime()")
                    kz = state()
                    check(f"{label} 두 손가락 핀치 줌은 그대로 동작한다", z1 > z0 + 0.3, f"zoom {z0:.2f} → {z1:.2f}")
                    check(f"{label} 핀치 줌이 재생 시간을 바꾸지 않는다", abs(t_after - t_before) <= 0.08,
                          f"{t_before:.2f}s → {t_after:.2f}s")
                    check(f"{label} 줌한 뒤에도 플레이헤드가 그 시간을 가운데에 둔다",
                          abs(kz["s"] - t_after * kz["pps"]) <= 2,
                          f"s {kz['s']:.0f} / 기대 {t_after * kz['pps']:.0f}")
                else:
                    check(f"{label} 트랙을 밀면 타임라인이 스크롤된다", False, "빈 레인을 찾지 못함")

        def run_center_sync_guards() -> None:
            """v23 — 스크롤↔seek 되먹임 0 · 손가락으로 미는 동안 scrollLeft 를 되돌리지 않는다

            사용자 피드백(캡컷)으로 모바일은 중앙 고정 플레이헤드가 되었다. 이 모델에서 조심할 것:
            (1) 스크롤 → seek → (seek 가 다시 scrollLeft 를 써서) 스크롤 … 의 되먹임 루프
            (2) 한 프레임에 몰린 scroll 이벤트마다 무거운 <video> 탐색을 부르는 것
            (3) 재생 중에는 scrollLeft 가 시간을 따라 자동으로 흘러가야 한다 (플레이헤드는 제자리)
            """
            print("\n[모바일 — 스크롤↔seek 되먹임 0 · rAF 스로틀 · 재생 중 자동 스크롤 (v23)]")
            tid = [200]

            def load_mobile() -> None:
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

            # ① 스크롤 → seek 은 프레임당 1회로 합쳐지고, scrollLeft 를 되돌리지 않는다
            load_mobile()
            out = page.evaluate("""() => {
              const sc = document.getElementById('tlScroll');
              const tl = window.__shorts.timeline;
              sc.scrollLeft = 0;
              const before = window.__seeks.length;
              sc.scrollLeft = 120;
              const inTask = window.__seeks.length;
              const s1 = sc.scrollLeft;
              return {before, inTask, s1};
            }""")
            page.wait_for_timeout(200)
            after = page.evaluate("""() => ({seeks: window.__seeks.length,
              s: document.getElementById('tlScroll').scrollLeft,
              t: window.__shorts.player.currentTime()})""")
            check("한 프레임에 몰린 스크롤은 seek 을 한 번으로 합친다 (rAF 스로틀)",
                  out["inTask"] == out["before"] and after["seeks"] - out["before"] == 1,
                  f"5회 이동 → 대기 {out['inTask'] - out['before']}회 · 한 프레임 뒤 {after['seeks'] - out['before']}회")
            check("스크롤한 자리에서 seek 가 scrollLeft 를 되돌리지 않는다 (되먹임 0)",
                  abs(after["s"] - out["s1"]) <= 1,
                  f"scrollLeft {out['s1']:.0f} → {after['s']:.0f}")

            # ② 손가락으로 미는 동안에는 seek 가 스크롤을 건드리지 않는다 (진행이 한 방향)
            load_mobile()
            lane = page.evaluate("""() => { const l = document.querySelector('.tl-lane.lane-pip')
                || document.querySelector('.tl-lane'); const b = l.getBoundingClientRect();
                return {x: b.left + 120, y: b.top + b.height / 2}; }""")
            g = ctx.new_cdp_session(page)
            tid[0] += 1
            fid = tid[0]
            g.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": lane["x"], "y": lane["y"], "id": fid}]})
            xs = []
            for i in range(1, 9):
                g.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                    {"x": lane["x"] - i * 10, "y": lane["y"], "id": fid}]})
                time.sleep(0.03)
                xs.append(page.evaluate("() => document.getElementById('tlScroll').scrollLeft"))
            mid = page.evaluate("""() => ({t: window.__shorts.player.currentTime(),
              s: document.getElementById('tlScroll').scrollLeft,
              userScroll: window.__shorts.timeline._userScrollUntil > Date.now()})""")
            g.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            page.wait_for_timeout(250)
            end = page.evaluate("""() => ({t: window.__shorts.player.currentTime(),
              s: document.getElementById('tlScroll').scrollLeft})""")
            monotonic = all(b >= a - 1 for a, b in zip(xs, xs[1:]))
            check("손가락으로 미는 동안 scrollLeft 가 한 방향으로만 간다 (되돌림 없음)",
                  monotonic and xs[-1] > 40, f"진행 {[round(v) for v in xs]}")
            check("미는 동안에도 재생 시간이 그 자리의 시간이다",
                  abs(mid["t"] - mid["s"] / 60) <= 0.25, f"t {mid['t']:.2f}s / s {mid['s']:.0f}")
            check("손을 뗀 뒤에도 스크롤이 튀지 않는다",
                  abs(end["s"] - xs[-1]) <= 3, f"{xs[-1]:.0f} → {end['s']:.0f}")

            # ③ 재생 중에는 scrollLeft 가 시간을 따라 자동으로 흘러간다 (플레이헤드는 제자리)
            load_mobile()
            page.evaluate("() => { window.__shorts.player.seek(2); window.__shorts.player.play(); }")
            page.wait_for_timeout(120)
            a1 = page.evaluate("""() => ({s: document.getElementById('tlScroll').scrollLeft,
              t: window.__shorts.player.currentTime()})""")
            page.wait_for_timeout(700)
            a2 = page.evaluate("""() => {
              const r = document.getElementById('playhead').getBoundingClientRect();
              const heads = document.getElementById('trackHeads').getBoundingClientRect();
              const sc = document.getElementById('tlScroll').getBoundingClientRect();
              return {s: document.getElementById('tlScroll').scrollLeft,
                      t: window.__shorts.player.currentTime(),
                      ph: r.left + r.width / 2, center: (heads.right + sc.right) / 2,
                      parent: document.getElementById('playhead').parentElement.className};
            }""")
            page.evaluate("() => window.__shorts.player.pause()")
            check("재생 중 scrollLeft 가 시간을 따라 흐른다",
                  a2["s"] > a1["s"] + 10, f"scrollLeft {a1['s']:.0f} → {a2['s']:.0f} (t {a1['t']:.2f} → {a2['t']:.2f})")
            check("재생 중에도 플레이헤드는 화면 가운데에 머문다",
                  abs(a2["ph"] - a2["center"]) <= 1.5 and "dock-body" in a2["parent"],
                  f"ph {a2['ph']:.1f} · center {a2['center']:.1f} · parent {a2['parent']}")

            # ④ 데스크톱은 종전 그대로 — 플레이헤드가 시간 위치로 움직이고 드래그 스크럽된다
            page.set_viewport_size({"width": 1280, "height": 800})
            page.goto(base, wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
            page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }", timeline_project())
            page.wait_for_timeout(400)
            d = page.evaluate("""() => { const tl = window.__shorts.timeline;
              const ph = document.getElementById('playhead').getBoundingClientRect();
              const c = document.getElementById('tlContent').getBoundingClientRect();
              const hit = document.querySelector('.tl-playhead .ph-hit');
              return {centerOn: !!tl._centerOn(), cls: document.getElementById('tlContent').className,
                      margin: parseFloat(getComputedStyle(document.getElementById('tlContent')).marginLeft || '0'),
                      phLeft: ph.left - c.left, hitDisplay: hit ? getComputedStyle(hit).display : null,
                      rulerTouch: getComputedStyle(document.getElementById('tlRuler')).touchAction}; }""")
            check("데스크톱은 중앙 고정 모드가 아니다", not d["centerOn"] and "center-head" not in d["cls"]
                  and abs(d["margin"]) < 0.5, f"centerOn={d['centerOn']} margin={d['margin']}")
            check("데스크톱 플레이헤드는 시간 위치에 그대로 (0초 = 왼쪽 끝)",
                  abs(d["phLeft"]) <= 1.5, f"playhead x {d['phLeft']:.1f}")
            check("데스크톱 눈금자는 드래그 스크럽 (touch-action:none)", d["rulerTouch"] == "none", d["rulerTouch"])
            check("데스크톱 플레이헤드 ▼ 손잡이는 그대로", d["hitDisplay"] != "none", str(d["hitDisplay"]))

        def view_x(x: float) -> float:
            """타임라인 좌표를 화면 안(트랙 헤더 오른쪽 ~ 스크롤 창 오른쪽)으로 자른다.
            중앙 고정 플레이헤드(v23)에서는 레인이 좌우 패딩만큼 더 넓어 레인 왼쪽 좌표가
            화면 밖으로 나가기 쉽다 — 손가락은 화면 안에서만 움직일 수 있다."""
            box = page.evaluate("""() => {
              const sc = document.getElementById('tlScroll').getBoundingClientRect();
              const hd = document.getElementById('trackHeads').getBoundingClientRect();
              return {left: hd.right + 12, right: sc.right - 16};
            }""")
            return max(box["left"], min(x, box["right"]))

        if empty_lane:
            before = scroll_left()
            touch_swipe(view_x(empty_lane["x"] + 120), empty_lane["y"], -110)
            after = scroll_left()
            check("빈 트랙을 손가락으로 밀면 타임라인이 스크롤된다",
                  after > before + 20, f"scrollLeft {before:.0f} → {after:.0f}")
            touch_swipe(view_x(empty_lane["x"] + 20), empty_lane["y"], 110)
            back = scroll_left()
            check("반대로 밀면 되돌아온다", back < after - 20, f"scrollLeft {after:.0f} → {back:.0f}")
            page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 0; }")
            page.wait_for_timeout(120)
        else:
            check("빈 트랙을 손가락으로 밀면 타임라인이 스크롤된다", False, "빈 레인을 찾지 못함")

        if clip_block:
            before = scroll_left()
            touch_swipe(view_x(clip_block["right"] - 8), clip_block["y"], -110)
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
              /* 왼쪽 끝 30px 은 페이드 핸들(◐)이다 — 그 자리는 페이드가 토글되므로 가운데를 톡 한다 */
              return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }""")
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

            v26 — 아이폰 실기 피드백: "플레이헤드는 괜찮은데 빈 레인 안내 문구는 스크롤할 때
            여전히 부들부들 떨린다". 글자를 스크롤 컨테이너(.tl-scroll) 바깥 .dock-body
            오버레이(.tl-empty-layer)로 옮겼다 — X 는 좌우 0 의 순수 CSS 라 스크롤 중 JS 가
            좌표를 다시 쓰지 않는다. 톡·스와이프는 글자 뒤 레인(.tl-lane[data-add] · 모바일
            왼쪽 여백은 .tl-pad-hit)이 받는다(스크롤 컨테이너 안이라 손가락 스크롤이 그대로).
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
                        hit: hit ? (hit.closest('.lane-empty') ? 'lane-empty'
                                /* v26 — 글자는 pointer-events:none 고정 오버레이이고 톡은 뒤 레인이 받는다
                                   (.tl-lane[data-add] · .tl-pad-hit) — 추가 영역에 닿으면 같은 것으로 본다 */
                                : (hit.closest('[data-add]') ? 'lane-empty' : (hit.className || hit.tagName))) : null};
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

            # v26 — 글자는 스크롤 컨테이너 밖 고정 오버레이(.tl-empty-layer)에 산다.
            #   스크롤 중 JS 가 좌표(--tl-empty-x·left·transform)를 다시 쓰지 않는 구조인지,
            #   터치를 막지 않는지(pointer-events:none · 톡 영역은 뒤 레인)를 먼저 확인한다.
            page.set_viewport_size({"width": 390, "height": 844})
            page.goto(base, wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
            page.add_style_tag(content=":root{--sat:47px;--sab:34px;--sal:0px;--sar:0px}")
            page.evaluate("p => { window.SE.ui.applyProject(window.SE.state.fromJSON(p)); }",
                          timeline_project())
            page.wait_for_timeout(400)
            lay = page.evaluate("""() => {
              const layer = document.getElementById('tlEmptyLayer');
              const lab = document.querySelector('.lane-empty');
              const sc = document.getElementById('tlScroll');
              const cs = lab ? getComputedStyle(lab) : null;
              return {layer: !!layer, inScroll: document.querySelectorAll('#tlScroll .lane-empty').length,
                      parent: layer ? layer.parentElement.className : '',
                      pe: layer ? getComputedStyle(layer).pointerEvents : '',
                      labelPe: cs ? cs.pointerEvents : '', left: cs ? cs.left : '',
                      labels: document.querySelectorAll('.lane-empty').length,
                      padHits: document.querySelectorAll('.tl-pad-hit').length,
                      emptyX: cs ? cs.getPropertyValue('--tl-empty-x').trim() : '',
                      scrollW: sc.scrollWidth, clientW: sc.clientWidth};
            }""")
            print("\n[타임라인 — 빈 레인 안내 문구를 스크롤 밖 순수 CSS 고정 오버레이로 (v26)]")
            check("안내 문구가 스크롤 컨테이너 밖(.dock-body 오버레이)에 있다",
                  lay["layer"] and lay["inScroll"] == 0 and "dock-body" in lay["parent"]
                  and lay["labels"] > 0, str(lay))
            check("오버레이·글자는 터치를 막지 않는다 (pointer-events:none)",
                  lay["pe"] == "none" and lay["labelPe"] == "none",
                  f"layer={lay['pe']} label={lay['labelPe']}")
            check("글자 X 는 CSS 좌우 0 (스크롤 좌표 변수 없음)",
                  lay["left"] == "0px" and not lay["emptyX"], f"left={lay['left']} emptyX={lay['emptyX']!r}")
            check("모바일 왼쪽 여백(0초 앞)도 빈 레인 톡 영역이다",
                  lay["padHits"] >= 2, f"pad hit {lay['padHits']}개")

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

                # v26 — 손가락으로 미는 동안·관성 스크롤 동안 안내 문구 X 는 흔들리지 않는다.
                #   글자는 스크롤 컨테이너 밖 고정 오버레이라 scrollLeft 와 무관해야 한다.
                page.evaluate("""() => {
                  window.__laneSamples = [];
                  const t0 = performance.now();
                  const step = () => {
                    for (const e of document.querySelectorAll('.lane-empty')) {
                      window.__laneSamples.push(+e.getBoundingClientRect().left.toFixed(2));
                    }
                    if (performance.now() - t0 < 1100) requestAnimationFrame(step);
                  };
                  requestAnimationFrame(step);
                }""")
                swipe_y = pip["textCy"] if pip else (z["rows"][0]["textCy"] if z["rows"] else 400)
                swipe_x = min(z["cx"] + 90, z["right"] - 30)
                cdp_lane = ctx.new_cdp_session(page)
                cdp_lane.send("Input.dispatchTouchEvent",
                              {"type": "touchStart", "touchPoints": [{"x": swipe_x, "y": swipe_y, "id": 3}]})
                for i in range(1, 15):
                    cdp_lane.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                        {"x": swipe_x - 120 * i / 14, "y": swipe_y, "id": 3}]})
                    time.sleep(0.02)
                cdp_lane.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                cdp_lane.detach()
                page.wait_for_timeout(900)
                samples = page.evaluate("() => window.__laneSamples || []")
                spread = (max(samples) - min(samples)) if samples else 999
                check(f"{label} 스크롤(관성 포함) 중 빈 레인 안내 문구 X 흔들림 0.00px",
                      len(samples) > 20 and spread < 0.01,
                      f"샘플 {len(samples)}개 · 흔들림 {spread:.2f}px ("
                      f"{min(samples) if samples else 0}~{max(samples) if samples else 0})")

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

        run_center_playhead_checks()
        run_center_sync_guards()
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
