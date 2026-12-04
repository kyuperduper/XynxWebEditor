#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v53 검증 — 일반 오디오 트랙(A2~)에 페이드를 걸어도 소리가 나는지 (Playwright Chromium · 1280×800)

v52 는 TrackMixer 가 '영상에서 분리한 소리'(sourceKind='video')에 페이드가 걸린 경우만 AudioBuffer 로
냈다. 일반 오디오 파일을 오디오 트랙에 올려 페이드를 걸면 요소 경로로 빠지면서 <audio> 에
createMediaElementSource 를 걸었고, iOS Safari 는 <audio src="blob:"> 를 라우팅하면 소리가 통째로
무음이 된다 → "페이드가 먹은 트랙은 소리가 여전히 안 나온다"는 아이폰 제보. v53 은 그 제한을 없애고
요소 경로의 라우팅을 없앤다.

확인 항목
  1. 실제 영상 + 8초 WAV 오디오를 기기에 저장한다
  2. V1 클립 + A2 오디오 아이템(페이드 1초 · 볼륨 1 · sourceKind '') 편집본을 만든다
  3. 재생 중 A2 아이템이 AudioBufferSource + GainNode 로 울린다 (hasBuffer · voices)
  4. <audio> 에 WebAudio 라우팅(createMediaElementSource)을 걸지 않는다 (v53 핵심)
  5. 페이드 곡선이 GainNode 값에 실린다 (시작 부근 < 1 → 중간 1)
  6. 요소 폴백(내보내기 경로) — 페이드 인 시작에도 muted 가 아니고 volume 만 0 에서 올라간다
  7. 기본 볼륨(0.8)·페이드 없음은 요소 경로 (v56) · 음소거하면 요소 muted
  8. 서비스 워커 캐시 xynx-studio-shell-v53 이상 · 콘솔 오류 0

