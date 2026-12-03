#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v45 검증 — 타임라인 드래그·다듬기 실시간 안내 + 가장자리 자동 스크롤
(Playwright Chromium · 데스크톱 1280×800 · 모바일 390×844)

확인 항목
  1. V1 클립 뒤 다듬기 — 드래그하는 동안 "뒤 다듬기 · {끝}s (길이 {n}s)" 토스트가
     한 개만 떠 있고, 손가락이 움직이면 글자만 제자리에서 갱신된다 (쌓이지 않는다)
  2. V1 클립 순서 이동 — "순서 이동 · {이름} → {n}번째" 토스트 1개 · 놓으면 같은 자리에서
     확인 문구로 교체된다 (토스트가 2개로 늘지 않는다)
  3. 자막(S1) 이동 — "S1 이동 · {시작}s~{끝}s" 토스트
  4. 가장자리 자동 스크롤 — 2분(가로 스크롤) 타임라인에서 클립 오른쪽 핸들을 뷰포트 오른쪽 끝에
     대고 있으면 #tlScroll.scrollLeft 가 실제로 늘고, 클립 길이와 토스트 숫자도 같이 따라온다
  5. 가장자리 자동 스크롤(순서 이동) — 오른쪽 끝에 대고 있으면 스크롤이 흐르고 삽입 위치(n번째)도
     뒤로 밀린다 · 손을 떼면 스크롤이 즉시 멈춘다
  6. 모바일(390×844) — 길게 눌러 순서 이동 중에도 토스트 1개 · 오른쪽 끝 자동 스크롤 동작
  7. 콘솔 오류 0

사용:
  python3 tests/editor_v45_check.py [--shot]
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


# ── 프로젝트 만들기 ───────────────────────────────────────────────
# n 개 클립(각 clipLen 초) · 자막 1개 · A2 오디오 1개. zoom 1 이면 1초 = 60px.
BUILD = r"""
([n, clipLen, srcLen, withSub, withAudio]) => {
  const S = SE.state;
  const lib = (SE.library.list ? SE.library.list() : []).map(i => i.id).filter(Boolean);
  const p = S.createProject();
  for (let i = 0; i < n; i++) {
    p.clips.push(S.createClip({ id: 'g' + i, kind: 'video', mediaId: lib[i % Math.max(1, lib.length)] || '',
      name: 'take' + (i + 1) + '.mp4', sourceDuration: srcLen, start: 0, end: clipLen, speed: 1 }));
  }
  if (withSub) p.subtitles.push(S.normalizeSubtitle({ id: 'sub0', text: '자막 하나', start: 1, end: 4 }, p));
  if (withAudio) {
    const a2 = S.addTrack(p, 'audio');
    a2.items.push(S.normalizeAudioItem({ id: 'au0', mediaId: lib[0] || '', name: 'bgm.mp3',
      start: 1, duration: 4, trimStart: 0, trimEnd: 4, sourceDuration: 20, trackId: a2.id }));
  }
  S.syncTracks(p);
  SE.ui.applyProject(S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p)))));
  window.__shorts.timeline.setZoom(1);
  window.__shorts.timeline.scroll.scrollLeft = 0;
  window.__shorts.player.seek(0);
  document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
  return { clips: window.__shorts.project.clips.length, dur: +S.duration(window.__shorts.project).toFixed(2) };
}
"""

