#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor — 내장 효과음 12종 생성기 (표준 라이브러리만)

web/js/sfx.js 와 **같은 수식**으로 PCM 을 만들어 WAV 로 저장한다.
브라우저 프리뷰에서 듣는 소리와 FFmpeg 렌더 결과가 같은 소리가 된다.

사용
  from sfx import sfx_path, SFX_KINDS
  path = sfx_path("whoosh", workdir)      # 없으면 만들어서 경로 반환
"""

from __future__ import annotations

import math
import os
import struct
import wave

SR = 48000

# state.js / sfx.js 와 같은 목록·길이 (초)
SFX_KINDS = {
    "whoosh": 0.55,
    "pop": 0.16,
    "click": 0.18,
    "dingdong": 0.85,
    "boing": 0.42,
    "dun": 1.1,
    "glitch": 0.45,
    "sparkle": 0.8,
    "ring": 0.6,
    "thud": 0.3,
    "swish": 0.34,
    "notify": 0.9,
}

SEEDS = {
    "whoosh": 101, "pop": 202, "click": 303, "dingdong": 404, "boing": 505, "dun": 606,
    "glitch": 707, "sparkle": 808, "ring": 909, "thud": 111, "swish": 222, "notify": 333,
}

TAU = math.pi * 2


class Lcg:
    """MakeRng 와 같은 수열 (uint32 LCG → -1~1)"""

    def __init__(self, seed: int):
        self.s = seed & 0xFFFFFFFF

    def __call__(self) -> float:
        self.s = (self.s * 1664525 + 1013904223) & 0xFFFFFFFF
        return (self.s / 4294967296.0) * 2.0 - 1.0


class Svf:
    """Chamberlin 상태변수 필터 (저역·대역·고역)"""

    def __init__(self, sr: int = SR):
        self.sr = sr
        self.low = 0.0
        self.band = 0.0

    def run(self, x: float, fc: float, q: float):
        f = 2.0 * math.sin(math.pi * min(fc, self.sr * 0.45) / self.sr)
        if f > 1.35:
            f = 1.35
        self.low += f * self.band
        high = x - self.low - q * self.band
        self.band += f * high
        return self.low, self.band, high


def sfx_duration(kind: str) -> float:
    return SFX_KINDS.get(kind, 0.5)


def pcm(kind: str) -> list[float]:
    """효과음 하나의 PCM (모노 48kHz, -1~1)"""
    kind = kind if kind in SFX_KINDS else "pop"
    dur = SFX_KINDS[kind]
    n = max(1, int(round(dur * SR)))
    out = [0.0] * n
    rnd = Lcg(SEEDS.get(kind, 999))
    flt = Svf()

    for i in range(n):
        t = i / SR
        u = min(1.0, t / dur)
        v = 0.0

        if kind == "whoosh":
            fc = 260 + 2400 * u * u
            _low, band, _high = flt.run(rnd(), fc, 1.1)
            v = band * (math.sin(math.pi * u) ** 1.3) * 1.8

        elif kind == "pop":
            ph = TAU * (240 * t + (1200 / 26) * (1 - math.exp(-t * 26)))
            v = math.sin(ph) * math.exp(-t * 24)
            if t < 0.004:
                v += rnd() * 0.4 * (1 - t / 0.004)

        elif kind == "click":
            j = t - 0.075 if t > 0.075 else t
            env = math.exp(-j * 90)
            gate = 1.0 if (t > 0.075 or t < 0.03) else 0.25
            v = (rnd() * 0.8 + math.sin(TAU * 1650 * j) * 0.7) * env * gate

        elif kind == "dingdong":
            for at, f0 in ((0.0, 784.0), (0.34, 587.0)):
                if t < at:
                    continue
                tt = t - at
                env = math.exp(-tt * 5.5)
                v += (math.sin(TAU * f0 * tt) + 0.45 * math.sin(TAU * f0 * 2 * tt)
                      + 0.18 * math.sin(TAU * f0 * 3 * tt)) * env * 0.42

        elif kind == "boing":
            ph = TAU * (200 * t + (900 / (dur * 1.72)) * (t ** 1.72)
                        - (45 / (TAU * 16)) * (math.cos(TAU * 16 * t) - 1))
            v = math.sin(ph) * (math.sin(math.pi * u) ** 0.55) * 0.9

        elif kind == "dun":
            for at, f0 in ((0.0, 118.0), (0.38, 92.0)):
                if t < at:
                    continue
                tt = t - at
                ph = TAU * f0 * tt + (TAU * f0 * 0.5 / 18) * (1 - math.exp(-tt * 18))
                v += math.sin(ph) * math.exp(-tt * 6) * 0.85
                low, _band, _high = flt.run(rnd(), 160, 1.2)
                v += low * math.exp(-tt * 16) * 1.6

        elif kind == "glitch":
            step = int(t / 0.028)
            step_rnd = Lcg((SEEDS["glitch"] + step * 977) & 0xFFFFFFFF)
            freqs = [140, 220, 330, 92, 470, 690]
            f = freqs[int(((step_rnd() + 1) / 2) * len(freqs)) % len(freqs)]
            gate = 1.0 if ((step_rnd() + 1) / 2) > 0.35 else 0.15
            sq = 0.55 if math.sin(TAU * f * t) >= 0 else -0.55
            crush = round((sq + rnd() * 0.35) * 4) / 4
            v = crush * gate * 0.9

        elif kind == "sparkle":
            notes = [1046, 1318, 1568, 2093, 2637, 3136, 4186]
            for k, f0 in enumerate(notes):
                at = k * 0.085
                if t < at:
                    continue
                tt = t - at
                v += (math.sin(TAU * f0 * tt) + 0.3 * math.sin(TAU * f0 * 2 * tt)) * math.exp(-tt * 13) * 0.3

        elif kind == "ring":
            for f0 in (1046.0, 1318.0, 1568.0):
                v += math.sin(TAU * f0 * t) * 0.26
            v *= math.exp(-t * 4.2) * (1 + 0.22 * math.sin(TAU * 8 * t))

        elif kind == "thud":
            ph = TAU * (45 * t + (90 / 7) * (1 - math.exp(-t * 7)))
            v = math.sin(ph) * math.exp(-t * 10) * 0.95 + rnd() * math.exp(-t * 45) * 0.35

        elif kind == "swish":
            fc = 2600 - 2100 * u
            _low, band, _high = flt.run(rnd(), fc, 0.9)
            v = band * (math.sin(math.pi * u) ** 1.8) * 1.9

        elif kind == "notify":
            for at, f0 in ((0.0, 1046.0), (0.2, 1318.0)):
                if t < at:
                    continue
                tt = t - at
                atk = min(1.0, tt / 0.012)
                v += (math.sin(TAU * f0 * tt) + 0.25 * math.sin(TAU * f0 * 2 * tt)) * atk * math.exp(-tt * 4.6) * 0.4

        else:
            v = math.sin(TAU * 660 * t) * math.exp(-t * 12) * 0.6

        out[i] = v

    peak = max((abs(x) for x in out), default=0.0)
    if peak > 0.85:
        k = 0.85 / peak
        out = [x * k for x in out]
    fade = min(int(SR * 0.003), n // 4)
    for i in range(fade):
        g = i / fade
        out[i] *= g
        out[n - 1 - i] *= g
    return out


def write_wav(path: str, samples: list[float], sr: int = SR) -> str:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        frames = bytearray()
        for s in samples:
            v = max(-1.0, min(1.0, s))
            frames += struct.pack("<h", int(round(v * 32767)))
        w.writeframes(bytes(frames))
    return path


def sfx_path(kind: str, workdir: str) -> str:
    """workdir 안에 WAV 를 만들어 경로를 돌려준다 (있으면 재사용)."""
    kind = kind if kind in SFX_KINDS else "pop"
    path = os.path.join(workdir, f"sfx_{kind}.wav")
    if os.path.isfile(path) and os.path.getsize(path) > 44:
        return path
    return write_wav(path, pcm(kind))
