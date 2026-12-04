#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v55 검증 — kickAudio 버벅임(매 터치 sync) · 싱크 임계치 균형 · 모바일 중앙 플레이헤드 가시성

v54 는 AudioContext 가 이미 running 인데도 터치·키 입력마다 player.sync(false)+requestDraw() 를
걸었다. 타임라인을 만질 때마다 무거운 동기화가 끼어들어 v50 보다 뚝뚝 끊겼다(아이폰 실기 제보).
같은 v54 에서 '플레이헤드가 사라졌다' 는 제보는, 데스크톱→모바일(DOM 이동) 전환 때 남아 있던
인라인 style.left 가 CSS 중앙 정렬(left:calc(50% …))을 덮어써 선이 화면 밖으로 밀려나는 버그였다.

확인 항목
  1. 컨텍스트가 running 이면 터치·클릭·키 입력마다 player.sync 를 부르지 않는다 (v55)
  2. 컨텍스트가 실제로 깨어날 때(suspended → running)만 sync 한 번 — 재생 버튼도 중복 호출 없음
  3. 모바일 390×844 · 트랙 6개(V2·V1·PIP·S1·A1·SFX): 중앙 고정 플레이헤드가 보이고 가운데에 있다
     (rect · visibility · z-index · --tl-head-w · 실제 픽셀)
  4. 데스크톱(1280×800) → 모바일(390×844) 전환 뒤에도 플레이헤드가 사라지지 않는다 (v54 회귀)
  5. 헤더 폭이 바뀌는 폭(375px → 98px)에서도 중앙, 세로 스크롤 중에도 가시
  6. 서비스 워커 캐시 xynx-studio-shell-v55 · 콘솔 오류 0

