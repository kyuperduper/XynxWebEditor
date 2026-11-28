#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""웹 편집기 실제 브라우저(Chromium/Playwright) 동작 검증 스크립트

검증 항목
  1. 페이지 로드 (콘솔 오류 0)
  2. 영상 로드 → 9:16 프리뷰 / 메타데이터 반영
  3. 안전영역 가이드 토글
  4. 자막 추가/편집 (위치·크기·색·배경) 실시간 반영
  5. 트림 + 멀티 컷 + 배속 → 결과 길이 계산
  6. project.json 저장 → 내용 검증 → 다시 불러오기
  7. 로컬 FFmpeg 엔진 자동 감지 → 고화질 MP4 렌더 → 다운로드 검증
  8. 브라우저 내보내기(MediaRecorder) → 파일 생성 검증
  9. 모바일 뷰포트 레이아웃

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

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(ROOT, "web")
OUT_DIR = os.path.join(ROOT, "tests", "out")
SHOT_DIR = os.path.join(ROOT, "screenshots")
MEDIA = os.path.join(ROOT, "tests", "media", "clip_landscape.mp4")
STATIC_PORT = 8123
RENDER_PORT = 4789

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

    for port in (STATIC_PORT, RENDER_PORT):
        if not free_port(port):
            print(f"포트 {port} 가 이미 사용 중입니다. 종료 후 다시 실행하세요.")
            return 2

    print("· 정적 서버 / FFmpeg 렌더 서버 시작")
    static = start_static()
    server_log = open(os.path.join(OUT_DIR, "server.log"), "w")
    server = subprocess.Popen([sys.executable, os.path.join(ROOT, "local", "server.py"),
                               "--port", str(RENDER_PORT)],
                              stdout=server_log, stderr=subprocess.STDOUT)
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
            check("페이지 타이틀", "쇼츠" in page.title(), page.title())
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

            print("\n[3] 안전영역 가이드")
            page.check("#safeZone")
            page.wait_for_timeout(300)
            shot(page, "03-안전영역-가이드", "#canvasShell")
            check("안전영역 토글 상태", page.is_checked("#safeZone"))

            print("\n[4] 트림 · 멀티 컷 · 배속")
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

            print("\n[5] 자막 추가/편집")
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

            print("\n[6] project.json 저장 / 불러오기")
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
            check("JSON 구간 값", saved["segments"][1]["speed"] == 0.5
                  and abs(saved["segments"][0]["end"] - 3.0) < 0.01, json.dumps(saved["segments"]))

            # 불러오기: 값을 흔든 뒤 다시 적용해 복원되는지 확인
            page.evaluate("""() => {
              window.__shorts.project.segments = [];
              window.__shorts.project.subtitles = [];
              SE.ui.syncAll();
            }""")
            page.set_input_files("#fileProject", proj_path)
            page.wait_for_timeout(700)
            restored = page.evaluate("({s: window.__shorts.project.segments.length, t: window.__shorts.project.subtitles.length, d: SE.state.duration(window.__shorts.project)})")
            check("불러오기 복원", restored["s"] == 2 and restored["t"] == 2, json.dumps(restored))

            print("\n[7] 로컬 FFmpeg 엔진")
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
                print("\n[8] 브라우저 내보내기 (MediaRecorder)")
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

            print("\n[9] 모바일 레이아웃")
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(600)
            check("모바일: 가로 스크롤 없음",
                  page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"))
            check("모바일: 프리뷰 표시",
                  page.evaluate("document.getElementById('preview').getBoundingClientRect().width > 120"))
            shot(page, "12-모바일-레이아웃")
            page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            page.wait_for_timeout(400)
            shot(page, "13-모바일-하단")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(400)

            print("\n[10] 프로젝트 → 영상 순서로 열기")
            page.goto(f"http://127.0.0.1:{STATIC_PORT}/", wait_until="networkidle")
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

            print("\n[11] 콘솔 오류")
            real_errors = [e for e in console_errors
                           if "favicon" not in e.lower()
                           and "ERR_CONNECTION_REFUSED" not in e
                           and "Failed to load resource" not in e]
            check("콘솔 오류 없음", not real_errors, " / ".join(real_errors[:3]))

            browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
        server_log.close()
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
