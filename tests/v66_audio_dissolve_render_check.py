#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v66 — 오디오 간 디졸브(크로스페이드)가 FFmpeg 렌더에도 프리뷰와 같게 들어가는지 확인한다.

왜: 프리뷰(TrackMixer, WebAudio)에서 cos/sin 등출력으로 겹쳐 넘겨도, 로컬 FFmpeg 렌더가
오디오 블록마다 따로 atrim·adelay 해 amix 하면 경계에서 소리가 뚝 끊긴다(사용자 기대와 다름).
local/render.py 는
  · 앞 블록의 원본 뒤 여유(tail)·뒤 블록의 앞 여유(head)만큼 atrim 을 늘리고 adelay 를 앞당기고
  · 크로스페이드 창에서 volume eval=frame 으로 cos/sin 곡선을 곱한다.

확인 항목
 1) 렌더 성공 · 결과 길이 = 두 블록이 이어지는 길이
 2) 경계(10초)에서 소리가 꺼지지 않는다 — RMS 가 주변(9.0~9.4 / 10.6~11.0)의 60% 이상
 3) 두 톤이 실제로 겹친다 — 경계에서 저음(440Hz)·고음(880Hz) 대역이 모두 살아 있다
 4) 원본 여유가 없는(핸들 0) 두 블록도 렌더되고 길이가 유지된다 (경계 앞/뒤 페이드 모드)
 5) 디졸브가 꺼진 같은 배치는 경계에서 한 톤만 남는다 (대조군 — 3)의 근거)

사용:
  python3 tests/v66_audio_dissolve_render_check.py [--keep]
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")
CLIP = os.path.join(MEDIA, "clip_portrait.mp4")
WORK = os.path.join(OUT_DIR, "v66-dissolve")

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


FF = ffmpeg_bin()


def probe_duration(path):
    out = subprocess.run([FF, "-hide_banner", "-i", path], capture_output=True, text=True).stderr
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", out)
    if not m:
        return 0.0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def tone(path, freq, seconds):
    subprocess.run([FF, "-hide_banner", "-loglevel", "error", "-y",
                    "-f", "lavfi", "-i", f"sine=frequency={freq}:duration={seconds}:sample_rate=48000",
                    "-c:a", "pcm_s16le", path], check=True)


