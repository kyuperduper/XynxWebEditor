#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v60 검증 — 데스크톱(맥) 제보 2건: 오디오 선택 전환 · Cmd+S (실제 Chromium 실측)

사용자 제보(2026-12-05, 맥):
  1) "오디오 하나를 선택해서 페이드 아웃하고 다른 오디오 클립을 선택하는데 선택이 안돼"
     → 두 가지가 겹쳐 있었다.
       · timeline.js `_onUp()` 이 '움직이지 않은 클릭'에서 clip·layer 만 render() 를 불렀다.
         오디오·자막·효과음·BGM·PIP 은 app.selection 만 바뀌고 이전 블록의 .sel 이 그대로 남아
         다른 오디오 B 를 눌러도 A 가 선택된 것처럼 보였다(그리고 .sel 이 없으니 두 번째 클릭도
         '이미 선택된 블록'으로 인식되지 않아 시트도 열리지 않았다).
       · 데스크톱에서 오디오 시트는 오른쪽 사이드 패널인데 `.sheet-backdrop` 이 화면 전체를 덮고
         클릭을 삼켰다 → 시트를 연 채 타임라인의 B 를 누르면 '시트만 닫히고' 선택은 그대로.
       수정: 클릭만 한 모든 종류를 다시 그리고, 오디오 클립 시트는 데스크톱에서 뒤쪽 타임라인을
         가리지 않는 인스펙터 패널(`.sheet-layer.inspector`)이 되어 시트를 연 채 다른 클립을 고르면
         선택과 시트 내용이 함께 그 클립으로 옮겨 간다.
  2) "단축키로 cmd + s 누르니까 html을 저장하려고하네"
     → shortcuts.js `resolveAction()` 에 mod+S 매핑이 없어 preventDefault 가 걸리지 않았다.
       수정: Ctrl/Cmd+S = 프로젝트 저장(기기 IndexedDB 즉시 저장 + 토스트). 입력칸 포커스 중에도
       액션을 돌려 브라우저의 '페이지 저장' 창을 어디서든 막는다.

검증 단계 (각 단계는 한 브라우저에서 이어서 실행)
  sw      서비스 워커 캐시 xynx-studio-shell-v60 · 콘솔 오류 0
  audio   데스크톱 1280×800 · 오디오 A 클릭 → .sel 이동 · A 재클릭 → 시트 열림 ·
          페이드 아웃 2.0초 입력 → 타임라인 페이드 슬로프 · 시트를 연 채 B 클릭 →
          선택·.sel·시트 내용이 모두 B 로 · B 재클릭 → 시트가 A 로 되돌아가지 않는다
          · 백드롭이 B 클릭을 가로채지 않는다(elementFromPoint)
  cmds    자동 저장(디바운스)을 잠시 막아 두고 페이드 아웃 2.5초 편집 → 저장소에는 아직 옛 값
          → Cmd+S → 기본 동작 차단(defaultPrevented) · '저장했습니다' 토스트 · 저장소에 2.5초 기록
          → 입력칸 포커스에서도 · Ctrl+S 도 · 새로고침 후 복원된 프로젝트에 2.5초 ·
          '?' 도움말에 Ctrl+S 표기
  mobile  폰(390×844, 터치) — 오디오 시트는 종전처럼 모달: 시트를 연 채 B 를 톡하면 시트만 닫히고
          (선택 유지), 한 번 더 톡하면 B 로 선택이 옮겨 간다

사용:
  python3 tests/editor_v60_check.py                    # 전체(로컬 서버)
  python3 tests/editor_v60_check.py --section audio    # 한 단계만
  python3 tests/editor_v60_check.py --base https://kyuperduper.github.io/XynxWebEditor/web/
필요: playwright(python) + chromium (LD_LIBRARY_PATH 가 필요할 수 있다)
환경변수: XYNX_CHROME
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
CHROME = os.environ.get("XYNX_CHROME", "")

SECTIONS = ["sw", "audio", "cmds", "scroll", "rotate", "mobile"]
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


# ── 오디오 클립 2개(A: 0~4초, B: 5~8초) — 자유 오디오 트랙(A2) 승격 없이 새 오디오 트랙
BUILD_AUDIO = r"""async () => {
  const S = SE.state;
  const p = S.createProject();
  p.output = Object.assign({}, p.output, { width: 1920, height: 1080 });
  p.aspect = '16:9';
  /* 테스트 오디오는 브라우저에서 만든다 — 로컬 서버·라이브 주소 어디서든 같은 파일이 필요 없게 */
  const makeWav = (seconds) => {
    const rate = 8000, n = Math.round(rate * seconds);
    const buf = new ArrayBuffer(44 + n * 2);
    const dv = new DataView(buf);
    const str = (off, t) => { for (let i = 0; i < t.length; i++) dv.setUint8(off + i, t.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.round(Math.sin(i / rate * 440 * 2 * Math.PI) * 8000), true);
    return new Blob([buf], { type: 'audio/wav' });
  };
  const blob = makeWav(6);
  const libs = [];
  for (const name of ['a1.wav', 'b1.wav']) {
    libs.push(await SE.library.add(new File([blob], name, { type: 'audio/wav' })));
  }
  const tr = S.addTrack(p, 'audio');
  libs.forEach((it, i) => {
    tr.items.push(S.normalizeAudioItem({
      mediaId: it.id, name: 'audio-' + (i + 1),
      start: i ? 5 : 0, duration: i ? 3 : 4,
      trimStart: 0, trimEnd: i ? 3 : 4,
      sourceDuration: it.duration || 6, trackId: tr.id,
    }, p));
  });
  S.syncTracks(p);
  SE.ui.applyProject(p);
  return tr.items.map(it => ({ id: it.id, name: it.name, start: it.start, dur: it.duration }));
}"""

# 지금 화면 상태 — 선택·시트·블록(.sel/좌표)·페이드 슬로프·백드롭 통과 여부
PROBE = r"""() => {
  const app = window.__shorts;
  const center = (el) => { const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height,
             l: r.left, t: r.top, r: r.right, b: r.bottom }; };
  const blocks = Array.from(document.querySelectorAll('.aitem-block')).map(b => ({
    id: b.dataset.id, sel: b.classList.contains('sel'),
    name: (b.querySelector('.a-name, .blk-name, b, span') || {}).textContent || '',
    box: center(b), slopes: b.querySelectorAll('.fade-slope').length,
    slopeOut: b.querySelectorAll('.fade-slope.out').length,
  }));
  const sheetEl = document.getElementById('sheet');
  const layer = document.getElementById('sheetLayer');
  const bd = document.getElementById('sheetBackdrop');
  const shown = sheetEl && getComputedStyle(sheetEl).display !== 'none' ? center(sheetEl) : null;
  const items = [];
  for (const t of (app.project.tracks || [])) for (const it of (t.items || [])) {
    items.push({ id: it.id, name: it.name, start: it.start, fadeOut: it.fadeOut, fadeIn: it.fadeIn });
  }
  return {
    sel: app.selection,
    sheet: app.sheet ? { kind: app.sheet.kind, id: app.sheet.id } : null,
    sheetHidden: layer.hidden,
    sheetInspector: layer.classList.contains('inspector'),
    title: (document.getElementById('sheetTitle') || {}).textContent || '',
    note: (document.querySelector('#sheetBody .sheet-note') || {}).textContent || '',
    backdropPE: bd ? getComputedStyle(bd).pointerEvents : null,
    layerPE: layer ? getComputedStyle(layer).pointerEvents : null,
    sheetBox: shown,
    blocks, items,
    docW: innerWidth, docH: innerHeight,
  };
}"""

