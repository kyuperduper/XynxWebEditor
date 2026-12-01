#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CLI 렌더 검증 — 기본(전환·자막·BGM) + 1차 확장(이펙트·크로마키·PIP·키프레임·SFX·페이드·역재생·프리즈·자막 애니메이션)
+ 2차 확장(AI 누끼: 단색·블러 배경, 마스크 없는 폴백 경고)
+ 3차(v23): 화면 페이드 인/아웃(실제 프레임 밝기) · V1 축소(줌 0.5 = 화면 가운데 작게).

`local/render.py` 를 브라우저 없이 실행해 결과 규격(해상도·길이·오디오)과
**실제 픽셀**(비네트·크로마키·PIP·키프레임)을 확인한다.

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
GREEN = os.path.join(MEDIA, "clip_green.mp4")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")
RAMP = os.path.join(MEDIA, "clip_ramp.mp4")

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


def make_media():
    """검증용 영상/사진/BGM + 초록 배경(크로마키) 클립"""
    ff = ffmpeg_bin()
    os.makedirs(MEDIA, exist_ok=True)
    if not os.path.isfile(CLIP_L) or os.path.getsize(CLIP_L) < 10000:
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=1280x720:rate=30:duration=6",
                        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
                        "-shortest", CLIP_L], check=True, capture_output=True)
    if not os.path.isfile(CLIP_P):
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=720x1280:rate=30:duration=4",
                        "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=4",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
                        "-shortest", CLIP_P], check=True, capture_output=True)
    if not os.path.isfile(PHOTO):
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=1080x1920:rate=30:duration=1",
                        "-frames:v", "1", PHOTO], check=True, capture_output=True)
    if not os.path.isfile(GREEN) or os.path.getsize(GREEN) < 5000:
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "color=c=0x00FF00:s=720x1280:r=30:d=3",
                        "-vf", "drawbox=x=260:y=200:w=200:h=200:color=red@1:t=fill",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", GREEN],
                       check=True, capture_output=True)
    if not os.path.isfile(BGM):
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "sine=frequency=330:sample_rate=48000:duration=6",
                        "-af", "volume=6,tremolo=f=2:d=0.85",
                        "-c:a", "aac", "-b:a", "128k", BGM], check=True, capture_output=True)
    if not os.path.isfile(RAMP):
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "color=c=black:s=320x240:r=30:d=2",
                        "-vf", "geq=lum='255*T/2':cb=128:cr=128,format=yuv420p",
                        "-c:v", "libx264", RAMP], check=True, capture_output=True)


def frame_at(path, t, dest):
    subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-ss", f"{t:.3f}", "-i", path,
                    "-frames:v", "1", dest], capture_output=True)
    return dest if os.path.isfile(dest) else None


