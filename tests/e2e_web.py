#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""웹 편집기 실제 브라우저(Chromium/Playwright) 동작 검증 스크립트

검증 항목
  1. 페이지 로드 (콘솔 오류 0)
  2. 영상 로드 → 9:16 프리뷰 / 메타데이터 반영
  3. 출력 비율 전환 (9:16 / 4:5 / 1:1 / 16:9) → 캔버스·라벨·상태·안전영역
  4. 안전영역 가이드 토글
  5. 자막 추가/편집 (위치·크기·색·배경) 실시간 반영
  6. 트림 + 멀티 컷 + 배속 → 결과 길이 계산
  7. project.json 저장 → 내용 검증 → 다시 불러오기
  8. 로컬 FFmpeg 엔진 자동 감지 → 9:16 MP4 렌더 → 다운로드 검증
  9. 브라우저 내보내기(MediaRecorder) → 파일 생성 검증
 10. 16:9 로 바꾼 뒤 FFmpeg 렌더 → 1920×1080 확인
 11. 모바일 뷰포트 레이아웃 (+ 모바일 엔진 설정 팝오버)
 12. 프로젝트만 먼저 열고 영상을 나중에 고르기
 13. 비율 필드가 없는 예전 project.json → 9:16 폴백
 14. 엔진 주소 설정: 배지 클릭 → 연결 확인 → 저장 → 기본값 복원
 15. ?engine= 쿼리 파라미터: 저장 + 주소창 정리 + 연결 (연결 안 되는 주소 포함)
 16. PWA: manifest.webmanifest 내용 / sw.js 로드 / 아이콘 192·512 / 서비스 워커 등록
 17. 상태 자동 보존: 영상·비율·자막·엔진 URL 저장 → page.reload() → 전부 자동 복원
     (+ IndexedDB 단독 복원, 저장 초기화, 오프라인 재실행)
 18. 콘솔 오류 0

사용:
  python3 tests/e2e_web.py [--keep] [--skip-browser-export]
필요: playwright(python) + chromium, ffmpeg
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(ROOT, "web")
OUT_DIR = os.path.join(ROOT, "tests", "out")
SHOT_DIR = os.path.join(ROOT, "screenshots")
MEDIA = os.path.join(ROOT, "tests", "media", "clip_landscape.mp4")
STATIC_PORT = 8123
RENDER_PORT = 4789
RENDER_PORT_ALT = 4790   # "원격 엔진" 시뮬레이션용 두 번째 인스턴스

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    if cond:
        PASS.append(name)
        print(f"  ✅ {name}{(' — ' + detail) if detail else ''}")
    else:
        FAIL.append(f"{name}{(' — ' + detail) if detail else ''}")
        print(f"  ❌ {name}{(' — ' + detail) if detail else ''}")
    return cond


def clear_workspace(page, port: int) -> None:
    """이전 섹션의 자동 저장 내용을 지워 '빈 편집기' 상태로 만든다.

    저장소만 비우면 pagehide 때 메모리의 프로젝트가 다시 저장되므로,
    앱의 초기화 경로(clearSavedState)를 그대로 쓴다.
    """
    page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=15000)
    page.evaluate("async () => { await SE.ui.clearSavedState({ silent: true }); }")
    page.evaluate("""async () => {
      try { await SE.storage.clearAll(); } catch (e) {}
      try { localStorage.clear(); } catch (e) {}
    }""")
    page.reload(wait_until="networkidle")
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=15000)


def free_port(port: int) -> bool:
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) != 0


def start_static():
    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=WEB_DIR, **kw)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", STATIC_PORT), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def ffmpeg_bin() -> str:
    env = os.environ.get("FFMPEG_BIN")
    if env:
        return env
    p = shutil.which("ffmpeg")
    if p:
        return p
    try:
        import imageio_ffmpeg  # type: ignore
        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        raise SystemExit("ffmpeg 를 찾을 수 없습니다. 설치하거나 FFMPEG_BIN 환경변수로 경로를 지정하세요.")


