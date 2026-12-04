#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v54 검증 — 소리 계곡 루프(에코) · V1+V2 겹침 버벅임 · 페이드 트랙 무음 보완 (Playwright Chromium · 1280×800)

v53 까지 _apply 는 재생 중 드리프트가 0.22초만 넘어도 <video>.currentTime 을 다시 썼다. iOS 는
currentTime 을 다시 쓰면 디코더·오디오 파이프라인을 새로 세워 소리가 계곡처럼 되감기며 반복됐고,
_checkUnmute 도 같은 위치를 다시 써서 스스로 되감기를 만들었다. V2 가 화면을 덮고 있어도 다음 V1
클립 프리롤(세 번째 <video>)을 돌려 디코더가 과부하됐다. 페이드 트랙은 lib.file 이 없으면
(url 만 남은 복원 프로젝트) 디코딩을 포기해 요소 경로로 떨어졌다.

확인 항목
  1. 재생 중 재시크 임계치 0.45초(v55) — 0.4초 드리프트로는 시크하지 않고, 1.4초는 맞춘다
  2. 요소별 재시크 쿨다운 0.8초(v55) — 바로 이어서 또 어긋나도 다시 시크하지 않는다
  3. _checkUnmute 는 currentTime 을 되쓰지 않는다 (play() 재시도만)
  4. V2 가 화면 전체를 덮으면 다음 V1 클립 프리롤을 중단하고, 덮임이 끝나면 다시 준비한다
  5. lib.url 만 있는 오디오(복원 프로젝트)도 fetch → AudioBuffer 로 울린다
  6. 요소 폴백 재생 시작에 volume 0 을 먼저 쓰지 않는다 (페이드 곡선 값으로 시작)
  7. 서비스 워커 캐시 xynx-studio-shell-v54 이상 · 콘솔 오류 0

