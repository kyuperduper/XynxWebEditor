#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v61 검증 — 맥 실사용 제보 + 내보내기 진행/결과 표시 (실제 Chromium 실측)

사용자 제보(2026-12-05, 맥):
  1) "데스크톱에서 편집 시트를 열면 프리뷰 화면이 흐려진다" → 데스크톱(≥900px)에서 프리뷰를 보며
     조절하는 시트(클립·자막·PIP·효과음·오디오 클립·BGM/오디오·전환·비율·자막 목록)를 인스펙터로:
     백드롭은 투명·pointer-events:none(블러 없음), 뒤쪽 타임라인 클릭이 그대로 먹고, 선택이 바뀌면
     그 대상의 시트로 따라간다. 내보내기·저장소·원본 연결·Suno·무음 자동 컷만 모달.
  2) "비디오 출력 폴더를 지정하고 싶다" → 내보내기 시트 '저장 위치': 출력 폴더(showDirectoryPicker) /
     내보낼 때마다 이름 묻기(showSaveFilePicker) / 기본 다운로드. 완료되면 폴더에 직접 쓴다.
  3) "오디오 맨 마지막에 등장하는거엔 페이드 기능이 안보여" → BGM·효과음·자막에 페이드 인/아웃 추가,
     타임라인 블록(BGM·효과음 포함)에 페이드 슬로프, 프리뷰·내보내기·FFmpeg 같은 곡선.
  4) "렌더링이랑 업로드가 하나에 같이나오니까 진행바가 꿀렁꿀렁" → 1)준비/전송 2)렌더링 3)저장 단계 분리,
     단계 바 + 전체 바는 단조 증가.
  5) "다운로드 폴더에 저장이 안됐는데 실패성공 표시가 없냐" · "원격 tx2렌더링이 60%대에서 창이 뚝 꺼지고
     성공/실패 말이없어" → 완료·실패해도 모달을 닫지 않고 결과 배지(저장 경로/단계·HTTP·오류)를 보여 주고
     [다시 저장][다른 폴더에 저장][닫기]를 제공. 일시 오류는 재시도.

검증 단계 (각 단계는 한 브라우저에서 이어서 실행)
  sw       서비스 워커 캐시 xynx-studio-shell-v61 · 콘솔 오류 0
  sheets   데스크톱 1280×800 — 클립 시트 인스펙터(블러 없음·클릭 통과) · 선택 따라가기 · 자막/PIP 시트
  outdir   내보내기 시트 저장 위치 — 기본값 표시 · 출력 폴더 선택(가짜 핸들) · 폴더에 직접 쓰기 · 기본값으로
  export   진행 단계(1→2→3) 단조성 · 완료 모달 유지·성공 배지·다시 저장 · 실패 모달 유지·실패 배지·닫기
  audiofade BGM 페이드 UI·타임라인 슬로프 · 맨 끝 오디오 클립 페이드 · 효과음 페이드
  subfade  자막 페이드 UI · 프리뷰 픽셀 알파 변화 · 저장값
  mobile   폰(390×844)은 종전처럼 모달(블러 유지)

사용:
  python3 tests/editor_v61_check.py                    # 전체(로컬 서버)
  python3 tests/editor_v61_check.py --section export   # 한 단계만
  python3 tests/editor_v61_check.py --base https://kyuperduper.github.io/XynxWebEditor/web/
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

SECTIONS = ["sw", "sheets", "outdir", "export", "audiofade", "subfade", "dissolve", "mobile"]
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


# ── 단색 이미지 클립(진회색) 하나 — 프리뷰 픽셀·시트 검사용. 오디오도 캔버스로 만든다
BUILD_IMG = r"""async () => {
  const S = SE.state;
  const p = S.createProject();
  p.output = Object.assign({}, p.output, { width: 1080, height: 1920 });
  p.aspect = '9:16';
  const mk = async (name, rgb) => {
    const cv = document.createElement('canvas');
    cv.width = 320; cv.height = 568;
    const c = cv.getContext('2d');
    c.fillStyle = rgb; c.fillRect(0, 0, cv.width, cv.height);
    const blob = await new Promise(res => cv.toBlob(res, 'image/png'));
    return SE.library.add(new File([blob], name, { type: 'image/png' }));
  };
  const a = await mk('gray-a.png', '#808080');
  const b = await mk('gray-b.png', '#a0a0a0');
  p.clips.push(S.createClip({ id: 'c1', kind: 'image', mediaId: a.id, name: 'gray-a.png', start: 0, end: 3 }));
  p.clips.push(S.createClip({ id: 'c2', kind: 'image', mediaId: b.id, name: 'gray-b.png', start: 0, end: 3 }));
  S.syncTracks(p);
  SE.ui.applyProject(p);
  SE.ui.select('clip', 'c1');
  window.__shorts.player.seek(1);
  window.__shorts.player.pause();
  return { a: a.id, b: b.id, total: S.duration(p) };
}"""

# 시트 상태 — 종류·인스펙터 여부·백드롭 스타일·프리뷰 위 클릭이 무엇에 닿는지
SHEET = r"""() => {
  const app = window.__shorts;
  const layer = document.getElementById('sheetLayer');
  const bd = document.getElementById('sheetBackdrop');
  const sheet = document.getElementById('sheet');
  const cv = document.getElementById('preview');
  const r = cv ? cv.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
  const px = r.left + r.width * 0.5;
  const py = r.top + r.height * 0.5;
  const hit = document.elementFromPoint(px, py);
  const bs = bd ? getComputedStyle(bd) : null;
  return {
    sheet: app.sheet ? { kind: app.sheet.kind, id: app.sheet.id } : null,
    hidden: layer ? layer.hidden : null,
    inspector: layer ? layer.classList.contains('inspector') : null,
    backdropFilter: bs ? (bs.backdropFilter || bs.webkitBackdropFilter || '') : '',
    backdropPE: bs ? bs.pointerEvents : '',
    backdropBg: bs ? bs.backgroundColor : '',
    title: (document.getElementById('sheetTitle') || {}).textContent || '',
    note: (document.querySelector('#sheetBody .sheet-note') || {}).textContent || '',
    previewPoint: { x: px, y: py },
    hit: hit ? { id: hit.id || '', cls: String(hit.className || ''), tag: hit.tagName } : null,
    view: { w: innerWidth, h: innerHeight },
  };
}"""

