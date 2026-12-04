#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v57 검증 — 사용자가 직접 보고한 5가지 수정

사용자 보고(2026-12-04)
  1) V2 트랙에 여러 파일을 불러오면 같은 위치에 겹쳐서 올라감
  2) V2 트랙을 커팅하려고 선택하고 자르기를 눌렀는데 V1 이 잘림
  3) 분리된 오디오도 선택하고 자르기가 안 됨
  4) 분리된 오디오도 비디오 클립 사이에 스냅이 작동하게
  5) 내가 선택하지 않은 클립이 들어오기도 함

확인 항목
  1. V2 에 영상 3개를 한 번에 넣으면 고른 순서대로 이어 붙는다 (겹침 0) · V1 클립 수 불변
  2. V2 블록을 골라 두고 '분할' → 그 블록이 잘리고 V1 은 그대로
     · 플레이헤드가 선택 블록 밖이면 아무것도 자르지 않고 안내만 (V1 사고 방지)
  3. 분리 오디오 블록을 골라 '분할' → A2 블록이 둘로 나뉜다 · 오디오 분할은 선택과 무관하게 id 로 찾는다
  4. 분리 오디오 이동은 양끝 모두, 앞/뒤 다듬기는 그 손잡이 끝이 V1 경계에 붙는다 (스냅 선 표시 · 모바일 13px)
  5. 같은 선택이 두 번 들어와도 클립은 한 벌 · 누락 원본 시트 안의 드롭은 V1 클립을 만들지 않는다
     · 미리보기 드롭은 정확히 1개 · 샘플 더블탭은 3클립만
  6. 서비스 워커 캐시 xynx-studio-shell-v57 이상 · 콘솔 오류 0

