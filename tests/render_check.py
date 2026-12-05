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
BLACK = os.path.join(MEDIA, "clip_black.mp4")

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


def count_frames(path):
    """디코딩한 영상 프레임 수 — 컨테이너 메타데이터 대신 실제 프레임을 센다."""
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path, "-map", "0:v:0",
                          "-f", "null", "-"], capture_output=True, text=True).stderr
    found = re.findall(r"frame=\s*(\d+)", out)
    return int(found[-1]) if found else 0


def check_exact_frames(name, path, seconds, fps=30, tol=1):
    """길이를 프레임 단위로 검증한다. 예: 6.00초 = 180프레임 (±1).
    이전처럼 0.4초를 느슨하게 허용하지 않는다 — 프리뷰와 결과가 1프레임 안에서 같아야 한다."""
    pr = probe(path)
    frames = count_frames(path)
    want = round(seconds * fps)
    ok = abs(frames - want) <= tol and abs(pr["duration"] - seconds) <= (tol + 0.5) / fps
    check(name, ok, f"{frames}프레임 {pr['duration']}s vs {want}프레임 {seconds:.3f}s")
    return pr, frames


def audio_peak_db(path):
    """volumedetect 로 최대 음량(dB). 오디오 스트림이 없으면 -999."""
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path, "-af", "volumedetect",
                          "-f", "null", "-"], capture_output=True, text=True).stderr
    m = re.search(r"max_volume:\s*(-?\d+(?:\.\d+)?) dB", out)
    return float(m.group(1)) if m else -999.0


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
    if not os.path.isfile(BLACK):
        subprocess.run([ff, "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "color=c=black:s=540x960:r=30:d=6",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", BLACK],
                       check=True, capture_output=True)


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
    # v62 — 전환은 경계 양쪽에 걸칠 뿐 길이를 줄이지 않는다 (Σ 클립 길이 그대로)
    expected = 2.5 + (2 / 1.5) + 3
    check("해상도 1080×1920", pr["width"] == 1080 and pr["height"] == 1920, f"{pr['width']}x{pr['height']}")
    check_exact_frames("길이 정확 일치 (클립 합 6.833초 · 전환 2개를 넣어도 그대로 = 205프레임)", out, expected)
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
    # 영상 클립 합은 5.80초지만 마지막 자막이 6.00초까지다 — 프로젝트 종료 시각은 6.00초여야 한다.
    # (v31 이전에는 5.80초를 기대하면서 0.40초 오차를 허용해 6.00초 출력도 통과했다)
    check_exact_frames("확장 렌더 길이 6.00초 (자막 끝 = 180프레임)", out2, max(total2, 6.0))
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
        check_exact_frames("v3 길이 3.00초 (90프레임)", out5, 3.0)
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


    # ------------------------------------------------------------------ 5) 프리뷰 ↔ FFmpeg 종료 시각·프레임 일치
    print("\n· 프리뷰 ↔ FFmpeg 일치 (기준 프로젝트 6.00초 · 전환 경계 · 한글 자막 안전영역 · 키프레임 · V2 단독 구간 · 음소거/솔로)")
    fixture = os.path.join(ROOT, "tests", "fixtures", "duration-parity.json")
    out_par = os.path.join(OUT_DIR, "render-parity.mp4")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", CLIP_L, "--clip", CLIP_P,
                           "--project", fixture, "--out", out_par, "--json"],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        check("기준 프로젝트 렌더 성공", False, (proc.stdout[-900:] + proc.stderr[-900:]).strip())
    else:
        rp = json.loads(proc.stdout[proc.stdout.index("{"):])
        check("기준 프로젝트 렌더 성공", rp.get("ok") is True)
        # web/js/state.js duration() 도 6.00 이다 (tests/duration-parity.test.js)
        check_exact_frames("기준 프로젝트 종료 6.00초 (영상 6.0 + 자막 끝, 180프레임)", out_par, 6.0)
        # 자막이 영상보다 긴 마지막 0.2초에도 프레임이 있다 (검은 프레임으로 끊기지 않는다)
        last = frame_at(out_par, 5.93, os.path.join(OUT_DIR, "parity-last.png"))
        gb = gray_bytes(last) if last else b""
        check("마지막 0.2초(영상 끝 뒤 자막 구간) 프레임 존재", bool(gb) and len(gb) > 1000, f"{len(gb)} bytes")

        # 전환 경계(v62 — 경계 정각 = 50%): fade 0.2초의 중간 프레임은 앞·뒤 클립 어느 쪽과도 다르다
        fa = frame_at(out_par, 1.0, os.path.join(OUT_DIR, "par-a.png"))
        fm = frame_at(out_par, 3.0, os.path.join(OUT_DIR, "par-mid.png"))
        fb = frame_at(out_par, 3.5, os.path.join(OUT_DIR, "par-b.png"))
        if fa and fm and fb:
            ga, gm, gbb = (gray_bytes(x, size=(64, 64)) for x in (fa, fm, fb))
            da = sum(abs(x - y) for x, y in zip(gm, ga)) / max(1, len(ga))
            db = sum(abs(x - y) for x, y in zip(gm, gbb)) / max(1, len(gbb))
            check("전환 경계 프레임이 앞·뒤 클립과 다르다 (섞임)", da > 8 and db > 8,
                  f"앞 {da:.1f} · 뒤 {db:.1f}")
        else:
            check("전환 경계 프레임 추출", False)

    # v61 — 디졸브 실측: 두 단색 클립(파랑 → 빨강)을 겹쳐 50% 블렌딩되는가, 길이가 정확한가
    # (사용자 제보: "영상 디졸브가 전혀 안먹고 디졸브를 걸면 비디오 길이가 바뀌는 느낌")
    print("\n· 디졸브 실측 (단색 클립 2개 · 0.6초 전환 · 경계 중심 모델)")
    try:
        from PIL import Image
        blue_png = os.path.join(OUT_DIR, "dis-blue.png")
        red_png = os.path.join(OUT_DIR, "dis-red.png")
        if not os.path.isfile(blue_png):
            Image.new("RGB", (320, 568), (0, 0, 255)).save(blue_png)
        if not os.path.isfile(red_png):
            Image.new("RGB", (320, 568), (255, 0, 0)).save(red_png)
        dis_proj = {
            "app": "shorts-editor", "version": 3, "aspect": "9:16",
            "output": {"width": 540, "height": 960, "fps": 30, "crf": 28, "preset": "veryfast"},
            "audio": {"volume": 1, "muted": True},
            "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                    "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
            "clips": [
                {"id": "b1", "kind": "image", "mediaId": "d1", "name": "dis-blue.png",
                 "start": 0, "end": 2, "speed": 1,
                 "crop": {"zoom": 1, "panX": 0, "panY": 0},
                 "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                 "transition": {"type": "dissolve", "duration": 0.6}},
                {"id": "r1", "kind": "image", "mediaId": "d2", "name": "dis-red.png",
                 "start": 0, "end": 2, "speed": 1,
                 "crop": {"zoom": 1, "panX": 0, "panY": 0},
                 "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                 "transition": {"type": "none", "duration": 0.4}},
            ],
            "subtitles": [], "pips": [], "sfx": [],
            "tracks": [
                {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
                {"id": "s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles", "items": []},
                {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
                {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
            ],
        }
        pj_dis = os.path.join(OUT_DIR, "render-dissolve.json")
        with open(pj_dis, "w", encoding="utf-8") as fh:
            json.dump(dis_proj, fh, ensure_ascii=False)
        out_dis = os.path.join(OUT_DIR, "render-dissolve.mp4")
        r = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                            "--clip", blue_png, "--clip", red_png,
                            "--project", pj_dis, "--out", out_dis, "--json"],
                           capture_output=True, text=True)
        ok_dis = r.returncode == 0 and os.path.isfile(out_dis)
        check("디졸브 프로젝트 렌더 성공", ok_dis, "" if ok_dis else r.stderr[-400:])
        if ok_dis:
            # v62 — 전환은 경계 양쪽에 걸칠 뿐 길이를 줄이지 않는다: 2 + 2 = 4.00초
            check_exact_frames("디졸브를 넣어도 길이가 그대로 정확하다 (4.00초 · 120프레임)", out_dis, 4.0)
            f_before = frame_at(out_dis, 1.0, os.path.join(OUT_DIR, "dis-before.png"))
            f_mid = frame_at(out_dis, 2.0, os.path.join(OUT_DIR, "dis-mid.png"))
            f_after = frame_at(out_dis, 3.0, os.path.join(OUT_DIR, "dis-after.png"))
            if f_before and f_mid and f_after:
                pb = px(f_before, 270, 480)
                pm = px(f_mid, 270, 480)
                pa = px(f_after, 270, 480)
                check("디졸브 전은 파랑", pb[2] > 180 and pb[0] < 80, str(pb))
                check("디졸브 뒤는 빨강", pa[0] > 180 and pa[2] < 80, str(pa))
                check("디졸브 중간(50%)은 두 색이 섞인다", pm[0] > 90 and pm[2] > 90
                      and abs(pm[0] - pm[2]) < 60, str(pm))
            else:
                check("디졸브 프레임 추출", False)
    except ImportError:
        print("     (PIL 없음 — 디졸브 픽셀 검사 생략)")

    # v62 — 사용자 제보 재현: 10초 단일 영상을 5초에서 분할(커팅)하고 0.6초 디졸브를 넣으면
    #   출력 길이가 10.00초 그대로이고, 4.7~5.3초 중간 프레임이 원본과 같다(튐 없음).
    print("\n· 커팅한 경계에 디졸브 (10초 원본 · 5초 분할 · 0.6초 디졸브 · 길이 불변·무튐)")
    split_src = os.path.join(MEDIA, "v62_split10.mp4")
    if not os.path.isfile(split_src) or os.path.getsize(split_src) < 10000:
        subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "testsrc2=size=540x960:rate=30:duration=10",
                        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
                        "-c:a", "aac", "-b:a", "96k", "-shortest", split_src],
                       check=True, capture_output=True)

    def _split_project(transition: str, name: str) -> str:
        def _c(cid, s, e, tr):
            return {"id": cid, "kind": "video", "mediaId": "m1", "name": "v62_split10.mp4",
                    "start": s, "end": e, "speed": 1,
                    "crop": {"zoom": 1, "panX": 0, "panY": 0},
                    "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                    "transition": tr}
        proj = {"app": "shorts-editor", "version": 3, "aspect": "9:16",
                "output": {"width": 540, "height": 960, "fps": 30, "crf": 26, "preset": "veryfast"},
                "audio": {"volume": 1, "muted": False},
                "clips": [_c("s1", 0, 5, {"type": transition, "duration": 0.6}), _c("s2", 5, 10, {"type": "none", "duration": 0})],
                "subtitles": [], "pips": [], "sfx": []}
        pj = os.path.join(OUT_DIR, name + ".json")
        with open(pj, "w", encoding="utf-8") as fh:
            json.dump(proj, fh, ensure_ascii=False)
        out = os.path.join(OUT_DIR, name + ".mp4")
        proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                               "--clip", split_src, "--clip", split_src,
                               "--project", pj, "--out", out, "--json"],
                              capture_output=True, text=True)
        if proc.returncode != 0:
            print(proc.stdout[-800:], proc.stderr[-1200:])
            return ""
        return out

    cut_plain = _split_project("none", "v62-cut-plain")
    cut_dis = _split_project("dissolve", "v62-cut-dissolve")
    if cut_plain and cut_dis:
        check_exact_frames("커팅만: 10.00초 (300프레임)", cut_plain, 10.0)
        check_exact_frames("커팅 + 0.6초 디졸브: 길이 그대로 10.00초 (300프레임)", cut_dis, 10.0)
        worst, worst_t = 0.0, 0.0
        for t in (4.4, 4.7, 4.85, 5.0, 5.15, 5.3, 5.6):
            fa = frame_at(cut_plain, t, os.path.join(OUT_DIR, f"v62-plain-{t:.2f}.png"))
            fb = frame_at(cut_dis, t, os.path.join(OUT_DIR, f"v62-dis-{t:.2f}.png"))
            if not fa or not fb:
                continue
            gb_a = gray_bytes(fa, size=(64, 64))
            gb_b = gray_bytes(fb, size=(64, 64))
            d = sum(abs(x - y) for x, y in zip(gb_a, gb_b)) / max(1, len(gb_a))
            if d > worst:
                worst, worst_t = d, t
        check("디졸브 구간(4.4~5.6초) 프레임이 커팅만과 같다 (튐 없음 · 평균차 < 3)", worst < 3.0,
              f"최대 {worst:.2f} @ {worst_t:.2f}s")
    else:
        check("커팅 + 디졸브 렌더", False)

    # v61 — HDR(HLG·bt2020·10bit) 클립이 섞여도 클립별로 색이 튀지 않는가
    print("\n· HDR → SDR 색 정규화 (아이폰 HLG 10bit + bt709 섞기)")
    try:
        from PIL import Image
        skin = os.path.join(OUT_DIR, "hdr-skin.png")
        if not os.path.isfile(skin):
            Image.new("RGB", (320, 568), (200, 150, 130)).save(skin)
        sdr_m = os.path.join(OUT_DIR, "hdr-sdr.mp4")
        hdr_m = os.path.join(OUT_DIR, "hdr-hlg.mp4")
        if not os.path.isfile(sdr_m):
            subprocess.run([ffmpeg_bin(), "-y", "-hide_banner", "-loop", "1", "-i", skin, "-t", "2", "-r", "30",
                            "-vf", "scale=320:568,format=yuv420p",
                            "-c:v", "libx264", "-crf", "16", "-preset", "veryfast",
                            "-pix_fmt", "yuv420p", sdr_m], capture_output=True)
        if not os.path.isfile(hdr_m):
            subprocess.run([ffmpeg_bin(), "-y", "-hide_banner", "-loop", "1", "-i", skin, "-t", "2", "-r", "30",
                            "-vf", ("scale=320:568,format=yuv420p,"
                                    "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709,"
                                    "zscale=t=linear:npl=100,format=gbrpf32le,"
                                    "zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:r=tv,format=yuv420p10le"),
                            "-c:v", "libx264", "-profile:v", "high10", "-crf", "16", "-preset", "veryfast",
                            "-x264-params", "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
                            "-colorspace", "bt2020nc", "-color_primaries", "bt2020",
                            "-color_trc", "arib-std-b67", hdr_m], capture_output=True)
        sys.path.insert(0, os.path.join(ROOT, "local"))
        import render as REND2  # noqa: E402
        c_sdr = REND2.probe_media(sdr_m, REND2.find_ffmpeg()).get("color") or {}
        c_hdr = REND2.probe_media(hdr_m, REND2.find_ffmpeg()).get("color") or {}
        check("프로브가 HDR(HLG·bt2020·10bit) 을 알아본다", c_hdr.get("hdr") is True and c_hdr.get("depth") == 10,
              str(c_hdr))
        check("프로브가 SDR 은 변환 대상으로 보지 않는다", c_sdr.get("convert") is False, str(c_sdr))
        mix_proj = {
            "app": "shorts-editor", "version": 3, "aspect": "9:16",
            "output": {"width": 540, "height": 960, "fps": 30, "crf": 26, "preset": "veryfast"},
            "audio": {"volume": 1, "muted": True},
            "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                    "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
            "clips": [
                {"id": "s1", "kind": "video", "mediaId": "h1", "name": "sdr", "start": 0, "end": 1.5,
                 "speed": 1, "crop": {"zoom": 1, "panX": 0, "panY": 0},
                 "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                 "transition": {"type": "none", "duration": 0.4}},
                {"id": "s2", "kind": "video", "mediaId": "h2", "name": "hdr", "start": 0, "end": 1.5,
                 "speed": 1, "crop": {"zoom": 1, "panX": 0, "panY": 0},
                 "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                 "transition": {"type": "none", "duration": 0.4}},
            ],
            "subtitles": [], "pips": [], "sfx": [],
            "tracks": [
                {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
                {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
            ],
        }
        pj_mix = os.path.join(OUT_DIR, "render-hdr-mix.json")
        with open(pj_mix, "w", encoding="utf-8") as fh:
            json.dump(mix_proj, fh, ensure_ascii=False)
        out_mix = os.path.join(OUT_DIR, "render-hdr-mix.mp4")
        r = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                            "--clip", sdr_m, "--clip", hdr_m,
                            "--project", pj_mix, "--out", out_mix, "--json"],
                           capture_output=True, text=True)
        ok_mix = r.returncode == 0 and os.path.isfile(out_mix)
        check("SDR + HDR 섞인 프로젝트 렌더 성공", ok_mix, "" if ok_mix else r.stderr[-400:])
        if ok_mix:
            f_sdr = frame_at(out_mix, 0.7, os.path.join(OUT_DIR, "hdr-a.png"))
            f_hdr = frame_at(out_mix, 2.2, os.path.join(OUT_DIR, "hdr-b.png"))
            if f_sdr and f_hdr:
                pa = px(f_sdr, 270, 480)
                pb = px(f_hdr, 270, 480)
                ra = (pa[0] / max(1, sum(pa)), pa[1] / max(1, sum(pa)), pa[2] / max(1, sum(pa)))
                rb = (pb[0] / max(1, sum(pb)), pb[1] / max(1, sum(pb)), pb[2] / max(1, sum(pb)))
                diff = max(abs(x - y) for x, y in zip(ra, rb))
                print(f"     SDR {pa} · HDR {pb} · 색 비율 차 {diff * 100:.1f}%")
                check("HDR 클립도 피부톤 순서(R>G>B) 유지", pb[0] > pb[1] > pb[2], str(pb))
                check("SDR·HDR 클립의 색 비율이 거의 같다 (붉어짐 없음)", diff < 0.05,
                      f"{diff * 100:.1f}% ( {pa} vs {pb} )")
            else:
                check("HDR 혼합 프레임 추출", False)
    except ImportError:
        print("     (PIL 없음 — HDR 색 검사 생략)")

    # 한글 자막 안전영역 — 검은 화면 위 흰 글자가 3% 안전영역 안에 있다
    safe = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 540, "height": 960, "fps": 30, "crf": 26, "preset": "veryfast"},
        "audio": {"volume": 0, "muted": True},
        "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": [{"id": "b1", "kind": "video", "mediaId": "m1", "name": "clip_black.mp4",
                   "start": 0, "end": 3, "speed": 1,
                   "crop": {"zoom": 1, "panX": 0, "panY": 0},
                   "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                   "transition": {"type": "none", "duration": 0}}],
        "subtitles": [{"id": "k1", "start": 0.2, "end": 2.8, "text": "한글 자막 안전영역",
                       "x": 0.5, "y": 0.82, "position": "bottom", "fontSize": 64,
                       "color": "#FFFFFF", "bold": True, "background": "box",
                       "bgColor": "#000000", "bgOpacity": 0.6, "anim": "none"}],
        "pips": [], "sfx": [], "tracks": [],
    }
    pj_safe = os.path.join(OUT_DIR, "render-safe-area.json")
    with open(pj_safe, "w", encoding="utf-8") as fh:
        json.dump(safe, fh, ensure_ascii=False)
    out_safe = os.path.join(OUT_DIR, "render-safe-area.mp4")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", BLACK, "--project", pj_safe, "--out", out_safe, "--json"],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        check("한글 자막 렌더 성공", False, proc.stderr[-600:])
    else:
        fr = frame_at(out_safe, 1.4, os.path.join(OUT_DIR, "safe-frame.png"))
        if not fr:
            check("한글 자막 프레임 추출", False)
        else:
            from PIL import Image
            im = Image.open(fr).convert("RGB")
            w, h = im.size
            pts = [(x, y) for y in range(h) for x in range(0, w, 2) if min(im.getpixel((x, y))) > 200]
            ok_text = len(pts) > 80
            check("한글 자막이 실제로 그려졌다", ok_text, f"흰 픽셀 {len(pts)}개")
            if ok_text:
                xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
                x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
                safe_ok = x0 >= w * 0.03 and x1 <= w * 0.97 and y0 >= h * 0.03 and y1 <= h * 0.97
                check("한글 자막이 안전영역(3%) 안에 있다", safe_ok,
                      f"x {x0}..{x1}/{w} · y {y0}..{y1}/{h}")
                check("한글 자막이 아래쪽 자막 영역에 있다", y0 > h * 0.55,
                      f"y0 {y0}/{h}")

    # 키프레임 확대 — 같은 클립의 시작과 끝 프레임 내용이 달라진다
    kf_proj = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 540, "height": 960, "fps": 30, "crf": 28, "preset": "veryfast"},
        "audio": {"volume": 0, "muted": True},
        "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": [{"id": "k1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
                   "start": 0, "end": 2, "speed": 1,
                   "crop": {"zoom": 1, "panX": 0, "panY": 0},
                   "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                   "keyframes": [{"t": 0, "x": 0, "y": 0, "scale": 1.0, "opacity": 1},
                                 {"t": 2, "x": 0, "y": 0, "scale": 1.8, "opacity": 1}],
                   "transition": {"type": "none", "duration": 0}}],
        "subtitles": [], "pips": [], "sfx": [], "tracks": [],
    }
    pj_kf = os.path.join(OUT_DIR, "render-kf-parity.json")
    with open(pj_kf, "w", encoding="utf-8") as fh:
        json.dump(kf_proj, fh)
    out_kf = os.path.join(OUT_DIR, "render-kf-parity.mp4")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", CLIP_L, "--project", pj_kf, "--out", out_kf, "--json"],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        check("키프레임 기준 렌더 성공", False, proc.stderr[-500:])
    else:
        check_exact_frames("키프레임 프로젝트 2.00초 (60프레임)", out_kf, 2.0)
        fa = frame_at(out_kf, 0.1, os.path.join(OUT_DIR, "kf-a.png"))
        fb = frame_at(out_kf, 1.9, os.path.join(OUT_DIR, "kf-b.png"))
        if fa and fb:
            ba = gray_bytes(fa, size=(64, 64)); bb = gray_bytes(fb, size=(64, 64))
            diff = sum(abs(x - y) for x, y in zip(ba, bb)) / max(1, len(ba))
            check("키프레임 확대가 프레임에 반영된다", diff > 6, f"mean diff {diff:.1f}")
        else:
            check("키프레임 프레임 추출", False)

    # V2 단독 구간 — V1(1초)이 끝난 뒤 V2 레이어(1.5~2.5초)까지 결과가 이어진다
    v2only = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 540, "height": 960, "fps": 30, "crf": 28, "preset": "veryfast"},
        "audio": {"volume": 0, "muted": True},
        "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": [{"id": "v1c", "kind": "video", "mediaId": "m1", "name": "clip_black.mp4",
                   "start": 0, "end": 1, "speed": 1,
                   "crop": {"zoom": 1, "panX": 0, "panY": 0},
                   "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                   "transition": {"type": "none", "duration": 0}}],
        "subtitles": [], "pips": [], "sfx": [],
        "tracks": [
            {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
            {"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None,
             "items": [{"id": "L1", "kind": "image", "mediaId": "m3", "name": "photo_portrait.png",
                        "start": 0, "end": 1, "speed": 1,
                        "crop": {"zoom": 1, "panX": 0, "panY": 0},
                        "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                        "transition": {"type": "none", "duration": 0},
                        "tlStart": 1.5, "trackId": "v2", "x": 0.5, "y": 0.5, "scale": 1.0,
                        "opacity": 1, "keyframes": []}]},
            {"id": "s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles", "items": []},
            {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
            {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
        ],
    }
    pj_v2 = os.path.join(OUT_DIR, "render-v2-only.json")
    with open(pj_v2, "w", encoding="utf-8") as fh:
        json.dump(v2only, fh, ensure_ascii=False)
    out_v2 = os.path.join(OUT_DIR, "render-v2-only.mp4")
    proc = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                           "--clip", BLACK, "--project", pj_v2,
                           "--track", "m3=" + PHOTO, "--out", out_v2, "--json"],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        check("V2 단독 구간 렌더 성공", False, proc.stderr[-600:])
    else:
        check_exact_frames("V2 단독 구간까지 2.50초 (75프레임)", out_v2, 2.5)
        f0 = frame_at(out_v2, 0.5, os.path.join(OUT_DIR, "v2only-0.png"))
        f1 = frame_at(out_v2, 2.0, os.path.join(OUT_DIR, "v2only-1.png"))
        if f0 and f1:
            b0 = gray_bytes(f0); b1 = gray_bytes(f1)
            m0 = sum(b0) / max(1, len(b0)); m1 = sum(b1) / max(1, len(b1))
            check("V1 구간은 검정, V2 단독 구간은 내용이 있다", m0 < 30 and m1 > 40,
                  f"V1 {m0:.0f} → V2 {m1:.0f}")
        else:
            check("V2 단독 구간 프레임 추출", False)

    # 음소거 · 솔로 — 트랙 상태가 실제 오디오에 반영된다
    def audio_case(name, v1_muted, a2_muted, a2_solo, a2_volume):
        proj = {
            "app": "shorts-editor", "version": 3, "aspect": "9:16",
            "output": {"width": 320, "height": 240, "fps": 30, "crf": 30, "preset": "veryfast"},
            "audio": {"volume": 1, "muted": False},
            "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                    "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
            "clips": [{"id": "s1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
                       "start": 0, "end": 2, "speed": 1,
                       "crop": {"zoom": 1, "panX": 0, "panY": 0},
                       "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                       "transition": {"type": "none", "duration": 0}}],
            "subtitles": [], "pips": [], "sfx": [],
            "tracks": [
                {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips",
                 "items": [], "muted": v1_muted},
                {"id": "s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles", "items": []},
                {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
                {"id": "a2", "type": "audio", "name": "A2", "order": 2, "legacy": None,
                 "solo": a2_solo,
                 "items": [{"id": "A2i", "kind": "audio", "mediaId": "m4", "name": "bgm_loop.m4a",
                            "start": 0, "duration": 2, "trimStart": 0, "trimEnd": 2,
                            "sourceDuration": 6, "loop": False, "volume": a2_volume,
                            "muted": a2_muted, "fadeIn": 0, "fadeOut": 0, "trackId": "a2"}]},
                {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
            ],
        }
        path_json = os.path.join(OUT_DIR, f"render-audio-{name}.json")
        with open(path_json, "w", encoding="utf-8") as fh:
            json.dump(proj, fh, ensure_ascii=False)
        path_out = os.path.join(OUT_DIR, f"render-audio-{name}.mp4")
        r = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                            "--clip", CLIP_L, "--project", path_json,
                            "--track", "m4=" + BGM, "--out", path_out, "--json"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            check(f"오디오 케이스({name}) 렌더", False, r.stderr[-400:])
            return None
        return audio_peak_db(path_out)

    peak_mute = audio_case("v1-muted", True, False, False, 1.0)
    peak_allmute = audio_case("all-muted", True, True, False, 1.0)
    peak_nosolo = audio_case("nosolo", False, False, False, 0.05)
    peak_solo = audio_case("solo", False, False, True, 0.05)
    if peak_mute is not None and peak_allmute is not None:
        check("V1 음소거 + A2 소리 → 오디오가 살아 있다", peak_mute > -20, f"{peak_mute} dB")
        check("모두 음소거 → 무음", peak_allmute < -40 or peak_allmute == -999, f"{peak_allmute} dB")
    if peak_nosolo is not None and peak_solo is not None:
        check("A2 솔로 → V1 소리가 빠지고 A2(작은 소리)만 들린다", peak_solo < -18 < peak_nosolo,
              f"일반 {peak_nosolo} dB · 솔로 {peak_solo} dB")

    # v61 — 영상 트랙 음소거·솔로가 '최종 출력'에서도 프리뷰와 같이 먹는가
    # (사용자 제보: "렌더링에 비디오 음소거 트랙이 작동하지 않는거같아 ... 최종 출력에 오디오가 다 섞이네")
    def video_track_case(name, v1_muted=False, v1_solo=False, v2_muted=False, v2_solo=False,
                         master_muted=False, clip_muted=False):
        proj = {
            "app": "shorts-editor", "version": 3, "aspect": "9:16",
            "output": {"width": 320, "height": 240, "fps": 30, "crf": 30, "preset": "veryfast"},
            "audio": {"volume": 1, "muted": master_muted},
            "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                    "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
            "clips": [{"id": "v1c", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
                       "start": 0, "end": 2, "speed": 1, "volume": 1, "muted": clip_muted,
                       "crop": {"zoom": 1, "panX": 0, "panY": 0},
                       "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                       "transition": {"type": "none", "duration": 0}}],
            "subtitles": [], "pips": [], "sfx": [],
            "tracks": [
                {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips",
                 "muted": v1_muted, "solo": v1_solo, "items": []},
                {"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None,
                 "muted": v2_muted, "solo": v2_solo,
                 "items": [{"id": "v2i", "kind": "video", "mediaId": "m2", "name": "clip_portrait.mp4",
                            "start": 0, "end": 2, "tlStart": 0, "trackId": "v2",
                            "x": 0.5, "y": 0.5, "scale": 0.4, "volume": 1, "muted": False,
                            "opacity": 1, "keyframes": []}]},
                {"id": "s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles", "items": []},
                {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
                {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
            ],
        }
        path_json = os.path.join(OUT_DIR, f"render-vtrack-{name}.json")
        with open(path_json, "w", encoding="utf-8") as fh:
            json.dump(proj, fh, ensure_ascii=False)
        path_out = os.path.join(OUT_DIR, f"render-vtrack-{name}.mp4")
        r = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                            "--clip", CLIP_L, "--project", path_json,
                            "--track", "m2=" + CLIP_P, "--out", path_out, "--json"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            check(f"영상 트랙 케이스({name}) 렌더", False, r.stderr[-400:])
            return None
        return audio_peak_db(path_out)

    op = video_track_case("plain")
    om1 = video_track_case("v1-muted", v1_muted=True)
    om2 = video_track_case("v2-muted", v2_muted=True)
    oboth = video_track_case("both-muted", v1_muted=True, v2_muted=True)
    osolo2 = video_track_case("v2-solo", v2_solo=True)
    osolo1 = video_track_case("v1-solo", v1_solo=True)
    oclip = video_track_case("clip-muted", clip_muted=True)
    omaster = video_track_case("master-muted", master_muted=True)
    print(f"     V1만 {om2} dB · V2만 {om1} dB · 둘 다 {op} dB")
    if None not in (op, om1, om2):
        check("V1 음소거 → V1 소리가 빠진다 (출력 피크가 줄어든다)", om1 < op - 1.0, f"{op} → {om1} dB")
        check("V2 트랙 음소거 → V2 레이어 소리가 빠진다", om2 < op - 1.0, f"{op} → {om2} dB")
        check("V1·V2 음소거가 서로 다른 소리를 끈다", abs(om1 - om2) > 0.3, f"{om1} vs {om2} dB")
    if oboth is not None:
        check("V1·V2 모두 음소거 → 완전 무음", oboth < -40 or oboth == -999, f"{oboth} dB")
    if osolo2 is not None and om1 is not None:
        check("V2 솔로 → 비솔로 V1 소리가 빠진다 (V1 음소거와 같은 결과)",
              abs(osolo2 - om1) < 2.0, f"솔로 {osolo2} dB vs V1음소거 {om1} dB")
    if osolo1 is not None and om2 is not None:
        check("V1 솔로 → 비솔로 V2 레이어 소리가 빠진다",
              abs(osolo1 - om2) < 2.0, f"솔로 {osolo1} dB vs V2음소거 {om2} dB")
    if oclip is not None:
        check("클립 하나만 음소거(clip.muted) → V1 소리만 빠진다",
              abs(oclip - om1) < 1.0, f"clips {oclip} dB vs V1트랙 {om1} dB")
    if omaster is not None:
        check("전체 음소거(p.audio.muted) → 무음", omaster < -40 or omaster == -999, f"{omaster} dB")

    # v61 — 볼륨 300% 증폭 · 음성 보정(노이즈 억제 + 자동 레벨)
    def vol_case(name, volume, voice="none"):
        proj = {
            "app": "shorts-editor", "version": 3, "aspect": "9:16",
            "output": {"width": 320, "height": 240, "fps": 30, "crf": 30, "preset": "veryfast"},
            "audio": {"volume": 1, "muted": False},
            "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                    "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
            "clips": [{"id": "s1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
                       "start": 0, "end": 2, "speed": 1, "volume": volume, "muted": False,
                       "voice": voice,
                       "crop": {"zoom": 1, "panX": 0, "panY": 0},
                       "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                       "transition": {"type": "none", "duration": 0}}],
            "subtitles": [], "pips": [], "sfx": [],
            "tracks": [{"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
                       {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []}],
        }
        path_json = os.path.join(OUT_DIR, f"render-vol-{name}.json")
        with open(path_json, "w", encoding="utf-8") as fh:
            json.dump(proj, fh, ensure_ascii=False)
        path_out = os.path.join(OUT_DIR, f"render-vol-{name}.mp4")
        r = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                            "--clip", CLIP_L, "--project", path_json,
                            "--out", path_out, "--json"], capture_output=True, text=True)
        if r.returncode != 0:
            check(f"볼륨/음성 케이스({name}) 렌더", False, r.stderr[-400:])
            return None
        return audio_peak_db(path_out)

    vq = vol_case("quiet", 0.1)
    v3 = vol_case("loud300", 3.0)
    vs = vol_case("speech", 0.1, voice="speech")
    if vq is not None and v3 is not None:
        check("클립 볼륨 300% 가 실제로 ~9.5dB 키운다", v3 > vq + 7, f"{vq} dB → {v3} dB")
    if vq is not None and vs is not None:
        check("음성 보정(speech)이 작은 소리를 올린다", vs > vq + 2, f"{vq} dB → {vs} dB")

    # ------------------------------------------------------------------ 7) 오디오 분리(J·L 컷) — 영상에서 떼어 낸 소리도 FFmpeg 에서 난다
    print("\n· 오디오 분리 렌더 (V1 음소거 + A2 = 같은 영상 파일에서 떼어 낸 소리)")
    def detach_case(name, item_muted, v1_muted):
        proj = {
            "app": "shorts-editor", "version": 3, "aspect": "9:16",
            "output": {"width": 540, "height": 960, "fps": 30, "crf": 28, "preset": "veryfast"},
            "audio": {"volume": 1, "muted": False},
            "bgm": {"volume": 0, "loop": False, "muted": True, "mediaId": "",
                    "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
            "clips": [{"id": "d1", "kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4",
                       "start": 0, "end": 2, "speed": 1, "volume": 1, "muted": v1_muted,
                       "crop": {"zoom": 1, "panX": 0, "panY": 0},
                       "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
                       "transition": {"type": "none", "duration": 0}}],
            "subtitles": [], "pips": [], "sfx": [],
            "tracks": [
                {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips", "items": []},
                {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
                {"id": "a2", "type": "audio", "name": "A2", "order": 2, "legacy": None,
                 "items": [{"id": "det", "kind": "audio", "mediaId": "m1", "name": "clip_landscape.mp4",
                            "start": 0, "duration": 3, "trimStart": 0, "trimEnd": 3,
                            "sourceDuration": 6, "sourceKind": "video", "loop": False,
                            "volume": 1, "muted": item_muted, "fadeIn": 0, "fadeOut": 0, "trackId": "a2"}]},
                {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
            ],
        }
        path_json = os.path.join(OUT_DIR, f"render-detach-{name}.json")
        with open(path_json, "w", encoding="utf-8") as fh:
            json.dump(proj, fh, ensure_ascii=False)
        path_out = os.path.join(OUT_DIR, f"render-detach-{name}.mp4")
        r = subprocess.run([sys.executable, os.path.join(ROOT, "local", "render.py"),
                            "--clip", CLIP_L, "--project", path_json,
                            "--track", "m1=" + CLIP_L, "--out", path_out, "--json"],
                           capture_output=True, text=True)
        if r.returncode != 0:
            check(f"오디오 분리 렌더({name})", False, (r.stdout[-400:] + r.stderr[-400:]).strip())
            return None, None
        try:
            res = json.loads(r.stdout[r.stdout.index("{"):])
        except Exception:
            res = {}
        return audio_peak_db(path_out), res

    peak_det, res_det = detach_case("video-source", False, True)
    peak_det_off, _ = detach_case("video-source-muted", True, True)
    if peak_det is not None:
        check("영상에서 분리한 소리(A2 · mediaId=영상)가 FFmpeg 렌더에서도 난다", peak_det > -20, f"{peak_det} dB")
        check("분리 오디오 항목을 렌더가 인식한다", (res_det or {}).get("audioItems") == 1,
              str((res_det or {}).get("audioItems")))
    if peak_det is not None and peak_det_off is not None:
        check("분리 오디오를 음소거하면 무음이 된다 (소리 중복·잔음 없음)",
              peak_det_off < -40 or peak_det_off == -999, f"{peak_det_off} dB")

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패 → {out2}")
    if FAIL:
        print("실패 항목:")
        for f in FAIL:
            print("  -", f)
    return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
