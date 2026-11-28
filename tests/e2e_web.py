#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor E2E — 실제 Chromium(Playwright) 으로 웹 편집기 + FFmpeg 엔진 검증

검증 항목
  1.  한 화면(100dvh) 레이아웃 — 데스크톱/모바일 가로·세로 넘침 없음
  2.  멀티 클립 추가(영상 2 + 사진 1) · 필름스트립 · 클립 블록/전환 버튼
  3.  플레이헤드 위치 분할(Split) · 실행취소/다시실행
  4.  타임라인 핸들 드래그 트림
  5.  프리뷰 자막 직접 드래그(중앙 스냅) · 클립 팬/휠 줌
  6.  클립 순서(◀/▶) · 복제 · 색감 프리셋(프리뷰 픽셀 검증)
  7.  BGM 파형 Canvas · BGM 블록 이동/트림
  8.  클립 전환(디졸브) 설정 · 비율 4종
  9.  project.json 저장 → 다시 불러오기
 10.  FFmpeg 멀티 클립 렌더: 병렬 청크 업로드 → 캐시 히트(재전송 스킵) → MP4 해상도/길이
 11.  새로고침 IndexedDB 복원 (클립·자막·BGM·색감)
 12.  v1(segments) 프로젝트 호환
 13.  모바일 390×844 레이아웃 · 컨텍스트 툴바 11개
 14.  PWA(manifest·sw·아이콘) · ?engine= · 엔진 설정 팝오버
 15.  콘솔 오류 0

사용:
  python3 tests/e2e_web.py [--skip-browser-export] [--keep]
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
import tempfile
import threading
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(ROOT, "web")
OUT_DIR = os.path.join(ROOT, "tests", "out")
SHOT_DIR = os.path.join(OUT_DIR, "shots")
MEDIA = os.path.join(ROOT, "tests", "media")
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")
SAMPLE_V1 = os.path.join(ROOT, "tests", "sample-project.json")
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
    return bool(cond)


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
        raise SystemExit("ffmpeg 를 찾을 수 없습니다. FFMPEG_BIN 으로 경로를 지정하세요.")


def make_media() -> None:
    ff = ffmpeg_bin()
    os.makedirs(MEDIA, exist_ok=True)
    if not os.path.isfile(CLIP_L) or os.path.getsize(CLIP_L) < 10000:
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=1280x720:rate=30:duration=6",
                        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
                        "-shortest", CLIP_L], check=True, capture_output=True)
    if not os.path.isfile(CLIP_P):
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=720x1280:rate=30:duration=4",
                        "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=4",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
                        "-shortest", CLIP_P], check=True, capture_output=True)
    if not os.path.isfile(PHOTO):
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=1080x1920:rate=30:duration=1",
                        "-frames:v", "1", PHOTO], check=True, capture_output=True)
    subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                    "-i", "sine=frequency=330:sample_rate=48000:duration=6",
                    "-af", "volume=6,tremolo=f=2:d=0.85",
                    "-c:a", "aac", "-b:a", "128k", BGM], check=True, capture_output=True)


def free_port(port: int) -> bool:
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) != 0


def start_static():
    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=WEB_DIR, **kw)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", STATIC_PORT), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def http_json(url: str) -> dict:
    with urllib.request.urlopen(url, timeout=8) as r:
        return json.loads(r.read())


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
        "video": bool(vid), "audio": bool(aud), "raw": out,
    }


def shot(page, name: str) -> str:
    os.makedirs(SHOT_DIR, exist_ok=True)
    path = os.path.join(SHOT_DIR, name)
    page.screenshot(path=path)
    return path


def state(page) -> dict:
    return page.evaluate("""() => {
      const p = window.__shorts.project;
      return {
        clips: p.clips.length,
        subs: p.subtitles.length,
        aspect: p.aspect,
        out: [p.output.width, p.output.height],
        durations: p.clips.map(c => +((c.end - c.start) / c.speed).toFixed(2)),
        names: p.clips.map(c => c.name),
        bgm: {mediaId: p.bgm.mediaId, trackStart: p.bgm.trackStart, trimEnd: p.bgm.trimEnd},
        t: +window.__shorts.player.currentTime().toFixed(2),
        sel: window.__shorts.selection,
        undo: SE.history.canUndo(),
        redo: SE.history.canRedo(),
        media: p.clips.map(c => !!SE.library.get(c.mediaId)),
      };
    }""")


