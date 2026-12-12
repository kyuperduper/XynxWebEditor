#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor E2E — 실제 Chromium(Playwright) 으로 웹 편집기 + FFmpeg 엔진 검증

검증 항목
  1.  한 화면(100dvh) 레이아웃 — 데스크톱/모바일 가로·세로 넘침 없음
  2.  멀티 클립 추가(영상 2 + 사진 1) · 필름스트립 · 클립 블록/전환 버튼
  2b. 미디어 임포트 로딩 바 — 파일명·용량·단계(읽기→썸네일 n/6→파형→저장)·%
      · 손상 파일에서도 오류 표시 후 반드시 정리(try/finally)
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
 13.  모바일 390×844 레이아웃 · 컨텍스트 툴바 12개
 14.  PWA(manifest·sw·아이콘) · ?engine= · 엔진 설정 팝오버
 15.  1차 확장 — SFX 12종·비주얼 이펙트·크로마키·PIP·키프레임·자막 애니메이션·
      속도 커브·프리즈 프레임·역재생·오디오 페이드·자석 스냅·Ctrl+휠 줌·확장 FFmpeg 렌더
 16.  2차 AI 확장 — 클립/PIP 누끼 토글·배경 모드·브라우저 세그멘테이션 ·
      AI 자동 자막(언어 선택) · 엔진 미연결 안내 · 누끼 포함 FFmpeg 렌더
 17.  브라우저 내보내기(MediaRecorder)
 18.  iOS PWA 전체화면 — 아이폰(390×844) + safe-area 인셋(상단 59 · 하단 34 · 가로 47)
      시뮬레이션에서 상단바가 상태바를 비켜나는지, 화면이 위아래 빈 여백 없이 꽉 차는지
19.  콘솔 오류 0

사용:
  python3 tests/e2e_web.py [--skip-browser-export] [--keep]
