#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PWA 아이콘 생성 스크립트 (web/icons/*.png · icon.svg)

의존성: Pillow (pip install pillow)

  python3 tests/make_icons.py

원본
  tests/assets/icon-source-concept-b.png   시안 B — 미니멀 메탈릭 X + 시안 블루 플레이헤드 (1254×1254, 알파 없음)
  → 이 파일 하나에서 모든 PNG 를 Lanczos 리샘플링으로 만든다. 원본을 바꾸면 아이콘 전체가 따라온다.

만드는 파일
  web/icons/icon-192.png             192×192  (purpose: any, 풀블리드 사각)
  web/icons/icon-512.png             512×512  (purpose: any, 풀블리드 사각)
  web/icons/icon-maskable-512.png    512×512  (purpose: maskable — 원본을 90% 로 줄여 안전영역 안에 넣고
                                               남는 가장자리는 같은 원본의 풀사이즈 배경으로 채워 이음새 없이 잇는다)
  web/icons/apple-touch-icon.png     180×180  (iOS 홈 화면 — 알파 없는 불투명 RGB)
  web/icons/favicon-32.png            32×32   (탭 아이콘, 축소 후 약한 언샤프로 또렷하게)
  web/icons/icon.svg                 같은 디자인의 벡터 원본 (manifest 에 함께 등록)
"""
from __future__ import annotations

import os

from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "web", "icons")
SOURCE = os.path.join(ROOT, "tests", "assets", "icon-source-concept-b.png")

# maskable 안전영역: 안드로이드가 80% 원 안만 보여준다 → 원본을 90% 로 줄여 여유를 둔다
MASKABLE_RATIO = 0.90
MASKABLE_FEATHER = 30


def resized(size: int) -> Image.Image:
    """원본을 Lanczos 로 리샘플링한 불투명 RGB 이미지."""
    src = Image.open(SOURCE).convert("RGB")
    return src.resize((size, size), Image.LANCZOS)


def make_maskable(size: int = 512) -> Image.Image:
    """가장자리는 원본 그대로(꽉 찬 배경), 로고만 90% 로 줄여 가운데에 얹는다.

    축소본의 테두리를 부드럽게 페더해 배경과 이어 붙이므로 원본의 비네트(가장자리 어두움)가
    끊기지 않고 자연스럽게 이어진다."""
    base = resized(size)
    inner_size = round(size * MASKABLE_RATIO)
    inner = resized(inner_size)
    off = (size - inner_size) // 2

    plate = Image.new("RGB", (size, size))
    plate.paste(base, (0, 0))
    plate.paste(inner, (off, off))

    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rectangle([off, off, size - off - 1, size - off - 1], fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(MASKABLE_FEATHER))
    return Image.composite(plate, base, mask)


SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="XynxWebEditor">
  <defs>
    <radialGradient id="bg" cx="50%" cy="46%" r="78%">
      <stop offset="0" stop-color="#0b1019"/>
      <stop offset="0.55" stop-color="#070a11"/>
      <stop offset="1" stop-color="#04060b"/>
    </radialGradient>

    <!-- 메탈릭 실버 — 좌상단 하이라이트에서 하단 스틸그레이로 -->
    <linearGradient id="metal" x1="0.22" y1="0" x2="0.78" y2="1">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.20" stop-color="#e9f1fa"/>
      <stop offset="0.46" stop-color="#c9d6e6"/>
      <stop offset="0.70" stop-color="#a9bbcf"/>
      <stop offset="0.88" stop-color="#8fa2b9"/>
      <stop offset="1" stop-color="#b6c6d8"/>
    </linearGradient>

    <!-- 플레이헤드 빔 — 위아래로 살짝 사라지는 시안 블루 -->
    <linearGradient id="beam" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#38bdf8" stop-opacity="0.30"/>
      <stop offset="0.16" stop-color="#38bdf8" stop-opacity="1"/>
      <stop offset="0.84" stop-color="#38bdf8" stop-opacity="1"/>
      <stop offset="1" stop-color="#38bdf8" stop-opacity="0.30"/>
    </linearGradient>

    <filter id="glow" x="-80%" y="-20%" width="260%" height="140%">
      <feGaussianBlur stdDeviation="6"/>
    </filter>
    <filter id="soft" x="-40%" y="-10%" width="180%" height="120%">
      <feGaussianBlur stdDeviation="2"/>
    </filter>
    <filter id="drop" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="2" dy="3" stdDeviation="5" flood-color="#000308" flood-opacity="0.6"/>
    </filter>
  </defs>

  <rect width="512" height="512" fill="url(#bg)"/>

  <!-- 중앙 수직 시안 블루 플레이헤드 빔 (글로우 → 빔 → 화이트 코어) -->
  <rect x="238" y="0" width="36" height="512" fill="url(#beam)" opacity="0.22" filter="url(#glow)"/>
  <rect x="249" y="0" width="14" height="512" fill="url(#beam)" opacity="0.65" filter="url(#soft)"/>
  <rect x="253.6" y="0" width="4.8" height="512" fill="#38bdf8"/>
  <rect x="255.3" y="0" width="1.4" height="512" fill="#f2fbff" opacity="0.92"/>

  <!-- X 좌우 분할 — 시안 B 궤적을 그대로 옮긴 벡터 -->
  <g filter="url(#drop)">
    <polygon points="98,122 206,256 98,390 183,390 250,312 250,200 183,122"
             fill="url(#metal)" stroke="#0a1420" stroke-opacity="0.6" stroke-width="2.4" stroke-linejoin="round"/>
    <polygon points="414,122 306,256 414,390 329,390 262,312 262,200 329,122"
             fill="url(#metal)" stroke="#0a1420" stroke-opacity="0.6" stroke-width="2.4" stroke-linejoin="round"/>
  </g>

  <!-- 안쪽 면에 번지는 시안 반사 -->
  <rect x="244" y="170" width="4" height="170" fill="#38bdf8" opacity="0.45" filter="url(#soft)"/>
  <rect x="264" y="170" width="4" height="170" fill="#38bdf8" opacity="0.45" filter="url(#soft)"/>
</svg>
"""


def main() -> int:
    if not os.path.exists(SOURCE):
        raise SystemExit(f"원본 아이콘이 없습니다: {SOURCE}")
    os.makedirs(OUT, exist_ok=True)

    jobs: list[tuple[str, Image.Image]] = [
        # 풀블리드 사각 — iOS·안드로이드·브라우저가 각자 모서리를 다듬는다
        ("icon-192.png", resized(192)),
        ("icon-512.png", resized(512)),
        ("icon-maskable-512.png", make_maskable(512)),
        # iOS 홈 화면: 알파 없는 불투명 사각형이어야 검게 나오지 않는다
        ("apple-touch-icon.png", resized(180).convert("RGB")),
        # 파비콘: 32px 은 원본 디테일이 뭉개져 약하게 언샤프
        ("favicon-32.png", resized(32).filter(
            ImageFilter.UnsharpMask(radius=1.0, percent=70, threshold=2))),
    ]

    for name, img in jobs:
        path = os.path.join(OUT, name)
        img.save(path, "PNG", optimize=True)
        print(f"  ✓ {os.path.relpath(path, ROOT)}  ({img.size[0]}×{img.size[1]}, {os.path.getsize(path)} bytes)")

    svg_path = os.path.join(OUT, "icon.svg")
    with open(svg_path, "w", encoding="utf-8") as fh:
        fh.write(SVG)
    print(f"  ✓ {os.path.relpath(svg_path, ROOT)}  ({os.path.getsize(svg_path)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
