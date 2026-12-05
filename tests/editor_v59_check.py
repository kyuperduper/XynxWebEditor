#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v59 검증 — 데스크톱(맥) 제보 4건 + 꼬리 검정 · 폴더째 열기 · 눈금자 고정 (실제 Chromium 실측)

사용자 제보(2026-12-05, 맥):
  1) 큰 화면인데 미리보기가 흐리다          → 프리뷰 백업 버퍼 최대 폭이 540px 로 묶여 있었다
  2) 로컬 FFmpeg 엔진을 켜 두어도 느린 외부 서버로 간다 → 데스크톱 auto 는 늘 로컬이 1순위여야 한다
  3) V2 트랙을 더하면 하단 도구바(.context-bar)가 화면 밖으로 잘린다
  4) 스페이스가 재생이 아니라 방금 누른 토글을 껐다 켠다 · 단축키가 먹통

검증 단계 (각 단계는 한 브라우저에서 이어서 실행)
  sw     서비스 워커 캐시 xynx-studio-shell-v59 · 콘솔 오류 0
  layout 1280×740 · 1440×840 — 16:9 클립 + V2·A2 트랙에서도 #contextBar 가 뷰포트 안에 완전히 보인다
         (bottom <= innerHeight, top >= 0, 높이 60) · 스크린샷 저장
  res    데스크톱 #preview 백업 버퍼가 540px 를 넘는다(출력 해상도·1280 상한 이하) · 모바일은 540 이하 유지
  keys   안전영역 체크박스·타임라인 줌 슬라이더·자석 버튼을 누른 직후 Space →
         그 컨트롤은 그대로, player.playing 만 전환 · V/C/S 단축키 동작
  tail   V1 2초 + A1 5초 — t=3.0 에 검정 배경 · V1 <video> 정지 · 내보내기 drawFrame 도 검정
  folder 「폴더째 열기」로 project.json + 같은 폴더 원본 자동 연결 · webkitdirectory 폴백
  sticky 세로 스크롤 뒤에도 .tl-ruler·.head.ruler-head 상단 고정 · ▼ 마커 · 모바일 중앙 헤드
  pwa    맥 「독에 추가」 웹앱처럼 standalone + screen.height 가 창보다 커도 --app-h 는 창 높이를 넘지 않는다

사용:
  python3 tests/editor_v59_check.py                    # 전체(로컬 서버)
  python3 tests/editor_v59_check.py --section layout   # 한 단계만
  python3 tests/editor_v59_check.py --base https://kyuperduper.github.io/XynxWebEditor/web/
