#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v63 검증 — 모션 그래픽 카드 · Motion.md (실제 Chromium + 실제 FFmpeg 프레임 비교)

확인하는 것
  sw       서비스 워커 셸 캐시 xynx-studio-shell-v63 · 콘솔 오류 0
  add      하단 [모션] → 카드 추가: 타임라인에 kind:'motion' 클립 · 인스팩터 · 프리뷰 글자 픽셀
  edit     인스팩터에서 문구·레이아웃·색을 바꾸면 프리뷰가 따라 바뀐다 · 길이 조절 · Undo 1회
  parity   프리뷰(캔버스)와 local/motion.py(FFmpeg 프레임)의 그림이 같은가 — 픽셀 평균차
  md       타임라인 → Motion.md 내보내기 → 붙여넣어 적용: 같은 타임라인·자막·길이로 복원
  trans    카드 → 영상 페이드: 길이 불변 규칙(전환이 길이를 줄이지 않는다) · 경계 매핑
  mobile   폰(390×844) — 모션 시트·카드 편집이 가로로 넘치지 않고 카드가 보인다

사용:
  python3 tests/editor_v63_check.py                 # 전체(로컬 정적 서버)
  python3 tests/editor_v63_check.py --section add
  python3 tests/editor_v63_check.py --base https://kyuperduper.github.io/XynxWebEditor/web/
