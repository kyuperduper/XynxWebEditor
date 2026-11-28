#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor 스크린샷 생성 — 실제 편집 상태를 만들어 캡처한다.

사용:
  python3 tests/make_screenshots.py
결과: screenshots/01…13·17~25 (전체 기능 · AI 확장 · 임포트 로딩 바)
      AI 누끼 시연용 인물 사진(tests/media/person.jpg)은 없으면 받아 오고,
      네트워크가 없으면 기존 테스트 사진으로 대체한다.
"""
from __future__ import annotations

import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
OUT = os.path.join(ROOT, "screenshots")
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")
PERSON = os.path.join(MEDIA, "person.jpg")
PERSON_URL = ("https://images.pexels.com/photos/415829/pexels-photo-415829.jpeg"
              "?auto=compress&cs=tinysrgb&w=900")
STATIC_PORT = 8131
RENDER_PORT = 4789


def free_port(port):
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) != 0


def make_media():
    import imageio_ffmpeg  # type: ignore
    ff = imageio_ffmpeg.get_ffmpeg_exe()
    os.makedirs(MEDIA, exist_ok=True)
    jobs = []
    if not os.path.isfile(CLIP_L):
        jobs.append([ff, "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=6",
                     "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
                     "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
                     "-shortest", CLIP_L])
    if not os.path.isfile(CLIP_P):
        jobs.append([ff, "-y", "-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30:duration=4",
                     "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=4",
                     "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
                     "-shortest", CLIP_P])
    if not os.path.isfile(PHOTO):
        jobs.append([ff, "-y", "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=1",
                     "-frames:v", "1", PHOTO])
    jobs.append([ff, "-y", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=6",
                 "-af", "volume=6,tremolo=f=2:d=0.85", "-c:a", "aac", "-b:a", "128k", BGM])
    for j in jobs:
        subprocess.run(j, check=True, capture_output=True)
    # AI 누끼 시연용 인물 사진 (Pexels 무료 라이선스) — 실패해도 스크린샷은 계속
    if not os.path.isfile(PERSON):
        try:
            req = urllib.request.Request(PERSON_URL, headers={"User-Agent": "xynx-shots/1.0"})
            with urllib.request.urlopen(req, timeout=20) as r, open(PERSON, "wb") as fh:
                fh.write(r.read())
        except Exception as exc:  # noqa: BLE001
            print("  (인물 사진 생략:", exc, ")")


def main() -> int:
    from playwright.sync_api import sync_playwright

    make_media()
    os.makedirs(OUT, exist_ok=True)
    if not free_port(STATIC_PORT) or not free_port(RENDER_PORT):
        print("포트가 사용 중입니다. 잠시 후 다시 실행하세요.")
        return 2

    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=WEB, **kw)
    static = http.server.ThreadingHTTPServer(("127.0.0.1", STATIC_PORT), handler)
    static.daemon_threads = True
    threading.Thread(target=static.serve_forever, daemon=True).start()

    cache = tempfile.mkdtemp(prefix="xynx_shot_cache_")
    log = open(os.path.join(tempfile.gettempdir(), "xynx_shot_server.log"), "w")
    server_env = dict(os.environ)
    server_env["XYNX_AI_MOCK"] = "1"      # 자동 자막 데모는 모델 없이 결정론적으로
    server = subprocess.Popen([sys.executable, os.path.join(ROOT, "local", "server.py"),
                               "--port", str(RENDER_PORT), "--cache-dir", cache],
                              env=server_env, stdout=log, stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{RENDER_PORT}/health", timeout=4).read()
            break
        except Exception:
            time.sleep(0.3)

    base = f"http://127.0.0.1:{STATIC_PORT}/"

    def shot(page, name, full=False):
        page.wait_for_timeout(320)
        page.screenshot(path=os.path.join(OUT, name), full_page=full)
        print("  ·", name)

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
            page = browser.new_context(viewport={"width": 1440, "height": 900},
                                       accept_downloads=True).new_page()
            page.on("filechooser", lambda fc: fc.set_files([]))
            page.goto(base, wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready", timeout=20000)
            page.evaluate("async () => { await SE.ui.clearSavedState(); }")
            page.wait_for_timeout(500)
            page.wait_for_timeout(4200)   # 초기화 토스트가 사라진 뒤
            shot(page, "01-에디터-초기화면.png")

            # 데모 프로젝트 — 미디어 임포트 진행 바(썸네일 추출 중)를 먼저 캡처
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.set_input_files("#fileMedia", [CLIP_L, PHOTO, CLIP_P])
            page.wait_for_function(
                "document.getElementById('importBarStage').textContent.includes('(3/6)')", timeout=15000)
            page.screenshot(path=os.path.join(OUT, "25-임포트-로딩바.png"))
            print("  ·", "25-임포트-로딩바.png")
            page.wait_for_function("window.__shorts.project.clips.length === 3", timeout=30000)
            page.wait_for_timeout(1800)
            page.set_input_files("#fileBgm", BGM)
            page.wait_for_function("(() => { const b = window.__shorts.project.bgm; const it = SE.library.get(b.mediaId); return it && it.peaks; })()", timeout=20000)
            page.evaluate("""() => {
              const p = window.__shorts.project;
              p.clips[0].transition = { type: 'dissolve', duration: 0.6 };
              p.clips[0].filter = { preset: 'vivid', brightness: 0.02, contrast: 1.1, saturation: 1.3 };
              p.clips[1].transition = { type: 'fade', duration: 0.4 };
              p.clips[1].filter = { preset: 'cinema', brightness: -0.03, contrast: 1.16, saturation: 0.9 };
              p.clips[2].crop = { zoom: 1.2, panX: 0.2, panY: 0 };
              p.clips[1].visual = { effect: 'vignette', intensity: 0.9 };
              p.clips[0].keyframes = [
                { t: 0, x: 0, y: 0, scale: 1, opacity: 1 },
                { t: 2.0, x: 0.2, y: 0, scale: 1.25, opacity: 1 },
              ];
              p.pips = [{ id: 'pip1', mediaId: p.clips[1].mediaId, name: '로고 · 오버레이', kind: 'image',
                          start: 1.2, duration: 5.0, x: 0.76, y: 0.22, scale: 0.26, opacity: 0.95,
                          chroma: { enabled: false, color: '#00FF00', similarity: 0.32, blend: 0.12 } }];
              p.sfx = [
                { id: 'sfx1', kind: 'whoosh', name: '슈웅', start: 0.5, duration: 0.55, volume: 0.8 },
                { id: 'sfx2', kind: 'dingdong', name: '딩동', start: 4.0, duration: 0.85, volume: 0.75 },
              ];
              p.subtitles = [
                { id:'s1', start: 0.6, end: 3.4, text:'오늘의 꿀팁 3가지', x:0.5, y:0.2,
                  fontSize: 76, color:'#FFFFFF', bold:true, background:'box', bgColor:'#000000', bgOpacity:0.5,
                  anim: 'pop' },
                { id:'s2', start: 4.0, end: 8.0, text:'화면 어디든 끌어다 놓는 자막', x:0.42, y:0.62,
                  fontSize: 54, color:'#FFE066', bold:true, background:'outline', bgColor:'#000000', bgOpacity:0.9,
                  anim: 'typewriter' },
              ];
              p.bgm.volume = 0.35; p.bgm.trackStart = 0.4; p.bgm.trimEnd = p.bgm.duration;
              SE.ui.select('clip', p.clips[0].id);
              SE.ui.commit();
            }""")
            page.wait_for_timeout(700)
            page.evaluate("window.__shorts.player.seek(2.2)")
            page.evaluate("SE.ui.requestDraw()")
            page.wait_for_timeout(600)
            shot(page, "02-멀티클립-타임라인.png")

            # 자막 선택 + 중앙 스냅 가이드 (드래그 중 캡처)
            page.evaluate("window.__shorts.player.seek(5.0)")
            page.evaluate("SE.ui.select('sub', window.__shorts.project.subtitles[1].id)")
            page.evaluate("SE.ui.requestDraw()")
            page.wait_for_timeout(500)
            box = page.locator("#pvSel").bounding_box()
            cb = page.locator("#preview").bounding_box()
            if box:
                page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
                page.mouse.down()
                page.mouse.move(cb["x"] + cb["width"] / 2, box["y"] + box["height"] / 2 + 40, steps=10)
                page.wait_for_timeout(300)
                shot(page, "03-프리뷰-자막-드래그-스냅.png")
                page.mouse.up()
                page.wait_for_timeout(300)
                page.click("#btnUndo")
                page.wait_for_timeout(300)

            # 색감 시트
            page.evaluate("SE.ui.select('clip', window.__shorts.project.clips[0].id)")
            page.evaluate("window.__shorts.player.seek(1.4)")
            page.click('[data-cmd="filter"]')
            page.wait_for_timeout(600)
            shot(page, "04-색감-필터-시트.png")
            page.evaluate("SE.ui.closeSheet()")

            # BGM 파형 (줌인)
            page.evaluate("SE.ui.select('bgm','bgm')")
            page.evaluate("document.getElementById('tlZoom').value = 2.2; SE.ui.app.timeline.setZoom(2.2)")
            page.wait_for_timeout(600)
            shot(page, "05-BGM-파형-트랙.png")
            page.evaluate("document.getElementById('tlZoom').value = 1; SE.ui.app.timeline.setZoom(1)")

            # 전환 시트
            page.click(".tr-btn")
            page.wait_for_timeout(600)
            shot(page, "06-전환-시트.png")
            page.evaluate("SE.ui.closeSheet()")

            # 16:9
            page.click('[data-aspect="16:9"]')
            page.evaluate("window.__shorts.player.seek(6.0)")
            page.wait_for_timeout(800)
            shot(page, "07-비율-16x9.png")
            page.click('[data-aspect="9:16"]')
            page.wait_for_timeout(500)

            # 렌더 진행 → 완료
            page.evaluate("window.__shorts.project.output.preset = 'veryfast'")
            page.click("#btnExport")
            page.wait_for_timeout(400)
            shot(page, "08-내보내기-시트.png")
            page.click("#btnDoLocal")
            page.wait_for_timeout(4200)
            shot(page, "09-FFmpeg-렌더-진행.png")
            try:
                page.wait_for_function("document.getElementById('renderModal').hidden === true", timeout=180000)
            except Exception:
                pass
            page.wait_for_timeout(500)
            page.evaluate("SE.ui.closeSheet()")
            page.evaluate("window.__shorts.player.seek(2.2)")
            page.wait_for_timeout(3600)
            shot(page, "10-데스크톱-최종.png")

            # 모바일
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(900)
            shot(page, "11-모바일-레이아웃.png")
            page.evaluate("SE.ui.addSubtitleAtPlayhead()")
            page.wait_for_timeout(700)
            shot(page, "12-모바일-자막-시트.png")
            page.evaluate("SE.ui.closeSheet()")

            # ── 1차 확장 화면 ───────────────────────────────────────
            page.set_viewport_size({"width": 1440, "height": 900})
            page.evaluate("window.__shorts.player.seek(2.2)")
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              SE.ui.select('clip', c.id);
              SE.ui.openClipSheet(c.id, 'visual');
            }""")
            page.wait_for_timeout(900)
            shot(page, "17-비주얼이펙트-시트.png")
            page.evaluate("SE.ui.closeSheet()")

            page.evaluate("SE.ui.openSfxSheet(null)")
            page.wait_for_timeout(900)
            shot(page, "18-효과음-시트.png")
            page.evaluate("SE.ui.closeSheet()")

            page.evaluate("""() => {
              const p = window.__shorts.project.pips[0];
              SE.ui.select('pip', p.id);
              window.__shorts.player.seek(p.start + 0.6);
              SE.ui.openPipSheet(p.id);
            }""")
            page.wait_for_timeout(900)
            shot(page, "19-PIP-오버레이-시트.png")
            page.evaluate("SE.ui.closeSheet()")

            page.evaluate("""() => {
              const s = window.__shorts.project.subtitles[1];
              window.__shorts.player.seek(s.start + 0.4);
              SE.ui.openSubSheet(s.id);
            }""")
            page.wait_for_timeout(900)
            shot(page, "20-자막-애니메이션.png")
            page.evaluate("SE.ui.closeSheet()")

            # ── 2차 AI 확장: 자동 자막 시트 ─────────────────────────
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.evaluate("""() => {
              const s = window.__shorts.project.subtitles[0];
              window.__shorts.player.seek(s.start + 0.6);
              SE.ui.openSubSheet(s.id, 'ai-captions');
            }""")
            page.wait_for_timeout(800)
            shot(page, "22-AI자동자막.png")
            page.evaluate("SE.ui.closeSheet()")

            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(700)
            page.evaluate("window.__shorts.player.seek(2.2)")
            page.wait_for_timeout(600)
            shot(page, "21-모바일-확장타임라인.png")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(500)

            # 결과 프레임용 프로젝트 저장
            project_json = page.evaluate("JSON.stringify(SE.state.toJSON(window.__shorts.project))")
            os.makedirs(os.path.join(ROOT, "tests", "out"), exist_ok=True)
            with open(os.path.join(ROOT, "tests", "out", "shot-project.json"), "w", encoding="utf-8") as fh:
                fh.write(project_json)

            # ── 2차 AI 확장: 누끼 시트 (인물 사진) ────────────────────
            person = PERSON if os.path.isfile(PERSON) else PHOTO
            page.evaluate("async () => { await SE.ui.clearSavedState({}); }")
            page.wait_for_timeout(400)
            page.set_input_files("#fileMedia", [person])
            page.wait_for_function("window.__shorts.project.clips.length === 1", timeout=30000)
            page.wait_for_timeout(1200)
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              c.end = Math.max(3, c.end || 3);
              c.bgRemove = SE.state.normalizeBgRemove({ enabled: true, mode: 'blur', color: '#0f131b', feather: 0.45 });
              SE.ui.select('clip', c.id);
              SE.ui.commit();
            }""")
            try:
                page.wait_for_function("() => ['ready','unavailable'].includes(SE.segment.status())", timeout=25000)
                page.evaluate("document.getElementById('safeZone').checked = false")
                page.evaluate("window.__shorts.player.seek(0.0)")
                page.evaluate("SE.ui.drawPreview()")
                page.wait_for_timeout(1200)
                page.evaluate("SE.ui.drawPreview()")
                page.wait_for_timeout(800)
            except Exception as exc:  # noqa: BLE001
                print("  (누끼 마스크 대기 생략:", str(exc)[:80], ")")
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            shot(page, "23-AI누끼-미리보기.png")
            page.evaluate("() => { const c = window.__shorts.project.clips[0]; SE.ui.openClipSheet(c.id, 'bgremove'); }")
            page.wait_for_timeout(700)
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            shot(page, "24-AI누끼-클립시트.png")
            page.evaluate("SE.ui.closeSheet()")
            page.evaluate("document.getElementById('safeZone').checked = true")
            page.evaluate("SE.ui.drawPreview()")
            page.wait_for_timeout(300)
            browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()
        log.close()
        static.shutdown()
        shutil.rmtree(cache, ignore_errors=True)

    # 렌더 결과 프레임 (CLI 렌더 → 2.2초 프레임)
    try:
        import imageio_ffmpeg  # type: ignore
        ff = imageio_ffmpeg.get_ffmpeg_exe()
        out_mp4 = os.path.join(ROOT, "tests", "out", "shot-render.mp4")
        project = os.path.join(ROOT, "tests", "out", "shot-project.json")
        pip_id = ""
        try:
            with open(project, encoding="utf-8") as fh:
                pj = json.load(fh)
            if pj.get("pips"):
                pip_id = pj["pips"][0].get("mediaId") or ""
        except Exception:
            pip_id = ""
        cmd = [sys.executable, os.path.join(ROOT, "local", "render.py"),
               "--clip", CLIP_L, "--clip", PHOTO, "--clip", CLIP_P,
               "--project", project, "--bgm", BGM, "--out", out_mp4,
               "--preset", "veryfast"]
        if pip_id:
            cmd += ["--pip", f"{pip_id}={PHOTO}"]
        subprocess.run(cmd, check=True, capture_output=True)
        subprocess.run([ff, "-y", "-ss", "2.2", "-i", out_mp4, "-frames:v", "1",
                        os.path.join(OUT, "13-렌더-결과-프레임.png")], check=True, capture_output=True)
        print("  · 13-렌더-결과-프레임.png")
    except Exception as exc:  # noqa: BLE001
        print("  렌더 결과 프레임 생략:", exc)

    print("완료:", OUT)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
