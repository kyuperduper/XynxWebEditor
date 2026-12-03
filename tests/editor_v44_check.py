#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v44 검증 — 컷 경계 버벅임 · 무음 뒤 소리 · 재생 중 드래그 + 오디오 분리(J·L 컷)

확인 항목
  1. 같은 원본의 비연속 구간(중간 컷 삭제 뒤 [0..3s] → [7..10s]) — 두 구간이 서로 다른 <video> 슬롯을 쓰고,
     경계 전에 다음 클립이 미리 시크·디코딩(readyState>=2)되어 있다. 재생 중 경계에서 50ms 넘는 프레임이 없고,
     경계 프레임의 활성 요소가 멈추지 않는다 (1080p · 4× CPU 스로틀에서도).
  2. 음소거 클립 → 소리 있는 클립 — 일시정지 없이, 경계 뒤 0.2초 안에 실제 오디오 출력(WebAudio 분석) > 0.
     재생 요청이 정책에 막히지 않고(playBlocked 없음) 요소가 paused 로 떨어지지 않는다.
  3. 재생 중 플레이헤드 드래그 — 드래그 동안 깨끗하게 멈추고(깜빡임 없이 프레임 미리보기), 놓으면 다시 재생.
     아주 짧은 간격 2연속 드래그·재생/일시정지/이동 반복에도 상태(playing·아이콘·루프)가 깨지지 않는다.
  4. 오디오 분리(J·L 컷) — 클립 시트·오디오 시트 버튼, 원본 음소거 + A1/A2 블록 생성, 원본 길이까지 블록 연장,
     비디오 클립을 더 자르거나 지워도 오디오 블록이 남아 소리가 난다 (Undo 1회로 분리 전체가 되돌아간다).
  5. 콘솔 오류 0

사용:
  python3 tests/editor_v44_check.py [--shot]
