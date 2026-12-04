#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v56 검증 — 오디오 경량화(v50 복구): BGM 요소 재생 · 페이드 없는 오디오 요소 재생 · 디코딩 0회

v51~v55 는 iOS <audio>.volume 읽기 전용 제약 때문에 '볼륨 < 100%' 오디오를 모두
decodeAudioData → AudioBuffer 보이스로 재생했다. BGM 기본 볼륨 0.35 · 가져온 오디오 기본 0.8 이라
프로젝트를 열 때마다 BGM 곡 전체와 모든 오디오 아이템을 32bit float 로 풀어 들였고, 그 CPU·메모리
폭주가 v50 보다 버벅이는 주범이었다(아이폰 실기 제보). v56 은 v50 처럼 BGM 을 <audio> 요소로만
재생하고, TrackMixer 도 '페이드가 걸린 순수 오디오'만 버퍼 경로를 타게 좁혔다.

확인 항목
  1. BGM(볼륨 0.35) — <audio> 요소로 재생, decodeAudioData 0회 · BufferSource 0개
  2. 페이드 없는 오디오 4개(볼륨 0.8) — 요소로 재생, decodeAudioData 0회
  3. 페이드가 걸린 오디오 1개 — 그 원본만 디코딩 1회 · 버퍼 보이스
  4. 낮은 볼륨(0.5)은 요소 값으로 근사 — 추가 디코딩 0회
  5. 내보내기 setBufferPath(false→true) — BGM 요소가 음소거되지 않고 계속 재생
  6. v55 회귀 — AudioContext running 상태의 클릭에 kickAudio 가 sync 를 부르지 않는다
  7. v55 회귀 — 모바일 390×844 중앙 고정 플레이헤드가 보이고 가운데
  8. 서비스 워커 캐시 xynx-studio-shell-v56 이상 · 콘솔 오류 0