HIT = r"""(pt) => {
  const el = document.elementFromPoint(pt.x, pt.y);
  const blk = el && el.closest ? el.closest('[data-block]') : null;
  return { tag: el ? el.tagName : '', cls: el ? String(el.className || '') : '',
           blockId: blk ? blk.dataset.id : '', block: blk ? blk.dataset.block : '' };
}"""

# 시트의 숫자 입력 → change (사용자가 값을 바꾼 것과 같은 경로)
SET_FADE = r"""([inputId, value]) => {
  const el = document.getElementById(inputId);
  if (!el) return false;
  el.focus();
  el.value = String(value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}"""

# 저장소에 실제로 적힌 project.json (지금 열어 둔 프로젝트 레코드)
STORED = r"""async () => {
  const open = () => new Promise((res, rej) => {
    const r = indexedDB.open('xynx_studio_db');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const db = await open();
  const get = (store, key) => new Promise((res, rej) => {
    const t = db.transaction(store, 'readonly');
    const r = t.objectStore(store).get(key);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const active = await get('state', 'activeProjectId');
  const pid = active && active.id;
  const rec = pid ? await get('projects', pid) : null;
  let proj = null;
  try {
    proj = rec && rec.project
      ? (typeof rec.project === 'string' ? JSON.parse(rec.project) : rec.project)
      : null;
  } catch (e) { proj = null; }
  const items = [];
  for (const t of ((proj && proj.tracks) || [])) for (const it of (t.items || [])) {
    items.push({ id: it.id, name: it.name, start: it.start, fadeOut: it.fadeOut });
  }
  return { pid, rev: rec ? rec.rev : null, savedAt: rec ? rec.savedAt : null, items,
           name: rec ? rec.name : null };
}"""

# 자동 저장(디바운스) 잠시 막기 / 되돌리기 — Cmd+S 만이 저장할 수 있게 해서 경로를 분리한다
BLOCK_AUTOSAVE = r"""() => {
  if (window.__autoSaveOrig) return false;
  window.__autoSaveOrig = SE.storage.saveProjectSoon;
  SE.storage.saveProjectSoon = () => {};
  return true;
}"""
RESTORE_AUTOSAVE = r"""() => {
  if (!window.__autoSaveOrig) return false;
  SE.storage.saveProjectSoon = window.__autoSaveOrig;
  window.__autoSaveOrig = null;
  return true;
}"""

STATUS = r"""() => {
  const st = SE.storage.saveStatus ? SE.storage.saveStatus() : {};
  return { status: st.status || '', at: st.at || 0, error: st.error || '',
           toast: Array.from(document.querySelectorAll('#toastWrap .toast')).map(n => n.textContent).join(' | ') };
}"""

KEYLOG = r"""() => (window.__keylog || []).slice(-4)"""

# ── 긴 타임라인 (클립 20개 × 5초 = 100초) — 가로 스크롤이 필요한 상태
BUILD_LONG = r"""async () => {
  const S = SE.state;
  const p = S.createProject();
  p.output = Object.assign({}, p.output, { width: 1920, height: 1080 });
  p.aspect = '16:9';
  const res = await fetch('clip.mp4');
  const blob = await res.blob();
  const it = await SE.library.add(new File([blob], 'long.mp4', { type: 'video/mp4' }));
  for (let i = 0; i < 20; i++) {
    p.clips.push(S.createClip({ id: 'c' + i, kind: 'video', mediaId: it.id, name: 'clip-' + (i + 1),
      sourceDuration: 10, start: 0, end: 5, speed: 1, volume: 1, muted: true }));
  }
  S.syncTracks(p);
  SE.ui.applyProject(p);
  return { clips: p.clips.length, total: S.duration(p), mediaId: it.id };
}"""

# 타임라인 가로 스크롤·플레이헤드가 보이는지 — 실제 좌표로 잰다
TL = r"""() => {
  const app = window.__shorts, tl = app.timeline;
  const sc = document.getElementById('tlScroll');
  const sr = sc.getBoundingClientRect();
  const heads = document.getElementById('trackHeads');
  const headR = heads ? heads.getBoundingClientRect().right : sr.left;
  const laneL = Math.max(sr.left, headR);
  const laneR = sr.right - 14;
  const ph = tl.playhead ? tl.playhead.getBoundingClientRect() : null;
  const phX = ph ? ph.left + ph.width / 2 : null;
  const blocks = Array.from((tl.lanes ? tl.lanes.querySelectorAll('[data-block]') : []))
    .map(b => { const r = b.getBoundingClientRect();
      return { id: b.dataset.id, kind: b.dataset.block, l: r.left, r: r.right, w: r.width }; });
  return {
    t: +app.player.currentTime().toFixed(2),
    scrollLeft: +sc.scrollLeft.toFixed(1),
    maxScroll: +(sc.scrollWidth - sc.clientWidth).toFixed(1),
    viewW: +sc.clientWidth.toFixed(1),
    headW: +(headR - sr.left).toFixed(1),
    laneL: +laneL.toFixed(1), laneR: +laneR.toFixed(1),
    phX: phX === null ? null : +phX.toFixed(1),
    phVisible: phX !== null && phX >= laneL - 3 && phX <= sr.right - 2,
    phInLane: phX !== null && phX >= laneL && phX <= laneR,
    visibleBlocks: blocks.filter(b => b.w > 0 && b.r > laneL && b.l < laneR).length,
    totalBlocks: blocks.length,
    clips: (app.project.clips || []).length,
    playing: !!app.player.playing,
  };
}"""

SET_SCROLL = r"""(x) => { const sc = document.getElementById('tlScroll');
  sc.scrollLeft = x === 'max' ? sc.scrollWidth : x; return sc.scrollLeft; }"""

# ── 화면 회전(v60) — 4:3 두 색(왼쪽 파랑 · 오른쪽 빨강) 이미지 클립
BUILD_ROT = r"""async () => {
  const S = SE.state;
  const p = S.createProject();
  p.output = Object.assign({}, p.output, { width: 960, height: 720 });
  p.aspect = '4:3';
  /* 두 색 이미지도 캔버스로 만든다 (왼쪽 파랑 · 오른쪽 빨강) — 로컬·라이브 공통 */
  const cv = document.createElement('canvas');
  cv.width = 320; cv.height = 240;
  const cx2 = cv.getContext('2d');
  cx2.fillStyle = '#0000ff'; cx2.fillRect(0, 0, 160, 240);
  cx2.fillStyle = '#ff0000'; cx2.fillRect(160, 0, 160, 240);
  const blob = await new Promise(res => cv.toBlob(res, 'image/png'));
  const it = await SE.library.add(new File([blob], 'twotone.png', { type: 'image/png' }));
  p.clips.push(S.createClip({ id: 'rc1', kind: 'image', mediaId: it.id, name: 'twotone.png',
    start: 0, end: 8 }));
  S.syncTracks(p);
  SE.ui.applyProject(p);
  SE.ui.select('clip', 'rc1');
  window.__shorts.player.seek(1);
  window.__shorts.player.pause();
  return { mediaId: it.id, w: it.width, h: it.height };
}"""

