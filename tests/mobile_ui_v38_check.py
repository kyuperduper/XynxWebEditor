#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v38 모바일 UI 5종 + 상단 배경 정리 검증 (Playwright Chromium · 데스크톱 1280×800 · 모바일 390×844)

확인 항목
  1. 모바일(≤820px) 타임라인 헤더: .tl-tools(V/C) 숨김 · 같은 자리에 #btnTlUndo/#btnTlRedo
     · disabled 상태가 상단 #btnUndo/#btnRedo 와 함께 동기화 · 누르면 실제 실행취소/다시실행 + 토스트
     · 데스크톱(>820px)은 반대로 V/C 만 보인다
  2. 하단 '분할' 을 누르면 바로 오른쪽에 '삭제'(#btnSplitDelete)가 나타난다
     · 그 버튼으로 삭제하면 클립이 줄고 다시 숨는다 · 다른 편집 명령·선택 해제에서도 숨는다
  3. 선택 클립 삭제 후 플레이헤드가 앞 클립의 끝으로 (지운 클립이 첫 클립이면 0초, 빈 타임라인이면 0초)
  4. PIP 추가 → 삭제 → 즉시 새로고침(reload) 해도 삭제된 PIP 가 되살아나지 않는다 (즉시 저장)
  5. 일반 토스트는 쌓이지 않고 한 슬롯에서 제자리 교체 (노드 1개 · 글자·타이머 갱신)
  6. 상단 그라데이션/흐림 제거 — html·body·.topbar 모두 --bg(#090b10) 단색,
     body 배경에 radial-gradient 없음, .topbar 에 backdrop-filter 없음, theme-color 도 같은 값

사용:
  python3 tests/mobile_ui_v38_check.py [--shot]
필요: playwright(python) + chromium
환경변수: XYNX_CHROME (chromium 실행 파일 경로) · XYNX_CHROME_ARGS (추가 실행 인자)
"""
from __future__ import annotations

import argparse
import http.server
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
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")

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
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=30000)
    page.wait_for_timeout(300)


def clear_all(page) -> None:
    page.evaluate("async () => { await SE.ui.clearSavedState({}); }")
    page.evaluate("""async () => {
      try { await SE.storage.clearAll(); } catch (e) {}
      try { localStorage.clear(); } catch (e) {}
    }""")
    page.reload(wait_until="load")
    wait_ready(page)


DOCK_PROBE = """() => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
  const tools = document.querySelector('.tl-tools');
  const hist = document.querySelector('.tl-hist');
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
    return {left: +r.left.toFixed(1), right: +r.right.toFixed(1), top: +r.top.toFixed(1),
            w: +r.width.toFixed(1), h: +r.height.toFixed(1)}; };
  return {
    toolsVisible: vis(tools), histVisible: vis(hist),
    toolsBox: box(tools), histBox: box(hist),
    dockHead: box(document.querySelector('.dock-head')),
    dockBody: box(document.querySelector('.dock-body')),
    undo: {disabled: document.getElementById('btnUndo').disabled},
    redo: {disabled: document.getElementById('btnRedo').disabled},
    tlUndo: {disabled: document.getElementById('btnTlUndo').disabled, box: box(document.getElementById('btnTlUndo'))},
    tlRedo: {disabled: document.getElementById('btnTlRedo').disabled, box: box(document.getElementById('btnTlRedo'))},
    docW: document.documentElement.scrollWidth, vw: innerWidth,
  };
}"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/32-mobile-ui-cleanup.png 저장")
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

        # ── 데스크톱 1280×800 ─────────────────────────────────────────
        dctx = browser.new_context(viewport={"width": 1280, "height": 800})
        page = dctx.new_page()
        page.on("console", lambda m: errors.append("desktop: " + m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append("desktop pageerror: " + str(e)))
        page.goto(base, wait_until="load")
        wait_ready(page)
        clear_all(page)

        print("\n[데스크톱 1280×800 — V/C 도구 유지 · 모바일 Undo/Redo 숨김]")
        d = page.evaluate(DOCK_PROBE)
        check("데스크톱: .tl-tools(V/C) 보인다", d["toolsVisible"], f"{d['toolsBox']}")
        check("데스크톱: 모바일 Undo/Redo(.tl-hist) 숨김", not d["histVisible"], f"{d['histBox']}")
        check("데스크톱: 가로 넘침 없음", d["docW"] <= d["vw"] + 1, f"{d['docW']}/{d['vw']}")

        print("\n[데스크톱 — 상단 배경은 순수 단색 (그라데이션·흐림 없음)]")
        bg = page.evaluate("""() => {
          const html = getComputedStyle(document.documentElement);
          const body = getComputedStyle(document.body);
          const top = getComputedStyle(document.querySelector('.topbar'));
          const meta = document.querySelector('meta[name="theme-color"]');
          return {htmlBg: html.backgroundColor, htmlImg: html.backgroundImage,
                  bodyBg: body.backgroundColor, bodyImg: body.backgroundImage,
                  topBg: top.backgroundColor, topImg: top.backgroundImage,
                  topFilter: top.backdropFilter || top.webkitBackdropFilter || 'none',
                  theme: meta ? meta.getAttribute('content') : ''};
        }""")
        check("body 배경에 그라데이션 없음 (background-image:none)", bg["bodyImg"] == "none", bg["bodyImg"])
        check("html·body·topbar 가 같은 단색 #090b10",
              bg["htmlBg"] == bg["bodyBg"] == bg["topBg"] == "rgb(9, 11, 16)",
              f"{bg['htmlBg']} / {bg['bodyBg']} / {bg['topBg']}")
        check("topbar 에 backdrop-filter 없음", bg["topFilter"] in ("none", ""), bg["topFilter"])
        check("theme-color = #090b10", bg["theme"].lower() == "#090b10", bg["theme"])

        # ── 모바일 390×844 ───────────────────────────────────────────
        mctx = browser.new_context(viewport={"width": 390, "height": 844},
                                   device_scale_factor=2, is_mobile=True, has_touch=True)
        m = mctx.new_page()
        m.on("console", lambda msg: errors.append("mobile: " + msg.text) if msg.type == "error" else None)
        m.on("pageerror", lambda e: errors.append("mobile pageerror: " + str(e)))
        m.goto(base, wait_until="load")
        wait_ready(m)
        clear_all(m)
        m.add_style_tag(content=":root{--sat:47px;--sab:34px;--sal:0px;--sar:0px}")

        print("\n[모바일 390×844 — 타임라인 헤더 V/C 자리에 Undo/Redo]")
        d = m.evaluate(DOCK_PROBE)
        check("모바일: .tl-tools(V/C) 숨김", not d["toolsVisible"], f"{d['toolsBox']}")
        check("모바일: Undo/Redo 보인다", d["histVisible"] and d["tlUndo"]["box"]["w"] > 0
              and d["tlRedo"]["box"]["w"] > 0, f"{d['histBox']}")
        check("모바일: Undo/Redo 가 dock-head 왼쪽(트랙 헤더 위)에 있다",
              d["histBox"]["left"] < d["vw"] * 0.35 and abs(d["histBox"]["top"] - d["dockHead"]["top"]) < 4,
              f"left={d['histBox']['left']} top={d['histBox']['top']} headTop={d['dockHead']['top']}")
        check("모바일: dock-head 안에서 넘치지 않는다",
              d["histBox"]["right"] <= d["dockHead"]["right"] + 1, f"{d['histBox']['right']} ≤ {d['dockHead']['right']}")
        check("모바일: 가로 넘침 없음", d["docW"] <= d["vw"] + 1, f"{d['docW']}/{d['vw']}")
        check("모바일: 처음엔 Undo/Redo 둘 다 비활성",
              d["tlUndo"]["disabled"] and d["tlRedo"]["disabled"])
        check("모바일: 상단바 버튼과 상태 동기화", d["undo"]["disabled"] == d["tlUndo"]["disabled"]
              and d["redo"]["disabled"] == d["tlRedo"]["disabled"], str(d))

        # 클립 2개 — 분할·삭제·헤드 이동·Undo/Redo 를 실제로 한다
        m.set_input_files("#fileMedia", [CLIP_L, CLIP_P])
        m.wait_for_function("window.__shorts.project.clips.length === 2", timeout=40000)
        m.wait_for_timeout(700)
        m.evaluate("() => { SE.ui.select(null, null); }")
        m.wait_for_timeout(200)
        d = m.evaluate(DOCK_PROBE)
        check("클립 추가 후 Undo 활성 (모바일·상단바 동기화)",
              not d["tlUndo"]["disabled"] and not d["undo"]["disabled"], str(d["tlUndo"]))

        # ── 2. 분할 → 바로 오른쪽 '삭제' ─────────────────────────────
        print("\n[분할 → 오른쪽 '삭제' 노출 → 그 자리에서 삭제]")
        m.evaluate("() => { window.__shorts.player.seek(1.2); }")
        m.wait_for_timeout(150)
        before = m.evaluate("() => ({clips: window.__shorts.project.clips.length, t: window.__shorts.player.currentTime()})")
        m.click(".ctx-btn[data-cmd='split']")
        m.wait_for_function(f"window.__shorts.project.clips.length === {before['clips'] + 1}", timeout=8000)
        m.wait_for_timeout(400)
        sd = m.evaluate("""() => {
          const b = document.getElementById('btnSplitDelete');
          const sp = document.querySelector('.ctx-btn[data-cmd="split"]');
          const r = b.getBoundingClientRect(), s = sp.getBoundingClientRect();
          return {visible: !b.hidden && r.width > 0, left: +r.left.toFixed(1), right: +r.right.toFixed(1),
                  splitRight: +s.right.toFixed(1), splitLeft: +s.left.toFixed(1), w: +r.width.toFixed(1),
                  label: b.textContent.trim(), cmd: b.dataset.cmd,
                  clips: window.__shorts.project.clips.length, sel: window.__shorts.selection.kind,
                  api: SE.ui.splitDeleteVisible()};
        }""")
        check("분할 후 '삭제' 버튼이 나타난다", sd["visible"] and sd["api"], str(sd))
        check("'삭제' 버튼이 '분할' 바로 오른쪽", sd["left"] >= sd["splitRight"] - 2
              and sd["left"] - sd["splitRight"] < 90, f"split {sd['splitLeft']}~{sd['splitRight']} · del {sd['left']}~{sd['right']}")
        check("'삭제' 버튼 라벨·명령", sd["label"] == "삭제" and sd["cmd"] == "delete", f"{sd['label']}/{sd['cmd']}")

        # 분할 결과: 같은 클립이 둘로 — 두 번째가 선택돼 있어야 삭제가 의미 있다
        m.evaluate("""() => {
          /* 첫 클립을 선택한 상태에서 '분할' — 뒤쪽 반쪽이 선택된다 */
          window.__shorts.player.seek(1.2);
        }""")
        m.wait_for_timeout(100)
        clips_before_del = m.evaluate("() => window.__shorts.project.clips.length")
        m.click("#btnSplitDelete")
        m.wait_for_timeout(500)
        after_del = m.evaluate("""() => ({clips: window.__shorts.project.clips.length,
          hidden: document.getElementById('btnSplitDelete').hidden,
          api: SE.ui.splitDeleteVisible()})""")
        check("'삭제' 를 누르면 선택 클립이 지워진다",
              after_del["clips"] == clips_before_del - 1, f"{clips_before_del} → {after_del['clips']}")
        check("삭제 뒤 그 버튼은 다시 숨는다", after_del["hidden"] and not after_del["api"], str(after_del))

        # 다른 편집 명령·선택 해제에서도 숨는다
        m.evaluate("() => { window.__shorts.player.seek(0.4); }")
        m.click(".ctx-btn[data-cmd='split']")
        m.wait_for_timeout(400)
        shown = m.evaluate("() => SE.ui.splitDeleteVisible()")
        m.click(".ctx-btn[data-cmd='ratio']")
        m.wait_for_timeout(350)
        hidden_by_cmd = m.evaluate("() => SE.ui.splitDeleteVisible()")
        m.evaluate("() => { SE.ui.closeSheet(); }")
        m.wait_for_timeout(250)
        m.evaluate("() => { SE.ui.showSplitDelete(true); SE.ui.select(null, null); }")
        m.wait_for_timeout(200)
        hidden_by_clear = m.evaluate("() => SE.ui.splitDeleteVisible()")
        check("분할 뒤 '삭제' 노출 → 다른 명령(비율)에서 숨김", shown and not hidden_by_cmd,
              f"shown={shown} afterCmd={hidden_by_cmd}")
        check("선택을 풀면 '삭제' 숨김", not hidden_by_clear, str(hidden_by_clear))

        # ── 3. 클립 삭제 후 헤드 위치 (사용자 규칙) ─────────────────────
        print("\n[클립 삭제 → 앞 클립의 끝(첫 클립이면 0초)으로]")
        m.evaluate("""() => {
          const S = window.SE.state;
          const p = S.fromJSON({
            app: 'shorts-editor', version: 3, aspect: '9:16',
            output: {width: 1080, height: 1920, fps: 30, crf: 18, preset: 'medium'},
            audio: {volume: 1, muted: false},
            bgm: {volume: .3, loop: true, muted: false, name: '', mediaId: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0},
            clips: [0, 1, 2, 3].map(i => ({id: 'k' + i, kind: 'image', mediaId: '', name: 'c' + i + '.png',
              start: 0, end: 2, speed: 1, crop: {zoom: 1, panX: 0, panY: 0},
              filter: {preset: 'none', brightness: 0, contrast: 1, saturation: 1},
              transition: {type: 'none', duration: 0}})),
            tracks: [{id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips', items: []}],
            subtitles: [], pips: [], sfx: [],
          });
          SE.ui.applyProject(p);
          window.__shorts.player.seek(5.0);
        }""")
        m.wait_for_timeout(400)
        r = m.evaluate("""() => {
          const app = window.__shorts, S = window.SE.state;
          /* 두 번째 클립(2~4초) 삭제 → 앞 클립(0~2초)의 끝 = 2.0초 */
          const expect = S.clipEnd(app.project, app.project.clips[0]);
          SE.ui.select('clip', app.project.clips[1].id);
          SE.ui.deleteSelection();
          return {t: +app.player.currentTime().toFixed(3), expect: +expect.toFixed(3),
                  clips: app.project.clips.length};
        }""")
        check("중간 클립 삭제 → 앞 클립의 끝(2.0s)으로", abs(r["t"] - r["expect"]) < 0.06 and abs(r["expect"] - 2.0) < 0.01,
              f"t={r['t']} 기대={r['expect']} clips={r['clips']}")
        r = m.evaluate("""() => {
          const app = window.__shorts;
          /* 첫 클립 삭제 → 0초 */
          SE.ui.select('clip', app.project.clips[0].id);
          SE.ui.deleteSelection();
          return {t: +app.player.currentTime().toFixed(3), clips: app.project.clips.length};
        }""")
        check("첫 클립 삭제 → 0초", abs(r["t"]) < 0.02 and r["clips"] == 2, f"t={r['t']} clips={r['clips']}")
        r = m.evaluate("""() => {
          const app = window.__shorts, S = window.SE.state;
          /* 마지막 클립 삭제 → 앞(마지막으로 남는) 클립의 끝 */
          const expect = S.clipEnd(app.project, app.project.clips[app.project.clips.length - 2]);
          SE.ui.select('clip', app.project.clips[app.project.clips.length - 1].id);
          SE.ui.deleteSelection();
          return {t: +app.player.currentTime().toFixed(3), expect: +expect.toFixed(3),
                  clips: app.project.clips.length};
        }""")
        check("마지막 클립 삭제 → 남은 앞 클립의 끝(2.0s)",
              abs(r["t"] - r["expect"]) < 0.06 and abs(r["expect"] - 2.0) < 0.01,
              f"t={r['t']} 기대={r['expect']} clips={r['clips']}")
        r = m.evaluate("""() => {
          const app = window.__shorts;
          while (app.project.clips.length) { SE.ui.select('clip', app.project.clips[0].id); SE.ui.deleteSelection(); }
          return {t: +app.player.currentTime().toFixed(3), clips: app.project.clips.length};
        }""")
        check("남은 클립이 없으면 0초로", r["clips"] == 0 and abs(r["t"]) < 0.02, str(r))

        # ── Undo/Redo 실제 동작 (모바일 헤더 버튼) ───────────────────
        print("\n[모바일 헤더 Undo/Redo 실동작]")
        u = m.evaluate("""() => {
          const app = window.__shorts;
          SE.ui.applyProject(SE.state.fromJSON({
            app: 'shorts-editor', version: 3, aspect: '9:16',
            output: {width: 1080, height: 1920, fps: 30, crf: 18, preset: 'medium'},
            audio: {volume: 1, muted: false},
            bgm: {volume: .3, loop: true, muted: false, name: '', mediaId: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0},
            clips: [0, 1].map(i => ({id: 'u' + i, kind: 'image', mediaId: '', name: 'u' + i,
              start: 0, end: 2, speed: 1, crop: {zoom: 1, panX: 0, panY: 0},
              filter: {preset: 'none', brightness: 0, contrast: 1, saturation: 1},
              transition: {type: 'none', duration: 0}})),
            tracks: [{id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips', items: []}],
            subtitles: [], pips: [], sfx: [],
          }));
          return {clips: app.project.clips.length,
                  undoDisabled: document.getElementById('btnTlUndo').disabled};
        }""")
        m.wait_for_timeout(300)
        m.evaluate("() => { window.__shorts.player.seek(1.0); }")
        m.click(".ctx-btn[data-cmd='split']")
        m.wait_for_timeout(400)
        split_n = m.evaluate("() => window.__shorts.project.clips.length")
        m.click("#btnTlUndo")
        m.wait_for_timeout(500)
        undone = m.evaluate("""() => ({clips: window.__shorts.project.clips.length,
          toast: (document.querySelector('#toastWrap .toast') || {}).textContent || '',
          redoOn: !document.getElementById('btnTlRedo').disabled,
          undoOn: !document.getElementById('btnTlUndo').disabled})""")
        check("모바일 Undo 버튼이 분할을 되돌린다", undone["clips"] == split_n - 1, f"{split_n} → {undone['clips']}")
        check("Undo 토스트가 뜬다", "실행취소" in undone["toast"], undone["toast"])
        check("Undo 뒤 Redo 활성 (상단바와 동기화)",
              undone["redoOn"] and not m.evaluate("() => document.getElementById('btnRedo').disabled"),
              str(undone))
        m.click("#btnTlRedo")
        m.wait_for_timeout(500)
        redone = m.evaluate("""() => ({clips: window.__shorts.project.clips.length,
          toast: (document.querySelector('#toastWrap .toast') || {}).textContent || ''})""")
        check("모바일 Redo 버튼이 분할을 다시 적용", redone["clips"] == split_n, f"{redone['clips']} / {split_n}")
        check("Redo 토스트가 뜬다", "다시실행" in redone["toast"], redone["toast"])

        # ── 5. 토스트 단일 슬롯 ─────────────────────────────────────
        print("\n[토스트 — 쌓이지 않고 제자리 교체]")
        m.evaluate("""() => {
          document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
          SE.ui.toast('첫 번째 안내', '', 3000);
          SE.ui.toast('두 번째 안내', 'ok', 3000);
          SE.ui.toast('세 번째 안내', '', 3000);
        }""")
        m.wait_for_timeout(250)
        tst = m.evaluate("""() => {
          const list = [...document.querySelectorAll('#toastWrap .toast')];
          return {n: list.length, text: list.map(el => el.textContent), cls: list.map(el => el.className)};
        }""")
        check("토스트 노드가 1개만 남는다 (중복 스택 없음)", tst["n"] == 1, f"{tst['n']}개 · {tst['text']}")
        check("마지막 글자로 제자리 교체", tst["text"] == ["세 번째 안내"], str(tst["text"]))
        m.wait_for_timeout(3200)
        gone = m.evaluate("() => document.querySelectorAll('#toastWrap .toast').length")
        check("타이머가 리셋돼 마지막 토스트도 제때 사라진다", gone == 0, f"{gone}개 남음")
        # 오류는 자기 자리 — 뒤이은 성공 안내가 덮어 버리지 않는다
        m.evaluate("""() => {
          document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
          SE.ui.toast('파일을 열지 못했습니다', 'err', 3000);
          SE.ui.toast('클립을 추가했습니다.', 'ok', 3000);
        }""")
        m.wait_for_timeout(250)
        tst2 = m.evaluate("() => [...document.querySelectorAll('#toastWrap .toast')].map(e => e.textContent)")
        check("오류 토스트는 뒤 성공 안내에 덮이지 않는다 (오류 슬롯 따로 · 총 2개)",
              sorted(tst2) == sorted(['파일을 열지 못했습니다', '클립을 추가했습니다.']), str(tst2))

        # ── 4. PIP 추가 → 삭제 → 즉시 새로고침 ──────────────────────
        print("\n[PIP 추가 → 삭제 → 즉시 새로고침 (되살아나지 않음)]")
        m.set_input_files("#fileMedia", [CLIP_L])
        m.wait_for_function("window.__shorts.project.clips.length >= 1", timeout=40000)
        m.wait_for_timeout(900)
        m.evaluate("() => { SE.ui.closeSheet(); }")
        m.set_input_files("#filePip", PHOTO)
        m.wait_for_function("window.__shorts.project.pips.length === 1", timeout=40000)
        m.wait_for_timeout(700)
        check("PIP 가 타임라인에 들어간다", m.evaluate("() => window.__shorts.project.pips.length") == 1)
        m.evaluate("""() => {
          SE.ui.closeSheet();
          SE.ui.select('pip', window.__shorts.project.pips[0].id);
          SE.ui.deleteSelection();
        }""")
        pips_after_delete = m.evaluate("() => window.__shorts.project.pips.length")
        check("PIP 삭제 (즉시)", pips_after_delete == 0, str(pips_after_delete))
        # 디바운스(300ms)를 기다리지 않고 곧바로 새로고침
        m.reload(wait_until="load")
        wait_ready(m)
        m.wait_for_timeout(900)
        after_reload = m.evaluate("""() => ({pips: (window.__shorts.project.pips || []).length,
          clips: (window.__shorts.project.clips || []).length,
          stored: (() => { try { const raw = localStorage.getItem('xynx_studio_project');
            return raw ? (JSON.parse(raw).pips || []).length : -1; } catch (e) { return -2; } })()})""")
        check("새로고침 후 삭제된 PIP 가 되살아나지 않는다", after_reload["pips"] == 0, str(after_reload))
        check("새로고침 후 클립·편집은 그대로 남아 있다", after_reload["clips"] >= 1, str(after_reload))

        # ── 6. 복원 — 진행 바 깜박임 없음 · 메타데이터 캐시 ─────────────
        print("\n[복원 — 진행 바 지연 표시 · 썸네일/필름스트립/파형 캐시]")
        m.set_viewport_size({"width": 390, "height": 844})
        m.goto(base, wait_until="load")
        wait_ready(m)
        clear_all(m)
        # 첫 복원 전 기록 — 새로 열 때 바가 뜨는지 20ms 마다 샘플링
        m.add_init_script("""() => {
          window.__barSeen = false;
          const t0 = performance.now();
          const tick = () => {
            const bar = document.getElementById('importBar');
            if (bar && !bar.hidden) window.__barSeen = (window.__barSeen || document.getElementById('importBarStage').textContent || true);
            if (performance.now() - t0 < 8000) setTimeout(tick, 20);
          };
          setTimeout(tick, 0);
        }""")
        m.set_input_files("#fileMedia", [CLIP_L, CLIP_P, PHOTO])
        m.wait_for_function("window.__shorts.project.clips.length === 3", timeout=60000)
        if os.path.exists(BGM):
            m.set_input_files("#fileBgm", BGM)
            m.wait_for_function("!!window.__shorts.project.bgm.mediaId", timeout=40000)
        m.wait_for_timeout(1600)   # import bar 의 완료 표시가 사라질 때까지
        ids = m.evaluate("""() => {
          const out = [...new Set((window.__shorts.project.clips || []).map(c => c.mediaId))];
          const b = window.__shorts.project.bgm && window.__shorts.project.bgm.mediaId;
          if (b) out.push(b);
          return out.filter(Boolean);
        }""")
        cached = m.evaluate("""async (ids) => {
          const out = [];
          for (const id of ids) {
            const rec = await SE.storage.loadMedia(id);
            const it = SE.library.get(id) || {};
            out.push({id, kind: it.kind || '',
                      thumb: String((rec && rec.meta && rec.meta.thumb) || '').length,
                      strip: String((rec && rec.meta && rec.meta.strip) || '').length,
                      peaks: (rec && rec.meta && rec.meta.peaks) ? rec.meta.peaks.length : 0,
                      dur: rec && rec.meta ? rec.meta.duration : -1,
                      wh: rec && rec.meta ? [rec.meta.width, rec.meta.height] : null});
          }
          return out;
        }""", ids)
        visual_meta = [c for c in cached if c["kind"] in ("video", "image")]
        audio_meta = [c for c in cached if c["kind"] == "audio"]
        check("미디어 메타데이터가 IndexedDB 레코드에 저장된다 (영상·사진·오디오 전부)",
              len(cached) == len(ids) and all(c["thumb"] > 200 for c in visual_meta)
              and all(c["peaks"] > 0 for c in audio_meta), str(cached))
        video_meta = next((c for c in cached if c["kind"] == "video"), None)
        check("영상 메타에 duration·width·height·filmstrip 이 있다",
              bool(video_meta) and video_meta["dur"] > 0 and video_meta["wh"][0] > 0
              and video_meta["strip"] > 200, str(video_meta))
        check("오디오 메타에 파형(peaks)이 있다", not audio_meta or audio_meta[0]["peaks"] > 100,
              str(audio_meta))
        before_meta = m.evaluate("""() => {
          const out = {};
          const ids = [...new Set(window.__shorts.project.clips.map(c => c.mediaId))];
          const b = window.__shorts.project.bgm && window.__shorts.project.bgm.mediaId;
          if (b) ids.push(b);
          for (const id of ids.filter(Boolean)) {
            const it = SE.library.get(id) || {};
            out[id] = {thumb: String(it.thumb || '').length, strip: String(it.strip || '').length,
                       peaks: (it.peaks && it.peaks.length) || 0};
          }
          return out;
        }""")

        t0 = time.time()
        m.reload(wait_until="load")
        wait_ready(m)
        m.wait_for_timeout(1200)
        elapsed = time.time() - t0
        after = m.evaluate("""() => {
          const log = SE.importProgress.log();
          const ids = [...new Set((window.__shorts.project.clips || []).map(c => c.mediaId))];
          const b = window.__shorts.project.bgm && window.__shorts.project.bgm.mediaId;
          if (b) ids.push(b);
          const items = ids.filter(Boolean).map(id => {
            const it = SE.library.get(id) || {};
            return {id, name: it.name || '', ready: !!it.ready, kind: it.kind,
                    thumb: String(it.thumb || '').length, strip: String(it.strip || '').length,
                    peaks: (it.peaks && it.peaks.length) || 0};
          });
          return {barSeen: window.__barSeen || false, barHidden: document.getElementById('importBar').hidden,
                  items, clips: window.__shorts.project.clips.length,
                  filmFrames: log.filter(e => e.stage === 'thumb' && e.detail && e.detail.i).length,
                  waves: log.filter(e => e.stage === 'wave' && e.pct === 70).length,
                  saves: log.filter(e => e.stage === 'save').length};
        }""")
        check("새로 열 때 복원 진행 바가 뜨지 않는다 (400ms 지연 표시)", not after["barSeen"] and after["barHidden"],
              f"barSeen={after['barSeen']!r} hidden={after['barHidden']}")
        check("복원이 빨라졌다 (1.2s 대기 포함 측정)", elapsed < 6.0, f"{elapsed:.2f}s")
        check("클립·미디어가 그대로 복원된다", after["clips"] == 3
              and len(after["items"]) == len(ids) and all(i["ready"] for i in after["items"]), str(after["items"]))
        check("필름스트립을 다시 만들지 않는다 (프레임 캡처 0회)", after["filmFrames"] == 0,
              f"frame 캡처 이벤트 {after['filmFrames']}회")
        check("오디오 파형을 다시 분석하지 않는다", after["waves"] == 0, f"wave 이벤트 {after['waves']}회")
        check("썸네일·필름스트립·파형이 캐시 그대로 (길이 일치)",
              all(a["thumb"] == before_meta.get(a["id"], {}).get("thumb")
                  and a["strip"] == before_meta.get(a["id"], {}).get("strip")
                  and a["peaks"] == before_meta.get(a["id"], {}).get("peaks")
                  for a in after["items"]),
              f"after={[(i['thumb'], i['strip'], i['peaks']) for i in after['items']]}")

        # delayMs 자체의 동작 — 400ms 전에는 숨고, 넘기면 보인다
        dp = m.evaluate("""async () => {
          document.querySelectorAll('#toastWrap .toast').forEach(el => el.remove());
          const job = SE.importProgress.begin({ total: 1, label: '지연 표시 검사', delayMs: 400 });
          const bar = document.getElementById('importBar');
          const early = bar.hidden;
          await new Promise(r => setTimeout(r, 520));
          const late = !bar.hidden;
          const stage = document.getElementById('importBarStage').textContent;
          job.finish();
          await new Promise(r => setTimeout(r, 1000));
          return {early, late, stage, hiddenAfter: bar.hidden, log: SE.importProgress.log().length};
        }""")
        check("delayMs=400: 400ms 전엔 숨김 · 넘기면 표시 · 끝나면 사라짐 — 짧은 복원은 깜박이지 않는다",
              dp["early"] and dp["late"] and dp["hiddenAfter"], str(dp))
        dp2 = m.evaluate("""async () => {
          const job = SE.importProgress.begin({ total: 1, label: '짧은 작업', delayMs: 400 });
          job.finish();
          await new Promise(r => setTimeout(r, 80));
          const hidden = document.getElementById('importBar').hidden;
          await new Promise(r => setTimeout(r, 1200));
          return {hidden, stillHidden: document.getElementById('importBar').hidden};
        }""")
        check("400ms 안에 끝난 작업은 진행 바를 한 번도 띄우지 않는다", dp2["hidden"] and dp2["stillHidden"], str(dp2))

        # 예전 저장본(meta 없음) — 한 번은 다시 만들고, 그 뒤 meta 를 채워 둔다
        legacy = m.evaluate("""async () => {
          const id = window.__shorts.project.clips[0].mediaId;
          const rec = await SE.storage.loadMedia(id);
          await SE.storage.saveMedia(id, rec.file);            /* meta 없이 다시 저장 — 예전 저장본 */
          const after = await SE.storage.loadMedia(id);
          return {id, hasMeta: !!(after && after.meta)};
        }""")
        check("meta 없는 예전 저장본을 만들었다 (검사 준비)", not legacy["hasMeta"], str(legacy))
        m.reload(wait_until="load")
        wait_ready(m)
        m.wait_for_timeout(1500)
        mig = m.evaluate("""async () => {
          const id = window.__shorts.project.clips[0].mediaId;
          const it = SE.library.get(id) || {};
          const rec = await SE.storage.loadMedia(id);
          return {thumb: String(it.thumb || '').length, ready: !!it.ready,
                  meta: !!(rec && rec.meta && rec.meta.thumb)};
        }""")
        check("예전 저장본도 복원되고, 다음 복원을 위해 meta 를 채운다",
              mig["thumb"] > 200 and mig["ready"] and mig["meta"], str(mig))

        # ── 스크린샷 ────────────────────────────────────────────────
        if args.shot:
            m.set_viewport_size({"width": 390, "height": 844})
            m.goto(base, wait_until="load")
            wait_ready(m)
            m.add_style_tag(content=":root{--sat:47px;--sab:34px;--sal:0px;--sar:0px}")
            m.evaluate("""() => {
              const S = window.SE.state;
              SE.ui.applyProject(S.fromJSON({
                app: 'shorts-editor', version: 3, aspect: '9:16',
                output: {width: 1080, height: 1920, fps: 30, crf: 18, preset: 'medium'},
                audio: {volume: 1, muted: false},
                bgm: {volume: .3, loop: true, muted: false, name: '', mediaId: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0},
                clips: [0, 1, 2].map(i => ({id: 's' + i, kind: 'image', mediaId: '', name: 'shot' + i + '.png',
                  start: 0, end: 2.4, speed: 1, crop: {zoom: 1, panX: 0, panY: 0},
                  filter: {preset: 'none', brightness: 0, contrast: 1, saturation: 1},
                  transition: {type: 'none', duration: 0}})),
                tracks: [{id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips', items: []}],
                subtitles: [], pips: [], sfx: [],
              }));
            }""")
            m.wait_for_timeout(500)
            m.evaluate("() => { window.__shorts.player.seek(1.1); }")
            m.wait_for_timeout(200)
            m.click(".ctx-btn[data-cmd='split']")
            m.wait_for_timeout(600)
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            out = os.path.join(ROOT, "screenshots", "32-mobile-ui-cleanup.png")
            m.evaluate("""() => { const sc = document.getElementById('ctxScroll'); if (sc) sc.scrollLeft = 0; }""")
            m.wait_for_timeout(250)
            m.screenshot(path=out)
            print(f"  · {os.path.relpath(out, ROOT)}")

        print("\n[콘솔]")
        real_errors = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "favicon" not in e.lower()]
        check("콘솔 오류 0", len(real_errors) == 0, " / ".join(real_errors[:4]) or "없음")

        browser.close()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        for f in FAIL:
            print("  · " + f)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
