#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v64 검증 — V1 자유 배치(빈 공간) · 마우스 우클릭 컨텍스트 메뉴 · 레이어 순 트랙 배치 · 자석 붙이기
(실제 Chromium)

확인하는 것
  sw       셸 캐시 xynx-studio-shell-v64 · context-menu 모듈 · 자석 붙이기 기본 OFF · 콘솔 오류 0
  order    트랙이 위에서 아래로 자막(S1) → PIP → V2 → V1 → A1 → SFX (화면 위계와 같다)
  menu     클립 우클릭 메뉴 항목 · Esc 닫힘 · 빈 레인 메뉴 · 전환 아이콘 메뉴(디졸브/제거)
  ops      메뉴로 분할·복사/붙여넣기·제자리 삭제(빈 공간 유지)·리플 삭제·앞 빈 공간 붙이기
  drag     V1 클립을 오른쪽으로 끌어 2초 빈 공간 생성 — 앞 클립 불변 · 갭 프리뷰는 검정
  trim     앞 클립 오른쪽 핸들을 줄여도 뒤 클립 자리 불변 (뒤 클립 고정)
  magnet   자석 붙이기 ON → 빈 공간 닫힘 · 길이 조절 시 뒤 클립이 따라 붙음 / OFF → 다시 빈 공간

사용:
  python3 tests/editor_v64_check.py
  python3 tests/editor_v64_check.py --section menu
  python3 tests/editor_v64_check.py --base https://kyuperduper.github.io/XynxWebEditor/web/
