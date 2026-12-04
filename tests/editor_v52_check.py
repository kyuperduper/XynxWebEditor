#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v52 검증 — iPhone 실기에서 나온 ① 페이드 오디오 무음 ② 영상/소리 버벅임 수정 확인
(Playwright Chromium · 1280×800)

v51 은 V1·V2 비디오 클립의 소리를 ClipAudioRouter(AudioBufferSourceNode)로 냈다. 비디오 파일을
통째로 decodeAudioData 하면 iPhone 메모리·CPU 가 폭주해 영상까지 버벅이고, 0.25초 오차마다
stop/start 하며 소리가 끊겼다. v52 는 클립 소리를 <video> 요소 경로로 되돌리고, 오클루전
컬링은 유지하되 가려진 클립도 소리가 나야 하면(hear) <video> 를 멈추지 않는다.

확인 항목
  1. 실제 영상 + 화면을 꽉 채우는 커버 그림 + BGM(WAV)을 기기에 저장한다
  2. V1(페이드) + V2 커버 이미지 + V3 비디오 레이어(페이드) + BGM(볼륨 0.35) 편집본을 만든다
  3. 오클루전: 덮는 레이어가 있으면 V1 drawImage 를 건너뛴다 (미리보기 픽셀은 커버 그림)
  4. 가려진 V1 이라도 소리가 나면 <video> 는 계속 재생한다 (v52 핵심)
  5. 가려지고 음소거면 <video> 를 쉬게 한다 (디코더 절약)
  6. 덮지 않으면(scale 0.3) V1 drawImage 가 다시 돌아온다
  7. V1 페이드 소리는 <video> 요소 — 디코딩 0회 · ClipAudioRouter 없음 · 페이드가 요소 볼륨에 실린다
  8. V3 비디오 레이어도 요소 경로 · BGM 볼륨 0.35 는 v56 부터 <audio> 요소 재생(버퍼 없음)
  9. 보간 품질 — 재생 중 low · 일시정지 high
 10. 내보내기 경로(player.setBufferPath(false) + setOcclusionCull(false)) — 버퍼 없이 요소 경로
 11. 서비스 워커 캐시 xynx-studio-shell-v52 이상 · 콘솔 오류 0

