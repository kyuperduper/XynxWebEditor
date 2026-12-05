#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v64 검증 — V1 빈 공간(갭)을 실제 FFmpeg 로 렌더 (local/render.py)

확인하는 것
  1) 클립 A(0~3초) + 2초 갭 + 클립 B(5~8초) → 출력 길이 8.00초 (240프레임)
  2) 갭 구간(3.2~4.8초) 프레임이 순수 검정 (프리뷰 render-core 와 같은 #000)
  3) 갭 구간 오디오가 완전 무음
  4) 뒤 클립 B 가 정확히 5.0초에 시작하고, 그 소리도 5.0초에 시작 (오디오 싱크)
  5) 갭이 낀 경계에는 전환(디졸브)을 적용하지 않는다 — 길이·검정 그대로
  6) 첫 클립 앞 빈 공간(1.5초)도 검정 + 무음, 전체 4.50초
  7) 맞붙은 두 클립의 0.5초 디졸브는 그대로 동작한다 (회귀 — 6.00초)

사용:
  python3 tests/v64_gap_render_check.py [--keep]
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
OUT_DIR = os.path.join(ROOT, "tests", "out", "v64")
SRC_A = os.path.join(MEDIA, "v64_gapA.mp4")     # 540x960 · 3초 · 초록 · 440Hz
SRC_B = os.path.join(MEDIA, "v64_gapB.mp4")     # 540x960 · 3초 · 파랑 · 880Hz

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'OK ' if cond else 'NG '} {name}{(' — ' + detail) if detail else ''}")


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


def count_frames(path):
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path, "-map", "0:v:0",
                          "-f", "null", "-"], capture_output=True, text=True).stderr
    found = re.findall(r"frame=\s*(\d+)", out)
    return int(found[-1]) if found else 0


def make_media():
    ff = ffmpeg_bin()
    os.makedirs(MEDIA, exist_ok=True)
    for path, color, freq in ((SRC_A, "0x2FA85A", 440), (SRC_B, "0x2F5AA8", 880)):
        if os.path.isfile(path) and os.path.getsize(path) > 8000:
            continue
        subprocess.run([ff, "-hide_banner", "-y",
                        "-f", "lavfi", "-i", f"color=c={color}:s=540x960:r=30:duration=3",
                        "-f", "lavfi", "-i", f"sine=frequency={freq}:sample_rate=48000:duration=3",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
                        "-c:a", "aac", "-b:a", "96k", "-shortest", path],
                       check=True, capture_output=True)


def clip(media, start, end, **kw):
    c = {"kind": "video", "mediaId": media, "name": media, "start": start, "end": end, "speed": 1,
         "crop": {"zoom": 1, "panX": 0, "panY": 0},
         "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
         "transition": {"type": "none", "duration": 0}}
    c.update(kw)
    return c


def project(clips, subs=None):
    return {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 540, "height": 960, "fps": 30, "crf": 24, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": clips, "subtitles": subs or [], "pips": [], "sfx": [],
    }


def render(name, proj, clips_args):
    os.makedirs(OUT_DIR, exist_ok=True)
    pj = os.path.join(OUT_DIR, name + ".json")
    with open(pj, "w", encoding="utf-8") as fh:
        json.dump(proj, fh, ensure_ascii=False, indent=1)
    out = os.path.join(OUT_DIR, name + ".mp4")
    cmd = [sys.executable, os.path.join(ROOT, "local", "render.py")]
    for a in clips_args:
        cmd += ["--clip", a]
    cmd += ["--project", pj, "--out", out, "--json"]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        print(proc.stdout[-1200:], proc.stderr[-2500:])
        return None
    return out


