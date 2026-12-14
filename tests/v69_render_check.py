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


def main() -> int:
    tmp = tempfile.mkdtemp(prefix="xynx_v69_")
    try:
        check_word_highlight(tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n통과 {len(PASS)} / 실패 {len(FAIL)}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
