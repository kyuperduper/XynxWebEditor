#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""HEIC 테스트 샘플 도우미 — tests/media/photo_test.heic 를 준비한다.

tests/media/ 는 .gitignore 대상이라 저장소에 올라가지 않는다. 그래서
  · pillow-heif 가 있으면 640×360 사진을 그때그때 만들고,
  · 없으면 여기 넣어 둔 작은 HEIC(64×36, base64 1.5KB) 를 그대로 쓴다.
크로미움·파이어폭스는 HEIC 을 직접 그리지 못하므로, 이 파일이
'네이티브 실패 → /preview/heic 변환' 경로를 검증하는 재료가 된다.
"""
from __future__ import annotations

import base64
import os

# HEVC 로 인코딩된 64×36 HEIC (색 띠 몇 개) — pillow-heif 없이도 쓸 수 있는 최소 샘플
TINY_HEIC_B64 = (
    "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAX1tZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAA"
    "AAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABoQABAAAAAAAAAsMAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAA"
    "AAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA/WlwcnAAAADdaXBjbwAAAHZodmNDAQNwAAAAkAAAAAAAHvAA/P34"
    "+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQAqQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbq5Ka5"
    "uAhoMCAAAAMDIAAAAwAhYgABAAZEAcFzwIkAAAATY29scm5jbHgAAQANAAaAAAAAFGlzcGUAAAAAAAAAQAAAAEAA"
    "AAAoY2xhcAAAAEAAAAABAAAAJAAAAAEAAAAAAAAAAv///+QAAAACAAAAEHBpeGkAAAAAAwgICAAAABhpcG1hAAAA"
    "AAAAAAEAAQWBAgMFhAAAAsttZGF0AAACvygBrwng9DvnoMuj8EB7W0QukH1fjn/CJ///KBH/lm6Sf4TnwhfAAHv1"
    "oPl4hX/9vSL+XF+QAPIFir5gC4mBTokv/+5Az/aO8uwVkW0oAmrHtdsqy7vO395JzzQDqZloADg5IzViwal8"
    "3j+yD6H2UTFtpgDcyUiBrp6jbfxDOJvyZS1cAMokvLgAIgjn2DgNorCG+gCQS5zwGFhfJ+tMPhtSBAQBMDCyoADt"
    "Pr+/DQb6u8XkgBZDBFIAJoy/Yd8xc9yGDADPV+g9YMc9/i6M136KwuAIALvygAMs/z3mbTrOsJzgDVMXJAAZMW/v"
    "FK2XvWrYwBB+Q6sAHW7/DVo23TK5gC/GAcwAdb/p3kn+S5cSAG7SVOameqn6OD5w5GD6SAGF/PF+woEf7VcDOb8"
    "WCAIpyD6gEIx/eFPgDiPGwByEkL8gBYP3qrTJUTRMAEbZBGhNoe+4Out1SGyaAK4xxGAWs9/cKpOImbeRIAaOpg"
    "rIXhv7PREh3eqLAHX4oSwVVf2WEfUK1ZIAshgikCoj+vdZvbAjOgCyvoeYGpS/1kNagZs54AJTYbwciwfq6jPM6"
    "/g8AEzZVQKcES/u8jOMRQWALX+gMAdqfvAnlgALDwgDVMXJATAfpMcQsmWFQB7K8lsJd/81czvvichAC4mCdRirz+"
    "FSP+znEMwB8JWD4/yfiCNRXibN6yTeSMfWAGIATzZltq+yRw/8vWTCjmnF6jHdAEdmoBypMPxZsA/2UzVOD+D4PS"
    "YaOr3gClM7i6yLedavYYN9/lkpmSfSuVuE9YAkZoPSYEsrUPQf7eNMcR6DvNVpDotl+0sAKrNVtsmTQZVcP96"
    "4m3YY6HKUHeACKmgmhDDHqCWXjyf5ntqMS4suFKIIv5wC2AJMb4XfYlR3+D2M7JFSAeCe8ARgA4lJHLohJI/57G"
    "1O5PrZIdZ5tIA="
)


def ensure_heic(path: str, size: tuple[int, int] = (640, 360)) -> bool:
    """path 에 HEIC 샘플을 준비한다. 이미 있으면 그대로 쓴다."""
    if os.path.isfile(path) and os.path.getsize(path) > 0:
        return True
    parent = os.path.dirname(os.path.abspath(path))
    try:
        os.makedirs(parent, exist_ok=True)
    except OSError:
        return False
    try:
        from PIL import Image  # noqa: WPS433
        import pillow_heif  # noqa: WPS433
        pillow_heif.register_heif_opener()
        w, h = size
        img = Image.new("RGB", (w, h), (200, 40, 90))
        for x in range(0, w, max(1, w // 16)):
            for y in range(0, h, max(1, h // 9)):
                img.putpixel((x, y), (10, 200, 120))
        img.save(path, format="HEIF", quality=80)
        return os.path.isfile(path) and os.path.getsize(path) > 0
    except Exception:  # noqa: BLE001 — pillow-heif 가 없으면 작은 샘플로
        try:
            with open(path, "wb") as fh:
                fh.write(base64.b64decode(TINY_HEIC_B64))
            return True
        except OSError:
            return False


def heic_size(path: str) -> tuple[int, int]:
    """샘플의 실제 해상도 (읽을 수 없으면 (0, 0)). 변환 결과 검증에 쓴다."""
    try:
        from PIL import Image  # noqa: WPS433
        import pillow_heif  # noqa: WPS433
        pillow_heif.register_heif_opener()
        with Image.open(path) as im:
            return (int(im.width), int(im.height))
    except Exception:  # noqa: BLE001
        return (0, 0)