def px(path, x, y):
    try:
        from PIL import Image
        im = Image.open(path).convert("RGB")
        w, h = im.size
        x = max(0, min(w - 1, int(x)))
        y = max(0, min(h - 1, int(y)))
        return im.getpixel((x, y))
    except ImportError:
        pr = probe(path)
        w = max(1, pr["width"])
        h = max(1, pr["height"])
        cx = max(0, min(w - 1, int(x)))
        cy = max(0, min(h - 1, int(y)))
        raw = subprocess.run(
            [ffmpeg_bin(), "-hide_banner", "-i", path, "-vf", f"crop=1:1:{cx}:{cy}",
             "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
            capture_output=True
        ).stdout
        return (raw[0], raw[1], raw[2]) if len(raw) >= 3 else (0, 0, 0)


def gray_bytes(path, crop_box=None, size=None):
    vf = []
    if crop_box:
        x0, y0, x1, y1 = crop_box
        vf.append(f"crop={x1 - x0}:{y1 - y0}:{x0}:{y0}")
    if size:
        vf.append(f"scale={size[0]}:{size[1]}")
    cmd = [ffmpeg_bin(), "-hide_banner", "-i", path]
    if vf:
        cmd += ["-vf", ",".join(vf)]
    cmd += ["-f", "rawvideo", "-pix_fmt", "gray", "-"]
    return subprocess.run(cmd, capture_output=True).stdout


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)
    make_media()

    # ------------------------------------------------------------------ 1) 기본
    project = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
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

    # ------------------------------------------------------------------ 2) 1차 확장
    print("\n· 1차 확장 렌더 (이펙트·크로마키·PIP·키프레임·SFX·페이드·역재생·프리즈·자막 애니메이션)")
    ext = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 23, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0, "loop": False, "muted": True, "name": "", "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": [
            # 비네트 + 키프레임(줌 1→1.7) + 페이드 + 음성 프리셋 + 노이즈 감소
            {"id": "e1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
             "start": 0.2, "end": 2.0, "speed": 1,
             "crop": {"zoom": 1, "panX": 0, "panY": 0},
             "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
             "visual": {"effect": "vignette", "intensity": 1},
             "fadeIn": 0.6, "fadeOut": 0.4, "voice": "high", "denoise": True,
             "keyframes": [
                 {"t": 0, "x": -0.4, "y": 0, "scale": 1.0, "opacity": 1},
                 {"t": 1.6, "x": 0.4, "y": 0, "scale": 1.7, "opacity": 1},
             ],
             "transition": {"type": "none", "duration": 0.4}},
            # 크로마키 (초록 → 검정)
            {"id": "e2", "kind": "video", "mediaId": "m4", "name": "clip_green.mp4",
             "start": 0, "end": 1.6, "speed": 1,
             "crop": {"zoom": 1, "panX": 0, "panY": 0},
             "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
             "chroma": {"enabled": True, "color": "#00FF00", "similarity": 0.35, "blend": 0.1},
             "transition": {"type": "none", "duration": 0.4}},
            # 프리즈 프레임 1.2초
            {"id": "e3", "kind": "freeze", "mediaId": "m1", "name": "freeze",
             "start": 0, "end": 1.2, "speed": 1, "freezeAt": 1.0,
             "crop": {"zoom": 1, "panX": 0, "panY": 0},
             "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
             "transition": {"type": "none", "duration": 0.4}},
            # 역재생
            {"id": "e4", "kind": "video", "mediaId": "m2", "name": "clip_portrait.mp4",
             "start": 0, "end": 1.2, "speed": 1, "reverse": True,
             "crop": {"zoom": 1, "panX": 0, "panY": 0},
             "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
             "transition": {"type": "none", "duration": 0.4}},
        ],
        "pips": [
            {"id": "p1", "mediaId": "m3", "name": "photo_portrait.png", "kind": "image",
             "start": 0.4, "duration": 3.0, "x": 0.74, "y": 0.24, "scale": 0.3,
             "opacity": 0.95, "chroma": {"enabled": False}},
        ],
        "sfx": [
            {"id": "f1", "kind": "pop", "name": "팝", "start": 0.3, "duration": 0.16, "volume": 0.9},
            {"id": "f2", "kind": "whoosh", "name": "슈웅", "start": 2.0, "duration": 0.55, "volume": 0.8},
        ],
        "subtitles": [
            {"id": "a1", "start": 2.2, "end": 4.0, "text": "팝 자막", "x": 0.5, "y": 0.2,
             "fontSize": 72, "color": "#FFFFFF", "bold": True, "background": "box",
             "bgColor": "#000000", "bgOpacity": 0.5, "anim": "pop"},
            {"id": "a2", "start": 4.1, "end": 6.0, "text": "타이핑 자막", "x": 0.5, "y": 0.8,
             "fontSize": 64, "color": "#FFE066", "bold": True, "background": "outline",
             "bgColor": "#000000", "bgOpacity": 0.9, "anim": "typewriter"},
        ],
    }
    extj = os.path.join(OUT_DIR, "render-check-extension.json")
    with open(extj, "w", encoding="utf-8") as fh:
        json.dump(ext, fh, ensure_ascii=False, indent=2)
    out2 = os.path.join(OUT_DIR, "render-check-extension.mp4")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", CLIP_L, "--clip", GREEN, "--clip", PHOTO, "--clip", CLIP_P,
                           "--project", extj, "--pip", f"m3={PHOTO}", "--out", out2, "--json"],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        print(proc.stdout[-2500:], proc.stderr[-2500:])
        check("확장 렌더 성공", False, f"exit {proc.returncode}")
        print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
        return 1
    res2 = json.loads(proc.stdout[proc.stdout.index("{"):])
    check("확장 렌더 성공", res2.get("ok") is True)
    check("PIP 1개 인식", res2.get("pips") == 1, str(res2.get("pips")))
    check("효과음 2개 인식", res2.get("sfx") == 2, str(res2.get("sfx")))
    pr2 = probe(out2)
    total2 = 1.8 + 1.6 + 1.2 + 1.2
    check("확장 렌더 해상도", pr2["width"] == 1080 and pr2["height"] == 1920, f"{pr2['width']}x{pr2['height']}")
    check("확장 렌더 길이", abs(pr2["duration"] - total2) < 0.4, f"{pr2['duration']}s vs {total2}s")
    check("확장 렌더 오디오", pr2["audio"])

    # --- 픽셀 검증 -------------------------------------------------------
    # 비네트: 같은 클립의 중앙과 모서리 밝기 차이
    f1 = frame_at(out2, 0.9, os.path.join(OUT_DIR, "ext-f1.png"))
    if f1:
        center = px(f1, 540, 960)
        corner = px(f1, 30, 30)
        cb = sum(center) / 3
        kb = sum(corner) / 3
        check("비네트: 모서리가 중앙보다 어둡다", kb + 8 < cb, f"corner {kb:.0f} < center {cb:.0f}")
    else:
        check("비네트 프레임 추출", False)

    # 키프레임: 시작(줌 1.0)과 끝(줌 1.7)에서 화면 내용이 달라야 한다
    fa = frame_at(out2, 0.35, os.path.join(OUT_DIR, "ext-kf-a.png"))
    fb = frame_at(out2, 1.6, os.path.join(OUT_DIR, "ext-kf-b.png"))
    if fa and fb:
        ba = gray_bytes(fa, size=(64, 64))
        bb = gray_bytes(fb, size=(64, 64))
        mean = sum(abs(x - y) for x, y in zip(ba, bb)) / max(1, len(ba))
        check("키프레임: 줌·팬이 시간에 따라 변한다", mean > 6, f"mean diff {mean:.1f}")
    else:
        check("키프레임 프레임 추출", False)

    # 크로마키: 초록 영역이 검정으로 (초록 클립 구간 1.8~3.4초)
    fc = frame_at(out2, 2.6, os.path.join(OUT_DIR, "ext-chroma.png"))
    if fc:
        g = px(fc, 140, 300)
        check("크로마키: 초록 → 검정", g[1] < 70 and g[0] < 70 and g[2] < 70, str(g))
    else:
        check("크로마키 프레임 추출", False)

    # PIP: 오른쪽 위 영역에 사진이 얹혀 있다 (검정이 아님)
    fp = frame_at(out2, 2.2, os.path.join(OUT_DIR, "ext-pip.png"))
    if fp:
        pip_px = px(fp, int(0.74 * 1080), int(0.24 * 1920))
        check("PIP: 오버레이 영역에 내용이 있다", sum(pip_px) > 45, str(pip_px))
    else:
        check("PIP 프레임 추출", False)

    # 자막 애니메이션: 팝 자막 시작 직후와 중간의 픽셀이 다르다
    s1 = frame_at(out2, 2.24, os.path.join(OUT_DIR, "ext-sub-a.png"))
    s2 = frame_at(out2, 2.9, os.path.join(OUT_DIR, "ext-sub-b.png"))
    if s1 and s2:
        ba = gray_bytes(s1, crop_box=(0, 250, 1080, 600), size=(96, 32))
        bb = gray_bytes(s2, crop_box=(0, 250, 1080, 600), size=(96, 32))
        mean = sum(abs(x - y) for x, y in zip(ba, bb)) / max(1, len(ba))
        check("자막 애니메이션(팝): 시간에 따라 변한다", mean > 1.5, f"mean diff {mean:.2f}")
    else:
        check("자막 애니메이션 프레임 추출", False)

    # 역재생: 밝기 0→255 로 차오르는 클립이 거꾸로면 255→0 이어야 한다
    rev_src = {"app": "shorts-editor", "version": 3, "aspect": "9:16",
               "output": {"width": 320, "height": 240, "fps": 30, "crf": 30, "preset": "veryfast"},
               "audio": {"volume": 0, "muted": True},
               "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                       "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
               "pips": [], "sfx": [], "subtitles": []}
    lums = {}
    for rev in (False, True):
        proj = dict(rev_src)
        proj["clips"] = [{"id": "r1", "kind": "video", "mediaId": "m1", "name": "ramp",
                          "start": 0.0, "end": 2.0, "speed": 1,
                          "crop": {"zoom": 1, "panX": 0, "panY": 0},
                          "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                          "reverse": rev, "transition": {"type": "none", "duration": 0.4}}]
        pj2 = os.path.join(OUT_DIR, f"render-reverse-{int(rev)}.json")
        with open(pj2, "w", encoding="utf-8") as fh:
            json.dump(proj, fh)
        out3 = os.path.join(OUT_DIR, f"render-reverse-{int(rev)}.mp4")
        proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                               "--clip", RAMP, "--project", pj2, "--out", out3, "--json"],
                              capture_output=True, text=True)
        if proc.returncode != 0:
            check("역재생 렌더", False, proc.stderr[-400:])
            break
        vals = []
        for tag, t in (("a", 0.05), ("b", 1.9)):
            fr = frame_at(out3, t, os.path.join(OUT_DIR, f"rev-{int(rev)}-{tag}.png"))
            gb = gray_bytes(fr) if fr else b""
            vals.append((sum(gb) / len(gb)) if gb else 0.0)
        lums[rev] = vals
    if len(lums) == 2:
        f0, f1 = lums[False]
        r0, r1 = lums[True]
        check("역재생: 정방향은 밝아지고 역재생은 어두워진다",
              f0 < 30 and f1 > 200 and r0 > 200 and r1 < 30,
              f"fwd {f0:.0f}→{f1:.0f} · rev {r0:.0f}→{r1:.0f}")



    # ------------------------------------------------------------------ 3) 화면 페이드 · 축소(줌<1)
    print("\n· 화면 페이드 인/아웃 + V1 축소(줌 0.5) 렌더 (v23)")
    RAMP2 = os.path.join(OUT_DIR, "fade-zoom-source.mp4")
    if not os.path.isfile(RAMP2):
        subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "color=c=white:s=320x240:r=30:d=2",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", RAMP2], check=True, capture_output=True)
    base_fade = {
        "app": "shorts-editor", "version": 3, "aspect": "16:9",
        "output": {"width": 320, "height": 240, "fps": 30, "crf": 28, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": True},
        "bgm": {"volume": 0, "loop": False, "muted": True, "name": "", "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": [], "pips": [], "sfx": [], "subtitles": [],
    }
    fade_clip = {"id": "f1", "kind": "video", "mediaId": "m1", "name": "white.mp4",
                 "start": 0, "end": 2, "speed": 1,
                 "crop": {"zoom": 1, "panX": 0, "panY": 0},
                 "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                 "fadeIn": 0.6, "fadeOut": 0.5,
                 "transition": {"type": "none", "duration": 0}}
    prog = dict(base_fade)
    prog["clips"] = [fade_clip]
    pj_fade = os.path.join(OUT_DIR, "render-fade.json")
    with open(pj_fade, "w", encoding="utf-8") as fh:
        json.dump(prog, fh, ensure_ascii=False)
    out_fade = os.path.join(OUT_DIR, "render-fade.mp4")
    pr_fade = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                              "--clip", RAMP2, "--project", pj_fade, "--out", out_fade, "--json"],
                             capture_output=True, text=True)
    ok_fade = pr_fade.returncode == 0
    check("페이드 렌더 성공", ok_fade, "" if ok_fade else pr_fade.stderr[-300:])
    if ok_fade:
        def mean_lum(t):
            fr = frame_at(out_fade, t, os.path.join(OUT_DIR, f"fade-{t}.png"))
            gb = gray_bytes(fr) if fr else b""
            return (sum(gb) / len(gb)) if gb else 0.0
        l0, l1, l2, l3 = mean_lum(0.05), mean_lum(0.35), mean_lum(1.0), mean_lum(1.93)
        check("페이드 인: 0초 근처는 어둡고 중간은 밝다", l0 < 60 < l1 < 200,
              f"{l0:.0f} → {l1:.0f} (중간 {l2:.0f})")
        check("페이드 아웃: 끝 근처는 다시 어둡다", l3 < 110 < l2, f"{l2:.0f} → {l3:.0f}")
        check("페이드 가운데는 원본 밝기 그대로", l2 > 235, f"{l2:.0f}")

    # 축소(줌 0.5) — 흰 영상이 화면 가운데 작게 놓이고 가장자리는 검은 배경
    shrink_clip = dict(fade_clip)
    shrink_clip = {k: v for k, v in shrink_clip.items() if k not in ("fadeIn", "fadeOut")}
    shrink_clip["crop"] = {"zoom": 0.5, "panX": 0, "panY": 0}
    prog2 = dict(base_fade)
    prog2["clips"] = [shrink_clip]
    pj_sh = os.path.join(OUT_DIR, "render-shrink.json")
    with open(pj_sh, "w", encoding="utf-8") as fh:
        json.dump(prog2, fh, ensure_ascii=False)
    out_sh = os.path.join(OUT_DIR, "render-shrink.mp4")
    pr_sh = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                            "--clip", RAMP2, "--project", pj_sh, "--out", out_sh, "--json"],
                           capture_output=True, text=True)
    ok_sh = pr_sh.returncode == 0
    check("축소(줌 0.5) 렌더 성공", ok_sh, "" if ok_sh else pr_sh.stderr[-300:])
    if ok_sh:
        shr = probe(out_sh)
        sw_, sh_ = shr["width"] or 1920, shr["height"] or 1080
        fr = frame_at(out_sh, 1.0, os.path.join(OUT_DIR, "shrink-frame.png"))
        if fr:
            center = px(fr, sw_ / 2, sh_ / 2)
            corner = px(fr, 3, 3)
            check("축소: 가운데에 영상이 있다 (밝다)", min(center) > 180, str(center))
            check("축소: 모서리는 배경(검정)", max(corner) < 60, str(corner))
            # 실제 픽셀의 밝은 영역 = compute_crop 이 계산한 자리 (웹 render-core.js 와 같은 식)
            sys.path.insert(0, os.path.join(ROOT, "local"))
            import render as REND  # noqa: E402
            crop = REND.compute_crop(320, 240, sw_, sh_, 0.5, 0, 0)
            gb = gray_bytes(fr)
            wq, hq = sw_, sh_
            rows = [i for i in range(hq) if gb[i * wq:(i + 1) * wq].count(0) != wq]
            cols = [x for x in range(wq)
                    if any(gb[y * wq + x] > 120 for y in range(0, hq, max(1, hq // 120)))]
            if rows and cols:
                mx0, mx1 = min(cols), max(cols)
                my0, my1 = min(rows), max(rows)
                check("축소: 그려진 사각형이 compute_crop 과 일치 (좌우)",
                      abs(mx0 - crop["ox"]) <= 3 and abs((mx1 - mx0 + 1) - crop["dw"]) <= 3,
                      f"pixel {mx0}..{mx1} vs expect {crop['ox']}..{crop['ox'] + crop['dw']}")
                check("축소: 그려진 사각형이 compute_crop 과 일치 (상하)",
                      abs(my0 - crop["oy"]) <= 3 and abs((my1 - my0 + 1) - crop["dh"]) <= 3,
                      f"pixel {my0}..{my1} vs expect {crop['oy']}..{crop['oy'] + crop['dh']}")
                check("축소: 화면의 일부만 차지한다", (mx1 - mx0 + 1) < sw_ * 0.9,
                      f"{mx1 - mx0 + 1}px / {sw_}px")
            else:
                check("축소: 그려진 사각형이 compute_crop 과 일치 (좌우)", False, "밝은 영역 없음")

    # ------------------------------------------------------------------ 3) AI 누끼
    print("\n· AI 누끼 렌더 (단색·블러 배경 · 마스크 없는 폴백)")
    sys.path.insert(0, os.path.join(ROOT, "local"))
    os.environ.setdefault("XYNX_AI_MOCK", "1")
    import ai as AI  # noqa: E402
    matte = os.path.join(OUT_DIR, "ai-nukgi.matte.mp4")
    mask_res = AI.make_matte(CLIP_P, matte, fps=10)
    check("누끼 마스크 생성", mask_res.get("ok") is True and os.path.isfile(matte), str(mask_res)[:160])
    mf = frame_at(matte, 1.0, os.path.join(OUT_DIR, "ai-matte.png"))
    if mf:
        mw, mh = mask_res.get("width", 480), mask_res.get("height", 852)
        corner = px(mf, 4, 4)
        center = px(mf, int(mw * 0.5), int(mh * 0.55))
        check("마스크: 모서리 검정 · 가운데 흰색", max(corner) < 40 and min(center) > 190,
              f"corner {corner} center {center}")

    def bg_project(mode, with_mask=True):
        bg = {"enabled": True, "mode": mode, "color": "#223344", "feather": 0.6}
        if with_mask:
            bg["maskPath"] = matte
        return {
            "app": "shorts-editor", "version": 3, "aspect": "9:16",
            "output": {"width": 540, "height": 960, "fps": 30, "crf": 26, "preset": "veryfast"},
            "audio": {"volume": 1, "muted": False},
            "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                    "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
            "clips": [{"id": "b1", "kind": "video", "mediaId": "m1", "name": "clip_portrait.mp4",
                       "start": 0.0, "end": 2.0, "speed": 1,
                       "crop": {"zoom": 1, "panX": 0, "panY": 0},
                       "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                       "bgRemove": bg,
                       "transition": {"type": "none", "duration": 0.4}}],
            "pips": [], "sfx": [], "subtitles": [],
        }

    def patch_std(path, box):
        gb = gray_bytes(path, crop_box=box)
        if not gb:
            return 0.0
        mean = sum(gb) / len(gb)
        return (sum((v - mean) ** 2 for v in gb) / len(gb)) ** 0.5

    bg_results = {}
    baseline_png = None
    for mode in ("original", "solid", "blur"):
        proj = bg_project(mode)
        pj3 = os.path.join(OUT_DIR, f"render-nukgi-{mode}.json")
        with open(pj3, "w", encoding="utf-8") as fh:
            json.dump(proj, fh, ensure_ascii=False)
        out3 = os.path.join(OUT_DIR, f"render-nukgi-{mode}.mp4")
        proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                               "--clip", CLIP_P, "--project", pj3, "--out", out3, "--json"],
                              capture_output=True, text=True)
        if proc.returncode != 0:
            check(f"누끼({mode}) 렌더", False, proc.stderr[-500:])
            continue
        res3 = json.loads(proc.stdout[proc.stdout.index("{"):])
        expect_bg = 0 if mode == "original" else 1
        check(f"누끼({mode}) 렌더", res3.get("ok") is True and res3.get("bgRemoval") == expect_bg,
              f"bgRemoval={res3.get('bgRemoval')} warnings={res3.get('warnings')}")
        fr = frame_at(out3, 1.0, os.path.join(OUT_DIR, f"ai-{mode}.png"))
        if not fr:
            check(f"누끼({mode}) 프레임 추출", False)
            continue
        fpr = probe(fr)
        fw, fh = fpr["width"] or 540, fpr["height"] or 960
        corner = px(fr, int(fw * 0.02), int(fh * 0.12))
        center = px(fr, int(fw * 0.5), int(fh * 0.55))
        if mode == "original":
            baseline_png = fr
            check("누끼 끔(원본): 마스크 없이 렌더", res3.get("bgRemoval") == 0, str(res3.get("bgRemoval")))
        elif mode == "solid":
            near = all(abs(corner[i] - v) < 30 for i, v in enumerate((0x22, 0x33, 0x44)))
            check("누끼 단색: 배경이 #223344 로", near, str(corner))
            check("누끼 단색: 전경은 남아 있다", sum(abs(corner[i] - center[i]) for i in range(3)) > 40,
                  f"corner {corner} center {center}")
        else:
            check("누끼 블러: 배경이 단색이 아니다(원본 흐림)", sum(abs(corner[i] - v) for i, v in
                                                          enumerate((0x22, 0x33, 0x44))) > 40, str(corner))
            if baseline_png:
                box = (0, 120, 200, 320)   # testsrc2 색 경계가 지나는 영역
                blurred = patch_std(fr, box)
                original = patch_std(baseline_png, box)
                check("누끼 블러: 배경 디테일이 줄어든다", blurred < original * 0.75,
                      f"std blurred {blurred:.1f} < original {original:.1f}")
        bg_results[mode] = res3

    # 마스크 없이 켜면: 원본 배경으로 렌더 + 경고
    sidecar_matte = os.path.splitext(CLIP_P)[0] + ".matte.mp4"
    if os.path.isfile(sidecar_matte):
        os.remove(sidecar_matte)
    proj = bg_project("solid", with_mask=False)
    pj4 = os.path.join(OUT_DIR, "render-nukgi-nomask.json")
    with open(pj4, "w", encoding="utf-8") as fh:
        json.dump(proj, fh, ensure_ascii=False)
    out4 = os.path.join(OUT_DIR, "render-nukgi-nomask.mp4")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", CLIP_P, "--project", pj4, "--out", out4, "--json"],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        check("누끼 폴백 렌더", False, proc.stderr[-400:])
    else:
        res4 = json.loads(proc.stdout[proc.stdout.index("{"):])
        warns = " ".join(res4.get("warnings") or [])
        check("마스크 없으면 원본 배경 + 경고", res4.get("bgRemoval") == 0 and "누끼" in warns,
              warns[:160])

    # ------------------------------------------------------------------ 4) v3 멀티트랙
    print("\n· v3 자유 멀티트랙 렌더 (V2 레이어 overlay · A2 오디오 amix · 숨김 트랙 제외)")
    v3 = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 26, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0.3, "loop": True, "muted": False, "name": "", "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": [
            {"id": "c1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
             "start": 0, "end": 3, "speed": 1,
             "crop": {"zoom": 1, "panX": 0, "panY": 0},
             "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
             "transition": {"type": "none", "duration": 0.4}},
        ],
        "subtitles": [], "pips": [], "sfx": [],
        "tracks": [
            {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
            {"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None,
             "items": [{"id": "L1", "kind": "video", "mediaId": "m2", "name": "clip_portrait.mp4",
                        "start": 0, "end": 2, "speed": 1, "volume": 0.4, "muted": False,
                        "crop": {"zoom": 1, "panX": 0, "panY": 0},
                        "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                        "transition": {"type": "none", "duration": 0},
                        "visual": {"effect": "none", "intensity": 1},
                        "chroma": {"enabled": False, "color": "#00FF00", "similarity": 0.32, "blend": 0.12},
                        "bgRemove": {"enabled": False, "mode": "blur", "color": "#101014",
                                     "feather": 0.35, "maskPath": ""},
                        "opacity": 0.9, "keyframes": [],
                        "tlStart": 1.0, "trackId": "v2", "x": 0.27, "y": 0.25, "scale": 0.45}]},
            {"id": "s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles", "items": []},
            {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
            {"id": "a2", "type": "audio", "name": "A2", "order": 2, "legacy": None,
             "items": [{"id": "A2i", "kind": "audio", "mediaId": "m4", "name": "bgm_loop.m4a",
                        "start": 0.5, "duration": 2.0, "trimStart": 0, "trimEnd": 3,
                        "sourceDuration": 3, "loop": False, "volume": 0.6, "muted": False,
                        "fadeIn": 0.2, "fadeOut": 0.2, "trackId": "a2"}]},
            {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
        ],
    }
    pj5 = os.path.join(OUT_DIR, "render-v3-tracks.json")
    with open(pj5, "w", encoding="utf-8") as fh:
        json.dump(v3, fh, ensure_ascii=False, indent=2)
    out5 = os.path.join(OUT_DIR, "render-v3-tracks.mp4")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", CLIP_L, "--project", pj5,
                           "--track", "m2=" + CLIP_P, "--track", "m4=" + BGM,
                           "--out", out5, "--json"],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        print(proc.stdout[-1500:], proc.stderr[-1500:])
        check("v3 멀티트랙 렌더 성공", False, f"exit {proc.returncode}")
    else:
        r5 = json.loads(proc.stdout[proc.stdout.index("{"):])
        check("v3 멀티트랙 렌더 성공", r5.get("ok") is True)
        check("V2 레이어 1개 합성", r5.get("layers") == 1, str(r5.get("layers")))
        check("A2 오디오 1개 믹싱", r5.get("audioItems") == 1, str(r5.get("audioItems")))
        check("트랙 6개 인식", r5.get("tracks") == 6, str(r5.get("tracks")))
        pr5 = probe(out5)
        check("v3 길이 3초", abs(pr5["duration"] - 3.0) < 0.4, f"{pr5['duration']}s")
        check("v3 오디오 트랙", pr5["audio"])

        # 숨김 트랙은 렌더에서 빠진다 — 같은 시각의 픽셀이 달라야 한다
        v3b = json.loads(json.dumps(v3))
        v3b["tracks"][1]["hidden"] = True
        pj6 = os.path.join(OUT_DIR, "render-v3-hidden.json")
        with open(pj6, "w", encoding="utf-8") as fh:
            json.dump(v3b, fh, ensure_ascii=False)
        out6 = os.path.join(OUT_DIR, "render-v3-hidden.mp4")
        subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                        "--clip", CLIP_L, "--project", pj6,
                        "--track", "m2=" + CLIP_P, "--track", "m4=" + BGM,
                        "--out", out6, "--json"], capture_output=True, text=True)
        fa = os.path.join(OUT_DIR, "v3-a.png")
        fb = os.path.join(OUT_DIR, "v3-b.png")
        frame_at(out5, 1.5, fa)
        frame_at(out6, 1.5, fb)
        if os.path.isfile(fa) and os.path.isfile(fb):
            ca = px(fa, 120, 200)
            cb = px(fb, 120, 200)
            check("V2 레이어가 픽셀에 반영", ca != cb, f"{ca} vs {cb}")
            ca2 = px(fa, 980, 1800)
            cb2 = px(fb, 980, 1800)
            check("레이어 밖은 V1 그대로", abs(sum(ca2) - sum(cb2)) <= 30, f"{ca2} vs {cb2}")
        else:
            check("V2 레이어 픽셀 검증", False, "frame capture 실패")

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패 → {out2}")
    if FAIL:
        print("실패 항목:")
        for f in FAIL:
            print("  -", f)
    return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