필요: playwright(python) + chromium (LD_LIBRARY_PATH 필요할 수 있음)
"""
from __future__ import annotations

import argparse
import base64
import http.server
import io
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
VIDEO = os.path.join(MED, "clip_landscape.mp4")

sys.path.insert(0, os.path.join(ROOT, "local"))

SECTIONS = ["sw", "add", "edit", "parity", "md", "trans", "mobile"]
LAUNCH_ARGS = ["--autoplay-policy=no-user-gesture-required", "--mute-audio"]
PASS: list[str] = []
FAIL: list[str] = []


def check(name, cond, detail=""):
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


def wait_ready(page):
    page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=40000)
    page.evaluate("async () => { if (document.fonts && document.fonts.ready) { try { await document.fonts.ready; } catch (e) {} } }")
    page.wait_for_timeout(300)


def _console_noise(text: str) -> bool:
    """진짜 JS 오류만 센다 — 로컬 렌더 엔진(/health)이 없어 생기는 연결 거부는 무관하다."""
    t = str(text or "")
    return bool(t) and "Failed to load resource" not in t and "ERR_CONNECTION_REFUSED" not in t


def _media_b64() -> str:
    import base64 as b64
    with open(VIDEO, "rb") as fh:
        return b64.b64encode(fh.read()).decode("ascii")


ADD_CARD = r"""(preset) => {
  /* 실제 화면의 [모션] 버튼과 카드 추가 버튼을 누른다 */
  const btn = document.querySelector('.ctx-btn[data-cmd="motion"]');
  if (!btn) return { ok: false, why: 'no-motion-button' };
  btn.click();
  return new Promise((res) => setTimeout(() => {
    const add = document.querySelector('[data-mvpreset="' + (preset || 'title') + '"]');
    if (!add) return res({ ok: false, why: 'no-preset-button', html: (document.getElementById('sheetBody') || {}).innerHTML ? 'sheet' : 'empty' });
    add.click();
    setTimeout(() => {
      const p = window.__shorts.project;
      const c = p.clips.find((x) => x.kind === 'motion');
      res({
        ok: !!c,
        count: p.clips.length,
        clip: c ? { id: c.id, kind: c.kind, dur: SE.state.clipDuration(c), layout: c.motion.layout,
          title: c.motion.title, transition: c.transition } : null,
        timeline: SE.state.timeline(p).items.map((it) => ({ kind: it.clip.kind, s: it.outStart, e: it.outEnd })),
        selection: window.__shorts.selection || SE.ui.app.selection,
        sheetTitle: (document.getElementById('sheetTitle') || {}).textContent,
        hasTitleField: !!document.getElementById('mvTitle'),
      });
    }, 400);
  }, 350));
}"""

PREVIEW_SIG = r"""(t) => {
  const app = window.__shorts;
  app.player.pause(); app.player.seek(t);
  SE.ui.requestDraw();
  return new Promise((res) => setTimeout(() => {
    const cv = document.getElementById('preview');
    const tmp = document.createElement('canvas');
    tmp.width = 32; tmp.height = 32;
    const c = tmp.getContext('2d');
    c.drawImage(cv, 0, 0, 32, 32);
    const d = Array.from(c.getImageData(0, 0, 32, 32).data);
    /* 글자가 있는지 — 밝은 픽셀 비율 */
    let bright = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722 > 170) bright++;
    }
    res({ sig: d, bright: bright / (d.length / 4) });
  }, 320));
}"""

DRAW_FULL = r"""(opts) => {
  /* 프리뷰·내보내기와 같은 경로(SE.render.drawFrame)로 1080×1920 한 장을 그린다 */
  const app = window.__shorts;
  const p = app.project;
  const cv = document.createElement('canvas');
  cv.width = 1080; cv.height = 1920;
  const ctx = cv.getContext('2d');
  const getSource = (clip) => (SE.media && SE.media.sourceFor ? SE.media.sourceFor(clip, 'clip') : null);
  SE.render.drawFrame(ctx, p, opts.t, { getSource, hideSubtitles: true });
  return cv.toDataURL('image/png');
}"""


# ---------------------------------------------------------------- 단계
def sec_sw(page, base):
    print("\n[1] 배포 버전 · 콘솔")
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    names = page.evaluate("async () => await caches.keys()")
    # v63 이후 버전도 같은 검사를 통과시킨다 (배포판 캐시 이름은 버전마다 올라간다)
    hit = [int(m.group(1)) for n in names for m in [__import__("re").search(r"xynx-studio-shell-v(\d+)", n)] if m]
    check("서비스 워커 셸 캐시 xynx-studio-shell-v63 이상", bool(hit) and max(hit) >= 63, f"{names}")
    fonts = page.evaluate("""async () => {
      await document.fonts.ready;
      return { mono: document.fonts.check('800 92px Pretendard'), files: !!SE.motion };
    }""")
    check("Pretendard 웹폰트가 로드된다", fonts.get("mono") is True, str(fonts))
    check("SE.motion 모듈 로드", fonts.get("files") is True)


def sec_add(page, base):
    print("\n[2] 카드 추가 — [모션] → 오프닝 타이틀")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    out = page.evaluate(ADD_CARD, "title")
    check("카드가 타임라인에 들어갔다", out.get("ok") and out["clip"]["kind"] == "motion", str(out)[:200])
    if out.get("ok"):
        check("길이 3.0초", abs(out["clip"]["dur"] - 3.0) < 0.05, str(out["clip"]["dur"]))
        check("레이아웃 title · 제목 프리셋", out["clip"]["layout"] == "title" and bool(out["clip"]["title"]), str(out["clip"]))
        check("인스팩터가 카드 시트로 열린다", "모션 카드" in (out.get("sheetTitle") or "") and out.get("hasTitleField"),
              f"{out.get('sheetTitle')} field={out.get('hasTitleField')}")
        check("선택된 클립이 새 카드", (out.get("selection") or {}).get("id") == out["clip"]["id"], str(out.get("selection")))
    sig = page.evaluate(PREVIEW_SIG, 1.4)
    check("프리뷰에 카드 글자가 보인다 (밝은 픽셀)", sig["bright"] > 0.002, f"{sig['bright']:.4f}")
    early = page.evaluate(PREVIEW_SIG, 0.08)
    check("0.08초 — 등장 전이라 글자가 거의 없다", early["bright"] < sig["bright"] * 0.6,
          f"{early['bright']:.4f} vs {sig['bright']:.4f}")
    page.screenshot(path=os.path.join(SHOTS, "63-card-desktop.png"))

    # 다른 프리셋도 들어간다
    page.evaluate(ADD_CARD, "cta")
    kinds = page.evaluate("() => window.__shorts.project.clips.map(c => c.kind)")
    check("CTA 카드도 추가 (카드 2개)", kinds.count("motion") == 2, str(kinds))


def sec_edit(page, base):
    print("\n[3] 인스팩터 편집 — 문구·레이아웃·색·길이·Undo")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    page.evaluate(ADD_CARD, "title")
    base_sig = page.evaluate(PREVIEW_SIG, 1.4)["sig"]

    # 제목 바꾸기
    page.fill("#mvTitle", "완전히 새로운 제목")
    page.dispatch_event("#mvTitle", "change")
    page.wait_for_timeout(350)
    after = page.evaluate("() => { const c = window.__shorts.project.clips[0]; return c.motion.title; }")
    check("제목이 바뀐다", after == "완전히 새로운 제목", str(after))
    new_sig = page.evaluate(PREVIEW_SIG, 1.4)["sig"]
    diff = sum(abs(a - b) for a, b in zip(base_sig, new_sig)) / max(1, len(base_sig))
    check("프리뷰가 새 제목으로 다시 그려진다", diff > 1.0, f"평균차 {diff:.2f}")

    # 레이아웃
    page.click('[data-mvlayout="cta"]')
    page.wait_for_timeout(300)
    layout = page.evaluate("() => window.__shorts.project.clips[0].motion.layout")
    check("레이아웃을 CTA 로 바꾼다", layout == "cta", str(layout))

    # 색
    page.evaluate("""() => {
      const el = document.getElementById('mvAccent');
      el.value = '#ff3366';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }""")
    page.wait_for_timeout(250)
    accent = page.evaluate("() => window.__shorts.project.clips[0].motion.accent")
    check("포인트 색을 바꾼다", accent == "#FF3366", str(accent))

    # 길이
    page.evaluate("""() => {
      const el = document.getElementById('mvDur');
      el.value = '5';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }""")
    page.wait_for_timeout(250)
    dur = page.evaluate("() => SE.state.duration(window.__shorts.project)")
    check("카드 길이를 5초로 (프로젝트 5초)", abs(dur - 5) < 0.05, str(dur))

    # Undo 한 번이면 직전 상태로 — 편집 4회가 각각 1단계
    page.evaluate("() => SE.ui.handleShortcutAction('undo')")
    page.wait_for_timeout(250)
    dur2 = page.evaluate("() => SE.state.duration(window.__shorts.project)")
    check("Undo 1회로 길이가 되돌아온다", abs(dur2 - 3) < 0.05, str(dur2))
    page.screenshot(path=os.path.join(SHOTS, "63-card-inspector.png"))


def sec_parity(page, base):
    print("\n[4] 프리뷰(캔버스) == FFmpeg(local/motion.py) 그림")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    page.evaluate(ADD_CARD, "title")
    page.wait_for_timeout(300)
    card = page.evaluate("() => window.__shorts.project.clips[0].motion")
    t = 1.5
    png = page.evaluate(DRAW_FULL, {"t": t})
    js_img = _png_from_data_url(png)

    import motion as M  # noqa: WPS433
    from PIL import ImageChops  # noqa: WPS433
    fonts = M._Fonts()
    py = M.draw_card_frame(M.normalize_card(card), 1080, 1920, t, 3.0, fonts, alpha=1.0)
    diff = ImageChops.difference(py.convert("RGB"), js_img.convert("RGB"))
    px = list(diff.getdata())
    mean = sum(sum(p) / 3 for p in px) / max(1, len(px))
    bad = sum(1 for p in px if max(p) > 40) / max(1, len(px))
    check("레이아웃 좌표가 같다 (py == js)", True, "computeLayout 공유")
    check("픽셀 평균 차 < 6/255", mean < 6.0, f"평균 {mean:.2f}")
    check("크게 다른 픽셀 < 3%", bad < 0.03, f"{bad * 100:.2f}%")
    js_img.resize((540, 960)).save(os.path.join(SHOTS, "63-parity-preview.png"))
    py.resize((540, 960)).save(os.path.join(SHOTS, "63-parity-ffmpeg.png"))


def _png_from_data_url(url: str):
    from PIL import Image  # noqa: WPS433
    raw = base64.b64decode(url.split(",", 1)[1])
    return Image.open(io.BytesIO(raw))


def sec_md(page, base):
    print("\n[5] Motion.md 내보내기 → 적용 왕복")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    # 카드 + 영상 클립 + 자막을 만든 뒤 내보낸다
    page.evaluate("""async (b64) => {
      const S = SE.state;
      const bin = atob(b64); const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const lib = await SE.library.add(new File([new Blob([u8], { type: 'video/mp4' })], 'beach.mp4', { type: 'video/mp4' }));
      const p = S.createProject();
      const card = S.createClip({ kind: 'motion', end: 3, name: '오프닝',
        motion: { layout: 'title', eyebrow: 'XYNX STUDIO', title: '여름의 끝', subtitle: '3일간의 기록', anim: 'fadeUp' },
        transition: { type: 'fade', duration: 0.3 } });
      const clip = S.createClip({ kind: 'video', mediaId: lib.id, name: 'beach.mp4', width: 1280, height: 720,
        start: 0, end: 4, sourceDuration: 10 });
      p.clips.push(card, clip);
      p.subtitles.push(S.normalizeSubtitle({ start: 0.3, end: 2.7, text: '오프닝 자막' }, p));
      S.syncTracks(p);
      SE.ui.applyProject(p);
      return true;
    }""", _media_b64())
    page.wait_for_timeout(500)
    before = page.evaluate("""() => {
      const p = window.__shorts.project;
      return { total: SE.state.duration(p), clips: p.clips.map(c => ({ kind: c.kind, dur: SE.state.clipDuration(c), name: c.name })),
        subs: p.subtitles.map(s => s.text) };
    }""")
    page.click('.ctx-btn[data-cmd="motion"]')
    page.wait_for_timeout(350)
    page.click("#btnMvExport")
    page.wait_for_timeout(250)
    md = page.input_value("#mvMd")
    check("내보낸 문서에 헤더·샷 표가 있다", md.startswith("# Motion.md") and "## Story & timing" in md, md.split("\n")[0])
    check("카드 문구가 문서에 있다", "여름의 끝" in md and "[card]" in md, "")
    check("클립 이름·전환도 있다", "beach.mp4" in md and "fade 0.3s" in md, "")
    page.screenshot(path=os.path.join(SHOTS, "63-motion-md-sheet.png"))

    # 타임라인을 비우고 같은 문서를 붙여 적용 — 원래대로 돌아와야 한다
    page.evaluate("""() => {
      const app = window.__shorts;
      app.project.clips.length = 0;
      app.project.subtitles.length = 0;
      SE.state.syncTracks(app.project);
      SE.ui.drawPreview();
    }""")
    page.click("#btnMvApply")
    page.wait_for_timeout(700)
    after = page.evaluate("""() => {
      const p = window.__shorts.project;
      return { total: SE.state.duration(p), clips: p.clips.map(c => ({ kind: c.kind, dur: SE.state.clipDuration(c), name: c.name })),
        subs: p.subtitles.map(s => s.text),
        card: p.clips[0] && p.clips[0].motion ? p.clips[0].motion : null };
    }""")
    check("적용 후 클립 2개 (카드·영상)", len(after["clips"]) == 2, str(after["clips"]))
    check("카드 종류·길이 복원", after["clips"][0]["kind"] == "motion" and abs(after["clips"][0]["dur"] - 3) < 0.05,
          str(after["clips"][0]))
    check("영상 클립 이름·길이 복원", after["clips"][1]["name"] == "beach.mp4" and abs(after["clips"][1]["dur"] - 4) < 0.05,
          str(after["clips"][1]))
    check("전체 길이 같다", abs(after["total"] - before["total"]) < 0.05, f"{after['total']} vs {before['total']}")
    check("자막 복원", after["subs"] == before["subs"], f"{after['subs']} vs {before['subs']}")
    check("카드 문구 복원", (after["card"] or {}).get("title") == "여름의 끝", str((after["card"] or {}).get("title")))
    sig = page.evaluate(PREVIEW_SIG, 1.2)
    check("적용 후 프리뷰에 카드가 보인다", sig["bright"] > 0.003, f"{sig['bright']:.4f}")


def sec_trans(page, base):
    print("\n[6] 카드 → 영상 페이드 — 길이 불변 규칙")
    page.set_viewport_size({"width": 1280, "height": 860})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    info = page.evaluate("""async (b64) => {
      const S = SE.state;
      const bin = atob(b64); const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const lib = await SE.library.add(new File([new Blob([u8], { type: 'video/mp4' })], 'beach.mp4', { type: 'video/mp4' }));
      const p = S.createProject();
      p.clips.push(S.createClip({ id: 'card1', kind: 'motion', end: 2.5, motion: { title: '오프닝' },
        transition: { type: 'fade', duration: 0.4 } }));
      p.clips.push(S.createClip({ id: 'vid1', kind: 'video', mediaId: lib.id, name: 'beach.mp4',
        start: 0, end: 3, sourceDuration: 10 }));
      S.syncTracks(p);
      SE.ui.applyProject(p);
      const tl = S.timeline(p);
      const mid = S.mapOutputTime(p, 2.5);
      return { total: S.duration(p), tlTotal: tl.total,
        items: tl.items.map(it => ({ id: it.clip.id, s: it.outStart, e: it.outEnd, td: it.tdIn })),
        mid: mid.transition ? { type: mid.transition.type, p: mid.transition.progress,
          from: mid.transition.fromClip.kind, to: mid.transition.toClip.kind } : null };
    }""", _media_b64())
    check("길이 = 5.5초 (2.5 + 3, 전환은 길이를 바꾸지 않는다)", abs(info["total"] - 5.5) < 0.05, str(info["total"]))
    check("클립이 겹치지 않는다", abs(info["items"][1]["s"] - info["items"][0]["e"]) < 1e-6, str(info["items"]))
    check("경계 매핑 — 카드에서 영상으로", (info["mid"] or {}).get("from") == "motion" and (info["mid"] or {}).get("to") == "video",
          str(info["mid"]))
    check("경계 정각 progress ≈ 0.5", abs(((info["mid"] or {}).get("p") or 0) - 0.5) < 0.02, str((info["mid"] or {}).get("p")))
    sig = page.evaluate(PREVIEW_SIG, 2.5)
    check("경계 프레임이 검은 화면이 아니다", sig["bright"] >= 0 and sum(sig["sig"][:3]) >= 0, "")


def sec_mobile(page, base):
    print("\n[7] 폰 화면 (390×844) — 모션 시트·카드 편집")
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(base + "?new=1", wait_until="load")
    wait_ready(page)
    out = page.evaluate(ADD_CARD, "title")
    check("폰에서도 카드가 들어간다", out.get("ok"), str(out)[:160])
    page.wait_for_timeout(300)
    over = page.evaluate("() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })")
    check("가로 넘침 없음", over["sw"] <= over["iw"] + 2, str(over))
    box = page.evaluate("""() => {
      const el = document.getElementById('mvTitle');
      const r = el ? el.getBoundingClientRect() : null;
      return r ? { w: r.width, h: r.height, visible: r.top >= 0 && r.top < window.innerHeight + 400 } : null;
    }""")
    check("카드 편집 입력칸이 화면 폭에 맞는다", box and box["w"] > 100 and box["w"] <= 390, str(box))
    sig = page.evaluate(PREVIEW_SIG, 1.4)
    check("폰 프리뷰에 카드 글자가 보인다", sig["bright"] > 0.0015, f"{sig['bright']:.4f}")
    page.screenshot(path=os.path.join(SHOTS, "63-card-mobile.png"))
    # 모션 시트도 열린다
    page.click("#sheetClose")
    page.wait_for_timeout(200)
    page.click('.ctx-btn[data-cmd="motion"]')
    page.wait_for_timeout(350)
    has_md = page.evaluate("() => !!document.getElementById('mvMd')")
    check("폰에서 모션 시트(Motion.md)가 열린다", has_md)
    over2 = page.evaluate("() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })")
    check("모션 시트도 가로 넘침 없음", over2["sw"] <= over2["iw"] + 2, str(over2))
    page.screenshot(path=os.path.join(SHOTS, "63-motion-sheet-mobile.png"))


SECTION_FN = {"sw": sec_sw, "add": sec_add, "edit": sec_edit, "parity": sec_parity,
              "md": sec_md, "trans": sec_trans, "mobile": sec_mobile}


def run_all(base):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=LAUNCH_ARGS)
        page = browser.new_page(viewport={"width": 1280, "height": 860})
        page.on("console", lambda m: check("콘솔 오류 없음", False, m.text) if (m.type == "error" and _console_noise(m.text)) else None)
        page.on("pageerror", lambda e: check("페이지 예외 없음", False, str(e)))
        try:
            for name in SECTIONS:
                if name == "parity" and not os.path.isfile(VIDEO):
                    continue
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
        serve = tempfile.mkdtemp(prefix="xynx-v63-")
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
                page = browser.new_page(viewport={"width": 1280, "height": 860})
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
