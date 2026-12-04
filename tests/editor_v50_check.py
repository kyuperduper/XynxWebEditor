#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v50 검증 — ① 페이드가 걸린 분리 오디오의 AudioBuffer 재생 ② '이 프로젝트 캐시 비우기 (편집본 유지)'
(Playwright Chromium · 1280×800)

확인 항목
  1. 실제 영상(samples/sample-2.mp4)을 가져와 썸네일·파형 캐시와 함께 기기에 저장한다
  2. 영상에서 분리한 오디오에 페이드가 걸려 있으면 재생 시 원본 AudioBuffer 로 재생한다
     (mixer.audioBuffers / bufSources 에 잡히고, <video> 요소는 만들지 않는다)
  3. '저장 상태' 시트에 이 프로젝트 미디어 캐시 개수·용량과
     '이 프로젝트 캐시 비우기 (편집본 유지)' 버튼이 나온다
  4. 버튼 → 확인 → 실행하면 STORE_MEDIA 캐시가 비워지고, 타임라인 클립·자막은 그대로 남는다
  5. 메모리 쪽(라이브러리 항목·믹서 AudioBuffer)도 함께 비워지고 안내 토스트가 뜬다
  6. 새로고침해도 편집본(클립·자막)이 살아 있고, 원본은 '누락된 원본 연결'로 다시 붙일 수 있다
  7. 콘솔 오류 0

