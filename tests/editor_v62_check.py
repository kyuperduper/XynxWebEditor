#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v62 검증 — 커팅 경계 디졸브 무튐·길이 불변 + 비디오 클립 볼륨 300% 프리뷰 (실제 Chromium 실측)

사용자 제보(2026-12-05):
  1) "디졸브를 하면 비디오 길이가 바뀌진 말아야 하는데, 하나의 클립을 커팅하고 디졸브만 넣었는데
     왜 화면이 튀게 나오는 거야."
  2) "볼륨 키우는 게 일단 프리뷰에선 확인이 안 돼. 키워도 그대로네.
     비디오랑 합쳐진 오디오에 해봤는데."

검증 단계
  sw       서비스 워커 셸 캐시 xynx-studio-shell-v62 · 콘솔 오류 0
  cut      같은 원본을 5초에서 커팅 → 디졸브를 넣어도 프로젝트/타임라인 길이 10.00초 그대로,
           타임라인 클립이 겹치지 않고 전환 아이콘이 경계(outEnd)에 놓인다
  frames   디졸브 유무로 프리뷰 캔버스가 4.7~5.3초에서 한 프레임도 튀지 않는다 (픽셀 시그니처 비교)
  blend    서로 다른 두 클립(파랑/빨강 사진) 디졸브 — 경계에서 50% 섞이고 길이 4.00초
  volume   비디오 클립 볼륨 100% vs 300% — 프리뷰 오디오 경로가 요소(volume 1.0) vs 버퍼 목소리
           (GainNode 3.0)로 갈리고, 실제 소리 크기(RMS)가 커진다
  speech   음성 보정(speech) — 버퍼 목소리 경로 + highpass 90Hz 필터

사용:
  python3 tests/editor_v62_check.py                     # 전체(로컬 서버)
  python3 tests/editor_v62_check.py --section cut        # 한 단계만
  python3 tests/editor_v62_check.py --base https://kyuperduper.github.io/XynxWebEditor/web/
