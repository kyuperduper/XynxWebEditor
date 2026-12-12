#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v62 — 경계 중심 전환(디졸브·페이드·와이프) 길이 불변 · 커팅 경계 무튐 검증.

사용자가 보고한 문제:
  "디졸브를 하면 비디오 길이가 바뀌지 말아야 하는데, 하나의 클립을 커팅하고 디졸브만 넣었는데
   왜 화면이 튀게 나오는 거야."

이 검사가 확인하는 것 (local/render.py + web/js/state.js 가 같은 규칙):
  1) 10초 단일 영상을 5초에서 커팅하고 0.6초 디졸브 → 출력 길이 10.00초 그대로.
  2) 그 디졸브 구간(4.7~5.3초)의 프레임이 원본과 같다 (한 프레임도 튀지 않는다).
  3) 서로 다른 2클립 3.0 + 3.0초에 0.6초 디졸브 → 출력 길이 6.00초 그대로.
  4) 사진 2장 2.0 + 2.0초 디졸브 → 4.00초 그대로 + 경계(2.0초)에서 두 색이 50%씩 섞인다.
  5) 전환을 넣고 빼도 후속 클립·자막 위치가 그대로다 (자막이 영상 끝에 붙어 있다).

사용:
  python3 tests/v62_transition_render_check.py [--keep]
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out", "v62")
SRC = os.path.join(MEDIA, "v62_split10.mp4")     # 540x960 · 30fps · 10초 · 초마다 밝기/무늬가 흐르는 원본
SRC2 = os.path.join(MEDIA, "v62_other6.mp4")     # 540x960 · 30fps · 6초 (다른 원본)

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


def check_frames(name, path, seconds, fps=30, tol=1):
    pr = probe(path)
    frames = count_frames(path)
    want = round(seconds * fps)
    ok = abs(frames - want) <= tol and abs(pr["duration"] - seconds) <= (tol + 0.5) / fps
    check(name, ok, f"{frames}프레임 {pr['duration']}s vs {want}프레임 {seconds:.3f}s")
    return ok


def make_media():
    ff = ffmpeg_bin()
    os.makedirs(MEDIA, exist_ok=True)
    if not os.path.isfile(SRC) or os.path.getsize(SRC) < 10000:
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=540x960:rate=30:duration=10",
                        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
                        "-c:a", "aac", "-b:a", "96k", "-shortest", SRC],
                       check=True, capture_output=True)
    if not os.path.isfile(SRC2) or os.path.getsize(SRC2) < 8000:
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "smptebars=size=540x960:rate=30:duration=6",
                        "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=6",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
                        "-c:a", "aac", "-b:a", "96k", "-shortest", SRC2],
                       check=True, capture_output=True)


def clip(media, start, end, **kw):
    c = {"kind": "video", "mediaId": media, "name": media, "start": start, "end": end, "speed": 1,
         "crop": {"zoom": 1, "panX": 0, "panY": 0},
         "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
         "transition": {"type": "none", "duration": 0}}
    c.update(kw)
    return c


def image(media, end, **kw):
    c = {"kind": "image", "mediaId": media, "name": media, "start": 0, "end": end, "speed": 1,
         "crop": {"zoom": 1, "panX": 0, "panY": 0},
         "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
         "transition": {"type": "none", "duration": 0}}
    c.update(kw)
    return c


def project(clips, subs=None):
    return {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 540, "height": 960, "fps": 30, "crf": 26, "preset": "veryfast"},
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
        check(f"{name} 렌더 성공", False, f"exit {proc.returncode}")
        print(proc.stdout[-1500:], proc.stderr[-2500:])
        return None
    return out


def frame_at(path, t, dest):
    subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-ss", f"{t:.3f}", "-i", path,
                    "-frames:v", "1", dest], capture_output=True)
    return dest if os.path.isfile(dest) else None


def gray(path, size=(64, 64)):
    raw = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path,
                          "-vf", f"scale={size[0]}:{size[1]}", "-f", "rawvideo",
                          "-pix_fmt", "gray", "-"], capture_output=True).stdout
    return raw


def mae(a, b):
    if not a or not b or len(a) != len(b):
        return 999.0
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def audio_seconds(path, rate=16000):
    """디코딩한 오디오 길이(초) — 영상 길이와 따로 확인한다 (소리도 줄지 않아야 한다)."""
    raw = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path, "-vn", "-ac", "1",
                          "-ar", str(rate), "-f", "s16le", "-"], capture_output=True).stdout
    return round(len(raw) / 2 / rate, 3)