필요: python3(3.8+ 문법), playwright(python) + chromium, ffmpeg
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
GREEN = os.path.join(MEDIA, "clip_green.mp4")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")
BROKEN = os.path.join(MEDIA, "broken_media.mp4")   # 임포트 오류 경로 검증용(재생 불가 파일)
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
    if not os.path.isfile(GREEN) or os.path.getsize(GREEN) < 5000:
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "color=c=0x00FF00:s=720x1280:r=30:d=3",
                        "-vf", "drawbox=x=260:y=200:w=200:h=200:color=red@1:t=fill",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", GREEN],
                       check=True, capture_output=True)
    subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                    "-i", "sine=frequency=330:sample_rate=48000:duration=6",
                    "-af", "volume=6,tremolo=f=2:d=0.85",
                    "-c:a", "aac", "-b:a", "128k", BGM], check=True, capture_output=True)
    if not os.path.isfile(BROKEN) or os.path.getsize(BROKEN) < 1000:
        with open(BROKEN, "wb") as f:
            f.write(b"XynxWebEditor broken media fixture - not a real mp4\n" * 200)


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
        page.click("#btnExportClose")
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
    server_env = dict(os.environ)
    server_env["XYNX_AI_MOCK"] = "1"   # AI 자막·누끼는 엔진 모킹으로 검증 (brief: 테스트는 모킹/환경 분기)
    server = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, "local", "server.py"),
         "--port", str(RENDER_PORT), "--cache-dir", cache_dir],
        env=server_env, stdout=server_log, stderr=subprocess.STDOUT)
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
    mobile_errors: list[str] = []
    try:
        with sync_playwright() as pw:
            # XYNX_CHROME 로 설치된 Chromium 경로를 지정할 수 있다 (CI·컨테이너)
            browser = pw.chromium.launch(executable_path=os.environ.get("XYNX_CHROME") or None,
                                         args=["--autoplay-policy=no-user-gesture-required",
                                               "--disable-dev-shm-usage"])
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
            # v38 — 분할 직후에만 나타나는 맥락 '삭제'(#btnSplitDelete)는 hidden 이라 세지 않는다
            check("컨텍스트 툴바 12개 (+ 분할 직후 보이는 삭제 1개)",
                  page.locator(".ctx-btn:visible").count() == 12,
                  str(page.locator(".ctx-btn:visible").count()))
            shot(page, "01-에디터-초기화면.png")

            # ---------------------------------------------------------- 2
            print("\n[2] 멀티 클립 추가 (영상 2 + 사진 1) — 임포트 로딩 바")
            page.set_input_files("#fileMedia", [CLIP_L, PHOTO, CLIP_P])
            page.wait_for_function("!document.getElementById('importBar').hidden", timeout=8000)
            ib = page.evaluate("""() => ({
              name: importBarName.textContent, size: importBarSize.textContent,
              pct: importBarPct.textContent, stage: importBarStage.textContent,
              count: importBarCount.textContent, width: importBarFill.style.width,
              ico: !!document.querySelector('#importBarKind svg'),
              spin: !!document.querySelector('#importBarState svg'),
              state: importBar.dataset.state, role: importBarTrack.getAttribute('role'),
            })""")
            check("임포트 로딩 바 표시", ib["state"] == "active" and ib["ico"] and ib["spin"], str(ib))
            check("로딩 바 파일명·용량", ib["name"] == "clip_landscape.mp4" and "MB" in ib["size"],
                  f"{ib['name']} · {ib['size']}")
            check("로딩 바 단계 라벨", "읽는 중" in ib["stage"] or "썸네일" in ib["stage"], ib["stage"])
            check("로딩 바 진행률·바 너비", re.fullmatch(r"\d+%", ib["pct"]) is not None
                  and ib["width"].endswith("%") and ib["role"] == "progressbar",
                  f"{ib['pct']} / {ib['width']}")
            check("로딩 바 파일 순서 표시", ib["count"].strip() == "1 / 3", ib["count"])
            try:
                page.wait_for_function(
                    "document.getElementById('importBarStage').textContent.includes('/6')", timeout=8000)
                check("썸네일 추출 단계(n/6)", True,
                      page.evaluate("importBarStage.textContent"))
            except Exception:  # noqa: BLE001
                check("썸네일 추출 단계(n/6)", False,
                      page.evaluate("importBarStage.textContent"))
            page.wait_for_function("window.__shorts.project.clips.length === 3", timeout=30000)
            page.wait_for_function("document.getElementById('importBar').hidden", timeout=30000)
            check("임포트 완료 후 로딩 바 사라짐", page.locator("#importBar").is_hidden())
            ilog = page.evaluate("SE.importProgress.log()")
            iseq = [e["stage"] for e in ilog]
            check("로딩 바 단계 순서 (읽기→썸네일→저장)",
                  "read" in iseq and "thumb" in iseq and "save" in iseq
                  and iseq.index("read") < iseq.index("thumb") < iseq.index("save"), str(iseq[:12]))
            frames = {e["detail"]["i"] for e in ilog
                      if e["stage"] == "thumb" and e.get("detail") and e["detail"].get("n") and e["detail"]["n"] == 6}
            check("필름스트립 6프레임 진행 표시", frames >= {1, 6}, str(sorted(frames)))
            ifiles = [e["name"] for e in ilog if e["stage"] == "file"]
            check("파일 3개 순차 진행", ifiles == ["clip_landscape.mp4", "photo_portrait.png", "clip_portrait.mp4"],
                  str(ifiles))
            ipcts = [e["pct"] for e in ilog if e["name"] == "clip_landscape.mp4" and e["stage"] in
                     ("read", "thumb", "save")]
            check("진행률 0→100% 단조 증가", ipcts == sorted(ipcts) and max(ipcts) == 100 and min(ipcts) > 0,
                  str(ipcts))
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
            # 첫 미디어가 가로 영상(clip_landscape) → 비율을 16:9 로 자동 선택한다
            check("첫 미디어(가로) → 16:9 자동 선택", st["aspect"] == "16:9"
                  and page.evaluate("[window.__shorts.project.output.width, window.__shorts.project.output.height]") == [1920, 1080],
                  str(st["aspect"]))
            page.click('[data-aspect="9:16"]')      # 이후 검증은 9:16 기준으로 되돌린다
            page.wait_for_timeout(500)
            shot(page, "02-멀티클립-타임라인.png")

            # ---------------------------------------------------------- 2b
            print("\n[2b] 손상 파일 — 오류에도 로딩 바 정리(try/finally)")
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.set_input_files("#fileMedia", BROKEN)
            page.wait_for_function("!document.getElementById('importBar').hidden", timeout=8000)
            page.wait_for_function("document.getElementById('importBar').dataset.state === 'error'", timeout=20000)
            ib_err = page.evaluate("""() => ({
              stage: importBarStage.textContent, state: importBar.dataset.state,
              close: !!document.querySelector('#importBarState svg use[href="#i-close"]'),
            })""")
            check("손상 파일: 로딩 바 오류 상태", ib_err["state"] == "error" and "가져오지 못했습니다" in ib_err["stage"],
                  str(ib_err))
            page.wait_for_function("document.getElementById('importBar').hidden", timeout=20000)
            check("손상 파일: 로딩 바 정리됨", page.locator("#importBar").is_hidden())
            check("손상 파일: 클립 수 그대로", state(page)["clips"] == 3, str(state(page)["clips"]))
            check("손상 파일: 오류 토스트", "열지 못했습니다" in page.locator("#toastWrap").inner_text(),
                  page.locator("#toastWrap").inner_text()[:100])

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
            print("\n[7] BGM 파형 · 이동/트림 — 오디오 임포트 로딩 바")
            page.set_input_files("#fileBgm", BGM)
            page.wait_for_function("!document.getElementById('importBar').hidden", timeout=8000)
            ib_bgm = page.evaluate("""() => ({
              name: importBarName.textContent, size: importBarSize.textContent,
              count: importBarCount.textContent, stage: importBarStage.textContent,
              glyph: (document.querySelector('#importBarKind use') || { getAttribute: () => '' }).getAttribute('href'),
            })""")
            check("BGM 로딩 바 파일명·용량·아이콘", ib_bgm["name"] == "bgm_loop.m4a"
                  and ib_bgm["glyph"] == "#i-music", str(ib_bgm))
            # 단계 문구는 빠르게 지나갈 수 있다 — 완료를 기다린 뒤 진행 기록(log)에서 'wave' 단계를 확인한다
            page.wait_for_function(
                "(() => { const b = window.__shorts.project.bgm; const it = b.mediaId && SE.library.get(b.mediaId); return !!(it && it.peaks && it.peaks.length > 0); })()",
                timeout=45000)
            ib_log = page.evaluate("SE.importProgress.log()")
            check("BGM 파형 분석 단계 표시", any(e.get("stage") == "wave" for e in ib_log),
                  str([e.get("stage") for e in ib_log][-6:]))
            page.wait_for_function("!!window.__shorts.project.bgm.mediaId", timeout=20000)
            page.wait_for_function("document.getElementById('importBar').hidden", timeout=20000)
            check("BGM 임포트 후 로딩 바 사라짐", page.locator("#importBar").is_hidden())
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
            page.evaluate("""() => {
              /* v62 — 전환은 경계 양쪽에 걸린다: 경계(outStart)에서 0.1초 앞으로 */
              const p = window.__shorts.project;
              const tl = SE.state.timeline(p);
              const b = tl.items[1] ? tl.items[1].outStart : 5;
              window.__shorts.player.seek(Math.max(0, b - 0.25));
              window.__shorts.player.play();
            }""")
            page.wait_for_timeout(180)
            # 보관함의 원본 <video> 가 아니라 재생 코드가 클립마다 만드는 요소
            # (SE.media.sourceFor(clip, 'clip'))를 관찰하고, 두 클립의 크로스페이드 게인도 확인한다.
            both = page.evaluate("""() => {
              const p = window.__shorts.project, t = window.__shorts.player.currentTime();
              const map = SE.state.mapOutputTime(p, t);
              const elFor = (c) => c && window.__shorts.player.getSource(c);
              const a = elFor(map.transition && map.transition.from.clip);
              const nc = map.transition && map.transition.nextClip;
              const b = nc ? elFor(nc) : null;
              const gains = Array.from(window.__shorts.player.gains(map).values());
              return {t: +t.toFixed(2), tr: map.transition && map.transition.type,
                      prog: map.transition && +map.transition.progress.toFixed(2),
                      aPlaying: !!(a && a.tagName === 'VIDEO' && !a.paused),
                      aTime: a && a.tagName === 'VIDEO' ? +a.currentTime.toFixed(2) : null,
                      bKind: nc && nc.kind,
                      bPlaying: !!(b && b.tagName === 'VIDEO' && !b.paused),
                      bReady: !!(b && (b.tagName === 'VIDEO' || b.tagName === 'IMG')),
                      crossfade: gains.filter((g) => g > 0.001 && g < 0.999).length,
                      gainCount: gains.length};
            }""")
            page.evaluate("window.__shorts.player.pause()")
            b_ok = both["bPlaying"] if both.get("bKind") != "image" else both.get("bReady")
            check("전환 구간에서 두 클립이 함께 준비·재생(클립별 요소·크로스페이드)",
                  both["tr"] == "dissolve" and 0 < both["prog"] < 1 and both["aPlaying"] and b_ok
                  and both["crossfade"] == 2,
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
            page.evaluate("window.__shorts.player.seek(2.9); window.__shorts.player.play()")
            page.wait_for_timeout(160)
            both2 = page.evaluate("""() => {
              const p = window.__shorts.project, t = window.__shorts.player.currentTime();
              const map = SE.state.mapOutputTime(p, t);
              const elFor = (c) => c && window.__shorts.player.getSource(c);
              const a = elFor(map.transition && map.transition.from.clip);
              const nb = map.transition && map.transition.nextClip;
              const b = nb ? elFor(nb) : null;
              const gains = Array.from(window.__shorts.player.gains(map).values());
              return {t: +t.toFixed(2), tr: map.transition && map.transition.type,
                      identity: !!(map.transition && map.transition.identity),
                      a: !!(a && a.tagName === 'VIDEO' && !a.paused),
                      b: !!(b && b.tagName === 'VIDEO' && !b.paused),
                      aTime: a && a.tagName === 'VIDEO' ? +a.currentTime.toFixed(2) : null,
                      bTime: b && b.tagName === 'VIDEO' ? +b.currentTime.toFixed(2) : null,
                      aSrc: a && a.tagName === 'VIDEO' ? (a.dataset.xynxSlot || '') : '',
                      bSrc: b && b.tagName === 'VIDEO' ? (b.dataset.xynxSlot || '') : '',
                      crossfade: gains.filter((g) => g > 0.001 && g < 0.999).length,
                      gainCount: gains.length,
                      prog: map.transition && +map.transition.progress.toFixed(2),
                      fromEl: map.transition && map.transition.fromElTime,
                      toEl: map.transition && map.transition.toElTime};
            }""")
            page.evaluate("window.__shorts.player.pause()")
            # v62 — 커팅한 경계(같은 원본·같은 구도)의 디졸브는 '같은 그림'이라 한 <video> 를 이어 쓰고
            #       두 요소를 섞지 않는다 (화면이 튀지 않고 길이도 그대로).
            check("커팅 경계 디졸브 — 같은 <video> 이어 쓰기(identity) · 소스 시각 동일",
                  both2["tr"] == "dissolve" and both2["identity"] and both2["a"]
                  and both2["aSrc"] == both2["bSrc"] and both2["crossfade"] == 0
                  and both2["fromEl"] is not None
                  and abs((both2["fromEl"] or 0) - (both2["toEl"] or 0)) < 0.02, str(both2))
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
            check("project.json 저장", pj.get("version") >= 2 and len(pj.get("clips", [])) == 3, str(len(pj.get("clips", []))))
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
                page.wait_for_function(
                    "window.__shorts.project.clips.every(c => !!SE.library.get(c.mediaId))", timeout=20000)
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
            page.click('[data-aspect="9:16"]')      # 첫 미디어 자동 비율(16:9) → 렌더 검증은 9:16 기준
            page.wait_for_timeout(400)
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
            rlog = page.evaluate("SE.importProgress.log()")
            rfiles = [e["name"] for e in rlog if e["stage"] == "file"]
            check("복원 시 임포트 로딩 바 단계 기록",
                  len(rfiles) >= 3 and any(e["stage"] == "thumb" for e in rlog), str(rfiles))
            check("복원 후 로딩 바 정리", page.locator("#importBar").is_hidden())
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
              return {top: r('stage'), dock: r('dock'), ctx: r('contextBar'), tbl: r('tlContent'), toolbar: document.querySelectorAll('.ctx-btn:not([hidden])').length};
            }""")
            check("모바일 툴바 12개", geo["toolbar"] == 12)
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

            # ---------------------------------------------------------- 15
            print("\n[15] 1차 확장 — SFX · 이펙트 · 크로마키 · PIP · 키프레임 · 자막 애니메이션 · 커브 · 프리즈")
            page.evaluate("async () => { await SE.ui.clearSavedState(); }")
            page.evaluate("""async () => { try { await SE.storage.clearAll(); } catch (e) {} }""")
            page.wait_for_timeout(300)
            page.set_input_files("#fileMedia", [CLIP_L, PHOTO, GREEN, CLIP_P])
            page.wait_for_function("window.__shorts.project.clips.length === 4", timeout=40000)
            page.wait_for_timeout(1500)
            check("확장: 클립 4개 준비", state(page)["clips"] == 4, str(state(page)["clips"]))
            page.click('[data-aspect="9:16"]')      # 첫 미디어 자동 비율(16:9) → 픽셀·렌더 검증은 9:16 기준
            page.wait_for_timeout(500)

            # --- SFX (효과음) ---
            page.evaluate("SE.ui.openSfxSheet(null)")
            page.wait_for_timeout(350)
            check("효과음 시트 12종", page.locator(".sfx-pick").count() == 12,
                  str(page.locator(".sfx-pick").count()))
            page.evaluate("window.__shorts.player.seek(1.0)")
            page.wait_for_timeout(150)
            page.click('[data-sfx="whoosh"]')
            page.wait_for_timeout(400)
            sfx0 = page.evaluate("window.__shorts.project.sfx[0]")
            check("효과음 블록 생성", page.evaluate("window.__shorts.project.sfx.length") == 1 and abs(sfx0["start"] - 1.0) < 0.2,
                  str(sfx0))
            check("효과음 타임라인 블록", page.locator('[data-block="sfx"]').count() == 1)
            page.evaluate("SE.ui.closeSheet()")
            page.wait_for_timeout(200)
            sb = page.locator('[data-block="sfx"]').bounding_box()
            before_start = page.evaluate("window.__shorts.project.sfx[0].start")
            drag(page, sb, 70)
            after_start = page.evaluate("window.__shorts.project.sfx[0].start")
            check("효과음 블록 드래그 이동", after_start > before_start + 0.3, f"{before_start} → {after_start}")
            page.evaluate("window.__shorts.player.seek(window.__shorts.project.sfx[0].start + 0.05)")
            page.evaluate("window.__shorts.player.play()")
            page.wait_for_timeout(320)
            live_sfx = page.evaluate("window.__shorts.sfx.playing.size")
            page.evaluate("window.__shorts.player.pause()")
            check("효과음이 재생 중 소리로 올라간다", live_sfx >= 1, str(live_sfx))
            # 블록 선택 → 삭제 → 다시 추가
            page.evaluate("SE.ui.select('sfx', window.__shorts.project.sfx[0].id)")
            page.wait_for_timeout(200)
            page.click('#btnCtxDelete')   # 맨 끝 '삭제' — 분할 직후의 맥락 삭제(#btnSplitDelete)와 구분
            page.wait_for_timeout(350)
            check("효과음 블록 삭제", page.evaluate("window.__shorts.project.sfx.length") == 0)
            page.evaluate("SE.ui.addSfx('pop', 1.0)")
            page.wait_for_timeout(300)
            check("효과음 다시 추가", page.evaluate("window.__shorts.project.sfx.length") == 1)

            # --- 비주얼 이펙트 ---
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              SE.ui.select('clip', c.id); SE.ui.openClipSheet(c.id);
            }""")
            page.wait_for_timeout(350)
            page.click('[data-visual="vignette"]')
            page.wait_for_timeout(450)
            check("비주얼 이펙트(비네트) 적용",
                  page.evaluate("window.__shorts.project.clips[0].visual.effect") == "vignette")
            page.evaluate("window.__shorts.player.seek(0.5)")
            page.wait_for_timeout(350)
            vpx = page.evaluate("""() => {
              const c = document.getElementById('preview');
              const g = c.getContext('2d');
              const at = (x, y) => { const d = g.getImageData(x, y, 1, 1).data; return (d[0]+d[1]+d[2])/3; };
              return {center: at(Math.round(c.width*0.5), Math.round(c.height*0.5)),
                      corner: at(8, 8)};
            }""")
            check("비네트 프리뷰: 모서리가 더 어둡다", vpx["corner"] + 6 < vpx["center"], str(vpx))
            for eff in ("blur", "glitch", "grain", "shake", "retro", "mirror"):
                page.click(f'[data-visual="{eff}"]')
                page.wait_for_timeout(180)
            check("비주얼 이펙트 6종 전환",
                  page.evaluate("window.__shorts.project.clips[0].visual.effect") == "mirror")
            page.click('[data-visual="none"]')
            page.wait_for_timeout(200)

            # --- 크로마키 (초록 클립) ---
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[2];
              SE.ui.select('clip', c.id); SE.ui.openClipSheet(c.id);
            }""")
            page.wait_for_timeout(350)
            page.click("#chromaOn")
            page.wait_for_timeout(450)
            check("크로마키 사용 설정",
                  page.evaluate("window.__shorts.project.clips[2].chroma.enabled") is True)
            green_start = page.evaluate("SE.state.clipStart(window.__shorts.project, window.__shorts.project.clips[2].id)")
            page.evaluate(f"window.__shorts.player.seek({green_start} + 0.6)")
            page.wait_for_timeout(450)
            cpx = page.evaluate("""() => {
              const c = document.getElementById('preview');
              const g = c.getContext('2d');
              const d = g.getImageData(Math.round(c.width*0.2), Math.round(c.height*0.2), 1, 1).data;
              return [d[0], d[1], d[2]];
            }""")
            check("크로마키 프리뷰: 초록이 검정으로", max(cpx) < 90, str(cpx))
            page.evaluate("SE.ui.closeSheet()")
            page.wait_for_timeout(200)

            # --- PIP 오버레이 ---
            page.set_input_files("#filePip", PHOTO)
            page.wait_for_function("window.__shorts.project.pips.length === 1", timeout=20000)
            page.wait_for_timeout(600)
            check("PIP 오버레이 추가", page.evaluate("window.__shorts.project.pips.length") == 1)
            check("PIP 타임라인 블록", page.locator('[data-block="pip"]').count() == 1)
            page.evaluate("SE.ui.closeSheet()")
            page.evaluate("SE.ui.select('pip', window.__shorts.project.pips[0].id)")
            page.wait_for_timeout(350)
            ph = page.locator('[data-block="pip"] .h.r').bounding_box()
            dur_before = page.evaluate("window.__shorts.project.pips[0].duration")
            drag(page, ph, -40)
            dur_after = page.evaluate("window.__shorts.project.pips[0].duration")
            check("PIP 타임라인 핸들 트림", dur_after < dur_before - 0.2, f"{dur_before} → {dur_after}")
            pip0 = page.evaluate("window.__shorts.project.pips[0]")
            page.evaluate("SE.ui.closeSheet(); window.__shorts.player.seek(window.__shorts.project.pips[0].start + 0.3)")
            page.wait_for_timeout(500)
            pv = page.evaluate("""() => {
              const p = window.__shorts.project.pips[0];
              const c = document.getElementById('preview');
              const d = c.getContext('2d').getImageData(Math.round(p.x*c.width), Math.round(p.y*c.height), 1, 1).data;
              return [d[0], d[1], d[2]];
            }""")
            check("PIP 프리뷰에 그려짐", sum(pv) > 30, str(pv))
            page.evaluate("SE.ui.select('pip', window.__shorts.project.pips[0].id)")
            page.wait_for_timeout(250)
            check("PIP 선택 박스", page.locator("#pvSel").is_visible())
            box = page.locator("#pvSel").bounding_box()
            px_before = page.evaluate("window.__shorts.project.pips[0].x")
            drag(page, box, -110, 60)
            px_after = page.evaluate("window.__shorts.project.pips[0].x")
            check("프리뷰에서 PIP 직접 드래그", abs(px_after - px_before) > 0.02, f"{px_before} → {px_after}")
            page.evaluate("SE.ui.openPipSheet(window.__shorts.project.pips[0].id)")
            page.wait_for_timeout(350)
            sc = page.evaluate("window.__shorts.project.pips[0].scale")
            page.evaluate("""() => {
              const el = document.getElementById('pipOpacity');
              el.value = '60'; el.dispatchEvent(new Event('input', {bubbles:true}));
              el.dispatchEvent(new Event('change', {bubbles:true}));
            }""")
            page.wait_for_timeout(300)
            check("PIP 투명도 조절", abs(page.evaluate("window.__shorts.project.pips[0].opacity") - 0.6) < 0.02,
                  str(page.evaluate("window.__shorts.project.pips[0].opacity")))
            check("PIP 크기 값 유지", isinstance(sc, (int, float)))
            page.evaluate("SE.ui.closeSheet()")

            # --- 키프레임 (클립): 첫 키프레임을 찍고, 다른 시각에서 휠 줌 → 새 키프레임 ---
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              SE.ui.select('clip', c.id);
              window.__shorts.player.seek(SE.state.clipStart(window.__shorts.project, c.id) + 0.1);
              SE.ui.addKeyframe(c);
            }""")
            page.wait_for_timeout(300)
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              window.__shorts.player.seek(SE.state.clipStart(window.__shorts.project, c.id) + 1.2);
            }""")
            page.wait_for_timeout(250)
            cb = page.locator("#preview").bounding_box()
            page.mouse.move(cb["x"] + cb["width"] / 2, cb["y"] + cb["height"] / 2)
            page.mouse.wheel(0, -320)
            page.wait_for_timeout(400)
            kf = page.evaluate("window.__shorts.project.clips[0].keyframes")
            check("키프레임 2개 기록", len(kf) == 2, str([round(k["t"], 2) for k in kf]))
            interp = page.evaluate("""() => {
              const kf = window.__shorts.project.clips[0].keyframes;
              const mid = (kf[0].t + kf[1].t) / 2;
              const v = SE.state.keyframeAt(kf, mid);
              return {z: v.scale, a: kf[0].scale, b: kf[1].scale};
            }""")
            check("키프레임 보간(중간값)", interp["a"] < interp["z"] < interp["b"], str(interp))

            # --- 자막 애니메이션 ---
            page.evaluate("window.__shorts.player.seek(2.0)")
            page.evaluate("SE.ui.addSubtitleAtPlayhead()")
            page.wait_for_timeout(400)
            page.click('[data-anim="pop"]')
            page.wait_for_timeout(350)
            check("자막 애니메이션(팝) 설정",
                  page.evaluate("window.__shorts.project.subtitles[0].anim") == "pop")
            anim = page.evaluate("""() => {
              const s = window.__shorts.project.subtitles[0];
              const a = SE.render.subtitleAnim(s, s.start + 0.02);
              const b = SE.render.subtitleAnim(s, s.start + 0.4);
              return {a: a.alpha, as: a.scale, bs: b.scale};
            }""")
            check("자막 팝 곡선(작게 시작 → 100%)", anim["as"] < anim["bs"], str(anim))
            page.evaluate("SE.ui.closeSheet()")

            # --- 속도 커브 ---
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              SE.ui.select('clip', c.id); SE.ui.openClipSheet(c.id);
            }""")
            page.wait_for_timeout(350)
            n_before = state(page)["clips"]
            page.click('[data-curve="accel"]')
            page.wait_for_timeout(500)
            n_after = state(page)["clips"]
            speeds = page.evaluate("window.__shorts.project.clips.slice(0,3).map(c=>c.speed)")
            check("속도 커브(가속): 클립 3조각", n_after == n_before + 2, f"{n_before} → {n_after}")
            check("속도 커브: 조각별 배속 다름", len(set(speeds)) == 3, str(speeds))
            page.evaluate("SE.ui.closeSheet()")
            page.evaluate("""() => { const c = window.__shorts.project.clips[0]; SE.ui.select('clip', c.id); SE.ui.setSpeedCurve(c, 'none'); }""")
            page.wait_for_timeout(400)
            check("속도 커브 해제 → 1조각", state(page)["clips"] == n_before, str(state(page)["clips"]))

            # --- 프리즈 프레임 ---
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              window.__shorts.player.seek(SE.state.clipStart(window.__shorts.project, c.id) + 0.8);
            }""")
            page.wait_for_timeout(300)
            n_before = state(page)["clips"]
            page.evaluate("SE.ui.freezeFrame()")
            page.wait_for_timeout(500)
            st = state(page)
            kinds = page.evaluate("window.__shorts.project.clips.map(c=>c.kind)")
            check("프리즈 프레임 삽입", st["clips"] == n_before + 1 and "freeze" in kinds, str(kinds))
            check("프리즈 클립은 1.5초", abs(state(page)["durations"][1] - 1.5) < 0.05,
                  str(state(page)["durations"][:3]))

            # --- 역재생 ---
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              SE.ui.select('clip', c.id); SE.ui.openClipSheet(c.id);
            }""")
            page.wait_for_timeout(350)
            page.click("#clipReverse")
            page.wait_for_timeout(350)
            check("역재생 토글", page.evaluate("window.__shorts.project.clips[0].reverse") is True)
            page.evaluate("window.__shorts.player.seek(0.2)")
            page.wait_for_timeout(300)
            page.click("#clipReverse")
            page.wait_for_timeout(300)
            page.evaluate("SE.ui.closeSheet()")

            # --- 오디오 페이드 ---
            page.evaluate("""() => {
              const c = window.__shorts.project.clips[0];
              c.fadeIn = 1.0; c.fadeOut = 0.5;
              SE.ui.commit();
            }""")
            page.wait_for_timeout(250)
            g0 = page.evaluate("""() => {
              const p = window.__shorts.player;
              return [...p.gains(p.map(0.05)).values()][0];
            }""")
            g1 = page.evaluate("""() => {
              const p = window.__shorts.player;
              return [...p.gains(p.map(1.0)).values()][0];
            }""")
            check("오디오 페이드 인(시작 0 → 1초 이후 커짐)", g0 < 0.2 and g1 > g0 + 0.3, f"{g0:.2f} → {g1:.2f}")

            # --- 자석 스냅 ---
            page.evaluate("window.__shorts.timeline.snap = true")
            snap_on = page.evaluate("window.__shorts.timeline.snapTime(2.03, null)")
            page.evaluate("window.__shorts.timeline.snap = false")
            snap_off = page.evaluate("window.__shorts.timeline.snapTime(2.03, null)")
            page.evaluate("window.__shorts.timeline.snap = true")
            check("자석 스냅: 경계로 붙는다", abs(snap_on - round(snap_on, 1)) < 1e-6 and abs(snap_on - 2.03) > 0.01,
                  f"on={snap_on} off={snap_off}")
            page.click("#btnSnap")
            page.wait_for_timeout(200)
            check("자석 스냅 토글 버튼", page.evaluate("window.__shorts.timeline.snap") is False)
            page.click("#btnSnap")
            page.wait_for_timeout(200)

            # --- 타임라인 Ctrl+휠 줌 ---
            zoom0 = page.evaluate("window.__shorts.timeline.zoom")
            tb = page.locator("#tlScroll").bounding_box()
            page.mouse.move(tb["x"] + tb["width"] / 2, tb["y"] + tb["height"] / 2)
            page.keyboard.down("Control")
            page.mouse.wheel(0, -240)
            page.keyboard.up("Control")
            page.wait_for_timeout(350)
            zoom1 = page.evaluate("window.__shorts.timeline.zoom")
            check("Ctrl+휠 타임라인 줌", zoom1 > zoom0 + 0.05, f"{zoom0} → {zoom1}")

            ov = no_overflow(page)
            check("확장 후 넘침 없음", ov["sw"] <= ov["iw"] + 1 and ov["sh"] <= ov["ih"] + 1, str(ov))
            shot(page, "09-1차확장-타임라인.png")

            # --- 확장 기능 FFmpeg 렌더 ---
            page.evaluate("SE.ui.closeSheet()")
            page.evaluate("window.__shorts.project.output.preset = 'veryfast'; window.__shorts.project.output.crf = 25")
            page.evaluate("""() => {
              const p = window.__shorts.project;
              p.sfx.push({id:'sx2', kind:'dingdong', name:'딩동', start:0.6, duration:0.85, volume:0.7});
              p.subtitles.push({id:'st2', start:0.4, end:3.2, text:'타이핑 자막', x:0.5, y:0.86,
                fontSize:60, color:'#FFE066', bold:true, background:'outline', bgColor:'#000000',
                bgOpacity:0.9, anim:'typewriter'});
              SE.ui.commit();
            }""")
            page.wait_for_timeout(300)
            page.click("#btnExport")
            page.wait_for_timeout(400)
            render_ext = render_and_save(page, os.path.join(OUT_DIR, "e2e-render-ext.mp4"), timeout=300000)
            if not render_ext:
                check("확장 기능 FFmpeg 렌더", False,
                      page.evaluate("(document.getElementById('renderModalStatus')||{}).textContent || ''"))
            else:
                up = page.evaluate("SE.exporters.lastUpload()")
                prx = probe_video(render_ext)
                totalx = page.evaluate("SE.state.duration(window.__shorts.project)")
                check("확장 기능 FFmpeg 렌더 파일", prx["video"] and prx["width"] == 1080 and prx["height"] == 1920,
                      f"{prx['width']}x{prx['height']} {prx['duration']}s")
                check("확장 렌더 길이 일치", abs(prx["duration"] - totalx) < 0.8, f"{prx['duration']} vs {totalx:.2f}")
                check("확장 렌더 오디오(효과음 포함)", prx["audio"])
                check("PIP 미디어도 업로드됨", up["files"] >= 5, str(up))
            page.evaluate("SE.ui.closeSheet()")

            # ---------------------------------------------------------- 16
            print("\n[16] 2차 AI 확장 — 누끼(클립·PIP) · AI 자동 자막")
            page.evaluate("async () => { await SE.ui.clearSavedState(); }")
            page.evaluate("""async () => { try { await SE.storage.clearAll(); } catch (e) {} }""")
            page.wait_for_timeout(300)
            page.set_input_files("#fileMedia", [CLIP_P])
            page.wait_for_function("window.__shorts.project.clips.length === 1", timeout=30000)
            page.wait_for_timeout(1200)
            page.evaluate("() => { const c = window.__shorts.project.clips[0]; SE.ui.select('clip', c.id); SE.ui.openClipSheet(c.id); }")
            page.wait_for_timeout(400)

            check("클립 시트에 AI 누끼 섹션", page.locator("#sec-bgremove").count() == 1)
            check("누끼 배경 모드 3종", page.locator("[data-bgmode]").count() == 3,
                  str(page.locator("[data-bgmode]").count()))
            page.click("#bgRemoveOn")
            page.wait_for_timeout(500)
            bg0 = page.evaluate("window.__shorts.project.clips[0].bgRemove")
            check("누끼 토글 → 프로젝트에 저장", bg0.get("enabled") is True, str(bg0))
            page.click('[data-bgmode="solid"]')
            page.wait_for_timeout(350)
            check("배경 모드(단색) 선택", page.evaluate("window.__shorts.project.clips[0].bgRemove.mode") == "solid")
            page.evaluate("""() => {
              const el = document.getElementById('bgRemoveColor');
              el.value = '#223344';
              el.dispatchEvent(new Event('input', {bubbles:true}));
              el.dispatchEvent(new Event('change', {bubbles:true}));
            }""")
            page.wait_for_timeout(300)
            check("누끼 배경색 지정", page.evaluate("window.__shorts.project.clips[0].bgRemove.color") == "#223344",
                  page.evaluate("window.__shorts.project.clips[0].bgRemove.color"))
            pg_errs0 = len(errors)
            page.wait_for_function("() => ['ready','unavailable'].includes(SE.segment.status())", timeout=30000)
            seg = page.evaluate("SE.segment.info()")
            if seg["ready"]:
                check("브라우저 AI 누끼 준비(MediaPipe)", seg["ready"] is True, seg["message"][:80])
                page.evaluate("document.getElementById('safeZone').checked = false")
                page.evaluate("() => { window.__shorts.player.seek(0.6); SE.ui.drawPreview(); }")
                page.wait_for_timeout(900)
                page.evaluate("() => { window.__shorts.player.seek(0.6); SE.ui.drawPreview(); }")
                page.wait_for_timeout(900)
                dbg = page.evaluate("SE.segment.debug()")
                check("누끼 마스크 생성", dbg["masks"] >= 1, str(dbg))
                pxc = page.evaluate("""() => {
                  const c = document.getElementById('preview');
                  const g = c.getContext('2d');
                  const d = g.getImageData(Math.round(c.width*0.03), Math.round(c.height*0.3), 1, 1).data;
                  return [d[0], d[1], d[2]];
                }""")
                near = all(abs(pxc[i] - v) < 60 for i, v in enumerate((0x22, 0x33, 0x44)))
                check("누끼 프리뷰: 배경이 지정 색으로", near, str(pxc))
            else:
                check("브라우저 AI 누끼 불가 시 안내(폴백)", "누끼" in seg["message"] or "오프라인" in seg["message"],
                      seg["message"][:120])
            check("누끼 상태 문구 표시", len(page.locator("#bgRemoveStatus").inner_text()) > 4)
            page.evaluate("document.getElementById('safeZone').checked = true; SE.ui.drawPreview();")
            page.evaluate("SE.ui.closeSheet()")
            page.wait_for_timeout(200)

            # --- PIP 시트 누끼 ---
            page.set_input_files("#filePip", PHOTO)
            page.wait_for_function("window.__shorts.project.pips.length === 1", timeout=20000)
            page.wait_for_timeout(500)
            page.evaluate("SE.ui.openPipSheet(window.__shorts.project.pips[0].id)")
            page.wait_for_timeout(400)
            check("PIP 시트에 AI 누끼 섹션", page.locator("#sec-pip-bgremove").count() == 1)
            page.click("#pipBgRemoveOn")
            page.wait_for_timeout(400)
            check("PIP 누끼 토글 저장", page.evaluate("window.__shorts.project.pips[0].bgRemove.enabled") is True)
            page.click('[data-pipbgmode="solid"]')
            page.wait_for_timeout(300)
            check("PIP 배경 모드", page.evaluate("window.__shorts.project.pips[0].bgRemove.mode") == "solid")
            page.evaluate("SE.ui.closeSheet()")

            # --- AI 자동 자막 ---
            page.evaluate("window.__shorts.player.seek(0.5)")
            page.evaluate("SE.ui.addSubtitleAtPlayhead()")
            page.wait_for_timeout(400)
            check("자막 시트에 AI 자동 자막", page.locator("#sec-ai-captions").count() == 1)
            check("자막 언어 3종", page.locator("[data-ailang]").count() == 3,
                  str(page.locator("[data-ailang]").count()))
            before_subs = page.evaluate("window.__shorts.project.subtitles.length")
            page.click('[data-ailang="ko"]')
            page.wait_for_timeout(250)
            page.click("#btnAiCaptions")
            page.wait_for_timeout(700)
            page.wait_for_function(
                f"window.__shorts.project.subtitles.length > {before_subs}", timeout=60000)
            subs_ai = page.evaluate("""() => window.__shorts.project.subtitles.map(s => ({t: s.text, a: s.anim, st: s.start}))""")
            added = [x for x in subs_ai if x["a"] == "pop"]
            check("AI 자동 자막 추가", len(added) >= 1, f"{len(added)}개 · {str(subs_ai[-1])[:80]}")
            st_ai = page.locator("#aiCaptionsStatus").inner_text()
            check("AI 자막 결과 문구", "자막" in st_ai, st_ai[:120])
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.wait_for_timeout(200)
            shot(page, "22-AI자동자막.png")

            # 엔진 미연결 시 안내
            page.evaluate("SE.exporters.setEngineBase('http://127.0.0.1:45999')")
            before_subs2 = page.evaluate("window.__shorts.project.subtitles.length")
            page.click("#btnAiCaptions")
            page.wait_for_timeout(1500)
            st_dead = page.locator("#aiCaptionsStatus").inner_text()
            check("엔진 미연결 안내", "엔진" in st_dead and page.evaluate("window.__shorts.project.subtitles.length") == before_subs2,
                  st_dead[:120])
            page.evaluate(f"SE.exporters.setEngineBase({engine!r})")
            page.wait_for_timeout(300)
            page.evaluate("SE.ui.openPipSheet(window.__shorts.project.pips[0].id, 'pip-bgremove')")
            page.wait_for_timeout(500)
            shot(page, "23-AI누끼-시트.png")
            page.evaluate("SE.ui.closeSheet()")

            # --- 누끼 포함 FFmpeg 렌더 (마스크 자동 생성) ---
            page.evaluate("window.__shorts.player.seek(0)")
            page.evaluate("window.__shorts.project.output.preset = 'veryfast'; window.__shorts.project.output.crf = 26")
            page.evaluate("() => { const c = window.__shorts.project.clips[0]; SE.ui.select('clip', c.id); SE.ui.openClipSheet(c.id, 'bgremove'); }")
            page.wait_for_timeout(600)
            shot(page, "24-AI누끼-클립시트.png")
            page.evaluate("SE.ui.closeSheet()")
            page.click("#btnExport")
            page.wait_for_timeout(400)
            render_ai = render_and_save(page, os.path.join(OUT_DIR, "e2e-render-ai.mp4"), timeout=300000)
            if not render_ai:
                check("누끼 FFmpeg 렌더", False,
                      page.evaluate("(document.getElementById('renderModalStatus')||{}).textContent || ''"))
            else:
                pr_ai = probe_video(render_ai)
                check("누끼 FFmpeg 렌더 파일", pr_ai["video"] and pr_ai["width"] == 1080, f"{pr_ai['width']}x{pr_ai['height']} {pr_ai['duration']}s")
                frame_png = os.path.join(OUT_DIR, "e2e-ai-frame.png")
                page.evaluate("SE.ui.closeSheet()")
                subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-ss", "1.0", "-i", render_ai,
                                "-frames:v", "1", frame_png], capture_output=True)
                if os.path.isfile(frame_png):
                    from PIL import Image
                    im = Image.open(frame_png).convert("RGB")
                    corner = im.getpixel((30, int(im.height * 0.1)))
                    check("누끼 렌더: 배경이 단색으로 대체", all(abs(corner[i] - v) < 40 for i, v in
                                                              enumerate((0x22, 0x33, 0x44))), str(corner))
            page.evaluate("SE.ui.closeSheet()")

            # ---------------------------------------------------------- 17
            print("\n[17] 브라우저 내보내기(MediaRecorder)")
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
                    page.click("#btnExportClose")
                    pr = probe_video(bcopy)
                    check("브라우저 내보내기 파일", pr["video"] and pr["duration"] > 1, f"{pr['width']}x{pr['height']} {pr['duration']}s")
                except Exception as exc:  # noqa: BLE001
                    check("브라우저 내보내기 파일", False, str(exc)[:160])
                page.evaluate("SE.ui.closeSheet()")

            # ---------------------------------------------------------- 18
            print("\n[18] iOS PWA 전체화면 — safe-area 인셋 상단 59 · 하단 34")
            mctx = browser.new_context(viewport={"width": 390, "height": 844},
                                       device_scale_factor=3, is_mobile=True, has_touch=True)
            mpage = mctx.new_page()
            mpage.on("console", lambda m: mobile_errors.append(m.text) if m.type == "error" else None)
            mpage.on("pageerror", lambda e: mobile_errors.append("pageerror: " + str(e)))
            mcdp = mctx.new_cdp_session(mpage)

            native_insets = {"ok": True}
            current_insets = {"top": 0, "bottom": 0, "left": 0, "right": 0}

            def css_insets():
                """CDP 메서드가 없는 Chromium 빌드용 — 앱 CSS 가 쓰는 :root 변수를 같은 값으로."""
                mpage.add_style_tag(content=(
                    f":root{{--sat:{current_insets['top']}px;--sab:{current_insets['bottom']}px;"
                    f"--sal:{current_insets['left']}px;--sar:{current_insets['right']}px}}"))

            def ios_insets(top=0, bottom=0, left=0, right=0):
                """아이폰 노치·홈 인디케이터의 env(safe-area-inset-*) 값을 재현한다."""
                current_insets.update({"top": top, "bottom": bottom, "left": left, "right": right})
                if native_insets["ok"]:
                    try:
                        mcdp.send("Emulation.setSafeAreaInsetsOverride",
                                  {"insets": {"top": top, "bottom": bottom, "left": left, "right": right}})
                        return
                    except Exception as exc:  # noqa: BLE001 — 이 빌드에 CDP 메서드가 없을 수 있다
                        native_insets["ok"] = False
                        print(f"  (CDP setSafeAreaInsetsOverride 없음 — CSS 변수 폴백: {str(exc)[:60]})")
                css_insets()

            ios_insets(top=59, bottom=34)
            mpage.goto(base, wait_until="load")
            if not native_insets["ok"]:
                css_insets()
            wait_ready(mpage)
            mpage.wait_for_timeout(600)
            ios = mpage.evaluate("""() => {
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
                logo: r('.brand .logo'), appMain: r('.app-main'), stage: r('#stage'), dock: r('#dock'),
                ctxBar: r('#contextBar'), mainPadBottom: main.paddingBottom,
                ctxPad: getComputedStyle(document.querySelector('#contextBar')).paddingBottom,
                ctxBtnBottom: (() => {
                  const btns = Array.from(document.querySelectorAll('#contextBar .ctx-btn'));
                  return btns.length ? Math.max(...btns.map((b) => b.getBoundingClientRect().bottom)) : null;
                })(),
                htmlBg: getComputedStyle(document.documentElement).backgroundColor,
                atStatus: (document.elementFromPoint(innerWidth / 2, 20) || {}).className || '',
              };
            }""")
            check("iOS 세로: 상단바가 상태바(59px)를 비켜남", ios["padTop"] == "59px", ios["padTop"])
            check("iOS 세로: 상단바 내용이 상태바 아래에서 시작",
                  ios["logo"]["top"] >= 59, f"logo.y={ios['logo']['top']:.1f}")
            check("iOS 세로: 상단바가 화면 맨 위 0px부터",
                  ios["topbar"]["top"] == 0, str(ios["topbar"]["top"]))
            check("iOS 세로: 상태바 뒤까지 상단바 배경", "topbar" in ios["atStatus"], ios["atStatus"])
            check("iOS 세로: 본문이 화면 전체 높이(빈 여백 없음)",
                  abs(ios["bodyH"] - ios["vh"]) <= 1 and ios["bodyTop"] == 0,
                  f"body={ios['bodyH']:.1f} / vh={ios['vh']}")
            check("iOS 세로: 넘침 없음",
                  ios["scrollH"] <= ios["vh"] + 1 and ios["scrollW"] <= ios["vw"] + 1,
                  f"{ios['scrollW']}x{ios['scrollH']} / {ios['vw']}x{ios['vh']}")
            check("iOS 세로: 하단까지 꽉 참", abs(ios["appMain"]["bottom"] - ios["vh"]) <= 1,
                  f"app-main.bottom={ios['appMain']['bottom']:.1f}")
            # 하단 안전영역은 .app-main 패딩이 아니라 하단 툴바(#contextBar)가 맡는다 —
            # 툴바 배경은 홈 인디케이터 뒤까지 채우고, 버튼은 34px 위에서 끝나야 한다.
            check("iOS 세로: 툴바가 홈 인디케이터(34px) 위",
                  abs(ios["ctxBar"]["bottom"] - ios["vh"]) <= 1 and ios["ctxPad"] == "34px"
                  and ios["ctxBtnBottom"] is not None and ios["ctxBtnBottom"] <= ios["vh"] - 34 + 1,
                  f"ctx.bottom={ios['ctxBar']['bottom']:.1f} · pad={ios['ctxPad']} · "
                  f"btn.bottom={ios['ctxBtnBottom']}")
            topbar_bg = mpage.evaluate("() => getComputedStyle(document.querySelector('.topbar')).backgroundColor")
            check("iOS 세로: 노치 자리 배경이 상단바 톤(검정 띠 없음)",
                  ios["htmlBg"] == topbar_bg, f"html={ios['htmlBg']} topbar={topbar_bg}")
            shot(mpage, "20-iOS-PWA-전체화면.png")

            # 가로 모드(노치 좌우 47px)
            ios_insets(top=0, bottom=21, left=47, right=47)
            mpage.set_viewport_size({"width": 844, "height": 390})
            mpage.wait_for_timeout(500)
            iosl = mpage.evaluate("""() => {
              const r = (sel) => { const el = document.querySelector(sel); return el ? el.getBoundingClientRect().toJSON() : null; };
              const cs = getComputedStyle(document.querySelector('.topbar'));
              return {padLeft: cs.paddingLeft, padRight: cs.paddingRight, logo: r('.brand .logo'),
                      ctxBar: r('#contextBar'), bodyH: document.body.getBoundingClientRect().height, vh: innerHeight};
            }""")
            check("iOS 가로: 상단바·툴바가 노치(좌우 47px)를 비켜남",
                  iosl["padLeft"] == "47px" and iosl["padRight"] == "47px"
                  and iosl["logo"]["left"] >= 47 and iosl["ctxBar"]["left"] >= 47,
                  f"pad={iosl['padLeft']}/{iosl['padRight']} logo.x={iosl['logo']['left']:.1f} ctx.x={iosl['ctxBar']['left']:.1f}")
            check("iOS 가로: 본문 높이 꽉 참", abs(iosl["bodyH"] - iosl["vh"]) <= 1,
                  f"body={iosl['bodyH']:.1f} / vh={iosl['vh']}")

            # 인셋 없는 일반 브라우저로 돌아와도 레이아웃이 그대로인지
            ios_insets()
            mpage.set_viewport_size({"width": 390, "height": 844})
            mpage.wait_for_timeout(400)
            plain = mpage.evaluate("""() => {
              const cs = getComputedStyle(document.querySelector('.topbar'));
              return {padTop: cs.paddingTop, bodyH: document.body.getBoundingClientRect().height,
                      vh: innerHeight, topbarH: document.querySelector('.topbar').getBoundingClientRect().height};
            }""")
            check("인셋 0: 상단바 기본 여백 복귀",
                  plain["padTop"] == "7px" and abs(plain["bodyH"] - plain["vh"]) <= 1,
                  f"pad={plain['padTop']} body={plain['bodyH']:.1f}/{plain['vh']}")

            # 문서용 스크린샷: 실제 편집 상태(클립+자막)를 안전 영역과 함께
            ios_insets(top=59, bottom=34)
            mpage.set_input_files("#fileMedia", [CLIP_P])
            mpage.wait_for_function("window.__shorts.project.clips.length === 1", timeout=30000)
            mpage.wait_for_timeout(1200)
            mpage.evaluate("window.__shorts.player.seek(0.6)")
            mpage.evaluate("SE.ui.addSubtitleAtPlayhead()")
            mpage.wait_for_timeout(500)
            mpage.evaluate("SE.ui.closeSheet()")
            mpage.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            mpage.wait_for_timeout(300)
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            mpage.screenshot(path=os.path.join(ROOT, "screenshots", "26-ios-pwa-fullscreen.png"))
            check("iOS PWA 콘솔 오류 0",
                  not [e for e in mobile_errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()],
                  "; ".join(mobile_errors[:3]))
            print("  ·", "screenshots/26-ios-pwa-fullscreen.png")
            mctx.close()
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(300)

            # ---------------------------------------------------------- 18b
            print("\n[18b] v3 자유 멀티트랙 — V2 레이어 · A2 오디오 · 트랙 상태")
            page.evaluate("SE.ui.closeSheet()")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(300)
            clear_all(page)
            page.set_input_files("#fileMedia", [CLIP_L, CLIP_P])
            page.wait_for_function("window.__shorts.project.clips.length === 2", timeout=40000)
            page.wait_for_timeout(700)

            base_tracks = page.evaluate("() => window.__shorts.project.tracks.map(t => [t.name, t.type, t.legacy])")
            check("v3 기본 트랙 V1·S1·A1·SFX",
                  base_tracks == [["V1", "video", "clips"], ["S1", "subtitle", "subtitles"],
                                  ["A1", "audio", "bgm"], ["SFX", "audio", "sfx"]],
                  str(base_tracks))
            check("트랙 헤더 M/S/눈/잠금 버튼", page.locator("#trackHeads .tbtn").count() >= 12,
                  str(page.locator("#trackHeads .tbtn").count()))
            check("트랙 헤더에 이름 표시", page.locator("#trackHeads .track-name").count() >= 4)

            page.click("#btnAddTrack")
            page.wait_for_timeout(200)
            menu_open = page.evaluate("!document.getElementById('addTrackMenu').hidden")
            check("+ 트랙 메뉴 열림", menu_open)
            page.click('[data-track-add="video"]')
            page.wait_for_timeout(500)
            v2 = page.evaluate("""() => {
              const t = window.__shorts.project.tracks.find(x => x.name === 'V2');
              return t ? {id: t.id, lanes: document.querySelectorAll('#tlLanes [data-track-id="' + t.id + '"]').length} : null;
            }""")
            check("V2 비디오 트랙 추가", bool(v2) and v2["lanes"] == 1, str(v2))

            # V1 첫 클립을 V2 레인으로 드래그
            clip0 = page.evaluate("() => ({id: window.__shorts.project.clips[0].id, dur: window.__shorts.project.clips[0].end - window.__shorts.project.clips[0].start})")
            cb = page.locator(".lane-video .clip-block").first.bounding_box()
            lane = page.locator(f"#tlLanes [data-track-id='{v2['id']}']").bounding_box()
            page.mouse.move(cb["x"] + cb["width"] / 2, cb["y"] + cb["height"] / 2)
            page.mouse.down()
            page.mouse.move(cb["x"] + cb["width"] / 2 + 24, lane["y"] + lane["height"] / 2, steps=14)
            page.mouse.up()
            page.wait_for_timeout(700)
            moved = page.evaluate("""() => {
              const p = window.__shorts.project;
              const t = p.tracks.find(x => x.name === 'V2');
              return {clips: p.clips.length, items: t.items.length,
                      tlStart: t.items[0] ? t.items[0].tlStart : null,
                      sel: window.__shorts.selection.kind};
            }""")
            check("V1 → V2 클립 드래그 이동", moved["clips"] == 1 and moved["items"] == 1 and moved["sel"] == "layer", str(moved))

            # 레이어 합성 픽셀 검증 — V2 숨기면 프레임이 달라진다
            page.evaluate("window.__shorts.player.seek(0.6); SE.ui.drawPreview()")
            page.wait_for_timeout(300)
            px_on = page.evaluate("""() => { const c = document.getElementById('preview'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
              let s = 0; for (let i = 0; i < d.length; i += 4 * 1009) s += d[i] + d[i + 1] + d[i + 2]; return s; }""")
            page.evaluate("""() => { const t = window.__shorts.project.tracks.find(x => x.name === 'V2'); SE.ui.toggleTrack(t.id, 'hidden'); }""")
            page.evaluate("SE.ui.drawPreview()")
            page.wait_for_timeout(300)
            px_off = page.evaluate("""() => { const c = document.getElementById('preview'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
              let s = 0; for (let i = 0; i < d.length; i += 4 * 1009) s += d[i] + d[i + 1] + d[i + 2]; return s; }""")
            check("V2 숨김 → 프리뷰에서 레이어 제외", px_on != px_off, f"{px_on} vs {px_off}")
            page.evaluate("""() => { const t = window.__shorts.project.tracks.find(x => x.name === 'V2'); SE.ui.toggleTrack(t.id, 'hidden'); }""")

            # 레이저 도구로 레이어 자르기
            layer = page.evaluate("() => { const t = window.__shorts.project.tracks.find(x => x.name === 'V2'); return {id: t.items[0].id, start: t.items[0].tlStart, dur: (t.items[0].end - t.items[0].start) / (t.items[0].speed || 1)}; }")
            page.evaluate("window.__shorts.timeline.setTool('razor')")
            page.wait_for_timeout(200)
            lb = page.locator(f'.layer-block[data-id="{layer["id"]}"]').bounding_box()
            if lb and layer["dur"] > 1:
                page.mouse.click(lb["x"] + lb["width"] * 0.55, lb["y"] + lb["height"] / 2)
                page.wait_for_timeout(500)
            razor_items = page.evaluate("() => window.__shorts.project.tracks.find(x => x.name === 'V2').items.length")
            check("레이저 도구로 V2 레이어 분할", razor_items == 2, str(razor_items))
            page.evaluate("window.__shorts.timeline.setTool('select')")

            # 잠금 — 잠긴 트랙은 드래그해도 그대로
            page.evaluate("""() => { const t = window.__shorts.project.tracks.find(x => x.name === 'V2'); if (!t.locked) SE.ui.toggleTrack(t.id, 'locked'); }""")
            page.wait_for_timeout(400)
            locked_before = page.evaluate("() => window.__shorts.project.tracks.find(x => x.name === 'V2').items.map(i => i.tlStart)")
            lb2 = page.locator(".layer-block").first.bounding_box()
            if lb2:
                page.mouse.move(lb2["x"] + lb2["width"] / 2, lb2["y"] + lb2["height"] / 2)
                page.mouse.down()
                page.mouse.move(lb2["x"] + lb2["width"] / 2 + 90, lb2["y"] + lb2["height"] / 2, steps=10)
                page.mouse.up()
                page.wait_for_timeout(400)
            locked_after = page.evaluate("() => window.__shorts.project.tracks.find(x => x.name === 'V2').items.map(i => i.tlStart)")
            check("잠긴 트랙은 이동 차단", locked_before == locked_after, f"{locked_before} → {locked_after}")
            page.evaluate("""() => { const t = window.__shorts.project.tracks.find(x => x.name === 'V2'); SE.ui.toggleTrack(t.id, 'locked'); }""")

            # 자유 오디오 트랙 A2 + 오디오 클립
            a2 = page.evaluate("() => { const t = SE.ui.addTrack('audio'); return t ? {id: t.id, name: t.name} : null; }")
            check("A2 오디오 트랙 추가", bool(a2) and a2["name"] == "A2", str(a2))
            page.evaluate("window.__shorts.player.seek(0)")
            page.evaluate(f"SE.ui.beginAddToTrack('{a2['id']}')")
            page.set_input_files("#fileAudioTrack", BGM)
            page.wait_for_function("window.__shorts.project.tracks.some(t => t.name === 'A2' && t.items.length === 1)", timeout=30000)
            page.wait_for_timeout(600)
            a2item = page.evaluate("""() => { const t = window.__shorts.project.tracks.find(x => x.name === 'A2');
              const it = t.items[0]; return {start: it.start, duration: it.duration, volume: it.volume, media: !!SE.library.get(it.mediaId)}; }""")
            check("A2 에 오디오 클립 배치", a2item["media"] and a2item["duration"] > 1, str(a2item))

            # 재생 중 WebAudio 믹싱 (오디오 요소가 실제로 재생)
            page.evaluate("window.__shorts.player.seek(0.2); window.__shorts.player.play()")
            page.wait_for_timeout(1100)
            mix = page.evaluate("""() => {
              const els = [...window.__shorts.mixer.els.values()].map(el => ({paused: el.paused, v: +el.volume.toFixed(2)}));
              return {playing: window.__shorts.player.playing, els};
            }""")
            page.evaluate("window.__shorts.player.pause()")
            check("오디오 트랙 실시간 믹싱", mix["playing"] and any(not e["paused"] and e["v"] > 0 for e in mix["els"]), str(mix))

            # 솔로 — A2 만 들린다
            solo = page.evaluate("""() => { const t = window.__shorts.project.tracks.find(x => x.name === 'A2');
              SE.ui.toggleTrack(t.id, 'solo'); window.__shorts.player.seek(0.4); window.__shorts.player.sync(true);
              const gains = [...window.__shorts.mixer.els.values()].map(el => +el.volume.toFixed(2));
              SE.ui.toggleTrack(t.id, 'solo'); return {solo: t.solo, gains}; }""")
            check("트랙 솔로 동작", solo["gains"] and max(solo["gains"]) > 0, str(solo))

            # 프로젝트 JSON 왕복 (tracks 보존)
            rt = page.evaluate("""() => {
              const j = SE.state.toJSON(window.__shorts.project);
              const back = SE.state.fromJSON(JSON.parse(JSON.stringify(j)));
              const v2b = back.tracks.find(t => t.name === 'V2');
              const a2b = back.tracks.find(t => t.name === 'A2');
              return {tracks: back.tracks.length, clips: back.clips.length,
                      v2: v2b ? v2b.items.length : -1, a2: a2b ? a2b.items.length : -1,
                      dur: +SE.state.duration(back).toFixed(2)};
            }""")
            check("project.json tracks 왕복 보존", rt["tracks"] >= 6 and rt["v2"] == 2 and rt["a2"] == 1, str(rt))

            # 데스크톱 멀티트랙 스크린샷
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.evaluate("window.__shorts.player.seek(0.6); SE.ui.drawPreview()")
            page.wait_for_timeout(500)
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "27-multitrack-desktop.png"))
            check("멀티트랙 데스크톱 스크린샷", os.path.isfile(os.path.join(ROOT, "screenshots", "27-multitrack-desktop.png")))
            print("  ·", "screenshots/27-multitrack-desktop.png")

            # FFmpeg 렌더 — V2 레이어 + A2 오디오 포함
            page.evaluate("window.__shorts.project.output.preset = 'veryfast'; window.__shorts.project.output.crf = 26")
            page.evaluate("SE.ui.closeSheet()")
            page.click("#btnExport")
            page.wait_for_timeout(400)
            mt_mp4 = render_and_save(page, os.path.join(OUT_DIR, "multitrack-render.mp4"))
            mt = probe_video(mt_mp4) if mt_mp4 else {"width": 0, "height": 0, "duration": 0}
            check("멀티트랙 FFmpeg 렌더", bool(mt_mp4) and mt["video"] and mt["duration"] > 1,
                  f"{mt['width']}x{mt['height']} {mt['duration']}s")
            page.evaluate("SE.ui.closeSheet()")

            # 모바일 390 멀티트랙 — 가로 넘침 0
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(700)
            mov = no_overflow(page)
            check("모바일 멀티트랙 넘침 없음", mov["sw"] <= mov["iw"] + 1 and mov["sh"] <= mov["ih"] + 1, str(mov))
            heads = page.evaluate("() => document.querySelectorAll('#trackHeads [data-track-id]').length")
            lanes = page.evaluate("() => document.querySelectorAll('#tlLanes [data-track-id]').length")
            check("모바일 트랙 헤더·레인 정렬", heads == lanes and heads >= 5, f"{heads}/{lanes}")
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.wait_for_timeout(300)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "28-multitrack-mobile.png"))
            check("멀티트랙 모바일 스크린샷", os.path.isfile(os.path.join(ROOT, "screenshots", "28-multitrack-mobile.png")))
            print("  ·", "screenshots/28-multitrack-mobile.png")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(400)

            # ---------------------------------------------------------- Suno
            print("\n[19] Suno MCP BGM")
            import base64 as _b64
            import io as _io
            import wave as _wave

            page.set_viewport_size({"width": 1440, "height": 900})
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.evaluate("SE.ui.closeSheet()")
            # v46 부터 '오디오' 버튼은 선택한 오디오 클립이 있으면 그 클립 시트를 연다.
            # 여기서는 BGM·Suno 가 있는 오디오 시트를 보는 검사라 선택을 먼저 푼다 (v57).
            page.evaluate("() => SE.ui.select(null, null)")
            page.wait_for_timeout(150)
            page.click('[data-cmd="audio"]')
            page.wait_for_timeout(500)
            audio_text = page.inner_text("#sheetBody")
            check("오디오 시트 — Suno 섹션", "AI 음악 (SUNO)" in audio_text or "Suno로 음악 만들기" in audio_text)
            check("오디오 시트 — Suno 버튼", page.locator("#btnSunoOpen").is_visible())
            page.click("#btnSunoOpen")
            page.wait_for_timeout(1600)
            check("Suno 시트 열림", page.inner_text("#sheetTitle").startswith("Suno"))
            check("Suno 연결 상태 배지", page.locator(".suno-status").count() == 1,
                  page.inner_text(".suno-status"))
            check("Suno 로그인 버튼", page.locator("#sunoLoginBtn").count() == 1)
            check("생성 전에는 생성 버튼 비활성", page.eval_on_selector("#sunoGenerateBtn", "el => el.disabled"))

            # 모의 Suno 응답 — 실제 크레딧을 쓰지 않는다 (window.fetch 만 가로챈다)
            wav = _io.BytesIO()
            with _wave.open(wav, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(16000)
                w.writeframes(b"\x00\x00" * 16000)      # 1초 무음
            wav_b64 = _b64.b64encode(wav.getvalue()).decode("ascii")
            page.evaluate("""(wavB64) => {
              const bin = atob(wavB64);
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              const real = window.fetch.bind(window);
              window.__sunoCalls = [];
              window.fetch = async (url, init) => {
                const u = String(url);
                const method = ((init && init.method) || 'GET').toUpperCase();
                if (u.indexOf('/suno/') < 0) return real(url, init);
                window.__sunoCalls.push(method + ' ' + u);
                const json = (obj) => new Response(JSON.stringify(obj), {
                  status: 200, headers: { 'Content-Type': 'application/json' } });
                if (u.indexOf('/suno/status') >= 0) {
                  return json({ ok: true, backend: 'engine', connected: true, expiresIn: 3300,
                    scope: 'api:v0 credits:spend offline_access', resource: 'https://api.suno.com/mcp',
                    clientId: 'dcr-mock…1234', hasRefreshToken: true });
                }
                if (u.indexOf('/suno/auth/start') >= 0) return json({ ok: true, authUrl: 'about:blank' });
                if (u.indexOf('/suno/audio') >= 0) {
                  return new Response(bytes, { status: 200, headers: { 'Content-Type': 'audio/wav' } });
                }
                if (u.indexOf('/suno/generate') >= 0 && method === 'POST') {
                  return json({ ok: true, ids: ['clip-1'], clips: [],
                    message: 'Suno 에서 곡을 만들고 있습니다.' });
                }
                if (u.indexOf('/suno/generate') >= 0) {
                  return json({ ok: true, done: true, tool: 'audio-wait', clips: [{
                    id: 'clip-1', title: 'Suno 테스트 트랙', status: 'complete', duration: 1.0,
                    audioUrl: 'https://cdn1.suno.ai/test.mp3', imageUrl: '' }] });
                }
                return json({ ok: true });
              };
            }""", wav_b64)
            page.evaluate("SE.suno.refreshStatus(true).then(() => SE.suno.renderSheet())")
            page.wait_for_timeout(900)
            check("로그인 상태 표시", "연결됨" in page.inner_text(".suno-status"), page.inner_text(".suno-status"))
            check("연결 후 생성 버튼 활성", not page.eval_on_selector("#sunoGenerateBtn", "el => el.disabled"))

            # A1(BGM) 자동 삽입
            page.fill("#sunoPrompt", "새벽 도시를 걷는 듯한 몽환적인 신스팝")
            page.click('[data-genre="신스팝"]')
            page.click("#sunoGenerateBtn")
            page.wait_for_function("() => { const p = window.__shorts.project; return !!(p.bgm && p.bgm.mediaId); }",
                                   timeout=25000)
            page.wait_for_timeout(700)
            bgm = page.evaluate("""() => {
              const p = window.__shorts.project, b = p.bgm;
              const item = SE.library.get(b.mediaId);
              return { name: b.name, mediaId: b.mediaId, dur: b.duration, trackStart: b.trackStart,
                       inLib: !!item, peaks: item && item.peaks ? item.peaks.length : 0,
                       kind: item && item.kind };
            }""")
            check("Suno 곡 → A1 BGM 삽입", bgm["name"].startswith("Suno 테스트") and bgm["mediaId"], str(bgm)[:140])
            check("보관함(IndexedDB)에 오디오 등록", bgm["inLib"] and bgm["kind"] == "audio")
            check("파형(peaks) 생성", bgm["peaks"] > 0, str(bgm["peaks"]))
            media_ids = page.evaluate("async () => (await SE.storage.listMedia()).map(m => m.id)")
            check("IndexedDB media 저장", bgm["mediaId"] in media_ids, f'{len(media_ids)}개')
            calls = page.evaluate("window.__sunoCalls.slice()")
            check("Suno API 호출 순서(generate → poll → audio)",
                  any(c.startswith("POST") and "/suno/generate" in c for c in calls)
                  and any("/suno/generate?ids=" in c for c in calls)
                  and any("/suno/audio?url=" in c for c in calls), str(calls[:6]))
            check("진행 표시 — 완료 문구", "A1" in page.inner_text("#sunoPhase"), page.inner_text("#sunoPhase"))

            # A2(자유 오디오 트랙) 자동 삽입
            page.click('[data-target="A2"]')
            page.click("#sunoGenerateBtn")
            page.wait_for_function("""() => {
              const p = window.__shorts.project;
              return !SE.suno.state.busy
                && p.tracks.some(t => t.type === 'audio' && !t.legacy && (t.items || []).length > 0);
            }""", timeout=30000)
            page.wait_for_timeout(900)
            check("생성 완료 문구", "완성" in page.inner_text("#sunoPhase"), page.inner_text("#sunoPhase"))
            a2 = page.evaluate("""() => {
              const p = window.__shorts.project;
              const tr = p.tracks.find(t => t.type === 'audio' && !t.legacy && (t.items || []).length);
              const it = tr && tr.items[0];
              return { name: tr && tr.name, items: tr ? tr.items.length : 0,
                       mediaId: it && it.mediaId, inLib: !!(it && SE.library.get(it.mediaId)),
                       dur: it && it.duration };
            }""")
            check("Suno 곡 → A2 오디오 트랙 삽입", a2["name"] == "A2" and a2["items"] >= 1 and a2["inLib"], str(a2))
            check("A1 BGM 은 그대로", page.evaluate("() => !!window.__shorts.project.bgm.mediaId"))

            # 스크린샷 — Suno 패널 + 타임라인 A2 블록
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.wait_for_timeout(300)
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            suno_shot = os.path.join(ROOT, "screenshots", "29-suno-bgm.png")
            page.screenshot(path=suno_shot)
            check("Suno BGM 스크린샷", os.path.isfile(suno_shot) and os.path.getsize(suno_shot) > 20000,
                  f"{os.path.getsize(suno_shot) // 1024}KB")
            print("  ·", "screenshots/29-suno-bgm.png")

            # 트랙 추가 메뉴에도 Suno 진입점
            page.evaluate("SE.ui.closeSheet()")
            page.click("#btnAddTrack")
            page.wait_for_timeout(250)
            check("트랙 메뉴 — Suno로 음악 만들기", page.locator('#addTrackMenu [data-suno-open]').is_visible())
            page.click('#addTrackMenu [data-suno-open]')
            page.wait_for_timeout(600)
            check("트랙 메뉴 → Suno 시트", page.inner_text("#sheetTitle").startswith("Suno"))
            page.evaluate("SE.ui.closeSheet()")

            # 모바일 390 — Suno 시트 가로 넘침 0
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(500)
            page.evaluate("SE.ui.openSunoSheet('A1')")
            page.wait_for_timeout(900)
            ov = no_overflow(page)
            check("모바일 Suno 시트 넘침 없음", ov["sw"] <= ov["iw"] + 1, str(ov))
            page.screenshot(path=os.path.join(ROOT, "screenshots", "30-suno-mobile.png"))
            page.evaluate("SE.ui.closeSheet()")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.wait_for_timeout(400)

            # 엔진 미연결(정적 GitHub Pages) — 안내 문구
            #  · 새 컨텍스트(깨끗한 localStorage) + 닿지 않는 엔진 주소 → 백엔드 없음 상태
            sctx = browser.new_context(viewport={"width": 1440, "height": 900})
            static_page = sctx.new_page()
            #  · 127.0.0.1 은 '로컬 엔진'으로 해석되므로, 닿지 않는 공인 주소(TEST-NET)로 외부 모드를 만든다
            static_page.goto(base.rstrip("/") + "/?engine=" + urllib.parse.quote("http://192.0.2.9:4789"),
                             wait_until="load")
            static_page.wait_for_timeout(2200)
            static_page.evaluate("SE.ui.openSunoSheet('A1')")
            static_page.wait_for_timeout(1600)
            note = static_page.inner_text("#sheetBody")
            check("엔진 미연결 — Suno 안내 문구",
                  ("엔진 연결 시 Suno MCP 사용 가능" in note) or ("Cloudflare Pages" in note), note[:90])
            check("엔진 미연결 — 생성 버튼 없음", static_page.locator("#sunoGenerateBtn").count() == 0)
            check("엔진 미연결 — 엔진 설정 버튼", static_page.locator("#sunoEngineBtn").count() == 1)
            print("  ·", "backend =", static_page.evaluate("JSON.stringify(SE.suno.state.backend)"))
            static_page.close()
            sctx.close()

            # ---------------------------------------------------------- 19b
            print("\n[19b] 새 문서 첫 편집 Undo — 편집 기록 P0 회귀")
            # 깨끗한 컨텍스트 = 방금 만든 새 문서. 여기서 첫 편집이 기록되지 않던 결함을 잡는다.
            fctx = browser.new_context(viewport={"width": 1440, "height": 900})
            fpage = fctx.new_page()
            fpage.goto(base, wait_until="load")
            wait_ready(fpage)
            fpage.wait_for_timeout(400)
            st0 = fpage.evaluate("() => ({aspect: window.__shorts.project.aspect, past: SE.history.past.length, clips: window.__shorts.project.clips.length})")
            check("새 문서 — 기록 비어 있음", st0["past"] == 0 and st0["aspect"] == "9:16" and st0["clips"] == 0, str(st0))

            fpage.click('[data-aspect="4:5"]')
            fpage.wait_for_timeout(300)
            st1 = fpage.evaluate("() => ({aspect: window.__shorts.project.aspect, past: SE.history.past.length})")
            check("새 문서의 첫 편집이 기록됨", st1["aspect"] == "4:5" and st1["past"] == 1, str(st1))

            fpage.click("#btnUndo")
            fpage.wait_for_timeout(350)
            st2 = fpage.evaluate("() => ({aspect: window.__shorts.project.aspect, past: SE.history.past.length, future: SE.history.future.length})")
            check("첫 편집 — Undo 1회로 복원", st2["aspect"] == "9:16" and st2["past"] == 0 and st2["future"] == 1, str(st2))

            fpage.click("#btnRedo")
            fpage.wait_for_timeout(350)
            check("다시 실행 — 4:5 로 복귀", fpage.evaluate("() => window.__shorts.project.aspect") == "4:5")

            fpage.click("#btnUndo")
            fpage.wait_for_timeout(350)
            fpage.click('[data-aspect="1:1"]')
            fpage.wait_for_timeout(350)
            st3 = fpage.evaluate("() => ({aspect: window.__shorts.project.aspect, future: SE.history.future.length, canRedo: SE.history.canRedo(), past: SE.history.past.length})")
            check("Undo 뒤 새 편집 — 이전 Redo 무효",
                  st3["aspect"] == "1:1" and st3["future"] == 0 and not st3["canRedo"] and st3["past"] == 1, str(st3))
            fpage.click("#btnUndo")
            fpage.wait_for_timeout(350)
            check("새 편집도 Undo 1회로 복원", fpage.evaluate("() => window.__shorts.project.aspect") == "9:16")
            fctx.close()

            # ---------------------------------------------------------- errors
            print("\n[20] 콘솔 오류")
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
