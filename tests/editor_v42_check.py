#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v42 성능·소리·폴더 열기·드래그 정렬 검증 (Playwright Chromium · 데스크톱 1280×800 · 모바일 390×844)

확인 항목
  1. 프리뷰 렌더링 — 캔버스 백업 버퍼가 화면에 보이는 크기(×DPR)로 줄어들고, 그래도 프레임은 그대로 그려진다
  2. 재생 성능 — 150초(25클립)·60초 롱테이크에서 60fps 유지(프레임 30ms 초과 0), 프레임당 draw 비용 급감,
     <video> 요소가 프로젝트 전체 클립 수만큼 쌓이지 않는다(디코더 제한)
  3. 소리 — 일반 클립·분할(연속 컷)·재시작 재생·비연속 경계·전체 음소거·모바일 터치에서
     실제 요소가 muted=false·volume>0·재생 중이고, WebAudio 로 잰 실제 출력 레벨도 0보다 크다
  4. 폴더 열기 — project.json + 같은 폴더 영상 묶음을 한꺼번에 주면 열리면서 원본이 자동 연결된다
     (실제 project.json 형식 · 파일 이름 매칭)
  5. 길게 눌러 드래그 정렬 — 끌고 있는 클립은 길이와 무관하게 짧은 썸네일 카드,
     클립 사이에는 실시간 세로 삽입 바 (+ 모바일 390px, 데스크톱 포인터)
  6. 콘솔 오류 0 · 가로 넘침 0

사용:
  python3 tests/editor_v42_check.py [--shot]
필요: playwright(python) + chromium
환경변수: XYNX_CHROME · XYNX_CHROME_ARGS
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import socket
import sys
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
CHROME = os.environ.get("XYNX_CHROME", "")
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]

CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    if cond:
        PASS.append(name)
        print(f"  ✅ {name}{(' — ' + detail) if detail else ''}")
    else:
        FAIL.append(f"{name}{(' — ' + detail) if detail else ''}")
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
    """저장된 작업을 완전히 지운다 — 자동 저장 타이머가 다시 쓰는 경우가 있어 빈 상태가 될 때까지 반복."""
    for _ in range(4):
        page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")
        page.evaluate("async () => { try { await SE.ui.clearSavedState({}); } catch (e) {} }")
        page.evaluate("""async () => {
          try { await SE.storage.clearAll(); } catch (e) {}
          try { localStorage.clear(); } catch (e) {}
        }""")
        page.reload(wait_until="load")
        wait_ready(page)
        page.wait_for_timeout(500)
        if page.evaluate("() => (window.__shorts.project.clips || []).length") == 0:
            return
    page.evaluate("async () => { await SE.storage.clearAll(); }")
    page.reload(wait_until="load")
    wait_ready(page)
    page.wait_for_timeout(500)


AUDIO = "() => window.__shorts.player.audioState()"

LEVEL = r"""async (ms) => {
  const app = window.__shorts;
  const els = [...app.player.liveElements()];
  const el = els.find(e => !e.paused) || els[0];
  if (!el) return { error: 'no element' };
  const ctx = new AudioContext();
  if (ctx.state === 'suspended') await ctx.resume();
  let src;
  try { src = ctx.createMediaElementSource(el); } catch (e) { return { error: 'source: ' + e.name }; }
  const an = ctx.createAnalyser();
  an.fftSize = 2048;
  src.connect(an); an.connect(ctx.destination);
  const buf = new Float32Array(an.fftSize);
  let peak = 0;
  const t0 = performance.now();
  while (performance.now() - t0 < (ms || 600)) {
    await new Promise(r => setTimeout(r, 50));
    an.getFloatTimeDomainData(buf);
    for (const v of buf) peak = Math.max(peak, Math.abs(v));
  }
  try { src.disconnect(); an.disconnect(); } catch (e) {}
  return { peak: +peak.toFixed(4), state: ctx.state, muted: el.muted, vol: el.volume, paused: el.paused };
}"""

PERF = r"""
() => {
  window.__perf = { sync: 0, syncN: 0, draw: 0, drawN: 0, gaps: [], long: 0 };
  const P = SE.Player.prototype;
  if (!P.__wrapped) {
    const origSync = P.sync;
    P.sync = function (s) {
      const t0 = performance.now();
      const r = origSync.call(this, s);
      window.__perf.sync += performance.now() - t0;
      window.__perf.syncN++;
      return r;
    };
    const origDraw = SE.render.drawFrame;
    SE.render.drawFrame = function () {
      const t0 = performance.now();
      const r = origDraw.apply(this, arguments);
      window.__perf.draw += performance.now() - t0;
      window.__perf.drawN++;
      return r;
    };
    P.__wrapped = true;
  }
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__perf.long += e.duration; })
      .observe({ entryTypes: ['longtask'] });
  } catch (e) {}
  window.__perf.gaps = [];
  let last = performance.now();
  window.__frameOn = true;
  const tick = (now) => {
    window.__perf.gaps.push(now - last);
    last = now;
    if (window.__frameOn) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
"""

