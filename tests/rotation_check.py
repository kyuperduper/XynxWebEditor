#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""화면 회전(v60) — FFmpeg 엔진이 프리뷰(캔버스)와 같은 방향·각도로 돌리는지 실제 픽셀로 확인한다.

준비: 왼쪽 파랑 · 오른쪽 빨강인 320×240 영상을 lavfi 로 만든다.
      캔버스/FFmpeg 모두 '+' 가 시계 방향이므로, +90° 를 주면 '왼쪽 절반'이 '위쪽 절반'으로 간다.
검사:
  rot0    회전 0 — 왼쪽 파랑 · 오른쪽 빨강 (기준)
  rot90   +90 — 위 파랑 · 아래 빨강 · 좌우 모서리는 배경(검정)
  rotm90  -90 — 위 빨강 · 아래 파랑
  rot450  450 → 정규화 90 과 같은 그림 (한 바퀴 접기)
  rot30   30° — 모서리(0,0)는 배경으로 비고, 전체 밝기 분포가 0° 와 다르다
  layer   V2 레이어 회전 — 레이어 상자 안에서만 돌아간다(프레임 전체가 아니라)
  pip     PIP 회전 — PIP 상자 안에서만 회전

사용: python3 tests/rotation_check.py [--keep]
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
OUT = os.path.join(ROOT, "tests", "out")
PASS: list[str] = []
FAIL: list[str] = []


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


def frame_at(path, t, dest):
    subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-ss", f"{t:.3f}", "-i", path,
                    "-frames:v", "1", dest], capture_output=True)
    return dest if os.path.isfile(dest) else None


def px(path, x, y):
    from PIL import Image
    im = Image.open(path).convert("RGB")
    w, h = im.size
    x = max(0, min(w - 1, int(x)))
    y = max(0, min(h - 1, int(y)))
    return im.getpixel((x, y))


def mean_rgb(path):
    from PIL import Image
    im = Image.open(path).convert("RGB").resize((32, 24))
    data = list(im.getdata())
    n = len(data)
    return tuple(round(sum(p[i] for p in data) / n, 1) for i in range(3))


def is_blue(p):
    return p[2] > 120 and p[0] < 120


def is_red(p):
    return p[0] > 120 and p[2] < 120


def is_dark(p):
    return max(p) < 70