def pcm(path):
    """모노 48k s16le 로 풀어 float 리스트로"""
    raw = subprocess.run([FF, "-hide_banner", "-loglevel", "error", "-i", path,
                          "-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
                         capture_output=True).stdout
    n = len(raw) // 2
    return [v / 32768.0 for v in struct.unpack("<%dh" % n, raw[:n * 2])]


def rms(seq):
    if not seq:
        return 0.0
    return math.sqrt(sum(v * v for v in seq) / len(seq))


def band_energy(seq, freq, sr=48000):
    """Goertzel — 특정 주파수 성분의 크기(정규화)"""
    if not seq:
        return 0.0
    w = 2.0 * math.pi * freq / sr
    coeff = 2.0 * math.cos(w)
    s0 = s1 = s2 = 0.0
    for v in seq:
        s0 = v + coeff * s1 - s2
        s2, s1 = s1, s0
    power = s1 * s1 + s2 * s2 - coeff * s1 * s2
    return math.sqrt(max(0.0, power)) / len(seq)


def window(seq, t0, t1, sr=48000):
    return seq[int(t0 * sr):int(t1 * sr)]


def base_project(audio_items):
    return {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 540, "height": 960, "fps": 30, "crf": 28, "preset": "ultrafast"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0, "loop": False, "muted": True, "name": "", "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": [{
            "id": "v1", "kind": "video", "mediaId": "v1", "name": "clip_portrait.mp4",
            "start": 0, "end": 12, "speed": 1, "volume": 0, "muted": True,
            "crop": {"zoom": 1, "panX": 0, "panY": 0},
            "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
            "transition": {"type": "none", "duration": 0},
        }],
        "tracks": [
            {"id": "V1", "type": "video", "name": "V1", "order": 1, "legacy": "clips",
             "muted": False, "solo": False, "hidden": False, "locked": False, "items": []},
            {"id": "A1", "type": "audio", "name": "A1", "order": 1,
             "muted": False, "solo": False, "hidden": False, "locked": False, "items": audio_items},
        ],
    }


def audio_item(iid, media, start, dur, trim_start, trim_end, source_dur, transition=None):
    return {
        "id": iid, "kind": "audio", "mediaId": media, "name": media + ".wav",
        "start": start, "duration": dur, "trimStart": trim_start, "trimEnd": trim_end,
        "sourceDuration": source_dur, "loop": False, "volume": 1.0, "muted": False,
        "fadeIn": 0, "fadeOut": 0,
        "transition": transition or {"type": "none", "duration": 0},
        "trackId": "A1",
    }


def render(name, project, media_args):
    pj = os.path.join(WORK, name + ".json")
    with open(pj, "w", encoding="utf-8") as fh:
        json.dump(project, fh, ensure_ascii=False, indent=2)
    out = os.path.join(WORK, name + ".mp4")
    cmd = [sys.executable, os.path.join(ROOT, "local", "render.py"),
           *media_args, "--project", pj, "--out", out, "--json"]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    return proc, out


def main():
    keep = "--keep" in sys.argv
    os.makedirs(WORK, exist_ok=True)
    low = os.path.join(WORK, "low.wav")
    high = os.path.join(WORK, "high.wav")
    tone(low, 440, 5)
    tone(high, 880, 5)

    media_args = ["--clip", CLIP, "--track", f"low={low}", "--track", f"high={high}"]

    # ---------------------------------------------------------------- 1) 진짜 크로스페이드 (핸들 있음)
    # a: [0,5) 원본 5초 중 0~4.5 (뒤 여유 0.5초) / b: [5,10) 원본 5초 중 0.5~5 (앞 여유 0.5초)
    print("· 크로스페이드 렌더 (원본 여유 있음 · 디졸브 1초)")
    items = [
        audio_item("a1", "low", 0, 5, 0, 4.5, 5, {"type": "dissolve", "duration": 1}),
        audio_item("b1", "high", 5, 5, 0.5, 5, 5),
    ]
    proc, out = render("cross", base_project(items), media_args)
    if proc.returncode != 0:
        print(proc.stdout[-2000:], proc.stderr[-2000:])
        check("크로스페이드 렌더 성공", False, f"exit {proc.returncode}")
        return 1
    result = json.loads(proc.stdout[proc.stdout.index("{"):])
    check("크로스페이드 렌더 성공", result.get("ok") is True)
    dur = probe_duration(out)
    check("길이 10초(두 블록이 이어지는 길이)", abs(dur - 10.0) < 0.5, f"{dur:.2f}s")

    pcm_data = pcm(out)
    steady = (rms(window(pcm_data, 4.0, 4.4)) + rms(window(pcm_data, 5.6, 6.0))) / 2.0
    at_boundary = rms(window(pcm_data, 4.97, 5.03))
    check("경계에서 소리가 꺼지지 않는다 (등출력)", at_boundary >= steady * 0.6,
          f"경계 RMS {at_boundary:.4f} · 주변 {steady:.4f} ({at_boundary / max(1e-9, steady) * 100:.0f}%)")

    low_at = band_energy(window(pcm_data, 4.9, 5.1), 440)
    high_at = band_energy(window(pcm_data, 4.9, 5.1), 880)
    check("경계에서 두 톤이 겹친다 (저음·고음 모두)", low_at > 1e-3 and high_at > 1e-3,
          f"440Hz {low_at:.4f} · 880Hz {high_at:.4f}")
    only_low_before = band_energy(window(pcm_data, 3.6, 3.9), 880)
    check("경계 앞은 앞 블록만 (고음 없음)", only_low_before < high_at * 0.25,
          f"3.75초 880Hz {only_low_before:.4f} vs 경계 {high_at:.4f}")

    # ---------------------------------------------------------------- 2) 핸들 없음 — 앞/뒤 페이드
    print("· 페이드 모드 렌더 (원본 여유 없음 · 디졸브 1초)")
    items2 = [
        audio_item("a1", "low", 0, 5, 0, 5, 5, {"type": "dissolve", "duration": 1}),
        audio_item("b1", "high", 5, 5, 0, 5, 5),
    ]
    proc2, out2 = render("fade", base_project(items2), media_args)
    if proc2.returncode != 0:
        print(proc2.stdout[-2000:], proc2.stderr[-2000:])
        check("페이드 모드 렌더 성공", False, f"exit {proc2.returncode}")
        return 1
    check("페이드 모드 렌더 성공", json.loads(proc2.stdout[proc2.stdout.index("{"):]).get("ok") is True)
    d2 = probe_duration(out2)
    check("페이드 모드 길이 10초", abs(d2 - 10.0) < 0.5, f"{d2:.2f}s")
    pcm2 = pcm(out2)
    before = rms(window(pcm2, 3.6, 4.2))
    after = rms(window(pcm2, 5.8, 6.4))
    check("페이드 모드 — 양쪽 블록 모두 들린다", before > 0.01 and after > 0.01,
          f"앞 {before:.4f} · 뒤 {after:.4f}")
    at2 = rms(window(pcm2, 4.9, 5.1))
    check("페이드 모드 — 경계에서 곡선대로 줄었다 올라온다", 0.001 < at2 < (before + after) / 2 * 0.95,
          f"경계 {at2:.4f} · 주변 {(before + after) / 2:.4f}")

    # ---------------------------------------------------------------- 3) 대조군 — 디졸브 꺼짐
    print("· 대조군 렌더 (디졸브 꺼짐)")
    items3 = [
        audio_item("a1", "low", 0, 5, 0, 4.5, 5),
        audio_item("b1", "high", 5, 5, 0.5, 5, 5),
    ]
    proc3, out3 = render("cut", base_project(items3), media_args)
    if proc3.returncode != 0:
        print(proc3.stdout[-2000:], proc3.stderr[-2000:])
        check("대조군 렌더 성공", False, f"exit {proc3.returncode}")
        return 1
    pcm3 = pcm(out3)
    low_cut = band_energy(window(pcm3, 4.9, 5.1), 440)
    low_cross = band_energy(window(pcm_data, 4.9, 5.1), 440)
    check("대조군 — 디졸브 없이는 경계에서 앞 톤이 거의 없다(곧바로 교체)", low_cut < low_cross * 0.5,
          f"디졸브 없음 440Hz {low_cut:.4f} vs 디졸브 {low_cross:.4f}")

    print(f"\n통과 {len(PASS)} · 실패 {len(FAIL)}")
    for f in FAIL:
        print("  실패:", f)
    if not keep:
        shutil.rmtree(WORK, ignore_errors=True)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