def probe_video(path: str) -> dict:
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path],
                         capture_output=True, text=True).stderr
    dur = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", out)
    vid = re.search(r"Video:\s*([^\n]+)", out)
    aud = re.search(r"Audio:\s*([^\n]+)", out)
    seconds = 0.0
    if dur:
        seconds = int(dur.group(1)) * 3600 + int(dur.group(2)) * 60 + float(dur.group(3))
    size = re.search(r"(\d{2,5})x(\d{2,5})", vid.group(1)) if vid else None
    return {
        "duration": round(seconds, 2),
        "width": int(size.group(1)) if size else 0,
        "height": int(size.group(2)) if size else 0,
        "video": bool(vid),
        "audio": bool(aud),
        "raw": out,
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-browser-export", action="store_true")
    ap.add_argument("--headless", default="1")
    args = ap.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    os.makedirs(SHOT_DIR, exist_ok=True)

    from playwright.sync_api import sync_playwright

    for port in (STATIC_PORT, RENDER_PORT, RENDER_PORT_ALT):
        if not free_port(port):
            print(f"포트 {port} 가 이미 사용 중입니다. 종료 후 다시 실행하세요.")
            return 2

    print("· 정적 서버 / FFmpeg 렌더 서버 시작")
    static = start_static()
    server_log = open(os.path.join(OUT_DIR, "server.log"), "w")
    server = subprocess.Popen([sys.executable, os.path.join(ROOT, "local", "server.py"),
                               "--port", str(RENDER_PORT)],
                              stdout=server_log, stderr=subprocess.STDOUT)
    alt_log_path = os.path.join(OUT_DIR, "server-alt.log")
    alt_log = open(alt_log_path, "w")
    server_alt = subprocess.Popen([sys.executable, os.path.join(ROOT, "local", "server.py"),
                                   "--port", str(RENDER_PORT_ALT)],
                                  stdout=alt_log, stderr=subprocess.STDOUT)
    time.sleep(2.5)

    shots: list[str] = []
    console_errors: list[str] = []

    def shot(page, name: str, selector: str | None = None) -> str:
        path = os.path.join(SHOT_DIR, name + ".png")
        if selector:
            page.locator(selector).screenshot(path=path)
        else:
            page.screenshot(path=path, full_page=False)
        shots.append(os.path.basename(path))
        return path

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=args.headless != "0", args=[
                "--autoplay-policy=no-user-gesture-required",
                "--force-color-profile=srgb",
            ])
            ctx = browser.new_context(viewport={"width": 1440, "height": 900},
                                      device_scale_factor=2, accept_downloads=True,
                                      locale="ko-KR")
            page = ctx.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: console_errors.append("pageerror: " + str(e)))

            print("\n[1] 페이지 로드")
            page.goto(f"http://127.0.0.1:{STATIC_PORT}/", wait_until="networkidle")
            check("페이지 타이틀", "XynxWebEditor" in page.title(), page.title())
            check("에디터 초기화", page.evaluate("!!window.__shorts && !!window.__shorts.player"))
            shot(page, "01-에디터-초기화면")

            print("\n[2] 영상 로드")
            page.set_input_files("#fileVideo", MEDIA)
            page.wait_for_function("window.__shorts.project.source.duration > 0", timeout=15000)
            src = page.evaluate("window.__shorts.project.source")
            check("원본 메타데이터", src["width"] == 1280 and src["height"] == 720,
                  f"{src['width']}x{src['height']}")
            check("원본 길이", abs(src["duration"] - 6.0) < 0.2, f"{src['duration']}s")
            page.wait_for_timeout(600)
            check("프리뷰 캔버스 1080x1920",
                  page.evaluate("[document.getElementById('preview').width, document.getElementById('preview').height]") == [1080, 1920])
            check("드롭존 숨김", page.evaluate("document.getElementById('dropzone').classList.contains('hidden')"))
            shot(page, "02-영상-로드")

            print("\n[3] 출력 비율 전환")
            initial = page.evaluate("({a: window.__shorts.project.aspect, w: window.__shorts.project.output.width, h: window.__shorts.project.output.height})")
            check("기본 비율 9:16", initial == {"a": "9:16", "w": 1080, "h": 1920}, json.dumps(initial))
            check("비율 칩 4개", page.locator("[data-aspect]").count() == 4,
                  str(page.locator("[data-aspect]").count()))

            for asp, w, h in (("4:5", 1080, 1350), ("1:1", 1080, 1080), ("16:9", 1920, 1080)):
                page.click(f'[data-aspect="{asp}"]')
                page.wait_for_timeout(320)
                size = page.evaluate("[document.getElementById('preview').width, document.getElementById('preview').height]")
                check(f"{asp} 프리뷰 캔버스 {w}×{h}", size == [w, h], str(size))
                tag = page.inner_text("#canvasTag")
                check(f"{asp} 라벨", asp in tag and f"{w} × {h}" in tag, tag)
                sel = page.evaluate("document.querySelector('[data-aspect].sel').dataset.aspect")
                check(f"{asp} 칩 선택", sel == asp, str(sel))
                state = page.evaluate("({a: window.__shorts.project.aspect, w: window.__shorts.project.output.width, h: window.__shorts.project.output.height})")
                check(f"{asp} 프로젝트 반영", state == {"a": asp, "w": w, "h": h}, json.dumps(state))
                if asp in ("1:1", "16:9"):
                    page.check("#safeZone")
                    page.wait_for_timeout(260)
                    num = {"1:1": "15", "16:9": "16"}[asp]
                    shot(page, f"{num}-비율-{asp.replace(':', 'x')}-가이드", "#canvasShell")

            page.click('[data-aspect="9:16"]')
            page.wait_for_timeout(320)
            back = page.evaluate("[document.getElementById('preview').width, document.getElementById('preview').height]")
            check("9:16 복귀", back == [1080, 1920], str(back))

            print("\n[4] 안전영역 가이드")
            page.check("#safeZone")
            page.wait_for_timeout(300)
            shot(page, "03-안전영역-가이드", "#canvasShell")
            check("안전영역 토글 상태", page.is_checked("#safeZone"))

            print("\n[5] 트림 · 멀티 컷 · 배속")
            page.fill("#trimEnd", "3")
            page.dispatch_event("#trimEnd", "change")
            page.wait_for_timeout(250)
            page.click("#btnAddCut")
            page.wait_for_timeout(250)
            page.select_option('.cut-item:nth-child(2) select[data-k="speed"]', "0.5")
            page.wait_for_timeout(350)
            segs = page.evaluate("window.__shorts.project.segments")
            total = page.evaluate("SE.state.duration(window.__shorts.project)")
            check("구간 2개", len(segs) == 2, json.dumps(segs))
            check("결과 길이 9초", abs(total - 9.0) < 0.3, f"{total:.2f}s")
            page.evaluate("window.__shorts.player.seek(0.5)")
            page.wait_for_timeout(250)
            shot(page, "04-트림-멀티컷")

            print("\n[6] 자막 추가/편집")
            page.evaluate("window.__shorts.player.seek(1.0)")
            page.click("#btnAddSub")
            page.fill("#subText", "오늘의 꿀팁 3가지")
            page.dispatch_event("#subText", "input")
            page.wait_for_timeout(250)
            subs = page.evaluate("window.__shorts.project.subtitles")
            check("자막 1개 추가", len(subs) == 1 and subs[0]["text"] == "오늘의 꿀팁 3가지", json.dumps(subs, ensure_ascii=False)[:120])

            page.select_option("#subPos", "bottom")
            page.fill("#subSize", "78")
            page.dispatch_event("#subSize", "input")
            page.fill("#subColor", "#ffe066")
            page.dispatch_event("#subColor", "input")
            page.wait_for_timeout(300)
            shot(page, "05-자막-편집")

            page.evaluate("window.__shorts.player.seek(4.0)")
            page.click("#btnAddSub")
            page.fill("#subText", "구간을 나누고\n배속을 바꿔 보세요")
            page.dispatch_event("#subText", "input")
            page.select_option("#subPos", "top")
            page.select_option("#subBg", "outline")
            page.wait_for_timeout(300)
            subs = page.evaluate("window.__shorts.project.subtitles")
            check("자막 2개", len(subs) == 2, f"{len(subs)}개")
            shot(page, "06-자막-두번째")

            print("\n[7] project.json 저장 / 불러오기")
            with page.expect_download() as dl_info:
                page.click("#btnSaveProject")
            download = dl_info.value
            proj_path = os.path.join(OUT_DIR, "exported-project.json")
            download.save_as(proj_path)
            with open(proj_path, encoding="utf-8") as fh:
                saved = json.load(fh)
            check("project.json 파일", os.path.isfile(proj_path))
            check("JSON 구조", saved.get("app") == "shorts-editor"
                  and len(saved["segments"]) == 2 and len(saved["subtitles"]) == 2)
            check("JSON 비율 필드", saved.get("aspect") == "9:16"
                  and saved.get("outputWidth") == 1080 and saved.get("outputHeight") == 1920
                  and saved["output"]["width"] == 1080 and saved["output"]["height"] == 1920,
                  json.dumps({k: saved.get(k) for k in ("aspect", "outputWidth", "outputHeight")}))
            check("JSON 구간 값", saved["segments"][1]["speed"] == 0.5
                  and abs(saved["segments"][0]["end"] - 3.0) < 0.01, json.dumps(saved["segments"]))

            # 불러오기: 값을 흔든 뒤 다시 적용해 복원되는지 확인 (비율 포함)
            page.evaluate("""() => {
              window.__shorts.project.segments = [];
              window.__shorts.project.subtitles = [];
              SE.ui.setAspect('16:9', {silent: true});
              SE.ui.syncAll();
            }""")
            page.set_input_files("#fileProject", proj_path)
            page.wait_for_timeout(700)
            restored = page.evaluate("({s: window.__shorts.project.segments.length, t: window.__shorts.project.subtitles.length, d: SE.state.duration(window.__shorts.project), a: window.__shorts.project.aspect, w: window.__shorts.project.output.width, h: window.__shorts.project.output.height})")
            check("불러오기 복원", restored["s"] == 2 and restored["t"] == 2, json.dumps(restored))
            check("불러오기 비율 복원", restored["a"] == "9:16" and restored["w"] == 1080 and restored["h"] == 1920,
                  json.dumps({k: restored[k] for k in ("a", "w", "h")}))

            print("\n[8] 로컬 FFmpeg 엔진")
            page.wait_for_function(
                "document.getElementById('engineText').textContent.includes('연결됨')", timeout=15000)
            check("엔진 배지 연결됨", True, page.inner_text("#engineText"))
            shot(page, "07-엔진-연결됨")

            with page.expect_download(timeout=180000) as dl2:
                page.click("#btnExportLocal")
                page.wait_for_function(
                    "parseFloat(document.getElementById('modalBar').style.width) > 30", timeout=90000)
                shot(page, "08-ffmpeg-렌더-진행")
            dl = dl2.value
            mp4_path = os.path.join(OUT_DIR, "ffmpeg-render.mp4")
            dl.save_as(mp4_path)
            info = probe_video(mp4_path)
            check("FFmpeg 렌더 파일", os.path.getsize(mp4_path) > 100_000, f"{os.path.getsize(mp4_path)/1048576:.2f}MB")
            check("렌더 해상도 1080x1920", info["width"] == 1080 and info["height"] == 1920,
                  f"{info['width']}x{info['height']}")
            check("렌더 길이 ≈9초", abs(info["duration"] - 9.0) < 0.4, f"{info['duration']}s")
            check("렌더 오디오 트랙", info["audio"])
            page.wait_for_timeout(800)
            shot(page, "09-ffmpeg-렌더-완료")

            if not args.skip_browser_export:
                print("\n[9] 브라우저 내보내기 (MediaRecorder)")
                page.wait_for_timeout(500)
                with page.expect_download(timeout=180000) as dl3:
                    page.click("#btnExportBrowser")
                    page.wait_for_function(
                        "parseFloat(document.getElementById('modalBar').style.width) > 25", timeout=90000)
                    shot(page, "10-브라우저-녹화-진행")
                dl3v = dl3.value
                web_path = os.path.join(OUT_DIR, "browser-export-" + (dl3v.suggested_filename or "out.webm"))
                dl3v.save_as(web_path)
                check("브라우저 내보내기 파일", os.path.getsize(web_path) > 30_000,
                      f"{os.path.basename(web_path)} · {os.path.getsize(web_path)/1048576:.2f}MB")
                bi = probe_video(web_path)
                check("녹화 영상 트랙", bi["video"], bi["raw"].splitlines()[0] if bi["raw"] else "")
                page.wait_for_timeout(600)
                shot(page, "11-브라우저-내보내기-완료")

            print("\n[10] 16:9 로 FFmpeg 렌더")
            page.click('[data-aspect="16:9"]')
            page.wait_for_timeout(400)
            with page.expect_download(timeout=180000) as dl4:
                page.click("#btnExportLocal")
                page.wait_for_function(
                    "parseFloat(document.getElementById('modalBar').style.width) > 25", timeout=90000)
            dl4v = dl4.value
            wide_path = os.path.join(OUT_DIR, "ffmpeg-render-16x9.mp4")
            dl4v.save_as(wide_path)
            winfo = probe_video(wide_path)
            check("16:9 렌더 파일", os.path.getsize(wide_path) > 100_000,
                  f"{dl4v.suggested_filename} · {os.path.getsize(wide_path)/1048576:.2f}MB")
            check("16:9 렌더 해상도 1920x1080", winfo["width"] == 1920 and winfo["height"] == 1080,
                  f"{winfo['width']}x{winfo['height']}")
            check("16:9 파일 이름", "16x9" in (dl4v.suggested_filename or ""), dl4v.suggested_filename)
            shot(page, "17-16x9-렌더-완료")
            page.wait_for_timeout(600)
            page.click('[data-aspect="9:16"]')
            page.wait_for_timeout(300)

            print("\n[11] 모바일 레이아웃")
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(600)
            check("모바일: 가로 스크롤 없음",
                  page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"))
            check("모바일: 프리뷰 표시",
                  page.evaluate("document.getElementById('preview').getBoundingClientRect().width > 120"))
            shot(page, "12-모바일-레이아웃")

            # 모바일에서 엔진 설정 팝오버가 화면을 넘지 않는지
            page.click("#btnEngineSettings")
            page.wait_for_timeout(400)
            m = page.evaluate("""() => {
              const c = document.querySelector('#enginePopover .popover-card').getBoundingClientRect();
              return {l: c.left, r: c.right, w: c.width, vw: window.innerWidth,
                      sw: document.documentElement.scrollWidth};
            }""")
            check("모바일: 엔진 설정 팝오버 표시", page.is_visible("#engineUrl"))
            check("모바일: 팝오버 화면 안", m["l"] >= 0 and m["r"] <= m["vw"] + 1 and m["sw"] <= m["vw"] + 1,
                  json.dumps(m))
            shot(page, "19-모바일-엔진-설정")
            page.click("#btnEngineClose")
            page.wait_for_timeout(250)
            check("모바일: 팝오버 닫힘", page.is_hidden("#enginePopover"))
            page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            page.wait_for_timeout(400)
            shot(page, "13-모바일-하단")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(400)

            print("\n[12] 프로젝트 → 영상 순서로 열기")
            clear_workspace(page, STATIC_PORT)
            page.set_input_files("#fileProject", proj_path)
            page.wait_for_timeout(600)
            pre = page.evaluate("({s: window.__shorts.project.segments.length, t: window.__shorts.project.subtitles.length})")
            check("영상 없이 프로젝트만 열기", pre["s"] == 2 and pre["t"] == 2, json.dumps(pre))
            page.set_input_files("#fileVideo", MEDIA)
            page.wait_for_function("window.__shorts.project.source.duration > 0", timeout=15000)
            page.wait_for_timeout(500)
            post = page.evaluate("({s: window.__shorts.project.segments.length, t: window.__shorts.project.subtitles.length, d: SE.state.duration(window.__shorts.project)})")
            check("영상을 나중에 골라도 편집 유지", post["s"] == 2 and post["t"] == 2 and abs(post["d"] - 9) < 0.3,
                  json.dumps(post))
            shot(page, "14-프로젝트-불러오기")

            print("\n[13] 비율 없는 예전 project.json 폴백")
            page.goto(f"http://127.0.0.1:{STATIC_PORT}/", wait_until="networkidle")
            page.set_input_files("#fileProject", os.path.join(ROOT, "tests", "sample-project.json"))
            page.wait_for_timeout(700)
            legacy = page.evaluate("({a: window.__shorts.project.aspect, w: window.__shorts.project.output.width, h: window.__shorts.project.output.height, cw: document.getElementById('preview').width, ch: document.getElementById('preview').height, sel: document.querySelector('[data-aspect].sel') && document.querySelector('[data-aspect].sel').dataset.aspect})")
            check("aspect 없는 파일 → 9:16 폴백", legacy["a"] == "9:16" and legacy["w"] == 1080 and legacy["h"] == 1920
                  and legacy["cw"] == 1080 and legacy["ch"] == 1920 and legacy["sel"] == "9:16", json.dumps(legacy))

            print("\n[14] 엔진 주소 설정 (배지 클릭 → 모달)")
            page.goto(f"http://127.0.0.1:{STATIC_PORT}/", wait_until="networkidle")
            page.wait_for_function(
                "document.getElementById('engineText').textContent.includes('연결됨')", timeout=15000)
            check("설정: 기본 localStorage 비어 있음",
                  page.evaluate("localStorage.getItem('xynx_engine_url')") is None)
            check("설정: 기본 엔진 주소",
                  page.evaluate("SE.exporters.engineBase()") == f"http://127.0.0.1:{RENDER_PORT}",
                  page.evaluate("SE.exporters.engineBase()"))

            page.click("#engineBadge")
            page.wait_for_timeout(400)
            check("설정: 배지 클릭으로 팝오버 열림", page.is_visible("#engineUrl"))
            check("설정: 현재 주소가 채워짐",
                  page.input_value("#engineUrl") == f"http://127.0.0.1:{RENDER_PORT}",
                  page.input_value("#engineUrl"))
            check("설정: 예시 플레이스홀더",
                  "ts.net" in (page.get_attribute("#engineUrl", "placeholder") or ""),
                  page.get_attribute("#engineUrl", "placeholder") or "")

            page.click("#btnEngineCheck")
            page.wait_for_function(
                "document.getElementById('engineStatus').textContent.includes('연결됨')", timeout=8000)
            check("설정: 연결 확인 성공", "연결됨" in page.inner_text("#engineStatus"),
                  page.inner_text("#engineStatus"))
            shot(page, "18-엔진-설정-팝오버", "#enginePopover .popover-card")

            alt_url = f"http://127.0.0.1:{RENDER_PORT_ALT}"
            page.fill("#engineUrl", f"  {alt_url}/  ")
            page.click("#btnEngineCheck")
            page.wait_for_function(
                "document.getElementById('engineStatus').textContent.includes('연결됨')", timeout=8000)
            check("설정: 다른 주소 연결 확인", "연결됨" in page.inner_text("#engineStatus"),
                  page.inner_text("#engineStatus"))
            check("설정: 공백·끝 슬래시 정리", page.input_value("#engineUrl") == alt_url,
                  page.input_value("#engineUrl"))

            page.click("#btnEngineSave")
            page.wait_for_function(
                "document.getElementById('engineText').textContent.includes('연결됨')", timeout=15000)
            check("설정: localStorage 저장",
                  page.evaluate("localStorage.getItem('xynx_engine_url')") == alt_url,
                  str(page.evaluate("localStorage.getItem('xynx_engine_url')")))
            check("설정: 저장 후 팝오버 닫힘", page.is_hidden("#enginePopover"))
            check("설정: 저장 후 엔진 주소 반영",
                  page.evaluate("SE.exporters.engineBase()") == alt_url)
            with open(alt_log_path, encoding="utf-8", errors="replace") as fh:
                alt_hits = fh.read().count("/health")
            check("설정: 새 주소로 실제 /health 호출", alt_hits >= 1, f"{RENDER_PORT_ALT} health {alt_hits}회")

            page.click("#engineBadge")
            page.wait_for_timeout(300)
            page.click("#btnEngineReset")
            page.wait_for_function(
                "document.getElementById('engineText').textContent.includes('연결됨')", timeout=15000)
            page.wait_for_timeout(300)
            check("설정: 기본값 복원(localStorage 삭제)",
                  page.evaluate("localStorage.getItem('xynx_engine_url')") is None)
            check("설정: 복원된 주소",
                  page.evaluate("SE.exporters.engineBase()") == f"http://127.0.0.1:{RENDER_PORT}",
                  page.evaluate("SE.exporters.engineBase()"))

            print("\n[15] ?engine= 쿼리 파라미터")
            page.goto(f"http://127.0.0.1:{STATIC_PORT}/", wait_until="networkidle")
            page.evaluate("localStorage.removeItem('xynx_engine_url')")
            q_url = f"http://127.0.0.1:{STATIC_PORT}/?engine=" + urllib.parse.quote(f"  {alt_url}/  ", safe="")
            page.goto(q_url, wait_until="networkidle")
            page.wait_for_function(
                "document.getElementById('engineText').textContent.includes('연결됨')", timeout=15000)
            stored = page.evaluate("localStorage.getItem('xynx_engine_url')")
            check("?engine=: localStorage 저장", stored == alt_url, str(stored))
            check("?engine=: 주소창에서 파라미터 제거", "engine=" not in page.url, page.url)
            check("?engine=: 해당 엔진으로 연결",
                  page.evaluate("SE.exporters.engineBase()") == alt_url
                  and "연결됨" in page.inner_text("#engineText"),
                  page.inner_text("#engineText"))
            shot(page, "20-engine-쿼리-적용")

            page.goto(f"http://127.0.0.1:{STATIC_PORT}/?engine=" +
                      urllib.parse.quote("http://127.0.0.1:4999", safe=""), wait_until="networkidle")
            page.wait_for_function(
                "document.getElementById('engineText').textContent.includes('미연결')", timeout=15000)
            check("?engine=: 연결 안 되는 주소도 저장",
                  page.evaluate("localStorage.getItem('xynx_engine_url')") == "http://127.0.0.1:4999")
            check("?engine=: 미연결 배지 표시", "미연결" in page.inner_text("#engineText"),
                  page.inner_text("#engineText"))
            page.evaluate("localStorage.removeItem('xynx_engine_url')")

            print("\n[16] PWA 자산 (manifest · sw · 아이콘)")
            page.goto(f"http://127.0.0.1:{STATIC_PORT}/", wait_until="networkidle")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=15000)

            head = page.evaluate("""() => ({
              manifest: (document.querySelector('link[rel=manifest]') || {}).href || '',
              theme: (document.querySelector('meta[name=theme-color]') || {}).content || '',
              apple: (document.querySelector('link[rel=apple-touch-icon]') || {}).href || '',
              appleTitle: (document.querySelector('meta[name=apple-mobile-web-app-title]') || {}).content || '',
              display: (document.querySelector('meta[name=mobile-web-app-capable]') || {}).content || '',
              themeColor: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
            })""")
            check("index.html: manifest 링크", head["manifest"].endswith("/manifest.webmanifest"), head["manifest"])
            check("index.html: theme-color", head["theme"].lower() == "#0a0c12", head["theme"])
            check("index.html: apple-touch-icon", head["apple"].endswith("/icons/apple-touch-icon.png"), head["apple"])
            check("index.html: apple 제목", head["appleTitle"] == "XynxWebEditor", head["appleTitle"])

            mf_res = page.evaluate("""async () => {
              const res = await fetch('manifest.webmanifest', { cache: 'no-store' });
              const text = await res.text();
              let json = null;
              try { json = JSON.parse(text); } catch (e) {}
              return { status: res.status, type: res.headers.get('Content-Type') || '', json,
                       bytes: text.length };
            }""")
            mf = mf_res["json"] or {}
            check("manifest.webmanifest 로드", mf_res["status"] == 200 and bool(mf), f"HTTP {mf_res['status']} · {mf_res['bytes']}B")
            check("manifest name·short_name", mf.get("name") == "XynxWebEditor" and mf.get("short_name") == "XynxWebEditor",
                  f"{mf.get('name')} / {mf.get('short_name')}")
            check("manifest start_url·scope", mf.get("start_url") == "./" and mf.get("scope") == "./",
                  f"{mf.get('start_url')} · {mf.get('scope')}")
            check("manifest display standalone", mf.get("display") == "standalone", str(mf.get("display")))
            check("manifest 다크 테마 색", str(mf.get("theme_color", "")).lower() == "#0a0c12"
                  and str(mf.get("background_color", "")).lower() == "#0a0c12",
                  f"{mf.get('theme_color')} / {mf.get('background_color')}")
            icons = {i.get("sizes"): i for i in (mf.get("icons") or []) if isinstance(i, dict)}
            check("manifest 아이콘 192·512 PNG",
                  all(icons.get(s, {}).get("type") == "image/png" for s in ("192x192", "512x512")),
                  ", ".join(icons.keys()))
            check("manifest SVG 아이콘", any((i.get("type") == "image/svg+xml") for i in (mf.get("icons") or [])),
                  ", ".join(i.get("src", "") for i in (mf.get("icons") or [])))
            check("manifest maskable 아이콘",
                  any("maskable" in str(i.get("purpose", "")) for i in (mf.get("icons") or [])))

            icon_http = page.evaluate("""async () => {
              const out = {};
              for (const src of ['icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png']) {
                const r = await fetch(src, { cache: 'no-store' });
                out[src] = { status: r.status, type: r.headers.get('Content-Type') || '', size: (await r.blob()).size };
              }
              return out;
            }""")
            check("아이콘 PNG 3종 응답", all(v["status"] == 200 and v["size"] > 500 for v in icon_http.values()),
                  json.dumps(icon_http))

            from PIL import Image as _Image  # 아이콘 실제 픽셀 크기 확인
            icon_sizes = {}
            for name, want in (("icon-192.png", (192, 192)), ("icon-512.png", (512, 512))):
                with _Image.open(os.path.join(WEB_DIR, "icons", name)) as im:
                    icon_sizes[name] = im.size
                    check(f"{name} 크기 {want[0]}×{want[1]}", im.size == want, str(im.size))

            sw_res = page.evaluate("""async () => {
              const res = await fetch('sw.js', { cache: 'no-store' });
              const text = await res.text();
              return { status: res.status, bytes: text.length,
                       network: /networkFirst/.test(text), bypass: /API_PATHS/.test(text) };
            }""")
            check("sw.js 로드", sw_res["status"] == 200 and sw_res["bytes"] > 800,
                  f"HTTP {sw_res['status']} · {sw_res['bytes']}B")
            check("sw.js: Network-First + API 제외", sw_res["network"] and sw_res["bypass"])

            sw_state = page.evaluate("""async () => {
              if (!('serviceWorker' in navigator)) return { supported: false };
              const reg = await navigator.serviceWorker.getRegistration();
              const ready = await Promise.race([
                navigator.serviceWorker.ready,
                new Promise((r) => setTimeout(() => r(null), 8000)),
              ]);
              return { supported: true, scope: reg ? reg.scope : '',
                       active: !!(reg && reg.active), ready: !!ready,
                       controlled: !!navigator.serviceWorker.controller };
            }""")
            check("서비스 워커 등록·활성화", sw_state.get("supported") and sw_state.get("active") and sw_state.get("ready"),
                  json.dumps(sw_state, ensure_ascii=False))
            check("서비스 워커 scope", str(sw_state.get("scope", "")).endswith("/"), sw_state.get("scope", ""))

            print("\n[17] 상태 자동 보존 (새로고침 복원)")
            clear_workspace(page, STATIC_PORT)
            blank = page.evaluate("({d: window.__shorts.project.source.duration, s: window.__shorts.project.subtitles.length, a: window.__shorts.project.aspect, f: !!window.__shorts.file})")
            check("초기화 후 빈 편집기", blank == {"d": 0, "s": 0, "a": "9:16", "f": False}, json.dumps(blank))

            # ① 영상 로드 + 비율 + 크롭 + 자막
            page.set_input_files("#fileVideo", MEDIA)
            page.wait_for_function("window.__shorts.project.source.duration > 0", timeout=15000)
            page.click('[data-aspect="4:5"]')
            page.wait_for_timeout(350)
            page.evaluate("""() => {
              const z = document.getElementById('zoom');
              z.value = '1.42';
              z.dispatchEvent(new Event('input', { bubbles: true }));
            }""")
            page.wait_for_timeout(200)
            page.evaluate("window.__shorts.player.seek(1.0)")
            page.click("#btnAddSub")
            page.fill("#subText", "자동 저장 테스트 자막")
            page.dispatch_event("#subText", "input")
            page.wait_for_timeout(250)

            # ② 엔진 주소 저장 (localStorage + IndexedDB)
            page.click("#engineBadge")
            page.wait_for_timeout(300)
            page.fill("#engineUrl", alt_url)
            page.click("#btnEngineSave")
            page.wait_for_timeout(900)

            stored = page.evaluate("""async () => {
              const p = await SE.storage.loadProject();
              const m = await SE.storage.loadMedia();
              return {
                lsEngine: localStorage.getItem('xynx_engine_url'),
                idbEngine: await new Promise((res) => {
                  try {
                    const req = indexedDB.open('xynx_studio_db');
                    req.onsuccess = () => {
                      const tx = req.result.transaction('state', 'readonly');
                      const g = tx.objectStore('state').get('engineUrl');
                      g.onsuccess = () => res(g.result && g.result.url || null);
                      g.onerror = () => res(null);
                    };
                    req.onerror = () => res(null);
                  } catch (e) { res(null); }
                }),
                project: p ? { src: p.source, aspect: p.project.aspect, subs: p.project.subtitles.length,
                               w: p.project.output.width, h: p.project.output.height } : null,
                media: m ? { name: m.name, size: m.size } : null,
                mirror: !!localStorage.getItem('xynx_studio_project'),
              };
            }""")
            check("저장: 프로젝트가 IndexedDB 에 있음", stored["project"] and stored["project"]["src"] == "indexedDB",
                  json.dumps(stored["project"], ensure_ascii=False))
            check("저장: 영상 Blob 이 IndexedDB 에 있음",
                  bool(stored["media"]) and stored["media"]["size"] > 100_000,
                  json.dumps(stored["media"], ensure_ascii=False))
            check("저장: 엔진 주소 양쪽 저장", stored["lsEngine"] == alt_url and stored["idbEngine"] == alt_url,
                  f"ls={stored['lsEngine']} idb={stored['idbEngine']}")

            # ③ 새로고침 → 영상·비율·자막·엔진 URL 자동 복원
            page.reload(wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=15000)
            page.wait_for_function("window.__shorts.project.source.duration > 0", timeout=20000)
            page.wait_for_timeout(600)
            after = page.evaluate("""() => ({
              dur: window.__shorts.project.source.duration,
              name: window.__shorts.project.source.name,
              hasFile: !!window.__shorts.file,
              aspect: window.__shorts.project.aspect,
              cw: document.getElementById('preview').width, ch: document.getElementById('preview').height,
              subs: window.__shorts.project.subtitles.map((s) => s.text),
              zoom: window.__shorts.project.crop.zoom,
              segs: window.__shorts.project.segments.length,
              engine: SE.exporters.engineBase(),
              lsEngine: localStorage.getItem('xynx_engine_url'),
              chip: document.getElementById('fileChip').textContent,
              dropHidden: document.getElementById('dropzone').classList.contains('hidden'),
              sel: (document.querySelector('[data-aspect].sel') || {}).dataset
                    ? document.querySelector('[data-aspect].sel').dataset.aspect : '',
            })""")
            check("복원: 영상 원본", after["hasFile"] and abs((after["dur"] or 0) - 6.0) < 0.3,
                  f"{after['name']} · {after['dur']}s")
            check("복원: 프리뷰 즉시 표시", after["dropHidden"] and "mp4" in after["chip"], after["chip"])
            check("복원: 비율 4:5", after["aspect"] == "4:5" and after["cw"] == 1080 and after["ch"] == 1350
                  and after["sel"] == "4:5",
                  f"{after['aspect']} · {after['cw']}×{after['ch']} · 칩 {after['sel']}")
            check("복원: 자막 텍스트", "자동 저장 테스트 자막" in after["subs"], json.dumps(after["subs"], ensure_ascii=False))
            check("복원: 크롭 줌", abs((after["zoom"] or 0) - 1.42) < 0.01, str(after["zoom"]))
            check("복원: 엔진 URL", after["engine"] == alt_url and after["lsEngine"] == alt_url,
                  f"{after['engine']} (ls {after['lsEngine']})")

            # ④ IndexedDB 만 남아 있어도 엔진 URL 복원 (localStorage 삭제 후 새로고침)
            page.evaluate("""() => {
              localStorage.removeItem('xynx_engine_url');
              localStorage.removeItem('xynx_studio_engine_url');
            }""")
            page.reload(wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=15000)
            page.wait_for_timeout(400)
            healed = page.evaluate("({engine: SE.exporters.engineBase(), ls: localStorage.getItem('xynx_engine_url')})")
            check("IndexedDB 단독 엔진 URL 복원", healed["engine"] == alt_url and healed["ls"] == alt_url,
                  json.dumps(healed))

            # ⑤ 명시적 초기화 → 저장된 작업 삭제 → 새로고침해도 빈 편집기
            page.click("#btnClearSaved")
            page.wait_for_timeout(200)
            still = page.evaluate("({file: !!window.__shorts.file, subs: window.__shorts.project.subtitles.length})")
            check("초기화: 첫 클릭은 확인만", still["file"] and still["subs"] == 1, json.dumps(still))
            page.click("#btnClearSaved")
            page.wait_for_timeout(700)
            cleared = page.evaluate("""async () => {
              const p = await SE.storage.loadProject();
              const m = await SE.storage.loadMedia();
              return { p: !!p, m: !!m, file: !!window.__shorts.file,
                       dur: window.__shorts.project.source.duration,
                       dropHidden: document.getElementById('dropzone').classList.contains('hidden') };
            }""")
            check("초기화: 프로젝트·영상 삭제",
                  not cleared["p"] and not cleared["m"] and not cleared["file"] and cleared["dur"] == 0,
                  json.dumps(cleared))
            check("초기화: 드롭존 다시 표시", cleared["dropHidden"] is False, json.dumps(cleared))
            page.reload(wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=15000)
            page.wait_for_timeout(700)
            fresh = page.evaluate("({dur: window.__shorts.project.source.duration, subs: window.__shorts.project.subtitles.length, file: !!window.__shorts.file})")
            check("초기화 후 새로고침: 빈 편집기", fresh == {"dur": 0, "subs": 0, "file": False}, json.dumps(fresh))

            # ⑥ 오프라인 재실행 (서비스 워커 캐시 폴백)
            page.evaluate("""async () => {
              const reg = await navigator.serviceWorker.ready;
              return !!reg.active;
            }""")
            ctx.set_offline(True)
            try:
                page.reload(wait_until="domcontentloaded", timeout=20000)
                page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=15000)
                off = page.evaluate("({title: document.title, init: !!window.__shorts.player})")
                check("오프라인: 캐시로 에디터 실행", "XynxWebEditor" in off["title"] and off["init"], json.dumps(off))
                shot(page, "21-오프라인-실행")
            finally:
                ctx.set_offline(False)
            page.goto(f"http://127.0.0.1:{STATIC_PORT}/", wait_until="networkidle")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=15000)

            print("\n[18] 콘솔 오류")
            real_errors = [e for e in console_errors
                           if "favicon" not in e.lower()
                           and "ERR_CONNECTION_REFUSED" not in e
                           and "Failed to load resource" not in e]
            check("콘솔 오류 없음", not real_errors, " / ".join(real_errors[:3]))

            browser.close()
    finally:
        for proc in (server, server_alt):
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        server_log.close()
        alt_log.close()
        static.shutdown()

    print("\n" + "=" * 60)
    print(f"통과 {len(PASS)} / 실패 {len(FAIL)}")
    if FAIL:
        for f in FAIL:
            print("  ❌", f)
    print("스크린샷:", ", ".join(shots))
    return 0 if not FAIL else 1


if __name__ == "__main__":
    raise SystemExit(main())