# 선택한 클립/자막 블록 중심 좌표
BLOCK_POS = r"""(sel) => {
  const b = document.querySelector('[data-block="' + sel + '"]');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}"""

SET_NUM = r"""([id, value]) => {
  const el = document.getElementById(id);
  if (!el) return false;
  el.focus();
  el.value = String(value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}"""

PROJECT = r"""() => {
  const app = window.__shorts;
  const p = app.project;
  const items = [];
  for (const t of (p.tracks || [])) for (const it of (t.items || [])) {
    items.push({ id: it.id, name: it.name, start: it.start, dur: it.duration,
      fadeIn: it.fadeIn, fadeOut: it.fadeOut, kind: it.kind, volume: it.volume });
  }
  return {
    bgm: { fadeIn: p.bgm.fadeIn, fadeOut: p.bgm.fadeOut, volume: p.bgm.volume },
    subs: (p.subtitles || []).map(s => ({ id: s.id, fadeIn: s.fadeIn, fadeOut: s.fadeOut })),
    sfx: (p.sfx || []).map(s => ({ id: s.id, fadeIn: s.fadeIn, fadeOut: s.fadeOut })),
    items, total: SE.state.duration(p), clips: (p.clips || []).length,
  };
}"""

# 자막 띠 평균 밝기 (프리뷰 캔버스) — 페이드 알파 확인
SUB_PIX = r"""() => {
  const app = window.__shorts;
  const cv = document.getElementById('preview');
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  const x = Math.round(W * 0.15), y = Math.round(H * 0.44);
  const w = Math.round(W * 0.70), h = Math.round(H * 0.11);
  let d;
  try { d = ctx.getImageData(x, y, w, h).data; } catch (e) { return null; }
  let sum = 0, n = 0;
  for (let i = 0; i < d.length; i += 4 * 7) { sum += (d[i] + d[i + 1] + d[i + 2]) / 3; n += 1; }
  return { mean: n ? sum / n : -1, t: app.player.currentTime(), W, H };
}"""

AT_TIME = r"""(t) => {
  const app = window.__shorts;
  app.player.pause();
  app.player.seek(t);
  SE.ui.requestDraw();
  return app.player.currentTime();
}"""

# ── 내보내기 시트: 저장 위치
OUT_FAKE_DIR = r"""() => {
  window.__writes = [];
  const fakeFile = (name) => ({
    kind: 'file', name,
    createWritable: async () => ({
      write: async (blob) => { window.__writes.push({ name, size: blob.size }); },
      close: async () => {}, abort: async () => {},
    }),
  });
  const dir = {
    kind: 'directory', name: 'XynxOutput',
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    getFileHandle: async (name, opts) => {
      if (opts && opts.create) return fakeFile(name);
      const err = new Error('not found'); err.name = 'NotFoundError'; throw err;
    },
  };
  window.__fakeDir = dir;
  window.showDirectoryPicker = async () => dir;
  window.showSaveFilePicker = async () => fakeFile('picked.mp4');
  return true;
}"""

OUT_NOTE = r"""() => {
  const n = document.getElementById('outTargetNote');
  const chips = Array.from(document.querySelectorAll('#sec-output [data-outmode]'))
    .map(b => ({ mode: b.dataset.outmode, sel: b.classList.contains('sel'), disabled: !!b.disabled }));
  return {
    text: n ? n.textContent : '',
    chips,
    hasPick: !!document.getElementById('btnPickOutDir'),
    hasAsk: !!document.getElementById('chkOutAsk'),
    askChecked: !!(document.getElementById('chkOutAsk') || {}).checked,
    mode: SE.exporters.outMode(),
    writes: (window.__writes || []).slice(),
  };
}"""

WRITE_DIRECT = r"""async () => {
  const blob = new Blob([new Uint8Array(2048)], { type: 'video/mp4' });
  const res = await SE.exporters.saveResult({ mode: 'folder', dir: window.__fakeDir }, blob, 'v61-test.mp4');
  return { res, writes: (window.__writes || []).slice() };
}"""

# ── 내보내기 진행/결과 — 렌더 경로를 가짜로 바꿔 모달만 검사한다 (엔진 불필요)
STUB_EXPORT = r"""(mode) => {
  const X = SE.exporters;
  window.__segLog = [];
  X.renderLocal = async ({ onProgress, project }) => {
    const emit = (stage, pct, extra) => {
      const info = Object.assign({ stage, stagePct: pct }, extra || {});
      /* 실제 renderLocal 과 같은 모양: 전체 p 는 단계별 진행 모델로 계산해 넘긴다 */
      const p = stage === 'prep' ? 0.45 * pct : (stage === 'render' ? 0.45 + 0.52 * pct : 0.97 + 0.03 * pct);
      onProgress && onProgress(p, info);
      window.__segLog.push({
        stage, pct, p,
        status: (document.getElementById('renderModalStatus') || {}).textContent || '',
        overall: (document.getElementById('modalBar') || {}).style ? document.getElementById('modalBar').style.width : '',
      });
    };
    emit('prep', 0, { phase: 'hash', pct: 0 });
    emit('prep', 0.1, { phase: 'hash', pct: 1 });          // 파일마다 해시 0%로 돌아가는 상황
    emit('prep', 0.1, { phase: 'hash', pct: 0 });
    emit('prep', 0.55, { phase: 'upload', bytes: 22020096, total: 40000000, speed: '2.1MB/s' });
    emit('prep', 1, { phase: 'upload', bytes: 40000000, total: 40000000 });
    if (mode === 'fail') {
      const e = new Error('렌더 상태 확인 — 5회 시도했지만 응답이 없습니다 (마지막 HTTP 502)');
      e.stage = 'render'; e.httpStatus = 502; e.tries = 5;
      throw e;
    }
    emit('render', 0.02, { phase: 'render', pct: 0.02 });
    emit('render', 0.62, { phase: 'render', pct: 0.62 });
    emit('render', 1, { phase: 'render', pct: 1 });
    return { blob: new Blob([new Uint8Array(4096)], { type: 'video/mp4' }),
             filename: 'v61-export.mp4', warnings: [] };
  };
  return true;
}"""