ROTPROBE = r"""() => {
  const app = window.__shorts;
  const cv = document.getElementById('preview');
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  const at = (fx, fy) => {
    try {
      const d = ctx.getImageData(Math.round(W * fx), Math.round(H * fy), 1, 1).data;
      return [d[0], d[1], d[2]];
    } catch (e) { return null; }
  };
  const clip = (app.project.clips || [])[0] || {};
  const pvSel = document.getElementById('pvSel');
  const knob = document.getElementById('pvRot');
  const kr = knob ? knob.getBoundingClientRect() : null;
  const br = pvSel ? pvSel.getBoundingClientRect() : null;
  return {
    rotation: clip.rotation || 0,
    top: at(0.5, 0.28), bottom: at(0.5, 0.72), left: at(0.15, 0.5), right: at(0.85, 0.5),
    corner: at(0.03, 0.03), center: at(0.5, 0.5),
    selHidden: pvSel ? pvSel.hidden : null,
    selTransform: pvSel ? (pvSel.style.transform || '') : '',
    knobHidden: knob ? knob.hidden : null,
    knobBox: kr ? { x: kr.left + kr.width / 2, y: kr.top + kr.height / 2, w: kr.width } : null,
    selBox: br ? { cx: br.left + br.width / 2, cy: br.top + br.height / 2, w: br.width, h: br.height } : null,
    sheet: app.sheet ? { kind: app.sheet.kind, id: app.sheet.id } : null,
    toast: Array.from(document.querySelectorAll('#toastWrap .toast')).map(n => n.textContent).join(' | '),
  };
}"""

SET_ROT_RANGE = r"""([id, value]) => {
  const el = document.getElementById(id);
  if (!el) return false;
  el.value = String(value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}"""

ADD_LAYER = r"""() => {
  const S = SE.state, app = window.__shorts;
  const p = app.project;
  const mediaId = p.clips[0].mediaId;
  const tr = S.addTrack(p, 'video');
  tr.items.push(S.normalizeLayerItem({ id: 'lay1', kind: 'image', mediaId, name: 'twotone-layer',
    sourceDuration: 0, start: 0, end: 6, tlStart: 0, trackId: tr.id, x: 0.5, y: 0.5, scale: 0.5 }));
  S.syncTracks(p);
  SE.ui.commit();
  SE.ui.select('layer', 'lay1');
  return { track: tr.id, rotation: (S.trackItems(p, tr)[0] || {}).rotation };
}"""

GRID = r"""() => {
  const cv = document.getElementById('preview');
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height, out = [];
  for (let iy = 1; iy <= 5; iy++) {
    for (let ix = 1; ix <= 5; ix++) {
      const d = ctx.getImageData(Math.round(W * ix / 6), Math.round(H * iy / 6), 1, 1).data;
      out.push([d[0], d[1], d[2]]);
    }
  }
  const lay = (window.__shorts.project.tracks || []).flatMap(t => t.items || []).find(it => it.id === 'lay1');
  return { grid: out, rotation: lay ? (lay.rotation || 0) : null };
}"""

DRAG_KNOB_TOUCH = r"""([side]) => {
  const knob = document.getElementById('pvRot');
  const sel = document.getElementById('pvSel');
  if (!knob || !sel) return { ok: false };
  const kr = knob.getBoundingClientRect();
  const br = sel.getBoundingClientRect();
  const cx = br.left + br.width / 2;
  const cy = br.top + br.height / 2;
  const sx = kr.left + kr.width / 2;
  const sy = kr.top + kr.height / 2;
  const tx = side === 'left' ? cx - br.width * 0.55 : cx + br.width * 0.55;
  const ty = cy;
  const mk = (type, x, y, buttons) => new PointerEvent(type, {
    pointerId: 91, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true,
    clientX: x, clientY: y, buttons: buttons, button: 0,
  });
  knob.dispatchEvent(mk('pointerdown', sx, sy, 1));
  for (let i = 1; i <= 10; i++) {
    document.dispatchEvent(mk('pointermove', sx + (tx - sx) * i / 10, sy + (ty - sy) * i / 10, 1));
  }
  document.dispatchEvent(mk('pointerup', tx, ty, 0));
  return { ok: true, sx, sy, tx, ty };
}"""



def audio_boxes(st) -> dict:
    return {b["id"]: b["box"] for b in st["blocks"]}


def sec_sw(page, base):
    print("\n[1] 배포 버전 · 콘솔")
    names = page.evaluate("""async () => { try { return await caches.keys(); } catch (e) { return []; } }""")
    if not any("v60" in n for n in names):
        page.reload(wait_until="load")
        wait_ready(page)
        page.wait_for_timeout(1400)
        names = page.evaluate("""async () => { try { return await caches.keys(); } catch (e) { return []; } }""")
    # 이 검사는 v60 동작을 보는 것이므로 셸 캐시는 v60 이상이면 통과한다
    import re as _re
    _v = max([int(m.group(1)) for m in (_re.search(r"xynx-studio-shell-v(\d+)", n) for n in names) if m] or [0])
    check("서비스 워커 캐시 xynx-studio-shell-v60 이상", _v >= 60, f"{names}")
    errors = page.evaluate("() => (window.__errors || []).slice(0, 3)")
    check("콘솔 오류 0", not errors, f"{errors}")


