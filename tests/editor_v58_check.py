#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v58 검증 — 페이드가 걸린 오디오가 실제로 소리를 내는가 (실제 브라우저 · 출력 RMS 실측)

사용자 제보(2026-12-04): "페이드 들어간 오디오가 소리가 안 나".

v58 의 계약
  · 페이드 아이템의 소리를 버퍼 보이스(AudioBufferSourceNode → GainNode)가 실제로 내고 있을 때만
    요소(<audio>/<video>)를 세운다. 보이스를 걸지 못했거나(start 예외) 원본이 짧거나 이미 끝났으면
    그 프레임은 요소 경로가 소리를 낸다 — 페이드 트랙이 통째로 무음이 되는 경로를 없앤다.
  · 일시적 디코딩 실패는 몇 초 뒤 한 번 더 시도한다.
  · 디코딩용 AudioContext 는 하나를 돌려 쓴다(모바일 AudioContext 개수 한도).
  · state() 로 아이템별 '어느 경로가 소리를 내는지' 바로 볼 수 있다.

측정 방법
  · destination 으로 가는 모든 WebAudio 신호를 AnalyserNode 로 탭해 RMS 를 잰다 (버퍼 경로).
  · 요소 경로(<audio>/<video> 직접 재생)는 WebAudio 그래프가 아니라 탭에 잡히지 않으므로
    요소 상태(muted·volume·paused·readyState·currentTime)로 확인한다.

검사 단계 (각 단계는 별도 프로세스에서 새 브라우저로 실행된다 — 이 환경의 프로세스 한도 보호)
  sw     서비스 워커 캐시 v58 · 콘솔 오류 0
  wav    일반 오디오(WAV) 페이드 인/아웃 — RMS 가 페이드 곡선대로 오르내린다 · GainNode 값
  video  영상에서 분리한 오디오(sourceKind='video') 페이드 — 같은 곡선으로 실제 소리
  live   재생 중 페이드 변경 · 일시정지→재생 · 시크 · 분할 뒤에도 무음 없음
  short  원본보다 긴 구간 — 버퍼가 덮지 못하는 꼬리에서 보이스를 계속 만들지 않는다
  start  AudioBufferSourceNode.start() 예외 — 무음 대신 요소가 소리를 낸다
  decode 디코딩 실패 원본 — 요소 경로가 소리를 낸다
  ios    요소 volume 쓰기가 무시되는 기기(iOS) — 버퍼 경로가 페이드를 낸다
  susp   AudioContext suspended → 요소 폴백이 음소거되지 않는다 · running 복귀 시 다시 버퍼
  exp    내보내기(setBufferPath false→true) 왕복 · state() 진단

사용:
  python3 tests/editor_v58_check.py                 # 전체(단계별 프로세스)
  python3 tests/editor_v58_check.py --section wav   # 한 단계만
  python3 tests/editor_v58_check.py --base https://kyuperduper.github.io/XynxWebEditor/web/ --section sw