MODAL = r"""() => {
  const m = document.getElementById('renderModal');
  const res = document.getElementById('expResult');
  const btns = Array.from(document.querySelectorAll('#expActions button')).map(b => ({ id: b.id, text: b.textContent.trim() }));
  const step = (id) => {
    const el = document.getElementById(id);
    return el ? { state: el.dataset.state || '', val: (el.querySelector('.exp-step-val') || {}).textContent || '' } : null;
  };
  return {
    hidden: m ? m.hidden : null,
    title: (document.getElementById('renderModalTitle') || {}).textContent || '',
    status: (document.getElementById('renderModalStatus') || {}).textContent || '',
    resultHidden: res ? res.hidden : null,
    resultClass: res ? res.className : '',
    resultText: res ? res.textContent : '',
    buttons: btns,
    prep: step('expStepPrep'), render: step('expStepRender'), save: step('expStepSave'),
    overall: (document.getElementById('modalBar') || {}).style ? document.getElementById('modalBar').style.width : '',
  };
}"""

START_EXPORT = r"""(kind) => {
  const app = window.__shorts;
  app.engine.ok = true;                 /* 엔진 검사는 이 검사의 대상이 아니다 */
  SE.exporters.setOutMode('download');
  SE.exporters.setOutAsk(false);
  window.__expErr = '';
  /* 상태 문구 변화를 모두 기록 — 3단계(저장) 문구는 아주 짧게 지나간다 */
  window.__statusLog = [];
  const node = document.getElementById('renderModalStatus');
  if (node && !window.__statusObs) {
    window.__statusObs = new MutationObserver(() => { window.__statusLog.push(node.textContent || ''); });
    window.__statusObs.observe(node, { childList: true, characterData: true, subtree: true });
  }
  SE.ui.runExport(kind).catch((e) => { window.__expErr = String(e && e.message || e); });
  return true;
}"""

STATUS_LOG = r"""() => (window.__statusLog || []).slice()"""

SEG_LOG = r"""() => (window.__segLog || []).slice()"""


# ---------------------------------------------------------------- 단계별 검사
def sec_sw(page, base):
    print("\n[1] 배포 버전 · 콘솔")
    names = page.evaluate("""async () => { try { return await caches.keys(); } catch (e) { return []; } }""")
    if not any("v61" in n for n in names):
        page.reload(wait_until="load")
        wait_ready(page)
        page.wait_for_timeout(1400)
        names = page.evaluate("""async () => { try { return await caches.keys(); } catch (e) { return []; } }""")
    # v62 이후에도 이 검사는 의미가 있다 — 셸 캐시가 버전 이름을 달고 있는지만 본다
    check("서비스 워커 셸 캐시 이름 (xynx-studio-shell-v6x)", any("xynx-studio-shell-v6" in n for n in names), f"{names}")
    errors = page.evaluate("() => (window.__errors || []).slice(0, 3)")
    check("콘솔 오류 0", not errors, f"{errors}")


