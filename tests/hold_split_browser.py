#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v39 검증 — 클립 경계 프레임 홀드 · 분할 키프레임 재정렬 (Playwright Chromium)

확인 항목
  1. 실제 캔버스에서 프레임 홀드
     · 정상(readyState>=2 && !seeking)으로 그린 프레임이 홀드 캔버스에 담긴다
     · 다음 클립의 <video> 가 seeking 이거나 readyState<2 인 동안 직전 유효 프레임을 그대로 유지한다
       (검정 배경·플레이스홀더로 바뀌지 않음 — 캔버스 픽셀로 확인)
     · 준비되면 다음 클립 픽셀로 바뀐다
     · 빈 프로젝트가 되면 홀드를 버린다
  2. 실제 <video> 미리보기에서도 홀드가 잡힌다 (SE.render.holdInfo)
  3. 분할 키프레임 재정렬 — 키프레임(확대 1→2, 불투명도 1→0.3)이 있는 클립을 UI splitAtTime 으로
     가운데서 나누면 경계에서 확대·위치·불투명도가 100% 로 풀리지 않고 이어진다
  4. 콘솔 오류 0

사용:
  python3 tests/hold_split_browser.py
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

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
CHROME = os.environ.get("XYNX_CHROME", "")
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")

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


# 홀드 픽셀 검사 — 캔버스 한 장을 직접 그려 본다 (실제 2D 컨텍스트)
HOLD_PROBE = """async () => {
  const S = window.SE.state, R = window.SE.render;
  const img = (color) => new Promise((resolve) => {
    const c = document.createElement('canvas');
    c.width = 320; c.height = 180;
    const g = c.getContext('2d');
    g.fillStyle = color; g.fillRect(0, 0, 320, 180);
    const im = new Image();
    im.onload = () => resolve(im);
    im.src = c.toDataURL('image/png');
  });
  const red = await img('#ff0000');
  const green = await img('#00ff00');

  const project = S.fromJSON({
    app: 'shorts-editor', version: 3, aspect: '9:16',
    output: { width: 270, height: 480, fps: 30, crf: 18, preset: 'medium' },
    audio: { volume: 1, muted: false },
    bgm: { volume: .3, loop: true, muted: false, name: '', mediaId: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0 },
    clips: [
      { id: 'HA', kind: 'image', mediaId: 'ia', name: 'a.png', width: 320, height: 180, start: 0, end: 2 },
      { id: 'HB', kind: 'video', mediaId: 'vb', name: 'b.mp4', sourceDuration: 4, start: 0, end: 2 },
    ],
    subtitles: [], pips: [], tracks: [], sfx: [],
  });

  const canvas = document.createElement('canvas');
  canvas.width = project.output.width;
  canvas.height = project.output.height;
  const ctx = canvas.getContext('2d', { alpha: false });
  const px = () => {
    const d = ctx.getImageData(Math.round(canvas.width / 2), Math.round(canvas.height / 2), 1, 1).data;
    return [d[0], d[1], d[2]];
  };
  const near = (a, b, tol) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

  const notReady = { tagName: 'VIDEO', readyState: 1, seeking: false, videoWidth: 320, videoHeight: 180 };
  const seeking = { tagName: 'VIDEO', readyState: 4, seeking: true, videoWidth: 320, videoHeight: 180 };

  R.resetHold();
  const out = {};

  /* 1) 정상 프레임 — 빨강, 홀드에 담긴다 */
  R.drawFrame(ctx, project, 0.5, { getSource: () => red });
  out.validAfterDraw = R.holdInfo().valid;
  out.pxA = px();

  /* 2) 다음 클립이 준비 전(readyState 1) — 빨강 유지 */
  R.drawFrame(ctx, project, 2.5, { getSource: (c) => (c.id === 'HB' ? notReady : red) });
  out.pxNotReady = px();
  out.validNotReady = R.holdInfo().valid;

  /* 3) 다음 클립이 seeking — 빨강 유지 */
  R.drawFrame(ctx, project, 2.6, { getSource: (c) => (c.id === 'HB' ? seeking : red) });
  out.pxSeeking = px();

  /* 4) 준비된 소스면 새 클립 픽셀(초록)로 바뀐다 */
  R.drawFrame(ctx, project, 2.7, { getSource: (c) => (c.id === 'HB' ? green : red) });
  out.pxReady = px();

  /* 5) 빈 프로젝트 — 홀드 버림 */
  const empty = S.createProject();
  empty.output.width = canvas.width;
  empty.output.height = canvas.height;
  R.drawFrame(ctx, empty, 0, { getSource: () => null });
  out.validAfterEmpty = R.holdInfo().valid;
  out.pxEmpty = px();

  /* 참고 값: 배경색·플레이스홀더 색 */
  const bg = document.createElement('canvas');
  bg.width = 4; bg.height = 4;
  const bgc = bg.getContext('2d');
  bgc.fillStyle = '#05070b'; bgc.fillRect(0, 0, 4, 4);
  const bd = bgc.getImageData(0, 0, 1, 1).data;
  out.bg = [bd[0], bd[1], bd[2]];
  return out;
}"""