def render_and_save(page, dest: str, timeout: int = 180000):
    """FFmpeg 내보내기 버튼을 누르고 다운로드를 저장한다. 실패하면 None."""
    try:
        with page.expect_download(timeout=timeout) as dl:
            page.click("#btnDoLocal")
        path = dl.value.path()
        shutil.copyfile(path, dest)
        return dest
    except Exception as exc:  # noqa: BLE001
        print("    (렌더 다운로드 실패:", str(exc)[:120], ")")
        return None


def wait_ready(page) -> None:
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=20000)
    page.wait_for_timeout(250)


def clear_all(page) -> None:
    page.evaluate("async () => { await SE.ui.clearSavedState({}); }")
    page.evaluate("""async () => {
      try { await SE.storage.clearAll(); } catch (e) {}
      try { localStorage.clear(); } catch (e) {}
    }""")
    page.reload(wait_until="load")
    wait_ready(page)


def no_overflow(page) -> dict:
    return page.evaluate("""() => {
      const d = document.documentElement;
      return {sw: d.scrollWidth, iw: innerWidth, sh: d.scrollHeight, ih: innerHeight,
              bodyH: document.body.getBoundingClientRect().height,
              dvh: getComputedStyle(document.body).height};
    }""")


def drag(page, box, dx: float, dy: float = 0, steps: int = 8) -> None:
    x = box["x"] + box["width"] / 2
    y = box["y"] + box["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + dx, y + dy, steps=steps)
    page.mouse.up()
    page.wait_for_timeout(220)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-browser-export", action="store_true")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    os.makedirs(SHOT_DIR, exist_ok=True)
    make_media()

    from playwright.sync_api import sync_playwright

    for port in (STATIC_PORT, RENDER_PORT):
        if not free_port(port):
            print(f"포트 {port} 가 이미 사용 중입니다. 종료 후 다시 실행하세요.")
            return 2

    cache_dir = tempfile.mkdtemp(prefix="xynx_e2e_cache_")
    print("· 정적 서버 / FFmpeg 렌더 서버 시작")
    static = start_static()
    server_log = open(os.path.join(OUT_DIR, "server.log"), "w")
    server = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, "local", "server.py"),
         "--port", str(RENDER_PORT), "--cache-dir", cache_dir],
        stdout=server_log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{STATIC_PORT}/"
    engine = f"http://127.0.0.1:{RENDER_PORT}"

    health = None
    for _ in range(60):
        try:
            health = http_json(engine + "/health")
            break
        except Exception:
            if server.poll() is not None:
                break
            time.sleep(0.3)
    if not health:
        print("렌더 서버가 뜨지 않았습니다. tests/out/server.log 확인")
        server.terminate()
        return 2
    print(f"  엔진 v{health.get('version')} · ffmpeg {health.get('ffmpegVersion', '')[:40]}")
    print(f"  청크 업로드: {health.get('features', {}).get('chunkedUpload')} · 폰트 {health.get('font', {}).get('family')}")

    errors: list[str] = []
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
            ctx = browser.new_context(viewport={"width": 1440, "height": 900},
                                      accept_downloads=True)
            page = ctx.new_page()
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
            page.on("filechooser", lambda fc: fc.set_files([]))

            # ---------------------------------------------------------- 1
            print("\n[1] 한 화면 100dvh 레이아웃")
            page.goto(base, wait_until="load")
            wait_ready(page)
            clear_all(page)
            ov = no_overflow(page)
            check("데스크톱 100dvh · 넘침 없음",
                  ov["sw"] <= ov["iw"] + 1 and ov["sh"] <= ov["ih"] + 1, str(ov))
            check("100dvh 사용", ov["dvh"] in ("900px", "900.0px") or abs(float(ov["dvh"].replace("px", "")) - 900) < 2, ov["dvh"])
            check("빈 편집기 안내 표시", page.locator("#dropHint").is_visible())
            check("컨텍스트 툴바 11개", page.locator(".ctx-btn").count() == 11,
                  str(page.locator(".ctx-btn").count()))
            shot(page, "01-에디터-초기화면.png")

            # ---------------------------------------------------------- 2
            print("\n[2] 멀티 클립 추가 (영상 2 + 사진 1)")
            page.set_input_files("#fileMedia", [CLIP_L, PHOTO, CLIP_P])
            page.wait_for_function("window.__shorts.project.clips.length === 3", timeout=30000)
            page.wait_for_timeout(1200)
            st = state(page)
            check("클립 3개", st["clips"] == 3, str(st["names"]))
            check("영상·사진 혼합", page.evaluate(
                "window.__shorts.project.clips.map(c=>c.kind).join(',')") == "video,image,video")
            check("타임라인 블록 3개", page.locator('[data-block="clip"]').count() == 3)
            check("전환 버튼 2개", page.locator(".tr-btn").count() == 2)
            page.wait_for_function(
                "window.__shorts.project.clips.every(c => { const it = SE.library.get(c.mediaId); return it && (it.strip || it.kind === 'image'); })",
                timeout=30000)
            check("필름스트립 준비", page.evaluate(
                "window.__shorts.project.clips.every(c => !!SE.library.get(c.mediaId).strip)"))
            check("결과 길이 = 6+3+4", abs(page.evaluate("SE.state.duration(window.__shorts.project)") - 13) < 0.2,
                  str(st["durations"]))
            shot(page, "02-멀티클립-타임라인.png")

            # ---------------------------------------------------------- 3
            print("\n[3] 분할 + 실행취소/다시실행")
            page.evaluate("window.__shorts.player.seek(2)")
            page.click('[data-cmd="split"]')
            page.wait_for_timeout(400)
            st = state(page)
            check("분할 → 클립 4개", st["clips"] == 4, str(st["durations"]))
            check("분할 지점 2초", abs(st["durations"][0] - 2) < 0.15, str(st["durations"][:2]))
            page.click("#btnUndo")
            page.wait_for_timeout(350)
            check("실행취소 → 클립 3개", state(page)["clips"] == 3)
            page.click("#btnRedo")
            page.wait_for_timeout(350)
            check("다시실행 → 클립 4개", state(page)["clips"] == 4)
            page.click("#btnUndo")
            page.wait_for_timeout(300)

            # ---------------------------------------------------------- 4
            print("\n[4] 타임라인 핸들 트림")
            clip_id = page.evaluate("window.__shorts.project.clips[0].id")
            page.evaluate(f"SE.ui.select('clip', '{clip_id}')")
            page.wait_for_timeout(200)
            hb = page.locator(f'.clip-block[data-id="{clip_id}"] .h.r').bounding_box()
            before = page.evaluate("((c)=>({e:c.end,s:c.start}))(window.__shorts.project.clips[0])")
            drag(page, hb, -70)
            after = page.evaluate("((c)=>({e:c.end,s:c.start}))(window.__shorts.project.clips[0])")
            check("오른쪽 핸들 드래그로 트림", after["e"] < before["e"] - 0.5,
                  f"{before['e']} → {after['e']}")
            page.click("#btnUndo")
            page.wait_for_timeout(300)
            restored = page.evaluate("window.__shorts.project.clips[0].end")
            check("트림 실행취소 복원", abs(restored - before["e"]) < 0.05, f"{restored}")

            # ---------------------------------------------------------- 5
            print("\n[5] 프리뷰 직접 조작 — 자막 드래그 · 클립 팬/줌")
            page.evaluate("window.__shorts.player.seek(1)")
            page.evaluate("SE.ui.addSubtitleAtPlayhead()")
            page.wait_for_timeout(400)
            page.evaluate("SE.ui.closeSheet()")
            page.wait_for_timeout(200)
            sub = page.evaluate("((s)=>({x:s.x,y:s.y}))(window.__shorts.project.subtitles[0])")
            check("자막 추가", page.evaluate("window.__shorts.project.subtitles.length") == 1)
            check("자막 선택 박스 표시", page.locator("#pvSel").is_visible())
            box = page.locator("#pvSel").bounding_box()
            drag(page, box, -70, -170, steps=10)
            sub2 = page.evaluate("((s)=>({x:s.x,y:s.y}))(window.__shorts.project.subtitles[0])")
            check("프리뷰에서 자막 직접 드래그", abs(sub2["x"] - sub["x"]) > 0.02 or abs(sub2["y"] - sub["y"]) > 0.05,
                  f"{sub} → {sub2}")
            # 중앙 스냅: 자막을 화면 가운데 x 로 끌면 0.5 로 고정
            box = page.locator("#pvSel").bounding_box()
            cb = page.locator("#preview").bounding_box()
            dx = (cb["x"] + cb["width"] / 2) - (box["x"] + box["width"] / 2)
            drag(page, box, dx, 0, steps=6)
            check("중앙 정렬 스냅 x=0.5", abs(page.evaluate("window.__shorts.project.subtitles[0].x") - 0.5) < 0.001,
                  str(page.evaluate("window.__shorts.project.subtitles[0].x")))
            # 클립 팬 + 휠 줌
            page.evaluate("SE.ui.select('clip', window.__shorts.project.clips[0].id)")
            page.evaluate("window.__shorts.player.seek(4.6)")
            page.wait_for_timeout(300)
            cb = page.locator("#preview").bounding_box()
            pan_before = page.evaluate("window.__shorts.project.clips[0].crop.panX")
            drag(page, cb, 70, 0, steps=8)
            pan_after = page.evaluate("window.__shorts.project.clips[0].crop.panX")
            check("프리뷰 클립 드래그 팬", abs(pan_after - pan_before) > 0.02, f"{pan_before} → {pan_after}")
            page.mouse.move(cb["x"] + cb["width"] / 2, cb["y"] + cb["height"] / 2)
            page.mouse.wheel(0, -260)
            page.wait_for_timeout(300)
            check("휠 줌", page.evaluate("window.__shorts.project.clips[0].crop.zoom") > 1.0,
                  str(page.evaluate("window.__shorts.project.clips[0].crop.zoom")))
            shot(page, "03-프리뷰-직접조작.png")

            # ---------------------------------------------------------- 6
            print("\n[6] 클립 순서 · 복제 · 색감")
            page.evaluate("SE.ui.select('clip', window.__shorts.project.clips[0].id)")
            names0 = state(page)["names"]
            page.click('[data-cmd="right"]')
            page.wait_for_timeout(300)
            names1 = state(page)["names"]
            check("▶ 뒤로: 순서 이동", names1[0] != names0[0], f"{names0[0]} ↔ {names1[0]}")
            page.click('[data-cmd="left"]')
            page.wait_for_timeout(300)
            check("◀ 앞으로: 원위치", state(page)["names"][0] == names0[0])
            page.click('[data-cmd="duplicate"]')
            page.wait_for_timeout(300)
            check("⧉ 복제 → 클립 +1", state(page)["clips"] == 4, str(state(page)["clips"]))
            page.click("#btnUndo")
            page.wait_for_timeout(300)

            page.evaluate("SE.ui.select('clip', window.__shorts.project.clips[0].id)")
            page.click('[data-cmd="filter"]')
            page.wait_for_timeout(350)
            page.click('[data-preset="mono"]')
            page.wait_for_timeout(350)
            filt = page.evaluate("window.__shorts.project.clips[0].filter")
            check("색감 프리셋(흑백) 적용", filt["preset"] == "mono" and filt["saturation"] == 0, str(filt))
            page.evaluate("window.__shorts.player.seek(1)")
            page.wait_for_timeout(300)
            px = page.evaluate("""() => {
              const c = document.getElementById('preview');
              const d = c.getContext('2d').getImageData(Math.round(c.width*0.5), Math.round(c.height*0.25), 1, 1).data;
              return [d[0], d[1], d[2]];
            }""")
            check("프리뷰에 색감 반영(무채색)", abs(px[0] - px[1]) < 6 and abs(px[1] - px[2]) < 6, str(px))
            page.click('[data-preset="vivid"]')
            page.wait_for_timeout(350)
            filt2 = page.evaluate("window.__shorts.project.clips[0].filter")
            check("색감 프리셋(선명) 전환", filt2["saturation"] > 1.2, str(filt2))
            page.evaluate("SE.ui.closeSheet()")

            # ---------------------------------------------------------- 7
            print("\n[7] BGM 파형 · 이동/트림")
            page.set_input_files("#fileBgm", BGM)
            page.wait_for_function("!!window.__shorts.project.bgm.mediaId", timeout=20000)
            page.wait_for_function(
                "(() => { const b = window.__shorts.project.bgm; const it = SE.library.get(b.mediaId); return it && it.peaks && it.peaks.length > 0; })()",
                timeout=25000)
            page.wait_for_timeout(600)
            wave = page.evaluate("""() => {
              const cv = document.querySelector('.audio-block canvas');
              if (!cv) return {found: false};
              const ctx = cv.getContext('2d');
              const d = ctx.getImageData(0, 0, cv.width, cv.height);
              let n = 0; for (let i = 3; i < d.data.length; i += 4) if (d.data[i] > 0) n++;
              return {found: true, w: cv.width, h: cv.height, painted: n};
            }""")
            check("오디오 트랙 파형 Canvas 렌더", wave.get("found") and wave.get("painted", 0) > 20, str(wave))
            abox = page.locator(".audio-block").bounding_box()
            before_start = page.evaluate("window.__shorts.project.bgm.trackStart")
            drag(page, abox, 60)
            after_start = page.evaluate("window.__shorts.project.bgm.trackStart")
            check("BGM 블록 드래그 이동", after_start > before_start + 0.4, f"{before_start} → {after_start}")
            page.evaluate("SE.ui.select('bgm','bgm')")
            page.wait_for_timeout(200)
            hb = page.locator(".audio-block .h.r").bounding_box()
            before_end = page.evaluate("window.__shorts.project.bgm.trimEnd")
            drag(page, hb, -50)
            after_end = page.evaluate("window.__shorts.project.bgm.trimEnd")
            check("BGM 오른쪽 핸들 트림", after_end < before_end - 0.2, f"{before_end} → {after_end}")
            shot(page, "04-BGM-파형.png")

            # ---------------------------------------------------------- 8
            print("\n[8] 클립 전환 · 비율")
            page.click(".tr-btn")
            page.wait_for_timeout(350)
            check("전환 시트 열림", "전환" in (page.locator("#sheetTitle").text_content() or ""))
            page.click('[data-tt="dissolve"]')
            page.wait_for_timeout(350)
            tr = page.evaluate("window.__shorts.project.clips[0].transition")
            check("디졸브 전환 설정", tr["type"] == "dissolve" and tr["duration"] > 0, str(tr))
            page.evaluate("SE.ui.closeSheet()")
            page.evaluate("window.__shorts.player.seek(5.65); window.__shorts.player.play()")
            page.wait_for_timeout(180)
            both = page.evaluate("""() => {
              const p = window.__shorts.project, t = window.__shorts.player.currentTime();
              const map = SE.state.mapOutputTime(p, t);
              const a = map.clip && SE.library.get(map.clip.mediaId);
              const nc = map.transition && map.transition.nextClip;
              const b = nc && SE.library.get(nc.mediaId);
              return {t: +t.toFixed(2), tr: map.transition && map.transition.type,
                      prog: map.transition && +map.transition.progress.toFixed(2),
                      aPlaying: !!(a && a.video && !a.video.paused),
                      bKind: nc && nc.kind,
                      bPlaying: !!(b && b.video && !b.video.paused),
                      bReady: !!(b && (b.video || b.image))};
            }""")
            page.evaluate("window.__shorts.player.pause()")
            b_ok = both["bPlaying"] if both.get("bKind") != "image" else both.get("bReady")
            check("전환 구간에서 두 클립이 함께 준비·재생",
                  both["tr"] == "dissolve" and 0 < both["prog"] < 1 and both["aPlaying"] and b_ok,
                  str(both))

            # 영상 → 영상 전환: 두 <video> 가 동시에 재생된다
            page.evaluate("window.__shorts.player.seek(3); SE.ui.splitAtPlayhead()")
            page.wait_for_timeout(300)
            page.evaluate("""() => {
              SE.history.before('전환');
              const p = window.__shorts.project;
              p.clips[0].transition = { type: 'dissolve', duration: 0.4 };
              SE.ui.commit();
            }""")
            page.evaluate("window.__shorts.player.seek(2.75); window.__shorts.player.play()")
            page.wait_for_timeout(160)
            both2 = page.evaluate("""() => {
              const p = window.__shorts.project, t = window.__shorts.player.currentTime();
              const map = SE.state.mapOutputTime(p, t);
              const a = map.clip && SE.library.get(map.clip.mediaId);
              const b = map.transition && SE.library.get(map.transition.nextClip.mediaId);
              return {t: +t.toFixed(2), tr: map.transition && map.transition.type,
                      a: !!(a && a.video && !a.video.paused),
                      b: !!(b && b.video && !b.video.paused),
                      prog: map.transition && +map.transition.progress.toFixed(2)};
            }""")
            page.evaluate("window.__shorts.player.pause()")
            check("영상→영상 전환 두 클립 동시 재생",
                  both2["tr"] == "dissolve" and both2["a"] and both2["b"], str(both2))
            page.click("#btnUndo")
            page.wait_for_timeout(200)
            page.click("#btnUndo")
            page.wait_for_timeout(250)
            check("전환 테스트 되돌리기(클립 3개)", state(page)["clips"] == 3, str(state(page)["clips"]))
            for aid, size in (("4:5", (1080, 1350)), ("1:1", (1080, 1080)), ("16:9", (1920, 1080)), ("9:16", (1080, 1920))):
                page.click(f'[data-aspect="{aid}"]')
                page.wait_for_timeout(250)
                st = state(page)
                check(f"비율 {aid} → {size[0]}×{size[1]}", st["aspect"] == aid and st["out"] == list(size), str(st["out"]))
            ov = no_overflow(page)
            check("16:9/9:16 전환 후에도 넘침 없음", ov["sw"] <= ov["iw"] + 1 and ov["sh"] <= ov["ih"] + 1, str(ov))
            page.click("#safeZone")
            page.wait_for_timeout(200)
            page.click("#safeZone")

            # ---------------------------------------------------------- 9
            print("\n[9] project.json 저장 → 다시 불러오기")
            page.click("#btnExport")
            page.wait_for_timeout(300)
            with page.expect_download(timeout=15000) as dl:
                page.click("#btnSaveJson")
            saved = dl.value.path()
            copy_path = os.path.join(OUT_DIR, "exported-project.json")
            shutil.copyfile(saved, copy_path)
            pj = json.load(open(copy_path, encoding="utf-8"))
            check("project.json 저장", pj.get("version") == 2 and len(pj.get("clips", [])) == 3, str(len(pj.get("clips", []))))
            check("자유 좌표 자막 저장", all("x" in s and "y" in s for s in pj.get("subtitles", [])))
            check("색감·전환·BGM 저장",
                  pj["clips"][0]["filter"]["preset"] == "vivid" and pj["clips"][0]["transition"]["type"] == "dissolve"
                  and pj["bgm"]["mediaId"] != "")
            page.evaluate("SE.ui.closeSheet()")
            page.evaluate("async () => { await SE.ui.clearSavedState(); }")
            page.wait_for_timeout(300)
            check("초기화 후 클립 0", state(page)["clips"] == 0)
            page.set_input_files("#fileProject", copy_path)
            page.wait_for_timeout(900)
            st = state(page)
            check("프로젝트 다시 불러오기", st["clips"] == 3 and abs(st["durations"][0] - 6) < 0.3, str(st["durations"]))
            check("불러온 프로젝트 자막 유지", st["subs"] == 1)
            # 미디어가 없는 상태 → 파일 선택으로 연결
            page.wait_for_timeout(500)
            if state(page)["media"].count(False) > 0:
                page.set_input_files("#fileMedia", [CLIP_L])
                page.wait_for_timeout(1500)
                check("빈 클립에 원본 연결", all(state(page)["media"][:1]))

            # ---------------------------------------------------------- 10
            print("\n[10] FFmpeg 렌더 — 병렬 청크 업로드 · 캐시 히트")
            page.evaluate("async () => { await SE.ui.clearSavedState(); }")
            page.evaluate("""async () => {
              try { await SE.storage.clearAll(); } catch (e) {}
            }""")
            page.wait_for_timeout(300)
            page.evaluate("SE.exporters.uploadConfig.chunkSize = 400 * 1024")
            page.set_input_files("#fileMedia", [CLIP_L, PHOTO, CLIP_P])
            page.wait_for_function("window.__shorts.project.clips.length === 3", timeout=30000)
            page.wait_for_timeout(1200)
            page.set_input_files("#fileBgm", BGM)
            page.wait_for_function("!!window.__shorts.project.bgm.mediaId", timeout=20000)
            page.wait_for_timeout(800)
            page.evaluate("window.__shorts.project.clips[0].transition = {type:'dissolve',duration:0.4}")
            page.evaluate("window.__shorts.project.clips[1].transition = {type:'wipeleft',duration:0.3}")
            page.evaluate("window.__shorts.project.clips[0].filter = {preset:'cinema',brightness:-0.03,contrast:1.16,saturation:0.9}")
            page.evaluate("""() => {
              const p = window.__shorts.project;
              p.subtitles.push({id:'sx', start:0.5, end:3.5, text:'자유 위치 자막', x:0.35, y:0.22,
                fontSize:66, color:'#FFFFFF', bold:true, background:'box', bgColor:'#000000', bgOpacity:0.5});
              SE.ui.commit();
            }""")
            stats0 = http_json(engine + "/upload/stats")["stats"]
            page.evaluate("window.__shorts.project.output.preset = 'veryfast'; window.__shorts.project.output.crf = 23")
            page.click("#btnExport")
            page.wait_for_timeout(300)
            t0 = time.time()
            render1 = render_and_save(page, os.path.join(OUT_DIR, "e2e-render-1.mp4"))
            if not render1:
                check("FFmpeg 렌더 다운로드", False,
                      page.evaluate("(document.getElementById('renderModalStatus')||{}).textContent || ''"))
            page.wait_for_timeout(600)
            up = page.evaluate("SE.exporters.lastUpload()")
            check("청크 병렬 업로드 실행", up["parts"] >= 6, str(up))
            check("첫 렌더는 업로드 발생", up["bytes"] > 0 and up["cached"] == 0, str(up))
            stats1 = http_json(engine + "/upload/stats")["stats"]
            check("서버가 청크를 받아 캐시 등록", stats1["cachedFiles"] >= 3, str(stats1))
            pr = probe_video(render1) if render1 else {"width": 0, "height": 0, "duration": 0, "audio": False}
            check("렌더 MP4 해상도 1080×1920", pr["width"] == 1080 and pr["height"] == 1920,
                  f"{pr['width']}x{pr['height']}")
            total = page.evaluate("SE.state.duration(window.__shorts.project)")
            check("렌더 길이가 타임라인과 일치", abs(pr["duration"] - total) < 0.7, f"{pr['duration']}s vs {total:.2f}s")
            check("렌더에 오디오 포함", pr["audio"])

            # 두 번째 렌더 → 캐시 히트로 업로드 0
            page.evaluate("SE.ui.closeSheet()")
            page.wait_for_timeout(200)
            page.click("#btnExport")
            page.wait_for_timeout(300)
            render_and_save(page, os.path.join(OUT_DIR, "e2e-render-2.mp4"))
            page.wait_for_timeout(600)
            up2 = page.evaluate("SE.exporters.lastUpload()")
            stats2 = http_json(engine + "/upload/stats")["stats"]
            check("캐시 히트: 미디어 재전송 스킵", up2["cached"] >= 3 and up2["bytes"] == 0, str(up2))
            check("캐시 히트: 서버 업로드 증가 없음", stats2["uploads"] == stats1["uploads"],
                  f"{stats1['uploads']} → {stats2['uploads']}")
            check("캐시 히트 카운트 증가", stats2["hits"] > stats1["hits"], f"{stats1['hits']} → {stats2['hits']}")
            check("렌더 시간 기록", up2["ms"] > 0, f"{up2['ms']}ms")

            # ---------------------------------------------------------- 11
            print("\n[11] 새로고침 IndexedDB 복원")
            before = state(page)
            page.reload(wait_until="load")
            wait_ready(page)
            page.wait_for_timeout(1500)
            after = state(page)
            check("클립 복원", after["clips"] == before["clips"] == 3, str(after["clips"]))
            check("미디어 복원", all(after["media"]), str(after["media"]))
            check("자막·BGM·색감 복원",
                  after["subs"] == 1 and after["bgm"]["mediaId"] != ""
                  and page.evaluate("window.__shorts.project.clips[0].filter.preset") == "cinema")
            check("전환 복원", page.evaluate("window.__shorts.project.clips[0].transition.type") == "dissolve")
            shot(page, "05-복원-타임라인.png")

            # ---------------------------------------------------------- 12
            print("\n[12] v1(segments) 프로젝트 호환")
            page.evaluate("async () => { await SE.ui.clearSavedState(); }")
            page.wait_for_timeout(400)
            page.set_input_files("#fileProject", SAMPLE_V1)
            page.wait_for_timeout(900)
            st = state(page)
            check("v1 segments → 클립 변환", st["clips"] == 2, str(st["clips"]))
            check("v1 자막 좌표 변환", page.evaluate("window.__shorts.project.subtitles.every(s => typeof s.x === 'number')"))
            page.wait_for_timeout(600)
            if state(page)["media"].count(False):
                page.set_input_files("#fileMedia", [CLIP_L])
                page.wait_for_timeout(1800)
            check("v1 프로젝트에 원본 연결", all(state(page)["media"]), str(state(page)["media"]))

            # ---------------------------------------------------------- 13
            print("\n[13] 모바일 390×844")
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(700)
            ov = no_overflow(page)
            check("모바일 넘침 없음", ov["sw"] <= ov["iw"] + 1 and ov["sh"] <= ov["ih"] + 1, str(ov))
            geo = page.evaluate("""() => {
              const r = (id) => document.getElementById(id).getBoundingClientRect().toJSON();
              return {top: r('stage'), dock: r('dock'), ctx: r('contextBar'), tbl: r('tlContent'), toolbar: document.querySelectorAll('.ctx-btn').length};
            }""")
            check("모바일 툴바 11개", geo["toolbar"] == 11)
            check("모바일: 툴바가 화면 안", geo["ctx"]["bottom"] <= 844.5, str(geo["ctx"]["bottom"]))
            check("모바일: 타임라인 3트랙 표시", geo["tbl"]["height"] > 100, str(geo["tbl"]["height"]))
            check("모바일: 프리뷰 확보", geo["top"]["height"] > 300, str(geo["top"]["height"]))
            page.evaluate("SE.ui.addSubtitleAtPlayhead()")
            page.wait_for_timeout(500)
            page.evaluate("SE.ui.closeSheet()")
            shot(page, "06-모바일-레이아웃.png")

            # 단/색감 시트도 화면 안에
            page.click('[data-cmd="filter"]')
            page.wait_for_timeout(400)
            sb = page.locator("#sheet").bounding_box()
            check("모바일 시트가 화면 안", sb["y"] >= -1 and sb["y"] + sb["height"] <= 845, str(sb))
            shot(page, "07-모바일-색감시트.png")
            page.evaluate("SE.ui.closeSheet()")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(400)

            # ---------------------------------------------------------- 14
            print("\n[14] PWA · 엔진 설정")
            manifest = page.evaluate("fetch('manifest.webmanifest').then(r=>r.json())")
            check("PWA 매니페스트", manifest.get("name") and manifest.get("display") == "standalone")
            sw_ok = page.evaluate("navigator.serviceWorker.ready.then(r=>!!r.active).catch(()=>false)")
            check("서비스 워커 등록", bool(sw_ok))
            icons = page.evaluate("Promise.all(['icons/icon-192.png','icons/icon-512.png','icons/icon-maskable-512.png'].map(u=>fetch(u).then(r=>r.ok)))")
            check("PWA 아이콘 3종", all(icons))

            app_res = page.request.get(engine + "/app/")
            app_html = app_res.text()
            check("엔진이 편집기를 /app/ 으로 서빙", app_res.ok and "XynxWebEditor" in app_html and "contextBar" in app_html,
                  str(app_res.status))
            js_res = page.request.get(engine + "/app/js/timeline.js")
            check("/app/ 정적 파일", js_res.ok and "TimelineView" in js_res.text(), str(js_res.status))

            page.goto(base + "?engine=" + urllib.parse.quote(engine), wait_until="load")
            wait_ready(page)
            page.wait_for_timeout(900)
            check("?engine= 저장", page.evaluate("localStorage.getItem('xynx_engine_url')") == engine)
            check("?engine= 주소창 정리", "engine=" not in page.url, page.url)
            page.evaluate("SE.ui.openEngineSettings()")
            page.wait_for_timeout(600)
            check("엔진 설정 팝오버", page.locator("#enginePopover").is_visible())
            page.click("#btnEngineClose")
            page.wait_for_timeout(300)

            check("엔진 연결(배지 OK)", page.evaluate("window.__shorts.engine.ok === true"))

            print("\n[15] 브라우저 내보내기(MediaRecorder)")
            if not args.skip_browser_export:
                page.evaluate("SE.ui.closeSheet()")
                page.click("#btnExport")
                page.wait_for_timeout(300)
                try:
                    with page.expect_download(timeout=120000) as dl3:
                        page.click("#btnDoBrowser")
                    bpath = dl3.value.path()
                    bcopy = os.path.join(OUT_DIR, "browser-export.mp4")
                    shutil.copyfile(bpath, bcopy)
                    pr = probe_video(bcopy)
                    check("브라우저 내보내기 파일", pr["video"] and pr["duration"] > 1, f"{pr['width']}x{pr['height']} {pr['duration']}s")
                except Exception as exc:  # noqa: BLE001
                    check("브라우저 내보내기 파일", False, str(exc)[:160])
                page.evaluate("SE.ui.closeSheet()")

            # ---------------------------------------------------------- errors
            print("\n[16] 콘솔 오류")
            real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
            check("콘솔 오류 0", not real, "; ".join(real[:3]))

            shot(page, "08-데스크톱-최종.png")
            ctx.close()
            browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()
        server_log.close()
        static.shutdown()
        if not args.keep:
            shutil.rmtree(cache_dir, ignore_errors=True)

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        print("실패 항목:")
        for f in FAIL:
            print("  -", f)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