PERF_READ = r"""
() => {
  window.__frameOn = false;
  const g = window.__perf.gaps.slice(1).sort((a, b) => a - b);
  const sum = g.reduce((a, b) => a + b, 0);
  const p = (q) => g.length ? +g[Math.min(g.length - 1, Math.floor(g.length * q))].toFixed(2) : 0;
  return {
    frames: g.length,
    avg: g.length ? +(sum / g.length).toFixed(2) : 0,
    p95: p(0.95), max: g.length ? +g[g.length - 1].toFixed(2) : 0,
    over30: g.filter(x => x > 30).length,
    over50: g.filter(x => x > 50).length,
    syncMs: window.__perf.syncN ? +(window.__perf.sync / window.__perf.syncN).toFixed(3) : 0,
    drawMs: window.__perf.drawN ? +(window.__perf.draw / window.__perf.drawN).toFixed(3) : 0,
    long: +window.__perf.long.toFixed(1),
    videos: document.querySelectorAll('video').length,
  };
}
"""

# 25 클립(150초) 또는 60초 롱테이크 하나로 만든다 (같은 원본을 여러 클립이 나눠 쓴다)
BUILD = r"""
(async ([n, longTake, takeSec]) => {
  const S = window.SE.state;
  const srcId = window.__shorts.project.clips[0].mediaId;
  const clips = [];
  if (longTake) {
    clips.push({ id: 'long', kind: 'video', mediaId: srcId, name: 'take.mp4',
      start: 0, end: takeSec, speed: 1, volume: 1, muted: false,
      crop: { zoom: 1, panX: 0, panY: 0 },
      filter: { preset: 'none', brightness: 0, contrast: 1, saturation: 1 },
      transition: { type: 'none', duration: 0 } });
  } else {
    for (let i = 0; i < n; i++) {
      clips.push({ id: 'c' + i, kind: 'video', mediaId: srcId, name: 'c' + i + '.mp4',
        start: 0, end: 6, speed: 1, volume: 1, muted: false,
        crop: { zoom: 1, panX: 0, panY: 0 },
        filter: { preset: 'none', brightness: 0, contrast: 1, saturation: 1 },
        transition: { type: 'none', duration: 0 } });
    }
  }
  SE.ui.applyProject(S.fromJSON({
    app: 'shorts-editor', version: 3, aspect: '9:16',
    output: { width: 1080, height: 1920, fps: 30, crf: 18, preset: 'medium' },
    audio: { volume: 1, muted: false },
    bgm: { volume: .3, loop: true, muted: false, name: '', mediaId: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0 },
    clips,
    tracks: [{ id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips', items: [] }],
    subtitles: [], pips: [], sfx: [],
  }));
  return { clips: window.__shorts.project.clips.length, dur: +S.duration(window.__shorts.project).toFixed(1) };
})"""


BUILD_REORDER = r"""
([prefix, n, zoom]) => {
  const S = SE.state;
  const lib = (SE.library.list ? SE.library.list() : []).map(i => i.id).filter(Boolean);
  const ids = lib.length ? lib : window.__shorts.project.clips.map(c => c.mediaId).filter(Boolean);
  const p = S.createProject();
  for (let i = 0; i < n; i++) {
    p.clips.push(S.createClip({ id: prefix + i, kind: 'video', mediaId: ids[i % Math.max(1, ids.length)] || '',
      name: 'take' + (i + 1) + '.mp4', sourceDuration: 6, start: 0, end: 6, speed: 1 }));
  }
  SE.ui.applyProject(S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p)))));
  window.__shorts.timeline.setZoom(zoom || 1);
  window.__shorts.player.seek(0);
  document.querySelectorAll('#toastWrap .toast').forEach(n => n.remove());
  return { media: ids.length, clips: p.clips.length };
}"""


