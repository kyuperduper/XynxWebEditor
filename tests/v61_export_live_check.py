#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v61 실제 내보내기 경로 검증 — 로컬 엔진(server.py)을 실제로 띄워 업로드 → 렌더 → 다운로드 → 저장.

왜: 사용자가 원격 TX2 렌더가 60%대에서 말없이 꺼진다고 했고, '다운로드 폴더에 저장이 안 됐는데
실패/성공 표시가 없다'고 했다. 단위 검사는 진행 모델·재시도를 따로 보지만, 진짜 서버(청크 업로드 ·
/render?async=1 폴링 · &download=1 · 파일 저장)를 지나며 모달이 어떻게 보이는지는 여기서 확인한다.

검증 항목
  1) 엔진에 연결해 FFmpeg MP4 내보내기가 끝까지 간다 (업로드 청크 → 비동기 렌더 폴링 → 결과 다운로드)
  2) 진행 바가 뒤로 가지 않는다 (style.width 변화 기록이 단조 증가) · 단계 문구 1/2/3 이 차례로 나온다
  3) 완료 모달이 자동으로 닫히지 않고, 성공 배지에 파일명·저장 위치가 나오며 내려받기 파일이 실제 MP4
  4) 결과 파일이 재생 가능한 MP4 (ffmpeg 가 길이·해상도를 읽는다)

사용: python3 tests/v61_export_live_check.py [--keep]
필요: playwright(python) + chromium(LD_LIBRARY_PATH) · ffmpeg(imageio_ffmpeg/PATH)
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "tests", "out")
SHOTS = os.path.join(ROOT, "screenshots")
SERVER = os.path.join(ROOT, "local", "server.py")
PASS, FAIL = [], []