사용:
  python3 tests/editor_v53_check.py [--shot] [--base https://kyuperduper.github.io/XynxWebEditor/web/]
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
  return { id: item.id, dur: +(item.duration || 0).toFixed(2), error: item.error || '' };
}
"""

# ── 일반 오디오 파일 (사인파 WAV) — 영상에서 분리한 소리가 아니다 ────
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

# ── V1 클립 + A2 오디오 아이템(페이드 1초 · 볼륨 1) ─────────────────
BUILD = r"""
([mid, audioId]) => {
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: mid, name: 'sample-2.mp4',
    sourceDuration: 4, start: 0, end: 3, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0 }));
  S.syncTracks(p);
  const a = S.addTrack(p, 'audio');
  a.items.push(S.normalizeAudioItem({ id: 'ait1', mediaId: audioId, name: 'voice.wav',
    start: 0, duration: 8, trimStart: 0, trimEnd: 8, sourceDuration: 8, loop: false,
    volume: 1, muted: false, fadeIn: 1, fadeOut: 1, trackId: a.id }));
  S.syncTracks(p);
  SE.ui.applyProject(S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p)))));
  window.__shorts.player.seek(0);
  document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
  const P = window.__shorts.project;
  const item = SE.state.trackItems(P, SE.state.tracksOf(P, 'audio').find(t => !t.legacy))[0];
  return {
    clips: P.clips.length,
    items: SE.state.tracksOf(P, 'audio').filter(t => !t.legacy).reduce((n, t) => n + t.items.length, 0),
    item: item ? { id: item.id, sourceKind: item.sourceKind, volume: item.volume, fadeIn: item.fadeIn, fadeOut: item.fadeOut } : null,
    needs: item ? window.__shorts.mixer._needsBuffer(item) : null,
  };
}
"""

# ── createMediaElementSource 계측 — 요소를 WebAudio 에 라우팅했는지 센다 ──
INSTALL_SPY = r"""
() => {
  if (!window.__mesPatched) {
    window.__mesCalls = 0;
    window.__mesTags = [];
    const C = window.AudioContext || window.webkitAudioContext;
    const orig = C.prototype.createMediaElementSource;
    C.prototype.createMediaElementSource = function (el) {
      window.__mesCalls += 1;
      try { window.__mesTags.push((el && el.tagName) || '?'); } catch (e) {}
      return orig.call(this, el);
    };
    window.__mesPatched = true;
  }
  return true;
}
"""

STATE = r"""
() => {
  const S = SE.state;
  const pl = window.__shorts.player;
  const mixer = window.__shorts.mixer;
  const P = window.__shorts.project;
  const track = S.tracksOf(P, 'audio').find(t => !t.legacy);
  const item = track ? S.trackItems(P, track).find(it => it.id === 'ait1') : null;
  const cur = mixer.bufSources.get('ait1');
  const el = item ? mixer.element(item.mediaId) : null;
  return {
    t: +pl.currentTime().toFixed(2),
    playing: !!pl.playing,
    buffer: { enabled: !!mixer.bufferPathEnabled, hasBuffer: mixer.audioBuffers.size > 0, voices: mixer.bufSources.size },
    voices: mixer.bufSources.size,
    hasEl: !!el,
    el: el ? { tag: el.tagName, muted: !!el.muted, volume: +Number(el.volume).toFixed(3), paused: !!el.paused } : null,
    voiceGain: cur ? +cur.gain.gain.value.toFixed(3) : null,
    mesCalls: window.__mesCalls || 0,
    mesTags: window.__mesTags || [],
    itemVol: item ? item.volume : null,
    itemMuted: item ? !!item.muted : null,
    ctxState: el ? SE.audio.elementContextState(el) : null,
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
    ap.add_argument("--shot", action="store_true", help="screenshots/56 저장")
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
        print("\n[1] 영상 · 일반 오디오(WAV 8초)를 기기에 저장")
        media = page.evaluate(ADD_MEDIA, "sample-2.mp4")
        page.wait_for_timeout(400)
        check("영상을 라이브러리에 올렸다", bool(media.get("id")) and not media.get("error"), str(media))
        audio = page.evaluate(ADD_AUDIO, 8)
        page.wait_for_timeout(500)
        check("일반 오디오(WAV)를 올렸다", bool(audio.get("id")) and not audio.get("error"), str(audio))
        check("라이브러리 종류가 audio", audio.get("kind") == "audio", str(audio.get("kind")))

        # ── 2. 편집본 ──────────────────────────────────────────────
        print("\n[2] V1 클립 + A2 오디오 아이템(페이드 1초 · 볼륨 1)")
        built = page.evaluate(BUILD, [media["id"], audio["id"]])
        page.wait_for_timeout(500)
        page.evaluate("() => SE.ui.closeSheet()")
        check("V1 클립 1 · 오디오 아이템 1", built["clips"] == 1 and built["items"] == 1, str(built))
        check("일반 오디오는 sourceKind 가 비어 있다", (built["item"] or {}).get("sourceKind") == "",
              str((built["item"] or {}).get("sourceKind")))
        check("일반 오디오 + 페이드도 버퍼 경로 대상 (_needsBuffer)", built["needs"] is True, str(built["needs"]))
        page.evaluate(INSTALL_SPY)

        # ── 3. 버퍼 경로 ───────────────────────────────────────────
        print("\n[3] 재생 — A2 페이드 오디오가 AudioBuffer 로 울린다")
        page.evaluate(PLAY, 0.2)
        ready = page.evaluate(WAIT_VOICE, 4000)
        page.wait_for_timeout(200)
        check("원본을 디코딩해 버퍼로 들고 있다", ready is True)
        st = page.evaluate(STATE)
        check("버퍼 보이스가 울린다", st["voices"] == 1 and st["buffer"]["hasBuffer"] is True, str(st["buffer"]))
        check("디코딩 후 요소는 세워 둔다 (소리는 버퍼가 낸다)",
              st["hasEl"] is False or ((st["el"] or {}).get("paused") is True and (st["el"] or {}).get("muted") is True),
              str(st["el"]))
        check("요소가 WebAudio 그래프에 붙지 않았다", st["ctxState"] in (None, "none"), str(st["ctxState"]))
        check("createMediaElementSource 0회 (v53 핵심)", st["mesCalls"] == 0, str(st["mesTags"]))
        check("페이드 인 초반 GainNode 값이 1 미만", st["voiceGain"] is not None and 0.0 < st["voiceGain"] < 0.95, str(st["voiceGain"]))

        page.evaluate(PLAY, 1.5)
        page.wait_for_timeout(400)
        st2 = page.evaluate(STATE)
        check("페이드 인이 끝나면 GainNode 1", st2["voiceGain"] is not None and abs(st2["voiceGain"] - 1) < 0.05, str(st2["voiceGain"]))
        check("재생 중에도 요소 라우팅 0회", st2["mesCalls"] == 0, str(st2["mesTags"]))
        if args.shot:
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "56-v53-audio-fade-buffer.png"))

        # ── 4. 요소 폴백 — 페이드 인 시작에 muted 아님 ─────────────
        print("\n[4] 요소 폴백(내보내기 경로) — 페이드 인 시작에도 muted 가 아니다")
        page.evaluate("() => { const pl = window.__shorts.player; pl.pause(); pl.setBufferPath(false); }")
        page.wait_for_timeout(300)
        page.evaluate(PLAY, 0)
        page.wait_for_timeout(120)
        st3 = page.evaluate(STATE)
        check("요소 경로에서는 <audio> 를 쓴다", st3["hasEl"] is True and (st3["el"] or {}).get("tag") == "AUDIO", str(st3["el"]))
        check("페이드 인 시작에도 muted 가 아니다 (v53)", (st3["el"] or {}).get("muted") is False, str(st3["el"]))
        check("요소가 재생 중이다", (st3["el"] or {}).get("paused") is False, str(st3["el"]))
        check("볼륨이 0 에서 올라오는 중", 0.0 <= (st3["el"] or {}).get("volume", 1) < 0.5, str((st3["el"] or {}).get("volume")))
        page.wait_for_timeout(700)
        st4 = page.evaluate(STATE)
        check("시간이 지나면 volume 이 페이드 곡선을 따른다", 0.4 <= (st4["el"] or {}).get("volume", 0) < 1.0,
              f"t={st4['t']} volume={(st4['el'] or {}).get('volume')}")
        check("그동안에도 muted 는 아니다", (st4["el"] or {}).get("muted") is False, str(st4["el"]))
        check("요소 경로에서도 createMediaElementSource 0회", st4["mesCalls"] == 0, str(st4["mesTags"]))

        # ── 5. 기본 볼륨 0.8 · 음소거 (v56: 페이드 없으면 요소 경로) ─────
        print("\n[5] 기본 볼륨(0.8)·페이드 없음 → 요소 경로(v56) · 음소거는 요소 muted")
        page.evaluate("""() => {
          const pl = window.__shorts.player;
          pl.pause();
          pl.setBufferPath(true);
          const P = window.__shorts.project;
          const tr = SE.state.tracksOf(P, 'audio').find(t => !t.legacy);
          const it = SE.state.trackItems(P, tr).find(x => x.id === 'ait1');
          it.volume = 0.8;
          it.fadeIn = 0;
          it.fadeOut = 0;
        }""")
        page.wait_for_timeout(200)
        page.evaluate(PLAY, 0.5)
        page.wait_for_timeout(900)
        st5 = page.evaluate(STATE)
        check("볼륨 0.8 · 페이드 없음은 버퍼 보이스를 만들지 않는다 (v56)", st5["voices"] == 0, str(st5["buffer"]))
        check("그 아이템은 <audio> 요소로 재생 (volume ≈ 0.8)",
              (st5["el"] or {}).get("paused") is False and abs((st5["el"] or {}).get("volume", -1) - 0.8) < 0.05,
              str(st5["el"]))
        check("여전히 요소 라우팅 0회", st5["mesCalls"] == 0, str(st5["mesTags"]))

        page.evaluate("""() => {
          const P = window.__shorts.project;
          const tr = SE.state.tracksOf(P, 'audio').find(t => !t.legacy);
          SE.state.trackItems(P, tr).find(x => x.id === 'ait1').muted = true;
        }""")
        page.wait_for_timeout(500)
        st6 = page.evaluate(STATE)
        check("음소거하면 요소가 muted", (st6["el"] or {}).get("muted") is True, str(st6["el"]))
        page.evaluate("""() => {
          const P = window.__shorts.project;
          const tr = SE.state.tracksOf(P, 'audio').find(t => !t.legacy);
          SE.state.trackItems(P, tr).find(x => x.id === 'ait1').muted = false;
        }""")
        page.wait_for_timeout(400)

        # ── 6. 정지 ────────────────────────────────────────────────
        print("\n[6] 일시정지 — 버퍼 보이스·요소 정지")
        page.evaluate("() => window.__shorts.player.pause()")
        page.wait_for_timeout(400)
        st7 = page.evaluate(STATE)
        check("일시정지하면 버퍼 보이스가 멈춘다", st7["voices"] == 0, str(st7["voices"]))
        check("일시정지하면 요소도 멈춘다", st7["hasEl"] is False or (st7["el"] or {}).get("paused") is True, str(st7["el"]))

        # ── 7. 서비스 워커 캐시 · 콘솔 ────────────────────────────
        print("\n[7] 서비스 워커 · 콘솔 오류")
        sw = page.evaluate("async () => (await (await fetch('sw.js', { cache: 'no-store' })).text())")
        hit = re.search(r"xynx-studio-shell-v(\d+)", sw)   # v53 이후 버전도 같은 검사를 통과시킨다
        check("SW 캐시가 xynx-studio-shell-v53 이상", bool(hit) and int(hit.group(1)) >= 53,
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