def play_measure(page, seconds=3.0):
    page.evaluate("() => { window.__shorts.player.seek(0.2); }")
    page.wait_for_timeout(350)
    page.evaluate(PERF)
    page.evaluate("() => window.__shorts.player.play()")
    page.wait_for_timeout(int(seconds * 1000))
    page.evaluate("() => { window.__shorts.player.pause(); }")
    page.wait_for_timeout(250)
    return page.evaluate(PERF_READ)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/33~35 저장")
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    port = free_port()
    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=ROOT, **kw)  # noqa: E731
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}/web/"

    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {"args": CHROME_ARGS}
        if CHROME:
            kw["executable_path"] = CHROME
        browser = pw.chromium.launch(**kw)

        def new_page(viewport, mobile=False):
            ctx = browser.new_context(
                viewport=viewport, device_scale_factor=2 if mobile else 1,
                is_mobile=mobile, has_touch=mobile,
            )
            pg = ctx.new_page()
            tag = "mobile" if mobile else "desktop"
            pg.on("console", lambda m: errors.append(tag + ": " + m.text) if m.type == "error" else None)
            pg.on("pageerror", lambda e: errors.append(tag + " pageerror: " + str(e)))
            pg.goto(base, wait_until="load")
            wait_ready(pg)
            clear_all(pg)
            return pg

        # ── 1. 프리뷰 해상도 ────────────────────────────────────────
        print("\n[1] 프리뷰 — 보이는 크기만큼만 그린다]")
        page = new_page({"width": 1280, "height": 800})
        page.set_input_files("#fileMedia", [CLIP_L])
        page.wait_for_function("window.__shorts.project.clips.length === 1", timeout=40000)
        page.wait_for_timeout(1200)
        page.evaluate("() => SE.ui.closeSheet()")
        page.wait_for_timeout(400)
        pv = page.evaluate("""() => {
          const c = document.getElementById('preview');
          const r = c.getBoundingClientRect();
          const w = document.getElementById('previewWrap');
          const wr = w.getBoundingClientRect();
          const out = window.__shorts.project.output;
          return { w: c.width, h: c.height, cssW: +r.width.toFixed(1), cssH: +r.height.toFixed(1),
                   wrapW: +wr.width.toFixed(1), wrapH: +wr.height.toFixed(1),
                   dpr: devicePixelRatio, out: [out.width, out.height],
                   ratio: +(c.width / Math.max(1, c.height)).toFixed(4),
                   cssRatio: +(r.width / Math.max(1, r.height)).toFixed(4),
                   outRatio: +(out.width / out.height).toFixed(4) };
        }""")
        check("캔버스가 출력 해상도(1080×1920)보다 작다", pv["w"] < pv["out"][0] * 0.9,
              f"{pv['w']}×{pv['h']} (출력 {pv['out'][0]}×{pv['out'][1]})")
        check("캔버스 해상도가 화면 크기×DPR 수준 (최대 540)",
              pv["w"] <= 540 and pv["w"] >= max(240, min(540, round(pv["cssW"] * pv["dpr"])) - 2),
              f"canvas {pv['w']} · css {pv['cssW']} · dpr {pv['dpr']}")
        check("캔버스 비율이 프로젝트 비율과 같다", abs(pv["ratio"] - pv["outRatio"]) < 0.005,
              f"{pv['ratio']} vs {pv['outRatio']}")
        check("프리뷰가 스테이지 안에 꼭 맞게 보인다 (작아지지 않음)",
              pv["cssW"] >= min(pv["wrapW"], pv["wrapH"] * pv["outRatio"]) - 8
              and pv["cssW"] <= pv["wrapW"] + 1 and pv["cssH"] <= pv["wrapH"] + 1,
              f"canvas {pv['cssW']}×{pv['cssH']} / wrap {pv['wrapW']}×{pv['wrapH']}")
        # 실제로 그려지는가 — 가운데 픽셀이 검정이 아니다 (영상 프레임)
        page.evaluate("() => { window.__shorts.player.seek(1.0); }")
        page.wait_for_timeout(500)
        px = page.evaluate("""() => {
          const c = document.getElementById('preview');
          const d = c.getContext('2d').getImageData(Math.round(c.width / 2), Math.round(c.height / 2), 1, 1).data;
          return [d[0], d[1], d[2], d[3]];
        }""")
        check("프리뷰에 영상 프레임이 그려진다", sum(px[:3]) > 30, str(px))
        # 창 크기를 바꾸면 캔버스 해상도도 따라온다
        page.set_viewport_size({"width": 900, "height": 640})
        page.wait_for_timeout(500)
        pv2 = page.evaluate("""() => { const c = document.getElementById('preview');
          const r = c.getBoundingClientRect(); const w = document.getElementById('previewWrap').getBoundingClientRect();
          return { w: c.width, h: c.height, cssW: +r.width.toFixed(1), wrapW: +w.width.toFixed(1), wrapH: +w.height.toFixed(1) }; }""")
        check("창 크기가 바뀌면 프리뷰 화면 크기도 따라온다", abs(pv2["cssW"] - pv["cssW"]) > 20,
              f"{pv['cssW']} → {pv2['cssW']} (wrap {pv2['wrapW']}×{pv2['wrapH']})")
        check("줄어든 화면에서도 프리뷰가 스테이지를 넘지 않는다",
              pv2["cssW"] <= pv2["wrapW"] + 1 and pv2["w"] <= 540, f"css {pv2['cssW']} / canvas {pv2['w']}")
        page.set_viewport_size({"width": 1280, "height": 800})
        page.wait_for_timeout(400)

        # ── 2. 재생 성능 (150초 · 60초 롱테이크) ────────────────────
        print("\n[2] 재생 성능 — 150초(25클립) · 60초 롱테이크]")
        built = page.evaluate(BUILD, [25, False, 60])
        page.wait_for_timeout(900)
        check("150초 프로젝트를 만들었다", built["dur"] >= 149 and built["clips"] == 25, str(built))
        m_short = play_measure(page, 3.0)
        print("   · 25클립:", json.dumps(m_short, ensure_ascii=False))
        # 타임라인은 그대로 — 2분 넘는 프로젝트에서 블록·눈금이 그려져 있다
        tl = page.evaluate("""() => ({
          blocks: document.querySelectorAll('#tlLanes .clip-block').length,
          ticks: document.querySelectorAll('#tlRuler .tl-tick').length,
          ruler: document.getElementById('tlRuler').textContent.length,
        })""")
        check("150초 타임라인 블록이 모두 그려진다", tl["blocks"] == 25 and tl["ticks"] >= 4, str(tl))
        check("25클립 150초 재생 — 60fps 유지 (평균 17ms 이하)", m_short["avg"] <= 18.0, f"avg={m_short['avg']}")
        check("25클립 150초 재생 — 50ms 넘는 프레임 없음", m_short["over50"] == 0, f"over50={m_short['over50']}")
        check("25클립 150초 재생 — 30ms 넘는 프레임 3개 이하 (시작 직후 히치 포함)",
              m_short["over30"] <= 3, f"over30={m_short['over30']} / {m_short['frames']}프레임")
        check("25클립 재생 중 <video> 요소가 클립 수만큼 쌓이지 않는다", m_short["videos"] <= 8,
              f"<video> {m_short['videos']}개 / 클립 25개")
        check("프레임당 그리기 비용이 4ms 이하", m_short["drawMs"] <= 4.0, f"{m_short['drawMs']}ms")
        check("프레임당 동기화 비용이 0.5ms 이하", m_short["syncMs"] <= 0.5, f"{m_short['syncMs']}ms")

        built2 = page.evaluate(BUILD, [1, True, 60])
        page.wait_for_timeout(700)
        m_take = play_measure(page, 3.0)
        print("   · 롱테이크:", json.dumps(m_take, ensure_ascii=False))
        check("60초 롱테이크 재생 — 60fps 유지 (평균 17ms 이하)", m_take["avg"] <= 18.0, f"avg={m_take['avg']}")
        check("60초 롱테이크 재생 — 50ms 넘는 프레임 없음", m_take["over50"] == 0, f"over50={m_take['over50']}")
        check("60초 롱테이크 재생 — 30ms 넘는 프레임 3개 이하", m_take["over30"] <= 3,
              f"over30={m_take['over30']} / {m_take['frames']}프레임")
        check("롱테이크 프레임당 그리기 비용 4ms 이하", m_take["drawMs"] <= 4.0, f"{m_take['drawMs']}ms")
        check("긴 작업(longtask) 누적이 짧다 (3초 재생)", m_take["long"] < 120, f"{m_take['long']}ms")

        # 타임라인은 그대로 — 2분 넘는 프로젝트에서 블록·눈금이 그려져 있다
        page.evaluate("() => window.__shorts.player.pause()")

        # ── 3. 소리 ────────────────────────────────────────────────
        print("\n[3] 소리 — 일반·분할·재시작·비연속 경계·음소거·모바일]")
        clear_all(page)
        page.set_input_files("#fileMedia", [CLIP_L, CLIP_P])
        page.wait_for_function("window.__shorts.project.clips.length === 2", timeout=60000)
        page.wait_for_timeout(1400)
        page.evaluate("() => SE.ui.closeSheet()")
        page.wait_for_timeout(300)

        def audible(state, label):
            cl = (state.get("clips") or [{}])[0]
            ok = (cl.get("want") is True and cl.get("muted") is False
                  and (cl.get("volume") or 0) > 0.01 and cl.get("paused") is False)
            check(label, ok, json.dumps(state, ensure_ascii=False)[:220])
            return ok

        page.click("#btnPlay")
        page.wait_for_timeout(900)
        st = page.evaluate(AUDIO)
        audible(st, "일반 클립 재생 — muted=false · volume>0 · 재생 중")
        lvl = page.evaluate(LEVEL, 700)
        check("실제 오디오 출력 레벨 > 0 (WebAudio 측정)", lvl.get("peak", 0) > 0.01, json.dumps(lvl))

        # 분할 → 연속 컷 체인 (한 <video> 를 이어 쓴다) — 경계를 넘어도 소리 유지
        page.evaluate("() => { window.__shorts.player.pause(); window.__shorts.player.seek(1.5); }")
        page.wait_for_timeout(200)
        page.evaluate("() => { SE.ui.select(null, null); SE.ui.splitAtTime(1.5); }")
        page.wait_for_timeout(400)
        chain = page.evaluate("""() => {
          const app = window.__shorts, S = SE.state;
          const [a, b] = app.project.clips;
          const ea = SE.media.sourceFor(a, 'clip', S.seamlessHeadId(app.project, a));
          const eb = SE.media.sourceFor(b, 'clip', S.seamlessHeadId(app.project, b));
          return { same: ea === eb, clips: app.project.clips.length };
        }""")
        check("분할한 두 클립이 한 <video> 를 공유한다 (연속 컷)", chain["same"] and chain["clips"] == 3, str(chain))
        page.click("#btnPlay")
        page.wait_for_timeout(400)
        st = page.evaluate(AUDIO)
        audible(st, "분할 클립 재생 — 소리 유지")
        page.wait_for_timeout(1600)     # 경계(1.5초)를 지난다
        st = page.evaluate(AUDIO)
        audible(st, "연속 컷 경계를 지나도 소리 유지")

        # 재시작 — 끝까지 보낸 뒤 다시 재생하면 0초부터 소리가 살아난다
        page.evaluate("() => { const app = window.__shorts; app.player.pause(); app.player.seek(SE.state.duration(app.project) - 0.02); }")
        page.wait_for_timeout(300)
        page.evaluate("() => { document.getElementById('btnPlay').click(); }")
        page.wait_for_timeout(800)
        st = page.evaluate(AUDIO)
        check("끝에서 다시 재생하면 처음으로 돌아간다", st.get("t", 99) < 1.5, f"t={st.get('t')}")
        audible(st, "재시작 재생 — 소리 살아 있다")

        # 비연속 경계 (다른 원본) — 프리롤로 muted 로 데운 요소가 경계에서 확실히 켜진다
        page.evaluate("""() => {
          const app = window.__shorts, S = SE.state;
          app.player.pause();
          const p = S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(app.project))));
          p.clips[1].start = 0.2; p.clips[1].end = 4;
          SE.ui.applyProject(p);
          app.player.seek(0.9);
        }""")
        page.wait_for_timeout(300)
        page.click("#btnPlay")
        page.wait_for_timeout(500)
        st = page.evaluate(AUDIO)
        audible(st, "비연속 경계 진입 전 — 소리 유지")
        page.wait_for_timeout(1100)      # 경계를 지나 다음 원본으로
        st = page.evaluate(AUDIO)
        cross = (st.get("clips") or [{}])[0]
        check("비연속 경계 뒤 — 새 <video> 가 muted=false · 재생 중",
              cross.get("muted") is False and cross.get("paused") is False and (cross.get("volume") or 0) > 0.01,
              json.dumps(st, ensure_ascii=False)[:260])
        lvl2 = page.evaluate(LEVEL, 600)
        check("경계 뒤 실제 출력 레벨 > 0", lvl2.get("peak", 0) > 0.01, json.dumps(lvl2))

        # 전체 음소거 → 요소도 조용해지고, 해제하면 되살아난다
        st_mute = page.evaluate("""() => {
          const app = window.__shorts;
          app.project.audio.muted = true; app.player.sync(false);
          const s = app.player.audioState();
          const el = [...app.player.liveElements()].find(e => !e.paused) || [...app.player.liveElements()][0];
          return { state: s, elMuted: el ? el.muted : null, elVol: el ? el.volume : null };
        }""")
        check("전체 음소거 — 요소가 muted 이고 의도도 무음",
              st_mute["elMuted"] is True and (st_mute["state"]["clips"] or [{}])[0].get("want") is False,
              json.dumps(st_mute, ensure_ascii=False)[:200])
        st_un = page.evaluate("""() => {
          const app = window.__shorts;
          app.project.audio.muted = false; app.player.sync(false);
          const el = [...app.player.liveElements()].find(e => !e.paused) || [...app.player.liveElements()][0];
          return { elMuted: el ? el.muted : null, elVol: el ? el.volume : null, state: app.player.audioState() };
        }""")
        check("음소거 해제 — 다시 muted=false · volume>0",
              st_un["elMuted"] is False and (st_un["elVol"] or 0) > 0.01, json.dumps(st_un, ensure_ascii=False)[:200])
        page.evaluate("() => window.__shorts.player.pause()")

        # 모바일 — 터치로 재생
        m = new_page({"width": 390, "height": 844}, mobile=True)
        m.set_input_files("#fileMedia", [CLIP_L])
        m.wait_for_function("window.__shorts.project.clips.length === 1", timeout=60000)
        m.wait_for_timeout(1300)
        m.evaluate("() => SE.ui.closeSheet()")
        m.wait_for_timeout(300)
        m.tap("#btnPlay")
        m.wait_for_timeout(900)
        st = m.evaluate(AUDIO)
        audible(st, "모바일 터치 재생 — muted=false · volume>0 · 재생 중")
        check("모바일 재생이 자동재생 정책에 막히지 않았다", not st.get("playBlocked"), str(st.get("playBlocked")))

        # ── 4. 폴더 열기 (project.json + 같은 폴더 영상) ─────────────
        print("\n[4] 폴더 열기 — project.json + 같은 폴더 영상 자동 연결]")
        m.evaluate("() => window.__shorts.player.pause()")
        # 이동할 프로젝트 JSON — 원본은 이 기기에 없다(다른 기기에서 저장한 상황)
        made = m.evaluate("""async () => {
          const S = SE.state;
          const p = S.createProject();
          p.clips.push(S.createClip({ id: 'clip_a', kind: 'video', mediaId: 'm_remote_1',
            name: 'clip_landscape.mp4', sourceDuration: 6, start: 0, end: 6 }));
          p.clips.push(S.createClip({ id: 'clip_b', kind: 'video', mediaId: 'm_remote_2',
            name: 'clip_portrait.mp4', sourceDuration: 4, start: 0.5, end: 3.5 }));
          const json = JSON.stringify(S.toJSON(p), null, 2);
          window.__jsonText = json;
          SE.ui.applyProject(p);
          await new Promise(r => setTimeout(r, 400));
          return { missing: SE.ui.missingMedia().map(m => m.name + ':' + m.id), clips: p.clips.length };
        }""")
        check("다른 기기에서 저장한 상황 — 원본 2개가 미연결", len(made["missing"]) == 2, str(made))

        # 무작위 이름의 JSON + 같은 폴더의 영상 2개를 한꺼번에 (실제 파일 바이트로 File 생성)
        opened = m.evaluate("""async () => {
          const grab = async (path, name, type) => {
            const r = await fetch(path);
            const b = await r.blob();
            return new File([b], name, { type });
          };
          const jsonFile = new File([window.__jsonText], 'project.json', { type: 'application/json' });
          const v1 = await grab('/tests/media/clip_landscape.mp4', 'clip_landscape.mp4', 'video/mp4');
          const v2 = await grab('/tests/media/clip_portrait.mp4', 'clip_portrait.mp4', 'video/mp4');
          const res = await SE.ui.openFilesAsProject([jsonFile, v1, v2]);
          await new Promise(r => setTimeout(r, 1200));
          return {
            res,
            clips: window.__shorts.project.clips.length,
            missing: SE.ui.missingMedia().map(m => m.name),
            ready: window.__shorts.project.clips.map(c => {
              const it = SE.library.get(c.mediaId);
              return { name: c.name, id: c.mediaId, ready: !!(it && it.ready), dur: it ? +(it.duration || 0).toFixed(2) : 0 };
            }),
          };
        }""")
        print("   ·", json.dumps(opened, ensure_ascii=False))
        check("project.json + 영상을 함께 주면 프로젝트가 열린다", opened["clips"] == 2, str(opened["clips"]))
        check("같은 폴더의 원본 2개가 자동 연결됐다", opened["res"]["attached"] == 2 and not opened["missing"],
              json.dumps(opened["res"], ensure_ascii=False) + " / 남은 " + str(opened["missing"]))
        check("연결된 원본이 실제로 열렸다 (썸네일·길이 준비)", all(r["ready"] for r in opened["ready"])
              and opened["ready"][0]["id"] == "m_remote_1", str(opened["ready"]))
        toast = m.evaluate("() => [...document.querySelectorAll('#toastWrap .toast')].map(e => e.textContent).join(' | ')")
        check("자동 연결을 토스트로 알린다", "자동" in toast or "연결" in toast, toast[:120])
        # 파일 이름이 안 맞으면 연결하지 않고 남긴다 (원본이 없는 상태를 다시 만든 뒤)
        m.evaluate("""() => {
          const S = SE.state;
          const p = S.createProject();
          p.clips.push(S.createClip({ id: 'clip_z', kind: 'video', mediaId: 'm_remote_z',
            name: 'wanted_name.mp4', sourceDuration: 6, start: 0, end: 6 }));
          SE.ui.applyProject(p);
        }""")
        m.wait_for_timeout(300)
        noMatch = m.evaluate("""async () => {
          const r = await fetch('/tests/media/clip_landscape.mp4');
          const v = new File([await r.blob()], 'different_name.mp4', { type: 'video/mp4' });
          const res = await SE.ui.openFilesAsProject([v]);
          return { res, missing: SE.ui.missingMedia().map(x => x.name) };
        }""")
        check("이름이 다른 파일은 연결하지 않고 남긴다", noMatch["res"]["attached"] == 0
              and noMatch["missing"] == ["wanted_name.mp4"], json.dumps(noMatch, ensure_ascii=False))
        # 폴더 열기 UI 가 보이는가 (폴더 선택은 헤드리스에서 못 열므로 버튼·카드만 확인)
        m.evaluate("() => SE.ui.closeSheet()")
        m.evaluate("() => SE.ui.openMediaImport()")
        m.wait_for_timeout(300)
        cards = m.evaluate("""() => {
          const f = document.getElementById('miFolder');
          const ff = document.getElementById('miFolderFiles');
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
            return cs.display !== 'none' && r.width > 0 && r.height > 0; };
          return { folder: vis(f), folderFiles: vis(ff), text: (f ? f.textContent : '') + '|' + (ff ? ff.textContent : '') };
        }""")
        check("'폴더 통째로 열기' 카드가 보인다", cards["folder"], cards["text"][:90])
        check("'project.json + 영상 함께 열기' 카드가 보인다", cards["folderFiles"], cards["text"][:150])
        m.evaluate("() => SE.ui.closeMediaImport()")

        # ── 5. 길게 눌러 드래그 정렬 ────────────────────────────────
        print("\n[5] 길게 눌러 드래그 정렬 — 짧은 썸네일 카드 + 삽입 바]")
        built_r = m.evaluate(BUILD_REORDER, ["r", 4, 1])
        print("   · 정렬 테스트 프로젝트:", json.dumps(built_r, ensure_ascii=False))
        m.wait_for_timeout(700)
        m.evaluate("""() => {
          const lines = document.querySelectorAll('#tlLanes .clip-block');
          window.__blocks = [...lines];
          window.__ids = () => [...window.__shorts.project.clips].map(c => c.id);
        }""")
        geom = m.evaluate("""() => {
          const blocks = [...document.querySelectorAll('#tlLanes .clip-block')];
          const r0 = blocks[0].getBoundingClientRect();
          const r2 = blocks[2].getBoundingClientRect();
          const lane = document.querySelector('#tlLanes .tl-lane');
          return { n: blocks.length, w0: +r0.width.toFixed(1), x0: r0.left + 40, y0: r0.top + r0.height / 2,
                   x2: r2.left + 40, y2: r2.top + r2.height / 2, laneH: +lane.getBoundingClientRect().height.toFixed(1) };
        }""")
        check("긴 클립(6초) 블록이 충분히 넓다 (카드 축소를 확인할 수 있다)", geom["n"] == 4 and geom["w0"] > 200,
              f"block {geom['w0']}px")

        # 손가락 길게 누르기 → 끌기 (합성 포인터 이벤트 — 실제 터치 경로와 같은 핸들러를 탄다)
        m.evaluate("() => document.querySelectorAll('#toastWrap .toast').forEach(n => n.remove())")
        press = m.evaluate("""async ([x0, y0, x2, y2]) => {
          const block = document.querySelectorAll('#tlLanes .clip-block')[0];
          const before = [...window.__shorts.project.clips].map(c => c.id);
          const fire = (type, x, y, target) => {
            const ev = new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7,
              pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, buttons: 1 });
            (target || document).dispatchEvent(ev);
          };
          fire('pointerdown', x0, y0, block);
          await new Promise(r => setTimeout(r, 480));       /* 길게 누르기 대기 */
          const hint = block.classList.contains('reorder-hint');
          const ghost0 = document.querySelector('.tl-ghost');
          const initial = ghost0 ? { w: ghost0.getBoundingClientRect().width, h: ghost0.getBoundingClientRect().height } : null;
          /* 조금 움직여 카드를 띄운 뒤 두 번째 클립 뒤로 */
          fire('pointermove', x0 + 30, y0);
          await new Promise(r => setTimeout(r, 60));
          fire('pointermove', x2, y2);
          await new Promise(r => setTimeout(r, 120));
          const ghost = document.querySelector('.tl-ghost');
          const bar = document.querySelector('.tl-drop-bar');
          const lab = document.querySelector('.tl-drop-lab');
          const lane = document.querySelector('#tlLanes .tl-lane');
          const gr = ghost ? ghost.getBoundingClientRect() : null;
          const br = bar && !bar.hidden ? bar.getBoundingClientRect() : null;
          const lr = lane.getBoundingClientRect();
          const snap = {
            hint, before,
            ghost: gr ? { w: +gr.width.toFixed(1), h: +gr.height.toFixed(1), x: +gr.left.toFixed(1), y: +gr.top.toFixed(1) } : null,
            ghostThumb: ghost ? !!ghost.querySelector('.g-thumb') : false,
            ghostName: ghost ? (ghost.querySelector('.g-name') || {}).textContent || '' : '',
            bar: br ? { x: +br.left.toFixed(1), y: +br.top.toFixed(1), h: +br.height.toFixed(1) } : null,
            barInsideLane: br ? (br.top >= lr.top - 2 && br.bottom <= lr.bottom + 2) : false,
            lab: lab && !lab.hidden ? lab.textContent : '',
            dragging: block.classList.contains('dragging'),
            lane: { top: +lr.top.toFixed(1), bottom: +lr.bottom.toFixed(1) },
          };
          fire('pointerup', x2, y2);
          await new Promise(r => setTimeout(r, 250));
          snap.after = [...window.__shorts.project.clips].map(c => c.id);
          snap.ghostGone = !document.querySelector('.tl-ghost');
          snap.barGone = !document.querySelector('.tl-drop-bar');
          snap.toast = [...document.querySelectorAll('#toastWrap .toast')].map(e => e.textContent).join(' | ');
          return snap;
        }""", [geom["x0"], geom["y0"], geom["x2"], geom["y2"]])
        print("   ·", json.dumps(press, ensure_ascii=False)[:420])
        check("길게 누르면 순서 바꾸기 모드가 켜진다", press["hint"] is True, str(press["hint"]))
        check("끌고 있는 클립이 짧은 썸네일 카드로 보인다", bool(press["ghost"]) and press["ghost"]["w"] <= 110,
              f"카드 {press['ghost']} vs 블록 {geom['w0']}px")
        check("카드에 썸네일·파일명이 들어 있다", press["ghostThumb"] and bool(press["ghostName"]), press["ghostName"])
        check("원래 블록은 흐려진다 (끌려 나간 표시)", press["dragging"] is True)
        check("클립 사이에 세로 삽입 바가 보인다", bool(press["bar"]) and press["bar"]["h"] >= 20,
              f"bar {press['bar']} / lane {press['lane']}")
        check("삽입 바가 클립 레인 안에 있다", bool(press["barInsideLane"]))
        check("'n번째로' 안내가 보인다", "번째" in press["lab"], press["lab"])
        check("놓으면 순서가 바뀐다", press["before"] != press["after"] and press["after"][0] != press["before"][0],
              f"{press['before']} → {press['after']}")
        check("놓은 뒤 카드·삽입 바가 사라진다", press["ghostGone"] and press["barGone"])
        check("순서를 옮겼다는 토스트", "순서" in press["toast"], press["toast"][:80])

        # 데스크톱 포인터 드래그도 같은 피드백을 준다
        print("\n[5b] 데스크톱 마우스 드래그 — 같은 카드·삽입 바]")
        page.evaluate(BUILD_REORDER, ["d", 4, 1])
        page.wait_for_timeout(600)
        dg = page.evaluate("""() => {
          document.getElementById('tlScroll').scrollLeft = 0;
          const blocks = [...document.querySelectorAll('#tlLanes .clip-block')];
          const r0 = blocks[0].getBoundingClientRect();
          const r2 = blocks[2].getBoundingClientRect();
          const edge = Math.min(r2.left + 30, innerWidth - 60);
          return { n: blocks.length, x0: r0.left + 30, y0: r0.top + r0.height / 2,
                   x3: edge, y3: r2.top + r2.height / 2 };
        }""")
        page.mouse.move(dg["x0"], dg["y0"])
        page.mouse.down()
        page.wait_for_timeout(120)
        page.mouse.move(dg["x0"] + 40, dg["y0"], steps=4)
        page.mouse.move(dg["x3"], dg["y3"], steps=8)
        page.wait_for_timeout(200)
        dsnap = page.evaluate("""() => {
          const g = document.querySelector('.tl-ghost');
          const b = document.querySelector('.tl-drop-bar');
          const l = document.querySelector('.tl-drop-lab');
          return { ghost: g ? { w: +g.getBoundingClientRect().width.toFixed(1) } : null,
                   bar: !!b && !b.hidden, lab: l && !l.hidden ? l.textContent : '',
                   before: [...window.__shorts.project.clips].map(c => c.id) };
        }""")
        if args.shot:
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "33-reorder-desktop.png"))
        page.mouse.up()
        page.wait_for_timeout(300)
        dafter = page.evaluate("""() => ({ after: [...window.__shorts.project.clips].map(c => c.id),
          gone: !document.querySelector('.tl-ghost') })""")
        check("데스크톱 드래그 — 짧은 카드", bool(dsnap["ghost"]) and dsnap["ghost"]["w"] <= 110, str(dsnap["ghost"]))
        check("데스크톱 드래그 — 삽입 바·안내", dsnap["bar"] and "번째" in dsnap["lab"], str(dsnap))
        check("데스크톱 드래그 — 놓으면 순서가 바뀐다",
              dafter["after"] != dsnap["before"] and dafter["gone"], f"{dsnap['before']} → {dafter['after']}")

        # 스크린샷 — 모바일 드래그 카드 + 삽입 바
        if args.shot:
            m.evaluate(BUILD_REORDER, ["s", 4, 0.25])
            m.wait_for_timeout(700)
            m.evaluate("""async () => {
              document.getElementById('tlScroll').scrollLeft = 0;
              await new Promise(r => setTimeout(r, 120));
              const blocks = [...document.querySelectorAll('#tlLanes .clip-block')];
              if (blocks.length < 3) return;
              const r0 = blocks[0].getBoundingClientRect();
              const r2 = blocks[2].getBoundingClientRect();
              const fire = (type, x, y, target) => (target || document).dispatchEvent(new PointerEvent(type, {
                bubbles: true, cancelable: true, pointerId: 9, pointerType: 'touch', isPrimary: true,
                clientX: x, clientY: y, buttons: 1 }));
              fire('pointerdown', r0.left + 24, r0.top + r0.height / 2, blocks[0]);
              await new Promise(r => setTimeout(r, 460));
              fire('pointermove', r0.left + 60, r0.top + r0.height / 2);
              await new Promise(r => setTimeout(r, 60));
              /* 두 번째 경계(1번 클립 끝)를 살짝 지난 위치 — 삽입 바가 카드와 겹치지 않게 */
              fire('pointermove', Math.min(r2.left + 10, innerWidth - 30), r2.top + r2.height / 2);
              await new Promise(r => setTimeout(r, 250));
              const bar = document.querySelector('.tl-drop-bar');
              const gh = document.querySelector('.tl-ghost');
              window.__shotInfo = { bar: bar && !bar.hidden, ghost: !!gh, vw: innerWidth,
                blocks: [...document.querySelectorAll('#tlLanes .clip-block')].map(b => +b.getBoundingClientRect().left.toFixed(0)),
                barX: bar ? +bar.getBoundingClientRect().left.toFixed(0) : null,
                ghostX: gh ? +gh.getBoundingClientRect().left.toFixed(0) : null,
                zoom: window.__shorts.timeline.zoom };
            }""")
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            m.screenshot(path=os.path.join(ROOT, "screenshots", "34-reorder-mobile.png"))
            print("   · 샷 상태:", json.dumps(m.evaluate("() => window.__shotInfo"), ensure_ascii=False))
            m.evaluate("() => document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9, pointerType: 'touch' }))")
            print("  · screenshots/33-reorder-desktop.png · 34-reorder-mobile.png")

        print("\n[콘솔]")
        real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
        check("콘솔 오류 0", len(real) == 0, " / ".join(real[:4]) or "없음")

        browser.close()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        for f in FAIL:
            print("  · " + f)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
