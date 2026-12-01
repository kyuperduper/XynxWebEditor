#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""프리뷰 선택 바운딩 박스 · ◆+ 키프레임 · 페이드 핸들 · V1 축소 핀치 — 실제 Chromium 검증 (v23)

확인하는 것
  · 클립(V1)·PIP·자유 레이어가 선택되면 프리뷰 캔버스 위에 **하늘색 바운딩 박스 + 모서리 핸들**이 뜬다
    (선택을 풀면 사라진다 · 캔버스 픽셀은 선택과 무관하게 같다 = 내보내기에 절대 안 그려진다)
  · 재생 바 오른쪽 ◆+ 버튼이 클립/V1 선택 때만 보이고, 플레이헤드 위치에 키프레임이 없으면 추가,
    있으면 삭제(토글)하며, 있을 때는 강조색(.on · aria-pressed=true)이 들어온다
  · 타임라인 맨 앞·맨 뒤 ◐/◑ 페이드 핸들을 탭하면 그 클립의 페이드 인/아웃이 0.8초로 켜지고
    프리뷰 화면도 어두워진다 (화면 페이드 = 내보내기 fade=t=in/out)
  · 프리뷰에서 핀치/휠로 V1 클립을 1 미만으로 줄일 수 있고(최소 0.2), 줄인 클립을 한 손가락으로 옮길 수 있다
  · (390×844) ◆+ 버튼이 안전영역 토글 옆에 잘리지 않고 들어가고, 두 손가락 핀치로도 축소된다
  · 콘솔 페이지 오류 0

사용:
  python3 tests/zoom_fade_keyframe_browser.py [--shot] [--keep]
필요: playwright(python) + chromium, tests/media 영상
환경변수: XYNX_CHROME (chromium 실행 파일 경로) · XYNX_CHROME_ARGS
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
OUT_DIR = os.path.join(ROOT, "tests", "out")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
CHROME = os.environ.get("XYNX_CHROME", "/workspace/.tools/chrome-linux64/chrome")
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


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


BOX = """() => {
  const sel = document.getElementById('pvSel');
  const c = document.getElementById('preview');
  const cr = c.getBoundingClientRect();
  const r = sel.getBoundingClientRect();
  return {
    hidden: sel.hidden, cls: sel.className, tag: document.getElementById('pvTag').textContent,
    box: [r.left, r.top, r.width, r.height],
    canvas: [cr.left, cr.top, cr.width, cr.height],
    handles: [...document.querySelectorAll('#pvSel .pv-h')].map(h => getComputedStyle(h).display),
  };
}"""

KF_BTN = """() => {
  const b = document.getElementById('btnKeyframe');
  const r = b.getBoundingClientRect();
  return {hidden: b.hidden, on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed'),
          state: b.dataset.state, title: b.title,
          rect: [r.left, r.top, r.width, r.height], vw: window.innerWidth,
          docW: document.documentElement.scrollWidth,
          trans: (() => { const t = document.querySelector('.transport');
                          return [t.scrollWidth, t.clientWidth]; })()};
}"""