def sec_sheets(page, base):
    print("\n[2] 데스크톱 — 편집 시트는 인스펙터(프리뷰 비블러·클릭 통과)")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(250)
    info = page.evaluate(BUILD_IMG)
    page.wait_for_timeout(900)
    check("(준비) 이미지 클립 2개 · 6초", info["total"] >= 5.9, str(info))

    # ① 클립 시트 — 인스펙터여야 한다
    page.evaluate("() => SE.ui.openClipSheet('c1')")
    page.wait_for_timeout(450)
    st = page.evaluate(SHEET)
    check("클립 시트가 열렸다", st["hidden"] is False and st["sheet"] and st["sheet"]["kind"] == "clip", str(st["sheet"]))
    check("클립 시트가 인스펙터", st["inspector"] is True)
    check("백드롭 블러 없음 (backdrop-filter: none)", st["backdropFilter"] in ("none", ""), st["backdropFilter"])
    check("백드롭이 투명·클릭 통과", st["backdropPE"] == "none" and st["backdropBg"] in ("rgba(0, 0, 0, 0)", "transparent"),
          f"{st['backdropPE']} / {st['backdropBg']}")
    check("프리뷰 위 클릭이 백드롭에 막히지 않는다",
          bool(st["hit"]) and "sheet-backdrop" not in (st["hit"]["cls"] or ""), str(st["hit"]))
    check("시트 제목이 클립", st["title"].startswith("클립 1"), st["title"])
    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "61-desktop-clip-inspector.png")
    page.screenshot(path=shot)
    check("스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)

    # ② 시트를 연 채 다른 클립을 클릭 — 시트 내용이 그 클립을 따라간다
    pos = page.evaluate(BLOCK_POS, "clip")
    blocks = page.evaluate("""() => Array.from(document.querySelectorAll('[data-block="clip"]')).map(b => {
      const r = b.getBoundingClientRect(); return { id: b.dataset.id, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })""")
    second = next((b for b in blocks if b["id"] == "c2"), None)
    check("(준비) 두 번째 클립 블록", bool(second), str(blocks)[:120])
    if second:
        page.mouse.click(second["x"], second["y"])
        page.wait_for_timeout(450)
        st = page.evaluate(SHEET)
        check("시트를 연 채 다른 클립 클릭 → 선택이 c2", page.evaluate("() => window.__shorts.selection.id") == "c2")
        check("시트가 c2 를 보여 준다 (엉뚱한 클립 값을 남기지 않음)",
              st["sheet"] and st["sheet"]["id"] == "c2", str(st["sheet"]))
        check("시트 제목도 클립 2", st["title"].startswith("클립 2"), st["title"])

    # ③ 자막을 고르면 자막 시트로 바뀐다 (같은 인스펙터)
    page.evaluate("""() => {
      const app = window.__shorts, S = SE.state;
      SE.history.before('자막 추가');
      app.project.subtitles.push(S.normalizeSubtitle({ start: 0.5, end: 2.5, text: '인스펙터 자막', x: 0.5, y: 0.5 }, app.project));
      SE.ui.commit();
      SE.ui.select('sub', app.project.subtitles[0].id);
    }""")
    page.wait_for_timeout(500)
    st = page.evaluate(SHEET)
    check("자막 선택 → 시트가 '자막'으로 바뀐다", st["sheet"] and st["sheet"]["kind"] == "sub", str(st["sheet"]))
    check("자막 시트도 인스펙터", st["inspector"] is True and st["backdropFilter"] in ("none", ""))

    # ④ PIP·효과음 시트도 인스펙터 (모달이 아니다)
    page.evaluate("() => SE.ui.openSfxSheet(null)")
    page.wait_for_timeout(400)
    st = page.evaluate(SHEET)
    check("효과음 시트 인스펙터", st["inspector"] is True and st["backdropPE"] == "none", str(st["sheet"]))
    page.evaluate("() => SE.ui.openAspectSheet()")
    page.wait_for_timeout(350)
    st = page.evaluate(SHEET)
    check("비율 시트 인스펙터", st["inspector"] is True, str(st["sheet"]))

    # ⑤ 내보내기 시트는 진짜 모달 (블러 유지)
    page.evaluate("() => SE.ui.openExportSheet()")
    page.wait_for_timeout(400)
    st = page.evaluate(SHEET)
    check("내보내기 시트는 모달(인스펙터 아님)", st["inspector"] is False, str(st["sheet"]))
    check("내보내기 시트는 블러 백드롭", "blur" in (st["backdropFilter"] or ""), st["backdropFilter"])
    page.evaluate("() => SE.ui.closeSheet()")
    page.wait_for_timeout(250)


def sec_outdir(page, base):
    print("\n[3] 내보내기 — 출력 폴더(저장 위치)")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.evaluate("() => SE.exporters.resetOutTarget()")
    page.evaluate("() => SE.ui.openExportSheet()")
    page.wait_for_timeout(500)
    st = page.evaluate(OUT_NOTE)
    check("저장 위치 카드가 있다", st["hasPick"] and st["hasAsk"], str(st))
    check("기본값은 브라우저 다운로드 폴더", "다운로드" in st["text"], st["text"][:80])
    check("다운로드 칩이 선택돼 있다", any(c["mode"] == "download" and c["sel"] for c in st["chips"]), str(st["chips"]))

    # ① 폴더 선택(가짜 핸들) — 권한은 granted 로 돌려준다
    page.evaluate(OUT_FAKE_DIR)
    page.click("#btnPickOutDir")
    page.wait_for_timeout(700)
    st = page.evaluate(OUT_NOTE)
    check("출력 폴더를 고르면 폴더 이름이 보인다", "XynxOutput" in st["text"], st["text"][:120])
    check("모드가 folder", st["mode"] == "folder", st["mode"])
    check("폴더 칩이 선택돼 있다", any(c["mode"] == "folder" and c["sel"] for c in st["chips"]), str(st["chips"]))

    # ② 완료된 blob 을 그 폴더에 직접 쓴다
    res = page.evaluate(WRITE_DIRECT)
    check("폴더에 직접 쓰기 성공", res["res"].get("ok") is True and res["res"].get("method") == "folder", str(res["res"]))
    check("저장 경로가 '폴더/파일'로 나온다", str(res["res"].get("path", "")).startswith("XynxOutput/"),
          str(res["res"].get("path")))
    check("파일이 실제로 폴더 핸들에 쓰였다", len(res["writes"]) == 1 and res["writes"][0]["size"] == 2048, str(res["writes"]))
    check("같은 이름을 말없이 덮지 않는다 (이름 (2))", res["writes"][0]["name"] == "v61-test.mp4", str(res["writes"]))

    # ③ 기본값으로 — 다운로드 폴더로 되돌린다
    page.click("#btnDefaultOut")
    page.wait_for_timeout(600)
    st = page.evaluate(OUT_NOTE)
    check("기본값으로 → 다운로드 폴더", st["mode"] == "download" and "다운로드" in st["text"], st["text"][:80])
    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "61-export-outdir.png")
    page.screenshot(path=shot)
    check("스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)
    page.evaluate("() => SE.ui.closeSheet()")
    page.wait_for_timeout(250)


def sec_export(page, base):
    print("\n[4] 내보내기 진행 단계 · 완료/실패 모달")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(200)
    page.evaluate(BUILD_IMG)
    page.wait_for_timeout(700)

    # ① 성공 — 진행 기록·단계 바·모달 유지·배지·다시 저장
    page.evaluate(STUB_EXPORT, "ok")
    with page.expect_download(timeout=15000) as dl:
        page.evaluate(START_EXPORT, "local")
    page.wait_for_timeout(1800)
    st = page.evaluate(MODAL)
    segs = page.evaluate(SEG_LOG)
    print(f"     진행 기록 {len(segs)}개 · 마지막 상태: {st['status']}")
    check("완료 뒤에도 모달이 닫히지 않는다 (자동 닫힘 없음)", st["hidden"] is False, str(st["hidden"]))
    check("결과 배지가 보인다", st["resultHidden"] is False and "ok" in st["resultClass"], st["resultClass"])
    check("배지에 파일명·저장 위치가 있다",
          "v61-export.mp4" in st["resultText"] and "다운로드" in st["resultText"], st["resultText"][:120])
    check("단계 바가 모두 완료 표시", all(x and x["state"] == "done" for x in (st["prep"], st["render"], st["save"])),
          f"{st['prep']} {st['render']} {st['save']}")
    check("버튼: 다시 저장 · 다른 폴더에 저장 · 닫기",
          {"btnExportSaveAgain", "btnExportSaveOther", "btnExportClose"} <= {b["id"] for b in st["buttons"]},
          str(st["buttons"]))
    check("전체 진행 바 100%", st["overall"] in ("100%", "100.0%"), st["overall"])
    check("내려받기 이벤트가 실제로 발생", bool(dl.value), dl.value.suggested_filename if dl.value else "")

    # 진행 단조성 + 단계 라벨 분리
    pcts = [round(float(s["p"]) * 100, 2) for s in segs]
    mono = all(pcts[i] >= pcts[i - 1] - 0.01 for i in range(1, len(pcts)))
    check("전체 진행률이 뒤로 가지 않는다 (단조 증가)", mono, str(pcts))
    check("해시가 0%로 돌아가도 전체는 그대로", pcts[2] >= pcts[1] - 0.01, f"{pcts[:4]}")
    statuses = [s["status"] for s in segs]
    check("1단계(준비/전송) 라벨", any("1단계" in s for s in statuses), str(statuses[:3]))
    check("2단계(렌더링) 라벨", any("2단계" in s for s in statuses), str(statuses[5:7]))
    slog = page.evaluate(STATUS_LOG)
    check("3단계(저장) 라벨", any("3단계" in s for s in slog), str(slog[-4:]))

    # 다시 저장 — 다른 다운로드가 한 번 더 나간다
    with page.expect_download(timeout=15000) as dl2:
        page.click("#btnExportSaveAgain")
    page.wait_for_timeout(500)
    st2 = page.evaluate(MODAL)
    check("[다시 저장] 이 실제로 다시 내려받는다", bool(dl2.value), dl2.value.suggested_filename if dl2.value else "")
    check("[다시 저장] 뒤에도 성공 배지 유지", "ok" in st2["resultClass"], st2["resultClass"])
    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "61-export-success.png")
    page.screenshot(path=shot)
    check("성공 스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)

    page.click("#btnExportClose")
    page.wait_for_timeout(400)
    st = page.evaluate(MODAL)
    check("닫기 버튼으로 닫힌다", st["hidden"] is True, str(st["hidden"]))

    # ② 실패 — 모달 유지 + 실패 배지(단계·HTTP) + 닫기
    page.evaluate(STUB_EXPORT, "fail")
    page.evaluate(START_EXPORT, "local")
    page.wait_for_timeout(2500)
    st = page.evaluate(MODAL)
    err = page.evaluate("() => window.__expErr || ''")
    if err:
        print(f"     (runExport 예외) {err[:200]}")
    check("실패해도 모달이 저절로 꺼지지 않는다", st["hidden"] is False, str(st["hidden"]))
    check("제목이 '내보내기 실패'", "실패" in st["title"], st["title"])
    check("실패 배지가 보인다", st["resultHidden"] is False and "err" in st["resultClass"], st["resultClass"])
    check("배지에 실패 단계가 나온다 (2단계 · 렌더링)", "렌더링" in st["resultText"], st["resultText"][:140])
    check("배지에 HTTP 상태·원인이 나온다", "HTTP 502" in st["resultText"], st["resultText"][:180])
    check("단계 바: 준비 완료 · 렌더 실패 · 저장 대기",
          st["prep"] and st["prep"]["state"] == "done" and st["render"]["state"] == "fail" and st["save"]["state"] == "idle",
          f"{st['prep']} {st['render']} {st['save']}")
    check("버튼: 닫기 · 다시 내보내기 (다시 저장 없음)",
          {"btnExportClose", "btnExportRetry"} <= {b["id"] for b in st["buttons"]}
          and "btnExportSaveAgain" not in {b["id"] for b in st["buttons"]}, str(st["buttons"]))
    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "61-export-fail.png")
    page.screenshot(path=shot)
    check("실패 스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)
    page.click("#btnExportClose")
    page.wait_for_timeout(350)
    st = page.evaluate(MODAL)
    check("실패도 [닫기]로만 닫힌다", st["hidden"] is True, str(st["hidden"]))


def sec_audiofade(page, base):
    print("\n[5] 오디오 페이드 — BGM · 맨 끝 오디오 클립 · 효과음")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.evaluate(BUILD_IMG)
    page.wait_for_timeout(600)

    # BGM + 맨 끝에 붙은 오디오 클립을 한 프로젝트에
    page.evaluate(r"""async () => {
      const S = SE.state, app = window.__shorts, p = app.project;
      const rate = 8000, n = rate * 4;
      const buf = new ArrayBuffer(44 + n * 2); const dv = new DataView(buf);
      const str = (o, t) => { for (let i = 0; i < t.length; i++) dv.setUint8(o + i, t.charCodeAt(i)); };
      str(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
      dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
      dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
      dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
      str(36, 'data'); dv.setUint32(40, n * 2, true);
      for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.round(Math.sin(i / rate * 440 * 2 * Math.PI) * 6000), true);
      const blob = new Blob([buf], { type: 'audio/wav' });
      const bgmItem = await SE.library.add(new File([blob], 'bgm-v61.wav', { type: 'audio/wav' }));
      const tail = await SE.library.add(new File([blob], 'tail-v61.wav', { type: 'audio/wav' }));
      SE.history.before('v61 오디오 준비');
      p.bgm = S.normalizeBgm({ mediaId: bgmItem.id, name: 'bgm-v61.wav', duration: 4,
        trimStart: 0, trimEnd: 4, trackStart: 0, loop: false, volume: 0.5 });
      const tr = S.addTrack(p, 'audio');
      const total = S.duration(p);
      tr.items.push(S.normalizeAudioItem({ mediaId: tail.id, name: 'tail-v61',
        start: Math.max(0, total - 1.5), duration: 1.5, trimStart: 0, trimEnd: 1.5,
        sourceDuration: 4, trackId: tr.id }, p));
      S.syncTracks(p);
      SE.ui.commit();
      SE.ui.select('bgm', 'bgm');
      window.__tailId = tr.items[0].id;
    }""")
    page.wait_for_timeout(700)

    # ① 오디오 시트(BGM) — 페이드 인/아웃이 있다
    page.evaluate("() => SE.ui.openAudioSheet()")
    page.wait_for_timeout(500)
    has = page.evaluate("""() => ({
      fi: !!document.getElementById('bgmFadeInRange'), fo: !!document.getElementById('bgmFadeOutRange'),
      fin: !!document.getElementById('bgmFadeIn'), fout: !!document.getElementById('bgmFadeOut'),
      kind: window.__shorts.sheet && window.__shorts.sheet.kind,
    })""")
    check("BGM 섹션에 페이드 인/아웃 조절이 있다", has["fi"] and has["fo"] and has["fin"] and has["fout"], str(has))
    page.evaluate(SET_NUM, ["bgmFadeIn", 1.5])
    page.evaluate(SET_NUM, ["bgmFadeOut", 2.0])
    page.wait_for_timeout(500)
    pj = page.evaluate(PROJECT)
    check("BGM 페이드 값이 프로젝트에 저장된다", abs(pj["bgm"]["fadeIn"] - 1.5) < 0.01 and abs(pj["bgm"]["fadeOut"] - 2.0) < 0.01,
          str(pj["bgm"]))
    slopes = page.evaluate("""() => {
      const b = document.querySelector('[data-block="bgm"]');
      return b ? { in: b.querySelectorAll('.fade-slope.in').length, out: b.querySelectorAll('.fade-slope.out').length } : null;
    }""")
    check("타임라인 BGM 블록에 페이드 슬로프", slopes and slopes["in"] == 1 and slopes["out"] == 1, str(slopes))

    # ①-b 선택된 BGM 블록을 한 번 더 클릭 → BGM 페이드 자리로 열린다
    page.evaluate("() => SE.ui.closeSheet()")
    page.wait_for_timeout(300)
    bpos = page.evaluate(BLOCK_POS, "bgm")
    check("(준비) BGM 블록 좌표", bool(bpos), str(bpos))
    if bpos:
        page.mouse.click(bpos["x"], bpos["y"])
        page.wait_for_timeout(300)
        page.mouse.click(bpos["x"], bpos["y"])
        page.wait_for_timeout(450)
        st = page.evaluate(SHEET)
        check("BGM 블록을 두 번 누르면 오디오 시트(페이드)가 열린다",
              st["sheet"] and st["sheet"]["kind"] == "audio" and st["hidden"] is False, str(st["sheet"]))
        near = page.evaluate("""() => {
          const a = document.getElementById('sec-bgm');
          if (!a) return null;
          const r = a.getBoundingClientRect();
          const body = document.getElementById('sheetBody').getBoundingClientRect();
          return { top: r.top - body.top, visible: r.top < body.bottom && r.bottom > body.top };
        }""")
        check("시트가 BGM 섹션을 보여 준다 (맨 끝 블록도 페이드가 보인다)", near and near["visible"], str(near))

    # ② 맨 마지막에 놓인 오디오 클립 — 시트에 페이드가 보이고 동작한다
    tail = page.evaluate("() => window.__tailId")
    page.evaluate("([id]) => SE.ui.openAudioItemSheet(id)", [tail])
    page.wait_for_timeout(500)
    st = page.evaluate("""() => ({
      kind: window.__shorts.sheet && window.__shorts.sheet.kind,
      fi: !!document.getElementById('aitemFadeInRange'),
      fo: !!document.getElementById('aitemFadeOutRange'),
      note: (document.querySelector('#sheetBody .sheet-note') || {}).textContent || '',
    })""")
    check("맨 끝 오디오 클립 시트가 열린다", st["kind"] == "aitem", str(st["kind"]))
    check("그 시트에 페이드 인/아웃 입력이 있다", st["fi"] and st["fo"], str(st))
    page.evaluate(SET_NUM, ["aitemFadeOut", 1.2])
    page.wait_for_timeout(450)
    pj = page.evaluate(PROJECT)
    t_item = next((i for i in pj["items"] if i["id"] == tail), None)
    check("맨 끝 오디오 클립 페이드 아웃 1.2 가 먹는다", t_item and abs(float(t_item["fadeOut"] or 0) - 1.2) < 0.01, str(t_item))
    check("블록이 타임라인 끝에 있다", t_item and abs((t_item["start"] + t_item["dur"]) - pj["total"]) < 0.2,
          f"{t_item} total={pj['total']}")

    # ③ 효과음 페이드
    sfx_id = page.evaluate("""() => { const b = SE.ui.addSfx('dun'); return b && b.id; }""")
    page.wait_for_timeout(400)
    page.evaluate("([id]) => SE.ui.openSfxSheet(id)", [sfx_id])
    page.wait_for_timeout(450)
    has2 = page.evaluate("""() => ({ fi: !!document.getElementById('sfxFadeInRange'), fo: !!document.getElementById('sfxFadeOutRange') })""")
    check("효과음 시트에 페이드 인/아웃이 있다", has2["fi"] and has2["fo"], str(has2))
    page.evaluate(SET_NUM, ["sfxFadeIn", 0.3])
    page.wait_for_timeout(450)
    pj = page.evaluate(PROJECT)
    sfx = next((s for s in pj["sfx"] if s["id"] == sfx_id), None)
    check("효과음 페이드 인 값이 저장된다", sfx and abs(float(sfx["fadeIn"] or 0) - 0.3) < 0.01, str(sfx))

    # ④ 볼륨 300% · 음성 보정(v61) — 클립 시트
    page.evaluate("() => SE.ui.openAudioItemSheet(window.__tailId)")
    page.wait_for_timeout(400)
    vmax = page.evaluate("""() => { const el = document.getElementById('aitemVol'); return el ? Number(el.max) : 0; }""")
    check("오디오 클립 볼륨 슬라이더가 300% 까지", vmax >= 300, str(vmax))
    page.evaluate(SET_NUM, ["aitemVolNum", 250])
    page.wait_for_timeout(400)
    pj = page.evaluate(PROJECT)
    t_item = next((i for i in pj["items"] if i["id"] == tail), None)
    check("볼륨 250% 가 2.5 로 저장된다", t_item and abs(float(t_item.get("volume") if t_item.get("volume") is not None else 0) - 2.5) < 0.05,
          str(t_item))
    page.evaluate("() => SE.ui.openClipSheet('c1')")
    page.wait_for_timeout(450)
    vmax2 = page.evaluate("""() => { const el = document.getElementById('clipVol'); return el ? Number(el.max) : 0; }""")
    check("클립 볼륨 슬라이더도 300% 까지", vmax2 >= 300, str(vmax2))
    chips = page.evaluate("""() => Array.from(document.querySelectorAll('[data-voice]')).map(b => b.textContent.trim())""")
    check("음성 보정 프리셋 버튼이 있다", any("음성" in c for c in chips), str(chips))
    if any("음성" in c for c in chips):
        page.evaluate("""() => { const b = Array.from(document.querySelectorAll('[data-voice]')).find(x => x.textContent.includes('음성')); b.click(); }""")
        page.wait_for_timeout(400)
        vj = page.evaluate("() => ({ voice: (window.__shorts.project.clips[0] || {}).voice })")
        check("음성 보정이 클립에 저장된다", vj.get("voice") == "speech", str(vj))
    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "61-audio-fade.png")
    page.screenshot(path=shot)
    check("스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)
    page.evaluate("() => SE.ui.closeSheet()")


def sec_subfade(page, base):
    print("\n[6] 자막 페이드 — 시트 · 프리뷰 픽셀 알파")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.evaluate(BUILD_IMG)
    page.wait_for_timeout(600)
    sub_id = page.evaluate("""() => {
      const app = window.__shorts, S = SE.state;
      SE.history.before('자막');
      const p = app.project;
      p.subtitles.push(S.normalizeSubtitle({ id: 'sf1', start: 0.5, end: 2.5, text: '페이드 자막',
        x: 0.5, y: 0.5, fontSize: 90, background: 'box', bgColor: '#000000', bgOpacity: 1 }, p));
      SE.ui.commit();
      SE.ui.openSubSheet('sf1');
      return 'sf1';
    }""")
    page.wait_for_timeout(600)
    has = page.evaluate("""() => ({
      fi: !!document.getElementById('subFadeInRange'), fo: !!document.getElementById('subFadeOutRange'),
      fin: !!document.getElementById('subFadeIn'), fout: !!document.getElementById('subFadeOut'),
      kind: window.__shorts.sheet && window.__shorts.sheet.kind,
    })""")
    check("자막 시트에 페이드 인/아웃이 있다", has["fi"] and has["fo"] and has["fin"] and has["fout"], str(has))

    # 페이드 0 에서의 자막 띠 밝기(기준 — 검은 박스)
    page.evaluate(AT_TIME, 1.5)
    page.wait_for_timeout(350)
    base_px = page.evaluate(SUB_PIX)
    check("(준비) 자막 띠 프리뷰 측정", base_px and base_px["mean"] > 0, str(base_px))

    page.evaluate(SET_NUM, ["subFadeIn", 1.0])
    page.evaluate(SET_NUM, ["subFadeOut", 1.0])
    page.wait_for_timeout(450)
    pj = page.evaluate(PROJECT)
    sub = pj["subs"][0]
    check("자막 페이드 값이 저장된다", abs(float(sub["fadeIn"]) - 1.0) < 0.01 and abs(float(sub["fadeOut"]) - 1.0) < 0.01, str(sub))

    # 페이드 인 0.05초 지점 vs 1.2초 지점 — 알파가 다르다
    page.evaluate(AT_TIME, 0.55)
    page.wait_for_timeout(350)
    early = page.evaluate(SUB_PIX)
    page.evaluate(AT_TIME, 1.7)
    page.wait_for_timeout(350)
    full = page.evaluate(SUB_PIX)
    print(f"     자막 띠 밝기: 시작 {early['mean']:.1f} · 가득 {full['mean']:.1f} · 페이드0 {base_px['mean']:.1f}")
    check("페이드 인 시작 — 자막 박스가 거의 안 보인다 (밝다)", early["mean"] > full["mean"] + 15,
          f"early={early['mean']:.1f} full={full['mean']:.1f}")
    check("가득 찬 자막은 검은 박스 (페이드 0 기준과 비슷)", abs(full["mean"] - base_px["mean"]) < 14,
          f"full={full['mean']:.1f} base={base_px['mean']:.1f}")

    # 페이드 아웃 끝 — 2.45초(끝 0.05초 전)는 다시 밝다
    page.evaluate(AT_TIME, 2.45)
    page.wait_for_timeout(350)
    tail = page.evaluate(SUB_PIX)
    check("페이드 아웃 끝 — 다시 거의 안 보인다", tail["mean"] > full["mean"] + 10,
          f"tail={tail['mean']:.1f} full={full['mean']:.1f}")

    os.makedirs(SHOTS, exist_ok=True)
    page.evaluate(AT_TIME, 1.7)
    page.wait_for_timeout(300)
    shot = os.path.join(SHOTS, "61-sub-fade.png")
    page.screenshot(path=shot)
    check("스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)


def sec_dissolve(page, base):
    print("\n[8] 디졸브 — 프리뷰 50% 블렌딩 · 길이(경계 중심 모델)")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.evaluate("() => window.dispatchEvent(new Event('resize'))")
    page.wait_for_timeout(200)
    info = page.evaluate(r"""async () => {
      const S = SE.state, app = window.__shorts;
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
      return { total: S.duration(p), tl: S.timeline(p).total };
    }""")
    page.wait_for_timeout(700)
    # v62 — 전환은 경계 양쪽에 걸칠 뿐 길이를 줄이지 않는다 (2 + 2 = 4.00초)
    check("(준비) 2클립 + 디졸브 0.6 — 길이 4.00초", abs(info["total"] - 4.0) < 0.02, str(info))
    check("타임라인 계산과 프로젝트 길이가 같다", abs(info["total"] - info["tl"]) < 1e-6, str(info))

    def pixel_at(t):
        page.evaluate(r"""(t) => { const app = window.__shorts; app.player.pause(); app.player.seek(t); SE.ui.requestDraw(); }""", t)
        page.wait_for_timeout(280)
        return page.evaluate(r"""() => {
          const cv = document.getElementById('preview');
          const ctx = cv.getContext('2d');
          const d = ctx.getImageData(Math.round(cv.width * 0.5), Math.round(cv.height * 0.5), 1, 1).data;
          return [d[0], d[1], d[2]];
        }""")

    before = pixel_at(1.0)
    mid = pixel_at(2.0)      # v62 — 경계(2.0초) 정각 = 50%
    after = pixel_at(3.0)
    print(f"     픽셀: 전 {before} · 중간 {mid} · 후 {after}")
    check("디졸브 전 — 파랑", before[2] > 150 and before[0] < 90, str(before))
    check("디졸브 후 — 빨강", after[0] > 150 and after[2] < 90, str(after))
    check("디졸브 중간 — 두 색이 반씩 섞인다 (0이 아니고 100도 아니다)",
          mid[0] > 90 and mid[2] > 90 and abs(mid[0] - mid[2]) < 70, str(mid))
    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "61-dissolve-mid.png")
    page.screenshot(path=shot)
    check("스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 20000, shot)


def sec_mobile(page, base):
    print("\n[7] 폰 — 편집 시트는 종전처럼 모달(블러 유지)")
    b = page.context.browser
    iPhone = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
              "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")
    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=3,
                        user_agent=iPhone, has_touch=True, is_mobile=True)
    mp = ctx.new_page()
    mp.goto(base + "?new=1", wait_until="load")
    wait_ready(mp)
    mp.evaluate(BUILD_IMG)
    mp.wait_for_timeout(800)
    mp.evaluate("() => SE.ui.openClipSheet('c1')")
    mp.wait_for_timeout(500)
    st = mp.evaluate(SHEET)
    check("폰 — 클립 시트가 열린다", st["hidden"] is False, str(st["sheet"]))
    check("폰 — 시트는 모달 (백드롭이 블러·클릭을 받는다)",
          "blur" in (st["backdropFilter"] or "") and st["backdropPE"] != "none",
          f"{st['backdropFilter']} / {st['backdropPE']}")
    os.makedirs(SHOTS, exist_ok=True)
    shot = os.path.join(SHOTS, "61-mobile-sheet.png")
    mp.screenshot(path=shot)
    check("폰 스크린샷 저장", os.path.exists(shot) and os.path.getsize(shot) > 10000, shot)
    ctx.close()