def frame_rgb(path, t, dest):
    subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-ss", f"{t:.3f}", "-i", path,
                    "-frames:v", "1", dest], capture_output=True)
    if not os.path.isfile(dest):
        return None
    from PIL import Image
    im = Image.open(dest).convert("RGB")
    w, h = im.size
    px = im.getpixel((w // 2, h // 2))
    px2 = im.getpixel((w // 4, h // 2))
    return px, px2


def mean_brightness(path, t, dest):
    got = frame_rgb(path, t, dest)
    if not got:
        return 999.0
    (r, g, b), _ = got
    return (r + g + b) / 3.0


def pcm(path, rate=16000):
    raw = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path, "-vn", "-ac", "1",
                          "-ar", str(rate), "-f", "s16le", "-"], capture_output=True).stdout
    import array
    arr = array.array("h")
    arr.frombytes(raw[: len(raw) // 2 * 2])
    return arr, rate


def rms(arr, rate, t0, t1):
    a = max(0, int(t0 * rate))
    b = min(len(arr), int(t1 * rate))
    if b <= a:
        return 0.0
    seg = arr[a:b]
    return (sum(float(x) * x for x in seg) / len(seg)) ** 0.5


def peak(arr, rate, t0, t1):
    a = max(0, int(t0 * rate))
    b = min(len(arr), int(t1 * rate))
    if b <= a:
        return 0
    return max(abs(x) for x in arr[a:b])


def first_sound_after(arr, rate, t, thr=300):
    """t 이후에 처음 소리가 시작하는 시각 (0.01초 정밀도)."""
    step = int(0.01 * rate)
    i = int(t * rate)
    while i < len(arr):
        seg = arr[i:i + step]
        if seg and (sum(abs(x) for x in seg) / len(seg)) > thr:
            return round(i / rate, 3)
        i += step
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    ap.parse_args()
    make_media()
    os.makedirs(OUT_DIR, exist_ok=True)

    # ---------------------------------------------------------------- 1) 2초 갭
    print("\n· 클립 A(0~3초) + 2초 빈 공간 + 클립 B(5~8초)")
    gap_proj = project([
        clip("m1", 0, 3, tlStart=0),
        clip("m2", 0, 3, tlStart=5),
    ])
    out = render("gap-2s", gap_proj, [SRC_A, SRC_B])
    if not out:
        check("갭 프로젝트 렌더 성공", False)
        return 1
    pr = probe(out)
    frames = count_frames(out)
    check("전체 길이 8.00초 · 240프레임", abs(pr["duration"] - 8.0) < 0.05 and abs(frames - 240) <= 1,
          f"{pr['duration']}s · {frames}프레임")

    blacks = {}
    for t in (3.2, 3.6, 4.0, 4.5, 4.9):
        b = mean_brightness(out, t, os.path.join(OUT_DIR, f"gap-{t:.1f}.png"))
        blacks[t] = b
    check("갭 구간이 순수 검정 (밝기 < 4)",
          all(v < 4 for v in blacks.values()),
          ", ".join(f"{t:.1f}s={v:.1f}" for t, v in blacks.items()))

    a_px = frame_rgb(out, 1.0, os.path.join(OUT_DIR, "gap-a.png"))
    b_px = frame_rgb(out, 5.5, os.path.join(OUT_DIR, "gap-b.png"))
    if a_px and b_px:
        (ar, ag, ab), _ = a_px
        (br, bg, bb), _ = b_px
        check("앞 클립(1.0초)은 초록, 뒤 클립(5.5초)은 파랑", ag > ar + 10 and bb > bg + 10,
              f"A=({ar},{ag},{ab}) B=({br},{bg},{bb})")
    # 뒤 클립이 정확히 5.0초에 시작 — 4.9초는 검정, 5.1초는 파랑
    edge_before = mean_brightness(out, 4.9, os.path.join(OUT_DIR, "gap-edge-a.png"))
    edge_after = frame_rgb(out, 5.1, os.path.join(OUT_DIR, "gap-edge-b.png"))
    ok_edge = edge_after is not None and edge_before < 4 and edge_after[0][2] > edge_after[0][1] + 10
    check("뒤 클립이 5.0초에 정확히 시작 (4.9 검정 · 5.1 파랑)", ok_edge,
          f"4.9s 밝기 {edge_before:.1f} · 5.1s {edge_after[0] if edge_after else None}")

    arr, rate = pcm(out)
    check("갭 구간 오디오가 완전 무음 (3.2~4.8초 피크 0)", peak(arr, rate, 3.2, 4.8) == 0,
          f"peak={peak(arr, rate, 3.2, 4.8)}")
    check("앞 클립 소리 살아 있음 (0.5~2.5초 RMS > 500)", rms(arr, rate, 0.5, 2.5) > 500,
          f"rms={rms(arr, rate, 0.5, 2.5):.0f}")
    onset = first_sound_after(arr, rate, 4.0)
    check("뒤 클립 소리가 5.0초에 시작 (오디오 싱크)", onset is not None and abs(onset - 5.0) <= 0.05,
          f"onset={onset}s")

    # ---------------------------------------------------------------- 2) 갭 + 전환
    print("\n· 갭이 낀 경계에 디졸브 0.5초를 넣어도 적용되지 않는다")
    gap_tr = project([
        clip("m1", 0, 3, tlStart=0, transition={"type": "dissolve", "duration": 0.5}),
        clip("m2", 0, 3, tlStart=5),
    ])
    out2 = render("gap-transition", gap_tr, [SRC_A, SRC_B])
    if out2:
        pr2 = probe(out2)
        f2 = count_frames(out2)
        b2 = mean_brightness(out2, 4.0, os.path.join(OUT_DIR, "gap-tr-4.png"))
        check("전환을 넣어도 8.00초 · 갭은 검정 그대로",
              abs(pr2["duration"] - 8.0) < 0.05 and abs(f2 - 240) <= 1 and b2 < 4,
              f"{pr2['duration']}s · {f2}프레임 · 4.0s 밝기 {b2:.1f}")
    else:
        check("갭 + 전환 렌더 성공", False)

    # ---------------------------------------------------------------- 3) 첫 클립 앞 갭
    print("\n· 첫 클립 앞 1.5초 빈 공간")
    lead = project([clip("m1", 0, 3, tlStart=1.5)])
    out3 = render("lead-gap", lead, [SRC_A])
    if out3:
        pr3 = probe(out3)
        f3 = count_frames(out3)
        b3 = mean_brightness(out3, 0.7, os.path.join(OUT_DIR, "lead-0.7.png"))
        arr3, rate3 = pcm(out3)
        check("앞 빈 공간 프로젝트 4.50초 · 135프레임",
              abs(pr3["duration"] - 4.5) < 0.06 and abs(f3 - 135) <= 1,
              f"{pr3['duration']}s · {f3}프레임")
        check("앞 빈 공간이 검정 + 무음", b3 < 4 and peak(arr3, rate3, 0.1, 1.4) == 0,
              f"밝기 {b3:.1f} · peak {peak(arr3, rate3, 0.1, 1.4)}")
        a3 = frame_rgb(out3, 2.5, os.path.join(OUT_DIR, "lead-2.5.png"))
        check("클립은 1.5초 자리에서 시작", a3 is not None and a3[0][1] > a3[0][0] + 10,
              f"2.5s 픽셀 {a3[0] if a3 else None}")
    else:
        check("앞 빈 공간 렌더 성공", False)

    # ---------------------------------------------------------------- 4) 회귀 — 맞붙은 클립의 디졸브
    print("\n· 맞붙은 두 클립(0~3 · 3~6초) + 0.5초 디졸브 (회귀)")
    ab = project([
        clip("m1", 0, 3, tlStart=0, transition={"type": "dissolve", "duration": 0.5}),
        clip("m2", 0, 3, tlStart=3),
    ])
    out4 = render("abut-dissolve", ab, [SRC_A, SRC_B])
    if out4:
        pr4 = probe(out4)
        f4 = count_frames(out4)
        blend = frame_rgb(out4, 3.0, os.path.join(OUT_DIR, "abut-3.0.png"))
        check("맞붙은 경계 디졸브: 6.00초 · 180프레임", abs(pr4["duration"] - 6.0) < 0.05 and abs(f4 - 180) <= 1,
              f"{pr4['duration']}s · {f4}프레임")
        # 초록(44,167,89)과 파랑(45,87,167)의 중간 — 두 색이 실제로 섞였는지만 본다
        mixed = blend is not None and 100 < blend[0][1] < 150 and 100 < blend[0][2] < 160
        check("경계(3.0초)에서 두 클립이 섞인다 (검정도 순색도 아님)", mixed,
              f"픽셀 {blend[0] if blend else None}")
    else:
        check("맞붙은 디졸브 렌더 성공", False)

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        for f in FAIL:
            print("  실패:", f)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
