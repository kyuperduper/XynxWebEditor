#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PWA 아이콘 생성 스크립트 (web/icons/*.png)

의존성: Pillow (pip install pillow)

  python3 tests/make_icons.py

만드는 파일
  web/icons/icon-192.png             192×192 (purpose: any)
  web/icons/icon-512.png             512×512 (purpose: any)
  web/icons/icon-maskable-512.png    512×512 (purpose: maskable, 안전영역 안에 축소 배치)
  web/icons/apple-touch-icon.png     180×180 (iOS 홈 화면)
  web/icons/favicon-32.png            32×32
  web/icons/icon.svg                 벡터 원본 (manifest 에 함께 등록)

디자인: 앱 다크 테마(--bg #0a0c12) 위에 accent 그라데이션(#5b8cff → #8b6cff)을 얹고,
가운데에 9:16 세로 프레임 + 재생 삼각형(흰색)을 그린다.
"""
from __future__ import annotations

import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "web", "icons")

ACCENT = (91, 140, 255)      # --accent
ACCENT2 = (139, 108, 255)    # --accent-2
BG = (10, 12, 18)            # --bg
WHITE = (255, 255, 255)


def gradient(size: int) -> Image.Image:
    """대각선 그라데이션 (accent → accent-2)"""
    img = Image.new("RGB", (size, size), ACCENT)
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x / max(1, size - 1) * 0.55) + (y / max(1, size - 1) * 0.45)
            px[x, y] = (
                round(ACCENT[0] + (ACCENT2[0] - ACCENT[0]) * t),
                round(ACCENT[1] + (ACCENT2[1] - ACCENT[1]) * t),
                round(ACCENT[2] + (ACCENT2[2] - ACCENT[2]) * t),
            )
    return img


def draw_glyph(img: Image.Image, scale: float = 1.0) -> Image.Image:
    """9:16 프레임 + 재생 삼각형. scale 로 안전영역 안에 줄여 그린다."""
    size = img.size[0]
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    unit = size * scale
    # 프레임(9:16) 크기: 높이 unit*0.56, 폭 그 9/16
    h = unit * 0.56
    w = h * 9 / 16
    cx, cy = size / 2, size / 2
    x0, y0, x1, y1 = cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2
    stroke = max(2, round(size * 0.032 * scale))
    radius = round(size * 0.055 * scale)

    # 프레임 안쪽을 살짝 어둡게 (다크 테마 느낌)
    d.rounded_rectangle([x0, y0, x1, y1], radius=radius, fill=(10, 12, 18, 92))
    d.rounded_rectangle([x0, y0, x1, y1], radius=radius, outline=WHITE + (242,), width=stroke)

    # 재생 삼각형
    tri_h = h * 0.40
    tri_w = tri_h * 0.88
    tx, ty = cx + tri_w * 0.09, cy
    d.polygon([(tx - tri_w / 2, ty - tri_h / 2),
               (tx - tri_w / 2, ty + tri_h / 2),
               (tx + tri_w / 2, ty)], fill=WHITE + (255,))

    # 상단 필름 구멍 3개 (편집기 느낌)
    hole_r = max(1.5, size * 0.011 * scale)
    hole_y = y0 + stroke * 2.4
    for k in (-1, 0, 1):
        hx = cx + k * (w * 0.22)
        d.ellipse([hx - hole_r, hole_y - hole_r, hx + hole_r, hole_y + hole_r],
                  fill=WHITE + (170,))

    return Image.alpha_composite(img.convert("RGBA"), layer)


def rounded(img: Image.Image, radius_ratio: float = 0.22) -> Image.Image:
    size = img.size[0]
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1],
                                          radius=round(size * radius_ratio), fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(img.convert("RGBA"), (0, 0), mask)
    return out


def make_icon(size: int, *, rounded_corners: bool, scale: float = 1.0) -> Image.Image:
    img = gradient(size)
    img = draw_glyph(img, scale=scale)
    return rounded(img) if rounded_corners else img


SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="XynxWebEditor">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#5b8cff"/>
      <stop offset="1" stop-color="#8b6cff"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="113" fill="url(#g)"/>
  <rect x="193" y="113" width="126" height="286" rx="28" fill="#0a0c12" fill-opacity="0.36"
        stroke="#ffffff" stroke-opacity="0.95" stroke-width="16"/>
  <circle cx="226" cy="152" r="6" fill="#ffffff" fill-opacity="0.7"/>
  <circle cx="256" cy="152" r="6" fill="#ffffff" fill-opacity="0.7"/>
  <circle cx="286" cy="152" r="6" fill="#ffffff" fill-opacity="0.7"/>
  <path d="M238 202 L238 310 L318 256 Z" fill="#ffffff"/>
</svg>
"""


def main() -> int:
    os.makedirs(OUT, exist_ok=True)
    jobs = [
        ("icon-192.png", 192, True, 1.0),
        ("icon-512.png", 512, True, 1.0),
        # maskable 은 모서리가 잘려도 글리프가 살아 있도록 여백을 두고 꽉 찬 배경
        ("icon-maskable-512.png", 512, False, 0.76),
        ("apple-touch-icon.png", 180, False, 0.92),
        ("favicon-32.png", 32, True, 1.0),
    ]
    for name, size, rc, scale in jobs:
        img = make_icon(size, rounded_corners=rc, scale=scale)
        path = os.path.join(OUT, name)
        img.save(path, "PNG", optimize=True)
        print(f"  ✓ {os.path.relpath(path, ROOT)}  ({size}×{size}, {os.path.getsize(path)} bytes)")

    svg_path = os.path.join(OUT, "icon.svg")
    with open(svg_path, "w", encoding="utf-8") as fh:
        fh.write(SVG)
    print(f"  ✓ {os.path.relpath(svg_path, ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