def sec_audio(page, base):
    print("\n[2] 데스크톱 — 오디오 A 선택 → 페이드 아웃 → 오디오 B 선택")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(200)
    items = page.evaluate(BUILD_AUDIO)
    page.wait_for_timeout(900)
    A, B = items[0]["id"], items[1]["id"]
    check("오디오 클립 2개 생성", len(items) == 2, str(items))

    st = page.evaluate(PROBE)
    check("처음에는 선택 없음", st["sel"]["kind"] is None, str(st["sel"]))
    boxes = audio_boxes(st)
    check("두 오디오 블록이 타임라인에 보인다", A in boxes and B in boxes, f"{list(boxes)}")

    # ① A 클릭 — 선택 표시(.sel)가 그 블록으로 와야 한다 (v59: app.selection 만 바뀌고 .sel 은 그대로)
    page.mouse.click(boxes[A]["x"], boxes[A]["y"])
    page.wait_for_timeout(350)
    st = page.evaluate(PROBE)
    sel_blocks = [b["id"] for b in st["blocks"] if b["sel"]]
    check("A 클릭 → 선택 상태 aitem/A", st["sel"]["kind"] == "aitem" and st["sel"]["id"] == A, str(st["sel"]))
    check("A 클릭 → 타임라인에 .sel 이 A 하나만", sel_blocks == [A], f"{sel_blocks}")
    check("A 클릭만으로는 시트가 열리지 않는다", st["sheetHidden"] is True, str(st["sheet"]))

    # ② A 한 번 더 클릭 — 이미 선택된 블록 = 시트 열기
    page.mouse.click(boxes[A]["x"], boxes[A]["y"])
    page.wait_for_timeout(450)
    st = page.evaluate(PROBE)
    check("A 재클릭 → 오디오 클립 시트가 열린다",
          st["sheetHidden"] is False and st["sheet"] == {"kind": "aitem", "id": A},
          f"hidden={st['sheetHidden']} sheet={st['sheet']}")
    check("시트 제목이 '오디오 클립'", st["title"].strip() == "오디오 클립", st["title"])
    check("시트에 A 의 이름이 보인다", "audio-1" in st["note"], st["note"][:60])

    # ③ 페이드 아웃 2.0초 — 시트 숫자 입력으로 (사용자와 같은 change 경로)
    ok = page.evaluate(SET_FADE, ["aitemFadeOut", 2.0])
    page.wait_for_timeout(500)
    st = page.evaluate(PROBE)
    a_item = next(i for i in st["items"] if i["id"] == A)
    check("시트 입력이 실제로 먹었다 (fadeOut 2.0)", ok and abs(float(a_item["fadeOut"] or 0) - 2.0) < 0.01,
          str(a_item))
    a_blk = next(b for b in st["blocks"] if b["id"] == A)
    check("타임라인 A 블록에 페이드 아웃 슬로프가 그려진다", a_blk["slopeOut"] >= 1, str(a_blk["slopes"]))
    check("시트는 계속 열려 있다", st["sheetHidden"] is False and st["sheet"]["id"] == A, str(st["sheet"]))
    check("데스크톱 오디오 시트는 인스펙터(레이어 통과)", st["sheetInspector"] is True, str(st["sheetInspector"]))
    check("백드롭이 포인터를 받지 않는다", st["backdropPE"] == "none", str(st["backdropPE"]))

    # ④ 시트를 연 채로 B 클릭 — 백드롭이 삼키면 '시트만 닫히고 선택은 A 그대로'가 된다(v59)
    hit = page.evaluate(HIT, boxes[B])
    check("B 위치의 elementFromPoint 가 B 블록", hit["block"] == "aitem" and hit["blockId"] == B, str(hit))
    page.mouse.click(boxes[B]["x"], boxes[B]["y"])
    page.wait_for_timeout(450)
    st = page.evaluate(PROBE)
    sel_blocks = [b["id"] for b in st["blocks"] if b["sel"]]
    check("시트를 연 채 B 클릭 → 선택이 B 로", st["sel"]["kind"] == "aitem" and st["sel"]["id"] == B, str(st["sel"]))
    check("B 클릭 → .sel 이 B 하나만", sel_blocks == [B], f"{sel_blocks}")
    check("B 클릭 → 시트가 닫히지 않고 B 를 보여 준다",
          st["sheetHidden"] is False and st["sheet"] == {"kind": "aitem", "id": B},
          f"hidden={st['sheetHidden']} sheet={st['sheet']}")
    check("시트 내용이 B 로 바뀐다", "audio-2" in st["note"] and "audio-1" not in st["note"], st["note"][:70])
    b_item = next(i for i in st["items"] if i["id"] == B)
    a_item = next(i for i in st["items"] if i["id"] == A)
    check("A 의 페이드 아웃 2.0 은 그대로", abs(float(a_item["fadeOut"] or 0) - 2.0) < 0.01, str(a_item))
    check("B 는 페이드 아웃 0", abs(float(b_item["fadeOut"] or 0)) < 0.01, str(b_item))

    # ⑤ B 재클릭 — 시트가 A 로 되돌아가지 않고 B 그대로
    page.mouse.click(boxes[B]["x"], boxes[B]["y"])
    page.wait_for_timeout(400)
    st = page.evaluate(PROBE)
    check("B 재클릭 → 시트는 B 그대로", st["sheet"] == {"kind": "aitem", "id": B}, str(st["sheet"]))
    sel_blocks = [b["id"] for b in st["blocks"] if b["sel"]]
    check("B 재클릭 → .sel 은 B 하나", sel_blocks == [B], f"{sel_blocks}")

    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "60-desktop-audio-b.png")
    page.screenshot(path=shot)
    check("스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)

    # ⑥ 다른 종류(자막)를 고르면 오디오 시트는 그 대상을 남기지 않는다
    #    (v60: 닫힘 → v61: 데스크톱 편집 시트는 인스펙터라 '자막' 시트로 바뀐다. 의도는 같다 —
    #     엉뚱한 클립 값을 계속 보여 주지 않는다)
    page.evaluate("""() => {
      const app = window.__shorts, S = SE.state;
      SE.history.before('자막 추가');
      app.project.subtitles.push(S.normalizeSubtitle({ start: 1, end: 3, text: '자막' }, app.project));
      SE.ui.commit();
    }""")
    page.wait_for_timeout(500)
    sub_box = page.evaluate("""() => {
      const b = document.querySelector('[data-block="sub"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }""")
    check("(준비) 자막 블록이 타임라인에 생겼다", bool(sub_box), str(sub_box))
    if sub_box:
        page.mouse.click(sub_box["x"], sub_box["y"])
        page.wait_for_timeout(400)
        st = page.evaluate(PROBE)
        check("자막이 선택됐다", st["sel"]["kind"] == "sub", str(st["sel"]))
        check("자막을 고르면 오디오 클립 값을 남기지 않는다 (오디오 시트 닫힘 또는 자막 시트로 전환)",
              st["sheetHidden"] is True or (st["sheet"] and st["sheet"]["kind"] == "sub"),
              str(st["sheet"]))


def sec_cmds(page, base):
    print("\n[3] Cmd+S / Ctrl+S — 브라우저 페이지 저장 대신 프로젝트 저장")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(200)
    items = page.evaluate(BUILD_AUDIO)
    page.wait_for_timeout(1000)
    A = items[0]["id"]
    st = page.evaluate(PROBE)
    boxes = audio_boxes(st)

    # A 선택 → 시트
    page.mouse.click(boxes[A]["x"], boxes[A]["y"])
    page.wait_for_timeout(250)
    page.mouse.click(boxes[A]["x"], boxes[A]["y"])
    page.wait_for_timeout(400)
    st = page.evaluate(PROBE)
    check("(준비) 오디오 클립 시트가 열렸다", st["sheetHidden"] is False and st["sheet"]["id"] == A, str(st["sheet"]))

    # 자동 저장(디바운스)을 막아 'Cmd+S 만이 저장할 수 있는' 상태로 만든다
    check("자동 저장 잠시 막기", page.evaluate(BLOCK_AUTOSAVE) is True)
    page.evaluate(SET_FADE, ["aitemFadeOut", 2.5])
    page.wait_for_timeout(700)          # 디바운스(300ms)가 지나도 저장되지 않아야 한다
    before = page.evaluate(STORED)
    a_before = next((i for i in before["items"] if i["id"] == A), None)
    check("편집은 했지만 저장소는 아직 옛 값", a_before is None or abs(float(a_before["fadeOut"] or 0) - 2.5) > 0.01,
          f"stored={a_before} rev={before['rev']}")

    # Cmd+S
    page.keyboard.press("Meta+s")
    page.wait_for_timeout(600)
    keys = page.evaluate(KEYLOG)
    st = page.evaluate(STATUS)
    check("Cmd+S — 브라우저 기본 동작이 막혔다 (defaultPrevented)",
          any(k.get("prevented") for k in keys if k.get("meta")), str(keys))
    check("Cmd+S — '저장했습니다' 토스트", "저장했습니다" in st["toast"], st["toast"])
    check("Cmd+S — 저장 상태가 saved", st["status"] == "saved", str(st))
    after = page.evaluate(STORED)
    a_after = next((i for i in after["items"] if i["id"] == A), None)
    check("Cmd+S — 저장소에 페이드 아웃 2.5 가 적혔다", a_after and abs(float(a_after["fadeOut"] or 0) - 2.5) < 0.01,
          str(a_after))
    check("Cmd+S — 저장 세대(rev)가 올라갔다", (after["rev"] or 0) > (before["rev"] or 0),
          f"{before['rev']} → {after['rev']}")

    # 입력칸(숫자 입력)에 포커스가 있어도 브라우저 '페이지 저장' 창이 뜨지 않는다
    page.evaluate("() => { const el = document.getElementById('aitemStart'); if (el) el.focus(); }")
    page.wait_for_timeout(150)
    focused = page.evaluate("() => (document.activeElement && (document.activeElement.id || document.activeElement.tagName)) || ''")
    page.keyboard.press("Meta+s")
    page.wait_for_timeout(400)
    keys = page.evaluate(KEYLOG)
    st = page.evaluate(STATUS)
    check("입력칸 포커스 중 Cmd+S 도 기본 동작 차단", any(k.get("prevented") for k in keys if k.get("meta")), str(keys))
    check("입력칸 포커스 중 Cmd+S 도 저장", "저장했습니다" in st["toast"], f"{focused} · {st['toast']}")

    # Ctrl+S (윈도우·리눅스)
    page.evaluate("() => window.__keylog = []")
    page.keyboard.press("Control+s")
    page.wait_for_timeout(500)
    keys = page.evaluate(KEYLOG)
    st = page.evaluate(STATUS)
    check("Ctrl+S 도 기본 동작 차단", any(k.get("prevented") for k in keys if k.get("ctrl")), str(keys))
    check("Ctrl+S 도 저장", "저장했습니다" in st["toast"], st["toast"])

    # ? 도움말에 표기 (글자 입력칸에 포커스가 있으면 다른 단축키와 같이 막힌다 — 포커스부터 뻔다)
    page.evaluate("() => { try { document.activeElement.blur(); } catch (e) {} }")
    page.wait_for_timeout(150)
    page.keyboard.press("Shift+/")
    page.wait_for_timeout(300)
    help_text = page.evaluate("() => { const g = document.getElementById('shortcutsGrid'); return g ? g.textContent : ''; }")
    check("단축키 도움말에 Ctrl+S 저장 표기", "지금 저장" in help_text, help_text[-120:])
    page.keyboard.press("Escape")
    page.wait_for_timeout(200)

    # 자동 저장 복구 → 새로고침 후 복원된 프로젝트에 2.5초가 살아 있는가
    page.evaluate(RESTORE_AUTOSAVE)
    page.goto(base, wait_until="load")
    wait_ready(page)
    page.wait_for_timeout(1200)
    restored = page.evaluate("""() => {
      const app = window.__shorts, out = [];
      for (const t of (app.project.tracks || [])) for (const it of (t.items || [])) {
        out.push({ id: it.id, name: it.name, fadeOut: it.fadeOut });
      }
      return { items: out, ready: !!app.project };
    }""")
    r_item = next((i for i in restored["items"] if i["id"] == A), None)
    check("새로고침 후 복원된 프로젝트에도 페이드 아웃 2.5", r_item and abs(float(r_item["fadeOut"] or 0) - 2.5) < 0.01,
          str(r_item))

    # 새로고침된 페이지에서도 Cmd+S 가 기본 동작을 막는다
    page.keyboard.press("Meta+s")
    page.wait_for_timeout(400)
    keys = page.evaluate(KEYLOG)
    check("새로고침 뒤에도 Cmd+S 기본 동작 차단", any(k.get("prevented") for k in keys if k.get("meta")), str(keys))


def is_blue(p):
    return bool(p) and p[2] > 110 and p[0] < 130


def is_red(p):
    return bool(p) and p[0] > 110 and p[2] < 130


def is_dark(p):
    return bool(p) and max(p) < 70


def sec_rotate(page, base):
    print("\n[5] 화면 회전 — 시트 90° · 기울임 슬라이더 · 프리뷰 손잡이 (캔버스 픽셀 확인)")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(200)
    info = page.evaluate(BUILD_ROT)
    page.wait_for_timeout(1200)
    check("(준비) 두 색 이미지 클립", bool(info.get("mediaId")), str(info))
    st = page.evaluate(ROTPROBE)
    check("0° — 왼쪽 파랑 · 오른쪽 빨강", is_blue(st["left"]) and is_red(st["right"]),
          f"{st['left']} / {st['right']}")
    check("0° — 프리뷰 선택 박스와 회전 손잡이가 보인다",
          st["selHidden"] is False and st["knobHidden"] is False, f"sel={st['selHidden']} knob={st['knobHidden']}")

    # ① 시트의 ↻ 90° 버튼
    page.evaluate("() => SE.ui.openClipSheet('rc1')")
    page.wait_for_timeout(400)
    check("클립 시트에 회전 카드가 있다", page.query_selector("#clipRotRange") is not None and page.query_selector("#btnRotCW") is not None)
    page.click("#btnRotCW")
    page.wait_for_timeout(500)
    st = page.evaluate(ROTPROBE)
    check("↻ 90° — 회전 90", abs(float(st["rotation"]) - 90) < 0.01, str(st["rotation"]))
    check("↻ 90° — 캔버스가 돌아간다 (위 파랑 · 아래 빨강)",
          is_blue(st["top"]) and is_red(st["bottom"]), f"{st['top']} / {st['bottom']}")
    check("↻ 90° — 선택 박스도 같이 돈다", "rotate(90" in (st["selTransform"] or ""), st["selTransform"])

    # ② 90° 더 → 180°
    page.click("#btnRotCW")
    page.wait_for_timeout(450)
    st = page.evaluate(ROTPROBE)
    check("↻ 90° 한 번 더 — 180°", abs(abs(float(st["rotation"])) - 180) < 0.01, str(st["rotation"]))
    check("180° — 좌우가 뒤집힌다 (왼쪽 빨강 · 오른쪽 파랑)",
          is_red(st["left"]) and is_blue(st["right"]), f"{st['left']} / {st['right']}")

    # ③ 반시계 90° → 90°
    page.click("#btnRotCCW")
    page.wait_for_timeout(450)
    st = page.evaluate(ROTPROBE)
    check("↺ 90° — 180 → 90", abs(float(st["rotation"]) - 90) < 0.01, str(st["rotation"]))

    # ④ 기울임 슬라이더 30° — 모서리가 배경으로 빈다
    ok = page.evaluate(SET_ROT_RANGE, ["clipRotRange", 30])
    page.wait_for_timeout(450)
    st = page.evaluate(ROTPROBE)
    check("슬라이더 30° — 회전 30", ok and abs(float(st["rotation"]) - 30) < 0.6, str(st["rotation"]))
    check("30° — 왼쪽 위 모서리는 배경", is_dark(st["corner"]), str(st["corner"]))
    check("30° — 가운데는 원본 내용", not is_dark(st["center"]), str(st["center"]))

    # ⑤ 0° 초기화
    page.click("#btnRotReset")
    page.wait_for_timeout(450)
    st = page.evaluate(ROTPROBE)
    check("0° 초기화 — 회전 0", abs(float(st["rotation"])) < 0.01, str(st["rotation"]))
    check("0° 초기화 — 원래 그림", is_blue(st["left"]) and is_red(st["right"]), f"{st['left']} / {st['right']}")

    # ⑥ V2 레이어도 같은 시트 회전 카드로 돈다 (캔버스 그림이 실제로 바뀐다)
    linfo = page.evaluate(ADD_LAYER)
    page.wait_for_timeout(700)
    before = page.evaluate(GRID)
    check("(준비) V2 레이어 추가 · 회전 0", linfo.get("rotation") in (0, None), str(linfo))
    page.evaluate("() => SE.ui.openClipSheet('lay1')")
    page.wait_for_timeout(400)
    check("레이어 시트에도 회전 카드", page.query_selector("#btnRotCW") is not None)
    page.click("#btnRotCW")
    page.wait_for_timeout(600)
    after = page.evaluate(GRID)
    check("레이어 ↻ 90° — 각도 90", abs(float(after["rotation"] or 0) - 90) < 0.01, str(after["rotation"]))
    diff = sum(1 for a, b in zip(before["grid"], after["grid"]) if a != b)
    check("레이어 90° — 캔버스 픽셀이 바뀐다", diff >= 4, f"바뀐 점 {diff}/25")
    page.evaluate("() => { try { SE.ui.closeSheet(); } catch (e) {} }")
    page.evaluate("() => SE.ui.select('clip', 'rc1')")
    page.wait_for_timeout(300)

    # ⑦ 프리뷰 회전 손잡이 드래그 (마우스) — 손잡이를 오른쪽으로 끌면 +90°
    #    (시트가 열려 있으면 프리뷰 오른쪽을 덮으므로 먼저 닫는다)
    page.evaluate("() => { try { SE.ui.closeSheet(); } catch (e) {} }")
    page.wait_for_timeout(250)
    page.evaluate("() => SE.ui.select('clip', 'rc1')")
    page.wait_for_timeout(250)
    st = page.evaluate(ROTPROBE)
    knob = st["knobBox"]
    check("(준비) 손잡이 좌표", bool(knob), str(knob))
    if knob:
        import math
        cx, cy = st["selBox"]["cx"], st["selBox"]["cy"]
        r = math.hypot(knob["x"] - cx, knob["y"] - cy)
        a0 = math.atan2(knob["y"] - cy, knob["x"] - cx)
        a1 = a0 + math.pi / 2          # 손잡이를 중심 기준 90°(시계)만큼 돌린 자리로 끈다
        tx, ty = cx + r * math.cos(a1), cy + r * math.sin(a1)
        page.mouse.move(knob["x"], knob["y"])
        page.wait_for_timeout(60)
        page.mouse.down()
        for i in range(1, 11):
            t = i / 10
            page.mouse.move(knob["x"] + (tx - knob["x"]) * t, knob["y"] + (ty - knob["y"]) * t)
            page.wait_for_timeout(16)
        page.mouse.up()
        page.wait_for_timeout(450)
        st = page.evaluate(ROTPROBE)
        check("손잡이 드래그 — 90° 근처로 돈다", abs(abs(float(st["rotation"])) - 90) < 8, str(st["rotation"]))
        check("손잡이 드래그 — 캔버스도 따라 돈다", is_blue(st["top"]) and is_red(st["bottom"]),
              f"{st['top']} / {st['bottom']}")
        check("손잡이 드래그 — 각도 토스트", "화면 회전" in st["toast"], st["toast"])
        check("손잡이 — 선택 박스 회전 표시", "rotate(" in (st["selTransform"] or ""), st["selTransform"])

    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "60-rotate-desktop.png")
    page.screenshot(path=shot)
    check("스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)


def sec_mobile(page, base):
    print("\n[4] 폰(터치) — 오디오 시트는 종전처럼 모달, 선택은 톡으로 옮겨 간다")
    b = page.context.browser
    iPhone = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
              "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")
    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=3,
                        user_agent=iPhone, has_touch=True, is_mobile=True)
    # Cmd+S 는 맥 키보드 이야기 — 폰에서도 키 이벤트는 같은 매핑으로 막힌다(외부 키보드)
    ctx.add_init_script("""
      window.__keylog = [];
      document.addEventListener('keydown', (e) => {
        if (!(e.code === 'KeyS' && (e.ctrlKey || e.metaKey))) return;
        setTimeout(() => window.__keylog.push({ meta: e.metaKey, ctrl: e.ctrlKey,
          prevented: e.defaultPrevented }), 0);
      }, true);
    """)
    mp = ctx.new_page()
    mp.goto(base + "?new=1", wait_until="load")
    wait_ready(mp)
    items = mp.evaluate(BUILD_AUDIO)
    mp.wait_for_timeout(900)
    A, B = items[0]["id"], items[1]["id"]
    st = mp.evaluate(PROBE)
    boxes = audio_boxes(st)
    check("폰 — 오디오 블록 2개", A in boxes and B in boxes, f"{list(boxes)}")

    # ① 톡 = 선택
    mp.touchscreen.tap(boxes[A]["x"], boxes[A]["y"])
    mp.wait_for_timeout(400)
    st = mp.evaluate(PROBE)
    check("폰 — A 톡 → .sel 이 A", [b["id"] for b in st["blocks"] if b["sel"]] == [A],
          str([b["id"] for b in st["blocks"] if b["sel"]]))

    # ② 선택된 A 를 한 번 더 톡 → 시트
    mp.touchscreen.tap(boxes[A]["x"], boxes[A]["y"])
    mp.wait_for_timeout(500)
    st = mp.evaluate(PROBE)
    check("폰 — A 재톡 → 오디오 시트", st["sheetHidden"] is False and st["sheet"] == {"kind": "aitem", "id": A},
          f"hidden={st['sheetHidden']} sheet={st['sheet']}")
    check("폰 — 시트는 인스펙터(통과)가 아니다 (모달 유지)",
          st["sheetInspector"] is True and st["backdropPE"] != "none",
          f"inspector={st['sheetInspector']} backdropPE={st['backdropPE']}")

    # ③ 시트를 닫고 B 를 톡 — 폰은 하단 시트가 타임라인을 덮으므로 시트를 먼저 닫고 고른다
    page_note = st.get("sheetBox")
    print(f"     (참고) 폰 시트 상자={page_note} · B={boxes[B]}")
    if mp.query_selector("#sheetClose"):
        mp.click("#sheetClose")
        mp.wait_for_timeout(350)
    st = mp.evaluate(PROBE)
    check("폰 — 시트 닫기 버튼으로 닫힌다", st["sheetHidden"] is True, str(st["sheet"]))

    # 폰은 한 화면에 몇 초만 보인다 — B(5~8초)가 화면 안에 오도록 줌을 맞춘다
    mp.evaluate("() => { window.__shorts.timeline.setZoom(0.25, true); }")
    mp.wait_for_timeout(400)
    st = mp.evaluate(PROBE)
    boxes = audio_boxes(st)
    check("폰 — B 블록이 화면 안에 있다", 0 < boxes[B]["x"] < st["docW"],
          f"x={boxes[B]['x']} vw={st['docW']}")
    mp.touchscreen.tap(boxes[B]["x"], boxes[B]["y"])
    mp.wait_for_timeout(450)
    st = mp.evaluate(PROBE)
    check("폰 — B 톡 → 선택이 B 로", st["sel"]["kind"] == "aitem" and st["sel"]["id"] == B, str(st["sel"]))
    check("폰 — .sel 이 B 하나", [b["id"] for b in st["blocks"] if b["sel"]] == [B],
          str([b["id"] for b in st["blocks"] if b["sel"]]))

    # ④ 선택된 B 를 한 번 더 톡 → B 의 시트 (A 가 아니라)
    mp.touchscreen.tap(boxes[B]["x"], boxes[B]["y"])
    mp.wait_for_timeout(450)
    st = mp.evaluate(PROBE)
    check("폰 — B 재톡 → B 의 오디오 시트", st["sheetHidden"] is False and st["sheet"] == {"kind": "aitem", "id": B},
          f"hidden={st['sheetHidden']} sheet={st['sheet']}")
    check("폰 — 시트 내용도 B", "audio-2" in st["note"], st["note"][:60])

    # ⑤ 폰에서 프리뷰 회전 손잡이 (터치) — 같은 프로젝트를 이미지 클립으로 새로 만든다
    mp.evaluate("() => { if (window.__shorts.sheet) SE.ui.closeSheet(); }")
    mp.evaluate(BUILD_ROT)
    mp.wait_for_timeout(1200)
    rst = mp.evaluate(ROTPROBE)
    check("폰 — 회전 손잡이가 보인다", rst["selHidden"] is False and rst["knobHidden"] is False,
          f"sel={rst['selHidden']} knob={rst['knobHidden']}")
    check("폰 — 처음 각도 0", abs(float(rst["rotation"])) < 0.01, str(rst["rotation"]))
    drag = mp.evaluate(DRAG_KNOB_TOUCH, ["right"])
    mp.wait_for_timeout(500)
    rst = mp.evaluate(ROTPROBE)
    check("폰 — 손가락으로 손잡이를 끌면 돈다", drag.get("ok") and abs(float(rst["rotation"])) > 30,
          f"{rst['rotation']} ({drag})")
    check("폰 — 캔버스도 따라 돈다", is_blue(rst["top"]) and is_red(rst["bottom"]),
          f"{rst['top']} / {rst['bottom']}")

    # ⑥ 폰(외부 키보드)에서도 Cmd/Ctrl+S 기본 동작 차단
    mp.keyboard.press("Meta+s")
    mp.wait_for_timeout(400)
    keys = mp.evaluate(KEYLOG)
    check("폰 — Cmd+S 기본 동작 차단", any(k.get("prevented") for k in keys), str(keys))
    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "60-mobile-audio.png")
    mp.screenshot(path=shot)
    check("폰 스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 10000, shot)
    ctx.close()


def sec_scroll(page, base):
    print("\n[4] 타임라인 스크롤 — 상하 편집점 이동·클립 삭제 뒤 플레이헤드를 따라가기")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(200)
    info = page.evaluate(BUILD_LONG)
    page.wait_for_timeout(900)
    check("(준비) 20클립 100초 타임라인", info["clips"] == 20 and info["total"] >= 99, str(info))
    page.evaluate("() => { try { window.__shorts.player.pause(); } catch (e) {} }")
    page.evaluate("() => { try { document.activeElement.blur(); } catch (e) {} }")
    page.evaluate(SET_SCROLL, 0)
    page.evaluate("() => { window.__shorts.player.seek(0); window.__shorts.timeline.updatePlayhead(); }")
    page.wait_for_timeout(250)
    st = page.evaluate(TL)
    check("가로 스크롤이 필요하다 (content > view)", st["maxScroll"] > 600, f"max={st['maxScroll']} view={st['viewW']}")
    check("처음에는 스크롤 0", st["scrollLeft"] < 2, str(st["scrollLeft"]))

    # ① ↓ 편집점: 보이는 구간을 넘어가면 타임라인이 따라간다
    moved = False
    for _ in range(8):
        page.keyboard.press("ArrowDown")
        page.wait_for_timeout(140)
    st = page.evaluate(TL)
    moved = st["scrollLeft"] > 100
    check("↓ 편집점 이동 — 플레이헤드가 화면을 벗어나면 scrollLeft 가 따라온다", moved,
          f"t={st['t']} scrollLeft={st['scrollLeft']}")
    check("↓ 이동 뒤 플레이헤드가 보이는 구간 안", st["phVisible"],
          f"phX={st['phX']} lane={st['laneL']}~{st['laneR']} scrollLeft={st['scrollLeft']}")

    # ② ↑ 편집점: 왼쪽 끝을 넘으면 거꾸로 따라온다
    for _ in range(8):
        page.keyboard.press("ArrowUp")
        page.wait_for_timeout(140)
    st = page.evaluate(TL)
    check("↑ 편집점 이동 — 시작으로 돌아오면 scrollLeft 가 줄어든다", st["scrollLeft"] < 5,
          f"t={st['t']} scrollLeft={st['scrollLeft']}")
    check("↑ 이동 뒤 플레이헤드가 보이는 구간 안", st["phVisible"], f"phX={st['phX']} scrollLeft={st['scrollLeft']}")

    # ③ End — 끝으로 점프하면 스크롤도 끝까지 (플레이헤드가 보인다)
    page.keyboard.press("End")
    page.wait_for_timeout(300)
    st = page.evaluate(TL)
    check("End — 끝으로 점프하면 scrollLeft 가 끝까지 간다", st["scrollLeft"] > st["maxScroll"] - 40,
          f"scrollLeft={st['scrollLeft']} max={st['maxScroll']}")
    check("End — 플레이헤드가 보인다", st["phVisible"], f"phX={st['phX']} right={st['laneR']}")
    page.keyboard.press("Home")
    page.wait_for_timeout(300)
    st = page.evaluate(TL)
    check("Home — 처음으로 돌아오면 scrollLeft 0", st["scrollLeft"] < 5, str(st["scrollLeft"]))

    # ④ 끝까지 스크롤한 채 끝쪽 클립을 지운다 — 플레이헤드가 그 자리로 옮겨 가 헤더 뒤에 가리면 따라온다
    page.evaluate("() => { window.__shorts.timeline.setZoom(4, true); }")
    page.wait_for_timeout(400)
    page.evaluate(SET_SCROLL, "max")
    page.wait_for_timeout(250)
    before = page.evaluate(TL)
    print(f"     (준비) 스크롤 끝 · scrollLeft={before['scrollLeft']} max={before['maxScroll']} t={before['t']}")
    check("④ (준비) 줌 4 에서 스크롤이 크게 필요하다", before["maxScroll"] > 10000, f"max={before['maxScroll']}")
    mid_id = page.evaluate("() => { const c = window.__shorts.project.clips; return c[c.length - 2].id; }")
    page.evaluate("([id]) => { SE.ui.select('clip', id); }", [mid_id])
    page.wait_for_timeout(250)
    page.keyboard.press("Delete")
    page.wait_for_timeout(600)
    st = page.evaluate(TL)
    check("④ 끝쪽 클립 삭제 — 지워진다", st["clips"] == 19, f"clips={st['clips']}")
    check("④ 삭제로 플레이헤드가 그 클립 앞 경계로 옮겨 갔다", abs(st["t"] - 90) < 0.2, f"t={st['t']}")
    check("④ 삭제 뒤 타임라인이 플레이헤드를 따라간다 (scrollLeft 이동)",
          before["scrollLeft"] - st["scrollLeft"] > 60,
          f"{before['scrollLeft']} → {st['scrollLeft']}")
    check("④ 삭제 뒤 플레이헤드가 헤더에 가리지 않고 보인다", st["phInLane"],
          f"phX={st['phX']} lane={st['laneL']}~{st['laneR']}")

    # ⑤ 오디오처럼 플레이헤드가 그대로인 삭제 — 보이는 구간에 클립이 있으면 보던 자리를 지킨다
    aitem_id = page.evaluate("""() => {
      const S = SE.state, app = window.__shorts;
      let tr = S.tracksOf(app.project, 'audio').find(t => !t.legacy);
      if (!tr) tr = S.addTrack(app.project, 'audio');
      const clip = app.project.clips[0];
      tr.items.push(S.normalizeAudioItem({ mediaId: clip.mediaId, name: 'audio-x', sourceKind: 'video',
        start: 2, duration: 3, trimStart: 0, trimEnd: 3, sourceDuration: 5, trackId: tr.id }, app.project));
      S.syncTracks(app.project);
      SE.ui.commit();
      return tr.items[tr.items.length - 1].id;
    }""")
    page.wait_for_timeout(500)
    page.evaluate("() => { window.__shorts.player.seek(2); window.__shorts.timeline.updatePlayhead(); }")
    page.evaluate(SET_SCROLL, "max")
    page.wait_for_timeout(300)
    before = page.evaluate(TL)
    check("⑤ (준비) 플레이헤드(2초)는 화면 밖 왼쪽", before["phVisible"] is False, f"phX={before['phX']}")
    check("⑤ (준비) 보이는 구간에 클립이 있다", before["visibleBlocks"] > 0, f"visible={before['visibleBlocks']}")
    page.evaluate("([id]) => { SE.ui.select('aitem', id); }", [aitem_id])
    page.wait_for_timeout(200)
    page.keyboard.press("Delete")
    page.wait_for_timeout(500)
    after = page.evaluate(TL)
    check("⑤ 오디오 삭제 — 지워진다", after["totalBlocks"] == before["totalBlocks"] - 1,
          f"{before['totalBlocks']} → {after['totalBlocks']}")
    check("⑤ 오디오 삭제는 보던 스크롤을 지킨다 (플레이헤드가 그대로)", abs(after["scrollLeft"] - before["scrollLeft"]) < 60,
          f"{before['scrollLeft']} → {after['scrollLeft']}")

    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "60-scroll-follow.png")
    page.screenshot(path=shot)
    check("스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)


SECTION_FN = {"sw": sec_sw, "audio": sec_audio, "cmds": sec_cmds, "scroll": sec_scroll,
              "rotate": sec_rotate, "mobile": sec_mobile}


def run_one(section: str, base: str, serve_dir: str) -> int:
    from playwright.sync_api import sync_playwright
    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {"args": ["--autoplay-policy=no-user-gesture-required", "--mute-audio"]}
        if CHROME:
            kw["executable_path"] = CHROME
        browser = pw.chromium.launch(**kw)
        ctx = browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=2)
        ctx.add_init_script("""
          window.__errors = [];
          window.addEventListener('error', e => window.__errors.push(String(e.message)));
          window.__keylog = [];
          document.addEventListener('keydown', (e) => {
            if (!(e.code === 'KeyS' && (e.ctrlKey || e.metaKey))) return;
            setTimeout(() => window.__keylog.push({ meta: e.metaKey, ctrl: e.ctrlKey,
              prevented: e.defaultPrevented }), 0);
          }, true);
        """)
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        page.goto(base + "?new=1", wait_until="load")
        wait_ready(page)
        errors.clear()
        SECTION_FN[section](page, base)
        real = [e for e in errors
                if "ERR_CONNECTION" not in e and "404" not in e and "no supported sources" not in e]
        check(f"콘솔 오류 0 ({section})", not real, f"{real[:3]}")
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


