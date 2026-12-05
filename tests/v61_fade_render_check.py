#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v61 페이드 검증 — 자막 · BGM · 효과음 페이드가 FFmpeg 렌더 결과에 실제로 반영되는가.

사용자 제보(2026-12-05): "오디오 맨 마지막에 등장하는거엔 페이드 기능이 안보여".
BGM 시트에는 페이드 조절이 없었고, 자막·효과음에는 페이드 필드가 없어 프리뷰·내보내기가 달랐다.
v61 은 세 곳에 fadeIn/fadeOut(초)을 넣고 프리뷰·브라우저 내보내기·FFmpeg 가 같은 곡선을 쓰게 했다.

검증 항목
  1) ASS — 자막 페이드가 \\fad(ms,ms) 로 적히고, 애니메이션 페이드와 합쳐진다
  2) 자막 — 렌더 프레임의 자막 영역 평균 밝기: 페이드 인 시작(거의 안 보임) → 중간(진함) → 끝(다시 옅어짐)
  3) BGM — 블록 시작(페이드 인 구간)과 끝(페이드 아웃 구간)의 RMS 가 중간보다 확실히 작다
  4) 효과음 — 같은 블록을 페이드 없이/가득 페이드로 렌더해 RMS 가 줄어든다 (곡선이 걸렸다는 증거)
  5) 회귀 — 페이드가 없으면(0) 종전과 같이 그대로 들린다 (RMS 차이 없음)