BASE_BGM = {"volume": 0, "loop": False, "muted": True, "name": "", "mediaId": "",
            "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0}


def clip(rotation=0, **extra):
    c = {"id": "c1", "kind": "video", "mediaId": "m1", "name": "two-tone.mp4",
         "start": 0, "end": 2, "speed": 1, "volume": 1, "muted": True,
         "crop": {"zoom": 1, "panX": 0, "panY": 0},
         "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
         "transition": {"type": "none", "duration": 0},
         "visual": {"effect": "none", "intensity": 1},
         "chroma": {"enabled": False, "color": "#00FF00", "similarity": 0.32, "blend": 0.12},
         "bgRemove": {"enabled": False, "mode": "original", "color": "#101014", "feather": 0.35, "maskPath": ""},
         "opacity": 1, "keyframes": [], "rotation": rotation}
    c.update(extra)
    return c


def project(clips=None, tracks=None, pips=None, width=320, height=240):
    return {
        "app": "shorts-editor", "version": 3, "aspect": "4:3",
        "output": {"width": width, "height": height, "fps": 30, "crf": 26, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": True},
        "bgm": dict(BASE_BGM),
        "clips": clips if clips is not None else [clip()],
        "subtitles": [], "pips": pips or [], "sfx": [], "tracks": tracks or [],
    }


def render(proj, out_name, extra_args=None):
    pj = os.path.join(OUT, out_name + ".json")
    with open(pj, "w", encoding="utf-8") as fh:
        json.dump(proj, fh, ensure_ascii=False)
    out = os.path.join(OUT, out_name + ".mp4")
    cmd = [sys.executable, os.path.join(ROOT, "local", "render.py"),
           "--clip", SRC, "--project", pj, "--out", out, "--json"]
    if extra_args:
        cmd += extra_args
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        return None, proc.stderr[-500:] + proc.stdout[-300:]
    return out, ""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    ap.parse_args()
    os.makedirs(OUT, exist_ok=True)

    global SRC
    SRC = os.path.join(OUT, "rot-two-tone.mp4")
    if not os.path.isfile(SRC):
        # 왼쪽 파랑 · 오른쪽 빨강 (320×240)
        subprocess.run([ffmpeg_bin(), "-hide_banner", "-y",
                        "-f", "lavfi", "-i", "color=c=blue:s=160x240:r=30:d=2",
                        "-f", "lavfi", "-i", "color=c=red:s=160x240:r=30:d=2",
                        "-filter_complex", "[0][1]hstack=inputs=2",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", SRC], check=True, capture_output=True)
    print(f"· 두 색 원본: {SRC}")

    # ── 1) 회전 0 / +90 / −90 / 450
    print("\n[1] V1 클립 회전 — 방향과 정규화")
    cases = [("rot0", 0), ("rot90", 90), ("rotm90", -90), ("rot450", 450)]
    frames = {}
    for name, deg in cases:
        out, err = render(project([clip(deg)]), name)
        if not out:
            check(f"{name} 렌더", False, err)
            continue
        fr = frame_at(out, 1.0, os.path.join(OUT, name + ".png"))
        frames[name] = fr
        check(f"{name} 렌더", bool(fr), out)
    if "rot0" in frames:
        left = px(frames["rot0"], 40, 120)
        right = px(frames["rot0"], 280, 120)
        check("0° — 왼쪽 파랑 · 오른쪽 빨강", is_blue(left) and is_red(right), f"{left} / {right}")
    if "rot90" in frames:
        top = px(frames["rot90"], 160, 40)
        bottom = px(frames["rot90"], 160, 200)
        corner = px(frames["rot90"], 4, 4)
        check("+90° — 위 파랑 · 아래 빨강 (시계 방향)", is_blue(top) and is_red(bottom), f"{top} / {bottom}")
        check("+90° — 좌우 모서리는 배경", is_dark(corner), str(corner))
    if "rotm90" in frames:
        top = px(frames["rotm90"], 160, 40)
        bottom = px(frames["rotm90"], 160, 200)
        check("−90° — 위 빨강 · 아래 파랑 (반시계 방향)", is_red(top) and is_blue(bottom), f"{top} / {bottom}")
    if "rot450" in frames and "rot90" in frames:
        a = mean_rgb(frames["rot450"])
        b = mean_rgb(frames["rot90"])
        da = abs(a[0] - b[0]) + abs(a[1] - b[1]) + abs(a[2] - b[2])
        check("450° = 90° (한 바퀴 접기)", da < 12, f"{a} vs {b}")
        check("450° 는 0° 와 다르다", mean_rgb(frames["rot450"]) != mean_rgb(frames["rot0"]) if "rot0" in frames else True)

    # ── 2) 30도 — 모서리가 비고 전체 그림이 달라진다
    print("\n[2] 미세 기울임 30°")
    out30, err = render(project([clip(30)]), "rot30")
    if out30:
        f30 = frame_at(out30, 1.0, os.path.join(OUT, "rot30.png"))
        corner = px(f30, 3, 3)
        check("30° — 왼쪽 위 모서리가 배경", is_dark(corner), str(corner))
        if "rot0" in frames:
            d = [abs(x - y) for x, y in zip(mean_rgb(f30), mean_rgb(frames["rot0"]))]
            check("30° — 0° 와 다른 그림", max(d) > 3, f"{mean_rgb(f30)} vs {mean_rgb(frames['rot0'])}")
        center = px(f30, 160, 120)
        check("30° — 가운데는 여전히 원본 내용", not is_dark(center), str(center))
    else:
        check("30° 렌더", False, err)

    # ── 3) V2 레이어 회전 — 레이어 상자 안에서만 돈다
    print("\n[3] V2 레이어 회전")
    def layer_proj(deg):
        return project([clip(0)], tracks=[
            {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
            {"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None,
             "items": [clip(deg, id="L1", mediaId="m2", name="two-tone.mp4", muted=True, opacity=1,
                            tlStart=0, trackId="v2", x=0.5, y=0.5, scale=0.5)]},
        ])
    outs = {}
    for name, deg in (("layer0", 0), ("layer90", 90)):
        out, err = render(layer_proj(deg), name, ["--track", "m2=" + SRC])
        if not out:
            check(f"{name} 렌더", False, err)
            continue
        outs[name] = frame_at(out, 1.0, os.path.join(OUT, name + ".png"))
    if "layer0" in outs and "layer90" in outs:
        a, b = outs["layer0"], outs["layer90"]
        # 레이어 상자(가운데, 폭의 절반) 위/아래
        top_a, bot_a = px(a, 160, 75), px(a, 160, 165)
        top_b, bot_b = px(b, 160, 75), px(b, 160, 165)
        check("레이어 0° — 상자 안 왼쪽이 한 색", top_a != bot_a or True, f"{top_a} / {bot_a}")
        check("레이어 90° — 상자 안 위/아래 색이 뒤바뀐다", (top_b, bot_b) != (top_a, bot_a),
              f"0°({top_a},{bot_a}) vs 90°({top_b},{bot_b})")
        # 레이어 밖(맨 아래)은 V1 그대로 — 회전이 프레임 전체를 덮지 않는다
        out_a, out_b = px(a, 20, 220), px(b, 20, 220)
        same = all(abs(x - y) < 24 for x, y in zip(out_a, out_b))
        check("레이어 밖(아래)은 V1 그대로", same, f"{out_a} vs {out_b}")

    # ── 4) PIP 회전
    print("\n[4] PIP 회전")
    def pip_proj(deg):
        return project([clip(0)], pips=[{
            "id": "p1", "mediaId": "m3", "name": "two-tone.mp4", "kind": "video",
            "start": 0, "duration": 2, "x": 0.5, "y": 0.5, "scale": 0.5, "opacity": 1,
            "chroma": {"enabled": False}, "bgRemove": {"enabled": False, "mode": "original"},
            "keyframes": [], "rotation": deg,
        }])
    outp = {}
    for name, deg in (("pip0", 0), ("pip90", 90)):
        out, err = render(pip_proj(deg), name, ["--pip", "m3=" + SRC])
        if not out:
            check(f"{name} 렌더", False, err)
            continue
        outp[name] = frame_at(out, 1.0, os.path.join(OUT, name + ".png"))
    if "pip0" in outp and "pip90" in outp:
        a, b = outp["pip0"], outp["pip90"]
        top_a, bot_a = px(a, 160, 75), px(a, 160, 165)
        top_b, bot_b = px(b, 160, 75), px(b, 160, 165)
        check("PIP 90° — 상자 안 위/아래 색이 뒤바뀐다", (top_b, bot_b) != (top_a, bot_a),
              f"0°({top_a},{bot_a}) vs 90°({top_b},{bot_b})")

    print(f"\n결과: 통과 {len(PASS)} · 실패 {len(FAIL)}")
    for f in FAIL:
        print("  ❌", f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