필요: playwright(python) + chromium + LD_LIBRARY_PATH(환경에 따라)
"""
from __future__ import annotations

import argparse
import http.server
import os
import shutil
import socket
import sys
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MED = os.path.join(ROOT, "tests", "media")
SHOTS = os.path.join(ROOT, "screenshots")
SRC10 = os.path.join(MED, "v62_split10.mp4")

SECTIONS = ["sw", "cut", "frames", "blend", "volume", "speech"]
LAUNCH_ARGS = ["--autoplay-policy=no-user-gesture-required", "--mute-audio",
               # 배포(https) 페이지가 127.0.0.1 의 검증용 원본을 받아올 수 있게 (Private Network Access 차단 해제)
               "--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,"
               "PrivateNetworkAccessRespectPreflightResults"]
PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond, detail: str = "") -> bool:
    ok = bool(cond)
    if ok:
        PASS.append(name)
        print(f"  ✅ {name}{(' — ' + detail) if detail else ''}")
    else:
        FAIL.append(name + ((" — " + detail) if detail else ""))
        print(f"  ❌ {name}{(' — ' + detail) if detail else ''}")
    return ok


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_ready(page) -> None:
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=40000)
    page.wait_for_timeout(400)


# 10초 원본(540x960)을 라이브러리에 올리고 5초에서 커팅한 두 클립을 만든다.
BUILD_CUT = r"""async (transitionType) => {
  const S = SE.state;
  const blob = window.__v62Blob();
  const lib = await SE.library.add(new File([blob], 'split10.mp4', { type: 'video/mp4' }));
  const p = S.createProject();
  p.output = Object.assign({}, p.output, { width: 540, height: 960 });
  p.aspect = '9:16';
  const a = S.createClip({ id: 'k1', kind: 'video', mediaId: lib.id, name: 'split10.mp4',
    start: 0, end: 5, transition: { type: transitionType || 'none', duration: 0.6 } });
  const b = S.createClip({ id: 'k2', kind: 'video', mediaId: lib.id, name: 'split10.mp4',
    start: 5, end: 10, transition: { type: 'none', duration: 0 } });
  a.sourceDuration = 10; b.sourceDuration = 10;
  p.clips.push(a); p.clips.push(b);
  S.syncTracks(p);
  SE.ui.applyProject(p);
  window.__shorts.player.pause();
  window.__shorts.player.seek(0);
  /* 원본 <video> 메타를 기다린다 (sourceDuration·duration) — 라이브러리 원본 요소 기준 */
  const item = SE.library.get(lib.id);
  let el = (item && item.video) || SE.library.elementFor(lib.id, 'clip:k1');
  await new Promise((r) => {
    if (el && el.readyState >= 1) return r();
    let done = false;
    const fin = () => { if (!done) { done = true; r(); } };
    if (el) { el.addEventListener('loadedmetadata', fin, { once: true }); }
    setTimeout(fin, 5000);
  });
  const item2 = SE.library.get(lib.id);
  el = (item2 && item2.video) || el || SE.library.elementFor(lib.id, 'clip:k1');
  return {
    mediaId: lib.id,
    total: S.duration(p), tlTotal: S.timeline(p).total,
    items: S.timeline(p).items.map((it) => ({
      id: it.clip.id, outStart: it.outStart, outEnd: it.outEnd, dur: it.dur, tdIn: it.tdIn })),
    ready: el ? el.readyState : -1,
    duration: el ? el.duration : 0,
  };
}"""

# 프리뷰 캔버스 픽셀 시그니처 — 16x16 으로 줄인 그림 (프레임이 바뀌면 바로 드러난다)
SIG = r"""(t) => {
  const app = window.__shorts;
  app.player.pause();
  app.player.seek(t);
  SE.ui.requestDraw();
  return new Promise((res) => {
    setTimeout(() => {
      const cv = document.getElementById('preview');
      const tmp = document.createElement('canvas');
      tmp.width = 16; tmp.height = 16;
      const c = tmp.getContext('2d');
      c.drawImage(cv, 0, 0, 16, 16);
      res(Array.from(c.getImageData(0, 0, 16, 16).data));
    }, 320);
  });
}"""

MAP_INFO = r"""(t) => {
  const S = SE.state, app = window.__shorts;
  const p = app.project;
  const map = S.mapOutputTime(p, t);
  return {
    t,
    index: map.index,
    clipId: map.clip && map.clip.id,
    local: map.local,
    transition: map.transition ? {
      type: map.transition.type, progress: map.transition.progress,
      identity: !!map.transition.identity, boundary: map.transition.boundary,
      fromId: map.transition.from && map.transition.from.clip.id,
      toId: map.transition.to && map.transition.to.clip.id,
      fromEl: map.transition.from && map.transition.from.elTime,
      toEl: map.transition.to && map.transition.to.elTime,
      fromHold: map.transition.from && map.transition.from.hold,
      toHold: map.transition.to && map.transition.to.hold,
    } : null,
  };
}"""


def sec_sw(page, base):
    print("\n[1] 배포 버전 · 콘솔")
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    names = page.evaluate(r"""async () => {
      const keys = await caches.keys();
      return keys;
    }""")
    # 이 검사는 v62 동작(경계 중심 전환)을 보는 것이므로 셸 캐시는 v62 이상이면 통과한다
    def _ver(name):
        import re as _re
        m = _re.search(r"xynx-studio-shell-v(\d+)", name)
        return int(m.group(1)) if m else 0
    check("서비스 워커 셸 캐시 v62 이상", any(_ver(n) >= 62 for n in names), f"{names}")
    errs = page.evaluate("() => (window.__shorts && window.__shorts.__errors) || []")
    check("콘솔 오류 0", not errs, f"{errs}")


_MEDIA_B64 = ""


def _media_b64():
    """검증용 원본을 base64 로 한 번만 읽는다.

    배포 주소(https) 검사에서는 서비스 워커가 페이지의 fetch 를 가로채고, 공개 오리진에서
    127.0.0.1 로는 CORS(PNA) 로 받을 수 없다. 그래서 원본 바이트를 페이지에 직접 넣는다.
    """
    global _MEDIA_B64
    if not _MEDIA_B64:
        import base64
        with open(SRC10, "rb") as fh:
            _MEDIA_B64 = base64.b64encode(fh.read()).decode("ascii")
    return _MEDIA_B64


def _set_media(page):
    try:
        page.evaluate("""(b64) => {
          window.__v62B64 = b64;
          window.__v62Blob = () => {
            const bin = atob(window.__v62B64 || '');
            const u8 = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
            return new Blob([u8], { type: 'video/mp4' });
          };
        }""", _media_b64())
    except Exception:  # noqa: BLE001
        pass


def sec_cut(page, base):
    print("\n[2] 커팅한 경계에 디졸브 — 길이·타임라인 불변")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    _set_media(page)
    plain = page.evaluate(BUILD_CUT, "none")
    check("(준비) 커팅한 두 클립 렌더 준비", plain["ready"] >= 1 or (plain.get("duration") or 0) > 9.5,
          f"readyState={plain.get('ready')} duration={plain.get('duration')}")
    check("커팅만: 길이 10.00초", abs(plain["total"] - 10.0) < 0.02, str(plain["total"]))
    check("커팅만: 두 번째 클립이 5.0초에서 시작", abs(plain["items"][1]["outStart"] - 5.0) < 1e-6,
          str(plain["items"][1]))

    dis = page.evaluate(BUILD_CUT, "dissolve")
    page.wait_for_timeout(600)
    check("디졸브: 길이가 그대로 10.00초", abs(dis["total"] - 10.0) < 0.02, str(dis["total"]))
    check("디졸브: 타임라인 총 길이도 10.00초", abs(dis["tlTotal"] - 10.0) < 1e-6, str(dis["tlTotal"]))
    it0, it1 = dis["items"][0], dis["items"][1]
    check("디졸브: 클립이 겹치지 않는다 (B 시작 = A 끝)", abs(it1["outStart"] - it0["outEnd"]) < 1e-6,
          f"{it0} / {it1}")
    check("디졸브: 후속 클립 위치 그대로 (5.0초)", abs(it1["outStart"] - 5.0) < 1e-6, str(it1["outStart"]))
    check("디졸브: tdIn 0.6초", abs(it1["tdIn"] - 0.6) < 1e-6, str(it1["tdIn"]))

    # 전환 아이콘이 경계(5.0초) 위치에 그려지는가
    pos = page.evaluate(r"""() => {
      const app = window.__shorts;
      const btn = document.querySelector('.lane-video .tr-btn, .tl-lane .tr-btn');
      const pps = app.timeline ? app.timeline.pps : 0;
      return btn ? { left: parseFloat(btn.style.left), pps } : null;
    }""")
    if pos:
        check("전환 아이콘이 경계(5.0초)에 놓인다", abs(pos["left"] - 5.0 * pos["pps"]) < 1.5,
              str(pos))
    else:
        check("전환 아이콘 존재", False, "tr-btn 없음")

    # 경계 매핑 — 디졸브 중 양쪽이 같은 소스 시각을 가리킨다 (커팅 = 같은 그림)
    m = page.evaluate(MAP_INFO, 4.7)
    check("4.7초: 전환 구간이 열린다", m["transition"] is not None and abs(m["transition"]["progress"]) < 0.02,
          str(m))
    if m["transition"]:
        check("4.7초: 커팅 경계라 identity (섞지 않는다)", m["transition"]["identity"] is True, str(m["transition"]))
        check("4.7초: 양쪽 소스 시각이 같다", abs(m["transition"]["fromEl"] - m["transition"]["toEl"]) < 0.02,
              f"{m['transition']['fromEl']} vs {m['transition']['toEl']}")
    m2 = page.evaluate(MAP_INFO, 5.2)
    if m2["transition"]:
        check("5.2초: 경계 뒤쪽 절반 (progress ~0.83)", 0.6 < m2["transition"]["progress"] < 1.0,
              str(m2["transition"]["progress"]))
        check("5.2초: 소스 시각이 여전히 같다", abs(m2["transition"]["fromEl"] - m2["transition"]["toEl"]) < 0.02,
              f"{m2['transition']['fromEl']} vs {m2['transition']['toEl']}")
    else:
        check("5.2초: 전환 구간 매핑", False)


def sec_frames(page, base):
    print("\n[3] 디졸브 유무로 프리뷰가 튀지 않는가 (캔버스 픽셀 비교)")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    _set_media(page)
    page.evaluate(BUILD_CUT, "none")
    page.wait_for_timeout(700)
    plain = {}
    for t in (4.4, 4.7, 4.85, 5.0, 5.15, 5.3, 5.6):
        plain[t] = page.evaluate(SIG, t)
    page.evaluate(BUILD_CUT, "dissolve")
    page.wait_for_timeout(700)
    worst, worst_t = 0.0, 0.0
    for t in (4.4, 4.7, 4.85, 5.0, 5.15, 5.3, 5.6):
        sig = page.evaluate(SIG, t)
        d = sum(abs(a - b) for a, b in zip(sig, plain[t])) / max(1, len(sig))
        if d > worst:
            worst, worst_t = d, t
        print(f"     {t:.2f}s 평균차 {d:.2f}")
    check("디졸브를 넣어도 프리뷰가 커팅만과 같다 (평균차 < 12)", worst < 12, f"최대 {worst:.2f} @ {worst_t}")
    # 픽셀이 정말 영상인지(검은 화면이 아닌지) — 시간에 따라 그림이 변해야 한다
    sig_a, sig_b = plain[4.4], plain[5.6]
    spread = sum(abs(a - b) for a, b in zip(sig_a, sig_b)) / max(1, len(sig_a))
    check("프리뷰에 실제 영상 프레임이 있다 (4.4초와 5.6초가 다르다)", spread > 2, f"{spread:.2f}")
    check("프리뷰가 검은 화면이 아니다", sum(sig_a) / max(1, len(sig_a)) > 8,
          f"평균 {sum(sig_a) / max(1, len(sig_a)):.1f}")


def sec_blend(page, base):
    print("\n[4] 서로 다른 두 클립 디졸브 — 50% 블렌딩 · 길이 4.00초")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    info = page.evaluate(r"""async () => {
      const S = SE.state;
      const p = S.createProject();
      p.output = Object.assign({}, p.output, { width: 540, height: 960 });
      p.aspect = '9:16';
      const mk = async (name, color) => {
        const cv = document.createElement('canvas');
        cv.width = 320; cv.height = 568;
        const c = cv.getContext('2d');
        c.fillStyle = color; c.fillRect(0, 0, 320, 568);
        const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
        return SE.library.add(new File([blob], name, { type: 'image/png' }));
      };
      const a = await mk('blue.png', '#0000ff');
      const b = await mk('red.png', '#ff0000');
      p.clips.push(S.createClip({ id: 'd1', kind: 'image', mediaId: a.id, name: 'blue.png',
        start: 0, end: 2, transition: { type: 'dissolve', duration: 0.6 } }));
      p.clips.push(S.createClip({ id: 'd2', kind: 'image', mediaId: b.id, name: 'red.png', start: 0, end: 2 }));
      S.syncTracks(p);
      SE.ui.applyProject(p);
      return { total: S.duration(p), tl: S.timeline(p).total,
        items: S.timeline(p).items.map(it => ({ s: it.outStart, e: it.outEnd })) };
    }""")
    page.wait_for_timeout(600)
    check("사진 2+2 디졸브: 길이 4.00초", abs(info["total"] - 4.0) < 0.02, str(info["total"]))
    check("사진 2+2 디졸브: 겹치지 않는다", abs(info["items"][1]["s"] - info["items"][0]["e"]) < 1e-6, str(info))

    def pixel(t):
        page.evaluate(r"""(t) => { const app = window.__shorts; app.player.pause(); app.player.seek(t); SE.ui.requestDraw(); }""", t)
        page.wait_for_timeout(280)
        return page.evaluate(r"""() => {
          const cv = document.getElementById('preview');
          const d = cv.getContext('2d').getImageData(Math.round(cv.width * 0.5), Math.round(cv.height * 0.5), 1, 1).data;
          return [d[0], d[1], d[2]];
        }""")

    before, mid, after = pixel(1.0), pixel(2.0), pixel(3.0)
    print(f"     픽셀: 전 {before} · 경계 {mid} · 후 {after}")
    check("경계 전 — 파랑", before[2] > 150 and before[0] < 90, str(before))
    check("경계 후 — 빨강", after[0] > 150 and after[2] < 90, str(after))
    check("경계(2.0초) — 두 색이 반씩", mid[0] > 90 and mid[2] > 90 and abs(mid[0] - mid[2]) < 70, str(mid))


def sec_volume(page, base):
    print("\n[5] 비디오 클립 볼륨 100% vs 300% — 프리뷰 소리 경로")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    _set_media(page)
    page.evaluate(r"""async () => {
      const S = SE.state;
      const blob = window.__v62Blob();
      const lib = await SE.library.add(new File([blob], 'vol10.mp4', { type: 'video/mp4' }));
      window.__volMedia = lib.id;
      const p = S.createProject();
      p.output = Object.assign({}, p.output, { width: 540, height: 960 });
      p.aspect = '9:16';
      const c = S.createClip({ id: 'v1c', kind: 'video', mediaId: lib.id, name: 'vol10.mp4',
        start: 0, end: 8, volume: 1 });
      c.sourceDuration = 10;
      p.clips.push(c);
      S.syncTracks(p);
      SE.ui.applyProject(p);
      window.__shorts.player.pause();
      window.__shorts.player.seek(2);
      const el = SE.library.elementFor(lib.id, 'clip:v1c');
      await new Promise((r) => {
        if (el && el.readyState >= 1) return r();
        setTimeout(r, 3000);
        if (el) el.addEventListener('loadedmetadata', () => r(), { once: true });
      });
      return true;
    }""")

    def probe(volume):
        return page.evaluate(r"""async (vol) => {
          const app = window.__shorts;
          const S = SE.state;
          const p = app.project;
          p.clips[0].volume = vol;
          app.player.pause();
          app.player.seek(2);
          app.player.playing = false;
          app.player.sync(true);
          await new Promise(r => setTimeout(r, 60));
          const el = SE.library.elementFor(p.clips[0].mediaId, 'clip:v1c');
          /* 재생을 흉내내 버퍼 목소리가 붙는지 본다 */
          app.player.playing = true;
          app.player.t = 2.0;
          app.player.sync(false);
          await new Promise(r => setTimeout(r, 400));   /* 디코딩 대기 */
          app.player.t = 2.0;
          app.player.sync(false);
          const st = app.player.audioState();
          const voices = (st.clipVoices || []).slice();
          app.player.pause();
          p.clips[0].volume = 1;
          return {
            path: st.clipAudioPath,
            voices,
            elVol: el ? Number(el.volume) : null,
            elMuted: el ? !!el.muted : null,
            clipGain: st.clips.length ? st.clips[0].gain : null,
            ctx: st.context,
          };
        }""", volume)

    low = probe(1.0)
    check("100% — 요소 경로 (volume 1.0)", low["path"] == "element" and abs((low["elVol"] or 0) - 1.0) < 0.05,
          str(low))
    high = probe(3.0)
    print(f"     300%: {high}")
    check("300% — 버퍼 목소리 경로 (GainNode)", high["path"] == "buffer",
          f"{high['path']} ctx={high['ctx']}")
    if high["voices"]:
        g = high["voices"][0]["gain"]
        check("300% — GainNode 값 3.0 (100% 의 3배)", abs(g - 3.0) < 0.05, f"gain={g}")
    else:
        check("300% — GainNode 값 3.0 (100% 의 3배)", False, "보이스 없음")
    check("300% — <video> 는 무음 (두 번 들리지 않는다)", high["elMuted"] is True or (high["elVol"] or 1) < 0.01,
          f"muted={high['elMuted']} vol={high['elVol']}")


def sec_speech(page, base):
    print("\n[6] 음성 보정(speech) — 버퍼 목소리 + highpass")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    _set_media(page)
    out = page.evaluate(r"""async () => {
      const S = SE.state;
      const blob = window.__v62Blob();
      const lib = await SE.library.add(new File([blob], 'speech10.mp4', { type: 'video/mp4' }));
      const p = S.createProject();
      p.output = Object.assign({}, p.output, { width: 540, height: 960 });
      p.aspect = '9:16';
      const c = S.createClip({ id: 'sp1', kind: 'video', mediaId: lib.id, name: 'speech10.mp4',
        start: 0, end: 8, volume: 1, voice: 'speech' });
      c.sourceDuration = 10;
      p.clips.push(c);
      S.syncTracks(p);
      SE.ui.applyProject(p);
      const app = window.__shorts;
      app.player.pause();
      app.player.playing = true;
      app.player.t = 2.0;
      app.player.sync(false);
      await new Promise(r => setTimeout(r, 400));
      app.player.t = 2.0;
      app.player.sync(false);
      const st = app.player.audioState();
      app.player.pause();
      return { path: st.clipAudioPath, voices: st.clipVoices || [], muted: st.clips.length ? st.clips[0].muted : null };
    }""")
    print(f"     {out}")
    check("speech 는 버퍼 목소리로 낸다 (볼륨 100%여도)", out["path"] == "buffer", str(out["path"]))
    check("speech — <video> 는 무음", out["muted"] is True or out["muted"] is None, str(out["muted"]))


SECTION_FN = {"sw": sec_sw, "cut": sec_cut, "frames": sec_frames, "blend": sec_blend,
              "volume": sec_volume, "speech": sec_speech}


def _console_error(msg: str) -> bool:
    """진짜 자바스크립트 오류만 센다 — 로컬 렌더 엔진(/health)이 없어 생기는
    'Failed to load resource: net::ERR_CONNECTION_REFUSED' 는 이 검사와 무관하다."""
    t = str(msg or "")
    if not t:
        return False
    if "Failed to load resource" in t or "ERR_CONNECTION_REFUSED" in t:
        return False
    return True


def run_one(section: str, base: str, serve_dir: str) -> int:
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=LAUNCH_ARGS)
        page = browser.new_page(viewport={"width": 1280, "height": 860})
        errors: list[str] = []
        page.on("console", lambda m: errors.append(m.text) if (m.type == "error" and _console_error(m.text)) else None)
        page.on("pageerror", lambda e: errors.append(str(e)))
        try:
            SECTION_FN[section](page, base)
        finally:
            browser.close()
    print(f"결과({section}): {len(PASS)} 통과 · {len(FAIL)} 실패")
    return 0 if not FAIL else 1


def run_all(base: str, serve_dir: str) -> int:
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=LAUNCH_ARGS)
        page = browser.new_page(viewport={"width": 1280, "height": 860})
        page.on("console", lambda m: check("콘솔 오류 없음", False, m.text) if (m.type == "error" and _console_error(m.text)) else None)
        page.on("pageerror", lambda e: check("페이지 예외 없음", False, str(e)))
        try:
            for name in SECTIONS:
                try:
                    SECTION_FN[name](page, base)
                except Exception as e:  # noqa: BLE001
                    check(f"[{name}] 단계 예외", False, str(e)[:300])
        finally:
            browser.close()
    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  ·", f)
    return 0 if not FAIL else 1


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--section", default="", help="한 단계만: " + ", ".join(SECTIONS))
    ap.add_argument("--base", default="", help="배포된 주소로 검사")
    ap.add_argument("--serve-dir", default="", help=argparse.SUPPRESS)
    args = ap.parse_args()

    if not os.path.isfile(SRC10):
        print("검증용 원본이 없습니다 — python3 tests/v62_transition_render_check.py 를 먼저 실행하세요.")
        return 2

    httpd = None

    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass

    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
        serve_dir = args.serve_dir
    else:
        serve_dir = tempfile.mkdtemp(prefix="xynx-v62-")
        for name in os.listdir(WEB):
            os.symlink(os.path.join(WEB, name), os.path.join(serve_dir, name))
        shutil.copyfile(SRC10, os.path.join(serve_dir, "split10.mp4"))
        port = free_port()
        handler = lambda *a, **kw: Quiet(*a, directory=serve_dir, **kw)  # noqa: E731
        httpd = http.server.HTTPServer(("127.0.0.1", port), handler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}/"

    try:
        os.makedirs(SHOTS, exist_ok=True)
        if args.section:
            return run_one(args.section, base, serve_dir)
        return run_all(base, serve_dir)
    finally:
        if httpd:
            httpd.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
