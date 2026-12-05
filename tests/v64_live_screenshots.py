#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v64 라이브 스크린샷 — GitHub Pages(또는 로컬)에서 V1 자유 배치 · 우클릭 메뉴 · 자석 붙이기.

  python3 tests/v64_live_screenshots.py                 # 로컬 정적 서버
  python3 tests/v64_live_screenshots.py --base https://kyuperduper.github.io/XynxWebEditor/web/
결과: screenshots/64-live-timeline-gap.png · 64-live-context-menu.png · 64-live-magnet.png · 64-live-track-order.png
"""
from __future__ import annotations

import argparse
import http.server
import os
import socket
import sys
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MED = os.path.join(ROOT, "tests", "media")
SHOTS = os.path.join(ROOT, "screenshots")
CLIP = os.path.join(MED, "clip_landscape.mp4")
PHOTO = os.path.join(MED, "photo_portrait.png")
LAUNCH = ["--autoplay-policy=no-user-gesture-required", "--mute-audio"]


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="")
    args = ap.parse_args()
    os.makedirs(SHOTS, exist_ok=True)

    httpd = None
    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
    else:
        serve = tempfile.mkdtemp(prefix="xynx-v64-shot-")
        for name in os.listdir(WEB):
            os.symlink(os.path.join(WEB, name), os.path.join(serve, name))

        class Q(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *a):
                pass

        port = free_port()
        httpd = http.server.HTTPServer(("127.0.0.1", port), lambda *a, **kw: Q(*a, directory=serve, **kw))
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}/"

    from playwright.sync_api import sync_playwright
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=LAUNCH)
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            page.goto(base + "?new=1", wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=60000)
            page.wait_for_timeout(500)
            page.set_input_files("#fileMedia", [CLIP])
            page.wait_for_function("() => (window.__shorts.project.clips || []).length >= 1", timeout=60000)
            page.wait_for_timeout(1500)
            # 두 번째 클립(복제)을 만들어 3초 자리에 두고, 첫 클립은 2초로 다듬는다
            page.evaluate(r"""() => {
              const S = SE.state;
              const p = window.__shorts.project;
              const c = p.clips[0];
              c.tlStart = 0; c.end = 2.5;
              const copy = S.normalizeClip(Object.assign(S.clipJSON(c), { id: null, tlStart: 5.5, end: 5.0 }));
              copy.transition = { type: 'none', duration: 0.4 };
              p.clips.push(copy);
              SE.ui.commit();
            }""")
            page.evaluate("() => { window.__shorts.player.seek(1.2); SE.ui.requestDraw(); }")
            page.wait_for_timeout(900)
            page.screenshot(path=os.path.join(SHOTS, "64-live-timeline-gap.png"))
            print("saved", os.path.join(SHOTS, "64-live-timeline-gap.png"))

            # 우클릭 메뉴 (첫 클립)
            block = page.query_selector_all(".clip-block")[0].bounding_box()
            page.mouse.click(block["x"] + block["width"] * 0.45, block["y"] + block["height"] / 2, button="right")
            page.wait_for_timeout(400)
            page.screenshot(path=os.path.join(SHOTS, "64-live-context-menu.png"))
            print("saved", os.path.join(SHOTS, "64-live-context-menu.png"))
            page.keyboard.press("Escape")
            page.wait_for_timeout(200)

            # 자석 붙이기 ON — 빈 공간이 닫힌다
            page.click("#btnAutoJoin")
            page.wait_for_timeout(600)
            page.screenshot(path=os.path.join(SHOTS, "64-live-magnet.png"))
            print("saved", os.path.join(SHOTS, "64-live-magnet.png"))
            page.click("#btnAutoJoin")
            page.wait_for_timeout(300)

            # 트랙 순서 — V2 레이어·자막·오디오를 얹어 위계대로 보이게
            page.evaluate(r"""() => {
              const S = SE.state;
              const p = window.__shorts.project;
              const v2 = S.addTrack(p, 'video');
              v2.items.push(S.normalizeLayerItem({
                id: 'lay1', mediaId: p.clips[0].mediaId, kind: 'video', name: '오버레이 · 로고',
                start: 0, end: 2, tlStart: 5.5, trackId: v2.id, x: 0.75, y: 0.25, scale: 0.3,
              }));
              p.subtitles.push(S.normalizeSubtitle({ id: 's1', text: '빈 공간에는 검정 + 무음', start: 3, end: 5, y: 0.82 }, p));
              SE.ui.commit();
            }""")
            page.wait_for_timeout(700)
            page.screenshot(path=os.path.join(SHOTS, "64-live-track-order.png"))
            print("saved", os.path.join(SHOTS, "64-live-track-order.png"))
            browser.close()
    finally:
        if httpd:
            httpd.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