사용:
  python3 tests/editor_v54_check.py [--shot] [--base https://kyuperduper.github.io/XynxWebEditor/web/]
필요: playwright(python) + chromium
환경변수: XYNX_CHROME · XYNX_CHROME_ARGS
"""
from __future__ import annotations

import argparse
import http.server
import os
import re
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


# ── 실제 영상 · 불투명 커버 · 8초 WAV 를 라이브러리에 올린다 ─────────
ADD_MEDIA = r"""
async (name) => {
  const res = await fetch('samples/' + name);
  const blob = await res.blob();
  const file = new File([blob], name, { type: 'video/mp4' });
  const item = await SE.library.add(file, { persist: true });
  SE.ui.applyProject(window.__shorts.project);
  return { id: item.id, dur: +(item.duration || 0).toFixed(2), error: item.error || '' };
}
"""

ADD_COVER = r"""
async () => {
  const c = document.createElement('canvas');
  c.width = 1080; c.height = 1920;
  const g = c.getContext('2d');
  g.fillStyle = '#123456'; g.fillRect(0, 0, 1080, 1920);
  const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
  const file = new File([blob], 'cover.png', { type: 'image/png' });
  const item = await SE.library.add(file, { persist: true });
  return { id: item.id, w: item.width || 0, h: item.height || 0, error: item.error || '' };
}
"""

ADD_AUDIO = r"""
async (secs) => {
  const sr = 44100, ch = 1, n = Math.round(sr * secs);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * ch * 2, true); v.setUint16(32, ch * 2, true);
  v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / sr * 440 * Math.PI * 2) * 9000), true);
  const file = new File([buf], 'voice.wav', { type: 'audio/wav' });
  const item = await SE.library.add(file, { persist: true });
  SE.ui.applyProject(window.__shorts.project);
  return { id: item.id, dur: +(item.duration || 0).toFixed(2), kind: item.kind || '', error: item.error || '' };
}
"""

# ── V1 두 클립 + (선택) 화면 전체를 덮는 V2 커버 ────────────────────
BUILD_CLIPS = r"""
([mid, coverId]) => {
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: mid, name: 'sample-2.mp4',
    sourceDuration: 4, start: 0, end: 2, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0 }));
  p.clips.push(S.createClip({ id: 'c2', kind: 'video', mediaId: mid, name: 'sample-2.mp4',
    sourceDuration: 4, start: 0, end: 2, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0 }));
  S.syncTracks(p);
  if (coverId) {
    const v2 = S.addTrack(p, 'video');
    v2.items.push(S.normalizeLayerItem({ id: 'L1', kind: 'image', mediaId: coverId, name: 'cover.png',
      tlStart: 0, start: 0, end: 4, x: 0.5, y: 0.5, scale: 1, width: 1080, height: 1920,
      trackId: v2.id, opacity: 1 }));
  }
  S.syncTracks(p);
  SE.ui.applyProject(S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p)))));
  window.__shorts.player.pause();
  window.__shorts.player.seek(0);
  document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
  const P = window.__shorts.project;
  return { clips: P.clips.length, layers: S.videoLayers(P, 1).length };
}
"""

REMOVE_COVER = r"""
() => {
  const P = window.__shorts.project;
  const tr = P.tracks.find(t => t.items && t.items.some(it => it.id === 'L1'));
  if (!tr) return false;
  tr.items.length = 0;
  SE.state.syncTracks(P);
  return true;
}
"""

# ── V1 클립 + A2 페이드 오디오 (라이브러리 file 만 url 로 바꿔 복원 상황을 흉내낸다)
BUILD_FADE = r"""
([mid, audioId]) => {
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: mid, name: 'sample-2.mp4',
    sourceDuration: 4, start: 0, end: 4, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0 }));
  S.syncTracks(p);
  const a = S.addTrack(p, 'audio');
  a.items.push(S.normalizeAudioItem({ id: 'ait1', mediaId: audioId, name: 'voice.wav',
    start: 0, duration: 8, trimStart: 0, trimEnd: 8, sourceDuration: 8, loop: false,
    volume: 1, muted: false, fadeIn: 1, fadeOut: 1, trackId: a.id }));
  S.syncTracks(p);
  SE.ui.applyProject(S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p)))));
  window.__shorts.player.pause();
  window.__shorts.player.seek(0);
  document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
  return { clips: window.__shorts.project.clips.length };
}
"""

# ── 라이브러리에서 file 을 숨긴다 (IndexedDB 복원 프로젝트: url 만 남음) ──
PATCH_URL_ONLY = r"""
(on) => {
  if (!window.__origLibGet) window.__origLibGet = SE.library.get.bind(SE.library);
  window.__libUrlOnly = !!on;
  SE.library.get = (id) => {
    const r = window.__origLibGet(id);
    if (!window.__libUrlOnly || !r) return r;
    const copy = Object.assign({}, r);
    copy.file = null;
    return copy;
  };
  return true;
}
"""

MANUAL = r"""
() => {
  const pl = window.__shorts.player;
  pl.pause();
  pl.playing = true;
  pl._stopLoop();
  pl._resyncFor = '';
  pl._writes.seeks = 0;
  pl._writes.rates = 0;
  return true;
}
"""

# ── 재시크 임계치 · 쿨다운 ─────────────────────────────────────────
RESYNC = r"""
() => {
  const pl = window.__shorts.player;
  pl.t = 1.5;
  const m0 = pl.map(pl.t);
  const el = pl.getSource(m0.clip);
  const reset = () => { pl._resyncAt = new WeakMap(); };
  pl.sync(false);                       /* 기준 프레임 (첫 보정 소비) */
  const base = el.currentTime;
  const s0 = pl.audioState().writes.seeks;

  reset();
  el.currentTime = base - 0.4;          /* 0.4초 뒤처짐 — v53(0.22) 이면 시크했다 */
  const smallDrift = Math.abs(el.currentTime - base);
  pl.sync(false);
  const afterSmall = el.currentTime;
  const s1 = pl.audioState().writes.seeks;

  reset();
  el.currentTime = base - 1.4;          /* 1.4초 뒤처짐 — 임계 0.45 초과 */
  pl.sync(false);
  const afterBig = el.currentTime;
  const s2 = pl.audioState().writes.seeks;

  el.currentTime = base - 1.4;          /* 바로 또 어긋남 — 쿨다운(0.8초) 중 */
  pl.sync(false);
  const afterAgain = el.currentTime;
  const s3 = pl.audioState().writes.seeks;

  return {
    base: +base.toFixed(2), smallDrift: +smallDrift.toFixed(2),
    afterSmall: +afterSmall.toFixed(2), afterBig: +afterBig.toFixed(2), afterAgain: +afterAgain.toFixed(3),
    seeks: [s0, s1, s2, s3],
    playing: !!pl.playing, paused: !!el.paused,
  };
}
"""

# ── _checkUnmute 는 currentTime 을 되쓰지 않는다 ───────────────────
UNMUTE = r"""
async () => {
  const pl = window.__shorts.player;
  const m0 = pl.map(pl.t);
  const el = pl.getSource(m0.clip);
  el.pause();
  const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  let writes = 0;
  Object.defineProperty(el, 'currentTime', {
    configurable: true,
    get() { return desc.get.call(el); },
    set(v) { writes += 1; desc.set.call(el, v); },
  });
  const at = el.currentTime;
  pl._armUnmute(el);
  await new Promise((r) => setTimeout(r, 800));   /* UNMUTE_GUARD(0.6초) 경과 */
  pl._checkUnmute(el, 1);
  const out = { writes, at: +at.toFixed(2), now: +el.currentTime.toFixed(2), paused: !!el.paused };
  delete el.currentTime;
  return out;
}
"""

# ── 프리롤 — 덮인 동안 중단, 덮임이 끝나면 재개 ────────────────────
PREROLL_STATE = r"""
() => {
  const pl = window.__shorts.player;
  pl.t = 0.6;                            /* 다음 클립까지 1.4초 — 프리롤 구간 */
  pl.playing = true;
  pl.sync(false);
  const st = pl.prerollState();
  const a = pl.audioState();
  return {
    preroll: st ? { clipId: st.clipId, warm: st.warm, paused: st.paused } : null,
    occluded: a.occluded, overlap: !!a.overlap, live: a.live,
    want: a.clips.length ? !!a.clips[0].want : null,
    clipsPaused: a.clips.map(c => !!c.paused),
  };
}
"""

# ── A2 페이드 오디오 상태 (url 만 있는 복원 프로젝트) ──────────────
FADE_STATE = r"""
() => {
  const pl = window.__shorts.player;
  const mixer = window.__shorts.mixer;
  const P = window.__shorts.project;
  const tr = SE.state.tracksOf(P, 'audio').find(t => !t.legacy);
  const it = tr ? SE.state.trackItems(P, tr).find(x => x.id === 'ait1') : null;
  const mid = it ? it.mediaId : '';
  const voice = mixer.bufSources.get('ait1');
  return {
    t: +pl.currentTime().toFixed(2),
    hasBuffer: !!mixer.bufferFor(mid),
    failed: mixer.bufferFailed.has(mid),
    pending: mixer.bufferPending.has(mid),
    voices: mixer.bufSources.size,
    voiceGain: voice ? +voice.gain.gain.value.toFixed(3) : null,
    hasEl: !!mixer.element(mid),
    el: (() => { const e = mixer.element(mid); return e ? { muted: !!e.muted, volume: +Number(e.volume).toFixed(3), paused: !!e.paused } : null; })(),
    libFile: (() => { const r = SE.library.get(mid); return !!(r && r.file); })(),
  };
}
"""

PLAY = r"""
async (at) => {
  const pl = window.__shorts.player;
  try { await SE.audio.ensureRunning(); } catch (e) {}
  pl.seek(at);
  pl.play();
  return { t: +pl.currentTime().toFixed(2), playing: !!pl.playing };
}
"""

WAIT_VOICE = "(ms) => new Promise((res) => { const t0 = performance.now(); const tick = () => { const m = window.__shorts.mixer; if (m.bufSources.has('ait1')) return res(true); if (performance.now() - t0 > ms) return res(false); setTimeout(tick, 60); }; tick(); })"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/57 저장")
    ap.add_argument("--base", default="", help="배포된 주소로 검사 (예: https://kyuperduper.github.io/XynxWebEditor/web/)")
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
    else:
        port = free_port()
        handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=WEB, **kw)  # noqa: E731
        httpd = http.server.HTTPServer(("127.0.0.1", port), handler)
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

        # ── 1. 미디어 준비 ─────────────────────────────────────────
        print("\n[1] 영상 · 커버 이미지 · 8초 WAV 를 기기에 저장")
        media = page.evaluate(ADD_MEDIA, "sample-2.mp4")
        page.wait_for_timeout(400)
        check("영상을 라이브러리에 올렸다", bool(media.get("id")) and not media.get("error"), str(media))
        cover = page.evaluate(ADD_COVER)
        page.wait_for_timeout(400)
        check("1080×1920 불투명 커버를 올렸다", bool(cover.get("id")) and not cover.get("error"), str(cover))
        audio = page.evaluate(ADD_AUDIO, 8)
        page.wait_for_timeout(500)
        check("일반 오디오(WAV 8초)를 올렸다", bool(audio.get("id")) and not audio.get("error"), str(audio))

        # ── 2. 재시크 임계치 · 쿨다운 ──────────────────────────────
        print("\n[2] 재생 중 재시크 — 0.45초 임계치 · 0.8초 쿨다운 (v55)")
        built = page.evaluate(BUILD_CLIPS, [media["id"], cover["id"]])
        page.wait_for_timeout(400)
        page.evaluate("() => SE.ui.closeSheet()")
        check("V1 클립 2 · V2 커버 1", built["clips"] == 2 and built["layers"] == 1, str(built))
        page.evaluate(MANUAL)
        rs = page.evaluate(RESYNC)
        raw = rs["seeks"]
        d = [raw[1] - raw[0], raw[2] - raw[1], raw[3] - raw[2]]
        check("0.4초 드리프트로는 시크하지 않는다 (0.22 → 0.45)", d[0] == 0,
              f"시크 {d} · 0.4초 어긋남 유지 {rs['afterSmall']} (기준 {rs['base']})")
        check("1.4초 드리프트는 맞춘다", d[1] == 1,
              f"afterBig={rs['afterBig']} 시크 {d}")
        check("바로 이어진 재시크는 쿨다운에 막힌다", d[2] == 0,
              f"afterAgain={rs['afterAgain']} 시크 {d}")

        # ── 3. _checkUnmute 는 되감지 않는다 ──────────────────────
        print("\n[3] _checkUnmute — currentTime 되쓰기 없이 play() 만")
        um = page.evaluate(UNMUTE)
        check("currentTime 을 한 번도 다시 쓰지 않는다", um["writes"] == 0, str(um))
        check("재생은 다시 건다", um["paused"] is False, str(um))

        # ── 4. 프리롤 — 덮인 동안 중단 ────────────────────────────
        print("\n[4] V2 가 화면 전체를 덮으면 다음 V1 클립 프리롤을 중단")
        pre = page.evaluate(PREROLL_STATE)
        check("V1 은 V2 에 덮였다", pre["occluded"]["v1"] is True, str(pre["occluded"]))
        check("V1 은 소리가 나야 한다 (의도)", pre["want"] is True, str(pre["clipsPaused"]))
        check("덮인 동안 프리롤을 만들지 않는다 (세 번째 디코더 없음)", pre["preroll"] is None, str(pre["preroll"]))
        check("붙잡은 요소는 V1·V2 뿐 (프리롤 요소 없음)", pre["live"] <= 2, f"live={pre['live']}")
        removed = page.evaluate(REMOVE_COVER)
        page.wait_for_timeout(200)
        pre2 = page.evaluate(PREROLL_STATE)
        check("커버를 걷어냈다", removed is True)
        check("덮임이 끝나면 프리롤이 다시 준비된다", pre2["preroll"] is not None and pre2["preroll"]["clipId"] == "c2",
              str(pre2["preroll"]))
        check("덮임이 끝나면 V1 이 다시 보인다", pre2["occluded"]["v1"] is False, str(pre2["occluded"]))

        # ── 5. lib.url 만 있는 오디오도 디코딩 ────────────────────
        print("\n[5] url 만 남은 복원 프로젝트 — fetch 로 읽어 AudioBuffer 로 울린다")
        page.evaluate(BUILD_FADE, [media["id"], audio["id"]])
        page.wait_for_timeout(400)
        page.evaluate(PATCH_URL_ONLY, True)
        page.evaluate("""() => {
          const mixer = window.__shorts.mixer;
          mixer.clearAudioBufferCache();
          mixer.stopAll();
        }""")
        page.wait_for_timeout(200)
        before = page.evaluate(FADE_STATE)
        check("라이브러리 항목에서 파일을 숨겼다 (url 만)", before["libFile"] is False, str(before["libFile"]))
        page.evaluate(PLAY, 0.2)
        ready = page.evaluate(WAIT_VOICE, 5000)
        page.wait_for_timeout(200)
        st = page.evaluate(FADE_STATE)
        check("url 만 있어도 버퍼를 들인다", st["hasBuffer"] is True, str(st))
        check("디코딩 실패로 기록되지 않았다", st["failed"] is False, str(st))
        check("A2 버퍼 보이스가 울린다", ready is True and st["voices"] == 1, str(st))
        check("디코딩 뒤 요소는 세워 둔다", st["hasEl"] is False or (st["el"]["paused"] and st["el"]["muted"]), str(st["el"]))
        if args.shot:
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "57-v54-url-decode.png"))

        # ── 6. 요소 폴백 재생 시작 볼륨 ───────────────────────────
        print("\n[6] 요소 폴백 — 재생 시작에 volume 0 을 먼저 쓰지 않는다")
        page.evaluate(PATCH_URL_ONLY, False)
        page.evaluate("() => { const pl = window.__shorts.player; pl.pause(); pl.setBufferPath(false); }")
        page.wait_for_timeout(200)
        page.evaluate("""() => {
          const P = window.__shorts.project;
          const tr = SE.state.tracksOf(P, 'audio').find(t => !t.legacy);
          const it = SE.state.trackItems(P, tr).find(x => x.id === 'ait1');
          it.fadeIn = 1; it.fadeOut = 1; it.volume = 1;
          const mixer = window.__shorts.mixer;
          mixer.clearAudioBufferCache();
          mixer.stopAll();
          const el = mixer.element(it.mediaId);
          if (el) { el.pause(); el.muted = true; el.removeAttribute('src'); }
        }""")
        page.wait_for_timeout(200)
        page.evaluate(PLAY, 0.4)
        page.wait_for_timeout(60)
        st6 = page.evaluate(FADE_STATE)
        vol = (st6["el"] or {}).get("volume", -1)
        check("요소 경로로 재생한다", st6["voices"] == 0 and st6["hasEl"] is True, str(st6["voices"]))
        check("재생 시작에 muted 가 아니다", (st6["el"] or {}).get("muted") is False, str(st6["el"]))
        check("재생 시작 볼륨이 0 이 아니라 페이드 곡선 값 (≈0.4)", 0.15 <= vol < 1.0, f"volume={vol}")
        page.evaluate("() => { const pl = window.__shorts.player; pl.pause(); pl.setBufferPath(true); }")

        # ── 7. 서비스 워커 캐시 · 콘솔 ────────────────────────────
        print("\n[7] 서비스 워커 · 콘솔 오류")
        sw = page.evaluate("async () => (await (await fetch('sw.js', { cache: 'no-store' })).text())")
        hit = re.search(r"xynx-studio-shell-v(\d+)", sw)   # v54 이후 버전도 같은 검사를 통과시킨다
        check("SW 캐시가 xynx-studio-shell-v54 이상", bool(hit) and int(hit.group(1)) >= 54,
              sw[sw.find("CACHE_NAME"):sw.find("CACHE_NAME") + 60] if "CACHE_NAME" in sw else "CACHE_NAME 없음")
        noisy = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower() and "manifest" not in e.lower()]
        check("콘솔 오류 0", not noisy, "; ".join(noisy[:3]))

        browser.close()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  ❌ " + f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