사용: python3 tests/v61_fade_render_check.py [--keep]
필요: ffmpeg(imageio_ffmpeg 또는 PATH) · libass · PIL(없으면 ffmpeg 로 픽셀)
"""
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import wave

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")
RENDER_PY = os.path.join(ROOT, "local", "render.py")

PASS, FAIL = [], []


def check(name, cond, detail=""):
    ok = bool(cond)
    (PASS if ok else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if ok else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return ok


def ffmpeg_bin():
    env = os.environ.get("FFMPEG_BIN")
    if env:
        return env
    p = shutil.which("ffmpeg")
    if p:
        return p
    import imageio_ffmpeg  # type: ignore
    return imageio_ffmpeg.get_ffmpeg_exe()


FF = ffmpeg_bin()


def make_photo():
    if os.path.isfile(PHOTO):
        return
    os.makedirs(MEDIA, exist_ok=True)
    subprocess.run([FF, "-hide_banner", "-y", "-f", "lavfi",
                    "-i", "testsrc2=size=1080x1920:rate=30:duration=1",
                    "-frames:v", "1", PHOTO], check=True, capture_output=True)


def run_render(project: dict, out: str, bgm: str | None = None) -> tuple[bool, str]:
    pj = out + ".json"
    with open(pj, "w", encoding="utf-8") as fh:
        json.dump(project, fh, ensure_ascii=False)
    cmd = [sys.executable, RENDER_PY, "--clip", PHOTO, "--project", pj, "--out", out, "--json"]
    if bgm:
        cmd += ["--bgm", bgm]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    if proc.returncode != 0 or not os.path.isfile(out):
        return False, (proc.stderr or proc.stdout or "")[-600:]
    return True, proc.stdout[-300:]


def base_project(total=4.0, **kw) -> dict:
    p = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 540, "height": 960, "fps": 30, "crf": 26, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0.9, "loop": False, "muted": True, "mediaId": "", "name": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0,
                "fadeIn": 0, "fadeOut": 0},
        "clips": [{
            "id": "c1", "kind": "image", "mediaId": "m1", "name": "photo_portrait.png",
            "start": 0.0, "end": total, "speed": 1,
            "crop": {"zoom": 1, "panX": 0, "panY": 0},
            "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
            "transition": {"type": "none", "duration": 0.4},
        }],
        "pips": [], "sfx": [], "subtitles": [],
    }
    p.update(kw)
    return p


def gray_mean(path: str, rel: tuple[float, float, float, float]) -> float:
    """화면 비율(0~1)로 자른 영역의 평균 밝기 — 출력 해상도(aspect)에 따라 크기가 달라도 같은 곳을 잰다."""
    x, y, w, h = rel
    vf = (f"crop=iw*{w:.4f}:ih*{h:.4f}:iw*{x:.4f}:ih*{y:.4f}")
    raw = subprocess.run([FF, "-hide_banner", "-i", path, "-vf", vf, "-f", "rawvideo",
                          "-pix_fmt", "gray", "-"], capture_output=True).stdout
    if not raw:
        return -1.0
    return sum(raw) / len(raw)


def frame_at(path: str, t: float, dest: str) -> str | None:
    subprocess.run([FF, "-hide_banner", "-y", "-ss", f"{t:.3f}", "-i", path,
                    "-frames:v", "1", dest], capture_output=True)
    return dest if os.path.isfile(dest) else None


def to_wav(path: str, dest: str) -> bool:
    subprocess.run([FF, "-hide_banner", "-y", "-i", path, "-vn", "-ac", "1", "-ar", "48000",
                    "-c:a", "pcm_s16le", dest], capture_output=True)
    return os.path.isfile(dest) and os.path.getsize(dest) > 44


def rms(path: str, start: float, end: float) -> float:
    """wav 구간의 RMS (0~1)"""
    try:
        with wave.open(path, "rb") as w:
            rate = w.getframerate()
            n = w.getnframes()
            a = max(0, int(start * rate))
            b = min(n, int(end * rate))
            if b <= a:
                return -1.0
            w.setpos(a)
            raw = w.readframes(b - a)
        vals = struct.unpack("<" + "h" * (len(raw) // 2), raw)
        if not vals:
            return -1.0
        return math.sqrt(sum((v / 32768.0) ** 2 for v in vals) / len(vals))
    except Exception:
        return -1.0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)
    make_photo()
    if not os.path.isfile(PHOTO):
        print("사진 테스트 미디어를 만들지 못했습니다.")
        return 2

    # ---------------------------------------------------------------- 1) ASS
    print("\n[1] ASS — 자막 페이드가 \\fad 로 적힌다")
    sys.path.insert(0, os.path.join(ROOT, "local"))
    import render as REND  # noqa: E402

    subs = [{
        "start": 0.5, "end": 3.5, "text": "페이드 자막", "x": 0.5, "y": 0.5,
        "fontSize": 80, "color": "#FFFFFF", "bold": True, "background": "box",
        "bgColor": "#000000", "bgOpacity": 1.0, "anim": "none", "fade_in": 1.0, "fade_out": 1.5,
    }]
    ass = REND.build_ass(subs, 540, 960, "sans-serif")
    check("ASS 에 \\fad(1000,1500) 가 적힌다", "\\fad(1000,1500)" in ass, ass.splitlines()[-1][:90])
    subs_anim = [dict(subs[0], anim="fade", fade_in=1.2, fade_out=0)]
    ass2 = REND.build_ass(subs_anim, 540, 960, "sans-serif")
    check("애니메이션 fade 와 합쳐 더 긴 쪽을 쓴다 (1200,240)",
          "\\fad(1200,240)" in ass2, ass2.splitlines()[-1][:90])

    # ---------------------------------------------------------------- 2) 자막 픽셀
    print("\n[2] 자막 페이드 — 렌더 프레임의 자막 영역 밝기")
    sub_project = base_project(subtitles=[{
        "id": "s1", "start": 0.5, "end": 3.5, "text": "페이드 확인 자막",
        "x": 0.5, "y": 0.5, "fontSize": 90, "color": "#FFFFFF", "bold": True,
        "background": "box", "bgColor": "#000000", "bgOpacity": 1.0, "anim": "none",
        "fadeIn": 1.0, "fadeOut": 1.0,
    }])
    out_sub = os.path.join(OUT_DIR, "v61-sub-fade.mp4")
    ok, detail = run_render(sub_project, out_sub)
    check("자막 프로젝트 렌더 성공", ok, "" if ok else detail)
    if ok:
        crop = (0.15, 0.44, 0.70, 0.11)      # 화면 가운데 자막 띠(가로 15~85%, 세로 44~55%)
        f_in = frame_at(out_sub, 0.55, os.path.join(OUT_DIR, "v61-sub-in.png"))
        f_mid = frame_at(out_sub, 2.0, os.path.join(OUT_DIR, "v61-sub-mid.png"))
        f_out = frame_at(out_sub, 3.45, os.path.join(OUT_DIR, "v61-sub-out.png"))
        m_in = gray_mean(f_in, crop) if f_in else -1
        m_mid = gray_mean(f_mid, crop) if f_mid else -1
        m_out = gray_mean(f_out, crop) if f_out else -1
        print(f"     자막 띠 밝기: 시작 {m_in:.1f} · 중간 {m_mid:.1f} · 끝 {m_out:.1f}")
        check("페이드 인 시작 — 자막이 거의 안 보인다 (밝기 높음)", m_in > m_mid + 20,
              f"in={m_in:.1f} mid={m_mid:.1f}")
        check("자막 중간 — 검은 박스로 어둡다", m_mid < 90, f"mid={m_mid:.1f}")
        check("페이드 아웃 끝 — 다시 거의 안 보인다", m_out > m_mid + 15,
              f"out={m_out:.1f} mid={m_mid:.1f}")

    # ---------------------------------------------------------------- 3) BGM
    print("\n[3] BGM 페이드 — 블록 시작·끝이 중간보다 작다")
    bgm_project = base_project()
    bgm_project["bgm"] = {
        "volume": 0.9, "loop": False, "muted": False, "mediaId": "b1", "name": "bgm_loop.m4a",
        "duration": 4.0, "trackStart": 0.0, "trimStart": 0.0, "trimEnd": 4.0,
        "fadeIn": 1.0, "fadeOut": 2.0,
    }
    out_bgm = os.path.join(OUT_DIR, "v61-bgm-fade.mp4")
    ok, detail = run_render(bgm_project, out_bgm, bgm=BGM)
    check("BGM 페이드 프로젝트 렌더 성공", ok, "" if ok else detail)
    if ok:
        wav = os.path.join(OUT_DIR, "v61-bgm-fade.wav")
        check("BGM 오디오 디코딩", to_wav(out_bgm, wav))
        r_in = rms(wav, 0.10, 0.45)      # 페이드 인 1.0초 구간의 앞부분
        r_mid = rms(wav, 2.0, 2.6)       # 가운데(가득)
        r_out = rms(wav, 3.1, 3.8)       # 페이드 아웃 2.0초의 뒷부분
        print(f"     BGM RMS: 시작 {r_in:.4f} · 중간 {r_mid:.4f} · 끝 {r_out:.4f}")
        check("BGM 페이드 인 — 시작이 중간보다 작다", r_in > 0 and r_in < r_mid * 0.7,
              f"in={r_in:.4f} mid={r_mid:.4f}")
        check("BGM 페이드 아웃 — 끝이 중간보다 확실히 작다", r_out >= 0 and r_out < r_mid * 0.45,
              f"out={r_out:.4f} mid={r_mid:.4f}")

        # 페이드 0 — 같은 프로젝트는 종전처럼 끝까지 같은 크기로 들린다
        flat = base_project()
        flat["bgm"] = dict(bgm_project["bgm"], fadeIn=0, fadeOut=0)
        out_flat = os.path.join(OUT_DIR, "v61-bgm-flat.mp4")
        ok_flat, d_flat = run_render(flat, out_flat, bgm=BGM)
        check("페이드 0 프로젝트 렌더 성공", ok_flat, "" if ok_flat else d_flat)
        if ok_flat:
            wav2 = os.path.join(OUT_DIR, "v61-bgm-flat.wav")
            to_wav(out_flat, wav2)
            f_out_end = rms(wav2, 3.1, 3.8)
            f_out_mid = rms(wav2, 2.0, 2.6)
            check("페이드 0 — 끝도 중간만큼 들린다 (곡선이 걸리지 않음)",
                  f_out_end > f_out_mid * 0.5, f"end={f_out_end:.4f} mid={f_out_mid:.4f}")
            check("페이드 0 보다 페이드 아웃이 더 조용하다", r_out < f_out_end * 0.6,
                  f"fade={r_out:.4f} flat={f_out_end:.4f}")

    # ---------------------------------------------------------------- 4) 효과음
    print("\n[4] 효과음 페이드 — 같은 소리를 페이드 없이/가득 페이드로 비교")
    sfx_flat = base_project()
    sfx_flat["audio"] = {"volume": 1, "muted": True}      # 원본 클립 소리는 끔다
    sfx_flat["sfx"] = [{"id": "x1", "kind": "dun", "name": "두둥", "start": 0.2,
                        "duration": 1.1, "volume": 1.0, "fadeIn": 0, "fadeOut": 0}]
    out_sfx0 = os.path.join(OUT_DIR, "v61-sfx-flat.mp4")
    ok0, d0 = run_render(sfx_flat, out_sfx0)
    check("효과음(페이드 0) 렌더 성공", ok0, "" if ok0 else d0)

    sfx_fade = json.loads(json.dumps(sfx_flat))
    sfx_fade["sfx"][0]["fadeIn"] = 1.1      # 블록 전체를 페이드 인 → 평균 파워가 줄어야 한다
    out_sfx1 = os.path.join(OUT_DIR, "v61-sfx-fade.mp4")
    ok1, d1 = run_render(sfx_fade, out_sfx1)
    check("효과음(가득 페이드 인) 렌더 성공", ok1, "" if ok1 else d1)
    if ok0 and ok1:
        w0 = os.path.join(OUT_DIR, "v61-sfx-flat.wav")
        w1 = os.path.join(OUT_DIR, "v61-sfx-fade.wav")
        to_wav(out_sfx0, w0)
        to_wav(out_sfx1, w1)
        r0 = rms(w0, 0.25, 1.25)
        r1 = rms(w1, 0.25, 1.25)
        print(f"     효과음 RMS: 페이드 없음 {r0:.4f} · 페이드 인 {r1:.4f}")
        check("효과음 페이드가 실제로 소리를 줄인다 (RMS 30% 이상 감소)",
              r0 > 0 and r1 > 0 and r1 < r0 * 0.7, f"flat={r0:.4f} fade={r1:.4f}")

    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        for f in FAIL:
            print("  ❌ " + f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