필요: playwright(python) + chromium (LD_LIBRARY_PATH 가 필요할 수 있다)
환경변수: XYNX_CHROME
"""
from __future__ import annotations

import argparse
import http.server
import json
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
CHROME = os.environ.get("XYNX_CHROME", "")

SECTIONS = ["sw", "layout", "res", "keys", "tail", "folder", "sticky", "pwa"]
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
    page.wait_for_timeout(300)


PROBE = r"""() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect();
    return {top: +b.top.toFixed(1), bottom: +b.bottom.toFixed(1),
            height: +b.height.toFixed(1), width: +b.width.toFixed(1)}; };
  const cv = document.getElementById('preview');
  const app = window.__shorts;
  return {
    vw: innerWidth, vh: innerHeight,
    appH: getComputedStyle(document.documentElement).getPropertyValue('--app-h').trim(),
    bar: r(document.getElementById('contextBar')),
    dock: r(document.getElementById('dock')),
    wrap: r(document.getElementById('previewWrap')),
    stage: r(document.getElementById('stage')),
    canvasCss: r(cv), canvasPx: cv ? [cv.width, cv.height] : null,
    outW: app.project.output.width, outH: app.project.output.height,
    tracks: (app.project.tracks || []).map(t => t.name),
    playing: !!app.player.playing,
    snap: app.timeline ? !!app.timeline.snap : null,
    tool: app.timeline ? app.timeline.tool : null,
    safe: !!document.getElementById('safeZone').checked,
    zoom: document.getElementById('tlZoom') ? document.getElementById('tlZoom').value : null,
    focused: (document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || '',
  };
}"""


def state(page):
    return page.evaluate(PROBE)

SCROLL_TO = """() => { const s = document.getElementById('tlScroll'); s.scrollTop = 99999; return s.scrollTop; }"""
SCROLL_TOP = """() => { const s = document.getElementById('tlScroll'); s.scrollTop = 0; return s.scrollTop; }"""

MEASURE_SCROLL = """() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect();
    return { left: +b.left.toFixed(1), top: +b.top.toFixed(1), right: +b.right.toFixed(1),
             bottom: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; };
  const scroll = document.getElementById('tlScroll');
  const mark = document.getElementById('tlPhMark');
  const ph = document.querySelector('.tl-playhead');
  return {
    scrollTop: scroll.scrollTop,
    scroll: r(scroll),
    ruler: r(document.getElementById('tlRuler')),
    head: r(document.querySelector('.head.ruler-head')),
    mark: r(mark), markDisplay: mark ? getComputedStyle(mark).display : null,
    playhead: r(ph), playheadParent: ph && ph.parentElement ? ph.parentElement.className : '',
    rulerPos: getComputedStyle(document.getElementById('tlRuler')).position,
    laneVideo: r(document.querySelector('.lane-video')),
  };
}"""



# ── V1 2초 + A1 오디오 5초 (오디오만 남는 꼬리 3초)
BUILD_TAIL = r"""() => {
  const S = SE.state, app = window.__shorts;
  const item = (SE.library.list ? SE.library.list() : []).find(i => i && i.kind === 'video');
  const p = S.createProject();
  p.output = Object.assign({}, p.output, { width: 1920, height: 1080 });
  p.aspect = '16:9';
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: item ? item.id : 'none', name: 'clip.mp4',
    sourceDuration: 6, start: 0, end: 2, speed: 1, volume: 1, muted: true }));
  const tr = S.addTrack(p, 'audio');
  tr.items.push(S.normalizeAudioItem({ mediaId: item ? item.id : 'none', name: 'a', start: 0, duration: 5,
    trimStart: 0, trimEnd: 5, sourceDuration: 5, trackId: tr.id }, p));
  S.syncTracks(p);
  SE.ui.applyProject(p);
  return { clipEnd: S.timeline(p).total, total: S.duration(p) };
}"""

PROBE_TAIL = r"""() => {
  const app = window.__shorts, S = SE.state;
  const map = S.mapOutputTime(app.project, app.player.currentTime());
  const cv = document.getElementById('preview');
  const ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height;
  const sample = (x, y, n) => {
    const d = ctx.getImageData(Math.max(0, Math.min(w - n, x)), Math.max(0, Math.min(h - n, y)), n, n).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return s / (d.length / 4);
  };
  /* 가장 밝은 영역 중 하나에 가중치 — 한 점만 보면 자막·여백에 걸릴 수 있다 */
  const luma = Math.max(sample(w * 0.25, h * 0.25, 16), sample(w * 0.75, h * 0.25, 16),
                        sample(w * 0.25, h * 0.75, 16), sample(w * 0.75, h * 0.75, 16),
                        sample((w - 16) / 2, (h - 16) / 2, 16));
  const clip = app.project.clips[0];
  const el = clip ? app.player.getSource(clip) : null;
  return {
    t: +app.player.currentTime().toFixed(2), pastEnd: !!map.pastEnd,
    clip: map.clip ? map.clip.id : null, luma: +luma.toFixed(1),
    v1Paused: el ? !!el.paused : null, v1At: el ? +Number(el.currentTime || 0).toFixed(2) : null,
    playing: !!app.player.playing,
  };
}"""

# 내보내기(브라우저) 경로 — export.js 도 render-core.drawFrame 을 쓰므로 별도 캔버스에 같은 t 를 그려 본다
PROBE_EXPORT_FRAME = r"""() => {
  const app = window.__shorts, S = SE.state, R = SE.render;
  const clip = app.project.clips[0];
  const src = app.player.getSource(clip);
  const getSource = () => src;
  const cv = document.createElement('canvas');
  cv.width = 640; cv.height = 360;
  const ctx = cv.getContext('2d', { alpha: false });
  const measure = (t) => {
    R.drawFrame(ctx, app.project, t, { getSource, getPipSource: getSource });
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return +(s / (d.length / 4)).toFixed(1);
  };
  return { luma: measure(3.0), lumaAt1: measure(1.0) };
}"""

# ── 내보내기 시트 「폴더째 열기」 — showDirectoryPicker 대역
STUB_FOLDER = r"""async () => {
  const S = SE.state;
  const p = S.createProject();
  p.output = Object.assign({}, p.output, { width: 1920, height: 1080 });
  p.aspect = '16:9';
  p.clips.push(S.createClip({ id: 'f1', kind: 'video', mediaId: 'missing-media-1', name: 'clip.mp4',
    sourceDuration: 6, start: 0, end: 2, speed: 1 }));
  const json = JSON.stringify(S.toJSON(p));
  const res = await fetch('samples/sample-1.mp4');
  const blob = await res.blob();
  const projFile = new File([json], 'project.json', { type: 'application/json' });
  Object.defineProperty(projFile, 'webkitRelativePath', { value: 'myproj/project.json' });
  const mediaFile = new File([blob], 'clip.mp4', { type: 'video/mp4' });
  Object.defineProperty(mediaFile, 'webkitRelativePath', { value: 'myproj/clip.mp4' });
  window.__folderFiles = { projFile, mediaFile };
  window.showDirectoryPicker = async () => ({
    entries: async function* () {
      yield { kind: 'file', getFile: async () => projFile };
      yield { kind: 'file', getFile: async () => mediaFile };
    },
  });
}"""

FOLDER_RESULT = r"""() => {
  const app = window.__shorts;
  const lib = SE.library.get ? SE.library.get('missing-media-1') : null;
  return {
    tracks: (app.project.tracks || []).length,
    clipMedia: app.project.clips && app.project.clips[0] ? app.project.clips[0].mediaId : '',
    missing: SE.ui.relinkState().refs.length,
    library: !!lib,
    toast: Array.from(document.querySelectorAll('#toastWrap .toast')).map(n => n.textContent).join(' | '),
  };
}"""

STUB_FOLDER_FILES = r"""() => {
  if (!document.getElementById('btnOpenFolder')) return;
  document.getElementById('btnOpenFolder').click();
}"""

# webkitdirectory 폴백 — 입력이 만들어졌는지 + 같은 파일 목록으로 프로젝트가 열리는지
FALLBACK_RESULT = r"""async () => {
  const el = document.getElementById('fileFolderDir');
  const hasDir = !!(el && el.hasAttribute('webkitdirectory'));
  SE.library.items.delete('missing-media-1');   /* 다시 누락 상태로 되돌려 자동 연결을 확인한다 */
  const files = window.__folderFiles;
  const out = await SE.ui.openFilesAsProject([files.projFile, files.mediaFile]);
  return { webkitdirectory: hasDir, opened: out.opened, attached: out.attached, missing: out.missing,
           library: !!SE.library.get('missing-media-1') };
}"""


def add_desktop_project(page, serve_dir: str = "") -> None:
    """16:9 프로젝트 + 랜드스케이프 클립 — 사용자 맥 화면과 같은 조건."""
    page.set_input_files("#fileMedia", os.path.join(MED, "clip_landscape.mp4"))
    page.wait_for_timeout(1400)
    page.evaluate("() => { const b = document.querySelector('[data-aspect=\"16:9\"]'); if (b) b.click(); }")
    page.wait_for_timeout(600)


def add_track(page, kind: str) -> bool:
    before = page.evaluate("() => (window.__shorts.project.tracks || []).length")
    page.evaluate("() => document.getElementById('btnAddTrack').click()")
    page.wait_for_timeout(150)
    page.evaluate(f"() => document.querySelector('[data-track-add=\"{kind}\"]').click()")
    page.wait_for_timeout(600)
    after = page.evaluate("() => (window.__shorts.project.tracks || []).length")
    return after == before + 1


def bar_ok(st) -> bool:
    b = st["bar"]
    if not b:
        return False
    return b["top"] >= -0.5 and b["bottom"] <= st["vh"] + 0.5 and b["height"] >= 40


# ─────────────────────────────────────────────────────────────── 단계들
def sec_sw(page, base):
    print("\n[1] 배포 버전 · 콘솔")
    names = page.evaluate("""async () => { try { return await caches.keys(); } catch (e) { return []; } }""")
    if not any("v59" in n for n in names):
        # 첫 방문이면 서비스 워커 설치가 아직 — 한 번 더 열어 캐시를 만든 뒤 확인한다
        page.reload(wait_until="load")
        wait_ready(page)
        page.wait_for_timeout(1200)
        names = page.evaluate("""async () => { try { return await caches.keys(); } catch (e) { return []; } }""")
    # 이 검사는 v59 동작을 보는 것이므로 셸 캐시는 v59 이상이면 통과한다
    import re as _re59
    _v59 = max([int(m.group(1)) for m in (_re59.search(r"xynx-studio-shell-v(\d+)", n) for n in names) if m] or [0])
    check("서비스 워커 캐시 xynx-studio-shell-v59 이상", _v59 >= 59, f"{names}")
    errors = page.evaluate("() => (window.__errors || []).slice(0, 3)")
    check("콘솔 오류 0", not errors, f"{errors}")


def sec_layout(page, base):
    print("\n[2] 데스크톱 레이아웃 — V2·A2 트랙에서도 하단 도구바가 뷰포트 안에")
    os.makedirs(SHOTS, exist_ok=True)
    for (w, h) in [(1280, 740), (1440, 840)]:
        page.set_viewport_size({"width": w, "height": h})
        page.evaluate("() => window.dispatchEvent(new Event('resize'))")
        page.wait_for_timeout(300)
        # 트랙은 한 번만 추가하고 뷰포트만 바꿔 가며 본다
        have = page.evaluate("() => (window.__shorts.project.tracks || []).length")
        if have < 6:
            check(f"{w}×{h} V2 트랙 추가", add_track(page, "video"))
            check(f"{w}×{h} A2 트랙 추가", add_track(page, "audio"))
        page.wait_for_timeout(400)
        st = state(page)
        names = " ".join(st["tracks"])
        check(f"{w}×{h} V2·A2 트랙이 있다", "V2" in names and "A2" in names, names)
        check(f"{w}×{h} #contextBar 가 완전히 보인다 (bottom ≤ innerHeight)",
              bar_ok(st), f"bar={st['bar']} vh={st['vh']}")
        check(f"{w}×{h} 타임라인 독도 뷰포트 안", st["dock"] and st["dock"]["bottom"] <= st["vh"] + 0.5,
              f"dock={st['dock']} vh={st['vh']}")
        check(f"{w}×{h} 미리보기가 0 보다 크다", st["wrap"] and st["wrap"]["height"] > 80,
              f"wrap={st['wrap']}")
        shot = os.path.join(SHOTS, f"59-desktop-{w}x{h}-v2a2.png")
        page.screenshot(path=shot)
        check(f"{w}×{h} 스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)
    # 창이 낮아도(맥 웹앱 창 635px) 도구바는 남는다
    page.set_viewport_size({"width": 1280, "height": 635})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(400)
    st = state(page)
    check("1280×635 — 낮은 창에서도 #contextBar 가 보인다", bar_ok(st),
          f"bar={st['bar']} vh={st['vh']}")
    check("1280×635 — 독이 상한에 걸려 타임라인이 스크롤된다",
          st["dock"] and st["dock"]["height"] < st["vh"] * 0.55, f"dock={st['dock']}")


def sec_res(page, base):
    print("\n[3] 프리뷰 해상도 — 데스크톱은 540px 를 넘는다")
    page.set_viewport_size({"width": 1440, "height": 840})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(500)
    st = state(page)
    w, h = st["canvasPx"]
    check("데스크톱 #preview 백업 버퍼 폭 > 540", w > 540, f"{w}×{h}")
    check("출력 해상도를 넘지 않는다", w <= st["outW"] and h <= st["outH"], f"{w} vs outW={st['outW']}")
    check("상한 1280 이하", w <= 1280, f"{w}")
    check("화면에 보이는 크기와 같거나 크다(흐릿하지 않다)",
          w >= int(st["canvasCss"]["width"]) - 2, f"px={w} css={st['canvasCss']['width']}")
    # 모바일 — UA 까지 아이폰인 별도 컨텍스트에서 540 상한 유지
    iPhone = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
              "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")
    ctx2 = page.context.browser.new_context(viewport={"width": 390, "height": 844},
                                            device_scale_factor=3, user_agent=iPhone,
                                            has_touch=True, is_mobile=True)
    mp = ctx2.new_page()
    mp.goto(base + "?new=1", wait_until="load")
    wait_ready(mp)
    add_desktop_project(mp)
    stm = state(mp)
    check("모바일 #preview 백업 버퍼는 540 이하", stm["canvasPx"][0] <= 540, f"{stm['canvasPx']}")
    check("모바일에서도 #contextBar 가 보인다", bar_ok(stm), f"bar={stm['bar']} vh={stm['vh']}")
    ctx2.close()


def sec_keys(page, base):
    print("\n[4] 단축키 — 체크박스·슬라이더·버튼 포커스 뒤에도 Space 는 재생")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(300)
    page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")
    page.wait_for_timeout(200)

    # ① 안전영역 체크박스 — 클릭하면 포커스를 돌려주고(change → blur), 그 뒤 Space 는 재생이다
    before = state(page)
    page.click("#safeZone")
    page.wait_for_timeout(150)
    clicked = state(page)
    check("안전영역 체크박스 클릭으로 값이 바뀐다", clicked["safe"] != before["safe"], f"{before['safe']} → {clicked['safe']}")
    page.keyboard.press("Space")
    page.wait_for_timeout(350)
    after = state(page)
    check("체크박스 클릭 직후 Space → 재생 시작", after["playing"] is True and before["playing"] is False,
          f"before={before['playing']} after={after['playing']}")
    check("Space 로 체크박스가 바뀌지 않는다", after["safe"] == clicked["safe"],
          f"clicked={clicked['safe']} after={after['safe']}")
    page.keyboard.press("Space")
    page.wait_for_timeout(350)
    check("Space 한 번 더 → 일시정지", state(page)["playing"] is False)

    # ①-b 포커스가 체크박스에 남아 있는 상태(키보드 탭)에서도 같다
    page.focus("#safeZone")
    page.wait_for_timeout(120)
    focus_st = state(page)
    check("체크박스에 포커스가 남아 있다", focus_st["focused"] == "safeZone", focus_st["focused"])
    page.keyboard.press("Space")
    page.wait_for_timeout(350)
    st = state(page)
    check("포커스가 남은 체크박스에서 Space → 재생", st["playing"] is True, f"playing={st['playing']}")
    check("포커스가 남아도 Space 로 체크박스가 바뀌지 않는다", st["safe"] == focus_st["safe"],
          f"{focus_st['safe']} → {st['safe']}")
    page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")

    # ② 자석 버튼
    snap_before = state(page)["snap"]
    page.click("#btnSnap")
    page.wait_for_timeout(150)
    snap_clicked = state(page)["snap"]
    check("자석 버튼 클릭으로 스냅이 바뀐다", snap_clicked != snap_before, f"{snap_before} → {snap_clicked}")
    page.keyboard.press("Space")
    page.wait_for_timeout(350)
    st = state(page)
    check("자석 버튼 클릭 직후 Space → 재생", st["playing"] is True, f"playing={st['playing']}")
    check("Space 로 자석이 다시 바뀌지 않는다", st["snap"] == snap_clicked, f"{snap_clicked} → {st['snap']}")
    page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")

    # ③ 타임라인 줌 슬라이더 — 클릭으로 정해진 값이 Space 로 또 바뀌면 안 된다
    page.click("#tlZoom")
    page.wait_for_timeout(150)
    zoom_clicked = state(page)["zoom"]
    page.keyboard.press("Space")
    page.wait_for_timeout(350)
    st = state(page)
    check("줌 슬라이더 클릭 직후 Space → 재생", st["playing"] is True, f"playing={st['playing']}")
    check("Space 로 줌 값이 바뀌지 않는다", st["zoom"] == zoom_clicked, f"{zoom_clicked} → {st['zoom']}")
    page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")

    # ④ 도구·스냅 단축키
    page.keyboard.press("c")
    page.wait_for_timeout(150)
    check("C → 자르기 도구", state(page)["tool"] == "razor", state(page)["tool"])
    page.keyboard.press("v")
    page.wait_for_timeout(150)
    check("V → 선택 도구", state(page)["tool"] == "select", state(page)["tool"])
    snap0 = state(page)["snap"]
    page.keyboard.press("s")
    page.wait_for_timeout(150)
    check("S → 자석 토글", state(page)["snap"] != snap0, f"{snap0} → {state(page)['snap']}")
    page.keyboard.press("s")
    page.wait_for_timeout(150)

    # ⑤ 글자 입력칸에서는 단축키가 막힌다 (기존 동작 유지)
    page.evaluate("""() => { const i = document.createElement('input'); i.type = 'text'; i.id = 'v59ProbeText';
      document.body.appendChild(i); i.focus(); }""")
    page.keyboard.type("s")
    page.wait_for_timeout(120)
    st = state(page)
    check("글자 입력칸에서는 S 가 타이핑으로 남는다", st["focused"] == "v59ProbeText",
          f"focused={st['focused']}")
    page.evaluate("() => { const i = document.getElementById('v59ProbeText'); if (i) i.remove(); }")


def sec_tail(page, base):
    print("\n[5] V1 이 끝나고 오디오만 남은 구간 — 마지막 프레임 반복 대신 검정")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(200)
    built = page.evaluate(BUILD_TAIL)
    check("V1 2초 + A1 오디오 5초 프로젝트", built.get("clipEnd") == 2 and built.get("total") == 5, f"{built}")
    page.wait_for_timeout(300)
    # 안전영역 가이드(기본 켜짐)는 화면 가장자리에 선·글자를 그린다 — 배경색만 재도록 잠시 끈다
    page.evaluate("""() => { const c = document.getElementById('safeZone');
      if (c && c.checked) { c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); } }""")
    page.wait_for_timeout(200)

    # ① V1 구간 — 프레임이 그려지고 <video> 가 그 시각에 있다
    page.evaluate("() => window.__shorts.player.seek(1.0)")
    page.wait_for_timeout(500)
    st = page.evaluate(PROBE_TAIL)
    check("t=1.0 — pastEnd 아님 · 마지막 클립이 c1", st["pastEnd"] is False and st["clip"] == "c1", f"{st}")
    check("t=1.0 — 화면이 검정이 아니다(클립이 그려진다)", st["luma"] > 8, f"luma={st['luma']}")

    # ② V1 이 끝난 뒤 — 검은 배경 + V1 <video> 정지
    page.evaluate("() => window.__shorts.player.seek(3.0)")
    page.wait_for_timeout(500)
    st = page.evaluate(PROBE_TAIL)
    check("t=3.0 — pastEnd", st["pastEnd"] is True, f"{st}")
    check("t=3.0 — 프리뷰가 검정 (마지막 프레임이 남지 않는다)", st["luma"] <= 2, f"luma={st['luma']}")
    check("t=3.0 — V1 <video> 가 멈춰 있다", st["v1Paused"] is True, f"paused={st['v1Paused']}")
    # 내보내기(브라우저) 경로도 같은 drawFrame — 별도 캔버스에 t=3.0 을 그려 확인
    ex = page.evaluate(PROBE_EXPORT_FRAME)
    check("내보내기 drawFrame(t=3.0) 도 검정", ex["luma"] <= 2, f"luma={ex['luma']}")
    check("내보내기 drawFrame(t=1.0) 은 클립이 그려진다", ex["lumaAt1"] > 8, f"luma={ex['lumaAt1']}")

    # ③ 재생으로 넘어가도 V1 이 되감기며 반복되지 않는다
    page.evaluate("() => { const p = window.__shorts.player; p.seek(2.6); }")
    page.wait_for_timeout(200)
    page.evaluate("() => window.__shorts.player.play()")
    page.wait_for_timeout(1400)
    st = page.evaluate(PROBE_TAIL)
    page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")
    check("재생으로 V1 끝을 넘겨도 pastEnd · 화면 검정", st["pastEnd"] is True and st["luma"] <= 2, f"{st}")
    check("재생 중에도 V1 <video> 가 멈춰 있다", st["v1Paused"] is True, f"paused={st['v1Paused']}")


def sec_folder(page, base):
    print("\n[6] 내보내기 시트 「폴더째 열기」")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(200)
    page.click("#btnExport")
    page.wait_for_timeout(500)
    check("내보내기 시트에 「폴더째 열기」 버튼이 보인다", page.is_visible("#btnOpenFolder"), "")
    # showDirectoryPicker 를 폴더 핸들 대역으로 바꿔 실제 폴더 열기 경로를 태운다
    page.evaluate(STUB_FOLDER)
    page.click("#btnOpenFolder")
    page.wait_for_timeout(2500)
    res = page.evaluate(FOLDER_RESULT)
    check("폴더에서 project.json 을 열었다", res.get("tracks", 0) >= 1 and res.get("clipMedia") == "missing-media-1",
          f"{res}")
    check("같은 폴더 원본이 자동으로 연결됐다 (누락 0)", res.get("missing") == 0, f"missing={res.get('missing')}")
    check("연결된 원본이 라이브러리에 있다", res.get("library") is True, f"{res}")
    check("자동 연결 안내 토스트", "자동으로 연결" in str(res.get("toast", "")) or "모두 연결" in str(res.get("toast", "")),
          str(res.get("toast", ""))[:120])
    # showDirectoryPicker 가 없는 브라우저 — webkitdirectory 폴백 입력이 생기고, 그 파일들로 열린다
    page.evaluate("() => { try { window.showDirectoryPicker = undefined; } catch (e) { /* ignore */ } }")
    still = page.evaluate("() => typeof window.showDirectoryPicker")
    check("showDirectoryPicker 가 없는 브라우저를 재현했다", still == "undefined", still)
    if not page.is_visible("#btnOpenFolder"):
        page.click("#btnExport")
        page.wait_for_timeout(400)
    # 폴더 선택 입력은 change/cancel 즉시 사라진다 — 만들어진 순간을 MutationObserver 로 잡는다
    page.evaluate("""() => {
      window.__sawFolderInput = null;
      const mo = new MutationObserver((recs) => {
        for (const r of recs) for (const n of r.addedNodes) {
          if (n && n.id === 'fileFolderDir') {
            window.__sawFolderInput = { webkitdirectory: n.hasAttribute('webkitdirectory'), multiple: n.multiple };
          }
        }
      });
      mo.observe(document.body, { childList: true });
      window.__folderMo = mo;
    }""")
    chooser_hit = []
    page.once("filechooser", lambda fc: chooser_hit.append(True))
    page.click("#btnOpenFolder")
    page.wait_for_timeout(600)
    seen = page.evaluate("() => { if (window.__folderMo) window.__folderMo.disconnect(); return window.__sawFolderInput; }")
    check("폴더 선택 입력(webkitdirectory) 폴백이 만들어진다", bool(seen and seen.get("webkitdirectory")),
          f"{seen} chooser={bool(chooser_hit)}")
    fb = page.evaluate(FALLBACK_RESULT)
    check("webkitdirectory 파일 목록으로도 프로젝트가 열리고 원본이 자동 연결된다",
          fb.get("opened") == 1 and fb.get("attached") == 1 and fb.get("missing") == 0
          and fb.get("library") is True, f"{fb}")


def sec_sticky(page, base):
    print("\n[7] 세로 스크롤해도 눈금자·플레이헤드 손잡이가 상단에 남는다")
    page.set_viewport_size({"width": 1280, "height": 740})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(300)
    # 세로 스크롤이 생길 만큼 트랙을 늘린다
    while True:
        n = page.evaluate("() => (window.__shorts.project.tracks || []).length")
        if n >= 9:
            break
        kind = ("video", "audio", "video", "audio", "subtitle")[n - 4 if n >= 4 else 0]
        if not add_track(page, kind):
            break
    page.evaluate("() => { if (window.__shorts.timeline) window.__shorts.timeline.render(); }")
    page.evaluate("() => window.__shorts.player.seek(1.0)")
    page.wait_for_timeout(400)
    page.evaluate(SCROLL_TOP)
    page.wait_for_timeout(250)
    base = page.evaluate(MEASURE_SCROLL)
    check("눈금자와 같은 높이로 레인이 밀리지 않았다 (첫 레인은 눈금자 아래)",
          base["laneVideo"] and base["ruler"] and base["laneVideo"]["top"] >= base["ruler"]["bottom"] - 2,
          f"ruler.bottom={base['ruler'] and base['ruler']['bottom']} lane.top={base['laneVideo'] and base['laneVideo']['top']}")
    top = page.evaluate(SCROLL_TO)
    page.wait_for_timeout(350)
    st = page.evaluate(MEASURE_SCROLL)
    check("타임라인이 세로로 스크롤됐다", top > 40 and st["scrollTop"] == top, f"scrollTop={st['scrollTop']}")
    check("눈금자가 sticky 로 상단에 붙는다", st["rulerPos"] == "sticky", st["rulerPos"])
    check("스크롤 뒤에도 .tl-ruler 가 스크롤 창 상단에 있다",
          st["ruler"] and abs(st["ruler"]["top"] - st["scroll"]["top"]) <= 1.5,
          f"ruler.top={st['ruler'] and st['ruler']['top']} scroll.top={st['scroll']['top']}")
    check("스크롤 뒤에도 트랙 헤더 눈금자(.head.ruler-head)가 상단에 있다",
          st["head"] and abs(st["head"]["top"] - st["scroll"]["top"]) <= 1.5,
          f"head.top={st['head'] and st['head']['top']}")
    check("플레이헤드 ▼ 손잡이가 눈금자 위에 보인다", bool(st["mark"]) and st["markDisplay"] != "none"
          and st["scroll"]["top"] - 1 <= st["mark"]["top"] <= st["scroll"]["top"] + st["ruler"]["h"],
          f"mark={st['mark']}")
    check("플레이헤드 선과 ▼ 가 같은 x", st["mark"] and st["playhead"]
          and abs((st["mark"]["left"] + st["mark"]["w"] / 2) - (st["playhead"]["left"] + st["playhead"]["w"] / 2)) <= 2,
          f"mark.x={st['mark'] and st['mark']['left']} ph.x={st['playhead'] and st['playhead']['left']}")
    check("플레이헤드 선이 스크롤 창 위쪽까지 이어진다",
          st["playhead"] and st["playhead"]["top"] <= st["scroll"]["top"] + 2,
          f"ph.top={st['playhead'] and st['playhead']['top']}")
    page.screenshot(path=os.path.join(SHOTS, "59-sticky-ruler-scrolled.png"))

    # 모바일 — 중앙 고정 플레이헤드와 충돌하지 않는다
    page.set_viewport_size({"width": 390, "height": 844})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(500)
    page.evaluate("() => { if (window.__shorts.timeline) window.__shorts.timeline.render(); }")
    page.evaluate(SCROLL_TO)
    page.wait_for_timeout(400)
    st = page.evaluate(MEASURE_SCROLL)
    check("모바일에서도 눈금자가 상단에 붙는다",
          st["ruler"] and abs(st["ruler"]["top"] - st["scroll"]["top"]) <= 1.5,
          f"ruler.top={st['ruler'] and st['ruler']['top']} scroll.top={st['scroll']['top']}")
    check("모바일 중앙 플레이헤드가 .dock-body 에 고정돼 있다", "dock-body" in str(st["playheadParent"]),
          str(st["playheadParent"]))
    check("모바일에서는 눈금자 위 ▼ 를 따로 그리지 않는다", st["markDisplay"] == "none", str(st["markDisplay"]))
    page.screenshot(path=os.path.join(SHOTS, "59-sticky-mobile.png"))


def sec_pwa(page, base):
    print("\n[8] 앱 높이 — standalone 이어도 창 높이를 넘지 않는다 (맥 「독에 추가」 웹앱)")
    page.set_viewport_size({"width": 1280, "height": 635})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(300)
    st = page.evaluate("""() => ({ appH: getComputedStyle(document.documentElement)
      .getPropertyValue('--app-h').trim(), vh: innerHeight,
      bodyH: document.body.getBoundingClientRect().height })""")
    check("--app-h 가 창 높이를 따라간다", st["appH"] == f"{st['vh']}px" and st["bodyH"] <= st["vh"] + 0.5, f"{st}")

    b = page.context.browser
    # 맥 웹앱 재현: standalone + 화면 높이(900)가 창(800)보다 조금 큼 → 예전에는 900 으로 부풀려 하단 툴바가 잘렸다
    def make(init, w, h):
        c = b.new_context(viewport={"width": w, "height": h})
        c.add_init_script(init)
        p2 = c.new_page()
        p2.goto(base + "?new=1", wait_until="load")
        wait_ready(p2)
        return c, p2

    INIT = """
      try { Object.defineProperty(window.navigator, 'maxTouchPoints', { value: %d, configurable: true }); } catch (e) {}
      try { Object.defineProperty(window.screen, 'height', { value: 900, configurable: true }); } catch (e) {}
      const __mm = window.matchMedia.bind(window);
      window.matchMedia = (q) => /standalone/.test(String(q))
        ? { matches: true, media: String(q), onchange: null, addEventListener() {}, removeEventListener() {},
            addListener() {}, removeListener() {}, dispatchEvent() { return false; } }
        : __mm(q);
    """
    ctx1, p1 = make(INIT % 0, 1280, 800)
    st1 = p1.evaluate("""() => ({ appH: getComputedStyle(document.documentElement)
      .getPropertyValue('--app-h').trim(), vh: innerHeight,
      bar: (() => { const r = document.getElementById('contextBar').getBoundingClientRect();
        return { top: +r.top.toFixed(1), bottom: +r.bottom.toFixed(1) }; })() })""")
    check("맥 웹앱(비터치) — screen.height 로 부풀리지 않는다", st1["appH"] == f"{st1['vh']}px", f"{st1}")
    check("맥 웹앱 — 하단 #contextBar 가 창 안에 있다", st1["bar"]["bottom"] <= st1["vh"] + 0.5, f"{st1['bar']}")
    ctx1.close()

    # 터치 기기(PWA)는 기존 동작 유지 — 화면 높이로 보정한다
    ctx2, p2 = make(INIT % 5, 1280, 800)
    st2 = p2.evaluate("""() => ({ appH: getComputedStyle(document.documentElement)
      .getPropertyValue('--app-h').trim(), vh: innerHeight })""")
    check("터치 PWA 는 화면 높이 보정을 그대로 쓴다", st2["appH"] == "900px", f"{st2}")
    ctx2.close()


SECTION_FN = {"sw": sec_sw, "layout": sec_layout, "res": sec_res, "keys": sec_keys,
              "tail": sec_tail, "folder": sec_folder, "sticky": sec_sticky, "pwa": sec_pwa}


def run_one(section: str, base: str, serve_dir: str) -> int:
    from playwright.sync_api import sync_playwright
    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {"args": ["--autoplay-policy=no-user-gesture-required", "--mute-audio"]}
        if CHROME:
            kw["executable_path"] = CHROME
        browser = pw.chromium.launch(**kw)
        ctx = browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=2)
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        page.add_init_script("window.__errors = []; window.addEventListener('error', e => window.__errors.push(String(e.message)));")
        page.goto(base + "?new=1", wait_until="load")
        wait_ready(page)
        add_desktop_project(page, serve_dir)
        errors.clear()
        for name in SECTIONS:
            if name != section:
                continue
            errors.clear()
            SECTION_FN[name](page, base)
            real = [e for e in errors
                    if "ERR_CONNECTION" not in e and "404" not in e and "no supported sources" not in e]
            check(f"콘솔 오류 0 ({name})", not real, f"{real[:3]}")
        try:
            browser.close()
        except Exception:
            pass
    print(f"결과({section}): {len(PASS)} 통과 · {len(FAIL)} 실패")
    return 0 if not FAIL else 1


def run_all(base: str, serve_dir: str) -> int:
    code = 0
    for name in SECTIONS:
        cmd = [sys.executable, os.path.abspath(__file__), "--section", name]
        if base.startswith("http"):
            cmd += ["--base", base, "--serve-dir", serve_dir]
        print(f"\n===== {name} =====", flush=True)
        res = __import__("subprocess").run(cmd, cwd=ROOT)
        code = code or res.returncode
    return code


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--section", default="", help="한 단계만: " + ", ".join(SECTIONS))
    ap.add_argument("--base", default="", help="배포된 주소로 검사")
    ap.add_argument("--serve-dir", default="", help=argparse.SUPPRESS)
    args = ap.parse_args()

    httpd = None
    serve_dir = args.serve_dir
    if args.base:
        base = args.base if args.base.endswith("/") else args.base + "/"
        if not serve_dir:
            serve_dir = tempfile.mkdtemp(prefix="xynx-v59-")
            shutil.copyfile(os.path.join(MED, "clip_landscape.mp4"), os.path.join(serve_dir, "clip.mp4"))
    else:
        serve_dir = tempfile.mkdtemp(prefix="xynx-v59-")
        for name in os.listdir(WEB):
            os.symlink(os.path.join(WEB, name), os.path.join(serve_dir, name))
        shutil.copyfile(os.path.join(MED, "clip_landscape.mp4"), os.path.join(serve_dir, "clip.mp4"))
        port = free_port()

        class Quiet(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *a):
                pass

        handler = lambda *a, **kw: Quiet(*a, directory=serve_dir, **kw)  # noqa: E731
        httpd = http.server.HTTPServer(("127.0.0.1", port), handler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}/"

    try:
        if args.section:
            return run_one(args.section, base, serve_dir)
        return run_all(base, serve_dir)
    finally:
        if httpd is not None:
            httpd.shutdown()
        if not args.serve_dir and serve_dir and not args.base:
            shutil.rmtree(serve_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
