#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""브라우저 회귀 검증 — 코드 리뷰 수정 3건 (실제 Chromium)

  1. [UI] 타임라인 줌 토스트가 쌓이지 않고 한 자리에서 갱신되는지
  2. [P1] 마지막 V1 클립을 V2 로 옮긴 뒤(V1 비어 있음) 자동 저장본이 지워지지 않는지
  7. [P2] 같은 원본(mediaId)을 쓰는 두 클립이 서로 다른 <video> 로 재생되는지

사용:
  python3 tests/review_browser.py [--keep]
필요: playwright(python) + chromium, ffmpeg(tests/media 생성용)
환경변수: XYNX_CHROME (chromium 실행 파일 경로)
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
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CHROME = os.environ.get("XYNX_CHROME", "/workspace/.tools/chrome-linux64/chrome")
# 스레드·메모리가 좁은 환경: XYNX_CHROME_ARGS="--single-process --no-zygote"
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def serve(port: int) -> http.server.ThreadingHTTPServer:
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def v3_only_layer() -> dict:
    """V1 클립을 모두 V2 로 옮긴 상태 — clips 는 비어 있고 V2 레이어만 있다."""
    return {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 18, "preset": "medium"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0.3, "loop": True, "muted": False, "name": "", "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": [], "subtitles": [], "pips": [], "sfx": [],
        "tracks": [
            {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
            {"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None, "items": [{
                "id": "L1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
                "start": 0, "end": 2, "speed": 1, "volume": 0.4, "muted": False,
                "crop": {"zoom": 1, "panX": 0, "panY": 0},
                "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                "transition": {"type": "none", "duration": 0},
                "tlStart": 1.5, "trackId": "v2", "x": 0.25, "y": 0.3, "scale": 0.4,
            }]},
            {"id": "s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles", "items": []},
            {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
            {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
        ],
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="브라우저 회귀 검증")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    if not os.path.isfile(CLIP_L):
        print("테스트 미디어가 없습니다: " + CLIP_L)
        print("  python3 tests/render_check.py 를 먼저 실행하세요.")
        return 2
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright 가 필요합니다: pip install playwright")
        return 2

    port = free_port()
    httpd = serve(port)
    base = f"http://127.0.0.1:{port}"
    print("=" * 72)
    print("XynxWebEditor 브라우저 회귀 검증")
    print(f"  {base}/web/index.html  ·  chrome: {CHROME}")
    print("=" * 72)
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                executable_path=CHROME,
                args=["--no-sandbox", "--autoplay-policy=no-user-gesture-required", *CHROME_ARGS])
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"{base}/web/index.html", wait_until="load")
            page.wait_for_function("() => window.SE && SE.ui && window.__shorts && window.__shorts.timeline",
                                   timeout=30000)
            page.wait_for_timeout(400)

            # ---------------------------------------------------------- 1) 줌 토스트
            print("\n· [UI] 타임라인 줌 토스트 — 쌓이지 않고 한 자리에서 갱신")
            page.evaluate("""() => {
                document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
                for (let i = 0; i < 15; i++) window.__shorts.timeline.zoomBy(1.06, true);
            }""")
            page.wait_for_timeout(120)
            info = page.evaluate("""() => {
                const nodes = Array.from(document.querySelectorAll('#toastWrap .toast'));
                return { count: nodes.length, texts: nodes.map(n => n.textContent) };
            }""")
            check("줌 15회 — 토스트 DOM 1개", info["count"] == 1, str(info["texts"]))
            check("줌 토스트 문구", bool(info["texts"]) and "타임라인 줌" in (info["texts"][0] if info["texts"] else ""),
                  str(info["texts"])[:80])

            # 다른 키(자석 스냅)는 별도 토스트 — 겹쳐도 서로 덮지 않는다
            page.evaluate("""() => {
                for (let i = 0; i < 6; i++) window.__shorts.timeline.toggleSnap(false);
            }""")
            page.wait_for_timeout(100)
            info2 = page.evaluate("""() => {
                const nodes = Array.from(document.querySelectorAll('#toastWrap .toast'));
                return { count: nodes.length, texts: nodes.map(n => n.textContent) };
            }""")
            check("다른 키 토스트는 따로 1개(총 2개)", info2["count"] == 2, str(info2["texts"]))

            # 시간이 지나면 갱신된 타이머로 사라진다
            page.wait_for_timeout(1500)
            left = page.evaluate("() => document.querySelectorAll('#toastWrap .toast').length")
            check("1.2초 뒤 줌 토스트는 사라짐", left <= 1, f"{left}개 남음")

            # ---------------------------------------------------------- 2) V1 비었을 때 자동 저장
            print("\n· [P1] V1 이 비고 V2 레이어만 있어도 자동 저장본이 지워지지 않는다")
            saved = page.evaluate("""async (raw) => {
                const p = SE.state.fromJSON(raw);
                const ok = await SE.storage.saveProjectNow(p);
                const loaded = await SE.storage.loadProject();
                const layer = loaded && loaded.project
                    ? SE.state.trackItems(loaded.project, SE.state.tracksOf(loaded.project, 'video').find(t => t.legacy !== 'clips'))
                    : [];
                return {
                    saved: ok === true,
                    loaded: !!loaded,
                    clips: loaded && loaded.project ? loaded.project.clips.length : -1,
                    layers: layer.length,
                    tlStart: layer.length ? layer[0].tlStart : null,
                    scale: layer.length ? layer[0].scale : null,
                };
            }""", v3_only_layer())
            check("자동 저장 성공", saved["saved"] is True, str(saved))
            check("다시 읽었을 때 프로젝트가 남아 있다", saved["loaded"] is True, str(saved))
            check("V1 클립 0개 · V2 레이어 1개 유지",
                  saved["clips"] == 0 and saved["layers"] == 1, str(saved))
            check("레이어 좌표 유지(tlStart 1.5 · scale 0.4)",
                  saved["tlStart"] == 1.5 and saved["scale"] == 0.4, str(saved))

            # ---------------------------------------------------------- 7) 같은 원본 두 클립
            print("\n· [P2] 같은 원본(mediaId)을 쓰는 두 클립이 독립 <video> 로 재생된다")
            page.evaluate("""async (url) => {
                const res = await fetch(url);
                const blob = await res.blob();
                const file = new File([blob], 'clip_landscape.mp4', { type: blob.type || 'video/mp4' });
                window.__m = await SE.library.add(file, { id: 'dup1', persist: false });
            }""", f"{base}/tests/media/clip_landscape.mp4")
            dup = page.evaluate("""async () => {
                const item = SE.library.get('dup1');
                const a = SE.media.sourceFor({ id: 'clipA', mediaId: 'dup1', kind: 'video' }, 'clip');
                const b = SE.media.sourceFor({ id: 'clipB', mediaId: 'dup1', kind: 'video' }, 'clip');
                const sameAgain = SE.media.sourceFor({ id: 'clipA', mediaId: 'dup1', kind: 'video' }, 'clip');
                const seekTo = (el, t) => new Promise((res) => {
                    if (Math.abs(el.currentTime - t) < 0.05) return res();
                    el.addEventListener('seeked', () => res(), { once: true });
                    el.currentTime = t;
                    setTimeout(res, 3000);
                });
                await seekTo(a, 0.5);
                await seekTo(b, 2.5);
                return {
                    distinct: a !== b,
                    shared: a === item.video || b === item.video,
                    stable: a === sameAgain,
                    ta: Math.round(a.currentTime * 10) / 10,
                    tb: Math.round(b.currentTime * 10) / 10,
                };
            }""")
            check("클립별로 다른 <video> 요소", dup["distinct"] is True, str(dup))
            check("공유 요소(item.video)를 쓰지 않는다", dup["shared"] is False, str(dup))
            check("같은 클립은 같은 요소(재사용)", dup["stable"] is True, str(dup))
            check("서로 다른 시점 유지(0.5 vs 2.5초)",
                  abs(dup["ta"] - 0.5) < 0.25 and abs(dup["tb"] - 2.5) < 0.25, str(dup))

            # 실제 재생 엔진도 클립별 요소로 프레임을 잡는지 (V1·V2 같은 원본, 다른 시점)
            engine = page.evaluate("""async () => {
                const raw = {
                    app: 'shorts-editor', version: 3, aspect: '9:16',
                    output: { width: 1080, height: 1920, fps: 30 },
                    audio: { volume: 1, muted: false },
                    bgm: { volume: 0.3, loop: true, muted: false, name: '', mediaId: '' },
                    clips: [{ id: 'V1a', kind: 'video', mediaId: 'dup1', start: 0, end: 2, speed: 1 }],
                    subtitles: [], pips: [], sfx: [],
                    tracks: [
                        { id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips', items: [] },
                        { id: 'v2', type: 'video', name: 'V2', order: 2, legacy: null, items: [{
                            id: 'L1', kind: 'video', mediaId: 'dup1', start: 2, end: 4, speed: 1,
                            tlStart: 0, trackId: 'v2', x: 0.5, y: 0.5, scale: 1 }] },
                        { id: 's1', type: 'subtitle', name: 'S1', order: 1, legacy: 'subtitles', items: [] },
                        { id: 'a1', type: 'audio', name: 'A1', order: 1, legacy: 'bgm', items: [] },
                        { id: 'sfx', type: 'audio', name: 'SFX', order: 3, legacy: 'sfx', items: [] },
                    ],
                };
                const project = SE.state.fromJSON(raw);
                SE.ui.applyProject(project);
                const layerTrack = SE.state.tracksOf(project, 'video').find(t => t.legacy !== 'clips');
                const layerItem = SE.state.trackItems(project, layerTrack)[0];
                const v1el = SE.media.sourceFor(project.clips[0], 'clip');
                const layerEl = SE.media.sourceFor(layerItem, 'clip');
                /* 새 슬롯 <video> 는 메타데이터가 준비돼야 seek 가 먹는다 */
                for (let i = 0; i < 100; i++) {
                    if (v1el && layerEl && v1el.readyState >= 1 && layerEl.readyState >= 1
                        && Number.isFinite(v1el.duration) && Number.isFinite(layerEl.duration)) break;
                    await new Promise(r => setTimeout(r, 100));
                }
                window.__shorts.player.seek(0.6);
                await new Promise(r => setTimeout(r, 800));
                window.__shorts.player.sync(true);
                await new Promise(r => setTimeout(r, 400));
                return {
                    distinct: v1el !== layerEl,
                    ta: Math.round((v1el.currentTime || 0) * 10) / 10,
                    tb: Math.round((layerEl.currentTime || 0) * 10) / 10,
                };
            }""")
            check("V1·V2 같은 원본 — 재생 요소 분리", engine["distinct"] is True, str(engine))
            check("V1 은 0.6초 · V2 는 2.6초 프레임",
                  abs(engine["ta"] - 0.6) < 0.3 and abs(engine["tb"] - 2.6) < 0.3, str(engine))

            # ------------------------------------------------- 항목 3) 삭제한 레이어 <video> 잔존
            print("\n· [P2] 재생 중 레이어·PIP 를 지우면 슬롯 <video> 도 멈추고 사라진다")
            page.evaluate("""async () => {
                const raw = {
                    app: 'shorts-editor', version: 3, aspect: '9:16',
                    output: { width: 1080, height: 1920, fps: 30 },
                    audio: { volume: 1, muted: false },
                    bgm: { volume: 0.3, loop: true, muted: false, name: '', mediaId: '' },
                    clips: [{ id: 'V1a', kind: 'video', mediaId: 'dup1', start: 0, end: 4, speed: 1 }],
                    subtitles: [], sfx: [],
                    pips: [{ id: 'P1', mediaId: 'dup1', name: 'pip', kind: 'video', start: 0, duration: 3,
                             x: 0.75, y: 0.25, scale: 0.3, opacity: 1 }],
                    tracks: [
                        { id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips', items: [] },
                        { id: 'v2', type: 'video', name: 'V2', order: 2, legacy: null, items: [{
                            id: 'L1', kind: 'video', mediaId: 'dup1', start: 0, end: 3, speed: 1,
                            tlStart: 0, trackId: 'v2', x: 0.5, y: 0.5, scale: 0.5 }] },
                        { id: 's1', type: 'subtitle', name: 'S1', order: 1, legacy: 'subtitles', items: [] },
                        { id: 'a1', type: 'audio', name: 'A1', order: 1, legacy: 'bgm', items: [] },
                        { id: 'sfx', type: 'audio', name: 'SFX', order: 3, legacy: 'sfx', items: [] },
                    ],
                };
                const project = SE.state.fromJSON(raw);
                SE.ui.applyProject(project);
                const layerTrack = SE.state.tracksOf(project, 'video').find(t => t.legacy !== 'clips');
                window.__layer = SE.state.trackItems(project, layerTrack)[0];
                window.__pip = project.pips[0];
                window.__clip = project.clips[0];
                window.__layerEl = SE.media.sourceFor(window.__layer, 'clip');
                window.__pipEl = SE.media.sourceFor(window.__pip, 'pip');
                window.__clipEl = SE.media.sourceFor(window.__clip, 'clip');
                for (let i = 0; i < 100; i++) {
                    if (window.__layerEl.readyState >= 1) break;
                    await new Promise(r => setTimeout(r, 50));
                }
                window.__shorts.player.seek(0.4);
                window.__shorts.player.play();
            }""")
            page.wait_for_timeout(700)
            playing = page.evaluate("""() => ({
                layerPaused: window.__layerEl.paused, pipPaused: window.__pipEl.paused,
                layerT: Math.round(window.__layerEl.currentTime * 10) / 10,
                playing: window.__shorts.player.playing }) """)
            check("재생 중 — 레이어·PIP 슬롯 <video> 가 재생되고 있다",
                  playing["layerPaused"] is False and playing["pipPaused"] is False and playing["playing"] is True,
                  str(playing))

            page.evaluate("""() => window.__shorts.player.pause()""")
            removed = page.evaluate("""() => {
                const item = SE.library.get('dup1');
                SE.ui.select('layer', 'L1');
                SE.ui.deleteSelection();
                const layerStill = item.surfaces ? item.surfaces.has('clip:L1') : false;
                const inDom = !!document.querySelector('[data-xynx-slot="clip:L1"]');
                const layerAlive = window.__layerEl.paused;
                SE.ui.select('pip', 'P1');
                SE.ui.deleteSelection();
                const pipStill = item.surfaces ? item.surfaces.has('pip:P1') : false;
                SE.ui.select('clip', 'V1a');
                SE.ui.deleteSelection();
                const clipStill = item.surfaces ? item.surfaces.has('clip:V1a') : false;
                return { layerStill, inDom, layerAlive, pipStill, clipStill,
                         left: item.surfaces ? item.surfaces.size : 0,
                         project: { layers: (window.__shorts.project.pips || []).length,
                                    clips: window.__shorts.project.clips.length } };
            }""")
            check("삭제한 레이어 슬롯 <video> 가 map·DOM 에서 사라진다",
                  removed["layerStill"] is False and removed["inDom"] is False, str(removed))
            check("삭제한 레이어 <video> 는 pause 상태", removed["layerAlive"] is True, str(removed))
            check("삭제한 PIP·클립 슬롯 <video> 도 함께 정리된다",
                  removed["pipStill"] is False and removed["clipStill"] is False, str(removed))

            # ------------------------------------------------- 항목 2) V1 없이 PIP·레이어만
            print("\n· [P2] V1 클립이 없고 PIP·V2 레이어만 있어도 FFmpeg 내보내기를 시작한다")
            calls = page.evaluate("""async () => {
                const raw = {
                    app: 'shorts-editor', version: 3, aspect: '9:16',
                    output: { width: 1080, height: 1920, fps: 30 },
                    audio: { volume: 1, muted: false },
                    bgm: { volume: 0.3, loop: true, muted: false, name: '', mediaId: '' },
                    clips: [], subtitles: [], sfx: [],
                    pips: [{ id: 'P1', mediaId: 'dup1', name: 'pip', kind: 'video', start: 0, duration: 2,
                             x: 0.75, y: 0.25, scale: 0.3, opacity: 1 }],
                    tracks: [
                        { id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips', items: [] },
                        { id: 'v2', type: 'video', name: 'V2', order: 2, legacy: null, items: [{
                            id: 'L1', kind: 'video', mediaId: 'dup1', start: 0, end: 2, speed: 1,
                            tlStart: 0, trackId: 'v2', x: 0.5, y: 0.5, scale: 0.5 }] },
                        { id: 's1', type: 'subtitle', name: 'S1', order: 1, legacy: 'subtitles', items: [] },
                        { id: 'a1', type: 'audio', name: 'A1', order: 1, legacy: 'bgm', items: [] },
                        { id: 'sfx', type: 'audio', name: 'SFX', order: 3, legacy: 'sfx', items: [] },
                    ],
                };
                SE.ui.applyProject(SE.state.fromJSON(raw));
                window.__calls = [];
                window.__orig = { renderLocal: SE.exporters.renderLocal,
                                  downloadBlob: SE.exporters.downloadBlob };
                SE.exporters.renderLocal = async (opts) => {
                    window.__calls.push({ files: (opts.files || []).length,
                                          pips: (opts.pipFiles || []).length,
                                          tracks: (opts.trackFiles || []).length });
                    return { blob: new Blob(['x'], { type: 'video/mp4' }), filename: 'x.mp4' };
                };
                SE.exporters.downloadBlob = () => {};
                window.__shorts.engine = { ok: true, url: location.origin,
                    info: { status: 'ok', features: { subtitlesAss: true } } };
                window.__toasts = [];
                await SE.ui.runExport('local');
                window.__toasts = [...document.querySelectorAll('#toastWrap .toast')].map(t => t.textContent);
                SE.exporters.renderLocal = window.__orig.renderLocal;
                SE.exporters.downloadBlob = window.__orig.downloadBlob;
                return { calls: window.__calls, toasts: window.__toasts };
            }""")
            check("PIP·레이어만 있어도 FFmpeg 내보내기가 실행된다",
                  len(calls["calls"]) == 1 and calls["calls"][0]["pips"] == 1
                  and calls["calls"][0]["files"] == 0, str(calls)[:200])
            check("V1 클립이 없다고 막지 않는다",
                  not any("V1" in str(t) or "미디어가 없" in str(t) for t in calls["toasts"]),
                  str(calls["toasts"])[:160])

            # ------------------------------------------------- 항목 6) libass 미지원 경고
            print("\n· [P2] 엔진 /health 가 libass 미지원이라 하면 편집기에 경고가 뜬다")
            no_libass = {
                "status": "ok", "ok": True, "service": "xynx-editor-renderer", "version": "1.7.0",
                "ffmpeg": "/usr/bin/ffmpeg", "ffmpegVersion": "ffmpeg version 6.1 Copyright (c) 2000-2023",
                "font": {"family": "sans-serif", "file": ""},
                "warnings": ["이 ffmpeg 빌드에는 libass 자막 필터(ass/subtitles)가 없습니다 — "
                             "자막이 있는 프로젝트는 렌더할 수 없습니다. libass 포함 ffmpeg 로 다시 설치하세요."],
                "features": {"multiClip": True, "subtitlesAss": False, "assFilter": False,
                             "subtitlesFilter": False, "subtitleFilter": "", "bgm": True, "pip": True},
            }
            page.route("**/health", lambda route: route.fulfill(
                status=200, content_type="application/json",
                body=json.dumps(no_libass, ensure_ascii=False)))
            page.evaluate("""async () => { await SE.ui.refreshEngine(false); }""")
            page.wait_for_timeout(250)
            badge = page.evaluate("""() => ({ cls: document.getElementById('engineBadge').className,
                title: document.getElementById('engineBadge').title })""")
            check("엔진 배지가 경고(warn) 상태", "warn" in badge["cls"], badge["cls"])
            check("배지 툴팁에 libass 안내", "libass" in (badge["title"] or ""), badge["title"][:120])

            pop = page.evaluate("""() => { SE.ui.openEngineSettings();
                return { text: document.getElementById('engineStatus').textContent,
                        cls: document.getElementById('engineStatus').className }; }""")
            check("엔진 설정 팝오버에 libass 경고",
                  "libass" in pop["text"] and "warn" in pop["cls"], f"{pop['cls']} · {pop['text'][:90]}")
            page.evaluate("() => SE.ui.closeEngineSettings()")

            sheet = page.evaluate("""() => { SE.ui.openExportSheet();
                const note = document.querySelector('.sheet-note.warn');
                return { warn: !!note, text: note ? note.textContent : '' }; }""")
            check("내보내기 시트에 libass 미지원 경고",
                  sheet["warn"] is True and "libass" in sheet["text"], sheet["text"][:100])
            page.evaluate("() => SE.ui.closeSheet()")

            blocked = page.evaluate("""async () => {
                document.getElementById('renderModal').hidden = true;   /* 앞선 내보내기 모달 정리 */
                const project = window.__shorts.project;
                project.subtitles = [{ id: 's1', start: 0, end: 2, text: '자막', x: 0.5, y: 0.8,
                                       fontSize: 60, color: '#FFFFFF', background: 'box' }];
                project.clips = [{ id: 'v1c', kind: 'video', mediaId: 'dup1', start: 0, end: 2, speed: 1 }];
                SE.ui.commit();
                await SE.ui.runExport('local');
                const toasts = [...document.querySelectorAll('#toastWrap .toast')].map(t => t.textContent);
                return { modal: !document.getElementById('renderModal').hidden, toasts,
                         busy: !!window.__shorts.exporting };
            }""")
            check("자막이 있는데 libass 미지원이면 FFmpeg 내보내기를 시작하지 않는다",
                  blocked["modal"] is False and blocked["busy"] is False
                  and any("libass" in str(t) for t in blocked["toasts"]),
                  str(blocked["toasts"])[:160])
            page.unroute("**/health")

            check("콘솔 페이지 오류 0", not errors, "; ".join(errors[:3]))

            if args.keep:
                page.screenshot(path=os.path.join(ROOT, "tests", "out", "review-browser.png"))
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
