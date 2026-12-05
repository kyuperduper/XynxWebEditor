#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v59 안내 — V1 이 끝나고 BGM·오디오만 남은 꼬리에서 FFmpeg 엔진이 마지막 프레임을 붙잡지 않는지.

사용자 제보: V1 이 01:27 에 끝나고 오디오가 03:01 까지 있는 프로젝트에서, 끝난 뒤 구간에도
마지막 비디오 프레임이 계속 보였다(프리뷰). 웹은 v59 에서 pastEnd 로 고쳤고, FFmpeg 엔진
(`local/render.py`)은 V1 길이 뒤를 `tpad stop_mode=add color=black` 으로 이어 왔다 — 이 검사는
그 계약을 실제 렌더 결과 픽셀로 확인한다(검정이 아니라 마지막 프레임이 남으면 회귀).

사용:
  python3 tests/v59_tail_render_check.py [--keep]
필요: python3 + ffmpeg (imageio_ffmpeg 폴백)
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
CLIP = os.path.join(MEDIA, "clip_landscape.mp4")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def ffmpeg_bin():
    env = os.environ.get("FFMPEG_BIN")
    if env:
        return env
    p = shutil.which("ffmpeg")
    if p:
        return p
    import imageio_ffmpeg  # type: ignore
    return imageio_ffmpeg.get_ffmpeg_exe()


def make_media():
    ff = ffmpeg_bin()
    os.makedirs(MEDIA, exist_ok=True)
    if not os.path.isfile(CLIP) or os.path.getsize(CLIP) < 10000:
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=1280x720:rate=30:duration=6",
                        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
                        "-shortest", CLIP], check=True, capture_output=True)
    if not os.path.isfile(BGM):
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "sine=frequency=330:sample_rate=48000:duration=6",
                        "-c:a", "aac", "-b:a", "128k", BGM], check=True, capture_output=True)


def luma_at(path, t):
    """그 시각 프레임의 평균 밝기(0~255). signalstats YAVG."""
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-ss", f"{t:.3f}", "-i", path,
                          "-frames:v", "1", "-vf", "signalstats,metadata=print",
                          "-f", "null", "-"], capture_output=True, text=True).stderr
    m = re.findall(r"lavfi.signalstats.YAVG=([\d.]+)", out)
    return float(m[-1]) if m else -1.0


def duration_of(path):
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path],
                         capture_output=True, text=True).stderr
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", out)
    if not m:
        return 0.0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)
    make_media()

    project = {
        "app": "shorts-editor", "version": 3, "aspect": "16:9",
        "output": {"width": 640, "height": 360, "fps": 30, "crf": 26, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0.4, "loop": False, "muted": False, "name": "bgm_loop.m4a",
                "mediaId": "bgm", "duration": 5, "trackStart": 0, "trimStart": 0, "trimEnd": 5},
        # V1 은 2초에서 끝난다 — 2~5초는 BGM 만 남는 구간
        "clips": [
            {"id": "c1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
             "start": 0, "end": 2, "speed": 1,
             "crop": {"zoom": 1, "panX": 0, "panY": 0},
             "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
             "transition": {"type": "none", "duration": 0}},
        ],
        "subtitles": [],
    }
    pj = os.path.join(OUT_DIR, "v59-tail-project.json")
    with open(pj, "w", encoding="utf-8") as fh:
        json.dump(project, fh, ensure_ascii=False, indent=2)
    out = os.path.join(OUT_DIR, "v59-tail.mp4")
    print("· 렌더 중 (V1 2초 + BGM 5초 — 2~5초는 오디오만)")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", CLIP, "--project", pj, "--bgm", BGM,
                           "--out", out, "--json"], capture_output=True, text=True)
    if proc.returncode != 0:
        print(proc.stdout[-1500:], proc.stderr[-1500:])
        check("FFmpeg 렌더 성공", False, f"exit {proc.returncode}")
        return 1
    res = json.loads(proc.stdout[proc.stdout.index("{"):])
    check("FFmpeg 렌더 성공", res.get("ok") is True)
    dur = duration_of(out)
    check("결과 길이 5초 (V1 2초가 아니라 BGM 끝까지)", abs(dur - 5.0) < 0.2, f"{dur:.2f}s")

    l1 = luma_at(out, 1.0)
    l3 = luma_at(out, 3.5)
    check("t=1.0 — V1 프레임이 그려진다(밝음)", l1 > 20, f"YAVG={l1:.1f}")
    # YAVG 는 제한 범위(limited range)다 — 검정은 0 이 아니라 16. 마지막 프레임이 남으면 100 대다.
    check("t=3.5 — 마지막 프레임이 아니라 검정 (YAVG 16 = 검정)", 0 <= l3 <= 18, f"YAVG={l3:.1f}")

    if not args.keep:
        try:
            os.remove(out)
            os.remove(pj)
        except OSError:
            pass
    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