def near(a, b, tol=6):
    return all(abs(int(x) - int(y)) <= tol for x, y in zip(a, b))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shot", action="store_true", help="screenshots/33-clip-hold.png 저장")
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
        ctx = browser.new_context(viewport={"width": 1280, "height": 900})
        page = ctx.new_page()

        def on_console(m):
            if m.type != "error":
                return
            url = (m.location or {}).get("url") or ""
            # 렌더 엔진 헬스체크 실패(오프라인 데모)는 이 앱에서 정상 — 콘솔 오류로 세지 않는다
            if ":4789" in url or "/health" in url or url.startswith("blob:"):
                return
            errors.append(m.text + (f" ({url})" if url else ""))

        page.on("console", on_console)
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        page.goto(base, wait_until="load")
        wait_ready(page)
        clear_all(page)

        print("\n[1] 실제 캔버스 — 클립 경계 프레임 홀드")
        out = page.evaluate(HOLD_PROBE)
        check("정상 프레임이 홀드 캔버스에 담긴다", out["validAfterDraw"], str(out["validAfterDraw"]))
        check("첫 프레임은 클립 픽셀(빨강)", near(out["pxA"], [255, 0, 0], 40), str(out["pxA"]))
        check("다음 클립 readyState<2 — 직전 프레임(빨강) 유지",
              near(out["pxNotReady"], out["pxA"], 6), f"{out['pxNotReady']} vs {out['pxA']}")
        check("다음 클립 seeking — 직전 프레임(빨강) 유지",
              near(out["pxSeeking"], out["pxA"], 6), f"{out['pxSeeking']} vs {out['pxA']}")
        check("준비된 다음 클립은 새 픽셀(초록)로 그린다",
              near(out["pxReady"], [0, 255, 0], 40) and not near(out["pxReady"], out["pxA"], 6),
              str(out["pxReady"]))
        check("빈 프로젝트가 되면 홀드를 버린다", not out["validAfterEmpty"], str(out["validAfterEmpty"]))
        check("직전 클립 프레임이 새어 나오지 않는다 (빨강 아님)",
              not near(out["pxEmpty"], [255, 0, 0], 40), f"{out['pxEmpty']} bg={out['bg']}")

        print("\n[2] 실제 <video> 미리보기에서도 홀드가 잡힌다")
        page.set_input_files("#fileMedia", [CLIP_L])
        page.wait_for_function("window.__shorts.project.clips.length === 1", timeout=60000)
        page.wait_for_timeout(900)
        page.evaluate("() => { SE.ui.drawPreview(); }")
        page.wait_for_timeout(200)
        info = page.evaluate("""() => {
          const c = document.getElementById('preview');
          return { ...window.SE.render.holdInfo(), out: window.__shorts.project.output,
                   preview: [c.width, c.height] };
        }""")
        check("미리보기 한 장을 그리면 홀드가 유효하다", bool(info.get("valid")), str(info))
        # v42 부터 프리뷰 캔버스는 화면에 보이는 크기(×DPR, 최대 540)로 그린다 — 홀드는 그 캔버스와 같아야 한다
        check("홀드 캔버스가 프리뷰 캔버스 해상도와 같다 (늘어짐 없음)",
              info.get("width") == info["preview"][0] and info.get("height") == info["preview"][1],
              f"{info.get('width')}×{info.get('height')} vs preview {info['preview']} / out {info['out']}")
        check("프리뷰 캔버스는 출력 해상도보다 크지 않다",
              info["preview"][0] <= info["out"]["width"] and info["preview"][1] <= info["out"]["height"],
              f"preview {info['preview']} ≤ out {info['out']['width']}×{info['out']['height']}")

        print("\n[3] 분할 — 키프레임이 경계에서 이어진다")
        page.evaluate("""() => {
          const S = window.SE.state;
          const clip = window.__shorts.project.clips[0];
          clip.kind = 'video';
          clip.start = 0; clip.end = 4; clip.speed = 1;
          clip.keyframes = S.normalizeKeyframes([
            { t: 0, x: 0, y: 0, scale: 1, opacity: 1 },
            { t: 4, x: 0.3, y: 0, scale: 2, opacity: 0.3 },
          ], 4);
          SE.ui.commit();
          window.__shorts.player.seek(2);
        }""")
        page.wait_for_timeout(300)
        split = page.evaluate("() => SE.ui.splitAtTime(2)")
        page.wait_for_timeout(300)
        res = page.evaluate("""() => {
          const S = window.SE.state;
          const [a, b] = window.__shorts.project.clips;
          const motion = (clip, t) => {
            const kf = S.keyframeAt(clip.keyframes, t);
            return kf ? { scale: kf.scale, x: kf.x, y: kf.y, opacity: kf.opacity } : null;
          };
          return {
            n: window.__shorts.project.clips.length,
            aDur: S.clipDuration(a), bDur: S.clipDuration(b),
            endA: motion(a, S.clipDuration(a)),
            startB: motion(b, 0),
            aKfs: a.keyframes.length, bKfs: b.keyframes.length,
            aFirst: a.keyframes[0], aLast: a.keyframes[a.keyframes.length - 1],
            bFirst: b.keyframes[0], bLast: b.keyframes[b.keyframes.length - 1],
            preview: (() => {
              const c = document.getElementById('preview');
              const d = c.getContext('2d').getImageData(c.width / 2 | 0, c.height / 2 | 0, 1, 1).data;
              return [d[0], d[1], d[2], d[3]];
            })(),
          };
        }""")
        check("UI 분할이 실제로 클립을 둘로 나눈다", bool(split) and res["n"] == 2, f"split={split} n={res['n']}")
        check("앞 조각 2초 · 뒤 조각 2초", abs(res["aDur"] - 2) < 0.01 and abs(res["bDur"] - 2) < 0.01,
              f"{res['aDur']}/{res['bDur']}")
        check("두 조각 모두 키프레임을 갖는다", res["aKfs"] >= 2 and res["bKfs"] >= 2,
              f"{res['aKfs']}/{res['bKfs']}")
        end_a, start_b = res["endA"], res["startB"]
        check("경계 확대가 100% 로 풀리지 않는다 (1.5 근처)",
              end_a and start_b and abs(end_a["scale"] - 1.5) < 0.01 and abs(start_b["scale"] - 1.5) < 0.01,
              f"endA={end_a} startB={start_b}")
        same = end_a and start_b and all(abs(end_a[k] - start_b[k]) < 0.002 for k in ("scale", "x", "y", "opacity"))
        check("경계 확대·위치·불투명도가 같다", bool(same), f"{end_a} / {start_b}")
        check("뒤 조각 마지막 키프레임이 2초로 당겨진다",
              abs(res["bLast"]["t"] - 2) < 0.01 and abs(res["bLast"]["scale"] - 2) < 0.01,
              str(res["bLast"]))
        check("앞 조각 끝점 키프레임이 2초", abs(res["aLast"]["t"] - 2) < 0.01, str(res["aLast"]))
        check("미리보기가 계속 그려진다 (오류 없음)", res["preview"][3] == 255, str(res["preview"]))

        if args.shot:
            os.makedirs(os.path.join(ROOT, "screenshots"), exist_ok=True)
            page.evaluate("() => { window.__shorts.player.seek(1.5); }")
            page.wait_for_timeout(400)
            page.screenshot(path=os.path.join(ROOT, "screenshots", "33-clip-hold.png"), full_page=False)
            print("  · screenshots/33-clip-hold.png")

        print("\n[4] 콘솔 오류")
        check("콘솔 오류 0", len(errors) == 0, "; ".join(errors[:4]))
        browser.close()

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  · " + f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