사용:
  python3 tests/editor_v57_check.py [--shot] [--base https://kyuperduper.github.io/XynxWebEditor/web/]
필요: playwright(python) + chromium (LD_LIBRARY_PATH 로 libnss 등이 필요할 수 있다)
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
MED = os.path.join(ROOT, "tests", "media")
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


# ── 프로젝트 구성: V1 클립 2개(6s·5s) · 빈 V2 트랙 · A2 오디오 블록 하나 ──────────────
BUILD = r"""() => {
  const S = SE.state, app = window.__shorts;
  const p = S.createProject();
  const mk = (id, name, dur) => S.createClip({
    id, kind: 'video', mediaId: '', name, sourceDuration: 20, start: 0, end: dur, speed: 1, volume: 1,
  });
  p.clips.push(mk('c1', 'V1-one.mp4', 6));
  p.clips.push(mk('c2', 'V1-two.mp4', 5));
  const v2 = S.addTrack(p, 'video');
  const a2 = S.addTrack(p, 'audio');
  // 클립이 '원본 없는 클립'으로 보이지 않게 라이브러리에 자리만 만들어 둔다
  // (빈 클립이 있으면 고른 파일이 그 클립에 '연결'되어 5번 검사가 흐려진다)
  const stub = (id, name, kind) => SE.library.items.set(id, {
    id, kind, name, file: null, url: '', size: 0, width: 0, height: 0, duration: 0,
    hasAudio: false, video: null, image: null, thumb: '', strip: '', peaks: null, ready: true, error: '', saved: true,
  });
  p.clips.forEach((c, i) => { c.mediaId = 'lib' + i; stub('lib' + i, c.name, 'video'); });
  stub('liba', 'detached.wav', 'audio');
  S.trackItems(p, S.trackById(p, a2.id)).push(S.normalizeAudioItem({
    id: 'a1', mediaId: 'liba', name: 'detached.wav', start: 0, duration: 2,
    trimStart: 0, trimEnd: 2, sourceDuration: 12, trackId: a2.id,
  }));
  S.syncTracks(p);
  SE.ui.applyProject(p);
  app.player.seek(0);
  return { v2: v2.id, a2: a2.id, total: S.duration(p) };
}"""

# 현재 프로젝트 상태 스냅샷
STATE = r"""() => {
  const p = window.__shorts.project, S = SE.state;
  const v2 = S.tracksOf(p, 'video').filter(t => t.legacy !== 'clips');
  const a2 = S.tracksOf(p, 'audio').filter(t => !t.legacy);
  const items = arr => arr.map(t => S.trackItems(p, t)).flat();
  return {
    v1: (p.clips || []).map(c => ({ id: c.id, name: c.name, dur: +S.clipDuration(c).toFixed(3) })),
    v2: items(v2).map(i => ({ id: i.id, name: i.name, tl: +S.num(i.tlStart, 0).toFixed(3),
                              dur: +S.clipDuration(i).toFixed(3) })),
    a2: items(a2).map(i => ({ id: i.id, name: i.name, start: +S.num(i.start, 0).toFixed(3),
                              dur: +S.audioItemDuration(i).toFixed(3),
                              trimStart: +S.num(i.trimStart, 0).toFixed(3),
                              trimEnd: +S.num(i.trimEnd, 0).toFixed(3) })),
    pps: window.__shorts.timeline.pps,
    snapPx: window.__shorts.timeline.snapPx(),
    sel: { ...window.__shorts.selection },
    toast: Array.from(document.querySelectorAll('#toastWrap .toast')).map(n => n.textContent).join(' | '),
  };
}"""

# V2 에 넣을 파일 3개 (길이가 서로 다르다: 4s · 6s · 3s)
V2_FILES = ["clip_portrait.mp4", "clip_black.mp4", "photo_portrait.png"]


def item_count(page, key):
    return len(page.evaluate(STATE)[key])


def poll_count(page, key, want, timeout_ms=25000):
    step = 250
    for _ in range(max(1, timeout_ms // step)):
        n = item_count(page, key)
        if n == want:
            return n
        page.wait_for_timeout(step)
    return item_count(page, key)


def block_box(page, kind, ident, sel=None):
    el = page.query_selector(f'[data-block="{kind}"][data-id="{ident}"]')
    if not el:
        return None
    el.scroll_into_view_if_needed()
    page.wait_for_timeout(90)
    return el.bounding_box()


def handle_box(page, kind, ident, side):
    """다듬기 손잡이 — 선택된 블록에서만 보인다 (CSS .sel .h{display:flex})"""
    box = page.query_selector(f'[data-block="{kind}"][data-id="{ident}"] .h.{side}')
    if not box:
        return None
    box.scroll_into_view_if_needed()
    page.wait_for_timeout(90)
    return box.bounding_box()


def drag(page, x_from, y, dx, hold_check=None):
    """블록을 dx 픽셀만큼 끈다 (마우스 = 데스크톱 포인터 경로)"""
    page.mouse.move(x_from, y)
    page.mouse.down()
    page.mouse.move(x_from + dx / 2, y, steps=4)
    page.mouse.move(x_from + dx, y, steps=6)
    if hold_check:
        hold_check()
    page.mouse.up()
    page.wait_for_timeout(160)


def touch_hold(page, selector, dx, shot_path=None):
    """pointerdown+이동까지만 보내 스냅 선을 띄운 채로 촬영하고, 그 뒤 손을 뗀다"""
    page.evaluate(
        """({sel, dx}) => {
          const el = document.querySelector(sel);
          const r = el.getBoundingClientRect();
          const x = r.left + Math.min(Math.max(12, r.width * 0.35), r.width - 16);
          const y = r.top + r.height / 2;
          const mk = (type, cx) => new PointerEvent(type, {
            pointerId: 72, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true,
            clientX: cx, clientY: y, buttons: 1, button: 0,
          });
          el.dispatchEvent(mk('pointerdown', x));
          for (let i = 1; i <= 8; i++) document.dispatchEvent(mk('pointermove', x + (dx * i) / 8));
          window.__hold = { x, y, dx };
          return true;
        }""",
        {"sel": selector, "dx": dx},
    )
    page.wait_for_timeout(220)
    if shot_path:
        os.makedirs(os.path.dirname(shot_path), exist_ok=True)
        page.screenshot(path=shot_path)
    page.evaluate(
        """() => {
          const h = window.__hold || { x: 0, y: 0, dx: 0 };
          document.dispatchEvent(new PointerEvent('pointerup', {
            pointerId: 72, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true,
            clientX: h.x + h.dx, clientY: h.y, buttons: 0, button: 0,
          }));
          return true;
        }"""
    )
    page.wait_for_timeout(200)


def touch_drag(page, selector, dx):
    """손가락 드래그 — 선택된 블록 요소에 pointerType:'touch' 로 보낸다 (모바일 스냅 회귀)
       elementFromPoint 는 중앙 고정 플레이헤드에 잡힐 수 있어 블록 요소에 직접 보낸다. """
    out = page.evaluate(
        """async ({sel, dx}) => {
          const el = document.querySelector(sel);
          if (!el) return { ok: false };
          const r = el.getBoundingClientRect();
          const x = r.left + Math.min(Math.max(12, r.width * 0.35), r.width - 16);
          const y = r.top + r.height / 2;
          const mk = (type, cx) => new PointerEvent(type, {
            pointerId: 71, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true,
            clientX: cx, clientY: y, buttons: 1, button: 0,
          });
          el.dispatchEvent(mk('pointerdown', x));
          for (let i = 1; i <= 8; i++) document.dispatchEvent(mk('pointermove', x + (dx * i) / 8));
          document.dispatchEvent(mk('pointerup', x + dx));
          return { ok: true, mode: window.__shorts.timeline._drag ? window.__shorts.timeline._drag.mode : null };
        }""",
        {"sel": selector, "dx": dx},
    )
    page.wait_for_timeout(200)
    return out


DROP_PNG = r"""async (name) => {
  const res = await fetch('icons/icon-192.png', { cache: 'force-cache' });
  const blob = await res.blob();
  const file = new File([blob], name, { type: 'image/png' });
  const dt = new DataTransfer();
  dt.items.add(file);
  return { file, dt };
}"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/60·61 저장")
    ap.add_argument("--base", default="", help="배포된 주소로 검사")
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
        ctx = browser.new_context(viewport={"width": 1280, "height": 860})
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        # 샘플 클립은 저장소에 없다 — 로컬 검사에서는 테스트 미디어로 대신 서빙한다 (5번 검사)
        page.route("**/samples/sample-*.mp4", lambda route: route.fulfill(
            path=os.path.join(MED, "sample-1.mp4"), content_type="video/mp4"))
        page.goto(base + "?new=1", wait_until="load")   # 저장된 작업 복원이 검사 위에 끼어들지 않게
        wait_ready(page)

        built = page.evaluate(BUILD)
        page.wait_for_timeout(400)
        st = page.evaluate(STATE)
        check("프로젝트 구성 — V1 2클립(6s·5s) · 빈 V2 · A2 블록 1개",
              len(st["v1"]) == 2 and len(st["v2"]) == 0 and len(st["a2"]) == 1 and abs(built["total"] - 11) < 0.01,
              f"V1 {[c['dur'] for c in st['v1']]} · V2 {len(st['v2'])} · A2 {len(st['a2'])} · 길이 {built['total']}s")

        # ── 1. V2 에 여러 파일 — 같은 자리에 겹치지 않는다 ─────────────────────
        print("\n[1] V2 트랙에 영상·사진 3개를 한 번에 — 고른 순서대로 이어 붙는다")
        page.evaluate("() => SE.ui.beginAddToTrack(%r)" % built["v2"])
        page.wait_for_timeout(150)
        page.set_input_files("#fileTrackMedia", [os.path.join(MED, f) for f in V2_FILES])
        n = poll_count(page, "v2", 3)
        st = page.evaluate(STATE)
        v2 = st["v2"]
        check("V2 에 3개가 들어왔다", n == 3, f"{[(i['name'], i['tl'], i['dur']) for i in v2]}")
        check("고른 순서 그대로", [i["name"] for i in v2] == V2_FILES, f"{[i['name'] for i in v2]}")
        overlaps = []
        for a, b in zip(v2, v2[1:]):
            if b["tl"] + 1e-6 < a["tl"] + a["dur"]:
                overlaps.append((a["name"], b["name"], round(a["tl"] + a["dur"] - b["tl"], 3)))
        check("겹친 블록 0개 (앞 블록 끝에서 이어 붙는다)", not overlaps,
              f"시작 {[i['tl'] for i in v2]} · 겹침 {overlaps}")
        check("첫 블록은 플레이헤드(0초)에서 시작", abs(v2[0]["tl"]) < 0.001, f"tl {v2[0]['tl']}")
        check("V1 클립은 그대로 2개 (6s·5s)", [c["dur"] for c in st["v1"]] == [6, 5], f"{st['v1']}")

        if args.shot:
            os.makedirs(SHOTS, exist_ok=True)
            page.evaluate("() => { const w = document.getElementById('toastWrap'); if (w) w.innerHTML = ''; }")
            page.wait_for_timeout(250)
            page.screenshot(path=os.path.join(SHOTS, "60-v57-v2-sequence.png"))
            print("  · 스크린샷:", os.path.join(SHOTS, "60-v57-v2-sequence.png"))

        # ── 2. V2 블록을 골라 두고 분할 — V1 이 잘리지 않는다 ─────────────────
        print("\n[2] V2 블록 선택 + 분할 — 선택한 블록만 잘리고 V1 은 그대로")
        mid = v2[1]                                    # clip_black.mp4 · tl 4 · 6s
        page.evaluate(
            "([id, t]) => { SE.ui.select('layer', id); window.__shorts.player.seek(t); }",
            [mid["id"], mid["tl"] + 2.5])
        page.wait_for_timeout(200)
        page.click('.ctx-btn[data-cmd="split"]')
        page.wait_for_timeout(400)
        st = page.evaluate(STATE)
        check("V2 블록이 하나 늘었다 (3 → 4)", len(st["v2"]) == 4, f"{[(i['name'], i['tl'], i['dur']) for i in st['v2']]}")
        check("V1 클립 수·길이 그대로 (6s·5s)", [c["dur"] for c in st["v1"]] == [6, 5], f"{st['v1']}")
        cut_ok = any(abs(i["tl"] - (mid["tl"] + 2.5)) < 0.01 for i in st["v2"])
        check("자를 자리(플레이헤드)에 새 블록이 생겼다", cut_ok, f"찾는 값 {mid['tl'] + 2.5}")
        check("분할 직후 맥락 '삭제' 버튼이 드러난다", page.evaluate("() => SE.ui.splitDeleteVisible()") is True)
        check("선택은 잘린 뒤쪽 블록으로", st["sel"].get("kind") == "layer", f"{st['sel']}")

        # 플레이헤드가 선택 블록 밖 — 아무것도 자르지 않고 안내
        outside = st["v2"][0]                          # tl 0 · 4s
        page.wait_for_timeout(1600)                    # 토스트가 사라질 시간
        page.evaluate("([id, t]) => { SE.ui.select('layer', id); window.__shorts.player.seek(t); }",
                      [outside["id"], 8.5])
        page.wait_for_timeout(200)
        before = page.evaluate(STATE)
        page.click('.ctx-btn[data-cmd="split"]')
        page.wait_for_timeout(400)
        after = page.evaluate(STATE)
        check("선택 블록 밖 플레이헤드 — V1 을 대신 자르지 않는다",
              [c["dur"] for c in after["v1"]] == [6, 5] and len(after["v2"]) == len(before["v2"]),
              f"V1 {after['v1']} · V2 {len(before['v2'])}→{len(after['v2'])}")
        check("안내 토스트가 뜬다", "플레이헤드가 없습니다" in after["toast"], after["toast"][:70])

        # 회귀 — V1 클립을 고르고 분할하면 예전처럼 V1 이 잘린다 (선택 우선 규칙이 V1 을 막지 않는다)
        page.wait_for_timeout(1400)
        page.evaluate("([id, t]) => { SE.ui.select('clip', id); window.__shorts.player.seek(t); }", [after["v1"][0]["id"], 2.0])
        page.wait_for_timeout(200)
        page.click('.ctx-btn[data-cmd="split"]')
        page.wait_for_timeout(400)
        after2 = page.evaluate(STATE)
        check("V1 클립을 골라 분할하면 V1 이 잘린다 (3클립 · 2s/4s/5s)",
              len(after2["v1"]) == 3 and abs(after2["v1"][0]["dur"] - 2) < 0.01,
              f"{[c['dur'] for c in after2['v1']]}")
        # 되돌려 V1 을 6s·5s 로 — 뒤 검사들이 같은 전제를 쓰게
        page.evaluate("() => SE.ui.app && window.__shorts.timeline && 0")
        page.evaluate("() => { const h = SE.history; h.undo(); return true; }")
        page.wait_for_timeout(300)
        after3 = page.evaluate(STATE)
        check("실행취소로 V1 이 2클립(6s·5s)으로 돌아온다", [c["dur"] for c in after3["v1"]] == [6, 5],
              f"{[c['dur'] for c in after3['v1']]}")

        # 자막도 선택 우선으로 잘린다
        page.wait_for_timeout(1400)
        page.evaluate("""() => {
          const S = SE.state, p = window.__shorts.project;
          p.subtitles.push(S.normalizeSubtitle({ id: 's1', text: '자막 하나', start: 1, end: 4 }, p));
          S.syncTracks(p);
          SE.ui.select('sub', 's1');
          window.__shorts.timeline.render();
          window.__shorts.player.seek(2.5);
          return p.subtitles.length;
        }""")
        page.wait_for_timeout(200)
        page.click('.ctx-btn[data-cmd="split"]')
        page.wait_for_timeout(400)
        subs = page.evaluate("() => window.__shorts.project.subtitles.map(s => [+s.start.toFixed(2), +s.end.toFixed(2)])")
        v1n = [c["dur"] for c in page.evaluate(STATE)["v1"]]
        check("선택한 자막이 잘린다 (1~2.5 · 2.5~4)", len(subs) == 2, f"{subs}")
        check("자막 분할도 V1 은 그대로", v1n == [6, 5], f"{v1n}")

        # ── 3. 분리 오디오 선택 + 분할 ────────────────────────────────────────
        print("\n[3] 분리 오디오(A2)를 골라 분할 — V1·V2 는 그대로")
        a0 = page.evaluate(STATE)["a2"][0]
        page.wait_for_timeout(1400)
        page.evaluate("([id, t]) => { SE.ui.select('aitem', id); window.__shorts.player.seek(t); }", [a0["id"], 1.0])
        page.wait_for_timeout(200)
        page.click('.ctx-btn[data-cmd="split"]')
        page.wait_for_timeout(400)
        st = page.evaluate(STATE)
        check("오디오 블록이 둘로 나뉘었다", len(st["a2"]) == 2, f"{st['a2']}")
        if len(st["a2"]) == 2:
            first = [i for i in st["a2"] if abs(i["start"]) < 0.01][0]
            second = [i for i in st["a2"] if abs(i["start"] - 1.0) < 0.01]
            check("앞 블록 0~1.0초 · 뒤 블록 1.0초부터",
                  abs(first["dur"] - 1.0) < 0.02 and len(second) == 1, f"앞 {first} · 뒤 {second}")
        check("V1 은 그대로 (6s·5s)", [c["dur"] for c in st["v1"]] == [6, 5], f"{st['v1']}")
        check("V2 블록 수도 그대로", len(st["v2"]) == 4, f"{len(st['v2'])}")

        # razor 경로 — 선택이 다른 곳을 가리켜도 id 로 찾아 그 블록만 자른다
        page.wait_for_timeout(1400)
        page.evaluate("() => SE.ui.select('layer', %r)" % st["v2"][0]["id"])
        target = st["a2"][-1]
        page.evaluate("([id, t]) => SE.ui.splitItemAtTime('aitem', id, t)", [target["id"], target["start"] + 0.5])
        page.wait_for_timeout(300)
        st2 = page.evaluate(STATE)
        check("razor(선택 무관) 분할도 지정한 오디오 블록을 자른다", len(st2["a2"]) == 3,
              f"{[(i['start'], i['dur']) for i in st2['a2']]}")
        check("그 분할로 V1·V2 는 변하지 않는다",
              [c["dur"] for c in st2["v1"]] == [6, 5] and len(st2["v2"]) == 4)

        if args.shot:
            os.makedirs(SHOTS, exist_ok=True)
            page.set_viewport_size({"width": 1280, "height": 1180})    # V2·V1·S1·A2 레인까지 한 장에
            page.evaluate("""() => {
              SE.ui.closeSheet();
              const w = document.getElementById('toastWrap'); if (w) w.innerHTML = '';
              window.__shorts.player.seek(5.2);
              const sc = document.getElementById('tlScroll');
              sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight);   // A2 레인까지 보이게
            }""")
            page.wait_for_timeout(500)
            page.screenshot(path=os.path.join(SHOTS, "62-v57-desktop-a2.png"))
            print("  · 스크린샷:", os.path.join(SHOTS, "62-v57-desktop-a2.png"))
            page.set_viewport_size({"width": 1280, "height": 860})
            page.wait_for_timeout(250)

        # ── 4. 분리 오디오 스냅 ───────────────────────────────────────────────
        print("\n[4] 분리 오디오 스냅 — 이동은 양끝, 다듬기는 그 손잡이 끝이 V1 경계에 붙는다")
        page.evaluate("() => window.__shorts.player.seek(0)")
        # 스냅 대상 하나만 남기고 상태를 단순하게: A2 블록 1개 (start 0 · 2초)
        page.evaluate("""() => {
          const S = SE.state, p = window.__shorts.project;
          const tr = S.tracksOf(p, 'audio').filter(t => !t.legacy)[0];
          const items = S.trackItems(p, tr);
          items.length = 0;
          items.push(S.normalizeAudioItem({
            id: 'snap1', mediaId: 'liba', name: 'snap.wav', start: 0, duration: 2,
            trimStart: 0, trimEnd: 2, sourceDuration: 12, trackId: tr.id,
          }));
          S.syncTracks(p);
          window.__shorts.timeline.render();
          return true;
        }""")
        page.wait_for_timeout(300)
        st = page.evaluate(STATE)
        pps = st["pps"]
        box = block_box(page, "aitem", "snap1")
        check("스냅 대상 블록이 보인다", bool(box), f"{box}")

        # (a) 이동 — 오른쪽 끝을 6.0초(V1 경계)에 붙인다
        seen_snap = {}
        drag(page, box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, (3.93) * pps,
             hold_check=lambda: seen_snap.update(page.evaluate(
                 """() => { const l = document.getElementById('snapLine');
                      return { hidden: !!l.hidden, left: l.style.left }; }""")))
        st = page.evaluate(STATE)
        moved = st["a2"][0]
        check("이동 — 오른쪽 끝이 V1 경계 6.0초에 스냅 (시작 4.0초)",
              abs(moved["start"] - 4.0) < 0.01, f"start {moved['start']} · dur {moved['dur']}")
        check("끄는 동안 스냅 선이 보였다", seen_snap.get("hidden") is False, f"{seen_snap}")

        # (b) 오른쪽 다듬기 — 끝을 6.0초로
        page.evaluate("""() => {
          const S = SE.state, p = window.__shorts.project;
          const it = S.tracksOf(p, 'audio').filter(t => !t.legacy)[0].items.find(x => x.id === 'snap1');
          it.start = 4; it.duration = 1.85; it.trimStart = 0; it.trimEnd = 1.85;
          window.__shorts.timeline.render();
          return true;
        }""")
        page.wait_for_timeout(250)
        page.evaluate("() => SE.ui.select('aitem', 'snap1')")
        page.wait_for_timeout(150)
        hb = handle_box(page, "aitem", "snap1", "r")
        drag(page, hb["x"] + hb["width"] / 2, hb["y"] + hb["height"] / 2, 0.10 * pps)
        st = page.evaluate(STATE)
        it2 = st["a2"][0]
        check("오른쪽 다듬기 — 끝이 6.0초에 스냅 (0.07초 남짓 붙는다)",
              abs((it2["start"] + it2["dur"]) - 6.0) < 0.01, f"끝 {round(it2['start'] + it2['dur'], 3)}")

        # (c) 왼쪽 다듬기 — 시작을 4.0초(V2 블록 경계)에
        page.evaluate("""() => {
          const S = SE.state, p = window.__shorts.project;
          const it = S.tracksOf(p, 'audio').filter(t => !t.legacy)[0].items.find(x => x.id === 'snap1');
          it.start = 5; it.duration = 3; it.trimStart = 3; it.trimEnd = 6;
          window.__shorts.timeline.render();
          return true;
        }""")
        page.wait_for_timeout(250)
        hl = handle_box(page, "aitem", "snap1", "l")
        drag(page, hl["x"] + hl["width"] / 2, hl["y"] + hl["height"] / 2, -0.95 * pps)
        st = page.evaluate(STATE)
        it3 = st["a2"][0]
        check("왼쪽 다듬기 — 시작이 4.0초에 스냅", abs(it3["start"] - 4.0) < 0.01,
              f"start {it3['start']} · dur {it3['dur']} · trim {it3['trimStart']}~{it3['trimEnd']}")

        # (d) 모바일 — 스냅 반경이 넓어지고(13px) 손가락 이동도 양끝에 붙는다
        print("\n   · 모바일(390×844 터치) 스냅")
        mob = ctx.new_page()
        mob.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        mob.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        mob.route("**/samples/sample-*.mp4", lambda route: route.fulfill(
            path=os.path.join(MED, "sample-1.mp4"), content_type="video/mp4"))
        mob.set_viewport_size({"width": 390, "height": 844})
        mob.goto(base + "?new=1", wait_until="load")
        wait_ready(mob)
        mob.evaluate(BUILD)
        mob.wait_for_timeout(400)
        mob.evaluate("""() => {
          const S = SE.state, p = window.__shorts.project;
          const tr = S.tracksOf(p, 'audio').filter(t => !t.legacy)[0];
          const items = S.trackItems(p, tr);
          items.length = 0;
          items.push(S.normalizeAudioItem({
            id: 'snap1', mediaId: 'liba', name: 'snap.wav', start: 0, duration: 2,
            trimStart: 0, trimEnd: 2, sourceDuration: 12, trackId: tr.id,
          }));
          S.syncTracks(p);
          window.__shorts.timeline.render();
          SE.ui.select('aitem', 'snap1');
          window.__shorts.player.seek(0);
          return true;
        }""")
        mob.wait_for_timeout(400)
        mst = mob.evaluate(STATE)
        check("모바일 스냅 반경 13px (데스크톱 9px)", mst["snapPx"] == 13, f"{mst['snapPx']}")
        mbox = block_box(mob, "aitem", "snap1")
        check("모바일에서 블록이 화면에 있다", bool(mbox), f"{mbox}")
        if mbox:
            mpps = mst["pps"]
            mob.evaluate("() => { SE.ui.closeSheet(); SE.ui.closeMediaImport(); }")
            mob.wait_for_timeout(200)
            if args.shot:
                os.makedirs(SHOTS, exist_ok=True)
                # 스냅 선이 보이는 '다듬는 순간'을 촬영 — A2 레인을 화면 안으로 스크롤해 둔다
                mob.evaluate("""() => {
                  const S = SE.state, p = window.__shorts.project;
                  const it = S.tracksOf(p, 'audio').filter(t => !t.legacy)[0].items.find(x => x.id === 'snap1');
                  it.start = 4; it.duration = 2; it.trimStart = 0; it.trimEnd = 2;
                  window.__shorts.timeline.render();
                  SE.ui.select('aitem', 'snap1');
                  const w = document.getElementById('toastWrap'); if (w) w.innerHTML = '';
                  window.__shorts.player.seek(5);
                  return true;
                }""")
                mob.wait_for_timeout(400)
                block_box(mob, "aitem", "snap1")        # 레인을 세로로 스크롤
                mob.wait_for_timeout(250)
                touch_hold(mob, '[data-block="aitem"][data-id="snap1"] .h.r', 0.12 * mpps,
                           os.path.join(SHOTS, "61-v57-mobile-snap.png"))
                print("  · 스크린샷:", os.path.join(SHOTS, "61-v57-mobile-snap.png"))
                # 손을 뗀 뒤 상태를 처음 자리로 되돌려 아래 검사가 같은 전제를 쓰게 한다
                mob.evaluate("""() => {
                  const S = SE.state, p = window.__shorts.project;
                  const it = S.tracksOf(p, 'audio').filter(t => !t.legacy)[0].items.find(x => x.id === 'snap1');
                  it.start = 0; it.duration = 2; it.trimStart = 0; it.trimEnd = 2;
                  window.__shorts.timeline.render();
                  SE.ui.select('aitem', 'snap1');
                  window.__shorts.player.seek(0);
                  return true;
                }""")
                mob.wait_for_timeout(300)
            td = touch_drag(mob, '[data-block="aitem"][data-id="snap1"]', 3.93 * mpps)
            print("     · 터치 드래그:", td)
            mst2 = mob.evaluate(STATE)
            m = mst2["a2"][0]
            check("손가락 이동도 오른쪽 끝이 6.0초에 스냅", abs(m["start"] - 4.0) < 0.01,
                  f"start {m['start']} · dur {m['dur']}")
        # ── 5. 고르지 않은 클립이 끼어들지 않는다 ─────────────────────────────
        print("\n[5] 고르지 않은 클립 유입 차단 — 중복 선택 · 시트 드롭 · 미리보기 드롭 · 샘플 더블탭")
        # (a) 같은 File 객체로 change 를 두 번 (라벨 중복 클릭·더블탭 흉내)
        before = page.evaluate(STATE)
        page.evaluate("""async () => {
          const res = await fetch('icons/icon-192.png', { cache: 'force-cache' });
          const blob = await res.blob();
          const file = new File([blob], 'once.png', { type: 'image/png' });
          const dt = new DataTransfer();
          dt.items.add(file);
          const inp = document.getElementById('fileMedia');
          inp.files = dt.files;
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }""")
        page.wait_for_timeout(2500)
        after = page.evaluate(STATE)
        check("같은 선택이 두 번 들어와도 클립은 하나만 늘어난다",
              len(after["v1"]) == len(before["v1"]) + 1,
              f"{len(before['v1'])} → {len(after['v1'])}")

        # (b) 누락 원본 시트 안의 드롭 — V1 클립을 만들지 않는다
        page.evaluate("""() => {
          SE.ui.openRelink([{ id: 'missing1', name: 'missing.mp4', kind: 'video', where: ['V1 클립 1'] }]);
          return true;
        }""")
        page.wait_for_timeout(400)
        before = page.evaluate(STATE)
        page.evaluate("""async () => {
          const res = await fetch('icons/icon-192.png', { cache: 'force-cache' });
          const blob = await res.blob();
          const file = new File([blob], 'sheet-drop.png', { type: 'image/png' });
          const dt = new DataTransfer();
          dt.items.add(file);
          const body = document.getElementById('sheetBody');
          body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
          return true;
        }""")
        page.wait_for_timeout(2000)
        after = page.evaluate(STATE)
        check("누락 원본 시트에 놓은 파일은 V1 클립으로 들어오지 않는다",
              len(after["v1"]) == len(before["v1"]), f"{len(before['v1'])} → {len(after['v1'])}")
        page.evaluate("() => SE.ui.closeSheet()")
        page.wait_for_timeout(300)

        # (c) 미리보기 드롭 — 정확히 하나만 (미리보기·document 리스너가 겹치지 않는다)
        before = page.evaluate(STATE)
        page.evaluate("""async () => {
          const res = await fetch('icons/icon-192.png', { cache: 'force-cache' });
          const blob = await res.blob();
          const file = new File([blob], 'preview-drop.png', { type: 'image/png' });
          const dt = new DataTransfer();
          dt.items.add(file);
          const pv = document.getElementById('previewWrap');
          pv.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
          return true;
        }""")
        page.wait_for_timeout(2500)
        after = page.evaluate(STATE)
        check("미리보기 드롭은 클립 하나만", len(after["v1"]) == len(before["v1"]) + 1,
              f"{len(before['v1'])} → {len(after['v1'])}")

        # (d) 샘플 더블탭 — sampleBusy 가드로 3클립만
        page.evaluate("() => { window.__shorts.project.clips.length = 0; SE.state.syncTracks(window.__shorts.project); window.__shorts.timeline.render(); }")
        page.wait_for_timeout(200)
        page.evaluate("() => { SE.ui.startSample(); SE.ui.startSample(); return true; }")
        page.wait_for_timeout(6000)
        after = page.evaluate(STATE)
        check("샘플 버튼 두 번 눌러도 3클립만", len(after["v1"]) == 3,
              f"{len(after['v1'])} · {[c['name'] for c in after['v1']]}")

        # ── 6. 서비스 워커 버전 · 콘솔 ────────────────────────────────────────
        print("\n[6] 서비스 워커·콘솔")
        sw = ""
        try:
            sw = page.evaluate("() => fetch('sw.js', { cache: 'no-store' }).then(r => r.text())")
        except Exception as e:      # noqa: BLE001
            sw = ""
        hit = re.search(r"xynx-studio-shell-v(\d+)", sw or "")
        check("SW 캐시가 xynx-studio-shell-v57 이상", bool(hit) and int(hit.group(1)) >= 57,
              hit.group(0) if hit else "sw.js 를 읽지 못함")
        real_errors = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "sw.js" not in e]
        check("콘솔 오류 0", not real_errors, f"{real_errors[:4]}")

        browser.close()

    print("\n" + "=" * 64)
    print(f"통과 {len(PASS)} · 실패 {len(FAIL)}")
    for f in FAIL:
        print("  ❌ " + f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
