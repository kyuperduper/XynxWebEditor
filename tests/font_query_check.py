#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""렌더 요청의 fontDir · fontFile 제한 회귀 검증 — local/server.py · local/render.py

  · 폰트 폴더 밖 fontDir, 폰트가 아닌 fontFile 은 400
  · 필터 특수 문자(, : ; [ ] ' =)가 든 fontDir 은 400 — ffmpeg 필터 문자열에 끼어들지 못한다
  · 동봉 폰트 폴더를 fontDir 로 주면 자막이 든 렌더가 그대로 된다

사용:
  python3 tests/font_query_check.py      (HTTP 렌더는 ffmpeg 필요)
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))

import server as SRV  # noqa: E402

PASS: list[str] = []
FAIL: list[str] = []
FONTS = os.path.join(ROOT, "local", "fonts")


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def err_of(fn, *a) -> str:
    try:
        fn(*a)
    except SRV.RenderError as exc:
        return str(exc)
    return ""


def render(base: str, src: str, query: dict):
    body = json.dumps({"videoPath": src, "project": {
        "app": "shorts-editor", "version": 1,
        "source": {"name": "a.mp4", "width": 320, "height": 240, "duration": 1, "fps": 15},
        "output": {"width": 320, "height": 240, "fps": 15, "crf": 32, "preset": "ultrafast"},
        "segments": [{"start": 0, "end": 1, "speed": 1}],
        "subtitles": [{"start": 0, "end": 1, "text": "안녕하세요"}]}}).encode()
    req = urllib.request.Request(base + "/render?" + urllib.parse.urlencode(query), data=body, method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=180) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def main() -> int:
    print("=" * 72)
    print("fontDir · fontFile 제한 검증")
    print("=" * 72)

    print("\n· guard_font_query")
    check("폰트 폴더 밖 fontDir 거부", "폰트 폴더 안" in err_of(SRV.guard_font_query, tempfile.gettempdir(), None))
    check("폰트가 아닌 fontFile 거부", "폰트 파일" in err_of(SRV.guard_font_query, None, "/etc/passwd"))
    check("필터 특수 문자가 든 fontDir 거부",
          "쓸 수 없는 문자" in err_of(SRV.guard_font_query, FONTS + ",movie=/etc/passwd", None))
    check("동봉 폰트 폴더는 통과", SRV.guard_font_query(FONTS, None)[0] == os.path.realpath(FONTS))
    fonts = [f for f in os.listdir(FONTS) if f.lower().endswith(SRV.FONT_EXTENSIONS)]
    if fonts:
        ok_file = os.path.join(FONTS, fonts[0])
        check("동봉 폰트 파일은 통과", SRV.guard_font_query(None, ok_file)[1] == os.path.realpath(ok_file))
    extra = tempfile.mkdtemp(prefix="xynx_fontroot_")
    os.environ["XYNX_FONT_ROOT"] = extra
    try:
        check("XYNX_FONT_ROOT 로 폴더 추가", SRV.guard_font_query(extra, None)[0] == os.path.realpath(extra))
    finally:
        os.environ.pop("XYNX_FONT_ROOT", None)
        shutil.rmtree(extra, ignore_errors=True)

    if not shutil.which("ffmpeg"):
        print("  (ffmpeg 없음 — HTTP 렌더 검사 건너뜀)")
        return 1 if FAIL else 0
    work = tempfile.mkdtemp(prefix="xynx_fontq_")
    src = os.path.join(work, "a.mp4")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15",
                    "-t", "1", "-pix_fmt", "yuv420p", src], check=True)
    httpd = SRV.build_server("127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        print("\n· HTTP 렌더")
        st, _ = render(base, src, {"fontDir": tempfile.gettempdir()})
        check("POST /render?fontDir=<임시 폴더> → 400", st == 400, f"status {st}")
        st, _ = render(base, src, {"fontFile": "/etc/hosts"})
        check("POST /render?fontFile=/etc/hosts → 400", st == 400, f"status {st}")
        st, body = render(base, src, {"fontDir": FONTS})
        check("동봉 폰트 폴더로 자막 렌더 → 200 MP4", st == 200 and body[4:8] == b"ftyp",
              f"status {st}, {len(body)} bytes")
    finally:
        httpd.shutdown()
        shutil.rmtree(work, ignore_errors=True)

    print()
    print(f"결과: {len(PASS)} 통과 / {len(FAIL)} 실패")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