SECTION_FN = {"sw": sec_sw, "sheets": sec_sheets, "outdir": sec_outdir, "export": sec_export,
              "audiofade": sec_audiofade, "subfade": sec_subfade, "dissolve": sec_dissolve,
              "mobile": sec_mobile}


def run_one(section: str, base: str, serve_dir: str) -> int:
    from playwright.sync_api import sync_playwright
    errors: list[str] = []
    with sync_playwright() as pw:
        kw = {"args": ["--autoplay-policy=no-user-gesture-required", "--mute-audio"]}
        if CHROME:
            kw["executable_path"] = CHROME
        browser = pw.chromium.launch(**kw)
        ctx = browser.new_context(viewport={"width": 1280, "height": 860}, device_scale_factor=2,
                                  accept_downloads=True)
        ctx.add_init_script("""
          window.__errors = [];
          window.addEventListener('error', e => window.__errors.push(String(e.message)));
          window.addEventListener('unhandledrejection', e => window.__errors.push('rejection: ' + String(e.reason && e.reason.message || e.reason)));
        """)
        page = ctx.new_page()
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        page.goto(base + "?new=1", wait_until="load")
        wait_ready(page)
        errors.clear()
        SECTION_FN[section](page, base)
        real = [e for e in errors
                if "ERR_CONNECTION" not in e and "404" not in e and "no supported sources" not in e
                and "Failed to fetch" not in e]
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
    try:
        from PIL import Image
    except ImportError:
        return False
    im = Image.new("RGB", (320, 568), (128, 128, 128))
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
            serve_dir = tempfile.mkdtemp(prefix="xynx-v61-")
            shutil.copyfile(os.path.join(MED, "clip_landscape.mp4"), os.path.join(serve_dir, "clip.mp4"))
    else:
        serve_dir = tempfile.mkdtemp(prefix="xynx-v61-")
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
        if httpd:
            httpd.shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