사용:
  python3 tests/editor_v50_check.py [--shot] [--base https://kyuperduper.github.io/XynxWebEditor/web/]
필요: playwright(python) + chromium
환경변수: XYNX_CHROME · XYNX_CHROME_ARGS
"""
from __future__ import annotations

import argparse
import http.server
import os
import socket
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
CHROME = os.environ.get("XYNX_CHROME", "")
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    if cond:
        PASS.append(name)
        print(f"  ✅ {name}{(' — ' + detail) if detail else ''}")
    else:
        FAIL.append(name + ((" — " + detail) if detail else ""))
        print(f"  ❌ {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_ready(page) -> None:
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=40000)
    page.wait_for_timeout(300)


def clear_all(page) -> None:
    for _ in range(3):
        page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")
        page.evaluate("""async () => {
          try { await SE.ui.clearSavedState({}); } catch (e) {}
          try { await SE.storage.clearAll(); } catch (e) {}
          try { localStorage.clear(); } catch (e) {}
        }""")
        page.reload(wait_until="load")
        wait_ready(page)
        page.wait_for_timeout(400)
        if page.evaluate("() => (window.__shorts.project.clips || []).length") == 0:
            return


# ── 실제 파일 하나를 라이브러리에 올려 기기에 저장한다 ─────────────
ADD_MEDIA = r"""
async (name) => {
  const res = await fetch('samples/' + name);
  const blob = await res.blob();
  const file = new File([blob], name, { type: 'video/mp4' });
  const item = await SE.library.add(file, { persist: true });
  SE.ui.applyProject(window.__shorts.project);
  return { id: item.id, dur: +(item.duration || 0).toFixed(2), thumb: !!item.thumb, saved: item.saved !== false, error: item.error || '' };
}
"""

BUILD = r"""
([mediaId, dur]) => {
  const S = SE.state;
  const src = Math.max(4, dur || 4);
  const p = S.createProject();
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: mediaId, name: 'sample-2.mp4',
    sourceDuration: src, start: 0, end: 3, speed: 1, volume: 1, fadeIn: 0.6, fadeOut: 0.6 }));
  S.syncTracks(p);
  S.detachClipAudio(p, 'c1');          /* A 트랙에 분리 오디오(페이드 0.6초) */
  p.subtitles.push(S.normalizeSubtitle({ id: 's1', text: '자막 남는지', start: 0.4, end: 2.4 }, p));
  S.syncTracks(p);
  SE.ui.applyProject(S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p)))));
  window.__shorts.timeline.setZoom(1);
  window.__shorts.player.seek(0);
  document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
  const P = window.__shorts.project;
  const audioTracks = S.tracksOf(P, 'audio').filter(t => !t.legacy);
  const audioItems = audioTracks.reduce((n, t) => n + S.trackItems(P, t).length, 0);
  return { clips: P.clips.length, subs: (P.subtitles || []).length, audioItems: audioItems };
}
"""

STATE = r"""
(mediaId) => {
  const m = window.__shorts.mixer;
  const P = window.__shorts.project;
  const S = SE.state;
  const audioTracks = S.tracksOf(P, 'audio').filter(t => !t.legacy);
  return {
    clips: (P.clips || []).length,
    subs: (P.subtitles || []).length,
    audioItems: audioTracks.reduce((n, t) => n + S.trackItems(P, t).length, 0),
    buffers: m.audioBuffers.size,
    sources: m.bufSources.size,
    els: m.els.size,
    libCount: SE.library.list().length,
    libHas: SE.library.has(mediaId),
  };
}
"""

TOASTS = "() => [...document.querySelectorAll('#toastWrap .toast')].map(e => e.textContent)"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/50~51 저장")
    ap.add_argument("--base", default="", help="배포된 주소로 검사 (예: https://kyuperduper.github.io/XynxWebEditor/web/)")
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
    else:
        port = free_port()
        handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=WEB, **kw)  # noqa: E731
        httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
        httpd.daemon_threads = True
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}/"

    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {"args": ["--autoplay-policy=no-user-gesture-required", "--mute-audio", *CHROME_ARGS]}
        if CHROME:
            kw["executable_path"] = CHROME
        browser = pw.chromium.launch(**kw)
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        page.goto(base, wait_until="load")
        wait_ready(page)
        clear_all(page)

        # ── 1. 실제 미디어 저장 ─────────────────────────────────────
        print("\n[1] 실제 영상을 기기에 저장 (미디어 캐시 만들기)")
        media = page.evaluate(ADD_MEDIA, "sample-2.mp4")
        page.wait_for_timeout(500)
        check("영상을 라이브러리에 올렸다", bool(media.get("id")) and not media.get("error"), str(media))
        stored = page.evaluate("async (id) => (await SE.storage.listMedia()).map(m => ({ id: m.id, size: m.size }))", media["id"])
        check("STORE_MEDIA 에 저장됐다", any(m["id"] == media["id"] for m in stored), str(stored))
        check("썸네일 캐시가 있다", media.get("thumb") is True)

        # ── 2. 편집본 만들기 ────────────────────────────────────────
        print("\n[2] 클립 · 분리 오디오(페이드) · 자막으로 편집본 만들기")
        built = page.evaluate(BUILD, [media["id"], media.get("dur") or 4])
        page.wait_for_timeout(500)
        page.evaluate("() => SE.ui.closeSheet()")
        check("클립 1 · 자막 1 · 오디오 블록 1",
              built["clips"] == 1 and built["subs"] == 1 and built["audioItems"] == 1, str(built))
        saved = page.evaluate("""async () => { const r = await SE.storage.saveProjectNow(window.__shorts.project); return !!(r && (r.ok || r === true)); }""")
        check("프로젝트를 기기에 저장했다", saved is True)

        # ── 3. 분리 오디오는 AudioBuffer 로 재생 ───────────────────
        print("\n[3] 페이드 분리 오디오 — AudioBuffer 재생")
        page.evaluate("() => { window.__shorts.player.seek(0.2); window.__shorts.player.play(); }")
        page.wait_for_timeout(900)
        audio = page.evaluate("""() => ({
          ctx: (SE.sfx.sharedContext() || {}).state,
          buffers: window.__shorts.mixer.audioBuffers.size,
          sources: window.__shorts.mixer.bufSources.size,
          els: window.__shorts.mixer.els.size,
          elPaused: (() => { const e = window.__shorts.mixer.element(window.__shorts.project.clips[0].mediaId); return e ? e.paused : null; })(),
          elMuted: (() => { const e = window.__shorts.mixer.element(window.__shorts.project.clips[0].mediaId); return e ? e.muted : null; })(),
          failed: [...window.__shorts.mixer.bufferFailed],
        })""")
        page.evaluate("() => window.__shorts.player.pause()")
        page.wait_for_timeout(200)
        check("AudioContext 가 running", audio["ctx"] == "running", str(audio))
        check("원본 오디오를 AudioBuffer 로 캐시했다", audio["buffers"] == 1, str(audio))
        check("BufferSource 로 재생 중", audio["sources"] == 1, str(audio))
        check("버퍼가 소리를 내면 요소는 세워 둔다 (v52: 디코딩 중에만 요소로 먼저 재생)",
              audio["els"] == 0 or (audio["elPaused"] is True and audio["elMuted"] is True), str(audio))
        paused = page.evaluate("() => window.__shorts.mixer.bufSources.size")
        check("일시정지하면 BufferSource 를 멈춘다", paused == 0, f"sources={paused}")

        # ── 4. 저장 상태 시트 ───────────────────────────────────────
        print("\n[4] 저장 상태 시트 — 미디어 캐시 안내 · 버튼")
        page.evaluate("() => SE.ui.openStorageSheet()")
        page.wait_for_timeout(700)
        body = page.evaluate("() => document.getElementById('sheetBody').textContent")
        check("'이 프로젝트 캐시 비우기 (편집본 유지)' 버튼이 있다", "이 프로젝트 캐시 비우기" in body)
        check("미디어 개수·용량을 보여 준다", "이 프로젝트의 미디어" in body and "1개" in body, body[:120].replace("\n", " "))
        has_btn = page.evaluate("() => !!document.getElementById('btnClearCache') && !document.getElementById('btnClearCache').disabled")
        check("캐시가 있으면 버튼이 활성", has_btn is True)
        check("'원본 다시 연결' 버튼도 있다", page.evaluate("() => !!document.getElementById('btnRelinkMedia')") is True)
        if args.shot:
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "50-storage-cache.png"))

        # ── 5. 캐시 비우기 ──────────────────────────────────────────
        print("\n[5] '이 프로젝트 캐시 비우기 (편집본 유지)' 실행")
        blocks_before = page.evaluate("() => ({ clips: document.querySelectorAll('#tlLanes .clip-block').length, subs: document.querySelectorAll('#tlLanes .sub-block').length, audio: document.querySelectorAll('#tlLanes .aitem-block').length })")
        page.click("#btnClearCache")
        page.wait_for_timeout(200)
        check("확인 단계가 나온다", page.evaluate("() => !!document.getElementById('btnClearCacheGo')") is True)
        page.click("#btnClearCacheGo")
        page.wait_for_timeout(1200)
        toasts = page.evaluate(TOASTS)
        check("안내 토스트 — 캐시를 비웠고 편집본은 그대로", any("캐시를 비웠습니다" in t and "편집본" in t for t in toasts), str(toasts[-1:]))

        after = page.evaluate(STATE, media["id"])
        blocks_after = page.evaluate("() => ({ clips: document.querySelectorAll('#tlLanes .clip-block').length, subs: document.querySelectorAll('#tlLanes .sub-block').length, audio: document.querySelectorAll('#tlLanes .aitem-block').length })")
        check("타임라인 클립이 남아 있다", after["clips"] == 1 and blocks_after["clips"] == blocks_before["clips"], f'{blocks_before} → {blocks_after}')
        check("자막이 남아 있다", after["subs"] == 1 and blocks_after["subs"] == blocks_before["subs"], f'{blocks_before["subs"]} → {blocks_after["subs"]}')
        check("오디오 블록(편집본)도 남아 있다", after["audioItems"] == 1 and blocks_after["audio"] == blocks_before["audio"])
        remaining = page.evaluate("async () => (await SE.storage.listMedia()).map(m => m.id)")
        check("STORE_MEDIA 캐시가 비워졌다", media["id"] not in remaining, str(remaining))
        check("메모리 라이브러리에서도 빠졌다", after["libHas"] is False and after["libCount"] == 0, str(after))
        check("믹서 AudioBuffer 캐시도 비워졌다", after["buffers"] == 0, str(after))
        body2 = page.evaluate("() => document.getElementById('sheetBody').textContent")
        check("시트가 현재 캐시(0개)로 갱신된다", "이 프로젝트의 미디어" in body2 and "0개" in body2, body2[:140].replace("\n", " "))
        if args.shot:
            page.screenshot(path=os.path.join(ROOT, "screenshots", "51-storage-cache-cleared.png"))

        # ── 6. 새로고침 후에도 편집본 유지 ─────────────────────────
        print("\n[6] 새로고침 — 편집본은 남고 원본은 다시 연결할 수 있다")
        page.evaluate("() => SE.ui.closeSheet()")
        page.evaluate("() => SE.ui.flushSave()")
        page.wait_for_timeout(600)
        page.reload(wait_until="load")
        wait_ready(page)
        page.wait_for_timeout(900)
        reload = page.evaluate("""() => ({
          clips: (window.__shorts.project.clips || []).length,
          subs: (window.__shorts.project.subtitles || []).length,
          lib: SE.library.list().length,
          sheet: (document.getElementById('sheetTitle') || {}).textContent || '',
          sheetOpen: !document.getElementById('sheetLayer').hidden,
        })""")
        check("편집본(클립·자막)이 살아 있다", reload["clips"] == 1 and reload["subs"] == 1, str(reload))
        check("원본은 라이브러리에 없다", reload["lib"] == 0, str(reload))
        check("'누락된 원본 연결'로 다시 붙일 수 있다", reload["sheetOpen"] and "누락" in reload["sheet"], str(reload))

        # ── 7. 콘솔 오류 ───────────────────────────────────────────
        print("\n[7] 콘솔 오류")
        noisy = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower() and "manifest" not in e.lower()]
        check("콘솔 오류 0", not noisy, "; ".join(noisy[:3]))

        browser.close()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  ❌ " + f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