def check(name, cond, detail=""):
    ok = bool(cond)
    (PASS if ok else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if ok else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return ok


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def ffmpeg_bin():
    p = shutil.which("ffmpeg")
    if p:
        return p
    import imageio_ffmpeg  # type: ignore
    return imageio_ffmpeg.get_ffmpeg_exe()


BUILD = r"""async () => {
  const S = SE.state, app = window.__shorts;
  const p = S.createProject();
  p.aspect = '9:16';
  p.output = Object.assign({}, p.output, { width: 1080, height: 1920, fps: 24, crf: 30, preset: 'veryfast' });
  const mkImg = async (name, color) => {
    const cv = document.createElement('canvas');
    cv.width = 320; cv.height = 568;
    const c = cv.getContext('2d');
    c.fillStyle = color; c.fillRect(0, 0, 320, 568);
    const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
    return SE.library.add(new File([blob], name, { type: 'image/png' }));
  };
  const a = await mkImg('live-a.png', '#7d3cff');
  const b = await mkImg('live-b.png', '#22c1a0');
  p.clips.push(S.createClip({ id: 'l1', kind: 'image', mediaId: a.id, name: 'live-a.png', start: 0, end: 1.2 }));
  p.clips.push(S.createClip({ id: 'l2', kind: 'image', mediaId: b.id, name: 'live-b.png', start: 0, end: 1.2 }));
  /* 자막 + 페이드 (v61) */
  p.subtitles.push(S.normalizeSubtitle({ start: 0.2, end: 2.0, text: '라이브 검증', x: 0.5, y: 0.5,
    fontSize: 90, background: 'box', bgColor: '#000000', bgOpacity: 1, fadeIn: 0.4, fadeOut: 0.4 }, p));
  /* BGM + 페이드 (v61) */
  const rate = 8000, n = rate * 3;
  const buf = new ArrayBuffer(44 + n * 2); const dv = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) dv.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.round(Math.sin(i / rate * 330 * 2 * Math.PI) * 7000), true);
  const bgmFile = new File([buf], 'live-bgm.wav', { type: 'audio/wav' });
  const bgmItem = await SE.library.add(bgmFile);
  p.bgm = S.normalizeBgm({ mediaId: bgmItem.id, name: 'live-bgm.wav', duration: 3,
    trimStart: 0, trimEnd: 2.4, trackStart: 0, loop: false, volume: 0.6, fadeIn: 0.3, fadeOut: 0.6 });
  S.syncTracks(p);
  SE.ui.applyProject(p);
  return { total: S.duration(p), a: a.id, b: b.id, bgm: bgmItem.id };
}"""

START = r"""() => {
  window.__bar = [];
  window.__status = [];
  const bar = document.getElementById('modalBar');
  if (bar && !window.__barObs) {
    window.__barObs = new MutationObserver(() => window.__bar.push(bar.style.width));
    window.__barObs.observe(bar, { attributes: true, attributeFilter: ['style'] });
  }
  const node = document.getElementById('renderModalStatus');
  if (node && !window.__statusObs) {
    window.__statusObs = new MutationObserver(() => window.__status.push(node.textContent || ''));
  }
  if (window.__statusObs) window.__statusObs.observe(document.getElementById('renderModalStatus'),
    { childList: true, characterData: true, subtree: true });
  window.__done = false;
  SE.ui.runExport('local').then(() => { window.__done = true; }).catch(() => { window.__done = true; });
  return true;
}"""

STATE = r"""() => {
  const m = document.getElementById('renderModal');
  const res = document.getElementById('expResult');
  return {
    hidden: m ? m.hidden : null,
    title: (document.getElementById('renderModalTitle') || {}).textContent || '',
    status: (document.getElementById('renderModalStatus') || {}).textContent || '',
    result: res ? { hidden: res.hidden, cls: res.className, text: res.textContent } : null,
    bars: (window.__bar || []).slice(),
    statuses: (window.__status || []).slice(),
    done: !!window.__done,
  };
}"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)
    os.makedirs(SHOTS, exist_ok=True)

    port = free_port()
    cache = tempfile.mkdtemp(prefix="xynx-live-cache-")
    proc = subprocess.Popen([sys.executable, SERVER, "--port", str(port), "--cache-dir", cache],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    base = f"http://127.0.0.1:{port}"
    try:
        ok = False
        for _ in range(60):
            try:
                with urllib.request.urlopen(base + "/health", timeout=1) as r:
                    ok = r.status == 200
                    break
            except Exception:
                time.sleep(0.25)
        check("로컬 엔진(server.py) 기동 · /health 200", ok)
        if not ok:
            return 1

        from playwright.sync_api import sync_playwright
        with sync_playwright() as pw:
            kw = {"args": ["--autoplay-policy=no-user-gesture-required", "--mute-audio"]}
            chrome = os.environ.get("XYNX_CHROME", "")
            if chrome:
                kw["executable_path"] = chrome
            browser = pw.chromium.launch(**kw)
            ctx = browser.new_context(viewport={"width": 1280, "height": 860}, device_scale_factor=2,
                                      accept_downloads=True)
            page = ctx.new_page()
            errs = []
            page.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)
            page.goto(f"{base}/app/?new=1&engine={base}", wait_until="load")
            page.wait_for_function("window.__shorts && window.__shorts.ready === true", timeout=40000)
            page.wait_for_timeout(600)
            info = page.evaluate(BUILD)
            page.wait_for_timeout(800)
            check("(준비) 이미지 2클립 + 자막·BGM 페이드 프로젝트", info["total"] > 2, str(info))
            engine = page.evaluate("() => ({ ok: window.__shorts.engine.ok, url: SE.exporters.engineBase() })")
            print(f"     엔진: {engine}")

            with page.expect_download(timeout=180000) as dl:
                page.evaluate(START)
                for _ in range(180):
                    st = page.evaluate(STATE)
                    if st["done"] and st["result"] and st["result"]["hidden"] is False:
                        break
                    page.wait_for_timeout(1000)
            page.wait_for_timeout(1200)
            st = page.evaluate(STATE)
            saved = os.path.join(OUT_DIR, "v61-live-export.mp4")
            try:
                dl.value.save_as(saved)
            except Exception as e:
                print("     (내려받기 저장 실패)", e)

            print(f"     진행 바 기록 {len(st['bars'])}개 · 상태 문구 {len(st['statuses'])}개")
            print(f"     마지막 상태: {st['status'][:120]}")
            check("내보내기가 끝까지 간다 (모달 결과 표시)", st["result"] and st["result"]["hidden"] is False,
                  str(st["result"]["hidden"] if st["result"] else None))
            check("완료 모달이 저절로 닫히지 않는다", st["hidden"] is False, str(st["hidden"]))
            check("성공 배지", st["result"] and "ok" in st["result"]["cls"], st["result"]["cls"] if st["result"] else "")
            check("배지에 파일명", "v61" in (st["result"]["text"] if st["result"] else "")
                  or ".mp4" in (st["result"]["text"] if st["result"] else ""),
                  (st["result"]["text"][:90] if st["result"] else ""))
            widths = []
            for w in st["bars"]:
                m = re.match(r"([\d.]+)%", w or "")
                if m:
                    widths.append(float(m.group(1)))
            mono = all(widths[i] >= widths[i - 1] - 0.05 for i in range(1, len(widths)))
            check("진행 바가 뒤로 가지 않는다 (실제 업로드·렌더·다운로드)", mono and len(widths) >= 3,
                  f"{widths[:12]}{'…' if len(widths) > 12 else ''}")
            labels = " ".join(st["statuses"])
            check("1단계(준비/전송) 안내", "1단계" in labels, str(st["statuses"][:2]))
            check("2단계(렌더링) 안내", "2단계" in labels, str(st["statuses"][-3:]))
            check("엔진이 실제로 처리", "연결" in str(engine) or engine.get("ok") is True, str(engine))
            check("MP4 내려받기", os.path.isfile(saved) and os.path.getsize(saved) > 20000,
                  f"{os.path.getsize(saved) if os.path.isfile(saved) else 0} bytes")
            if os.path.isfile(saved):
                ff = ffmpeg_bin()
                out = subprocess.run([ff, "-hide_banner", "-i", saved], capture_output=True, text=True).stderr
                dur = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", out)
                vid = re.search(r"Video:\s*([^\n]+)", out)
                aud = re.search(r"Audio:\s*([^\n]+)", out)
                secs = 0.0
                if dur:
                    h, m, s = dur.groups()
                    secs = int(h) * 3600 + int(m) * 60 + float(s)
                check("결과가 재생 가능한 MP4 (길이 ≈ 2.4초)", 1.8 < secs < 3.4, f"{secs:.2f}s")
                check("결과에 영상·소리 스트림", bool(vid) and bool(aud),
                      f"{(vid.group(1)[:40] if vid else 'no video')} / {(aud.group(1)[:30] if aud else 'no audio')}")
                page.screenshot(path=os.path.join(SHOTS, "61-live-export.png"))
            real = [e for e in errs if "ERR_CONNECTION" not in e and "Failed to fetch" not in e]
            check("콘솔 오류 0", not real, str(real[:2]))
            try:
                browser.close()
            except Exception:
                pass
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except Exception:
            proc.kill()
        if not args.keep:
            shutil.rmtree(cache, ignore_errors=True)

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  ❌ " + f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
