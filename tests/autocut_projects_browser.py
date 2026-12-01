#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""프로젝트 보관함(멀티 프로젝트) + AI 무음 구간 자동 컷 — 실제 Chromium 검증

확인하는 것
  · 상단 브랜드 버튼 → 프로젝트 보관함 모달 (카드 = 썸네일·이름·수정 시각·길이·비율·클립 수)
  · 새 프로젝트 → 이전 프로젝트가 보관함에 남고, 다시 열면 클립·자막이 그대로 돌아온다
  · 이름 바꾸기 · 복제 · 삭제(확인 단계) — 지금 연 프로젝트를 지우면 다른 프로젝트가 열린다
  · 다른 프로젝트가 쓰는 미디어는 pruneUnusedMedia 뒤에도 살아 있다
  · 무음 구간 자동 컷 — 클립 시트 → [무음 구간 자동 컷] → 실행
      엔진 FFmpeg silencedetect 가 무음을 찾고, V1 클립이 남길 구간대로 나뉘고,
      총 길이가 줄고, 뒤따르는 자막이 잘린 만큼 당겨지고, Ctrl+Z 한 번으로 통째로 복구된다
  · (1280×800) · (390×844) 모달·자동 편집 시트가 화면 안에 들어오고 스크린샷을 남긴다
  · 콘솔 페이지 오류 0

사용:
  python3 tests/autocut_projects_browser.py [--shot] [--keep]
필요: playwright(python) + chromium, ffmpeg(silencedetect 포함), tests/media 영상
환경변수: XYNX_CHROME (chromium 실행 파일 경로) · XYNX_CHROME_ARGS
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import socket
import subprocess
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")
GAP_VIDEO = os.path.join(MEDIA, "autocut_gaps.mp4")
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CHROME = os.environ.get("XYNX_CHROME", "/workspace/.tools/chrome-linux64/chrome")
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def ffmpeg_bin() -> str:
    exe = os.environ.get("FFMPEG_BIN") or "/workspace/.tools/ffmpeg/ffmpeg"
    if os.path.isfile(exe):
        return exe
    from shutil import which
    return which("ffmpeg") or "ffmpeg"