사용:
  python3 tests/editor_v56_check.py [--shot] [--base https://kyuperduper.github.io/XynxWebEditor/web/]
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
SHOTS = os.path.join(ROOT, "screenshots")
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


# ── 오디오 디코딩 계수기 — decodeFile 은 새 AudioContext 를 만들어 decodeAudioData 를 부른다 ──
INSTRUMENT = r"""() => {
  if (window.__a) return true;
  window.__a = { decode: 0, sources: 0, mediaSources: 0 };
  const P = AudioContext.prototype;
  const od = P.decodeAudioData;
  P.decodeAudioData = function (...a) { window.__a.decode += 1; return od.apply(this, a); };
  const ob = P.createBufferSource;
  P.createBufferSource = function (...a) { window.__a.sources += 1; return ob.apply(this, a); };
  const om = P.createMediaElementSource;
  P.createMediaElementSource = function (...a) { window.__a.mediaSources += 1; return om.apply(this, a); };
  return true;
}"""

RESET = "() => { window.__a.decode = 0; window.__a.sources = 0; window.__a.mediaSources = 0; return 0; }"
AUDIO_N = "() => ({ ...window.__a })"

# ── 작은 WAV 를 만들어 라이브러리에 직접 꽂는다 (업로드 UI 없이 오디오 경로만 본다) ──
BUILD = r"""() => {
  const S = SE.state;
  const app = window.__shorts;

  /* 12초 220Hz 사인 WAV — 요소 재생·디코딩 모두 실제로 되는 원본 */
  const wav = (seconds, sr) => {
    sr = sr || 8000;
    const n = Math.round(seconds * sr);
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true);
    v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin((i / sr) * 2 * Math.PI * 220) * 8000), true);
    return new Blob([buf], { type: 'audio/wav' });
  };
  const blob = wav(12);
  const url = URL.createObjectURL(blob);
  const file = new File([blob], 'tone.wav', { type: 'audio/wav' });
  const mk = (id) => ({
    id, kind: 'audio', file, url, name: id + '.wav', size: blob.size, width: 0, height: 0,
    duration: 12, hasAudio: true, video: null, image: null, thumb: '', strip: '', peaks: null,
    ready: true, error: '', saved: true,
  });
  for (const id of ['bgm1', 'a1', 'a2', 'a3', 'a4', 'a5']) SE.library.items.set(id, mk(id));

  const p = S.createProject();
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: '', name: 'clip.mp4',
    sourceDuration: 8, start: 0, end: 6, speed: 1, volume: 1 }));
  const track = S.addTrack(p, 'audio');
  const add = (id, mediaId, o) => {
    const opt = o || {};
    const it = S.normalizeAudioItem({
      id, mediaId, name: mediaId + '.wav', start: 0, duration: 6, trimStart: 0, trimEnd: 6,
      sourceDuration: 12, loop: false, volume: opt.volume === undefined ? 0.8 : opt.volume,
      muted: false, fadeIn: opt.fadeIn || 0, fadeOut: opt.fadeOut || 0, trackId: track.id,
    });
    track.items.push(it);
    return it;
  };
  add('i1', 'a1'); add('i2', 'a2'); add('i3', 'a3'); add('i4', 'a4');
  p.bgm = Object.assign({}, p.bgm, {
    name: 'tone.wav', mediaId: 'bgm1', volume: 0.35, muted: false,
    trackStart: 0, trimStart: 0, trimEnd: 12, loop: true,
  });
  S.syncTracks(p);
  SE.ui.applyProject(p);
  app.bgm.loadUrl(url, 'tone.wav', 'bgm1');
  app.bgm.apply(p);
  return { total: S.duration(p), items: S.trackItems(p, track).length, bgm: p.bgm.mediaId };
}"""

BG_STATE = r"""() => {
  const b = window.__shorts.bgm;
  if (!b || !b.el) return null;
  return {
    src: !!b.el.src, paused: !!b.el.paused, muted: !!b.el.muted, volume: +Number(b.el.volume).toFixed(3),
    state: b.bufferState ? b.bufferState() : null,
  };
}"""

MIX_STATE = r"""() => {
  const m = window.__shorts.player.mixer;
  const els = [];
  for (const [id, el] of m.els) els.push({ id, tag: el.tagName, paused: !!el.paused, muted: !!el.muted, volume: +Number(el.volume).toFixed(3) });
  return {
    els, buffers: m.audioBuffers.size, voices: m.bufSources.size,
    voiceItems: Array.from(m.bufSources.keys()),
    a5buffered: !!m.bufferFor('a5'),
  };
}"""

ADD_FADE = r"""() => {
  const S = SE.state;
  const app = window.__shorts;
  const p = app.project;
  const track = S.tracksOf(p, 'audio').filter(t => !t.legacy)[0];
  const it = S.normalizeAudioItem({
    id: 'i5', mediaId: 'a5', name: 'a5.wav', start: 0, duration: 6, trimStart: 0, trimEnd: 6,
    sourceDuration: 12, loop: false, volume: 0.8, muted: false, fadeIn: 1, fadeOut: 0, trackId: track.id,
  });
  track.items.push(it);
  S.syncTracks(p);
  return { items: S.trackItems(p, track).length };
}"""

SET_VOLUME = r"""() => {
  const app = window.__shorts;
  const p = app.project;
  const track = SE.state.tracksOf(p, 'audio').filter(t => !t.legacy)[0];
  const it = SE.state.trackItems(p, track).filter(x => x.id === 'i1')[0];
  it.volume = 0.5;
  return it.volume;
}"""

EXPORT_OFF = "() => window.__shorts.player.setBufferPath(false)"
EXPORT_ON = "() => window.__shorts.player.setBufferPath(true)"

# kickAudio 계수기 (v55 회귀)
INSTRUMENT_KICK = r"""() => {
  const app = window.__shorts;
  const pl = app.player;
  window.__n = { sync: 0, kicks: 0, kickSyncs: 0 };
  if (pl.__count) return true;
  pl.__count = true;
  const orig = pl.sync.bind(pl);
  pl.sync = (...a) => { window.__n.sync++; return orig(...a); };
  const kick = app.kickAudio;
  const wrap = (e) => {
    window.__n.kicks++;
    const before = window.__n.sync;
    const r = kick(e);
    window.__n.kickSyncs += window.__n.sync - before;
    return r;
  };
  for (const ev of ['pointerdown', 'keydown']) {
    document.removeEventListener(ev, kick, true);
    document.addEventListener(ev, wrap, true);
  }
  return true;
}"""

PH = r"""() => {
  const ph = document.getElementById('playhead');
  if (!ph) return null;
  const r = ph.getBoundingClientRect();
  const cs = getComputedStyle(ph);
  const sc = document.getElementById('tlScroll');
  const heads = document.getElementById('trackHeads');
  const scr = sc.getBoundingClientRect(), hr = heads.getBoundingClientRect();
  return {
    vw: innerWidth, x: +(r.left + r.width / 2).toFixed(2), h: +r.height.toFixed(2),
    vis: cs.visibility, op: cs.opacity, z: cs.zIndex,
    centerOn: !!window.__shorts.timeline._centerOn(),
    laneCenter: +((hr.right + scr.right) / 2).toFixed(2),
    inViewport: r.left >= 0 && r.right <= innerWidth && r.height >= 150,
    parent: ph.parentElement ? (ph.parentElement.id || ph.parentElement.className) : null,
  };
}"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/59 저장")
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

        page.evaluate(INSTRUMENT)
        built = page.evaluate(BUILD)
        page.wait_for_timeout(500)
        check("프로젝트 구성 — BGM + 오디오 아이템 4개", built["bgm"] == "bgm1" and built["items"] == 4,
              f"bgm {built['bgm']} · 아이템 {built['items']} · 길이 {built['total']}초")

        # ── 1. BGM — 요소 재생 · 디코딩 0회 ─────────────────────────────
        print("\n[1] BGM(볼륨 0.35) — <audio> 요소로 재생하고 디코딩하지 않는다")
        page.evaluate(RESET)
        page.evaluate("() => document.getElementById('btnPlay').click()")
        page.wait_for_timeout(700)
        bg = page.evaluate(BG_STATE)
        au = page.evaluate(AUDIO_N)
        check("BGM 요소가 재생 중 (paused=false, muted=false)", bool(bg) and bg["paused"] is False and bg["muted"] is False,
              f"{bg}")
        check("BGM 볼륨 0.35 는 요소 값으로 준다", bool(bg) and abs(bg["volume"] - 0.35) <= 0.01, f"volume {bg and bg['volume']}")
        check("BGM decodeAudioData 0회", au["decode"] == 0, f"decode {au['decode']}")
        check("BGM AudioBufferSourceNode 0개 · bufferState.enabled=false",
              au["sources"] == 0 and bool(bg) and bg["state"] and bg["state"]["enabled"] is False,
              f"BufferSource {au['sources']} · {bg and bg['state']}")

        # ── 2. 페이드 없는 오디오 4개 ───────────────────────────────────
        print("\n[2] 페이드 없는 오디오 4개(볼륨 0.8) — 요소 재생 · 디코딩 0회")
        page.evaluate(RESET)
        page.evaluate("() => window.__shorts.player.seek(1)")
        page.wait_for_timeout(500)
        mx = page.evaluate(MIX_STATE)
        au2 = page.evaluate(AUDIO_N)
        check("오디오 아이템 4개가 <audio> 요소로 재생", len(mx["els"]) == 4 and all(e["tag"] == "AUDIO" and not e["paused"] and not e["muted"] for e in mx["els"]),
              f"{[(e['id'], e['tag'], e['paused'], e['muted']) for e in mx['els']]}")
        check("그 4개 decodeAudioData 0회", au2["decode"] == 0, f"decode {au2['decode']}")
        check("볼륨 0.8 은 요소 값으로 근사 · 버퍼 보이스 0개",
              all(abs(e["volume"] - 0.8) <= 0.02 for e in mx["els"]) and mx["voices"] == 0 and mx["buffers"] == 0,
              f"volumes {[e['volume'] for e in mx['els']]} · 보이스 {mx['voices']} · 버퍼 {mx['buffers']}")
        check("createMediaElementSource 0회 (요소 라우팅 없음)", au2["mediaSources"] == 0, f"{au2['mediaSources']}")

        # ── 3. 페이드가 걸린 아이템만 버퍼 ──────────────────────────────
        print("\n[3] 페이드가 걸린 오디오 1개만 디코딩해 버퍼 보이스로")
        added = page.evaluate(ADD_FADE)
        page.evaluate(RESET)
        page.evaluate("() => window.__shorts.player.seek(2)")
        page.wait_for_timeout(1100)
        mx2 = page.evaluate(MIX_STATE)
        au3 = page.evaluate(AUDIO_N)
        check("페이드 아이템 추가 (아이템 5개)", added["items"] == 5, f"{added['items']}")
        check("페이드 원본(a5)만 디코딩 1회", au3["decode"] == 1, f"decode {au3['decode']}")
        check("그 아이템만 버퍼 보이스 (voices=1, i5)",
              mx2["voices"] == 1 and mx2["voiceItems"] == ["i5"] and mx2["a5buffered"],
              f"voices {mx2['voices']} · {mx2['voiceItems']} · a5 buffer {mx2['a5buffered']}")
        four = [e for e in mx2["els"] if e["id"] in ("a1", "a2", "a3", "a4")]
        a5el = next((e for e in mx2["els"] if e["id"] == "a5"), None)
        check("페이드 없는 4개는 여전히 요소 재생 (a5 요소는 버퍼가 맡으면 세워 둔다)",
              len(four) == 4 and all(not e["paused"] and not e["muted"] for e in four)
              and (a5el is None or (a5el["paused"] is True and a5el["muted"] is True)),
              f"{[(e['id'], e['paused'], e['muted']) for e in mx2['els']]}")

        # ── 4. 낮은 볼륨은 요소 값 ─────────────────────────────────────
        print("\n[4] 낮은 볼륨(0.5)은 요소 값으로 근사 — 추가 디코딩 없음")
        page.evaluate(SET_VOLUME)
        page.evaluate(RESET)
        page.evaluate("() => window.__shorts.player.seek(3)")
        page.wait_for_timeout(400)
        mx3 = page.evaluate(MIX_STATE)
        au4 = page.evaluate(AUDIO_N)
        a1 = next((e for e in mx3["els"] if e["id"] == "a1"), None)
        check("a1 요소 볼륨 0.5", bool(a1) and abs(a1["volume"] - 0.5) <= 0.02, f"{a1}")
        check("볼륨만 낮춘 아이템은 디코딩하지 않는다 (추가 decode 0회)", au4["decode"] == 0, f"decode {au4['decode']}")

        # ── 5. 내보내기 왕복 ───────────────────────────────────────────
        print("\n[5] 내보내기 setBufferPath(false→true) — BGM 요소가 계속 들린다")
        page.evaluate(EXPORT_OFF)
        page.wait_for_timeout(350)
        bg2 = page.evaluate(BG_STATE)
        mx4 = page.evaluate(MIX_STATE)
        check("내보내기에서 BGM 요소는 음소거되지 않는다", bool(bg2) and bg2["muted"] is False and bg2["paused"] is False,
              f"{bg2}")
        check("내보내기에서 버퍼 보이스는 모두 멈춘다", mx4["voices"] == 0, f"voices {mx4['voices']}")
        page.evaluate(EXPORT_ON)
        page.wait_for_timeout(350)
        bg3 = page.evaluate(BG_STATE)
        check("복귀 뒤에도 BGM 은 요소 재생 그대로", bool(bg3) and bg3["paused"] is False and bg3["muted"] is False,
              f"{bg3}")
        page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")
        page.wait_for_timeout(200)

        # ── 6. v55 회귀 — kickAudio ─────────────────────────────────────
        print("\n[6] v55 회귀 — running 상태의 클릭에 kickAudio 가 sync 를 부르지 않는다")
        page.evaluate(INSTRUMENT_KICK)
        page.mouse.click(640, 300)
        page.wait_for_timeout(350)
        page.evaluate("() => { window.__n.sync = 0; window.__n.kickSyncs = 0; window.__n.kicks = 0; }")
        for _ in range(4):
            page.mouse.click(640, 300)
            page.wait_for_timeout(70)
        n = page.evaluate("() => ({ kicks: window.__n.kicks, kickSyncs: window.__n.kickSyncs })")
        ctx_state = page.evaluate("() => { const c = SE.sfx.sharedContext(); return c ? c.state : null; }")
        check("클릭 4회 → kickAudio sync 0회", n["kickSyncs"] == 0 and n["kicks"] >= 4,
              f"ctx {ctx_state} · 클릭 {n['kicks']} · sync {n['kickSyncs']}")

        # ── 7. v55 회귀 — 모바일 플레이헤드 ─────────────────────────────
        print("\n[7] v55 회귀 — 모바일 390×844 중앙 고정 플레이헤드")
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(600)
        st = page.evaluate(PH)
        check("중앙 고정 모드 · 화면 안 · 레인 가운데(±1.5px)",
              bool(st) and st["centerOn"] is True and st["parent"] == "dock-body" and st["inViewport"]
              and abs(st["x"] - st["laneCenter"]) <= 1.5 and st["vis"] == "visible",
              f"{st}")

        if args.shot:
            os.makedirs(SHOTS, exist_ok=True)
            page.screenshot(path=os.path.join(SHOTS, "59-audio-light-v56.png"))

        # ── 8. 서비스 워커 · 콘솔 ───────────────────────────────────────
        print("\n[8] 서비스 워커 · 콘솔 오류")
        sw = page.evaluate("async () => (await (await fetch('sw.js', { cache: 'no-store' })).text())")
        hit = re.search(r"xynx-studio-shell-v(\d+)", sw)
        check("SW 캐시가 xynx-studio-shell-v56 이상", bool(hit) and int(hit.group(1)) >= 56,
              sw[sw.find("CACHE_NAME"):sw.find("CACHE_NAME") + 60] if "CACHE_NAME" in sw else "CACHE_NAME 없음")
        noisy = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()
                 and "manifest" not in e.lower()]
        check("콘솔 오류 0", not noisy, "; ".join(noisy[:3]))

        browser.close()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  ❌ " + f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
