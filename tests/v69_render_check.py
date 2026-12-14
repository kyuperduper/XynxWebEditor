#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v69 FFmpeg 쪽 검증 — 브라우저 없이 local/render.py 의 새 기능을 실제 FFmpeg 로 돌려 본다.

  · 말하는 단어 강조(ASS): 단어마다 조각 이벤트, 강조색 픽셀이 그 단어 시간에만 나온다
  · 자막 글꼴 id → ASS 스타일 글꼴 이름

사용:
  python3 tests/v69_render_check.py
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))
import render  # noqa: E402

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")


def ffmpeg() -> str | None:
    return shutil.which("ffmpeg")


def rgb_frame(path: str, t: float, w: int, h: int) -> bytes:
    out = subprocess.run([ffmpeg(), "-v", "error", "-ss", f"{t:.3f}", "-i", path, "-frames:v", "1",
                          "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True)
    return out.stdout[: w * h * 3]


def count_color(buf: bytes, rgb: tuple[int, int, int], tol: int = 40) -> int:
    r0, g0, b0 = rgb
    n = 0
    for i in range(0, len(buf) - 2, 3):
        if abs(buf[i] - r0) < tol and abs(buf[i + 1] - g0) < tol and abs(buf[i + 2] - b0) < tol:
            n += 1
    return n


def check_word_highlight(tmp: str) -> None:
    print("▶ 말하는 단어 강조 (ASS)")
    W, H = 360, 640
    sub = {
        "id": "s1", "start": 0.0, "end": 3.0, "text": "AAAA BBBB CCCC",
        "x": 0.5, "y": 0.5, "fontSize": 64, "color": "#FFFFFF", "bold": True,
        "background": "none", "bgColor": "#000000", "bgOpacity": 0.0, "anim": "pop",
        "fade_in": 0.0, "fade_out": 0.0, "fontFamily": "pretendard",
        "hl": "color", "hlColor": "#00FF00",
        "words": render._norm_words([{"w": "AAAA", "s": 0.4, "e": 0.9}, {"w": "BBBB", "s": 1.0, "e": 1.9},
                                     {"w": "CCCC", "s": 2.0, "e": 2.9}], 3.0),
    }
    t = render.word_timings(sub)
    check("단어 시간 — 받아쓰기 시간을 쓴다", [round(w["s"], 2) for w in t] == [0.4, 1.0, 2.0])
    sub2 = dict(sub, text="AAAA BBBB")
    t2 = render.word_timings(sub2)
    check("단어 수가 다르면 글자 수 비율", [round(w["s"], 2) for w in t2] == [0.0, 1.5])
    ass = render.build_ass([sub], W, H, "Pretendard")
    dialogues = [l for l in ass.splitlines() if l.startswith("Dialogue:")]
    check("낱말 경계마다 Dialogue 를 나눈다 (첫 낱말 전 조각 포함)", len(dialogues) == 4, f"{len(dialogues)}개")
    check("강조색 태그(\\1c&H00FF00&)", "\\1c&H00FF00&" in ass)
    check("pop 애니메이션 — 0.4초 조각 뒤로는 곡선이 끝나 \\t 가 없다", dialogues[0].count("\\t(") == 2 and "\\t(" not in dialogues[1])
    fonts = render.build_ass([dict(sub, fontFamily="serif")], W, H, "Pretendard")
    check("글꼴 id → 스타일 글꼴 이름", ",Noto Serif KR," in fonts)
    if not ffmpeg():
        check("ffmpeg 있음", False, "ffmpeg 없음 — 픽셀 검증 생략")
        return
    ass_path = os.path.join(tmp, "hl.ass")
    with open(ass_path, "w", encoding="utf-8") as fh:
        fh.write(ass)
    out = os.path.join(tmp, "hl.mp4")
    fonts_dir = os.path.join(ROOT, "local", "fonts")
    subprocess.run([ffmpeg(), "-y", "-v", "error", "-f", "lavfi", "-i", f"color=black:s={W}x{H}:d=3:r=10",
                    "-vf", f"ass={os.path.basename(ass_path)}:fontsdir={fonts_dir}", "-pix_fmt", "yuv420p",
                    "-c:v", "libx264", "-crf", "12", out], cwd=tmp, check=True)
    g0 = count_color(rgb_frame(out, 0.2, W, H), (0, 255, 0))
    g1 = count_color(rgb_frame(out, 0.6, W, H), (0, 255, 0))
    g2 = count_color(rgb_frame(out, 1.5, W, H), (0, 255, 0))
    g3 = count_color(rgb_frame(out, 2.5, W, H), (0, 255, 0))
    check("강조 낱말에 초록 픽셀이 있다", g1 > 80 and g2 > 80 and g3 > 80, f"{g1}, {g2}, {g3}")
    check("첫 낱말 전(0.2초)에는 강조가 없다", g0 < 10, f"{g0}")

    boxed = dict(sub, hl="box", background="box", bgColor="#000000", bgOpacity=0.6, hlColor="#FF00FF", anim="none")
    with open(os.path.join(tmp, "box.ass"), "w", encoding="utf-8") as fh:
        fh.write(render.build_ass([boxed], W, H, "Pretendard"))
    out2 = os.path.join(tmp, "box.mp4")
    subprocess.run([ffmpeg(), "-y", "-v", "error", "-f", "lavfi", "-i", f"color=gray:s={W}x{H}:d=3:r=10",
                    "-vf", f"ass=box.ass:fontsdir={fonts_dir}", "-pix_fmt", "yuv420p",
                    "-c:v", "libx264", "-crf", "12", out2], cwd=tmp, check=True)
    m = count_color(rgb_frame(out2, 1.5, W, H), (255, 0, 255), 60)
    check("상자 강조 — 낱말 뒤 상자가 강조색", m > 200, f"{m}px")


def pcm(path: str, start: float, dur: float) -> list[float]:
    import struct
    out = subprocess.run([ffmpeg(), "-v", "error", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", path,
                          "-ac", "1", "-ar", "8000", "-f", "f32le", "-"], capture_output=True, check=True).stdout
    return list(struct.unpack(f"<{len(out) // 4}f", out))


def rms(xs: list[float]) -> float:
    return (sum(x * x for x in xs) / max(1, len(xs))) ** 0.5


def make_clip(tmp: str, secs: float = 4.0) -> str:
    path = os.path.join(tmp, "clip.mp4")
    subprocess.run([ffmpeg(), "-y", "-v", "error", "-f", "lavfi", "-i", f"color=gray:s=320x568:d={secs}:r=30",
                    "-f", "lavfi", "-i", f"anullsrc=r=48000:cl=stereo:d={secs}", "-shortest",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path], check=True)
    return path


def check_ducking(tmp: str) -> None:
    print("▶ 배경음 자동 줄이기 · 음량 맞추기 (FFmpeg)")
    d = render.normalize_ducking({"enabled": True, "amount": 0.6, "attack": 0.2, "release": 0.5,
                                  "intervals": [{"start": 1.0, "end": 2.0}]})
    check("곡선 — 웹 gainAt 과 같은 값", abs(render.duck_gain_at(d, 0.9) - 0.7) < 1e-6
          and abs(render.duck_gain_at(d, 1.5) - 0.4) < 1e-6 and abs(render.duck_gain_at(d, 2.25) - 0.7) < 1e-6)
    check("꺼져 있으면 식이 없다", render.duck_expr(dict(d, enabled=False)) is None)
    if not ffmpeg():
        return
    clip = make_clip(tmp)
    bgm = os.path.join(tmp, "bgm.wav")
    subprocess.run([ffmpeg(), "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
                    "-ac", "2", bgm], check=True)
    project = {
        "output": {"width": 320, "height": 568, "fps": 30, "crf": 28, "preset": "ultrafast"},
        "clips": [{"id": "c1", "kind": "video", "mediaId": "m1", "name": "clip.mp4", "start": 0, "end": 4,
                   "sourceDuration": 4, "speed": 1, "transition": {"type": "none", "duration": 0.4}}],
        "bgm": {"name": "bgm.wav", "mediaId": "bgm", "volume": 0.5, "trimStart": 0, "trimEnd": 4, "duration": 6},
        "ducking": {"enabled": True, "amount": 0.6, "attack": 0.2, "release": 0.5, "intervals": [{"start": 1.0, "end": 2.0}]},
    }
    out = os.path.join(tmp, "duck.mp4")
    res = render.render([clip], project, out, ffmpeg=ffmpeg(), bgm=bgm)
    check("더킹 렌더 성공", bool(res.get("ok")))
    base = rms(pcm(out, 0.2, 0.5))
    low = rms(pcm(out, 1.3, 0.5))
    back = rms(pcm(out, 3.0, 0.5))
    ratio = low / max(1e-9, base)
    check("말소리 구간에서 BGM 이 약 40% 로 줄어든다", 0.33 < ratio < 0.47, f"{ratio:.2f}")
    check("구간 뒤 release 가 끝나면 원래 크기", abs(back / max(1e-9, base) - 1) < 0.08, f"{back / max(1e-9, base):.2f}")

    project2 = dict(project, ducking={"enabled": False}, output=dict(project["output"], loudnorm=True))
    out2 = os.path.join(tmp, "loud.mp4")
    res2 = render.render([clip], project2, out2, ffmpeg=ffmpeg(), bgm=bgm)
    check("음량 맞추기 렌더 성공", bool(res2.get("ok")))
    meas = subprocess.run([ffmpeg(), "-v", "info", "-i", out2, "-af", "ebur128", "-f", "null", "-"],
                          capture_output=True, text=True).stderr
    import re as _re
    m = _re.findall(r"I:\s+(-?[0-9.]+) LUFS", meas)
    lufs = float(m[-1]) if m else 0.0
    check("결과 음량이 -14 LUFS 근처", -16.5 < lufs < -12.0, f"{lufs} LUFS")


def main() -> int:
    tmp = tempfile.mkdtemp(prefix="xynx_v69_")
    try:
        check_word_highlight(tmp)
        check_ducking(tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n통과 {len(PASS)} / 실패 {len(FAIL)}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