필요: playwright(python) + chromium (LD_LIBRARY_PATH 가 필요할 수 있다)
환경변수: XYNX_CHROME · XYNX_CHROME_ARGS
"""
from __future__ import annotations

import argparse
import http.server
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MED = os.path.join(ROOT, "tests", "media")
CHROME = os.environ.get("XYNX_CHROME", "")
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]

# 단계별 함수 — '--section 이름' 으로 하나만 돌릴 수 있다
SECTIONS = ["sw", "wav", "video", "live", "short", "start", "decode", "ios", "susp", "exp"]
# 이 환경은 프로세스·스레드 한도가 작아 크로미움을 여러 번 띄우면 죽는다 —
# 기본 실행은 단계를 묶어 한 브라우저에서 이어서 돌린다(그룹 사이에서만 브라우저를 새로 띄운다).
GROUPS = {"sw": ["sw"], "core": ["wav", "video", "live"],
          "fallback": ["short", "start", "decode"], "device": ["ios", "susp", "exp"]}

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


# ── destination 으로 가는 모든 신호를 AnalyserNode 로 탭한다 (측정 전용, 재생 경로는 그대로) ──
TAP = r"""
(() => {
  const oConnect = AudioNode.prototype.connect;
  window.__probe = null;
  window.__noTap = new WeakSet();
  window.__starts = 0;
  window.__decode = 0;
  function probeFor(ctx) {
    if (window.__probe && window.__probe.context === ctx) return window.__probe;
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    window.__noTap.add(sink);
    oConnect.call(an, sink);
    oConnect.call(sink, ctx.destination);
    window.__probe = an;
    return an;
  }
  AudioNode.prototype.connect = function (dest, ...rest) {
    const r = oConnect.call(this, dest, ...rest);
    try {
      if (dest && dest.context && dest === dest.context.destination && !window.__noTap.has(this)) {
        oConnect.call(this, probeFor(this.context), ...rest);
      }
    } catch (e) { window.__tapErr = String(e); }
    return r;
  };
  window.__rms = () => {
    const an = window.__probe;
    if (!an) return null;
    const b = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(b);
    let s = 0;
    for (let i = 0; i < b.length; i++) s += b[i] * b[i];
    return Math.sqrt(s / b.length);
  };
  const AC = window.AudioContext || window.webkitAudioContext;
  const oSrc = AC.prototype.createBufferSource;
  AC.prototype.createBufferSource = function () {
    const src = oSrc.call(this);
    const oStart = src.start.bind(src);
    src.start = (...a) => {
      if (window.__failStart) throw new Error('start 실패(테스트)');
      window.__starts += 1;
      return oStart(...a);
    };
    return src;
  };
  const oDec = AC.prototype.decodeAudioData;
  AC.prototype.decodeAudioData = function (...a) {
    window.__decode += 1;
    return oDec.apply(this, a);
  };
})();
"""

# 프로젝트 구성: 빈 V1 클립 + 오디오 트랙에 페이드 아이템 하나
BUILD = r"""async ({media, fadeIn, fadeOut, volume, duration, trimEnd, sourceKind, seconds}) => {
  const S = SE.state, app = window.__shorts;
  let blob;
  if (media === 'inline') {
    const secs = seconds || (duration + 4);
    const sr = 48000;
    const n = Math.round(secs * sr);
    const buf = new ArrayBuffer(44 + n * 4);
    const v = new DataView(buf);
    const str = (off, t) => { for (let i = 0; i < t.length; i++) v.setUint8(off + i, t.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true);
    v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 4, true);
    for (let i = 0; i < n; i++) {
      const s = Math.round(0.35 * 32767 * Math.sin((i / sr) * 2 * Math.PI * 440));
      v.setInt16(44 + i * 4, s, true); v.setInt16(46 + i * 4, s, true);
    }
    blob = new Blob([buf], { type: 'audio/wav' });
  } else {
    const res = await fetch(media);
    blob = await res.blob();
  }
  const file = new File([blob], media === 'inline' ? 'tone.wav' : media.replace('/', ''),
    { type: blob.type || 'audio/wav' });
  const item = await SE.library.add(file, { persist: false });
  const p = S.createProject();
  /* V1 은 원본 없는 클립 — 이 검사는 오디오 트랙만 본다 (요소는 만들지 않는다) */
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: '', name: 'V1',
    sourceDuration: duration, start: 0, end: duration, speed: 1, volume: 1, muted: true }));
  const tr = S.addTrack(p, 'audio');
  const aitem = S.normalizeAudioItem({
    id: 'a1', mediaId: item.id, name: item.name, start: 0, duration: duration,
    trimStart: 0, trimEnd: trimEnd || duration, sourceDuration: item.duration || duration,
    trackId: tr.id, volume: volume, fadeIn: fadeIn, fadeOut: fadeOut,
    sourceKind: sourceKind || '',
  });
  S.trackItems(p, S.trackById(p, tr.id)).push(aitem);
  S.syncTracks(p);
  SE.ui.applyProject(p);
  app.player.seek(0);
  return { mediaId: item.id, kind: item.kind, dur: item.duration, track: tr.id };
}"""

STATE = r"""() => {
  const app = window.__shorts, mix = app.player.mixer;
  const p = app.project, S = SE.state;
  const items = S.tracksOf(p, 'audio').map(t => S.trackItems(p, t)).flat().filter(i => i && i.mediaId);
  return {
    t: +app.player.currentTime().toFixed(2), playing: app.player.playing,
    rms: window.__rms(), ctx: (SE.sfx.sharedContext() || {}).state,
    starts: window.__starts, decode: window.__decode,
    mix: mix.state(items),
    toast: Array.from(document.querySelectorAll('#toastWrap .toast')).map(n => n.textContent).join(' | '),
  };
}"""


def sample(page, n=10, step=100):
    rows = []
    for _ in range(n):
        page.wait_for_timeout(step)
        row = page.evaluate(STATE)
        if not isinstance(row, dict):
            raise RuntimeError(f"STATE 가 dict 가 아니다: {str(row)[:200]}")
        rows.append(row)
    return rows


def rms_of(rows):
    return [r["rms"] if r["rms"] is not None else 0 for r in rows]


def short_rms(rows, n=6):
    return "[" + ", ".join(f"{v:.4f}" for v in rms_of(rows)[:n]) + "]"


def item_state(rows, key="a1"):
    for r in rows:
        for m in r["mix"]:
            if m["id"] == key:
                return m
    return None


def play(page):
    page.click("#btnPlay")
    page.wait_for_timeout(120)


# ─────────────────────────────────────────────────────────────── 단계들
def sec_sw(page, base):
    print("\n[1] 배포 버전 · 콘솔")
    swc = page.evaluate("""async () => {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        const names = await caches.keys();
        return { reg: !!reg, names };
      } catch (e) { return { reg: false, names: [], err: String(e) }; }
    }""")
    def _shell_v(n):
        m = re.search(r"xynx-studio-shell-v(\d+)", n)
        return int(m.group(1)) if m else 0
    check("서비스 워커 캐시 xynx-studio-shell-v58 이상",
          any(_shell_v(n) >= 58 for n in swc.get("names", [])),
          f"{swc.get('names')}")


def sec_wav(page, base):
    print("\n[2] 일반 오디오(WAV) 페이드 인/아웃 — destination RMS 실측")
    page.evaluate(BUILD, {"media": "inline", "fadeIn": 2, "fadeOut": 2, "volume": 0.8,
                          "duration": 8, "trimEnd": 8})
    page.wait_for_timeout(300)
    play(page)
    rows = sample(page, n=6, step=120)
    early = max(rms_of(rows))
    rows2 = sample(page, n=10, step=120)
    plateau = max(rms_of(rows2))
    mid_gain = [m["voice"]["gain"] for m in rows2[-1]["mix"] if m["voice"]]
    iq = item_state(rows2)
    check("페이드 아이템이 버퍼 보이스로 소리를 낸다 (RMS > 0)", plateau > 0.02,
          f"plateau RMS {plateau:.4f} · start {rows2[-1]['starts']}회")
    check("페이드 인 구간(0.1~0.8초)이 정점보다 작다 — 곡선이 실제로 걸린다", 0 < early < plateau - 0.005,
          f"early {early:.4f} < plateau {plateau:.4f}")
    check("GainNode 값이 페이드 곡선과 맞는다 (0.8 × 페이드)",
          bool(mid_gain) and abs(mid_gain[0] - 0.8) < 0.05, f"gain {mid_gain}")
    check("요소는 버퍼가 맡는 동안 세워 둔다 (이중 재생 없음)",
          iq is not None and (iq["element"] is None or (iq["element"]["muted"] and iq["element"]["paused"])),
          f"{iq and iq['element']}")

    page.evaluate("() => window.__shorts.player.seek(6.2)")
    tail = rms_of(sample(page, n=8, step=100))
    tail_txt = "[" + ", ".join(f"{v:.4f}" for v in tail) + "]"
    check("페이드 아웃 구간에서 RMS 가 줄어든다", len(tail) >= 4 and tail[0] > tail[-1],
          tail_txt)


def sec_video(page, base):
    print("\n[3] 영상에서 분리한 오디오(sourceKind='video') 페이드 — 실제 소리")
    built = page.evaluate(BUILD, {"media": "/clip_v58.mp4", "fadeIn": 1.5, "fadeOut": 1.5,
                                  "volume": 0.8, "duration": 3, "trimEnd": 3, "sourceKind": "video"})
    page.wait_for_timeout(400)
    play(page)
    rows = sample(page, n=12, step=120)
    rms_v = max(rms_of(rows))
    vs = item_state(rows)
    check("영상 분리 오디오도 버퍼 보이스로 소리를 낸다 (RMS > 0)", rms_v > 0.01,
          f"kind {built['kind']} · RMS {rms_v:.4f}")
    check("분리 오디오의 페이드 곡선이 걸린다 (시작 < 정점)",
          rms_of(rows)[1] < 0.75 * rms_v, f"{short_rms(rows, 8)}")
    check("그 아이템은 버퍼 경로 (voice 있음 · failed 아님)",
          bool(vs and vs["voice"]) and not (vs and vs["failed"]), f"{vs and vs['voice']}")


def sec_live(page, base):
    print("\n[4] 재생 중 페이드 변경 · 일시정지→재생 · 시크 · 분할")
    page.evaluate(BUILD, {"media": "inline", "fadeIn": 2, "fadeOut": 2, "volume": 0.8,
                          "duration": 6, "trimEnd": 6})
    page.wait_for_timeout(300)
    play(page)
    page.wait_for_timeout(400)
    page.evaluate("""() => {
      const S = SE.state, p = window.__shorts.project;
      const it = S.tracksOf(p, 'audio').map(t => S.trackItems(p, t)).flat().find(x => x.id === 'a1');
      it.fadeIn = 0.8; it.fadeOut = 0.8; window.__shorts.player.sync(true);
    }""")
    page.evaluate("() => window.__shorts.player.seek(0.6)")
    rows = sample(page, n=8, step=120)
    check("재생 중 페이드 변경 뒤에도 소리 (RMS > 0)", max(rms_of(rows)) > 0.01, short_rms(rows, 8))
    page.click("#btnPlay")
    page.wait_for_timeout(300)
    page.click("#btnPlay")
    page.wait_for_timeout(300)
    rows = sample(page, n=6, step=120)
    check("일시정지 → 다시 재생해도 소리", max(rms_of(rows)) > 0.01, short_rms(rows, 6))
    page.evaluate("() => window.__shorts.player.seek(1.4)")
    rows = sample(page, n=6, step=120)
    check("재생 중 시크 뒤에도 소리", max(rms_of(rows)) > 0.01, short_rms(rows, 6))
    page.evaluate("() => { window.__shorts.player.seek(1.5); SE.ui.select('aitem', 'a1'); }")
    page.wait_for_timeout(150)
    try:
        page.click('.ctx-btn[data-cmd="split"]')
    except Exception:
        pass
    rows = sample(page, n=8, step=120)
    check("분할 뒤에도 소리 (조각마다 페이드 유지)", max(rms_of(rows)) > 0.008, short_rms(rows, 8))


def sec_short(page, base):
    print("\n[5] 원본(4초 영상)보다 긴 구간(8초) — 버퍼가 못 덮는 꼬리에서 보이스를 만들지 않는다")
    page.evaluate("""async () => {
      const S = SE.state, app = window.__shorts;
      const res = await fetch('/clip_v58.mp4');
      const lib = await SE.library.add(new File([await res.blob()], 'clip_v58.mp4', { type: 'video/mp4' }),
        { persist: false });
      const p = S.createProject();
      p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: '', name: 'V1',
        sourceDuration: 8, start: 0, end: 8, volume: 1, muted: true }));
      const tr = S.addTrack(p, 'audio');
      S.trackItems(p, S.trackById(p, tr.id)).push(S.normalizeAudioItem({
        id: 'a1', mediaId: lib.id, name: lib.name, start: 0, duration: 8,
        trimStart: 0, trimEnd: 8, sourceDuration: 8, trackId: tr.id,
        volume: 0.8, fadeIn: 0.5, fadeOut: 0.5, sourceKind: 'video',
      }));
      S.syncTracks(p);
      SE.ui.applyProject(p);
      app.player.seek(0);
      return { libDur: lib.duration };
    }""")
    page.wait_for_timeout(300)
    play(page)
    rows = sample(page, n=6, step=120)
    s_a = item_state(rows)
    check("앞 구간(버퍼가 덮는 곳)은 버퍼 보이스로 소리", bool(s_a and s_a["voice"]), f"{s_a and s_a['voice']}")
    el_a = (s_a or {}).get("element") or {}
    check("그 구간에서 요소를 만들어 두지 않는다 (버퍼가 맡는다)",
          s_a is not None and (el_a.get("muted") in (None, True)), f"{el_a}")
    page.evaluate("() => window.__shorts.player.seek(5.2)")
    page.wait_for_timeout(250)
    before = page.evaluate("() => window.__starts")
    rows = sample(page, n=8, step=120)
    s_b = item_state(rows)
    after = page.evaluate("() => window.__starts")
    check("버퍼가 덮지 못하는 꼬리에서는 보이스를 '재생 중'으로 세지 않는다", not (s_b and s_b["voice"]),
          f"voice {s_b and s_b['voice']} · buffer {s_b and s_b['buffer']}")
    check("그 구간에서 보이스를 반복 생성하지 않는다 (무음 대신 조용히 넘김)", after - before <= 1,
          f"추가 start {after - before}회")


def sec_start(page, base):
    print("\n[6] AudioBufferSourceNode.start() 예외 — 무음 대신 요소로")
    page.evaluate(BUILD, {"media": "inline", "fadeIn": 1, "fadeOut": 1, "volume": 0.8,
                          "duration": 6, "trimEnd": 6})
    page.wait_for_timeout(300)
    page.evaluate("() => { window.__failStart = true; }")
    play(page)
    rows = sample(page, n=8, step=120)
    s = item_state(rows)
    el = (s or {}).get("element") or {}
    check("start() 예외 뒤 버퍼 보이스를 '재생 중'으로 세지 않는다", not (s and s["voice"]),
          f"voice {s and s['voice']} · failed {s and s['failed']}")
    check("대신 요소 경로가 소리를 낸다 (무음 아님)",
          el.get("muted") is False and el.get("paused") is False and el.get("volume", 0) > 0,
          f"{el}")
    check("실패한 원본은 bufferFailed 로 남겨 매 프레임 재시도하지 않는다", bool(s and s["failed"]), f"{s}")


def sec_decode(page, base):
    print("\n[7] 디코딩 실패 원본 — 요소 경로가 소리를 낸다")
    built = page.evaluate(BUILD, {"media": "inline", "fadeIn": 1, "fadeOut": 1, "volume": 0.8,
                                  "duration": 6, "trimEnd": 6})
    page.wait_for_timeout(300)
    page.evaluate("""(id) => {
      const it = SE.library.get(id);
      it.file = { name: 'broken.wav', arrayBuffer: async () => { throw new Error('읽기 실패(테스트)'); } };
      window.__shorts.player.mixer.clearAudioBufferCache(id);
    }""", built["mediaId"])
    play(page)
    rows = sample(page, n=10, step=120)
    s = item_state(rows)
    el = (s or {}).get("element") or {}
    check("디코딩 실패가 bufferFailed 로 기록된다", bool(s and s["failed"]), f"{s}")
    check("그 원본도 요소로 소리를 낸다 (muted=false · paused=false)",
          el.get("muted") is False and el.get("paused") is False and el.get("volume", 0) > 0, f"{el}")


def sec_ios(page, base):
    print("\n[8] iOS 처럼 요소 volume 쓰기가 무시되는 기기 — 버퍼 경로가 페이드를 낸다")
    page.evaluate(BUILD, {"media": "inline", "fadeIn": 2, "fadeOut": 2, "volume": 0.8,
                          "duration": 8, "trimEnd": 8})
    page.wait_for_timeout(300)
    page.evaluate("""() => {
      window.__volTouched = 0;
      Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
        configurable: true,
        get() { return 1; },
        set(v) { window.__volTouched += 1; },   /* iOS: 쓰기가 무시된다 */
      });
    }""")
    play(page)
    rows = sample(page, n=12, step=120)
    check("volume 쓰기가 무시돼도 페이드 오디오가 소리를 낸다 (RMS > 0)", max(rms_of(rows)) > 0.01,
          short_rms(rows, 6) + " …")
    page.evaluate("""() => {
      delete HTMLMediaElement.prototype.volume;   /* 프로토타입 자체 정의를 지워 원래 접근자로 돌린다 */
    }""")


def sec_susp(page, base):
    print("\n[9] AudioContext suspended 폴백 · running 복귀")
    page.evaluate(BUILD, {"media": "inline", "fadeIn": 1, "fadeOut": 1, "volume": 0.8,
                          "duration": 8, "trimEnd": 8})
    page.wait_for_timeout(300)
    play(page)
    page.wait_for_timeout(300)
    page.evaluate("""() => {
      const c = SE.sfx.sharedContext();
      window.__ctx = c;
      window.__fakeState = 'suspended';
      Object.defineProperty(c, 'state', { configurable: true, get: () => window.__fakeState });
    }""")
    page.wait_for_timeout(200)
    page.evaluate("() => window.__shorts.player.sync(true)")
    rows = sample(page, n=5, step=150)
    s1 = item_state(rows)
    el1 = (s1 or {}).get("element") or {}
    check("suspended 면 버퍼 보이스를 잡지 않는다", not (s1 and s1["voice"]), f"voice {s1 and s1['voice']}")
    check("요소 폴백이 음소거되지 않는다 (무음 아님)", el1.get("muted") is False, f"{el1}")
    page.evaluate("() => { window.__fakeState = 'running'; }")
    page.wait_for_timeout(300)
    rows = sample(page, n=8, step=120)
    check("running 으로 돌아오면 버퍼 경로가 다시 소리를 낸다 (RMS > 0)", max(rms_of(rows)) > 0.01,
          short_rms(rows, 6))


def sec_exp(page, base):
    print("\n[10] 내보내기(setBufferPath false→true) 왕복 · state() 진단")
    page.evaluate(BUILD, {"media": "inline", "fadeIn": 1, "fadeOut": 1, "volume": 0.8,
                          "duration": 6, "trimEnd": 6})
    page.wait_for_timeout(300)
    play(page)
    page.wait_for_timeout(300)
    page.evaluate("() => window.__shorts.player.setBufferPath(false)")
    page.wait_for_timeout(300)
    page.evaluate("() => window.__shorts.player.setBufferPath(true)")
    page.wait_for_timeout(300)
    page.evaluate("() => window.__shorts.player.seek(0.4)")
    rows = sample(page, n=10, step=120)
    check("내보내기 왕복 뒤에도 페이드 아이템이 소리를 낸다", max(rms_of(rows)) > 0.01, short_rms(rows, 6))
    m0 = (rows[-1]["mix"] or [{}])[0]
    check("state() 가 경로·보이스·요소를 돌려준다",
          isinstance(m0.get("voice"), dict) or isinstance(m0.get("element"), dict), f"{m0}")


SECTION_FN = {
    "sw": sec_sw, "wav": sec_wav, "video": sec_video, "live": sec_live, "short": sec_short,
    "start": sec_start, "decode": sec_decode, "ios": sec_ios, "susp": sec_susp, "exp": sec_exp,
}


def run_one(section: str, base: str, serve_dir: str | None) -> int:
    from playwright.sync_api import sync_playwright
    names = GROUPS.get(section, [section])
    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {"args": ["--autoplay-policy=no-user-gesture-required", "--mute-audio", *CHROME_ARGS]}
        if CHROME:
            kw["executable_path"] = CHROME
        browser = pw.chromium.launch(**kw)
        page = browser.new_context(viewport={"width": 1280, "height": 860}).new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        page.add_init_script(TAP)
        page.goto(base + "?new=1", wait_until="load")
        wait_ready(page)
        for name in names:
            errors.clear()
            SECTION_FN[name](page, base)
            real = [e for e in errors
                    if "ERR_CONNECTION" not in e and "404" not in e and "no supported sources" not in e]
            check(f"콘솔 오류 0 ({name})", not real, f"{real[:3]}")
            # 다음 단계를 위해 재생만 멈춘다 (AudioContext 는 그대로 — 같은 페이지에서 이어서 검사)
            try:
                page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")
                page.wait_for_timeout(120)
            except Exception:
                pass
        try:
            browser.close()
        except Exception:
            pass
    print(f"결과({section}): {len(PASS)} 통과 · {len(FAIL)} 실패")
    return 0 if not FAIL else 1


def run_all(base: str, serve_dir: str | None) -> int:
    code = 0
    for name in GROUPS:
        cmd = [sys.executable, os.path.abspath(__file__), "--section", name]
        if base.startswith("http"):
            cmd += ["--base", base]
        print(f"\n===== {name} =====", flush=True)
        res = subprocess.run(cmd, cwd=ROOT)
        code = code or res.returncode
    return code


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--section", default="", help="한 단계만: " + ", ".join(SECTIONS))
    ap.add_argument("--base", default="", help="배포된 주소로 검사 (예: https://kyuperduper.github.io/XynxWebEditor/web/)")
    args = ap.parse_args()

    serve_dir = None
    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
        httpd = None
    else:
        serve_dir = tempfile.mkdtemp(prefix="xynx-v58-")
        for name in os.listdir(WEB):
            os.symlink(os.path.join(WEB, name), os.path.join(serve_dir, name))
        clip_src = os.path.join(MED, "clip_portrait.mp4")
        if os.path.exists(clip_src):
            shutil.copyfile(clip_src, os.path.join(serve_dir, "clip_v58.mp4"))
        port = free_port()
        handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=serve_dir, **kw)  # noqa: E731
        httpd = http.server.HTTPServer(("127.0.0.1", port), handler)   # 단일 스레드 — 프로세스 한도가 작은 환경 보호
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}/"

    try:
        if args.section:
            return run_one(args.section, base, serve_dir)
        return run_all(base, serve_dir)
    finally:
        if httpd is not None:
            httpd.shutdown()
        if serve_dir:
            shutil.rmtree(serve_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