사용:
  python3 tests/editor_v55_check.py [--shot] [--base https://kyuperduper.github.io/XynxWebEditor/web/]
필요: playwright(python) + chromium (픽셀 검사는 Pillow 가 있을 때만)
환경변수: XYNX_CHROME · XYNX_CHROME_ARGS
"""
from __future__ import annotations

import argparse
import http.server
import io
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


# ── 트랙 6개짜리 프로젝트 (미디어 없이도 블록·레인·헤더는 그대로 그려진다) ──
BUILD = r"""() => {
  const S = SE.state;
  const p = S.createProject();
  for (let i = 0; i < 4; i++) {
    p.clips.push(S.createClip({ id: 'c' + i, kind: 'video', mediaId: '', name: 'clip' + i + '.mp4',
      sourceDuration: 8, start: 0, end: 4, speed: 1, volume: 1 }));
  }
  const v2 = S.addTrack(p, 'video');            /* V2 */
  v2.items.push(S.normalizeLayerItem({ id: 'L1', kind: 'video', mediaId: '', name: 'over.mp4',
    tlStart: 1, start: 0, end: 5, x: 0.5, y: 0.5, scale: 0.5, trackId: v2.id }));
  p.pips.push(S.normalizePip({ id: 'P1', mediaId: '', name: 'pip.mp4', kind: 'video', start: 2, duration: 3 }));
  p.subtitles.push(S.normalizeSubtitle({ id: 'S1', start: 1, end: 4, text: '자막 예시' }, p));
  p.sfx.push({ id: 'X1', name: 'pop', start: 1, duration: 1, volume: 1 });
  p.bgm = Object.assign({}, p.bgm, { name: 'bgm.mp3', mediaId: '', duration: 20, volume: 0.3 });
  S.syncTracks(p);
  SE.ui.applyProject(p);
  return { tracks: p.tracks.map(t => t.type + ':' + (t.name || '')), rows: window.__shorts.timeline._rows.length };
}"""

# player.sync 호출 계수기 — kickAudio 가 부른 것과 나머지(스크럽·재생 루프)를 구분해 센다
INSTRUMENT = r"""() => {
  const app = window.__shorts;
  const pl = app.player;
  window.__n = { sync: 0, kicks: 0, kickSyncs: 0 };
  if (pl.__count) return true;
  pl.__count = true;
  const orig = pl.sync.bind(pl);
  pl.sync = (...a) => { window.__n.sync++; return orig(...a); };
  /* kickAudio 자체가 부른 sync 만 따로 — 같은 이벤트에서 다른 핸들러가 부른 것과 섞지 않는다 */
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

SYNC_N = "() => window.__n.sync"
RESET_N = "() => { window.__n.sync = 0; window.__n.kickSyncs = 0; window.__n.kicks = 0; return 0; }"

CTX_STATE = "() => { const c = SE.sfx.sharedContext(); return c ? c.state : null; }"
SUSPEND = "async () => { const c = SE.sfx.sharedContext(); if (!c) return null; await c.suspend(); return c.state; }"

# ── 플레이헤드 상태 (rect · computed · 헤더 폭 · 실제 스택) ─────────────
PH = r"""() => {
  const ph = document.getElementById('playhead');
  if (!ph) return null;
  const r = ph.getBoundingClientRect();
  const cs = getComputedStyle(ph);
  const db = document.querySelector('.dock-body');
  const sc = document.getElementById('tlScroll');
  const heads = document.getElementById('trackHeads');
  const scr = sc.getBoundingClientRect(), hr = heads.getBoundingClientRect();
  const dbcs = db ? getComputedStyle(db) : null;
  return {
    vw: innerWidth, vh: innerHeight,
    x: +(r.left + r.width / 2).toFixed(2), left: +r.left.toFixed(2), right: +r.right.toFixed(2),
    top: +r.top.toFixed(2), bottom: +r.bottom.toFixed(2), h: +r.height.toFixed(2),
    vis: cs.visibility, disp: cs.display, op: cs.opacity, z: cs.zIndex, bg: cs.backgroundColor,
    inlineLeft: ph.style.left || '', computedLeft: cs.left,
    parent: ph.parentElement ? (ph.parentElement.id || ph.parentElement.className) : null,
    centerOn: !!window.__shorts.timeline._centerOn(),
    headW: +hr.width.toFixed(2), headRight: +hr.right.toFixed(2),
    varW: db ? getComputedStyle(db).getPropertyValue('--tl-head-w').trim() : '',
    laneCenter: +((hr.right + scr.right) / 2).toFixed(2),
    scrollLeft: +sc.scrollLeft.toFixed(1), scrollTop: +sc.scrollTop.toFixed(1),
    scrollArea: { left: +scr.left.toFixed(2), right: +scr.right.toFixed(2), top: +scr.top.toFixed(2), bottom: +scr.bottom.toFixed(2) },
    dbOverflow: dbcs ? dbcs.overflow : '',
    inViewport: r.left >= 0 && r.right <= innerWidth,
    inScrollWindow: r.top >= scr.top - 1 && r.bottom <= scr.bottom + 1,
  };
}"""


def pixel_at(page, x: float, y: float):
    """지정 좌표의 실제 픽셀 — 플레이헤드(1.5px 흰 선)가 다른 요소에 가려졌는지 본다."""
    try:
        from PIL import Image
    except Exception:  # noqa: BLE001
        return None
    dpr = page.evaluate("() => devicePixelRatio") or 1
    shot = page.screenshot()
    im = Image.open(io.BytesIO(shot)).convert("RGB")
    px = int(round(x * dpr))
    py = int(round(y * dpr))
    px = min(max(px, 0), im.width - 1)
    py = min(max(py, 0), im.height - 1)
    return im.getpixel((px, py))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/58 저장")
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

        # ── 1. kickAudio — 이미 running 이면 아무 일도 하지 않는다 ─────────
        print("\n[1] kickAudio — 컨텍스트가 running 일 때 터치·키 입력마다 sync 하지 않는다 (v55)")
        built = page.evaluate(BUILD)
        page.wait_for_timeout(400)
        check("V1·V2·PIP·S1·A1·SFX 레인이 모두 있다",
              ["video:V1", "video:V2", "subtitle:S1", "audio:A1", "audio:SFX"] == built["tracks"]
              and built["rows"] >= 6,
              f"{built['tracks']} · 레인 {built['rows']}")
        page.evaluate(INSTRUMENT)
        state0 = page.evaluate(CTX_STATE)
        # 첫 터치(컨텍스트가 잠들어 있던 경우 깨우는 제스처)는 따로 센다
        page.mouse.click(640, 300)
        page.wait_for_timeout(350)
        first = page.evaluate(SYNC_N)
        page.evaluate(RESET_N)
        for _ in range(4):
            page.mouse.click(640, 300)      # 프리뷰
            page.wait_for_timeout(60)
        for _ in range(3):
            page.mouse.click(700, 690)      # 타임라인 레인
            page.wait_for_timeout(60)
        taps = page.evaluate("() => window.__n.kickSyncs")
        kicks = page.evaluate("() => window.__n.kicks")
        check("running 상태의 클릭·터치 7회 → kickAudio 가 부른 sync 0회", taps == 0 and kicks >= 7,
              f"ctx {state0}→{page.evaluate(CTX_STATE)} · 첫 터치 sync {first}회 · kickAudio {kicks}회 중 sync {taps}회")
        page.evaluate(RESET_N)
        page.evaluate(RESET_N)
        for k in ("c", "s", "c", "s"):      # 시간을 바꾸지 않는 단축키(자르기·자석 토글)
            page.keyboard.press(k)
            page.wait_for_timeout(50)
        keys = page.evaluate(SYNC_N)
        check("시간과 무관한 키 입력 4회 → player.sync 0회", keys == 0, f"{keys}회")

        # ── 2. 실제로 깨어날 때만 한 번 sync ─────────────────────────────
        print("\n[2] 컨텍스트가 suspended → running 으로 깨어날 때만 sync 한 번")
        susp = page.evaluate(SUSPEND)
        page.evaluate(RESET_N)
        page.mouse.click(640, 300)          # 제스처 → resume
        page.wait_for_timeout(450)
        wake = page.evaluate(SYNC_N)
        check("suspended 였다가 제스처로 깨어났다", susp in ("suspended", "interrupted") and page.evaluate(CTX_STATE) == "running",
              f"{susp} → {page.evaluate(CTX_STATE)}")
        check("깨어난 그 제스처에서 sync 는 한 번", wake == 1, f"{wake}회")

        page.evaluate(RESET_N)
        # 재생 버튼 처리 자체가 부른 sync 만 센다(재생 루프의 프레임마다 sync 는 제외)
        play_syncs = page.evaluate("""() => {
          const b = window.__n.sync;
          document.getElementById('btnPlay').click();
          const n = window.__n.sync - b;
          try { window.__shorts.player.pause(); } catch (e) {}
          return n;
        }""")
        page.wait_for_timeout(150)
        check("재생 버튼 — 중복 sync 없음 (toggle 1 + 시작 1 이내)", 1 <= play_syncs <= 2, f"{play_syncs}회")

        # ── 3. 모바일 중앙 고정 플레이헤드 ──────────────────────────────
        print("\n[3] 모바일 390×844 · 트랙 6개 — 중앙 고정 플레이헤드 가시성")
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(500)
        st = page.evaluate(PH)
        check("중앙 고정 모드로 전환", st["centerOn"] is True and st["parent"] == "dock-body",
              f"centerOn={st['centerOn']} parent={st['parent']}")
        check("플레이헤드가 레인 가로 가운데 (오차 1.5px 이내)", abs(st["x"] - st["laneCenter"]) <= 1.5,
              f"playhead {st['x']} · 레인 중앙 {st['laneCenter']}")
        check("화면 안에 있고 세로로 충분히 길다", st["inViewport"] and st["h"] >= 150,
              f"x {st['left']}~{st['right']} · h {st['h']} (vw {st['vw']})")
        check("visibility visible · opacity 1 · z-index 7",
              st["vis"] == "visible" and st["op"] == "1" and st["z"] == "7",
              f"{st['vis']} · {st['op']} · z={st['z']}")
        check("--tl-head-w = 실제 트랙 헤더 폭", st["varW"] == f"{round(st['headW'])}px",
              f"var {st['varW']} · 헤더 {st['headW']}px")
        check("인라인 left 가 CSS 중앙 정렬을 덮지 않는다", st["inlineLeft"] == "", repr(st["inlineLeft"]))
        check("플레이헤드가 헤더에 가리지 않는다 (헤더 오른쪽)", st["x"] > st["headRight"] + 1,
              f"playhead {st['x']} · 헤더 끝 {st['headRight']}")
        px = pixel_at(page, st["x"], (st["top"] + min(st["bottom"], st["vh"])) / 2)
        if px is None:
            print("  · 픽셀 검사 건너뜀 (Pillow 없음)")
        else:
            check("실제 화면 픽셀이 플레이헤드 흰색 (가려지지 않음)",
                  px[0] > 230 and px[1] > 230 and px[2] > 240, f"rgb{px}")

        # ── 4. 데스크톱 → 모바일 전환 (v54 에서 사라지던 경로) ───────────
        print("\n[4] 데스크톱 1280×800 → 모바일 390×844 — 플레이헤드가 사라지지 않는다")
        page.set_viewport_size({"width": 1280, "height": 800})
        page.wait_for_timeout(450)
        page.evaluate("() => window.__shorts.player.seek(12)")
        page.wait_for_timeout(400)
        d = page.evaluate(PH)
        check("데스크톱은 시간 위치 플레이헤드 (tl-content 안)", d["centerOn"] is False and d["parent"] == "tlContent",
              f"parent={d['parent']} inline={d['inlineLeft']}")
        check("데스크톱 인라인 left 가 시간×pps 로 적혀 있다", d["inlineLeft"].endswith("px") and float(d["inlineLeft"][:-2]) > 400,
              d["inlineLeft"])
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(550)
        m = page.evaluate(PH)
        check("모바일로 돌아오면 인라인 left 를 지운다", m["inlineLeft"] == "", repr(m["inlineLeft"]))
        check("플레이헤드가 다시 레인 가운데 (화면 안)", m["inViewport"] and abs(m["x"] - m["laneCenter"]) <= 1.5,
              f"x {m['x']} · 중앙 {m['laneCenter']} · vw {m['vw']}")
        px2 = pixel_at(page, m["x"], (m["top"] + min(m["bottom"], m["vh"])) / 2)
        if px2 is not None:
            check("전환 뒤에도 실제 픽셀이 흰색", px2[0] > 230 and px2[1] > 230 and px2[2] > 240, f"rgb{px2}")

        # ── 5. 헤더 폭이 바뀌는 폭 · 세로 스크롤 ────────────────────────
        print("\n[5] 375px(헤더 98px) · 세로 스크롤 중에도 가운데")
        page.set_viewport_size({"width": 375, "height": 812})
        page.wait_for_timeout(500)
        w = page.evaluate(PH)
        check("375px 에서 헤더 폭 98px 로 다시 계산", w["varW"] == f"{round(w['headW'])}px" and round(w["headW"]) == 98,
              f"var {w['varW']} · 헤더 {w['headW']}px")
        check("375px 에서도 레인 가운데", abs(w["x"] - w["laneCenter"]) <= 1.5, f"{w['x']} vs {w['laneCenter']}")
        page.evaluate("() => { const s = document.getElementById('tlScroll'); s.scrollTop = 999; }")
        page.wait_for_timeout(300)
        s2 = page.evaluate(PH)
        check("타임라인을 세로로 내려도 플레이헤드는 스크롤 창 세로를 채운다",
              s2["scrollTop"] > 0 and s2["inScrollWindow"] and abs(s2["h"] - w["h"]) <= 1,
              f"scrollTop {s2['scrollTop']} · h {s2['h']} · 창 {s2['scrollArea']['top']}~{s2['scrollArea']['bottom']}")
        page.evaluate("() => { document.getElementById('tlScroll').scrollTop = 0; }")

        if args.shot:
            os.makedirs(SHOTS, exist_ok=True)
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(400)
            page.screenshot(path=os.path.join(SHOTS, "58-mobile-center-playhead-v55.png"))

        # ── 6. 서비스 워커 캐시 · 콘솔 ────────────────────────────────
        print("\n[6] 서비스 워커 · 콘솔 오류")
        sw = page.evaluate("async () => (await (await fetch('sw.js', { cache: 'no-store' })).text())")
        hit = re.search(r"xynx-studio-shell-v(\d+)", sw)
        check("SW 캐시가 xynx-studio-shell-v55 이상", bool(hit) and int(hit.group(1)) >= 55,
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