def ensure_gap_video() -> None:
    """0~1.5초 소리 · 1.5~3.0초 무음 · 3.0~4.5초 소리 · 4.5~6.0초 무음 (6초 320×240)."""
    if os.path.isfile(GAP_VIDEO) and os.path.getsize(GAP_VIDEO) > 1000:
        return
    os.makedirs(MEDIA, exist_ok=True)
    expr = "0.6*sin(2*PI*440*t)*(between(t\\,0\\,1.5)+between(t\\,3.0\\,4.5))"
    cmd = [ffmpeg_bin(), "-hide_banner", "-y",
           "-f", "lavfi", "-i", f"aevalsrc={expr}:s=44100:d=6",
           "-f", "lavfi", "-i", "color=c=0x1a3a6a:s=320x240:r=30:duration=6",
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", GAP_VIDEO]
    subprocess.run(cmd, capture_output=True, check=True)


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


def start_engine(cache_dir: str):
    sys.path.insert(0, os.path.join(ROOT, "local"))
    import server as SRV  # noqa: WPS433 — local/server.py
    httpd = SRV.build_server("127.0.0.1", 0, ffmpeg=ffmpeg_bin(), cache_dir=cache_dir)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main() -> int:
    ap = argparse.ArgumentParser(description="프로젝트 보관함 · 무음 자동 컷 브라우저 검증")
    ap.add_argument("--shot", action="store_true")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    if not os.path.isfile(CLIP_L):
        print("테스트 미디어가 없습니다: " + CLIP_L)
        print("  python3 tests/render_check.py 로 tests/media 를 먼저 만드세요.")
        return 2
    ensure_gap_video()
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright 가 필요합니다: pip install playwright")
        return 2
    os.makedirs(OUT_DIR, exist_ok=True)

    tmp_cache = os.path.join(OUT_DIR, "autocut-engine-cache")
    engine = start_engine(tmp_cache)
    engine_base = f"http://127.0.0.1:{engine.server_address[1]}"
    port = free_port()
    httpd = serve(port)
    base = f"http://127.0.0.1:{port}"
    app_url = f"{base}/web/index.html?engine={engine_base}"
    print("=" * 74)
    print("XynxWebEditor — 프로젝트 보관함 + AI 무음 구간 자동 컷 (Chromium)")
    print(f"  {base}/web/index.html  ·  engine {engine_base}  ·  chrome {CHROME}")
    print("=" * 74)

    def pump_console(page, errors: list[str]) -> None:
        page.on("pageerror", lambda e: errors.append(str(e)))

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                executable_path=CHROME,
                args=["--no-sandbox", "--autoplay-policy=no-user-gesture-required", *CHROME_ARGS])

            # ============================================================ 데스크톱
            page = browser.new_page(viewport={"width": 1280, "height": 800})
            errors: list[str] = []
            pump_console(page, errors)
            page.goto(app_url, wait_until="load")
            page.wait_for_function(
                "() => window.SE && SE.ui && window.__shorts && window.__shorts.timeline", timeout=40000)
            page.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                await SE.ui.clearSavedState();
            }""")
            page.wait_for_timeout(400)

            print("\n· [1] 프로젝트 보관함 — 상단 브랜드 버튼으로 열기 (1280×800)")
            check("보관함 버튼이 상단바에 있다", page.locator("#btnProjects").count() == 1)
            page.click("#btnProjects")
            page.wait_for_function("() => !document.getElementById('projectLibrary').hidden", timeout=10000)
            card_box = page.evaluate("""() => {
                const layer = document.getElementById('projectLibrary');
                const card = layer.querySelector('.popover-card').getBoundingClientRect();
                return { left: card.left, top: card.top, right: card.right, bottom: card.bottom,
                         vw: innerWidth, vh: innerHeight,
                         title: document.getElementById('projectsTitle').textContent };
            }""")
            check("보관함 모달이 화면 안에 들어온다",
                  card_box["left"] >= 0 and card_box["top"] >= 0
                  and card_box["right"] <= card_box["vw"] and card_box["bottom"] <= card_box["vh"],
                  str(card_box))
            check("보관함 제목 표시", "프로젝트 보관함" in card_box["title"], card_box["title"])
            if args.shot:
                page.screenshot(path=os.path.join(OUT_DIR, "autocut-projects-empty-1280.png"))
            page.click("#btnProjectsClose")
            page.wait_for_timeout(150)

            print("\n· [2] 프로젝트 A — 미디어 · 자막이 있는 작업 저장")
            page.set_input_files("#fileMedia", GAP_VIDEO)
            page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=90000)
            page.wait_for_timeout(500)
            page.evaluate("""() => {
                SE.ui.app.player.seek(3.4);
                SE.ui.addSubtitleAtPlayhead();
            }""")
            page.wait_for_timeout(200)
            page.evaluate("() => { SE.ui.closeSheet(); }")
            page.evaluate("""async () => {
                SE.ui.app.project.subtitles[0].text = '세 번째 대사';
                await SE.storage.saveProjectNow(SE.ui.app.project);
            }""")
            page.wait_for_timeout(300)
            listing = page.evaluate("""async () => (await SE.storage.listProjects()).map(p => ({
                id: p.id, name: p.name, clips: p.clipCount, dur: p.durationSec, ratio: p.ratio,
                thumb: !!p.thumb, active: p.active }))""")
            check("프로젝트 A 가 보관함에 저장된다", len(listing) == 1, json.dumps(listing, ensure_ascii=False))
            a_id = listing[0]["id"] if listing else ""
            check("보관함 카드에 클립·길이·비율 메타가 있다",
                  bool(listing) and listing[0]["clips"] == 1 and listing[0]["dur"] >= 5.5 and listing[0]["ratio"],
                  json.dumps(listing, ensure_ascii=False))
            check("첫 프레임 썸네일이 저장된다", bool(listing) and listing[0]["thumb"] is True)
            check("지금 연 프로젝트 표시(active)", bool(listing) and listing[0]["active"] is True)

            print("\n· [3] 새 프로젝트 — A 는 남고 편집기는 빈 프로젝트 B")
            page.click("#btnProjects")
            page.wait_for_function("() => !document.getElementById('projectLibrary').hidden", timeout=10000)
            page.click("#btnProjectNew")
            page.wait_for_function("() => document.getElementById('projectLibrary').hidden", timeout=15000)
            page.wait_for_function("() => window.__shorts.project.clips.length === 0", timeout=20000)
            listing = page.evaluate("""async () => (await SE.storage.listProjects()).map(p => ({
                id: p.id, name: p.name, clips: p.clipCount, active: p.active }))""")
            check("새 프로젝트로 비어 있는 편집기가 열린다", page.evaluate("() => window.__shorts.project.clips.length") == 0)
            check("보관함에 프로젝트가 2개", len(listing) == 2, json.dumps(listing, ensure_ascii=False))
            b_id = next((p["id"] for p in listing if p["id"] != a_id), "")

            page.set_input_files("#fileMedia", CLIP_L)
            page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=90000)
            page.wait_for_timeout(400)
            page.evaluate("async () => { await SE.storage.saveProjectNow(SE.ui.app.project); }")
            page.wait_for_timeout(300)
            b_media = page.evaluate("() => SE.ui.app.project.clips[0].mediaId")
            check("프로젝트 B 미디어 id 확보", bool(b_media), str(b_media))

            print("\n· [4] 프로젝트 A 다시 열기 — 클립·자막 그대로")
            page.click("#btnProjects")
            page.wait_for_function("() => !document.getElementById('projectLibrary').hidden", timeout=10000)
            page.wait_for_function(
                "() => document.querySelectorAll('#projectsList .proj-card').length === 2", timeout=10000)
            cards = page.locator("#projectsList .proj-card").count()
            check("보관함 카드 2개 표시", cards == 2, str(cards))
            meta_text = page.evaluate("""() => {
                const el = document.querySelector('#projectsList .proj-card .proj-meta');
                return el ? el.textContent : '';
            }""")
            check("카드에 수정 시각·길이·비율·클립 수가 보인다",
                  ("수정" in meta_text) and (":" in meta_text) and ("클립" in meta_text), meta_text)
            if args.shot:
                page.screenshot(path=os.path.join(OUT_DIR, "autocut-projects-list-1280.png"))
            page.evaluate("""(id) => {
                const card = document.querySelector(`[data-project-id="${id}"]`);
                card.querySelector('[data-proj="open"]').click();
            }""", a_id)
            page.wait_for_function("() => document.getElementById('projectLibrary').hidden", timeout=20000)
            page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=30000)
            a_state = page.evaluate("""() => ({
                clips: SE.ui.app.project.clips.length,
                subs: SE.ui.app.project.subtitles.map(s => ({ text: s.text, start: s.start })),
                name: SE.ui.app.project.clips[0].name,
                media: SE.ui.app.project.clips[0].mediaId,
            })""")
            check("A 의 클립이 그대로 돌아온다", "autocut_gaps" in str(a_state["name"]), str(a_state["name"]))
            check("A 의 자막이 그대로 돌아온다",
                  len(a_state["subs"]) == 1 and a_state["subs"][0]["text"] == "세 번째 대사",
                  json.dumps(a_state["subs"], ensure_ascii=False))
            check("A 미디어가 다시 열렸다 (라이브러리)",
                  page.evaluate("(id) => !!SE.library.get(id)", a_state["media"]) is True)
            a_media = a_state["media"]

            print("\n· [5] 이름 바꾸기 · 복제 · 삭제(확인)")
            page.click("#btnProjects")
            page.wait_for_function("() => !document.getElementById('projectLibrary').hidden", timeout=10000)
            page.evaluate("""(id) => {
                document.querySelector(`[data-project-id="${id}"] [data-proj="rename"]`).click();
            }""", a_id)
            page.wait_for_selector(f'[data-project-id="{a_id}"] .proj-name-input', timeout=5000)
            page.fill(f'[data-project-id="{a_id}"] .proj-name-input', "무음 컷 테스트")
            page.click(f'[data-project-id="{a_id}"] [data-proj="save"]')
            page.wait_for_function(
                """(id) => {
                    const el = document.querySelector(`[data-project-id="${id}"] .proj-name`);
                    return el && el.textContent === '무음 컷 테스트';
                }""", arg=a_id, timeout=10000)
            check("이름 바꾸기가 카드에 반영된다",
                  "무음 컷 테스트" in page.evaluate(
                      """async () => (await SE.storage.listProjects()).map(p => p.name || '').join('|')"""))
            names = page.evaluate("""async () => (await SE.storage.listProjects()).map(p => p.name)""")
            check("저장소에도 새 이름", "무음 컷 테스트" in names, json.dumps(names, ensure_ascii=False))

            page.evaluate("""(id) => {
                document.querySelector(`[data-project-id="${id}"] [data-proj="duplicate"]`).click();
            }""", a_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#projectsList .proj-card').length === 3", timeout=10000)
            names = page.evaluate("""async () => (await SE.storage.listProjects()).map(p => p.name || '')""")
            check("복제 — '사본' 프로젝트가 생긴다", any("사본" in n for n in names), json.dumps(names, ensure_ascii=False))

            copy_id = page.evaluate("""async (name) => {
                const list = await SE.storage.listProjects();
                const hit = list.find(p => (p.name || '').indexOf('사본') >= 0);
                return hit ? hit.id : '';
            }""", "무음 컷 테스트")
            page.evaluate("""(id) => {
                document.querySelector(`[data-project-id="${id}"] [data-proj="delete"]`).click();
            }""", copy_id)
            page.wait_for_selector(f'[data-project-id="{copy_id}"] .proj-confirm', timeout=5000)
            confirm_text = page.evaluate("""(id) => {
                const el = document.querySelector(`[data-project-id="${id}"] .proj-confirm span`);
                return el ? el.textContent : '';
            }""", copy_id)
            check("삭제 전 확인 문구가 나온다", "삭제" in (confirm_text or ""), confirm_text or "")
            if args.shot:
                page.screenshot(path=os.path.join(OUT_DIR, "autocut-projects-delete-1280.png"))
            page.evaluate("""(id) => {
                document.querySelector(`[data-project-id="${id}"] [data-proj="cancel"]`).click();
            }""", copy_id)
            page.wait_for_function(
                "() => !document.querySelector('#projectsList .proj-confirm')", timeout=5000)
            check("취소하면 삭제되지 않는다",
                  page.evaluate("async () => (await SE.storage.listProjects()).length") == 3)
            page.evaluate("""(id) => {
                document.querySelector(`[data-project-id="${id}"] [data-proj="delete"]`).click();
            }""", copy_id)
            page.wait_for_selector(f'[data-project-id="{copy_id}"] .proj-confirm', timeout=5000)
            page.evaluate("""(id) => {
                document.querySelector(`[data-project-id="${id}"] [data-proj="confirm-delete"]`).click();
            }""", copy_id)
            page.wait_for_function(
                "() => document.querySelectorAll('#projectsList .proj-card').length === 2", timeout=10000)
            check("확인 후 사본이 지워진다",
                  page.evaluate("async () => (await SE.storage.listProjects()).length") == 2)
            page.click("#btnProjectsClose")
            page.wait_for_timeout(150)

            print("\n· [6] 다른 프로젝트의 미디어 보존 — pruneUnusedMedia")
            kept = page.evaluate("""async () => {
                const before = await SE.storage.listMedia();
                await SE.storage.pruneUnusedMedia([]);
                const after = await SE.storage.listMedia();
                const refs = Array.from(await SE.storage.referencedMediaIds());
                return { before: before.map(m => m.id), after: after.map(m => m.id), refs };
            }""")
            check("prune 뒤에도 두 프로젝트의 미디어가 남는다",
                  a_media in kept["after"] and b_media in kept["after"],
                  json.dumps(kept, ensure_ascii=False))
            check("참조 id 집합에 두 미디어가 들어 있다",
                  a_media in kept["refs"] and b_media in kept["refs"],
                  json.dumps(kept["refs"], ensure_ascii=False))

            print("\n· [7] 무음 구간 자동 컷 — 엔진 감지 → 분할 · 무음 삭제 · ripple")
            page.evaluate("""() => {
                const c = window.__shorts.project.clips[0];
                SE.ui.select('clip', c.id);
                SE.ui.openClipSheet(c.id);
            }""")
            page.wait_for_selector("#sec-autocut", timeout=8000)
            check("클립 시트에 AI 자동 편집 섹션이 있다", page.locator("#btnOpenAutoCut").count() == 1)
            page.click("#btnOpenAutoCut")
            page.wait_for_selector("#acStatus", timeout=8000)
            head = page.evaluate("""() => document.getElementById('sheetTitle').textContent""")
            check("자동 편집 시트가 열린다", "무음" in head, head)
            sheet_fit = page.evaluate("""() => {
                const sheet = document.getElementById('sheet').getBoundingClientRect();
                return { left: sheet.left, right: sheet.right, top: sheet.top, bottom: sheet.bottom,
                         vw: innerWidth, vh: innerHeight };
            }""")
            check("자동 편집 시트가 화면 안에 들어온다",
                  sheet_fit["left"] >= -0.5 and sheet_fit["right"] <= sheet_fit["vw"] + 0.5
                  and sheet_fit["top"] >= -0.5 and sheet_fit["bottom"] <= sheet_fit["vh"] + 0.5,
                  str(sheet_fit))
            check("감도 슬라이더 3개 (dB · 최소 무음 · 앞뒤 여유)",
                  page.locator("#acNoise").count() == 1 and page.locator("#acMin").count() == 1
                  and page.locator("#acPad").count() == 1)
            check("'무음 컷 후 자동 자막' 체크박스가 있다", page.locator("#acAutoCaption").count() == 1)
            if args.shot:
                page.screenshot(path=os.path.join(OUT_DIR, "autocut-sheet-1280.png"))

            before_cut = page.evaluate("""() => ({
                clips: window.__shorts.project.clips.length,
                total: SE.state.duration(window.__shorts.project),
                subs: window.__shorts.project.subtitles.map(s => s.start),
            })""")
            page.click("#btnRunAutoCut")
            t0 = time.time()
            page.wait_for_function(
                "() => window.__shorts.project.clips.length >= 2", timeout=120000)
            page.wait_for_function(
                """() => {
                    const st = document.getElementById('acStatus');
                    return st && /무음|컷|실패|없/.test(st.textContent || '');
                }""", timeout=120000)
            page.wait_for_timeout(300)
            after_cut = page.evaluate("""() => ({
                clips: window.__shorts.project.clips.length,
                total: SE.state.duration(window.__shorts.project),
                ranges: window.__shorts.project.clips.map(c => [+c.start.toFixed(2), +c.end.toFixed(2)]),
                subs: window.__shorts.project.subtitles.map(s => +s.start.toFixed(2)),
                status: (document.getElementById('acStatus') || {}).textContent || '',
            })""")
            print(f"    · 자동 컷 {time.time() - t0:.1f}s · 클립 {before_cut['clips']}→{after_cut['clips']} · "
                  f"길이 {before_cut['total']:.2f}→{after_cut['total']:.2f}s")
            check("클립이 남길 구간대로 나뉜다 (2조각)", after_cut["clips"] == 2,
                  json.dumps(after_cut["ranges"]))
            check("무음이 사라져 총 길이가 3.2초 안팎으로 줄어든다",
                  3.0 <= after_cut["total"] <= 3.6, f"{after_cut['total']:.2f}s")
            check("남은 조각이 소리 구간(0~1.5 · 3.0~4.5)을 향한다",
                  after_cut["ranges"] and after_cut["ranges"][0][0] == 0
                  and 1.4 <= after_cut["ranges"][0][1] <= 1.7
                  and 2.9 <= after_cut["ranges"][1][0] <= 3.1,
                  json.dumps(after_cut["ranges"]))
            check("뒤따르는 자막도 잘린 만큼 당겨진다",
                  after_cut["subs"] and abs(after_cut["subs"][0] - (before_cut["subs"][0] - 1.34)) < 0.35,
                  f"{before_cut['subs']} → {after_cut['subs']}")
            check("상태 문구에 제거한 초가 표시된다", "초" in after_cut["status"], after_cut["status"])
            if args.shot:
                page.screenshot(path=os.path.join(OUT_DIR, "autocut-after-1280.png"))

            print("\n· [8] 실행 취소 한 번으로 자동 컷 전체 복구")
            page.keyboard.press("Control+z")
            page.wait_for_timeout(500)
            undone = page.evaluate("""() => ({
                clips: window.__shorts.project.clips.length,
                total: SE.state.duration(window.__shorts.project),
                subs: window.__shorts.project.subtitles.map(s => +s.start.toFixed(2)),
            })""")
            check("클립이 1개로 되돌아온다", undone["clips"] == 1, json.dumps(undone))
            check("총 길이가 6초로 되돌아온다", abs(undone["total"] - 6.0) < 0.25, f"{undone['total']:.2f}s")
            check("자막 시각도 원래대로", undone["subs"] and abs(undone["subs"][0] - before_cut["subs"][0]) < 0.05,
                  f"{before_cut['subs']} → {undone['subs']}")

            print("\n· [8b] V1 전체 — 두 클립을 차례로 잘라 네 조각으로")
            page.evaluate("""() => {
                const c = window.__shorts.project.clips[0];
                SE.ui.select('clip', c.id);
                SE.ui.duplicateClip();
            }""")
            page.wait_for_function("() => window.__shorts.project.clips.length === 2", timeout=15000)
            before_all = page.evaluate("""() => ({
                clips: window.__shorts.project.clips.length,
                total: SE.state.duration(window.__shorts.project),
            })""")
            page.evaluate("""() => { SE.ui.app.sheet = null; SE.ui.openAutoCutSheet('all'); }""")
            page.wait_for_selector("#acStatus", timeout=8000)
            scope_sel = page.evaluate("""() => {
                const el = document.querySelector('#sheetBody [data-acscope="all"]');
                return { count: document.querySelectorAll('#sheetBody [data-acscope]').length,
                         allSelected: !!(el && el.classList.contains('sel')),
                         hint: (document.getElementById('acTargetHint') || {}).textContent || '' };
            }""")
            check("V1 전체 칩이 선택되고 클립 수를 알려 준다",
                  scope_sel["count"] == 2 and scope_sel["allSelected"] and "2개" in scope_sel["hint"],
                  json.dumps(scope_sel, ensure_ascii=False))
            page.click("#btnRunAutoCut")
            page.wait_for_function("() => window.__shorts.project.clips.length === 4", timeout=180000)
            after_all = page.evaluate("""() => ({
                clips: window.__shorts.project.clips.length,
                total: SE.state.duration(window.__shorts.project),
                ranges: window.__shorts.project.clips.map(c => [+c.start.toFixed(2), +c.end.toFixed(2)]),
            })""")
            check("V1 전체 자동 컷 — 두 클립이 각각 두 조각 (총 4개)", after_all["clips"] == 4,
                  json.dumps(after_all))
            check("V1 전체 — 길이가 절반 이하로 줄어든다",
                  abs(after_all["total"] - before_all["total"] / 2) < 0.6,
                  f"{before_all['total']:.2f} → {after_all['total']:.2f}")
            page.keyboard.press("Control+z")
            page.wait_for_timeout(500)
            undo_all = page.evaluate("""() => ({
                clips: window.__shorts.project.clips.length,
                total: SE.state.duration(window.__shorts.project),
            })""")
            check("V1 전체 자동 컷도 Undo 한 번으로 복구된다",
                  undo_all["clips"] == 2 and abs(undo_all["total"] - before_all["total"]) < 0.05,
                  json.dumps(undo_all))

            print("\n· [9] 엔진 /health features.autoCut")
            feat = page.evaluate("""async () => {
                const f = await SE.ai.features();
                return f.autoCut || {};
            }""")
            check("features.autoCut 설치됨 · ffmpeg-silencedetect",
                  feat.get("installed") is True and feat.get("engine") == "ffmpeg-silencedetect",
                  json.dumps(feat, ensure_ascii=False))

            # ============================================================ 모바일
            print("\n· [10] 모바일 390×844 — 보관함 · 자동 편집 시트")
            m = browser.new_page(viewport={"width": 390, "height": 844}, is_mobile=True,
                                 has_touch=True, device_scale_factor=2)
            merrors: list[str] = []
            pump_console(m, merrors)
            m.goto(app_url, wait_until="load")
            m.wait_for_function("() => window.SE && SE.ui && window.__shorts", timeout=40000)
            m.evaluate("""async () => {
                try { await SE.storage.clearAll(); } catch (e) {}
                localStorage.clear();
                await SE.ui.clearSavedState();
            }""")
            m.wait_for_timeout(300)
            m.set_input_files("#fileMedia", GAP_VIDEO)
            m.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=90000)
            m.wait_for_timeout(300)
            a_mobile = m.evaluate("""async () => (await SE.storage.listProjects())[0].id""")
            m.evaluate("""async (id) => {
                await SE.storage.saveProjectNow(SE.ui.app.project);
                await SE.storage.createProject('두 번째');
                await SE.storage.switchProject(id);
                await SE.ui.loadActiveProjectFromStorage();
            }""", a_mobile)
            m.wait_for_timeout(400)
            body_w = m.evaluate("() => ({ body: document.body.scrollWidth, vw: innerWidth })")
            check("모바일 — 상단바가 가로로 넘치지 않는다", body_w["body"] <= body_w["vw"] + 1, str(body_w))
            m.click("#btnProjects")
            m.wait_for_function("() => !document.getElementById('projectLibrary').hidden", timeout=10000)
            m.wait_for_function(
                "() => document.querySelectorAll('#projectsList .proj-card').length === 2", timeout=10000)
            m.wait_for_timeout(200)
            mob = m.evaluate("""() => {
                const layer = document.getElementById('projectLibrary');
                const card = layer.querySelector('.popover-card').getBoundingClientRect();
                const buttons = [...layer.querySelectorAll('.proj-btn')].map(b => {
                    const r = b.getBoundingClientRect();
                    return { left: r.left, right: r.right, w: r.width, h: r.height, text: b.textContent };
                });
                const thumbs = [...layer.querySelectorAll('.proj-thumb')].map(t => {
                    const r = t.getBoundingClientRect(); return { w: r.width, h: r.height };
                });
                return { card: { left: card.left, top: card.top, right: card.right, bottom: card.bottom },
                         vw: innerWidth, vh: innerHeight, count: layer.querySelectorAll('.proj-card').length,
                         buttons, thumbs };
            }""")
            check("모바일 — 보관함 카드 2개", mob["count"] == 2, str(mob["count"]))
            check("모바일 — 모달이 화면 안에 들어온다",
                  mob["card"]["left"] >= 0 and mob["card"]["right"] <= mob["vw"]
                  and mob["card"]["bottom"] <= mob["vh"] + 1, str(mob["card"]))
            check("모바일 — 카드 버튼이 잘리지 않고 누를 만한 크기",
                  mob["buttons"] and all(b["left"] >= 0 and b["right"] <= mob["vw"] and b["h"] >= 24
                                         for b in mob["buttons"]), str(mob["buttons"][:3]))
            check("모바일 — 썸네일이 보인다", mob["thumbs"] and mob["thumbs"][0]["w"] >= 40,
                  str(mob["thumbs"][:2]))
            if args.shot:
                m.screenshot(path=os.path.join(OUT_DIR, "autocut-projects-390.png"))

            m.evaluate("""() => { document.getElementById('btnProjectsClose').click(); }""")
            m.wait_for_timeout(150)
            m.evaluate("""() => {
                const c = window.__shorts.project.clips[0];
                if (!c) return;
                SE.ui.select('clip', c.id);
                SE.ui.openClipSheet(c.id);
            }""")
            if m.locator("#btnOpenAutoCut").count():
                m.click("#btnOpenAutoCut")
                m.wait_for_selector("#acStatus", timeout=8000)
                msheet = m.evaluate("""() => {
                    const s = document.getElementById('sheet').getBoundingClientRect();
                    const btn = document.getElementById('btnRunAutoCut');
                    const b = btn ? btn.getBoundingClientRect() : null;
                    const body = document.getElementById('sheetBody');
                    return { sheet: { left: s.left, right: s.right, top: s.top, bottom: s.bottom },
                             vw: innerWidth, vh: innerHeight,
                             run: b ? { left: b.left, right: b.right, h: b.height } : null,
                             scrollable: body.scrollHeight > body.clientHeight };
                }""")
                check("모바일 — 자동 편집 시트가 화면 안에 들어온다",
                      msheet["sheet"]["left"] >= -0.5 and msheet["sheet"]["right"] <= msheet["vw"] + 0.5,
                      str(msheet["sheet"]))
                check("모바일 — 실행 버튼이 잘리지 않는다",
                      msheet["run"] and msheet["run"]["left"] >= 0
                      and msheet["run"]["right"] <= msheet["vw"] and msheet["run"]["h"] >= 30,
                      str(msheet["run"]))
                if args.shot:
                    m.screenshot(path=os.path.join(OUT_DIR, "autocut-sheet-390.png"))
            else:
                check("모바일 — 클립 시트에서 자동 편집으로 들어간다", False, "btnOpenAutoCut 없음")

            check("데스크톱 — 콘솔 페이지 오류 0", not errors, "; ".join(errors[:3]))
            check("모바일 — 콘솔 페이지 오류 0", not merrors, "; ".join(merrors[:3]))
            if not args.keep:
                browser.close()
    finally:
        httpd.shutdown()
        engine.shutdown()

    print("\n" + "=" * 74)
    print(f"통과 {len(PASS)} · 실패 {len(FAIL)}")
    for f in FAIL:
        print("  ❌ " + f)
    print("=" * 74)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