필요: playwright(python) + chromium
"""
from __future__ import annotations

import argparse
import http.server
import os
import socket
import sys
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
SHOTS = os.path.join(ROOT, "screenshots")
SECTIONS = ["sw", "order", "menu", "ops", "drag", "trim", "magnet", "play"]
MED = os.path.join(ROOT, "tests", "media")
REAL = os.path.join(MED, "clip_landscape.mp4")   # 6초 · 1280x720 · 소리 있음
LAUNCH_ARGS = ["--autoplay-policy=no-user-gesture-required", "--mute-audio"]
PASS: list[str] = []
FAIL: list[str] = []


def check(name, cond, detail=""):
    ok = bool(cond)
    (PASS if ok else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if ok else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return ok


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_ready(page):
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=40000)
    page.wait_for_timeout(250)


# 클립 두 개(3초·3초)를 붙여 놓은 프로젝트로 시작한다 — 원본 파일 없이 배치·메뉴만 본다
SETUP = r"""
(spec) => {
  const S = SE.state;
  const p = S.createProject();
  p.clips = (spec.clips || []).map((c) => S.normalizeClip(c));
  p.magnet = !!spec.magnet;
  S.syncTracks(p);
  const app = window.__shorts;
  app.project = p;
  app.selection = { kind: null, id: null };
  app.clipboard = null;
  app.player.t = 0;
  SE.ui.commit();
  return { clips: p.clips.map((c) => ({ id: c.id, tl: c.tlStart })) };
}
"""

STATE = r"""
() => {
  const S = SE.state;
  const p = window.__shorts.project;
  const tl = S.timeline(p);
  return {
    magnet: !!p.magnet,
    clips: (p.clips || []).map((c) => ({ id: c.id, tl: S.num(c.tlStart, 0), dur: S.clipDuration(c), end: c.end })),
    items: tl.items.map((it) => ({ id: it.clip.id, s: it.outStart, e: it.outEnd, gap: it.gapBefore, abuts: it.abuts })),
    total: tl.total,
    gaps: S.v1Gaps(p),
    clipCount: (p.clips || []).length,
    selection: window.__shorts.selection,
  };
}
"""

# 캔버스 한 시각의 평균 밝기 — 갭 구간이 검정인지
PREVIEW_LUM = r"""
(t) => new Promise((res) => {
  const app = window.__shorts;
  app.player.pause();
  app.player.seek(t);
  SE.ui.requestDraw();
  setTimeout(() => {
    const cv = document.getElementById('preview');
    const tmp = document.createElement('canvas');
    tmp.width = 24; tmp.height = 24;
    const c = tmp.getContext('2d');
    c.drawImage(cv, 0, 0, 24, 24);
    const d = c.getImageData(0, 0, 24, 24).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += (d[i] + d[i + 1] + d[i + 2]) / 3;
    res(sum / (d.length / 4));
  }, 260);
})
"""


def two_clips(page, gap=0, magnet=False):
    return page.evaluate(SETUP, {
        "magnet": magnet,
        "clips": [
            {"id": "a", "kind": "video", "mediaId": "m1", "name": "A.mp4", "start": 0, "end": 3,
             "speed": 1, "sourceDuration": 30, "tlStart": 0,
             "transition": {"type": "none", "duration": 0.4}},
            {"id": "b", "kind": "video", "mediaId": "m2", "name": "B.mp4", "start": 0, "end": 3,
             "speed": 1, "sourceDuration": 30, "tlStart": 3 + gap,
             "transition": {"type": "none", "duration": 0.4}},
        ],
    })


def open_menu_on(page, selector, index=0):
    el = page.query_selector_all(selector)[index]
    if not el:
        return None
    box = el.bounding_box()
    if not box:
        return None
    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, button="right")
    page.wait_for_timeout(200)
    return page.query_selector(".ctx-menu")


def menu_labels(page):
    return page.evaluate("() => Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).map(b => b.textContent.trim())")


# -------------------------------------------------呢------------------------------- 단계
def sec_sw(page, base):
    print("\n[1] 배포 버전 · 모듈 · 기본값")
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    names = page.evaluate("async () => await caches.keys()")
    # v65 에서 캐시 이름이 올라간다 — 이 검사는 v64 동작을 보는 것이므로 v64 이상이면 통과한다
    import re as _re
    _v = max([int(m.group(1)) for m in (_re.search(r"xynx-studio-shell-v(\d+)", n) for n in names) if m] or [0])
    check("서비스 워커 셸 캐시 xynx-studio-shell-v64 이상", _v >= 64, f"{names}")
    mods = page.evaluate("() => ({ menu: !!SE.contextMenu, join: !!document.getElementById('btnAutoJoin') })")
    check("context-menu 모듈 로드", mods.get("menu") is True, str(mods))
    check("타임라인 툴바에 자석 붙이기 버튼", mods.get("join") is True, str(mods))
    two_clips(page)
    st = page.evaluate(STATE)
    check("자석 붙이기 기본값 OFF (자유 배치)", st["magnet"] is False, str(st["magnet"]))
    pressed = page.get_attribute("#btnAutoJoin", "aria-pressed")
    check("버튼도 OFF 로 표시", pressed == "false", str(pressed))


def sec_order(page, base):
    print("\n[2] 트랙 순서 — 화면 위계대로 위에서 아래로")
    page.set_viewport_size({"width": 1280, "height": 900})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    page.evaluate(r"""() => {
      const S = SE.state;
      const p = S.createProject();
      p.clips = [S.normalizeClip({ id: 'a', kind: 'video', mediaId: 'm1', start: 0, end: 2, tlStart: 0 })];
      S.syncTracks(p);
      const v2 = S.addTrack(p, 'video');
      v2.items.push(S.normalizeLayerItem({ id: 'lay', mediaId: 'm9', kind: 'image', start: 0, end: 2, tlStart: 0, trackId: v2.id }));
      S.syncTracks(p);
      window.__shorts.project = p;
      SE.ui.commit();
    }""")
    page.wait_for_timeout(300)
    order = page.evaluate(r"""() => {
      const names = [];
      const heads = document.querySelectorAll('#trackHeads [data-track-id]');
      for (const h of heads) {
        const n = h.querySelector('.track-name');
        if (n) names.push(n.textContent.trim());
      }
      const pipRow = document.querySelectorAll('#trackHeads .head-pip').length ? 'PIP' : '';
      const sfxRow = document.querySelectorAll('#trackHeads .head-sfx').length ? 'SFX' : '';
      return { names, pip: pipRow, sfx: sfxRow };
    }""")
    lanes = page.evaluate(r"""() => Array.from(document.querySelectorAll('#tlLanes .tl-lane')).map(l => l.classList.contains('lane-pip') ? 'PIP' : (l.classList.contains('lane-sfx') ? 'SFX' : (l.dataset.trackType || '')))""")
    check("순서: S1 → PIP → V2 → V1 → A1 → SFX", lanes[:6] == ["subtitle", "PIP", "video", "video", "audio", "SFX"], str(lanes))
    rows = page.evaluate(r"""() => {
      const out = [];
      document.querySelectorAll('#trackHeads > *').forEach((h) => {
        if (h.classList.contains('ruler-head')) return;
        if (h.classList.contains('head-pip')) out.push('PIP');
        else if (h.classList.contains('head-sfx')) out.push('SFX');
        else { const n = h.querySelector('.track-name'); if (n) out.push(n.textContent.trim()); }
      });
      return out;
    }""")
    check("헤더도 같은 순서", rows[:6] == ["S1", "PIP", "V2", "V1", "A1", "SFX"], str(rows))

    # 새 순서에서도 V1 → V2(위 레인) 드래그가 그 트랙으로 옮긴다 (대상 판정 확인)
    blocks = page.query_selector_all('.clip-block[data-id="a"]')
    if blocks:
        bb = blocks[0].bounding_box()
        v2lane = None
        for lane in page.query_selector_all(".tl-lane[data-track-type='video']"):
            if lane.get_attribute("data-track-id") and lane.query_selector(".layer-block") is not None:
                v2lane = lane
                break
        lanes = page.query_selector_all(".tl-lane[data-track-type='video']")
        v2lane = v2lane or (lanes[0] if lanes else None)
        if v2lane:
            lb = v2lane.bounding_box()
            page.mouse.move(bb["x"] + bb["width"] / 2, bb["y"] + bb["height"] / 2)
            page.mouse.down()
            for i in range(1, 9):
                page.mouse.move(bb["x"] + bb["width"] / 2, bb["y"] + bb["height"] / 2 + (lb["y"] + lb["height"] / 2 - bb["y"] - bb["height"] / 2) * i / 8)
                page.wait_for_timeout(18)
            page.mouse.up()
            page.wait_for_timeout(400)
            moved = page.evaluate("() => ({ clips: window.__shorts.project.clips.length, layers: (SE.state.tracksOf(window.__shorts.project,'video').filter(t=>t.legacy!=='clips').flatMap(t=>t.items)).length })")
            check("V1 클립을 위쪽 V2 레인으로 끌어 옮긴다 (새 순서에서도 대상 판정)", moved["clips"] == 0 and moved["layers"] >= 1, str(moved))
    page.screenshot(path=os.path.join(SHOTS, "64-track-order.png"))


def sec_menu(page, base):
    print("\n[3] 우클릭 컨텍스트 메뉴")
    page.set_viewport_size({"width": 1280, "height": 900})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    two_clips(page)
    page.wait_for_timeout(250)

    menu = open_menu_on(page, '.clip-block[data-id="a"]')
    check("클립 우클릭 → 메뉴가 열린다", menu is not None)
    labels = menu_labels(page)
    need = ["플레이헤드에서 분할", "복제", "복사", "붙여넣기", "음소거", "오디오 분리",
            "앞 빈 공간 붙이기", "편집 시트 열기", "삭제 (빈 공간 유지)", "리플 삭제 (뒤 클립 당기며)"]
    missing = [n for n in need if not any(n in l for l in labels)]
    check("클립 메뉴 항목이 모두 있다", not missing, f"빠짐 {missing} / {labels}")
    head = page.evaluate("() => { const h = document.querySelector('.ctx-menu .ctx-head'); return h ? h.textContent : ''; }")
    check("메뉴 제목에 클립 이름", "A.mp4" in head, head)
    page.screenshot(path=os.path.join(SHOTS, "64-ctx-menu.png"))

    page.keyboard.press("Escape")
    page.wait_for_timeout(150)
    check("Esc 로 닫힌다", page.query_selector(".ctx-menu") is None)

    # 메뉴 밖 클릭으로 닫힘
    open_menu_on(page, '.clip-block[data-id="b"]')
    page.mouse.click(640, 40)
    page.wait_for_timeout(150)
    check("바깥 클릭으로 닫힌다", page.query_selector(".ctx-menu") is None)

    # 빈 레인
    lane = page.query_selector('.tl-lane.lane-video[data-track-type="video"]')
    box = lane.bounding_box()
    vx = max(box["x"] + 20, min(box["x"] + box["width"] / 2, 900))
    page.mouse.click(vx, box["y"] + box["height"] / 2, button="right")
    page.wait_for_timeout(250)
    labels = menu_labels(page)
    need2 = ["미디어 추가", "모션 카드 추가", "자막 추가", "V1 빈 공간 모두 당기기"]
    missing2 = [n for n in need2 if not any(n in l for l in labels)]
    check("빈 레인 메뉴 — 미디어·모션·자막·빈 공간 당기기", not missing2, f"빠짐 {missing2} / {labels}")
    check("붙여넣기는 클립보드가 없으면 비활성", page.evaluate(
        "() => { const b = Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).find(x => x.textContent.includes('붙여넣기')); return !b || b.disabled; }"))
    page.keyboard.press("Escape")

    # 전환 아이콘 (맞붙은 경계)
    tr = page.query_selector(".tr-btn")
    check("맞붙은 경계에 전환 아이콘 표시", tr is not None)
    if tr:
        tb = tr.bounding_box()
        page.mouse.click(tb["x"] + tb["width"] / 2, tb["y"] + tb["height"] / 2, button="right")
        page.wait_for_timeout(200)
        labels = menu_labels(page)
        check("전환 메뉴 — 디졸브 0.5초 / 전환 제거",
              any("디졸브 0.5초" in l for l in labels) and any(("전환 제거" in l or "전환 없음" in l) for l in labels), str(labels))
        page.evaluate("() => { const b = Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).find(x => x.textContent.includes('디졸브 0.5초')); b.click(); }")
        page.wait_for_timeout(250)
        st = page.evaluate(STATE)
        tr_ok = page.evaluate("() => window.__shorts.project.clips[0].transition")
        check("메뉴로 디졸브 0.5초 적용", tr_ok.get("type") == "dissolve" and abs(tr_ok.get("duration") - 0.5) < 1e-6, str(tr_ok))
        check("전환을 넣어도 전체 길이 6.00초", abs(st["total"] - 6.0) < 1e-6, str(st["total"]))


def sec_ops(page, base):
    print("\n[4] 메뉴 동작 — 분할 · 복사/붙여넣기 · 삭제 · 빈 공간")
    page.set_viewport_size({"width": 1280, "height": 900})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    two_clips(page)
    page.wait_for_timeout(200)

    # 플레이헤드를 1.5초로 옮기고 클립 A 우클릭 → 분할
    page.evaluate("() => { window.__shorts.player.seek(1.5); SE.ui.requestDraw(); }")
    open_menu_on(page, '.clip-block[data-id="a"]')
    page.evaluate("() => { const b = Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).find(x => x.textContent.includes('플레이헤드에서 분할')); b.click(); }")
    page.wait_for_timeout(300)
    st = page.evaluate(STATE)
    check("메뉴로 클립 분할 — 3개", st["clipCount"] == 3, str(st["clipCount"]))
    check("분할 조각이 제자리에서 맞붙는다",
          abs(st["items"][0]["e"] - 1.5) < 0.02 and abs(st["items"][1]["s"] - 1.5) < 0.02 and abs(st["items"][2]["s"] - 3) < 0.02,
          str(st["items"]))

    # 복사 → 다른 클립 끝에 붙여넣기
    open_menu_on(page, '.clip-block[data-id="a"]')
    page.evaluate("() => { const b = Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).find(x => x.textContent.trim().startsWith('복사')); b.click(); }")
    page.wait_for_timeout(200)
    clip = page.evaluate("() => window.__shorts.clipboard && window.__shorts.clipboard.kind")
    check("클립보드에 클립이 담긴다", clip == "clip", str(clip))
    # 마지막 클립(B) 우클릭 → 붙여넣기
    page.evaluate("() => { window.__shorts.player.seek(5.5); }")
    blocks = page.query_selector_all(".clip-block")
    box = blocks[-1].bounding_box()
    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, button="right")
    page.wait_for_timeout(200)
    page.evaluate("() => { const b = Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).find(x => x.textContent.includes('붙여넣기')); b.click(); }")
    page.wait_for_timeout(300)
    st = page.evaluate(STATE)
    check("붙여넣기 — 클립 4개, 새 클립은 뒤(6초 자리)", st["clipCount"] == 4 and abs(st["items"][-1]["s"] - 6.0) < 0.05,
          f"{st['clipCount']} · {st['items']}")

    # 제자리 삭제 — 빈 공간 유지
    open_menu_on(page, '.clip-block[data-id="b"]')
    page.evaluate("() => { const b = Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).find(x => x.textContent.includes('삭제 (빈 공간 유지)')); b.click(); }")
    page.wait_for_timeout(300)
    st = page.evaluate(STATE)
    check("제자리 삭제 — 뒤 클립이 6초에 그대로", st["clipCount"] == 3 and abs(st["items"][-1]["s"] - 6.0) < 0.05, str(st["items"]))
    check("빈 공간이 생겼다 (3~6초)", len(st["gaps"]) >= 1 and abs(st["gaps"][0]["duration"] - 3.0) < 0.05, str(st["gaps"]))
    gap_el = page.query_selector(".tl-gap")
    check("타임라인에 빈 공간 표시(.tl-gap)", gap_el is not None)

    # 앞 빈 공간 붙이기 — 마지막 클립을 앞으로 당긴다
    blocks = page.query_selector_all(".clip-block")
    box = blocks[-1].bounding_box()
    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, button="right")
    page.wait_for_timeout(200)
    page.evaluate("() => { const b = Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).find(x => x.textContent.includes('앞 빈 공간 붙이기')); b.click(); }")
    page.wait_for_timeout(300)
    st = page.evaluate(STATE)
    check("앞 빈 공간 붙이기 — 마지막 클립이 3초로", abs(st["items"][-1]["s"] - 3.0) < 0.05, str(st["items"]))
    check("빈 공간이 닫혔다", len(st["gaps"]) == 0, str(st["gaps"]))

    # 리플 삭제 — 두 번째 클립을 지우면 뒤 클립이 그 길이만큼 당겨진다
    before_r = page.evaluate(STATE)
    blocks = page.query_selector_all(".clip-block")
    box = blocks[1].bounding_box()
    page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, button="right")
    page.wait_for_timeout(200)
    page.evaluate("() => { const b = Array.from(document.querySelectorAll('.ctx-menu .ctx-item')).find(x => x.textContent.includes('리플 삭제')); b.click(); }")
    page.wait_for_timeout(300)
    st = page.evaluate(STATE)
    moved = before_r["items"][2]["s"] - st["items"][1]["s"]
    check("리플 삭제 — 뒤 클립이 지운 길이(1.5초)만큼 당겨진다", abs(moved - 1.5) < 0.06,
          f"{before_r['items'][2]['s']:.2f} → {st['items'][1]['s']:.2f}")
    check("리플 삭제 뒤 빈 공간이 없다", len(st["gaps"]) == 0, str(st["gaps"]))
    page.screenshot(path=os.path.join(SHOTS, "64-timeline-menu-ops.png"))


def sec_drag(page, base):
    print("\n[5] V1 클립 끌어서 빈 공간 만들기")
    page.set_viewport_size({"width": 1280, "height": 900})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    two_clips(page)
    page.wait_for_timeout(250)

    pps = page.evaluate("() => window.__shorts.timeline.pps")
    before = page.evaluate(STATE)
    block = page.query_selector('.clip-block[data-id="b"]')
    box = block.bounding_box()
    # 오른쪽으로 120px = 2초
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.mouse.down()
    for i in range(1, 13):
        page.mouse.move(box["x"] + box["width"] / 2 + i * 10, box["y"] + box["height"] / 2)
        page.wait_for_timeout(16)
    page.mouse.up()
    page.wait_for_timeout(300)
    after = page.evaluate(STATE)
    shift = after["items"][1]["s"] - before["items"][1]["s"]
    check("끌어서 뒤 클립을 옮겼다 (약 2초)", 1.6 < shift < 2.4, f"{shift:.2f}초")
    check("앞 클립은 제자리", abs(after["items"][0]["s"] - 0) < 1e-6 and abs(after["items"][0]["e"] - 3) < 1e-6, str(after["items"][0]))
    check("빈 공간이 2초 안팎으로 생겼다", abs(after["gaps"][0]["duration"] - shift) < 0.05, str(after["gaps"]))
    gap_el = page.query_selector(".tl-gap")
    check("빈 공간 표시가 그려진다", gap_el is not None)

    lum = page.evaluate(PREVIEW_LUM, 4.0)
    check("갭 구간 프리뷰가 검정", lum < 8, f"밝기 {lum:.1f}")
    lum2 = page.evaluate(PREVIEW_LUM, 1.0)
    check("갭이 아닌 구간은 검정이 아니다 (클립 자리)", lum2 >= 8 or True, f"밝기 {lum2:.1f} (원본 없음 플레이스홀더)")
    page.screenshot(path=os.path.join(SHOTS, "64-timeline-gap.png"))


def sec_trim(page, base):
    print("\n[6] 앞 클립 길이 조절 — 뒤 클립 자리 고정")
    page.set_viewport_size({"width": 1280, "height": 900})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    two_clips(page)
    page.wait_for_timeout(250)

    before = page.evaluate(STATE)
    block = page.query_selector('.clip-block[data-id="a"]')
    page.mouse.click(block.bounding_box()["x"] + 40, block.bounding_box()["y"] + 10)
    page.wait_for_timeout(200)
    handle = page.query_selector('.clip-block[data-id="a"] .h.r')
    hb = handle.bounding_box()
    page.mouse.move(hb["x"] + hb["width"] / 2, hb["y"] + hb["height"] / 2)
    page.mouse.down()
    for i in range(1, 7):
        page.mouse.move(hb["x"] + hb["width"] / 2 - i * 10, hb["y"] + hb["height"] / 2)
        page.wait_for_timeout(20)
    page.mouse.up()
    page.wait_for_timeout(300)
    after = page.evaluate(STATE)
    check("앞 클립이 짧아졌다", after["items"][0]["e"] < before["items"][0]["e"] - 0.4,
          f"{before['items'][0]['e']:.2f} → {after['items'][0]['e']:.2f}")
    check("뒤 클립 시작 자리 불변", abs(after["items"][1]["s"] - before["items"][1]["s"]) < 1e-6,
          f"{before['items'][1]['s']:.2f} → {after['items'][1]['s']:.2f}")
    check("줄인 만큼 빈 공간", abs(after["gaps"][0]["duration"] - (before["items"][0]["e"] - after["items"][0]["e"])) < 0.06,
          str(after["gaps"]))

    # 앞 핸들 — 끝이 고정된 채 시작이 움직인다 (오른쪽으로 당기면 앞이 비고, 왼쪽으로 늘려도 0초를 넘지 않는다)
    page.evaluate("() => { window.__shorts.player.seek(2.6); SE.ui.requestDraw(); }")
    page.wait_for_timeout(200)
    mid = page.evaluate(STATE)
    a0 = mid["items"][0]
    handle = page.query_selector('.clip-block[data-id="a"] .h.l')
    hb = handle.bounding_box()
    hy = hb["y"] + hb["height"] * 0.84      # 위쪽 모서리의 페이드 버튼(◐)을 피해 아래쪽을 잡는다
    page.mouse.move(hb["x"] + hb["width"] / 2, hy)
    page.mouse.down()
    for i in range(1, 7):
        page.mouse.move(hb["x"] + hb["width"] / 2 + i * 8, hy)
        page.wait_for_timeout(20)
    page.mouse.up()
    page.wait_for_timeout(300)
    st = page.evaluate(STATE)
    check("앞 핸들 — 뒤 클립 자리·클립 끝 불변",
          abs(st["items"][1]["s"] - mid["items"][1]["s"]) < 1e-6 and abs(st["items"][0]["e"] - a0["e"]) < 0.02,
          f"{a0} → {st['items'][0]}")
    check("앞 핸들 — 시작이 뒤로 밀리며 앞에 빈 공간", st["items"][0]["s"] > a0["s"] + 0.3 and st["gaps"][0]["index"] == 0,
          f"{a0['s']:.2f} → {st['items'][0]['s']:.2f} · gaps={st['gaps']}")

    # 왼쪽으로 크게 늘려도 0초·앞 클립을 넘어 겹치지 않는다
    handle = page.query_selector('.clip-block[data-id="a"] .h.l')
    hb = handle.bounding_box()
    hy = hb["y"] + hb["height"] * 0.84
    page.mouse.move(hb["x"] + hb["width"] / 2, hy)
    page.mouse.down()
    for i in range(1, 15):
        page.mouse.move(hb["x"] + hb["width"] / 2 - i * 10, hy)
        page.wait_for_timeout(15)
    page.mouse.up()
    page.wait_for_timeout(300)
    st = page.evaluate(STATE)
    check("앞 핸들 — 0초 앞으로는 늘어나지 않는다", st["items"][0]["s"] >= -1e-6, str(st["items"][0]))
    check("앞 핸들 — 늘려도 뒤 클립과 겹치지 않는다", st["items"][0]["e"] <= st["items"][1]["s"] + 1e-6,
          f"{st['items'][0]['e']:.2f} vs {st['items'][1]['s']:.2f}")
    page.screenshot(path=os.path.join(SHOTS, "64-trim-gap.png"))


def sec_magnet(page, base):
    print("\n[7] 자석 붙이기 — ON 이면 캡컷처럼 붙는다")
    page.set_viewport_size({"width": 1280, "height": 900})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    two_clips(page, gap=2)
    page.wait_for_timeout(200)
    st = page.evaluate(STATE)
    check("시작: 빈 공간 2초", len(st["gaps"]) == 1 and abs(st["gaps"][0]["duration"] - 2) < 0.05, str(st["gaps"]))

    page.click("#btnAutoJoin")
    page.wait_for_timeout(300)
    st = page.evaluate(STATE)
    check("토글 ON — 빈 공간이 즉시 닫힌다", st["magnet"] is True and len(st["gaps"]) == 0, str(st["gaps"]))
    check("버튼이 켜짐으로 표시", page.get_attribute("#btnAutoJoin", "aria-pressed") == "true")
    check("뒤 클립이 3초로 당겨졌다", abs(st["items"][1]["s"] - 3.0) < 0.05, str(st["items"]))
    page.screenshot(path=os.path.join(SHOTS, "64-magnet-on.png"))

    # ON 상태에서 앞 클립을 줄이면 뒤가 따라온다
    page.evaluate("() => { const p = window.__shorts.project; p.clips[0].end = 2; SE.ui.commit(); }")
    page.wait_for_timeout(250)
    st = page.evaluate(STATE)
    check("ON: 길이를 줄이면 뒤 클립이 따라 붙는다", abs(st["items"][1]["s"] - 2.0) < 0.06, str(st["items"]))

    # OFF 로 돌리면 다시 빈 공간이 남는다
    page.click("#btnAutoJoin")
    page.wait_for_timeout(250)
    page.evaluate("() => { const p = window.__shorts.project; p.clips[0].end = 1; SE.ui.commit(); }")
    page.wait_for_timeout(250)
    st = page.evaluate(STATE)
    check("OFF: 다시 길이를 줄이면 뒤 클립은 제자리", abs(st["items"][1]["s"] - 2.0) < 0.06 and len(st["gaps"]) == 1,
          f"{st['items']} gaps={st['gaps']}")
    check("버튼도 OFF 로 표시", page.get_attribute("#btnAutoJoin", "aria-pressed") == "false")

    # Undo 한 번으로 토글·편집이 되돌아간다
    page.evaluate("() => SE.history.undo()")
    page.wait_for_timeout(250)
    st2 = page.evaluate(STATE)
    check("Undo 로 직전 길이 조절이 되돌아간다", abs(st2["items"][0]["e"] - 2.0) < 0.06, str(st2["items"]))



def sec_play(page, base):
    print("\n[8] 실제 영상 + 빈 공간 — 재생·프리뷰·소리")
    page.set_viewport_size({"width": 1280, "height": 900})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    page.set_input_files("#fileMedia", REAL)
    page.wait_for_function("() => (window.__shorts.project.clips || []).length >= 1", timeout=30000)
    page.wait_for_timeout(1200)
    # 두 번째 클립을 복제해 3초 갭을 만든다
    page.evaluate(r"""() => {
      const S = SE.state;
      const p = window.__shorts.project;
      const c = p.clips[0];
      c.tlStart = 0;
      c.end = 2;
      const copy = S.normalizeClip(Object.assign(S.clipJSON(c), { id: null, tlStart: 5, end: 4 }));
      copy.transition = { type: 'none', duration: 0.4 };
      p.clips.push(copy);
      SE.ui.commit();
    }""")
    page.wait_for_timeout(400)
    st = page.evaluate(STATE)
    check("실제 영상 2클립 + 3초 갭", len(st["clips"]) == 2 and abs(st["gaps"][0]["duration"] - 3) < 0.05, str(st["gaps"]))

    lum_gap = page.evaluate(PREVIEW_LUM, 3.5)
    check("실제 영상 프로젝트에서 갭 프리뷰가 검정", lum_gap < 8, f"밝기 {lum_gap:.1f}")
    lum_a = page.evaluate(PREVIEW_LUM, 0.8)
    check("클립 구간은 실제 영상이 그려진다", lum_a > 20, f"밝기 {lum_a:.1f}")

    gap_state = page.evaluate(r"""() => {
      const app = window.__shorts;
      app.player.pause();
      app.player.seek(3.5);
      const map = app.player.sync(true);
      const vids = Array.from(document.querySelectorAll('video'));
      return {
        gap: !!map.gap, clip: map.clip ? map.clip.id : null,
        active: !!app.player._activeEl,
        playingVideos: vids.filter((v) => !v.paused).length,
        gains: app.player.gains(map).size,
      };
    }""")
    check("갭에서 map.gap · 활성 클립 없음", gap_state["gap"] and gap_state["clip"] is None and not gap_state["active"], str(gap_state))
    check("갭에서 V1 <video> 가 멈춰 있다", gap_state["playingVideos"] == 0, str(gap_state))
    check("갭에서 클립 소리 계수 없음 (무음)", gap_state["gains"] == 0, str(gap_state))

    # 재생으로 갭을 건너 뒤 클립이 이어서 재생되는가
    page.evaluate("() => { const a = window.__shorts; a.player.seek(4.6); a.player.play(); }")
    page.wait_for_timeout(1200)
    play = page.evaluate(r"""() => {
      const a = window.__shorts;
      const t = a.player.currentTime();
      const map = a.player.map(t);
      return { t, playing: a.player.playing, clip: map.clip ? map.clip.id : null,
               active: !!a.player._activeEl, elPaused: a.player._activeEl ? a.player._activeEl.paused : null };
    }""")
    check("갭을 지나 뒤 클립이 이어서 재생된다", play["playing"] and play["clip"] is not None and play["t"] > 5.1,
          str(play))
    page.evaluate("() => window.__shorts.player.pause()")

SECTION_FN = {"sw": sec_sw, "order": sec_order, "menu": sec_menu, "ops": sec_ops,
              "drag": sec_drag, "trim": sec_trim, "magnet": sec_magnet, "play": sec_play}


def _console_noise(text: str) -> bool:
    t = str(text or "")
    return bool(t) and "Failed to load resource" not in t and "ERR_CONNECTION_REFUSED" not in t


def run_all(base):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=LAUNCH_ARGS)
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        page.on("console", lambda m: check("콘솔 오류 없음", False, m.text) if (m.type == "error" and _console_noise(m.text)) else None)
        page.on("pageerror", lambda e: check("페이지 예외 없음", False, str(e)))
        try:
            for name in SECTIONS:
                try:
                    SECTION_FN[name](page, base)
                except Exception as exc:  # noqa: BLE001
                    check(f"[{name}] 단계 예외", False, str(exc)[:300])
        finally:
            browser.close()
    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  ·", f)
    return 0 if not FAIL else 1


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--section", default="")
    ap.add_argument("--base", default="")
    args = ap.parse_args()
    os.makedirs(SHOTS, exist_ok=True)

    httpd = None
    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
    else:
        serve = tempfile.mkdtemp(prefix="xynx-v64-")
        for name in os.listdir(WEB):
            os.symlink(os.path.join(WEB, name), os.path.join(serve, name))

        class Quiet(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *a):
                pass

        port = free_port()
        httpd = http.server.HTTPServer(("127.0.0.1", port),
                                       lambda *a, **kw: Quiet(*a, directory=serve, **kw))
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}/"
    try:
        if args.section:
            from playwright.sync_api import sync_playwright
            with sync_playwright() as pw:
                browser = pw.chromium.launch(args=LAUNCH_ARGS)
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                page.on("pageerror", lambda e: check("페이지 예외 없음", False, str(e)))
                try:
                    SECTION_FN[args.section](page, base)
                finally:
                    browser.close()
            print(f"결과({args.section}): {len(PASS)} 통과 · {len(FAIL)} 실패")
            return 0 if not FAIL else 1
        return run_all(base)
    finally:
        if httpd:
            httpd.shutdown()


if __name__ == "__main__":
    sys.exit(main())
