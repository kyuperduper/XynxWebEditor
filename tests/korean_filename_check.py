#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""한글 파일 이름 렌더 결과 다운로드 회귀 검증 (H2) — local/server.py

  · 한글 이름 원본으로 동기 렌더(POST /render) → 200 + 실제 MP4 바이트
  · 비동기 렌더 후 GET /render?job=…&download=1 → 200 + 실제 MP4 바이트
  · Content-Disposition 은 ASCII filename= 과 UTF-8 filename*= 을 함께 보낸다 (RFC 6266/5987)
  · X-Render-Info 는 ASCII JSON

사용:
  python3 tests/korean_filename_check.py      (ffmpeg 필요)
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))

import server as SRV  # noqa: E402

PASS: list[str] = []
FAIL: list[str] = []
OUT = os.path.join(ROOT, "tests", "out", "korean-name")


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def request(base: str, method: str, path: str, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=180) as res:
            return res.status, dict(res.headers), res.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read()
    except Exception as exc:  # noqa: BLE001 — 끊긴 연결도 실패로 기록
        return 0, {}, repr(exc).encode()


def project() -> dict:
    return {"app": "shorts-editor", "version": 1,
            "source": {"name": "여행 영상.mp4", "width": 320, "height": 240, "duration": 1, "fps": 15},
            "output": {"width": 320, "height": 240, "fps": 15, "crf": 32, "preset": "ultrafast"},
            "segments": [{"start": 0, "end": 1, "speed": 1}]}


def main() -> int:
    print("=" * 72)
    print("한글 파일 이름 렌더 다운로드 검증")
    print("=" * 72)

    print("\n· Content-Disposition 함수")
    cd = SRV.content_disposition("여행_shorts.mp4")
    check("한글 이름 → ASCII 대체 + filename*", cd.startswith('attachment; filename="')
          and "filename*=UTF-8''%EC%97%AC%ED%96%89_shorts.mp4" in cd, cd)
    cd.encode("latin-1")
    check("영문 이름은 그대로", SRV.content_disposition("shorts.mp4") == 'attachment; filename="shorts.mp4"')
    check("따옴표·줄바꿈 제거", '\n' not in SRV.content_disposition('a"b\r\nc.mp4')
          and SRV.content_disposition('a"b\r\nc.mp4').count('"') == 2)
    check("header_value 가 latin-1 로 보낼 수 있는 값", SRV.header_value("곡\r\nX: y").encode("latin-1") is not None)

    if not shutil.which("ffmpeg"):
        print("  (ffmpeg 없음 — HTTP 검사 건너뜀)")
        return 1 if FAIL else 0
    os.makedirs(OUT, exist_ok=True)
    src = os.path.join(OUT, "여행.mp4")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                    "testsrc=size=320x240:rate=15", "-t", "1", "-pix_fmt", "yuv420p", src], check=True)

    httpd = SRV.build_server("127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        print("\n· 동기 렌더")
        st, hdrs, body = request(base, "POST", "/render", {"videoPath": src, "project": project()})
        check("POST /render → 200 + MP4 바이트", st == 200 and len(body) > 1000 and body[4:8] == b"ftyp",
              f"status {st}, {len(body)} bytes")
        disp = hdrs.get("Content-Disposition", "")
        check("Content-Disposition 에 UTF-8 이름", "filename*=UTF-8''" in disp
              and urllib.parse.unquote(disp.split("filename*=UTF-8''")[-1]).startswith("여행"), disp)
        info = hdrs.get("X-Render-Info", "")
        try:
            parsed = json.loads(info)
        except ValueError:
            parsed = None
        check("X-Render-Info 는 ASCII JSON", bool(parsed) and info.isascii(), info[:80])

        print("\n· 비동기 렌더 → 다운로드")
        st, _h, body = request(base, "POST", "/render?async=1", {"videoPath": src, "project": project()})
        job = (json.loads(body) if st == 202 else {}).get("job")
        check("POST /render?async=1 → 202", st == 202 and bool(job), f"status {st}")
        state = ""
        for _ in range(600):
            st, _h, body = request(base, "GET", f"/render?job={job}")
            state = json.loads(body).get("state")
            if state in ("done", "error", "cancelled"):
                break
            time.sleep(0.2)
        check("작업 완료", state == "done", state)
        st, hdrs, body = request(base, "GET", f"/render?job={job}&download=1")
        check("download=1 → 200 + MP4 바이트", st == 200 and len(body) > 1000 and body[4:8] == b"ftyp",
              f"status {st}, {len(body)} bytes")
    finally:
        httpd.shutdown()

    print()
    print(f"결과: {len(PASS)} 통과 / {len(FAIL)} 실패")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