def px(path, x, y):
    from PIL import Image
    im = Image.open(path).convert("RGB")
    return im.getpixel((min(im.size[0] - 1, int(x)), min(im.size[1] - 1, int(y))))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    make_media()

    # ---------------------------------------------------------------- 1) 커팅 + 디졸브 = 길이 불변
    print("\n· 10초 원본을 5초에서 커팅 + 0.6초 디졸브 (사용자 제보 재현)")
    plain = render("cut-plain", project([clip("m1", 0, 5), clip("m1", 5, 10)]), [SRC, SRC])
    dis = render("cut-dissolve", project([
        clip("m1", 0, 5, transition={"type": "dissolve", "duration": 0.6}),
        clip("m1", 5, 10),
    ]), [SRC, SRC])
    if not plain or not dis:
        check("커팅 렌더 성공", False)
        return 1
    check_frames("커팅만: 10.00초 (300프레임)", plain, 10.0)
    check_frames("커팅 + 디졸브: 길이가 그대로 10.00초 (300프레임)", dis, 10.0)

    # 디졸브 구간(4.7~5.3초) 프레임이 '커팅만' 결과와 같은가 = 화면이 튀지 않는다
    worst = 0.0
    worst_t = 0.0
    for t in (4.0, 4.5, 4.7, 4.85, 5.0, 5.15, 5.3, 5.5, 6.0, 9.9):
        fa = frame_at(plain, t, os.path.join(OUT_DIR, f"plain-{t:.2f}.png"))
        fb = frame_at(dis, t, os.path.join(OUT_DIR, f"dis-{t:.2f}.png"))
        if not fa or not fb:
            check(f"프레임 추출 {t:.2f}s", False)
            break
        d = mae(gray(fa), gray(fb))
        if d > worst:
            worst, worst_t = d, t
    check("커팅+디졸브가 커팅만과 같은 화면 (전 구간 평균차 < 3)", worst < 3.0,
          f"최대 차이 {worst:.2f} @ {worst_t:.2f}s")

    # 원본과도 같아야 한다 (디졸브가 4.7~5.3초에 '다른 시점'을 비추지 않는다)
    ref = render("cut-reference", project([clip("m1", 0, 10)]), [SRC])
    if ref:
        worst2, worst2_t = 0.0, 0.0
        for t in (4.7, 4.85, 5.0, 5.15, 5.3):
            fa = frame_at(ref, t, os.path.join(OUT_DIR, f"ref-{t:.2f}.png"))
            fb = frame_at(dis, t, os.path.join(OUT_DIR, f"dis2-{t:.2f}.png"))
            if not fa or not fb:
                continue
            d = mae(gray(fa), gray(fb))
            if d > worst2:
                worst2, worst2_t = d, t
        check("디졸브 구간이 원본과 같다 (4.7~5.3초 평균차 < 3)", worst2 < 3.0,
              f"최대 차이 {worst2:.2f} @ {worst2_t:.2f}s")

        # 같은 원본이라도 설정이 다르면(여기서는 뒤 클립 음소거) '섞어 넘기는(xfade)' 경로를 탄다 —
        # 여유 핸들로 실제 소스 프레임을 늘려 쓰므로 중간 프레임이 원본과 같아야 한다.
        blend = render("cut-blend", project([
            clip("m1", 0, 5, transition={"type": "dissolve", "duration": 0.6}),
            clip("m1", 5, 10, muted=True, volume=0),
        ]), [SRC, SRC])
        if blend:
            check_frames("섞어 넘기는 경로도 길이 10.00초", blend, 10.0)
            worst3, worst3_t = 0.0, 0.0
            for t in (4.7, 4.85, 5.0, 5.15, 5.3):
                fa = frame_at(ref, t, os.path.join(OUT_DIR, f"ref2-{t:.2f}.png"))
                fb = frame_at(blend, t, os.path.join(OUT_DIR, f"bl-{t:.2f}.png"))
                if not fa or not fb:
                    continue
                d = mae(gray(fa), gray(fb))
                if d > worst3:
                    worst3, worst3_t = d, t
            check("섞어 넘겨도 디졸브 구간이 원본과 같다 (핸들 확장 재생)", worst3 < 3.0,
                  f"최대 차이 {worst3:.2f} @ {worst3_t:.2f}s")

    # ---------------------------------------------------------------- 2) 서로 다른 2클립 3+3
    print("\n· 서로 다른 2클립 3.0 + 3.0초 + 0.6초 디졸브")
    two = render("two-3s", project([
        clip("m1", 0, 3, transition={"type": "dissolve", "duration": 0.6}),
        clip("m2", 0, 3),
    ]), [SRC, SRC2])
    if two:
        check_frames("다른 클립 디졸브: 길이 6.00초 (180프레임)", two, 6.0)
        # 경계(3.0초)에서 두 클립이 섞인다
        before = frame_at(two, 2.0, os.path.join(OUT_DIR, "two-before.png"))
        mid = frame_at(two, 3.0, os.path.join(OUT_DIR, "two-mid.png"))
        after = frame_at(two, 4.0, os.path.join(OUT_DIR, "two-after.png"))
        if before and mid and after:
            mb = mae(gray(mid), gray(before))
            ma = mae(gray(mid), gray(after))
            check("경계(3.0초) 프레임이 앞·뒤 클립과 다르다 (섞임)", mb > 6 and ma > 6,
                  f"앞 {mb:.1f} · 뒤 {ma:.1f}")
    else:
        check("다른 클립 디졸브 렌더", False)

    # ---------------------------------------------------------------- 3) 사진 2+2 + 디졸브
    print("\n· 사진 2장 2.0 + 2.0초 + 0.6초 디졸브")
    try:
        from PIL import Image
        blue = os.path.join(OUT_DIR, "blue.png")
        red = os.path.join(OUT_DIR, "red.png")
        os.makedirs(OUT_DIR, exist_ok=True)
        if not os.path.isfile(blue):
            Image.new("RGB", (320, 568), (0, 0, 255)).save(blue)
        if not os.path.isfile(red):
            Image.new("RGB", (320, 568), (255, 0, 0)).save(red)
        ims = render("img-dissolve", project([
            image("p1", 2.0, transition={"type": "dissolve", "duration": 0.6}),
            image("p2", 2.0),
        ]), [blue, red])
        if ims:
            check_frames("사진 디졸브: 길이 4.00초 (120프레임)", ims, 4.0)
            fb = frame_at(ims, 1.0, os.path.join(OUT_DIR, "img-before.png"))
            fm = frame_at(ims, 2.0, os.path.join(OUT_DIR, "img-mid.png"))
            fa = frame_at(ims, 3.0, os.path.join(OUT_DIR, "img-after.png"))
            if fb and fm and fa:
                pb, pm, pa = px(fb, 270, 480), px(fm, 270, 480), px(fa, 270, 480)
                check("디졸브 전은 파랑", pb[2] > 170 and pb[0] < 90, str(pb))
                check("디졸브 뒤는 빨강", pa[0] > 170 and pa[2] < 90, str(pa))
                check("경계(2.0초)는 두 색이 50%씩", pm[0] > 90 and pm[2] > 90
                      and abs(pm[0] - pm[2]) < 70, str(pm))
        else:
            check("사진 디졸브 렌더", False)
    except ImportError:
        print("  (PIL 없음 — 사진 디졸브 검사 건너뜀)")

    # ---------------------------------------------------------------- 4) 전환 넣고 빼도 자막 위치 그대로
    print("\n· 전환을 넣고 빼도 후속 타임라인(자막) 위치가 그대로")
    subs = [{"id": "s1", "start": 5.6, "end": 7.6, "text": "5.6~7.6 자막", "x": 0.5, "y": 0.8,
             "fontSize": 48, "color": "#FFFFFF", "bold": True, "background": "box",
             "bgColor": "#000000", "bgOpacity": 0.6}]
    a = render("sub-plain", project([clip("m1", 0, 5), clip("m1", 5, 10)], subs), [SRC, SRC])
    b = render("sub-dissolve", project([
        clip("m1", 0, 5, transition={"type": "dissolve", "duration": 0.8}),
        clip("m1", 5, 10),
    ], subs), [SRC, SRC])
    if a and b:
        check_frames("전환 유무와 무관하게 10.00초", b, 10.0)
        ia = frame_at(a, 6.0, os.path.join(OUT_DIR, "sub-a.png"))
        ib = frame_at(b, 6.0, os.path.join(OUT_DIR, "sub-b.png"))
        diff = mae(gray(ia, (96, 96)), gray(ib, (96, 96))) if ia and ib else 999
        check("전환 유무가 자막 프레임을 바꾸지 않는다 (평균차 < 3)", diff < 3.0, f"{diff:.2f}")

    # ---------------------------------------------------------------- 5) 여러 전환 연속 · V1 숨김 · 소리 길이
    print("\n· 전환 3개 연속 (2+2+2+2초) · V1 숨김(소리만) · 오디오 길이도 그대로")
    chain = render("chain", project([
        clip("m1", 0, 2, transition={"type": "wipeleft", "duration": 0.5}),
        clip("m2", 0, 2, transition={"type": "fade", "duration": 0.4}),
        clip("m1", 4, 6, transition={"type": "dissolve", "duration": 0.6}),
        clip("m2", 2, 4),
    ]), [SRC, SRC2, SRC, SRC2])
    if chain:
        check_frames("전환 3개 연속: 8.00초 (240프레임)", chain, 8.0)
        check("전환 3개 연속: 소리도 8.00초", abs(audio_seconds(chain) - 8.0) < 0.06,
              str(audio_seconds(chain)))

    hidden = project([
        clip("m1", 0, 3, transition={"type": "dissolve", "duration": 0.6}),
        clip("m2", 0, 3),
    ])
    hidden["tracks"] = [
        {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": [], "hidden": True},
        {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
    ]
    hid = render("hidden", hidden, [SRC, SRC2])
    if hid:
        check_frames("V1 숨김 + 디졸브: 6.00초", hid, 6.0)
        check("V1 숨김 + 디졸브: 소리도 6.00초 (전환 뒤 오디오 싱크 어긋나지 않음)",
              abs(audio_seconds(hid) - 6.0) < 0.06, str(audio_seconds(hid)))

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  실패:", f)
    if not args.keep:
        pass
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