def make_twotone(path: str) -> bool:
    """회전 확인용 두 색 이미지 (왼쪽 파랑 · 오른쪽 빨강) — 캔버스 픽셀을 재기 쉽게."""
    try:
        from PIL import Image
    except ImportError:
        return False
    im = Image.new('RGB', (320, 240), (0, 0, 255))
    for x in range(160, 320):
        for y in range(240):
            im.putpixel((x, y), (255, 0, 0))
    im.save(path)
    return True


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
            serve_dir = tempfile.mkdtemp(prefix="xynx-v60-")
            shutil.copyfile(os.path.join(MED, "bgm_loop.m4a"), os.path.join(serve_dir, "bgm.m4a"))
            make_twotone(os.path.join(serve_dir, "twotone.png"))
            shutil.copyfile(os.path.join(MED, "clip_landscape.mp4"), os.path.join(serve_dir, "clip.mp4"))
    else:
        serve_dir = tempfile.mkdtemp(prefix="xynx-v60-")
        for name in os.listdir(WEB):
            os.symlink(os.path.join(WEB, name), os.path.join(serve_dir, name))
        shutil.copyfile(os.path.join(MED, "bgm_loop.m4a"), os.path.join(serve_dir, "bgm.m4a"))
        shutil.copyfile(os.path.join(MED, "clip_landscape.mp4"), os.path.join(serve_dir, "clip.mp4"))
        make_twotone(os.path.join(serve_dir, "twotone.png"))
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
        if httpd:
            httpd.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
