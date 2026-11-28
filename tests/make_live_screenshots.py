#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""라이브 스크린샷 — GitHub Pages(14·15)와 엔진 동봉 /app/(16).

  python3 tests/make_live_screenshots.py
결과: screenshots/14-라이브-Pages-데스크톱.png · 15-라이브-Pages-모바일.png · 16-엔진동봉앱-연결됨.png
"""
from __future__ import annotations

import http.server
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "tests", "media")
OUT = os.path.join(ROOT, "screenshots")
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")
RENDER_PORT = 4789
LIVE = "https://kyuperduper.github.io/XynxWebEditor/"

DEMO = """() => {
  const p = window.__shorts.project;
  p.clips[0].transition = { type: 'dissolve', duration: 0.6 };
  p.clips[0].filter = { preset: 'vivid', brightness: 0.02, contrast: 1.1, saturation: 1.3 };
  p.clips[1].transition = { type: 'fade', duration: 0.4 };
  p.clips[1].filter = { preset: 'cinema', brightness: -0.03, contrast: 1.16, saturation: 0.9 };
  p.clips[2].crop = { zoom: 1.2, panX: 0.2, panY: 0 };
  p.clips[1].visual = { effect: 'vignette', intensity: 0.9 };
  p.pips = [{ id: 'pip1', mediaId: p.clips[1].mediaId, name: '로고 · 오버레이', kind: 'image',
              start: 1.0, duration: 5.0, x: 0.76, y: 0.22, scale: 0.26, opacity: 0.95,
              chroma: { enabled: false, color: '#00FF00', similarity: 0.32, blend: 0.12 } }];
  p.sfx = [
    { id: 'sfx1', kind: 'whoosh', name: '슈웅', start: 0.4, duration: 0.55, volume: 0.8 },
    { id: 'sfx2', kind: 'dingdong', name: '딩동', start: 3.6, duration: 0.85, volume: 0.75 },
  ];
  p.subtitles = [
    { id:'s1', start: 0.6, end: 3.4, text:'GitHub Pages 라이브', x:0.5, y:0.2,
      fontSize: 74, color:'#FFFFFF', bold:true, background:'box', bgColor:'#000000', bgOpacity:0.5,
      anim: 'pop' },
    { id:'s2', start: 4.0, end: 8.0, text:'새 배포가 바로 반영', x:0.5, y:0.62,
      fontSize: 50, color:'#FFE066', bold:true, background:'outline', bgColor:'#000000', bgOpacity:0.9,
      anim: 'typewriter' },
  ];
  p.bgm.volume = 0.35; p.bgm.trackStart = 0.4; p.bgm.trimEnd = p.bgm.duration;
  SE.ui.select('clip', p.clips[0].id);
  SE.ui.commit();
}"""


def prepare(page, wait_engine=False):
    page.wait_for_function("window.__shorts && window.__shorts.ready", timeout=30000)
    page.evaluate("async () => { await SE.storage.clearAll().catch(() => {}); localStorage.clear(); }")
    page.evaluate("async () => { await SE.ui.clearSavedState(); }")
    page.wait_for_timeout(4200)
    page.set_input_files("#fileMedia", [CLIP_L, PHOTO, CLIP_P])
    page.wait_for_function("window.__shorts.project.clips.length === 3", timeout=60000)
    page.wait_for_timeout(1500)
    page.set_input_files("#fileBgm", BGM)
    page.wait_for_function(
        "(() => { const b = window.__shorts.project.bgm; const it = SE.library.get(b.mediaId); "
        "return it && it.peaks; })()", timeout=30000)
    page.evaluate(DEMO)
    page.wait_for_timeout(900)
    if wait_engine:
        page.wait_for_function("window.__shorts.engine.ok === true", timeout=30000)
    page.evaluate("window.__shorts.player.seek(1.2)")
    page.evaluate("SE.ui.requestDraw()")
    page.wait_for_timeout(600)
    # 안내 토스트가 모두 사라진 뒤에 화면을 남긴다
    page.wait_for_function("document.querySelectorAll('.toast').length === 0", timeout=20000)
    page.wait_for_timeout(400)


def main() -> int:
    from playwright.sync_api import sync_playwright

    os.makedirs(OUT, exist_ok=True)
    cache = tempfile.mkdtemp(prefix="xynx_live_cache_")
    log = open(os.path.join(tempfile.gettempdir(), "xynx_live_server.log"), "w")
    server = subprocess.Popen([sys.executable, os.path.join(ROOT, "local", "server.py"),
                               "--port", str(RENDER_PORT), "--cache-dir", cache],
                              stdout=log, stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{RENDER_PORT}/health", timeout=4).read()
            break
        except Exception:
            time.sleep(0.3)

    stamp = str(int(time.time()))
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])

            # ── 라이브 Pages: 캐시 우회를 위해 CDN 요청에 고유 쿼리를 붙인다
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            page = ctx.new_page()
            page.on("filechooser", lambda fc: fc.set_files([]))

            def bust(route):
                url = route.request.url
                if "kyuperduper.github.io" in url and "cb=" not in url:
                    url += ("&" if "?" in url else "?") + "cb=" + stamp
                route.continue_(url=url)

            page.route("**/*", bust)
            page.goto(LIVE + "web/", wait_until="load")
            prepare(page)
            page.screenshot(path=os.path.join(OUT, "14-라이브-Pages-데스크톱.png"))
            print("  · 14-라이브-Pages-데스크톱.png")

            page.set_viewport_size({"width": 390, "height": 844})
            page.evaluate("window.__shorts.player.seek(1.2)")
            page.wait_for_timeout(1200)
            page.screenshot(path=os.path.join(OUT, "15-라이브-Pages-모바일.png"))
            print("  · 15-라이브-Pages-모바일.png")
            ctx.close()

            # ── 엔진 동봉 /app/ (같은 오리진 → 엔진 연결됨)
            ctx2 = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            page2 = ctx2.new_page()
            page2.on("filechooser", lambda fc: fc.set_files([]))
            page2.goto(f"http://127.0.0.1:{RENDER_PORT}/app/", wait_until="load")
            prepare(page2, wait_engine=True)
            page2.screenshot(path=os.path.join(OUT, "16-엔진동봉앱-연결됨.png"))
            print("  · 16-엔진동봉앱-연결됨.png")
            ctx2.close()
            browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except Exception:
            server.kill()
        log.close()
        shutil.rmtree(cache, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
