#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CLI 렌더 검증 — 영상 2개 + 사진 1개 + 전환 + 자유 위치 자막 + BGM → MP4.

`local/render.py` 를 브라우저 없이 실행해 결과 규격(해상도·길이·오디오)을 확인한다.

사용:
  python3 tests/render_check.py [--keep]
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")


def ffmpeg_bin():
    env = os.environ.get("FFMPEG_BIN")
    if env:
        return env
    p = shutil.which("ffmpeg")
    if p:
        return p
    import imageio_ffmpeg  # type: ignore
    return imageio_ffmpeg.get_ffmpeg_exe()


def probe(path):
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path],
                         capture_output=True, text=True).stderr
    dur = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", out)
    vid = re.search(r"Video:\s*([^\n]+)", out)
    aud = re.search(r"Audio:\s*([^\n]+)", out)
    seconds = 0.0
    if dur:
        seconds = int(dur.group(1)) * 3600 + int(dur.group(2)) * 60 + float(dur.group(3))
    size = re.search(r"(\d{2,5})x(\d{2,5})", vid.group(1)) if vid else None
    return {"duration": round(seconds, 2), "width": int(size.group(1)) if size else 0,
            "height": int(size.group(2)) if size else 0, "audio": bool(aud)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)

    project = {
        "app": "shorts-editor", "version": 2, "aspect": "9:16",
        "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 22, "preset": "veryfast"},
        "audio": {"volume": 0.9, "muted": False},
        "bgm": {"volume": 0.3, "loop": True, "muted": False, "name": "bgm_loop.m4a",
                "mediaId": "bgm", "duration": 6, "trackStart": 0.2, "trimStart": 0.2, "trimEnd": 4},
        "clips": [
            {"id": "c1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
             "start": 0.3, "end": 2.8, "speed": 1,
             "crop": {"zoom": 1.15, "panX": 0.2, "panY": 0},
             "filter": {"preset": "cinema", "brightness": -0.03, "contrast": 1.16, "saturation": 0.9},
             "transition": {"type": "dissolve", "duration": 0.4}},
            {"id": "c2", "kind": "video", "mediaId": "m2", "name": "clip_portrait.mp4",
             "start": 0, "end": 2, "speed": 1.5,
             "crop": {"zoom": 1, "panX": 0, "panY": 0},
             "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
             "transition": {"type": "wipeleft", "duration": 0.3}},
            {"id": "c3", "kind": "image", "mediaId": "m3", "name": "photo_portrait.png",
             "start": 0, "end": 3, "speed": 1,
             "crop": {"zoom": 1.4, "panX": -0.3, "panY": 0.2},
             "filter": {"preset": "mono", "brightness": 0, "contrast": 1.08, "saturation": 0},
             "transition": {"type": "none", "duration": 0.4}},
        ],
        "subtitles": [
            {"id": "s1", "start": 0.2, "end": 2.2, "text": "자유 위치 자막 A",
             "x": 0.35, "y": 0.22, "fontSize": 68, "color": "#FFFFFF", "bold": True,
             "background": "box", "bgColor": "#000000", "bgOpacity": 0.5},
            {"id": "s2", "start": 2.5, "end": 5.0, "text": "두 번째 줄\n가운데 자막",
             "x": 0.5, "y": 0.5, "fontSize": 54, "color": "#FFE066", "bold": True,
             "background": "outline", "bgColor": "#000000", "bgOpacity": 0.9},
        ],
    }
    pj = os.path.join(OUT_DIR, "render-check-project.json")
    with open(pj, "w", encoding="utf-8") as fh:
        json.dump(project, fh, ensure_ascii=False, indent=2)
    out = os.path.join(OUT_DIR, "render-check.mp4")
    print("· 렌더 중 (영상 2 + 사진 1 + 전환 2 + 자유 자막 2 + BGM)")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", CLIP_L, "--clip", CLIP_P, "--clip", PHOTO,
                           "--project", pj, "--bgm", BGM, "--out", out, "--json"],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        print(proc.stdout[-2000:], proc.stderr[-2000:])
        check("CLI 렌더 성공", False, f"exit {proc.returncode}")
        return 1
    result = json.loads(proc.stdout[proc.stdout.index("{"):])
    check("CLI 렌더 성공", result.get("ok") is True)
    check("클립 3개(사진 1)", result.get("clips") == 3 and result.get("images") == 1, str(result.get("clips")))
    check("전환 2개 적용", result.get("transitions") == 2, str(result.get("transitions")))
    check("자막 2개(자유 좌표)", result.get("subtitles") == 2, str(result.get("subtitles")))
    check("BGM 믹싱", result.get("bgm") is True)
    pr = probe(out)
    expected = 2.5 + (2 / 1.5) + 3 - 0.4 - 0.3
    check("해상도 1080×1920", pr["width"] == 1080 and pr["height"] == 1920, f"{pr['width']}x{pr['height']}")
    check("길이 일치", abs(pr["duration"] - expected) < 0.5, f"{pr['duration']}s vs {expected:.2f}s")
    check("오디오 트랙", pr["audio"])
    check("파일 크기 > 0", os.path.getsize(out) > 10000, f"{os.path.getsize(out) / 1048576:.2f}MB")
    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패 → {out}")
    if not args.keep:
        pass
    return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