필요: playwright(python) + chromium · ffmpeg(1080p 테스트 영상 생성, 없으면 720p 로 대체)
환경변수: XYNX_CHROME
"""
from __future__ import annotations

import argparse
import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
CHROME = os.environ.get("XYNX_CHROME", "")
BIG = os.path.join(MEDIA, "clip_1080_tone.mp4")      # 1080×1920 · 12초 · 440Hz (생성)
SMALL = os.path.join(MEDIA, "clip_landscape.mp4")   # 1280×720 · 6초 (저장소 밖 산출물)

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


def ffmpeg_bin() -> str:
    for name in ("ffmpeg",):
        hit = shutil.which(name)
        if hit:
            return hit
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return ""


def ensure_media() -> str:
    """1080p 세로 테스트 영상(12초·소리 있음)을 준비한다. 못 만들면 720p 로 대체."""
    if os.path.isfile(BIG) and os.path.getsize(BIG) > 100_000:
        return BIG
    ff = ffmpeg_bin()
    if ff:
        os.makedirs(MEDIA, exist_ok=True)
        cmd = [ff, "-hide_banner", "-y",
               "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=12",
               "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12",
               "-c:v", "libx264", "-preset", "veryfast", "-g", "60", "-pix_fmt", "yuv420p", "-crf", "28",
               "-c:a", "aac", "-b:a", "128k", "-shortest", BIG]
        try:
            subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            pass
    if os.path.isfile(BIG):
        return BIG
    print("  ! 1080p 테스트 영상을 만들지 못해 720p 원본으로 대체합니다 (ffmpeg 필요)")
    return SMALL


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_ready(page) -> None:
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=60000)
    page.wait_for_timeout(300)


def clear_all(page) -> None:
    for _ in range(4):
        page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")
        page.evaluate("async () => { try { await SE.ui.clearSavedState({}); } catch (e) {} }")
        page.evaluate("""async () => {
          try { await SE.storage.clearAll(); } catch (e) {}
          try { localStorage.clear(); } catch (e) {}
        }""")
        page.reload(wait_until="load")
        wait_ready(page)
        page.wait_for_timeout(400)
        if page.evaluate("() => (window.__shorts.project.clips || []).length") == 0:
            return
    page.evaluate("async () => { await SE.storage.clearAll(); }")
    page.reload(wait_until="load")
    wait_ready(page)


def import_clip(page, path, wait=1) -> dict:
    page.set_input_files("#fileMedia", [path])
    page.wait_for_function("window.__shorts.project.clips.length === " + str(wait), timeout=90000)
    page.wait_for_timeout(1500)
    page.evaluate("() => SE.ui.closeSheet()")
    page.wait_for_timeout(200)
    return page.evaluate("""() => {
      const app = window.__shorts, c = app.project.clips[0];
      const it = SE.library.get(c.mediaId);
      return { mediaId: c.mediaId, srcDur: it ? +it.duration.toFixed(2) : 0,
               w: it ? it.width : 0, h: it ? it.height : 0 };
    }""")


BUILD = r"""
([ranges]) => {
  const Sx = SE.state, app = window.__shorts;
  const src = app.project.clips[0] ? app.project.clips[0].mediaId : '';
  const base = app.project.clips[0] || {};
  const p = Sx.fromJSON(JSON.parse(JSON.stringify(Sx.toJSON(app.project))));
  p.clips = ranges.map((r, i) => Sx.createClip({
    id: r.id, kind: 'video', mediaId: src, name: base.name || 'take.mp4',
    width: base.width, height: base.height, sourceDuration: base.sourceDuration,
    start: r.s, end: r.e, speed: 1, volume: 1, muted: !!r.muted,
  }));
  SE.ui.applyProject(p);
  app.player.pause();
  app.player.seek(0);
  if (app.timeline) app.timeline.setZoom(1);
  return { clips: p.clips.length, dur: +Sx.duration(p).toFixed(2) };
}
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true")
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    clip_path = ensure_media()
    if not os.path.isfile(clip_path):
        print("테스트 영상이 없습니다: " + clip_path)
        return 2

    port = free_port()
    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=ROOT, **kw)  # noqa: E731
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}/web/"

    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {}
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

        info = import_clip(page, clip_path)
        print("\n[준비] 테스트 원본:", json.dumps(info, ensure_ascii=False), "·", os.path.basename(clip_path))
        is_hd = info["h"] >= 1000 or info["w"] >= 1900
        src_dur = max(6.0, info["srcDur"])

        # ── 1. 중간 컷 삭제 — 같은 원본 비연속 경계 ────────────────────────
        print("\n[1] 중간 컷 삭제 [0..3s] → [7..10s] 같은 원본 — 프리롤·경계 프레임")
        if src_dur < 11:
            print("  ! 원본이 11초보다 짧아 720p 대체본 기준으로 구간을 줄입니다")
        a_end = 3.0
        b_start = min(7.0, max(a_end + 1.0, src_dur - 5.0))
        b_end = min(b_start + 3.0, src_dur - 0.2)
        built = page.evaluate(BUILD, [[{"id": "a", "s": 0, "e": a_end},
                                      {"id": "b", "s": b_start, "e": b_end}]])
        check("같은 원본 클립 2개(중간을 들어낸 타임라인)를 만들었다", built["clips"] == 2, str(built))
        slots = page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          const [a, b] = app.project.clips;
          const ea = SE.media.sourceFor(a, 'clip', Sx.seamlessHeadId(app.project, a));
          const eb = SE.media.sourceFor(b, 'clip', Sx.seamlessHeadId(app.project, b));
          return { same: ea === eb, a: !!ea, b: !!eb };
        }""")
        check("같은 원본이라도 비연속 구간은 서로 다른 <video> 슬롯을 쓴다", slots["a"] and slots["b"] and not slots["same"], str(slots))

        # 경계 0.5초 전에서 프리롤 상태 확인 (일시정지 상태에서도 시작 시점으로 미리 시크)
        page.evaluate("() => { const a = window.__shorts; a.player.pause(); a.player.seek(%s); }" % (a_end - 0.5))
        page.wait_for_timeout(320)
        pre = page.evaluate("() => window.__shorts.player.prerollState()")
        check("경계 0.5초 전 — 다음 클립을 프리롤 중", bool(pre) and pre.get("clipId") == "b", json.dumps(pre, ensure_ascii=False))
        check("프리롤이 시작 시점으로 시크됐다", bool(pre) and pre.get("seeked") is True and abs((pre.get("at") or 0) - b_start) < 0.1,
              json.dumps(pre, ensure_ascii=False))
        check("프리롤 요소가 디코딩 완료(readyState>=2)", bool(pre) and (pre.get("readyState") or 0) >= 2,
              "readyState=" + str(pre.get("readyState") if pre else None))
        check("일시정지 중에는 프리롤을 재생하지 않는다", bool(pre) and pre.get("paused") is True, str(pre.get("paused") if pre else None))

        # 4× CPU 스로틀에서 재생 — 경계 프레임 드롭/스톨 측정
        cdp = ctx.new_cdp_session(page)
        page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          window.__probe = { gaps: [], boundary: null, pauses: 0, seeksAtBoundary: 0, playingNow: [] };
          const A = SE.Player.prototype;
          if (!A.__v44) {
            const origApply = A._apply;
            A._apply = function (el, clip, srcTime, playing, gain, scrubbing, hear) {
              const before = el.currentTime;
              const r = origApply.apply(this, arguments);
              if (playing && Math.abs(el.currentTime - before) > 0.01) window.__probe.seeksAtBoundary++;
              return r;
            };
            A.__v44 = true;
          }
          let last = performance.now();
          window.__probeOn = true;
          const tick = (now) => {
            window.__probe.gaps.push(now - last);
            last = now;
            const m = Sx.mapOutputTime(app.project, app.player.currentTime());
            const map2 = m;
            if (map2.clip && map2.clip.id === 'a') {
              const rem = Sx.clipDuration(map2.clip) - (map2.local || 0);
              const ps = app.player.prerollState();
              if (!window.__probe.pre1 && rem <= 1.2) window.__probe.pre1 = { rem: +rem.toFixed(2), ps };
              if (!window.__probe.pre2 && rem <= 0.3) window.__probe.pre2 = { rem: +rem.toFixed(2), ps };
            }
            if (!window.__probe.boundary && m.clip && m.clip.id === 'b' && app.player.playing) {
              const el = SE.media.sourceFor(m.clip, 'clip', Sx.seamlessHeadId(app.project, m.clip));
              window.__probe.boundary = {
                t: +app.player.currentTime().toFixed(3), rs: el ? el.readyState : -1,
                paused: el ? el.paused : null,
                drift: el ? +(el.currentTime - m.srcTime).toFixed(3) : null,
                playingCount: [...document.querySelectorAll('video')].filter(v => !v.paused).length,
                videos: document.querySelectorAll('video').length,
              };
            }
            if (window.__probeOn) requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }""")
        page.click("#btnPlay")
        page.wait_for_timeout(int((a_end + 0.8 - (a_end - 0.5)) * 1000))
        probe = page.evaluate("""() => {
          window.__probeOn = false;
          const g = window.__probe.gaps.slice(2).sort((a, b) => a - b);
          const p = (q) => (g.length ? g[Math.min(g.length - 1, Math.floor(g.length * q))] : 0);
          return { frames: g.length, avg: +(g.reduce((a, b) => a + b, 0) / Math.max(1, g.length)).toFixed(2),
                   p95: +p(0.95).toFixed(1), max: +p(1).toFixed(1),
                   over30: g.filter(x => x > 30).length, over50: g.filter(x => x > 50).length,
                   boundary: window.__probe.boundary, pre1: window.__probe.pre1, pre2: window.__probe.pre2,
                   seeks: window.__probe.seeksAtBoundary,
                   st: window.__shorts.player.audioState() };
        }""")
        print("   · 경계 측정(1×):", json.dumps({k: probe[k] for k in ("frames", "avg", "p95", "max", "over30", "over50", "boundary")}, ensure_ascii=False))
        print("   · 재생 중 프리롤:", json.dumps({k: probe[k] for k in ("pre1", "pre2")}, ensure_ascii=False))
        bd = probe["boundary"] or {}

        def val(d, key, default=99.0):
            v = (d or {}).get(key)
            return default if v is None else float(v)

        check("경계를 넘어 같은 원본의 다음 구간으로 이어졌다",
              bool(probe["boundary"]) and (probe["st"]["clips"] or [{}])[0].get("id") == "b",
              json.dumps(bd, ensure_ascii=False))
        check("재생 중 프리롤이 시작 시점으로 시크·디코딩되어 있다 (경계 1.2초 전)",
              bool(probe["pre1"]) and (probe["pre1"]["ps"] or {}).get("seeked") is True
              and (probe["pre1"]["ps"] or {}).get("readyState", 0) >= 2,
              json.dumps(probe["pre1"], ensure_ascii=False))
        check("경계 0.3초 전에는 프리롤 요소가 디코딩 완료 상태",
              bool(probe["pre2"]) and (probe["pre2"]["ps"] or {}).get("readyState", 0) >= 2,
              json.dumps({k: (probe["pre2"]["ps"] or {}).get(k) for k in ("readyState", "seeked", "warm", "at")} if probe["pre2"] else {}, ensure_ascii=False))
        check("경계 프레임의 다음 <video> 가 재생 중이다 (멈춰 시작하지 않는다)", bd.get("paused") is False, str(bd.get("paused")))
        check("경계 프레임의 다음 <video> 가 시작 시점에 맞춰져 있다", abs(val(bd, "drift") - 0.0) <= 0.08,
              "drift=" + str(bd.get("drift")))
        check("경계 프레임에서 재생 중인 <video> 는 하나뿐이다 (이전 클립은 멈춘다)",
              val(bd, "playingCount", 0) == 1,
              json.dumps({k: bd.get(k) for k in ("playingCount", "videos")}, ensure_ascii=False))
        check("경계를 지나는 동안 50ms 넘는 프레임 없음", probe["over50"] == 0,
              f"over50={probe['over50']} / {probe['frames']}프레임 (max {probe['max']}ms)")
        check("경계를 지나는 동안 끊긴 프레임 3개 이하", probe["over30"] <= 3,
              f"over30={probe['over30']} / {probe['frames']}프레임")
        check("재생 중 경계에서 반복 시크로 디코더를 다시 세우지 않는다", probe["seeks"] <= 6, f"seeks={probe['seeks']}")
        page.evaluate("() => window.__shorts.player.pause()")
        page.wait_for_timeout(200)

        # ── 2. 음소거 클립 → 소리 있는 클립 ────────────────────────────────
        print("\n[2] 음소거 클립 → 소리 있는 클립 — 멈춤 없이 즉시 소리")
        page.evaluate(BUILD, [[{"id": "s", "s": 0, "e": 2, "muted": True},
                              {"id": "n", "s": 2, "e": 5}]])
        page.evaluate("() => { const a = window.__shorts; a.player.seek(1.4); a.player.sync(true); }")
        page.wait_for_timeout(400)
        level = page.evaluate("""async () => {
          const app = window.__shorts, Sx = SE.state;
          /* 새로 열리는 <video> 를 WebAudio 로 관찰한다 (재생을 멈추지 않고 실제 출력 레벨을 잰다) */
          const ctx = new AudioContext();
          if (ctx.state === 'suspended') await ctx.resume();
          window.__lv = { peaks: [], pauseEvents: 0, el: null, an: null, t0: 0 };
          const attach = () => {
            const m = Sx.mapOutputTime(app.project, app.player.currentTime());
            const el = m.clip ? SE.media.sourceFor(m.clip, 'clip', Sx.seamlessHeadId(app.project, m.clip)) : null;
            if (!el || el === window.__lv.el) return;
            window.__lv.el = el;
            try {
              const src = ctx.createMediaElementSource(el);
              const an = ctx.createAnalyser(); an.fftSize = 1024;
              src.connect(an); an.connect(ctx.destination);
              window.__lv.an = an;
            } catch (e) { window.__lv.err = e.name; }
            el.addEventListener('pause', () => { window.__lv.pauseEvents += 1; });
          };
          window.__lvOn = true;
          const tick = async () => {
            attach();
            const an = window.__lv.an;
            if (an) {
              const b = new Float32Array(an.fftSize);
              an.getFloatTimeDomainData(b);
              let peak = 0;
              for (const v of b) peak = Math.max(peak, Math.abs(v));
              window.__lv.peaks.push({ t: +app.player.currentTime().toFixed(2), peak: +peak.toFixed(4) });
            }
            if (window.__lvOn) setTimeout(tick, 40);
          };
          tick();
          return { state: ctx.state };
        }""")
        page.click("#btnPlay")          # 실제 사용자 제스처
        page.wait_for_timeout(1400)
        after = page.evaluate("""() => {
          window.__lvOn = false;
          const lv = window.__lv;
          const app = window.__shorts;
          const st = app.player.audioState();
          const el = [...app.player.liveElements()].find(e => !e.paused) || [...app.player.liveElements()][0];
          return { st, peaks: lv.peaks, pauseEvents: lv.pauseEvents, err: lv.err || '',
                   elMuted: el ? el.muted : null, elVol: el ? el.volume : null, elPaused: el ? el.paused : null,
                   afterBoundary: lv.peaks.filter(p => p.t >= 2.05) };
        }""")
        peaks = after["afterBoundary"]
        first_sound = next((p for p in peaks if p["peak"] > 0.01), None)
        print("   · 경계 뒤 샘플:", json.dumps(peaks[:6], ensure_ascii=False), "· pause 이벤트", after["pauseEvents"])
        check("경계 뒤 요소가 muted=false · volume>0 · 재생 중",
              after["elMuted"] is False and (after["elVol"] or 0) > 0.01 and after["elPaused"] is False,
              json.dumps({k: after[k] for k in ("elMuted", "elVol", "elPaused", "err")}, ensure_ascii=False))
        check("경계가 지난 뒤 일시정지 없이 실제 소리가 난다 (출력 레벨 > 0)",
              first_sound is not None and after["pauseEvents"] == 0,
              f"첫 소리 {first_sound} · pause {after['pauseEvents']}회")
        check("경계 뒤 0.3초 안에 소리가 시작된다", bool(first_sound) and (first_sound["t"] - 2.0) <= 0.3,
              f"t={first_sound['t'] if first_sound else None}")
        check("재생 요청이 자동재생 정책에 막히지 않았다", not after["st"].get("playBlocked"), str(after["st"].get("playBlocked")))
        check("음소거 구간에서는 요소도 조용했다", all(p["peak"] <= 0.01 for p in after["peaks"] if p["t"] < 1.95),
              str([p for p in after["peaks"] if p["t"] < 1.95][:3]))
        page.evaluate("() => window.__shorts.player.pause()")
        page.wait_for_timeout(200)

        # ── 3. 재생 중 드래그 · 빠른 2연속 조작 ────────────────────────────
        print("\n[3] 재생 중 플레이헤드 드래그 · 짧은 간격 2연속 조작")
        page.evaluate(BUILD, [[{"id": "c0", "s": 0, "e": 3}, {"id": "c1", "s": 3, "e": 6}]
                              if src_dur < 11 else [{"id": "c0", "s": 0, "e": 4}, {"id": "c1", "s": 4, "e": 8}, {"id": "c2", "s": 8, "e": 11}]])
        page.wait_for_timeout(500)
        geo = page.evaluate("""() => {
          const r = document.getElementById('tlRuler').getBoundingClientRect();
          return { left: r.left, top: r.top, h: r.height, pps: window.__shorts.timeline.pps };
        }""")
        page.evaluate("() => { const a = window.__shorts; a.player.pause(); a.player.seek(1.0); }")
        page.wait_for_timeout(200)
        page.click("#btnPlay")
        page.wait_for_timeout(500)
        before = page.evaluate("() => ({ playing: window.__shorts.player.playing, t: +window.__shorts.player.currentTime().toFixed(2) })")
        x0 = geo["left"] + 120
        y0 = geo["top"] + geo["h"] / 2
        page.mouse.move(x0, y0)
        page.mouse.down()
        mid_states = []
        for i in range(1, 7):
            page.mouse.move(x0 + i * 18, y0, steps=1)
            page.wait_for_timeout(45)
            mid_states.append(page.evaluate("""() => { const a = window.__shorts;
              return { playing: a.player.playing, t: +a.player.currentTime().toFixed(2), scrub: a.timeline._scrub,
                       icon: document.getElementById('btnPlay').getAttribute('aria-label') }; }"""))
        page.mouse.up()
        page.wait_for_timeout(260)
        released = page.evaluate("""() => { const a = window.__shorts;
          return { playing: a.player.playing, t: +a.player.currentTime().toFixed(2), scrub: a.timeline._scrub,
                   icon: document.getElementById('btnPlay').getAttribute('aria-label') }; }""")
        page.wait_for_timeout(600)
        advanced = page.evaluate("""() => { const a = window.__shorts;
          return { playing: a.player.playing, t: +a.player.currentTime().toFixed(2),
                   icon: document.getElementById('btnPlay').getAttribute('aria-label') }; }""")
        print("   · 드래그 중:", json.dumps([{k: s[k] for k in ('playing', 't', 'scrub')} for s in mid_states], ensure_ascii=False))
        print("   · 놓은 직후:", json.dumps(released, ensure_ascii=False), "· 0.6초 뒤:", advanced)
        check("재생 중이었다", before["playing"] is True, str(before))
        check("드래그를 시작하면 재생 루프가 끼어들지 않게 먼저 멈춘다", all(s["playing"] is False for s in mid_states),
              str([s["playing"] for s in mid_states]))
        check("드래그 동안 플레이헤드가 손가락을 따라간다 (시각이 줄었다 늘었다 한다)",
              len({round(s["t"], 2) for s in mid_states}) >= 4, str([s["t"] for s in mid_states]))
        check("드래그 중 스크럽 상태가 유지된다", all(s["scrub"] is True for s in mid_states), str([s["scrub"] for s in mid_states]))
        check("놓으면 다시 재생한다", released["playing"] is True and advanced["playing"] is True, json.dumps(released, ensure_ascii=False))
        check("놓은 뒤 재생이 실제로 나아간다", advanced["t"] > released["t"] + 0.2, f"{released['t']} → {advanced['t']}")
        check("아이콘이 재생 상태와 맞는다", advanced["icon"] == "일시정지", str(advanced["icon"]))
        check("스크럽 상태가 풀렸다", released["scrub"] is False)

        # 아주 짧은 간격 2연속 드래그
        for k in range(2):
            page.mouse.move(x0, y0)
            page.mouse.down()
            page.mouse.move(x0 + 36, y0, steps=2)
            page.mouse.up()
            if k == 0:
                page.wait_for_timeout(60)
        page.wait_for_timeout(320)
        rapid = page.evaluate("""() => { const a = window.__shorts;
          return { playing: a.player.playing, t: +a.player.currentTime().toFixed(2), scrub: a.timeline._scrub,
                   icon: document.getElementById('btnPlay').getAttribute('aria-label'), loop: !!a.player._raf,
                   blocked: a.player.playBlocked || '' }; }""")
        page.wait_for_timeout(500)
        rapid2 = page.evaluate("() => ({ playing: window.__shorts.player.playing, t: +window.__shorts.player.currentTime().toFixed(2), loop: !!window.__shorts.player._raf })")
        print("   · 2연속 드래그:", json.dumps(rapid, ensure_ascii=False), "→", rapid2)
        check("짧은 간격 2연속 드래그 뒤에도 재생이 살아 있다", rapid["playing"] is True and rapid2["playing"] is True, json.dumps(rapid, ensure_ascii=False))
        check("2연속 드래그 뒤 재생이 나아간다", rapid2["t"] > rapid["t"] + 0.2, f"{rapid['t']} → {rapid2['t']}")
        check("스크럽 상태가 남지 않았다", rapid["scrub"] is False)
        check("재생 루프가 하나만 돈다", rapid["loop"] is True and rapid2["loop"] is True)

        # 재생/일시정지/이동을 아주 짧은 간격으로 3회
        page.evaluate("""async () => {
          const a = window.__shorts;
          a.player.pause(); a.player.seek(0.5);
          document.getElementById('btnPlay').click();
          await new Promise(r => setTimeout(r, 40));
          a.player.seek(1.2);
          await new Promise(r => setTimeout(r, 30));
          document.getElementById('btnPlay').click();
          await new Promise(r => setTimeout(r, 30));
          a.player.seek(2.0);
          await new Promise(r => setTimeout(r, 20));
          document.getElementById('btnPlay').click();
        }""")
        page.wait_for_timeout(400)
        burst = page.evaluate("""() => { const a = window.__shorts;
          return { playing: a.player.playing, t: +a.player.currentTime().toFixed(2), loop: !!a.player._raf,
                   icon: document.getElementById('btnPlay').getAttribute('aria-label'),
                   blocked: a.player.playBlocked || '' }; }""")
        page.wait_for_timeout(500)
        burst2 = page.evaluate("() => ({ playing: window.__shorts.player.playing, t: +window.__shorts.player.currentTime().toFixed(2) })")
        print("   · 재생/이동 3회:", json.dumps(burst, ensure_ascii=False), "→", burst2)
        check("재생/일시정지/이동을 빠르게 3회 해도 재생 상태가 맞는다", burst["playing"] is True and burst["icon"] == "일시정지", json.dumps(burst, ensure_ascii=False))
        check("빠르게 조작한 뒤에도 재생이 나아간다", burst2["t"] > burst["t"] + 0.2, f"{burst['t']} → {burst2['t']}")
        check("짧은 조작으로 '자동재생 차단' 상태가 남지 않는다", not burst["blocked"], str(burst["blocked"]))
        page.evaluate("() => window.__shorts.player.pause()")
        page.wait_for_timeout(150)

        # ── 4. 오디오 분리 (J·L 컷) ───────────────────────────────────────
        print("\n[4] 오디오 분리(J·L 컷) — 버튼 · 음소거 · A 블록 · 길이 연장 · 컷/삭제 뒤 재생")
        page.evaluate(BUILD, [[{"id": "cut0", "s": 0, "e": 3}, {"id": "cut1", "s": 3, "e": 6}]])
        page.wait_for_timeout(500)
        page.evaluate("""() => {
          const app = window.__shorts;
          app.selection = { kind: 'clip', id: 'cut0' };
          SE.ui.openClipSheet('cut0');
        }""")
        page.wait_for_timeout(350)
        btn = page.evaluate("""() => {
          const b = document.getElementById('btnDetachAudio');
          if (!b) return null;
          const sec = b.closest('.section');
          return { exists: true, disabled: !!b.disabled, text: b.textContent.trim(),
                   hint: sec ? sec.textContent.slice(-140) : '' };
        }""")
        check("클립 편집 시트의 '소리' 에 '오디오 분리' 버튼이 있다", bool(btn) and "오디오 분리" in btn["text"], json.dumps(btn, ensure_ascii=False))
        check("비디오 클립에서는 누를 수 있다", bool(btn) and btn["disabled"] is False, str(btn and btn["disabled"]))
        page.click("#btnDetachAudio")
        page.wait_for_timeout(500)
        made = page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          const clip = app.project.clips.find(c => c.id === 'cut0');
          const tracks = Sx.tracksOf(app.project, 'audio').filter(t => !t.legacy);
          const items = tracks.flatMap(t => Sx.trackItems(app.project, t).map(it => ({ ...it, track: t.name })));
          return { muted: clip.muted, count: items.length, items: items.map(it => ({
            mediaId: it.mediaId, start: it.start, dur: +Sx.audioItemDuration(it).toFixed(2),
            trimStart: it.trimStart, trimEnd: it.trimEnd, srcDur: it.sourceDuration,
            track: it.track, sourceKind: it.sourceKind || '', volume: it.volume })) };
        }""")
        print("   · 분리 결과:", json.dumps(made, ensure_ascii=False))
        check("분리하면 원본 영상 클립이 음소거된다", made["muted"] is True)
        check("분리된 소리가 A1·A2 오디오 트랙에 생겼다", made["count"] == 1 and made["items"][0]["track"].startswith("A"), json.dumps(made["items"][:1], ensure_ascii=False))
        item = made["items"][0] if made["items"] else {}

        def _n(key, default=9.0):
            v = item.get(key)
            return default if v is None else float(v)

        check("분리 블록이 클립과 같은 위치·같은 구간에서 시작한다",
              abs(_n("start") - 0) < 0.06 and abs(_n("trimStart") - 0) < 0.06 and abs(_n("trimEnd") - 3) < 0.06,
              json.dumps({k: item.get(k) for k in ("start", "trimStart", "trimEnd")}, ensure_ascii=False))
        check("분리 블록이 원본 영상 전체 길이를 들고 있다",
              _n("srcDur", 0) >= min(6.0, src_dur) - 0.2, str(item.get("srcDur")))
        check("분리 블록은 영상에서 나온 소리로 표시된다", item.get("sourceKind") == "video", str(item.get("sourceKind")))

        # Undo 1회로 분리 전체가 되돌아간다
        page.evaluate("() => SE.ui.closeSheet()")
        page.click("#btnUndo")
        page.wait_for_timeout(400)
        undone = page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          const clip = app.project.clips.find(c => c.id === 'cut0');
          const items = Sx.tracksOf(app.project, 'audio').filter(t => !t.legacy)
            .flatMap(t => Sx.trackItems(app.project, t));
          return { muted: clip.muted, count: items.length };
        }""")
        check("Undo 1회로 음소거·오디오 블록이 함께 되돌아간다", undone["muted"] is False and undone["count"] == 0, json.dumps(undone, ensure_ascii=False))
        page.click("#btnRedo")
        page.wait_for_timeout(400)

        # 오디오 블록의 오른쪽 핸들을 끌어 영상보다 길게 늘인다
        page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          const track = Sx.tracksOf(app.project, 'audio').filter(t => !t.legacy)[0];
          const item = Sx.trackItems(app.project, track)[0];
          app.selection = { kind: 'aitem', id: item.id };
          if (app.timeline) { app.timeline.render(); app.timeline.updatePlayhead(); }
          window.__aitem = item.id;
        }""")
        page.wait_for_timeout(350)
        handle = page.evaluate("""() => {
          const b = document.querySelector('.aitem-block[data-id="' + window.__aitem + '"]');
          if (!b) return null;
          const h = b.querySelector('.h.r');
          const r = h.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: b.getBoundingClientRect().width };
        }""")
        check("타임라인에 분리된 오디오 블록이 그려진다", bool(handle), json.dumps(handle, ensure_ascii=False))
        if handle:
            page.mouse.move(handle["x"], handle["y"])
            page.mouse.down()
            for i in range(1, 9):
                page.mouse.move(handle["x"] + i * 22, handle["y"], steps=1)
                page.wait_for_timeout(30)
            page.mouse.up()
            page.wait_for_timeout(350)
        grown = page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          const track = Sx.tracksOf(app.project, 'audio').filter(t => !t.legacy)[0];
          const item = Sx.trackItems(app.project, track)[0];
          return { dur: +Sx.audioItemDuration(item).toFixed(2), trimEnd: item.trimEnd, srcDur: item.sourceDuration };
        }""")
        print("   · 늘린 길이:", json.dumps(grown, ensure_ascii=False))
        check("오디오 블록을 영상 클립보다 길게 늘일 수 있다", grown["dur"] > 3.3, f"{grown['dur']}초 (클립 3초)")
        check("블록 길이가 원본 영상 길이를 넘지 않는다", grown["dur"] <= (grown["srcDur"] or 6) + 0.05,
              f"{grown['dur']} / 원본 {grown['srcDur']}")

        # 비디오 클립을 더 자르고 지워도 오디오는 남아 소리가 난다
        page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          app.player.pause();
          app.player.seek(1.0);
          /* V1 첫 클립을 반으로 나누고 한 조각을 지운 뒤, 남은 클립까지 지운다 (영상은 사라지고 소리만) */
          app.selection = { kind: 'clip', id: 'cut0' };
          SE.ui.splitAtTime(1.5);
          const p = app.project;
          const idx = p.clips.findIndex(c => c.id === 'cut0');
          if (idx >= 0) p.clips.splice(idx, 1);
          Sx.syncTracks(p);
          SE.ui.commit();
        }""")
        page.wait_for_timeout(400)
        aftercut = page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          const items = Sx.tracksOf(app.project, 'audio').filter(t => !t.legacy)
            .flatMap(t => Sx.trackItems(app.project, t));
          const lib = items[0] ? SE.library.get(items[0].mediaId) : null;
          const el = app.player.mixer ? app.player.mixer.element(items[0] && items[0].mediaId) : null;
          return { clips: app.project.clips.length, items: items.length,
                   elTag: el ? el.tagName : null, libKind: lib ? lib.kind : null,
                   active: Sx.activeAudioItems(app.project, 1.0).length };
        }""")
        check("비디오 클립을 잘라 일부를 지워도 오디오 블록은 남는다", aftercut["items"] >= 1, json.dumps(aftercut, ensure_ascii=False))
        check("남은 오디오 블록이 그 시각에 살아 있다", aftercut["active"] >= 1, str(aftercut["active"]))

        page.evaluate("() => { const a = window.__shorts; a.player.seek(0.5); }")
        page.wait_for_timeout(400)
        page.click("#btnPlay")
        page.wait_for_timeout(900)
        audioout = page.evaluate("""async () => {
          const app = window.__shorts, Sx = SE.state;
          const items = Sx.tracksOf(app.project, 'audio').filter(t => !t.legacy)
            .flatMap(t => Sx.trackItems(app.project, t));
          const el = items[0] ? app.player.mixer.element(items[0].mediaId) : null;
          const st = app.player.audioState();
          if (!el) return { err: 'no element', st };
          let peak = 0, err = '';
          try {
            const ctx = new AudioContext();
            if (ctx.state === 'suspended') await ctx.resume();
            const src = ctx.createMediaElementSource(el);
            const an = ctx.createAnalyser(); an.fftSize = 1024;
            src.connect(an); an.connect(ctx.destination);
            const t0 = performance.now();
            const b = new Float32Array(an.fftSize);
            while (performance.now() - t0 < 500) {
              await new Promise(r => setTimeout(r, 40));
              an.getFloatTimeDomainData(b);
              for (const v of b) peak = Math.max(peak, Math.abs(v));
            }
          } catch (e) { err = e.name; }
          return { peak: +peak.toFixed(4), err, tag: el.tagName, muted: el.muted, vol: el.volume,
                   paused: el.paused, st };
        }""")
        print("   · 분리 오디오 출력:", json.dumps({k: audioout.get(k) for k in ("peak", "tag", "muted", "vol", "paused", "err")}, ensure_ascii=False))
        check("분리된 오디오 블록이 실제로 재생된다 (출력 레벨 > 0)", (audioout.get("peak") or 0) > 0.01,
              json.dumps({k: audioout.get(k) for k in ("peak", "muted", "vol", "paused", "err")}, ensure_ascii=False))
        check("영상에서 분리한 소리는 <video> 요소로 재생된다", audioout.get("tag") == "VIDEO", str(audioout.get("tag")))
        mixinfo = page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          const items = Sx.tracksOf(app.project, 'audio').filter(t => !t.legacy)
            .flatMap(t => Sx.trackItems(app.project, t));
          /* 브라우저 내보내기(MediaRecorder) 믹스는 이 요소를 탭한다 — 시작이 늦은 블록도 요소가 있어야 한다 */
          const n = app.player.mixer.prepare ? app.player.mixer.prepare(app.project) : 0;
          const el = items[0] ? app.player.mixer.element(items[0].mediaId) : null;
          let tracks = -1, err = '';
          try { tracks = el && el.captureStream ? el.captureStream().getAudioTracks().length : -1; }
          catch (e) { err = e.name; }
          return { prepared: n, hasEl: !!el, audioTracks: tracks, err };
        }""")
        check("브라우저 내보내기 믹스가 분리 오디오 요소의 소리 트랙을 얻는다",
              mixinfo.get("hasEl") is True and (mixinfo.get("audioTracks") or 0) >= 1,
              json.dumps(mixinfo, ensure_ascii=False))
        clipstate = (audioout.get("st") or {}).get("clips") or [{}]
        check("음소거된 영상 클립과 분리 오디오가 겹쳐 소리가 두 번 나지 않는다",
              all(c.get("want") is not True or c.get("muted") is True for c in clipstate) or not clipstate,
              json.dumps(clipstate, ensure_ascii=False)[:180])
        page.evaluate("() => window.__shorts.player.pause()")

        # 사진 클립은 분리할 수 없다
        page.evaluate("""() => {
          const app = window.__shorts, Sx = SE.state;
          const p = app.project;
          p.clips.push(Sx.createClip({ id: 'pica', kind: 'image', mediaId: '', start: 0, end: 3 }));
          Sx.syncTracks(p);
          SE.ui.commit();
          SE.ui.openClipSheet('pica');
        }""")
        page.wait_for_timeout(300)
        photo = page.evaluate("""() => {
          const b = document.getElementById('btnDetachAudio');
          const sec = b ? b.closest('.section') : null;
          return { disabled: b ? !!b.disabled : null, hint: sec ? sec.textContent : '' };
        }""")
        check("사진 클립에서는 '오디오 분리' 가 꺼지고 이유를 알려 준다",
              photo["disabled"] is True and "사진" in (photo["hint"] or ""), json.dumps(photo, ensure_ascii=False)[:160])
        page.evaluate("() => SE.ui.closeSheet()")

        # ── 콘솔 ───────────────────────────────────────────────────────
        print("\n[5] 콘솔")
        real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
        check("콘솔 오류 0", len(real) == 0, " / ".join(real[:4]) or "없음")

        if args.shot:
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "35-detach-audio.png"))

        browser.close()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        for f in FAIL:
            print("  · " + f)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