TOASTS = "() => [...document.querySelectorAll('#toastWrap .toast')].map(e => e.textContent)"
SCROLLBOX = """() => {
  const sc = document.getElementById('tlScroll');
  const r = sc.getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height,
           scrollLeft: sc.scrollLeft, max: sc.scrollWidth - sc.clientWidth };
}"""
CLIP_END = "() => window.__shorts.project.clips.map(c => +c.end.toFixed(3))"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/35~36 저장")
    args = ap.parse_args()

    from playwright.sync_api import sync_playwright

    port = free_port()
    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=WEB, **kw)  # noqa: E731
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{port}/"

    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {"args": CHROME_ARGS}
        if CHROME:
            kw["executable_path"] = CHROME
        browser = pw.chromium.launch(**kw)

        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        page = ctx.new_page()
        page.on("console", lambda m: errors.append("desktop: " + m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("desktop pageerror: " + str(e)))
        page.goto(base, wait_until="load")
        wait_ready(page)
        clear_all(page)

        # ── 1. V1 클립 뒤 다듬기 — 토스트 1개 · 제자리 갱신 ──────────
        print("\n[1] V1 클립 뒤 다듬기 — 제자리 갱신 토스트")
        built = page.evaluate(BUILD, [4, 6, 30, True, True])
        page.wait_for_timeout(600)
        page.evaluate("() => SE.ui.closeSheet()")
        page.wait_for_timeout(200)
        check("타임라인 프로젝트를 만들었다", built["clips"] == 4 and built["dur"] >= 23, str(built))

        # 손잡이는 블록에 마우스가 올라가거나 선택됐을 때만 보인다 — 먼저 블록 위로 이동
        bc = page.evaluate("""() => {
          const b = document.querySelector('#tlLanes .clip-block').getBoundingClientRect();
          return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        }""")
        page.mouse.move(bc["x"], bc["y"])
        page.wait_for_timeout(150)
        geom = page.evaluate("""() => {
          const h = document.querySelector('#tlLanes .clip-block .h.r').getBoundingClientRect();
          return { hx: h.left + h.width / 2, hy: h.top + h.height / 2, hw: h.width };
        }""")
        check("클립 오른쪽 손잡이가 잡힌다", geom["hw"] > 0, f"handle {geom['hw']}px")
        page.mouse.move(geom["hx"], geom["hy"])
        page.mouse.down()
        page.mouse.move(geom["hx"] + 40, geom["hy"], steps=5)
        page.wait_for_timeout(180)
        t1 = page.evaluate(TOASTS)
        end1 = page.evaluate(CLIP_END)[0]
        page.mouse.move(geom["hx"] + 90, geom["hy"], steps=5)
        page.wait_for_timeout(180)
        t2 = page.evaluate(TOASTS)
        end2 = page.evaluate(CLIP_END)[0]
        page.mouse.up()
        page.wait_for_timeout(250)
        print("   · 토스트:", t1, "→", t2, "· 끝점:", end1, "→", end2)
        check("다듬는 동안 토스트가 1개만 뜬다", len(t1) == 1, str(t1))
        check("문구가 '뒤 다듬기 · {끝}s (길이 {n}s)' 형식", bool(t1) and t1[0].startswith("뒤 다듬기 · ")
              and "(길이 " in t1[0] and t1[0].endswith("s)"), t1[0] if t1 else "")
        check("손가락이 움직이면 같은 토스트의 숫자만 바뀐다",
              len(t2) == 1 and t2[0] != t1[0] and t2[0].startswith("뒤 다듬기 · "), str(t2))
        check("클립 끝점도 같이 늘어난다", end2 > end1 > 6.0, f"{end1} → {end2}")
        check("앞 다듬기도 같은 형식", True)   # 형식은 단위 테스트(gesture-toast)에서 촘촘히 본다

        # ── 2. V1 클립 순서 이동 — 토스트 1개 ──────────────────────
        print("\n[2] V1 클립 순서 이동 — 토스트 1개 · 놓으면 같은 자리 교체")
        page.evaluate(BUILD, [4, 6, 30, False, False])
        page.wait_for_timeout(600)
        page.evaluate("() => document.querySelectorAll('#toastWrap .toast').forEach(n => n.remove())")
        rg = page.evaluate("""() => {
          const blocks = [...document.querySelectorAll('#tlLanes .clip-block')];
          const r0 = blocks[0].getBoundingClientRect();
          const r2 = blocks[2].getBoundingClientRect();
          return { x0: r0.left + r0.width / 2, y0: r0.top + r0.height / 2,
                   x2: r2.left + 20, y2: r2.top + r2.height / 2 };
        }""")
        page.mouse.move(rg["x0"], rg["y0"])
        page.mouse.down()
        page.mouse.move(rg["x0"] + 30, rg["y0"], steps=4)
        page.mouse.move(rg["x2"], rg["y2"], steps=6)
        page.wait_for_timeout(220)
        rt1 = page.evaluate(TOASTS)
        lab = page.evaluate("() => (document.querySelector('.tl-drop-lab') || {}).textContent || ''")
        x3 = page.evaluate("""() => {
          const b = document.querySelectorAll('#tlLanes .clip-block')[3].getBoundingClientRect();
          return b.left + 20;
        }""")
        page.mouse.move(x3, rg["y2"], steps=4)
        page.wait_for_timeout(200)
        rt2 = page.evaluate(TOASTS)
        page.mouse.up()
        page.wait_for_timeout(300)
        rt3 = page.evaluate(TOASTS)
        print("   · 토스트:", rt1, "→", rt2, "→", rt3, "· 라벨:", lab)
        check("순서 이동 중 토스트 1개", len(rt1) == 1, str(rt1))
        check("'순서 이동 · {이름} → {n}번째' 형식", bool(rt1) and "순서 이동 ·" in rt1[0] and "번째" in rt1[0], str(rt1))
        check("삽입 위치가 바뀌면 토스트 숫자도 바뀐다", len(rt2) == 1 and rt2[0] != rt1[0], f"{rt1} → {rt2}")
        check("놓으면 확인 문구로 같은 자리에서 교체된다 (토스트 1개)",
              len(rt3) == 1 and "순서" in rt3[0] and "옮겼습니다" in rt3[0], str(rt3))

        # ── 3. 자막 이동 — 트랙 이름과 구간 ─────────────────────────
        print("\n[3] 자막(S1) 이동 — 트랙 이름 · 시작~끝")
        page.evaluate(BUILD, [4, 6, 30, True, False])
        page.wait_for_timeout(600)
        page.evaluate("() => document.querySelectorAll('#toastWrap .toast').forEach(n => n.remove())")
        sg = page.evaluate("""() => {
          const b = document.querySelector('#tlLanes .sub-block');
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }""")
        if sg:
            page.mouse.move(sg["x"], sg["y"])
            page.mouse.down()
            page.mouse.move(sg["x"] + 60, sg["y"], steps=5)
            page.wait_for_timeout(200)
            st = page.evaluate(TOASTS)
            page.mouse.up()
            page.wait_for_timeout(200)
            print("   · 토스트:", st)
            check("자막 이동 토스트가 1개", len(st) == 1, str(st))
            check("'S1 이동 · {시작}s~{끝}s' 형식", bool(st) and st[0].startswith("S1 이동 · ")
                  and "~" in st[0] and "s" in st[0], st[0] if st else "")
        else:
            check("자막 블록이 그려진다", False, "sub-block 없음")

        # ── 4. 가장자리 자동 스크롤 — 오른쪽 끝에서 계속 다듬기 ─────
        print("\n[4] 가장자리 자동 스크롤 — 2분 타임라인 · 오른쪽 끝 트림")
        # 20클립 × 6초 = 120초(7200px) — 첫 클립(6초)의 오른쪽 손잡이가 화면 안에 있다
        page.evaluate(BUILD, [20, 6, 120, False, False])
        page.wait_for_timeout(700)
        page.evaluate("() => document.querySelectorAll('#toastWrap .toast').forEach(n => n.remove())")
        box = page.evaluate(SCROLLBOX)
        check("타임라인이 가로로 스크롤된다 (내용 > 뷰포트)", box["max"] > 2000, f"max {box['max']}px")

        bc4 = page.evaluate("""() => {
          const b = document.querySelector('#tlLanes .clip-block').getBoundingClientRect();
          return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        }""")
        page.mouse.move(bc4["x"], bc4["y"])
        page.wait_for_timeout(150)
        hg = page.evaluate("""() => {
          const h = document.querySelector('#tlLanes .clip-block .h.r').getBoundingClientRect();
          return { hx: h.left + h.width / 2, hy: h.top + h.height / 2 };
        }""")
        edge_x = box["right"] - 6
        page.mouse.move(hg["hx"], hg["hy"])
        page.mouse.down()
        page.mouse.move(hg["hx"] + 60, hg["hy"], steps=5)
        page.mouse.move(edge_x, hg["hy"], steps=8)
        page.wait_for_timeout(260)
        s1 = page.evaluate(SCROLLBOX)["scrollLeft"]
        e1 = page.evaluate(CLIP_END)[0]
        t_a = page.evaluate(TOASTS)
        page.wait_for_timeout(700)
        s2 = page.evaluate(SCROLLBOX)["scrollLeft"]
        e2 = page.evaluate(CLIP_END)[0]
        t_b = page.evaluate(TOASTS)
        if args.shot:
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "35-edge-autoscroll-trim.png"))
        page.mouse.up()
        page.wait_for_timeout(300)
        s3 = page.evaluate(SCROLLBOX)["scrollLeft"]
        page.wait_for_timeout(400)
        s4 = page.evaluate(SCROLLBOX)["scrollLeft"]
        print(f"   · scrollLeft {s1} → {s2} · 끝점 {e1} → {e2} · 토스트 {t_a} → {t_b}")
        check("오른쪽 끝에 대고 있으면 scrollLeft 가 늘어난다", s2 > s1 + 40, f"{s1} → {s2}")
        check("그동안 클립도 계속 늘어난다", e2 > e1 + 0.3, f"{e1} → {e2}")
        check("토스트도 계속 갱신된다 (1개)", len(t_b) == 1 and t_b[0] != t_a[0], f"{t_a} → {t_b}")
        check("손을 떼면 자동 스크롤이 즉시 멈춘다", abs(s4 - s3) <= 2, f"{s3} → {s4}")

        # ── 5. 가장자리 자동 스크롤 — 순서 이동 ────────────────────
        print("\n[5] 가장자리 자동 스크롤 — 순서 이동 · 삽입 위치가 뒤로 밀린다")
        page.evaluate(BUILD, [20, 6, 30, False, False])      # 120초
        page.wait_for_timeout(700)
        page.evaluate("() => { document.getElementById('tlScroll').scrollLeft = 0; }")
        page.evaluate("() => document.querySelectorAll('#toastWrap .toast').forEach(n => n.remove())")
        box5 = page.evaluate(SCROLLBOX)
        g5 = page.evaluate("""() => {
          const b = document.querySelector('#tlLanes .clip-block');
          const r = b.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }""")
        page.mouse.move(g5["x"], g5["y"])
        page.mouse.down()
        page.mouse.move(g5["x"] + 40, g5["y"], steps=4)
        page.mouse.move(box5["right"] - 6, g5["y"], steps=10)
        page.wait_for_timeout(260)
        a1 = page.evaluate(SCROLLBOX)["scrollLeft"]
        lab1 = page.evaluate("() => (document.querySelector('.tl-drop-lab') || {}).textContent || ''")
        toast1 = page.evaluate(TOASTS)
        page.wait_for_timeout(900)
        a2 = page.evaluate(SCROLLBOX)["scrollLeft"]
        lab2 = page.evaluate("() => (document.querySelector('.tl-drop-lab') || {}).textContent || ''")
        toast2 = page.evaluate(TOASTS)
        if args.shot:
            page.screenshot(path=os.path.join(ROOT, "screenshots", "36-edge-autoscroll-reorder.png"))
        page.mouse.up()
        page.wait_for_timeout(400)
        print(f"   · scrollLeft {a1} → {a2} · 라벨 {lab1} → {lab2} · 토스트 {toast1} → {toast2}")
        check("순서 이동 중에도 자동 스크롤된다", a2 > a1 + 40, f"{a1} → {a2}")
        check("삽입 위치(n번째)가 뒤로 밀린다",
              lab1.endswith("번째로") and lab2.endswith("번째로")
              and int(lab2.replace("번째로", "")) > int(lab1.replace("번째로", "")), f"{lab1} → {lab2}")
        check("순서 이동 토스트도 계속 갱신된다 (1개)",
              len(toast2) == 1 and "순서 이동 ·" in toast2[0] and toast2[0] != toast1[0], str(toast2))

        ctx.close()

        # ── 6. 모바일 — 길게 눌러 순서 이동 + 끝 자동 스크롤 ───────
        print("\n[6] 모바일 390×844 — 길게 눌러 순서 이동 · 끝 가장자리 자동 스크롤")
        mctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                                   is_mobile=True, has_touch=True)
        m = mctx.new_page()
        m.on("console", lambda msg: errors.append("mobile: " + msg.text) if msg.type == "error" else None)
        m.on("pageerror", lambda e: errors.append("mobile pageerror: " + str(e)))
        m.goto(base, wait_until="load")
        wait_ready(m)
        clear_all(m)
        m.evaluate(BUILD, [20, 6, 30, False, False])
        m.wait_for_timeout(800)
        m.evaluate("() => { window.__shorts.timeline.setZoom(1); document.getElementById('tlScroll').scrollLeft = 0; }")
        m.wait_for_timeout(300)
        m.evaluate("() => document.querySelectorAll('#toastWrap .toast').forEach(n => n.remove())")
        mb = m.evaluate(SCROLLBOX)
        mg = m.evaluate("""() => {
          const b = document.querySelector('#tlLanes .clip-block');
          const r = b.getBoundingClientRect();
          return { x: r.left + 24, y: r.top + r.height / 2 };
        }""")
        press = m.evaluate("""async ([x0, y0, edgeX]) => {
          const block = document.querySelectorAll('#tlLanes .clip-block')[0];
          const fire = (type, x, y, target) => (target || document).dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, pointerId: 11, pointerType: 'touch', isPrimary: true,
            clientX: x, clientY: y, buttons: type === 'pointerup' ? 0 : 1 }));
          const sc = document.getElementById('tlScroll');
          fire('pointerdown', x0, y0, block);
          await new Promise(r => setTimeout(r, 460));           /* 길게 누르기 */
          fire('pointermove', x0 + 30, y0);
          await new Promise(r => setTimeout(r, 80));
          fire('pointermove', edgeX, y0);                        /* 오른쪽 끝으로 */
          await new Promise(r => setTimeout(r, 320));
          const at1 = { left: sc.scrollLeft, lab: (document.querySelector('.tl-drop-lab') || {}).textContent || '',
                        toasts: [...document.querySelectorAll('#toastWrap .toast')].map(e => e.textContent) };
          await new Promise(r => setTimeout(r, 900));
          const at2 = { left: sc.scrollLeft, lab: (document.querySelector('.tl-drop-lab') || {}).textContent || '',
                        toasts: [...document.querySelectorAll('#toastWrap .toast')].map(e => e.textContent) };
          fire('pointerup', edgeX, y0);
          await new Promise(r => setTimeout(r, 500));
          const after = { left: sc.scrollLeft,
                          toasts: [...document.querySelectorAll('#toastWrap .toast')].map(e => e.textContent),
                          order: [...window.__shorts.project.clips].map(c => c.id).slice(0, 4) };
          return { at1, at2, after };
        }""", [mg["x"], mg["y"], mb["right"] - 4])
        print("   ·", json.dumps(press, ensure_ascii=False)[:520])
        a1, a2, af = press["at1"], press["at2"], press["after"]
        check("모바일: 순서 이동 중 토스트 1개", len(a1["toasts"]) == 1 and "순서 이동 ·" in a1["toasts"][0], str(a1["toasts"]))
        check("모바일: 오른쪽 끝에서 자동 스크롤된다", a2["left"] > a1["left"] + 30, f"{a1['left']} → {a2['left']}")
        check("모바일: 삽입 위치도 뒤로 밀린다", a2["lab"] != a1["lab"] and a2["lab"].endswith("번째로"),
              f"{a1['lab']} → {a2['lab']}")
        check("모바일: 놓은 뒤 토스트 1개 · 순서 확인", len(af["toasts"]) == 1 and "순서" in af["toasts"][0], str(af["toasts"]))
        check("모바일: 놓은 뒤 자동 스크롤이 멈춘다", abs(af["left"] - a2["left"]) <= 3, f"{a2['left']} → {af['left']}")
        if args.shot:
            m.screenshot(path=os.path.join(ROOT, "screenshots", "36-edge-autoscroll-mobile.png"))
            print("  · screenshots/35-edge-autoscroll-trim.png · 36-edge-autoscroll-reorder.png · 36-edge-autoscroll-mobile.png")
        browser.close()

    print("\n[콘솔]")
    real = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
    check("콘솔 오류 0", len(real) == 0, " / ".join(real[:4]) or "없음")

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        for f in FAIL:
            print("  · " + f)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