사용:
  python3 tests/editor_v52_check.py [--shot] [--base https://kyuperduper.github.io/XynxWebEditor/web/]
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


# ── 실제 영상 하나를 라이브러리에 올려 기기에 저장한다 ─────────────
ADD_MEDIA = r"""
async (name) => {
  const res = await fetch('samples/' + name);
  const blob = await res.blob();
  const file = new File([blob], name, { type: 'video/mp4' });
  const item = await SE.library.add(file, { persist: true });
  SE.ui.applyProject(window.__shorts.project);
  return { id: item.id, dur: +(item.duration || 0).toFixed(2), w: item.width || 0, h: item.height || 0, error: item.error || '' };
}
"""

# ── 화면을 꽉 채우는 단색 커버 그림 ────────────────────────────────
ADD_COVER = r"""
async (hex) => {
  const c = document.createElement('canvas');
  c.width = 1080; c.height = 1920;
  const g = c.getContext('2d');
  g.fillStyle = hex; g.fillRect(0, 0, 1080, 1920);
  const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
  const file = new File([blob], 'cover.png', { type: 'image/png' });
  const item = await SE.library.add(file, { persist: true });
  return { id: item.id, w: item.width || 0, h: item.height || 0, error: item.error || '' };
}
"""

# ── 2초 사인파 WAV BGM ─────────────────────────────────────────────
ADD_BGM = r"""
async () => {
  const sr = 44100, secs = 2, ch = 1;
  const n = sr * secs;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * ch * 2, true); v.setUint16(32, ch * 2, true);
  v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / sr * 440 * Math.PI * 2) * 9000), true);
  const file = new File([buf], 'bgm.wav', { type: 'audio/wav' });
  const item = await SE.library.add(file, { persist: true });
  return { id: item.id, dur: +(item.duration || 0).toFixed(2), error: item.error || '' };
}
"""

BUILD = r"""
([mid, coverId, bgmId]) => {
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: mid, name: 'sample-2.mp4',
    sourceDuration: 4, start: 0, end: 3, speed: 1, volume: 1, fadeIn: 0.6, fadeOut: 0.6 }));
  S.syncTracks(p);
  /* V2 — 화면 전체를 덮는 불투명 커버 (오클루전) */
  const v2 = S.addTrack(p, 'video');
  v2.items.push(S.normalizeLayerItem({ id: 'L1', kind: 'image', mediaId: coverId, name: 'cover.png',
    tlStart: 0, start: 0, end: 3, x: 0.5, y: 0.5, scale: 1, width: 1080, height: 1920,
    trackId: v2.id, opacity: 1 }));
  /* V3 — 작게 얹은 비디오 레이어 (페이드) */
  const v3 = S.addTrack(p, 'video');
  v3.items.push(S.normalizeLayerItem({ id: 'L2', kind: 'video', mediaId: mid, name: 'sample-2.mp4',
    tlStart: 0, start: 0, end: 3, x: 0.25, y: 0.25, scale: 0.3 * 0.5, width: 1080, height: 1920,
    trackId: v3.id, volume: 1, fadeIn: 0.5, fadeOut: 0.5 }));
  p.bgm = S.normalizeBgm({ volume: 0.35, loop: true, muted: false, name: 'bgm.wav',
    mediaId: bgmId, duration: 2, trackStart: 0, trimStart: 0, trimEnd: 2 });
  S.syncTracks(p);
  SE.ui.applyProject(S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p)))));
  const lib = SE.library.get(bgmId);
  if (lib) {
    SE.ui.app.bgm.loadUrl(lib.url, lib.name, lib.id);
    SE.ui.app.bgm.apply(SE.ui.app.project);
  }
  window.__shorts.player.seek(0);
  window.__shorts.timeline.setZoom(1);
  document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
  const P = window.__shorts.project;
  return {
    clips: P.clips.length,
    layers: S.videoLayers(P, 1).map(l => l.item.id),
    bgm: !!P.bgm.mediaId,
  };
}
"""

# ── drawImage 계측 — V1 요소가 실제로 그려졌는지 센다 ────────────────
INSTALL_SCOPE = r"""
() => {
  if (!window.__drawStats) {
    window.__drawStats = { v1: 0, video: 0, image: 0, canvas: 0, total: 0 };
    const proto = CanvasRenderingContext2D.prototype;
    const orig = proto.drawImage;
    proto.drawImage = function (src, ...rest) {
      const s = window.__drawStats;
      if (s) {
        s.total++;
        const tag = (src && src.tagName) || '';
        if (tag === 'VIDEO') s.video++;
        else if (tag === 'IMG') s.image++;
        else if (tag === 'CANVAS') s.canvas++;
        if (src && src === window.__v1el) s.v1++;
      }
      return orig.call(this, src, ...rest);
    };
  }
  window.__resetDraw = () => { window.__drawStats = { v1: 0, video: 0, image: 0, canvas: 0, total: 0 }; return true; };
  return true;
}
"""

TAG_V1 = r"""
() => {
  const p = window.__shorts.project;
  window.__v1el = window.__shorts.player.getSource(p.clips[0]);
  if (window.__v1el && window.__v1el.dataset) window.__v1el.dataset.xynxTag = 'v1';
  return !!window.__v1el;
}
"""

STATE = r"""
() => {
  const S = SE.state;
  const P = window.__shorts.project;
  const pl = window.__shorts.player;
  const a = pl.audioState();
  const bgm = SE.ui.app.bgm;
  const mixer = window.__shorts.mixer;
  const v1 = window.__v1el;
  return {
    occluded: a.occluded,
    clipAudioPath: a.clipAudioPath || null,
    smooth: SE.render.smoothingQuality(),
    v1El: v1 ? { paused: v1.paused, muted: v1.muted, volume: +Number(v1.volume).toFixed(3),
                 at: +Number(v1.currentTime || 0).toFixed(2), live: pl.liveElements().has(v1) } : null,
    clipBuffers: mixer ? { cached: mixer.audioBuffers.size, sources: mixer.bufSources.size } : null,
    hasRouter: typeof (SE.audio && SE.audio.ClipAudioRouter) !== 'undefined',
    bgm: bgm ? bgm.bufferState() : null,
    bgmEl: bgm && bgm.el ? { paused: bgm.el.paused, muted: bgm.el.muted } : null,
    voiceGain: bgm && bgm.voice ? +bgm.voice.gain.gain.value.toFixed(3) : null,
    layers: S.videoLayers(P, pl.currentTime()).map(l => l.item.id),
  };
}
"""

PIXEL = r"""
() => {
  const c = document.getElementById('preview');
  const g = c.getContext('2d');
  const d = g.getImageData(Math.round(c.width / 2), Math.round(c.height / 2), 1, 1).data;
  return [d[0], d[1], d[2]];
}
"""

DRAW = r"""
() => {
  SE.ui.drawPreview();
  return { ...window.__drawStats };
}
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/54~55 저장")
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

        # ── 1. 미디어 준비 ─────────────────────────────────────────
        print("\n[1] 영상 · 커버 그림 · BGM 을 기기에 저장")
        media = page.evaluate(ADD_MEDIA, "sample-2.mp4")
        page.wait_for_timeout(400)
        check("영상을 라이브러리에 올렸다", bool(media.get("id")) and not media.get("error"), str(media))
        cover = page.evaluate(ADD_COVER, "#12ff34")
        page.wait_for_timeout(400)
        check("커버 그림을 올렸다", bool(cover.get("id")) and not cover.get("error"), str(cover))
        bgm = page.evaluate(ADD_BGM)
        page.wait_for_timeout(500)
        check("BGM(WAV)을 올렸다", bool(bgm.get("id")) and not bgm.get("error"), str(bgm))

        # ── 2. 편집본 ──────────────────────────────────────────────
        print("\n[2] V1(페이드) · V2 커버 · V3 비디오 레이어 · BGM(0.35) 편집본")
        built = page.evaluate(BUILD, [media["id"], cover["id"], bgm["id"]])
        page.wait_for_timeout(600)
        page.evaluate("() => SE.ui.closeSheet()")
        check("V1 클립 1 · 레이어 2 · BGM", built["clips"] == 1 and sorted(built["layers"]) == ["L1", "L2"] and built["bgm"], str(built))
        page.evaluate(INSTALL_SCOPE)
        check("V1 요소를 찾아 표식했다", page.evaluate(TAG_V1) is True)

        # ── 3. 오클루전 (그리기) ───────────────────────────────────
        print("\n[3] 오클루전 — 덮는 레이어가 V1 그리기를 막는다")
        page.evaluate("() => window.__shorts.player.seek(1)")
        page.wait_for_timeout(500)
        page.evaluate("() => window.__resetDraw()")
        draw = page.evaluate(DRAW)
        page.wait_for_timeout(200)
        st = page.evaluate(STATE)
        check("V1 이 가려졌다 (skipV1)", st["occluded"]["v1"] is True, str(st["occluded"]))
        check("V1 drawImage 0회", draw["v1"] == 0, str(draw))
        check("커버 그림은 그려진다", draw["image"] >= 1, str(draw))
        rgb = page.evaluate(PIXEL)
        check("미리보기 가운데가 커버 색(#12ff34)", rgb[1] > 200 and rgb[0] < 80, str(rgb))
        if args.shot:
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "54-v52-occlusion-cover.png"))

        # ── 4. 가려진 V1 · 소리 O (v52 핵심) ───────────────────────
        print("\n[4] 가려진 V1 이라도 소리가 나면 <video> 는 계속 재생 (v52)")
        # 페이드 인 30% 지점(0.18초 / fadeIn 0.6)에서 볼륨이 요소에 실리는지 — 멈춘 채로 seek
        page.evaluate("() => window.__shorts.player.seek(0.18)")
        page.wait_for_timeout(300)
        fade = page.evaluate(STATE)
        check("페이드 인 볼륨이 요소에 실린다", 0.2 <= fade["v1El"]["volume"] <= 0.6, f"volume={fade['v1El']['volume']}")
        page.evaluate("() => { window.__shorts.player.seek(0.3); window.__shorts.player.play(); }")
        page.wait_for_timeout(500)
        st2 = page.evaluate(STATE)
        check("가려진 V1 <video> 가 재생 중이다", st2["v1El"]["paused"] is False, str(st2["v1El"]))
        check("가려진 V1 <video> 가 디코더를 붙잡고 있다", st2["v1El"]["live"] is True, str(st2["v1El"]))
        check("V1 은 음소거되지 않았다 (소리 경로)", st2["v1El"]["muted"] is False, str(st2["v1El"]))
        check("재생 중 보간 품질 low", st2["smooth"] == "low", st2["smooth"])

        # ── 5. 가려진 V1 · 음소거 → 쉼 ─────────────────────────────
        print("\n[5] 클립을 음소거하면 가려진 V1 <video> 는 쉰다 (디코더 절약)")
        page.evaluate("() => { window.__shorts.project.clips.find(c => c.id === 'c1').muted = true; }")
        page.wait_for_timeout(400)
        st3 = page.evaluate(STATE)
        check("가려지고 음소거면 <video> 를 멈춘다", st3["v1El"]["paused"] is True and st3["v1El"]["live"] is False, str(st3["v1El"]))
        page.evaluate("() => { window.__shorts.project.clips.find(c => c.id === 'c1').muted = false; }")
        page.wait_for_timeout(400)
        st3b = page.evaluate(STATE)
        check("다시 소리를 켜면 재생을 되찾는다", st3b["v1El"]["paused"] is False, str(st3b["v1El"]))

        # ── 6. 덮지 않으면 다시 그린다 ─────────────────────────────
        print("\n[6] 레이어를 작게 — V1 drawImage 가 돌아온다")
        page.evaluate("() => { window.__shorts.player.pause(); window.__shorts.player.seek(1); }")
        page.wait_for_timeout(300)
        page.evaluate("""() => {
          const p = window.__shorts.project;
          SE.state.findLayerItem(p, 'L1').scale = 0.3;
          SE.ui.drawPreview();
        }""")
        page.evaluate("() => window.__resetDraw()")
        draw2 = page.evaluate(DRAW)
        st4 = page.evaluate(STATE)
        check("V1 이 다시 그려진다", draw2["v1"] >= 1, str(draw2))
        check("skipV1 해제", st4["occluded"]["v1"] is False, str(st4["occluded"]))
        page.evaluate("""() => {
          const p = window.__shorts.project;
          SE.state.findLayerItem(p, 'L1').scale = 1;
          SE.ui.drawPreview();
        }""")
        page.wait_for_timeout(200)

        # ── 7. 요소 경로 (디코딩 0) ────────────────────────────────
        print("\n[7] V1 페이드 소리는 <video> 요소 — ClipAudioRouter 없음")
        page.evaluate("() => { window.__shorts.player.seek(0.2); window.__shorts.player.play(); }")
        page.wait_for_timeout(1400)
        st5 = page.evaluate(STATE)
        check("플레이어가 클립을 AudioBuffer 로 내지 않는다", st5["clipAudioPath"] == "element", str(st5["clipAudioPath"]))
        check("ClipAudioRouter 클래스가 없다", st5["hasRouter"] is False, str(st5["hasRouter"]))
        check("믹서가 클립 원본을 디코딩하지 않았다", (st5["clipBuffers"] or {}).get("cached", -1) == 0, str(st5["clipBuffers"]))
        check("V1 <video> 가 계속 재생 중", st5["v1El"]["paused"] is False, str(st5["v1El"]))
        check("V3 비디오 레이어도 요소로 소리를 낸다", page.evaluate("""() => {
          const el = window.__shorts.player.getSource(SE.state.findLayerItem(window.__shorts.project, 'L2'));
          return !!el && el.paused === false && el.muted === false;
        }""") is True)

        # ── 8. BGM — v56 은 요소 재생 ──────────────────────────────
        print("\n[8] BGM 볼륨 0.35 — v56 은 <audio> 요소 재생(디코딩 없음)")
        check("BGM 은 버퍼를 쓰지 않는다 (bufferState.enabled=false)",
              bool(st5["bgm"]) and st5["bgm"]["enabled"] is False and st5["bgm"]["hasBuffer"] is False, str(st5["bgm"]))
        check("BGM 버퍼 보이스 0개", bool(st5["bgm"] and st5["bgm"]["voices"] == 0), str(st5["bgm"]))
        check("BGM <audio> 가 직접 재생한다 (unmuted)",
              bool(st5["bgmEl"] and st5["bgmEl"]["paused"] is False and st5["bgmEl"]["muted"] is False), str(st5["bgmEl"]))
        if args.shot:
            page.screenshot(path=os.path.join(ROOT, "screenshots", "55-v52-playing.png"))

        # ── 9. 일시정지 ────────────────────────────────────────────
        print("\n[9] 일시정지 — 버퍼 정지 · 요소 정지 · 보간 high")
        page.evaluate("() => window.__shorts.player.pause()")
        page.wait_for_timeout(400)
        st6 = page.evaluate(STATE)
        check("일시정지하면 V1 <video> 도 멈춘다", st6["v1El"]["paused"] is True, str(st6["v1El"]))
        check("BGM 요소도 멈춘다", bool(st6["bgmEl"] and st6["bgmEl"]["paused"] is True), str(st6["bgmEl"]))
        check("일시정지 보간 품질 high", st6["smooth"] == "high", st6["smooth"])

        # ── 10. 내보내기 경로 ──────────────────────────────────────
        print("\n[10] 내보내기 경로 — 버퍼 끄고 요소 탭 믹싱")
        page.evaluate("""() => {
          const pl = window.__shorts.player;
          pl.setBufferPath(false);
          pl.setOcclusionCull(false);
          pl.seek(0.2);
          pl.play();
        }""")
        page.wait_for_timeout(1200)
        exp = page.evaluate("""() => ({
          bgmVoices: (SE.ui.app.bgm.voice ? 1 : 0),
          v1Paused: window.__v1el.paused,
          v1Muted: window.__v1el.muted,
        })""")
        check("BGM 버퍼 보이스 0", exp["bgmVoices"] == 0, str(exp))
        check("V1 <video> 가 소리를 낸다 (내보내기 탭)", exp["v1Paused"] is False and exp["v1Muted"] is False, str(exp))
        page.evaluate("""() => {
          const pl = window.__shorts.player;
          pl.pause();
          pl.setBufferPath(true);
          pl.setOcclusionCull(true);
          pl.seek(1);
        }""")
        page.wait_for_timeout(400)

        # ── 11. 서비스 워커 캐시 · 콘솔 ────────────────────────────
        print("\n[11] 서비스 워커 · 콘솔 오류")
        sw = page.evaluate("async () => (await (await fetch('sw.js', { cache: 'no-store' })).text())")
        hit = re.search(r"xynx-studio-shell-v(\d+)", sw)   # v52 이후 버전도 같은 검사를 통과시킨다
        check("SW 캐시가 xynx-studio-shell-v52 이상", bool(hit) and int(hit.group(1)) >= 52,
              (hit.group(0) if hit else "CACHE_NAME 없음"))
        noisy = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower() and "manifest" not in e.lower()]
        check("콘솔 오류 0", not noisy, "; ".join(noisy[:3]))

        browser.close()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  ❌ " + f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