PIXELS = """([x, y, w, h]) => {
  const c = document.getElementById('preview');
  const ctx = c.getContext('2d');
  const d = ctx.getImageData(x, y, w, h).data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
  return +(sum / (d.length / 4) / 3).toFixed(2);
}"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="문서용 스크린샷도 갱신")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)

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
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))

        def load(vp=(1280, 800), mobile=False, top=0):
            page.set_viewport_size({"width": vp[0], "height": vp[1]})
            page.goto(base, wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
            if top:
                page.add_style_tag(content=f":root{{--sat:{top}px;--sab:34px;--sal:0px;--sar:0px}}")
            page.set_input_files("#fileMedia", CLIP_P)
            page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=60000)
            page.wait_for_timeout(1500)

        def select_clip():
            box = page.evaluate("""() => { const b = document.querySelector('[data-block="clip"]');
              const r = b.getBoundingClientRect();
              return {x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2}; }""")
            page.mouse.click(box["x"], box["y"])
            page.wait_for_timeout(400)

        def clear_selection():
            page.evaluate("() => window.SE.ui.select(null, null)")
            page.wait_for_timeout(250)

        # ---------------------------------------------------------------- 데스크톱
        print("\n[데스크톱 1280×800 — 선택 바운딩 박스 · ◆+ 키프레임 · 페이드 핸들]")
        load()
        clear_selection()          # 미디어를 넣으면 그 클립이 자동 선택된다 — 먼저 선택을 푼다
        st = page.evaluate(KF_BTN)
        check("선택 전에는 ◆+ 키프레임 버튼이 숨겨져 있다", st["hidden"], f"hidden={st['hidden']}")
        b0 = page.evaluate(BOX)
        check("선택 전에는 프리뷰 바운딩 박스가 없다", b0["hidden"], f"hidden={b0['hidden']}")

        select_clip()
        sel = page.evaluate("() => window.__shorts.selection")
        check("클립 블록을 눌러 선택", (sel or {}).get("kind") == "clip", str(sel))
        st = page.evaluate(KF_BTN)
        check("클립을 선택하면 ◆+ 버튼이 재생 바에 나타난다", not st["hidden"],
              f"rect={[round(v) for v in st['rect']]}")
        check("◆+ 는 안전영역 토글 오른쪽 · 전체화면 왼쪽", st["rect"][0] > 1100, str(st["rect"]))

        b = page.evaluate(BOX)
        same = (not b["hidden"] and abs(b["box"][0] - b["canvas"][0]) <= 2
                and abs(b["box"][1] - b["canvas"][1]) <= 2
                and abs(b["box"][2] - b["canvas"][2]) <= 2)
        check("선택한 클립(줌 1)의 바운딩 박스가 화면 전체를 감싼다", same,
              f"box={[round(v, 1) for v in b['box']]} canvas={[round(v, 1) for v in b['canvas']]}")
        check("바운딩 박스는 하늘색 클립 박스 + 모서리 핸들 4개", "clip" in b["cls"]
              and b["handles"] == ["block"] * 4, f"{b['cls']} {b['handles']}")
        check("바운딩 박스 라벨에 축소 안내", "핀치" in (b["tag"] or ""), b["tag"])

        # 캔버스 픽셀은 선택과 무관 (박스가 캔버스에 그려지지 않는다 = 내보내기 무관)
        px_sel = page.evaluate(PIXELS, [4, 4, 24, 24])
        px_mid = page.evaluate(PIXELS, [500, 900, 80, 80])
        clear_selection()
        page.wait_for_timeout(250)
        px_nosel = page.evaluate(PIXELS, [4, 4, 24, 24])
        px_mid2 = page.evaluate(PIXELS, [500, 900, 80, 80])
        check("선택해도 캔버스 픽셀이 같다 (박스는 DOM 오버레이 — 내보내기 제외)",
              abs(px_sel - px_nosel) < 0.01 and abs(px_mid - px_mid2) < 0.01,
              f"{px_sel} vs {px_nosel} · {px_mid} vs {px_mid2}")
        check("선택을 풀면 바운딩 박스가 사라진다", page.evaluate(BOX)["hidden"])
        check("선택을 풀면 ◆+ 버튼도 숨는다", page.evaluate(KF_BTN)["hidden"])

        # --- ◆+ 토글
        select_clip()
        page.evaluate("() => window.__shorts.player.seek(1.0)")
        page.wait_for_timeout(300)
        st = page.evaluate(KF_BTN)
        check("키프레임이 없을 때 ◆+ 는 꺼진 상태", st["state"] == "off" and st["pressed"] == "false", str(st)[:120])
        page.click("#btnKeyframe")
        page.wait_for_timeout(350)
        kf = page.evaluate("() => window.__shorts.project.clips[0].keyframes")
        st = page.evaluate(KF_BTN)
        check("◆+ 를 누르면 플레이헤드 위치에 키프레임이 추가된다",
              len(kf) == 1 and abs(kf[0]["t"] - 1.0) <= 0.1, str(kf))
        check("키프레임이 있으면 ◆+ 가 강조된다 (.on · aria-pressed)", st["on"] and st["pressed"] == "true",
              f"on={st['on']} pressed={st['pressed']} title={st['title']}")
        page.click("#btnKeyframe")
        page.wait_for_timeout(350)
        kf = page.evaluate("() => window.__shorts.project.clips[0].keyframes")
        st = page.evaluate(KF_BTN)
        check("다시 누르면 그 키프레임이 삭제된다 (토글)", len(kf) == 0, str(kf))
        check("삭제 뒤에는 ◆+ 가 다시 꺼진다", st["state"] == "off" and not st["on"], str(st)[:100])

        # 다른 위치는 별개 키프레임으로 추가된다
        page.evaluate("() => window.__shorts.player.seek(0.4)")
        page.wait_for_timeout(200)
        page.click("#btnKeyframe")
        page.wait_for_timeout(250)
        page.evaluate("() => window.__shorts.player.seek(2.2)")
        page.wait_for_timeout(250)
        page.click("#btnKeyframe")
        page.wait_for_timeout(300)
        kf = page.evaluate("() => window.__shorts.project.clips[0].keyframes")
        check("다른 시점에는 키프레임이 따로 추가된다", len(kf) == 2 and abs(kf[1]["t"] - 2.2) <= 0.1, str(kf))
        # 그 키프레임으로 돌아가면 강조 + 누르면 삭제
        page.evaluate("() => window.__shorts.player.seek(0.4)")
        page.wait_for_timeout(300)
        st = page.evaluate(KF_BTN)
        check("키프레임 자리로 돌아오면 ◆+ 가 강조된다", st["on"], f"state={st['state']}")
        page.click("#btnKeyframe")
        page.wait_for_timeout(300)
        kf = page.evaluate("() => window.__shorts.project.clips[0].keyframes")
        check("강조 상태에서 누르면 그 키프레임만 지운다", len(kf) == 1 and abs(kf[0]["t"] - 2.2) <= 0.1, str(kf))
        page.evaluate("() => { SE.history.undo && SE.history.undo(); }")
        page.wait_for_timeout(250)

        # --- 프리뷰 핀치/휠 축소 + 한 손가락 이동
        page.evaluate("() => { window.SE.history && 0; }")
        clear_selection()
        select_clip()
        page.evaluate("""() => { const c = window.__shorts.project.clips[0];
          c.keyframes = []; SE.ui.commit && SE.ui.commit(); }""")
        page.wait_for_timeout(250)
        page.mouse.move(640, 300)
        for _ in range(4):
            page.mouse.wheel(0, 400)
            page.wait_for_timeout(120)
        zoom = page.evaluate("() => window.__shorts.project.clips[0].crop.zoom")
        check("휠로 V1 클립을 1 미만으로 줄일 수 있다", 0.2 <= zoom < 0.999, f"zoom {zoom:.2f}")
        bb = page.evaluate(BOX)
        check("축소하면 바운딩 박스도 작아진다",
              bb["box"][2] < b["box"][2] * 0.92 and bb["box"][3] < b["box"][3] * 0.92,
              f"{b['box'][2]:.0f}×{b['box'][3]:.0f} → {bb['box'][2]:.0f}×{bb['box'][3]:.0f}")
        check("축소 클립도 화면 가운데에서 시작", abs((bb["box"][0] + bb["box"][2] / 2)
              - (b["box"][0] + b["box"][2] / 2)) <= 3, f"center {bb['box'][0] + bb['box'][2] / 2:.1f}")
        pan0 = page.evaluate("() => [window.__shorts.project.clips[0].crop.panX, window.__shorts.project.clips[0].crop.panY]")
        page.mouse.move(640, 300)
        page.mouse.down()
        for i in range(1, 9):
            page.mouse.move(640 + i * 8, 300 + i * 2)
            page.wait_for_timeout(16)
        page.mouse.up()
        page.wait_for_timeout(300)
        pan1 = page.evaluate("() => [window.__shorts.project.clips[0].crop.panX, window.__shorts.project.clips[0].crop.panY]")
        check("축소한 클립을 한 손가락(마우스)으로 옮길 수 있다", pan1[0] > pan0[0] + 0.05,
              f"panX {pan0[0]:.2f} → {pan1[0]:.2f}")
        check("옮겨도 줌은 그대로", abs(page.evaluate("() => window.__shorts.project.clips[0].crop.zoom") - zoom) < 0.01,
              f"{zoom:.2f}")
        page.evaluate("""() => { const c = window.__shorts.project.clips[0];
          c.crop = {zoom: 1, panX: 0, panY: 0}; c.keyframes = []; SE.ui.commit(); }""")
        page.wait_for_timeout(300)

        # --- 페이드 핸들
        fades = page.evaluate("""() => [...document.querySelectorAll('[data-fade]')]
            .map(b => ({w: b.dataset.fade, on: b.classList.contains('on')}))""")
        check("타임라인 맨 앞 ◐ · 맨 뒤 ◑ 페이드 핸들이 있다",
              sorted(f["w"] for f in fades) == ["in", "out"], str(fades))
        fb = page.evaluate("""() => { const b = document.querySelector('[data-fade="in"]');
          const r = b.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }""")
        page.mouse.click(fb["x"], fb["y"])
        page.wait_for_timeout(400)
        fade_in = page.evaluate("() => window.__shorts.project.clips[0].fadeIn")
        check("◐ 를 탭하면 페이드 인 0.8초가 켜진다", abs(fade_in - 0.8) < 0.01, str(fade_in))
        fades2 = page.evaluate("""() => [...document.querySelectorAll('[data-fade]')]
            .map(b => ({w: b.dataset.fade, on: b.classList.contains('on')}))""")
        check("켜진 핸들은 강조 표시(.on)",
              any(f["on"] for f in fades2 if f["w"] == "in"), str(fades2))
        # 화면 페이드 — 0.05초는 어둡고 2초는 밝다
        page.evaluate("() => window.__shorts.player.seek(0.05)")
        page.wait_for_timeout(600)
        dark = page.evaluate(PIXELS, [440, 700, 120, 120])
        page.evaluate("() => window.__shorts.player.seek(2.0)")
        page.wait_for_timeout(600)
        bright = page.evaluate(PIXELS, [440, 700, 120, 120])
        check("페이드 인이 프리뷰 화면에도 적용된다 (0.05초 어둡다)", dark + 12 < bright,
              f"0.05초 {dark:.0f} vs 2초 {bright:.0f}")
        page.evaluate("() => window.__shorts.player.seek(3.95)")
        page.wait_for_timeout(600)
        tail = page.evaluate(PIXELS, [440, 700, 120, 120])
        ob = page.evaluate("""() => { const b = document.querySelector('[data-fade="out"]');
          const r = b.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }""")
        page.mouse.click(ob["x"], ob["y"])
        page.wait_for_timeout(500)
        fade_out = page.evaluate("() => window.__shorts.project.clips[0].fadeOut")
        check("◑ 를 탭하면 페이드 아웃 0.8초가 켜진다", abs(fade_out - 0.8) < 0.01, str(fade_out))
        page.evaluate("() => window.__shorts.player.seek(3.95)")
        page.wait_for_timeout(600)
        tail2 = page.evaluate(PIXELS, [440, 700, 120, 120])
        check("페이드 아웃도 화면에 적용된다 (끝이 어두워진다)", tail2 + 12 < tail,
              f"전 {tail:.0f} → 후 {tail2:.0f}")
        fb2 = page.evaluate("""() => { const b = document.querySelector('[data-fade="in"]');
          const r = b.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }""")
        page.mouse.click(fb2["x"], fb2["y"])
        page.wait_for_timeout(400)
        check("켜진 핸들을 다시 탭하면 페이드가 꺼진다",
              page.evaluate("() => window.__shorts.project.clips[0].fadeIn") == 0,
              str(page.evaluate("() => window.__shorts.project.clips[0].fadeIn")))
        if args.shot:
            # 문서용 한 장 — 축소(0.55) + 키프레임 활성(◆+ 강조) + 페이드 핸들 켜짐
            page.evaluate("""() => { const c = window.__shorts.project.clips[0];
              c.crop = {zoom: 0.55, panX: -0.25, panY: 0}; c.fadeIn = 0.8; c.fadeOut = 0.8;
              c.keyframes = []; SE.ui.commit(); }""")
            page.evaluate("() => window.__shorts.player.seek(1.2)")
            page.wait_for_timeout(300)
            page.click("#btnKeyframe")
            page.wait_for_timeout(500)
            page.evaluate("() => { document.querySelectorAll('.toast').forEach(t => t.remove()); }")
            page.wait_for_timeout(200)
            page.screenshot(path=os.path.join(OUT_DIR, "zoom-fade-keyframe-1280.png"))
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "28b-클립축소-바운딩박스-키프레임-페이드.png"))
            print("  · screenshots/28b-클립축소-바운딩박스-키프레임-페이드.png")

        # ---------------------------------------------------------------- 모바일
        print("\n[모바일 390×844 — ◆+ 버튼 배치 · 프리뷰 핀치 축소 · 바운딩 박스]")
        page.set_viewport_size({"width": 390, "height": 844})
        ctx2 = browser.new_context(viewport={"width": 390, "height": 844},
                                   device_scale_factor=2, is_mobile=True, has_touch=True, **({} if CHROME else {}))
        m = ctx2.new_page()
        m.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
        m.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        mp = m
        mp.goto(base, wait_until="load")
        mp.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
        mp.add_style_tag(content=":root{--sat:47px;--sab:34px;--sal:0px;--sar:0px}")
        mp.set_input_files("#fileMedia", CLIP_P)
        mp.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=60000)
        mp.wait_for_timeout(1500)
        box = mp.evaluate("""() => { const b = document.querySelector('[data-block="clip"]');
          const r = b.getBoundingClientRect();
          return {x: r.left + Math.min(30, r.width / 2), y: r.top + r.height / 2}; }""")
        mp.touchscreen.tap(box["x"], box["y"])
        mp.wait_for_timeout(500)
        st = mp.evaluate(KF_BTN)
        safe = mp.evaluate("""() => { const l = document.getElementById('safeZone').closest('label').getBoundingClientRect();
          const f = document.getElementById('btnFullscreen').getBoundingClientRect();
          return {safe: [l.left, l.right], full: [f.left, f.right]}; }""")
        check("390px 에서 ◆+ 버튼이 잘리지 않고 한 줄에 들어간다",
              not st["hidden"] and st["rect"][0] >= safe["safe"][1] - 2
              and st["rect"][0] + st["rect"][2] <= safe["full"][0] + 2
              and st["docW"] <= st["vw"] + 1,
              f"kf={round(st['rect'][0])}~{round(st['rect'][0] + st['rect'][2])} "
              f"safe={round(safe['safe'][1])} full={round(safe['full'][0])} docW={st['docW']}")
        check("390px 재생 바가 넘치지 않는다", st["trans"][0] <= st["trans"][1] + 1, str(st["trans"]))
        mb = mp.evaluate(BOX)
        check("모바일에서도 선택 바운딩 박스가 뜬다", not mb["hidden"] and "clip" in mb["cls"], str(mb)[:120])
        if args.shot:
            mp.evaluate("() => { document.querySelectorAll('.toast').forEach(t => t.remove()); }")
            mp.wait_for_timeout(150)
            mp.screenshot(path=os.path.join(OUT_DIR, "zoom-fade-keyframe-390.png"))
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            mp.screenshot(path=os.path.join(ROOT, "screenshots", "29-모바일-중앙고정-플레이헤드-◆+.png"))
            print("  · screenshots/29-모바일-중앙고정-플레이헤드-◆+.png")

        # 두 손가락 핀치 → 축소
        g = ctx2.new_cdp_session(mp)
        canvas = mp.evaluate("""() => { const r = document.getElementById('preview').getBoundingClientRect();
          return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }""")
        z0 = mp.evaluate("() => window.__shorts.project.clips[0].crop.zoom")
        g.send("Input.dispatchTouchEvent",
               {"type": "touchStart", "touchPoints": [{"x": canvas["x"] - 40, "y": canvas["y"], "id": 1}]})
        time.sleep(0.02)
        g.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
            {"x": canvas["x"] - 40, "y": canvas["y"], "id": 1},
            {"x": canvas["x"] + 40, "y": canvas["y"], "id": 2}]})
        time.sleep(0.02)
        for i in range(1, 10):
            g.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                {"x": canvas["x"] - 40 + i * 5, "y": canvas["y"], "id": 1},
                {"x": canvas["x"] + 40 - i * 5, "y": canvas["y"], "id": 2}]})
            time.sleep(0.02)
        g.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        mp.wait_for_timeout(400)
        z1 = mp.evaluate("() => window.__shorts.project.clips[0].crop.zoom")
        check("두 손가락 핀치로 V1 클립을 1 미만으로 줄인다", z1 < min(0.999, z0), f"zoom {z0:.2f} → {z1:.2f}")
        check("핀치 축소는 0.2 아래로 내려가지 않는다", z1 >= 0.199, f"{z1:.3f}")
        mb2 = mp.evaluate(BOX)
        check("핀치로 줄이면 모바일 바운딩 박스도 작아진다", mb2["box"][2] < mb["box"][2] - 2,
              f"{mb['box'][2]:.0f} → {mb2['box'][2]:.0f}")

        # 핀치 뒤 state 값을 직접 0.01 로 넣어도 0.2 아래로는 안 내려간다
        mp.evaluate("() => { window.__shorts.project.clips[0].crop.zoom = 0.01; window.SE.ui.commit(); }")
        mp.wait_for_timeout(300)
        zc = mp.evaluate("""() => { const c = SE.state.normalizeClip(window.__shorts.project.clips[0]);
          return c.crop.zoom; }""")
        check("줌은 0.2 아래로 내려가지 않는다 (state 정규화)", abs(zc - 0.2) < 0.001, str(zc))

        # 모바일 페이드 핸들 — 손가락 톡은 페이드 토글, 그 자리에서 밀면 스크롤
        mp.evaluate("""() => { const c = window.__shorts.project.clips[0];
          c.fadeIn = 0; c.fadeOut = 0; c.crop = {zoom: 1, panX: 0, panY: 0}; SE.ui.commit(); }""")
        mp.wait_for_timeout(300)
        fpos = mp.evaluate("""() => { const b = document.querySelector('[data-fade="in"]');
          const r = b.getBoundingClientRect();
          return {x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height}; }""")
        check("모바일 페이드 핸들 터치 타깃 20px 이상", fpos["w"] >= 20 and fpos["h"] >= 20,
              f"{fpos['w']:.0f}×{fpos['h']:.0f}")
        mp.touchscreen.tap(fpos["x"], fpos["y"])
        mp.wait_for_timeout(400)
        check("모바일에서 ◐ 를 톡하면 페이드 인이 켜진다",
              abs(mp.evaluate("() => window.__shorts.project.clips[0].fadeIn") - 0.8) < 0.01,
              str(mp.evaluate("() => window.__shorts.project.clips[0].fadeIn")))
        # 그 자리에서 밀면 페이드는 그대로, 타임라인이 스크롤된다
        mp.evaluate("""() => { const c = window.__shorts.project.clips[0]; c.fadeIn = 0; SE.ui.commit();
          const sc = document.getElementById('tlScroll'); sc.scrollLeft = 60; }""")
        mp.wait_for_timeout(300)
        s0 = mp.evaluate("() => document.getElementById('tlScroll').scrollLeft")
        g.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": fpos["x"], "y": fpos["y"], "id": 7}]})
        for i in range(1, 9):
            g.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [
                {"x": fpos["x"] - i * 9, "y": fpos["y"], "id": 7}]})
            time.sleep(0.02)
        g.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        mp.wait_for_timeout(300)
        s1 = mp.evaluate("() => document.getElementById('tlScroll').scrollLeft")
        check("페이드 핸들에서 밀기 시작하면 페이드가 잘못 켜지지 않는다 (톡만 인정)",
              mp.evaluate("() => window.__shorts.project.clips[0].fadeIn") == 0,
              f"fadeIn={mp.evaluate('() => window.__shorts.project.clips[0].fadeIn')} scroll {s0:.0f} → {s1:.0f}")

        real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
        check("콘솔 오류 0", not real, "; ".join(real[:3]))
        ctx2.close()
        ctx.close()
        browser.close()
    httpd.shutdown()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
