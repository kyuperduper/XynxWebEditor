#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""실사용 UI/UX 4건 브라우저 검증 — 실제 Chromium

  1) 상단바가 반투명/블러 없이 불투명 솔리드 배경으로 또렷하게 보인다
  2) 빈 프로젝트에서는 안전영역(점선·상단 UI 안내) 프레임을 그리지 않고,
     첫 미디어가 들어오면 다시 그린다
  3) 첫 미디어의 실제 해상도로 비율을 자동 선택한다
     (가로 → 16:9 · 세로 → 9:16 · 정사각 → 1:1 · 이미 클립이 있으면 유지 · 칩으로 직접 고르면 존중)
  4) '+ 미디어' 가 OS 파일 시트 대신 '미디어 불러오기' 모달을 띄우고,
     카드 3개(보관함·파일 앱·프로젝트)에서 고르면 모달이 닫히며 타임라인에 들어간다

사용:
  python3 tests/ui_flow_check.py [--shot]
필요: playwright(python) + chromium, ffmpeg(tests/media 생성용)
환경변수: XYNX_CHROME (chromium 실행 파일 경로) · XYNX_CHROME_ARGS
"""
from __future__ import annotations

import argparse
import http.server
import os
import socket
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
CHROME = os.environ.get("XYNX_CHROME", "/workspace/.tools/chrome-linux64/chrome")
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]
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


def serve(port: int) -> http.server.ThreadingHTTPServer:
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), Quiet)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


# 캔버스 위쪽 띠(안전영역 상단 밴드·라벨이 그려지는 자리)의 밝은 픽셀 수
CANVAS_TOP = """() => {
  const c = document.getElementById('preview');
  const ctx = c.getContext('2d');
  const w = c.width, h = c.height;
  const band = ctx.getImageData(0, 0, w, Math.max(1, Math.round(h * 0.14))).data;
  let bright = 0, sum = 0;
  for (let i = 0; i < band.length; i += 4) {
    const v = (band[i] + band[i + 1] + band[i + 2]) / 3;
    sum += v;
    if (v >= 150) bright += 1;
  }
  return { bright, avg: +(sum / (band.length / 4)).toFixed(2), w, h };
}"""

STATE = """() => ({
  aspect: window.__shorts.project.aspect,
  out: [window.__shorts.project.output.width, window.__shorts.project.output.height],
  clips: window.__shorts.project.clips.length,
  sel: (document.querySelector('[data-aspect].sel') || {}).dataset
        ? document.querySelector('[data-aspect].sel').dataset.aspect : null,
  modal: !document.getElementById('mediaImport').hidden,
  toasts: [...document.querySelectorAll('#toastWrap .toast')].map(t => t.textContent),
})"""


def main() -> int:
    ap = argparse.ArgumentParser(description="실사용 UI/UX 4건 브라우저 검증")
    ap.add_argument("--shot", action="store_true")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    for path in (CLIP_L, CLIP_P):
        if not os.path.isfile(path):
            print(f"테스트 미디어가 없습니다: {path}\n  python3 tests/render_check.py 를 먼저 실행하세요.")
            return 2
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright 가 필요합니다: pip install playwright")
        return 2

    os.makedirs(OUT_DIR, exist_ok=True)
    # 정사각 미디어(1:1 자동 선택 확인용)를 하나 만든다
    square = os.path.join(OUT_DIR, "square_512.png")
    try:
        from PIL import Image
        if not os.path.isfile(square):
            Image.new("RGB", (512, 512), (40, 120, 200)).save(square)
    except Exception:  # noqa: BLE001
        square = ""

    port = free_port()
    httpd = serve(port)
    base = f"http://127.0.0.1:{port}"
    print("=" * 72)
    print("XynxWebEditor 실사용 UI/UX 4건 브라우저 검증")
    print(f"  {base}/web/index.html")
    print("=" * 72)
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=CHROME, args=["--no-sandbox", *CHROME_ARGS])
            page = browser.new_page(viewport={"width": 1280, "height": 800})
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"{base}/web/index.html", wait_until="load")
            page.wait_for_function("() => window.SE && SE.ui && window.__shorts", timeout=30000)
            page.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                await SE.ui.clearSavedState();
            }""")
            page.wait_for_timeout(400)

            # ---------------------------------------------------- 1) 상단바 선명도
            print("\n· [1] 상단바 — 반투명/블러 없이 솔리드 배경")
            bar = page.evaluate("""() => {
                const el = document.querySelector('.topbar');
                const cs = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return { bg: cs.backgroundColor, filter: cs.backdropFilter || cs.webkitBackdropFilter,
                         h: +r.height.toFixed(1), w: +r.width.toFixed(1),
                         z: cs.zIndex, pos: cs.position };
            }""")
            check("상단바 배경이 불투명 rgb(13, 16, 23)", bar["bg"] == "rgb(13, 16, 23)", bar["bg"])
            check("상단바에 backdrop-filter 가 없다", bar["filter"] in ("none", ""), str(bar["filter"]))
            check("상단바가 화면 폭을 꽉 채운다", bar["w"] >= 1279, str(bar["w"]))
            check("상단바가 다른 레이어에 가리지 않는다 (position/z-index)",
                  bar["pos"] in ("relative", "sticky") and bar["z"] >= "1", f"{bar['pos']} z={bar['z']}")
            top_px = page.evaluate("""() => {
                const el = document.querySelector('.topbar');
                const b = el.getBoundingClientRect();
                return { top: Math.round(b.top), bottom: Math.round(b.bottom) };
            }""")
            page.screenshot(path=os.path.join(OUT_DIR, "ui-topbar-1280.png"),
                            clip={"x": 0, "y": 0, "width": 1280, "height": max(60, top_px["bottom"])}) \
                if args.shot else None

            # ---------------------------------------------------- 2) 빈 화면 안전영역
            print("\n· [2] 빈 프로젝트 — 안전영역 점선 프레임을 그리지 않는다")
            empty_on = page.evaluate(CANVAS_TOP)
            page.uncheck("#safeZone")
            page.wait_for_timeout(150)
            empty_off = page.evaluate(CANVAS_TOP)
            page.check("#safeZone")
            page.wait_for_timeout(150)
            check("빈 캔버스 위쪽 띠에 밝은 글씨/점선이 없다", empty_on["bright"] <= 3, str(empty_on))
            check("빈 캔버스 — 안전영역 스위치를 켜고 꺼도 그림이 같다 (그리지 않음)",
                  empty_on["bright"] == empty_off["bright"] and abs(empty_on["avg"] - empty_off["avg"]) < 0.01,
                  f"{empty_on} vs {empty_off}")
            page.screenshot(path=os.path.join(OUT_DIR, "ui-empty-1280.png")) if args.shot else None

            # ---------------------------------------------------- 3) 첫 미디어 비율 자동
            print("\n· [3] 첫 미디어 해상도로 비율 자동 선택")
            page.set_input_files("#fileMedia", CLIP_L)
            page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=60000)
            page.wait_for_timeout(900)
            st = page.evaluate(STATE)
            check("가로 영상 → 16:9 자동 선택", st["aspect"] == "16:9" and st["out"] == [1920, 1080], str(st))
            check("비율 칩 표시도 16:9", st["sel"] == "16:9", str(st["sel"]))
            check("자동 선택을 토스트로 알린다", any("16:9" in t and "맞췄" in t for t in st["toasts"]),
                  str(st["toasts"])[:160])
            filled_on = page.evaluate(CANVAS_TOP)
            page.uncheck("#safeZone")
            page.wait_for_timeout(150)
            filled_off = page.evaluate(CANVAS_TOP)
            page.check("#safeZone")
            page.wait_for_timeout(150)
            check("미디어가 들어오면 안전영역을 다시 그린다",
                  abs(filled_on["avg"] - filled_off["avg"]) > 1.0 or filled_on["bright"] != filled_off["bright"],
                  f"{filled_on} vs {filled_off}")
            page.screenshot(path=os.path.join(OUT_DIR, "ui-landscape-1280.png")) if args.shot else None

            # 이미 클립이 있으면 비율 유지
            page.set_input_files("#fileMedia", CLIP_P)
            page.wait_for_function("() => window.__shorts.project.clips.length === 2", timeout=60000)
            page.wait_for_timeout(600)
            st = page.evaluate(STATE)
            check("이미 클립이 있으면 사용자가 정한 비율(16:9) 유지", st["aspect"] == "16:9", str(st))

            # 사용자가 칩으로 직접 고르면 존중
            page.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                await SE.ui.clearSavedState();
            }""")
            page.wait_for_timeout(400)
            page.click("[data-aspect='1:1']")
            page.wait_for_timeout(300)
            page.set_input_files("#fileMedia", CLIP_L)
            page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=60000)
            page.wait_for_timeout(700)
            st = page.evaluate(STATE)
            check("직접 고른 비율(1:1)은 자동 선택보다 우선", st["aspect"] == "1:1", str(st))

            # 세로 · 정사각
            page.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                await SE.ui.clearSavedState();
            }""")
            page.wait_for_timeout(400)
            page.set_input_files("#fileMedia", CLIP_P)
            page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=60000)
            page.wait_for_timeout(700)
            st = page.evaluate(STATE)
            check("세로 영상 → 9:16 자동 선택", st["aspect"] == "9:16" and st["out"] == [1080, 1920], str(st))

            if square:
                page.evaluate("""async () => {
                    try { await SE.storage.clearAll(); } catch (e) {}
                    localStorage.clear();
                    await SE.ui.clearSavedState();
                }""")
                page.wait_for_timeout(400)
                page.set_input_files("#fileMedia", square)
                page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=60000)
                page.wait_for_timeout(700)
                st = page.evaluate(STATE)
                check("정사각 이미지 → 1:1 자동 선택", st["aspect"] == "1:1" and st["out"] == [1080, 1080], str(st))

            # ---------------------------------------------------- 4) 미디어 불러오기 모달
            print("\n· [4] '미디어 불러오기' 모달 — 카드 3개, 고르면 닫히고 타임라인에 추가")
            page.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                await SE.ui.clearSavedState();
            }""")
            page.wait_for_timeout(400)
            page.click("[data-cmd='media']")
            page.wait_for_timeout(250)
            modal = page.evaluate("""() => {
                const layer = document.getElementById('mediaImport');
                const cards = [...layer.querySelectorAll('.mi-card')];
                const r = layer.querySelector('.popover-card').getBoundingClientRect();
                return {
                    open: !layer.hidden,
                    count: cards.length,
                    titles: cards.map(c => (c.querySelector('b') || {}).textContent || ''),
                    fors: cards.map(c => c.getAttribute('for')),
                    box: { top: +r.top.toFixed(1), left: +r.left.toFixed(1),
                           right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) },
                    vw: innerWidth, vh: innerHeight,
                    drag: !!layer.querySelector('.mi-drag'),
                };
            }""")
            check("'+ 미디어' 가 모달을 띄운다", modal["open"] is True, str(modal["open"]))
            check("카드 3개", modal["count"] == 3, str(modal["titles"]))
            check("카드 순서 — 보관함 · 파일 앱 · 프로젝트",
                  modal["titles"] == ["사진·영상 보관함", "파일 앱 · 로컬 폴더에서 찾기", "프로젝트 이어서 열기"],
                  str(modal["titles"]))
            check("카드가 파일 입력과 직접 연결", modal["fors"] == ["fileMedia", "fileMediaFile", "fileProject"],
                  str(modal["fors"]))
            check("모달이 화면 안에 들어온다",
                  modal["box"]["top"] >= 0 and modal["box"]["bottom"] <= modal["vh"] + 0.5
                  and modal["box"]["left"] >= 0 and modal["box"]["right"] <= modal["vw"] + 0.5, str(modal["box"]))
            check("데스크톱 끌어다 놓기 안내", modal["drag"] is True)
            page.screenshot(path=os.path.join(OUT_DIR, "ui-media-modal-1280.png")) if args.shot else None

            # 닫기 경로
            page.click("#btnMediaClose")
            page.wait_for_timeout(150)
            check("닫기 버튼으로 모달이 닫힌다", page.evaluate("() => document.getElementById('mediaImport').hidden") is True)
            page.click("[data-cmd='media']")
            page.wait_for_timeout(150)
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)
            check("ESC 로 모달이 닫힌다", page.evaluate("() => document.getElementById('mediaImport').hidden") is True)
            page.click("[data-cmd='media']")
            page.wait_for_timeout(150)
            page.mouse.click(640, 780)
            page.wait_for_timeout(150)
            check("바깥(배경)을 눌러도 닫힌다", page.evaluate("() => document.getElementById('mediaImport').hidden") is True)

            # 카드 1(보관함) → 파일 선택 → 모달 닫힘 + 클립 추가
            page.click("[data-cmd='media']")
            page.wait_for_timeout(150)
            with page.expect_file_chooser() as fc:
                page.click("#miLibrary")
            fc.value.set_files(CLIP_L)
            page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=60000)
            page.wait_for_timeout(700)
            st = page.evaluate(STATE)
            check("보관함 카드에서 고르면 모달이 자동으로 닫힌다", st["modal"] is False, str(st["modal"]))
            check("고른 영상이 타임라인에 들어간다", st["clips"] == 1, str(st["clips"]))

            # 카드 2(파일 앱) → 파일 선택
            page.click("[data-cmd='media']")
            page.wait_for_timeout(150)
            with page.expect_file_chooser() as fc2:
                page.click("#miFiles")
            fc2.value.set_files(CLIP_P)
            page.wait_for_function("() => window.__shorts.project.clips.length === 2", timeout=60000)
            page.wait_for_timeout(600)
            check("파일 앱 카드도 같은 방식으로 추가된다",
                  page.evaluate("() => window.__shorts.project.clips.length") == 2)
            check("파일 앱 입력이 오디오까지 고를 수 있다",
                  "audio/*" in page.get_attribute("#fileMediaFile", "accept"),
                  page.get_attribute("#fileMediaFile", "accept"))

            # 카드 3(프로젝트) — 파일 선택기 열림 + JSON 로드
            project_json = page.evaluate("""() => JSON.stringify(SE.state.toJSON(window.__shorts.project), null, 2)""")
            pj_path = os.path.join(OUT_DIR, "ui-flow-project.json")
            with open(pj_path, "w", encoding="utf-8") as fh:
                fh.write(project_json)
            page.click("[data-cmd='media']")
            page.wait_for_timeout(150)
            with page.expect_file_chooser() as fc3:
                page.click("#miProject")
            check("프로젝트 카드가 json 선택기를 연다", True)
            fc3.value.set_files(pj_path)
            page.wait_for_timeout(1200)
            check("프로젝트를 고르면 모달이 닫힌다",
                  page.evaluate("() => document.getElementById('mediaImport').hidden") is True)
            check("프로젝트 카드 — 클립 2개가 그대로 열린다",
                  page.evaluate("() => window.__shorts.project.clips.length") == 2,
                  str(page.evaluate("() => window.__shorts.project.clips.length")))

            # 빈 캔버스 중앙 안내를 눌러도 모달
            page.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                await SE.ui.clearSavedState();
            }""")
            page.wait_for_timeout(400)
            page.click("#dropHint")
            page.wait_for_timeout(200)
            check("빈 캔버스 안내를 눌러도 모달이 뜬다",
                  page.evaluate("() => !document.getElementById('mediaImport').hidden") is True)
            page.evaluate("() => SE.ui.closeMediaImport()")
            check("콘솔 페이지 오류 0 (데스크톱)", not errors, "; ".join(errors[:3]))
            page.close()

            # ---------------------------------------------------- 모바일 390
            print("\n· [모바일 390×844] 상단바 · 빈 화면 · 미디어 모달")
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                      is_mobile=True, has_touch=True, user_agent=UA_IPHONE)
            m = ctx.new_page()
            m_errors: list[str] = []
            m.on("pageerror", lambda e: m_errors.append(str(e)))
            m.goto(f"{base}/web/index.html", wait_until="load")
            m.wait_for_function("() => window.SE && SE.ui && window.__shorts", timeout=30000)
            m.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                await SE.ui.clearSavedState();
            }""")
            m.wait_for_timeout(400)
            mbar = m.evaluate("""() => {
                const el = document.querySelector('.topbar');
                const cs = getComputedStyle(el);
                return { bg: cs.backgroundColor, filter: cs.backdropFilter || cs.webkitBackdropFilter };
            }""")
            check("모바일 — 상단바도 불투명 솔리드", mbar["bg"] == "rgb(13, 16, 23)" and mbar["filter"] in ("none", ""),
                  str(mbar))
            mtop = m.evaluate(CANVAS_TOP)
            check("모바일 — 빈 캔버스에 안전영역 프레임이 없다", mtop["bright"] <= 3, str(mtop))
            m.screenshot(path=os.path.join(OUT_DIR, "ui-empty-390.png")) if args.shot else None
            m.click(".ctx-btn[data-cmd='media']")
            m.wait_for_timeout(300)
            mm = m.evaluate("""() => {
                const layer = document.getElementById('mediaImport');
                const card = layer.querySelector('.popover-card').getBoundingClientRect();
                const cards = [...layer.querySelectorAll('.mi-card')].map(c => {
                    const r = c.getBoundingClientRect();
                    return { h: +r.height.toFixed(1), w: +r.width.toFixed(1), left: +r.left.toFixed(1), right: +r.right.toFixed(1) };
                });
                return { open: !layer.hidden, card: { top: +card.top.toFixed(1), bottom: +card.bottom.toFixed(1),
                    left: +card.left.toFixed(1), right: +card.right.toFixed(1) }, cards,
                    vw: innerWidth, vh: innerHeight };
            }""")
            check("모바일 — 모달이 화면 안 (넘침 없음)",
                  mm["open"] and mm["card"]["top"] >= 0 and mm["card"]["bottom"] <= mm["vh"] + 0.5
                  and mm["card"]["left"] >= 0 and mm["card"]["right"] <= mm["vw"] + 0.5, str(mm["card"]))
            check("모바일 — 카드 3개가 화면 폭 안, 높이 52px 이상",
                  len(mm["cards"]) == 3 and all(c["h"] >= 52 and c["left"] >= 0 and c["right"] <= mm["vw"] + 0.5
                                                for c in mm["cards"]), str(mm["cards"]))
            m.screenshot(path=os.path.join(OUT_DIR, "ui-media-modal-390.png")) if args.shot else None
            check("콘솔 페이지 오류 0 (모바일)", not m_errors, "; ".join(m_errors[:3]))
            ctx.close()
            browser.close()
    finally:
        httpd.shutdown()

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
