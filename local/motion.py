#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""local/motion.py — 모션 그래픽 카드 프레임 렌더 (v63)

web/js/motion.js 와 **같은 기하식**으로 카드 한 장면을 PNG 프레임으로 만든다.
render.py 는 이 프레임들을 image2 입력으로 받아 V1 파이프라인(전환·페이드·길이)에 그대로 태운다.

왜 브라우저 캔버스를 쓰지 않는가
  FFmpeg 렌더는 브라우저 없이 도는 CLI/서버 경로다. 그래서 카드만은 Pillow 로 그리되,
  좌표·글자 크기·줄바꿈·애니메이션 곡선을 JS 와 1:1 로 맞춰 프리뷰와 결과가 같은 그림이 되게 했다.
  폰트도 같은 Pretendard(web/fonts, local/fonts)를 쓴다.

값을 바꿀 때는 반드시 web/js/motion.js 의 CARD_GEO 와 함께 바꾼다
(tests/motion_render_check.py 가 두 상수를 비교한다).
"""
from __future__ import annotations

import hashlib
import math
import os
from typing import Callable

CARD_GEO = {
    "titleSizes": [92, 80, 68, 58],
    "titleMaxLines": 3,
    "titleLH": 1.18,
    "subSize": 40,
    "subLH": 1.36,
    "eyebrowSize": 30,
    "eyebrowLH": 1.4,
    "eyebrowGap": 20,
    "eyebrowSpace": 0.18,
    "accentW": 132,
    "accentH": 8,
    "accentGap": 24,
    "accentRadius": 4,
    "subGap": 26,
    "pillPadX": 34,
    "pillPadY": 18,
    "maxWidth": 0.82,
    "sideMargin": 0.09,
    "centerY": 0.5,
    "lowerY": 0.68,
    "gridStep": 96,
    "gridWidth": 1.5,
    "gridAlpha": 0.05,
}

DEFAULT_MOTION = {
    "layout": "title",
    "eyebrow": "",
    "title": "",
    "subtitle": "",
    "bg": "gradient",
    "bgColor": "#0B0F18",
    "bgColor2": "#23324A",
    "angle": 160,
    "accent": "#FFD34E",
    "textColor": "#FFFFFF",
    "subColor": "#C9D2E0",
    "align": "center",
    "anim": "fadeUp",
    "intro": 0.7,
    "pattern": "grid",
}

_HERE = os.path.dirname(os.path.abspath(__file__))
FONT_CANDIDATES = {
    800: [os.path.join(_HERE, "fonts", "Pretendard-Bold.otf"),
          os.path.join(_HERE, "..", "web", "fonts", "Pretendard-Bold.otf")],
    500: [os.path.join(_HERE, "fonts", "Pretendard-Regular.otf"),
          os.path.join(_HERE, "..", "web", "fonts", "Pretendard-Regular.otf")],
}


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


def _num(v, default):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return default
    return n if math.isfinite(n) else default


def _rnd(n):
    return int(math.floor(n + 0.5))


def design_scale(w, h):
    short = min(w or 0, h or 0)
    return short / 1080.0 if short > 0 else 1.0


def hex_to_rgb(value, default="#000000"):
    s = str(value or default).strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c + c for c in s)
    if len(s) != 6:
        s = str(default).lstrip("#")
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except ValueError:
        return (0, 0, 0)


def normalize_card(raw) -> dict:
    m = raw if isinstance(raw, dict) else {}
    card = dict(DEFAULT_MOTION)
    for key in ("layout", "anim", "bg", "align", "pattern", "eyebrow", "title", "subtitle"):
        if m.get(key) is not None:
            card[key] = m[key]
    if card["layout"] not in ("title", "center", "cta", "lower", "color"):
        card["layout"] = "title"
    if card["anim"] not in ("fadeUp", "slideLeft", "zoomIn", "typewriter", "none"):
        card["anim"] = "fadeUp"
    if card["bg"] not in ("gradient", "solid"):
        card["bg"] = "gradient"
    if card["pattern"] not in ("grid", "none"):
        card["pattern"] = "grid"
    for key, default in (("bgColor", "#0B0F18"), ("bgColor2", "#23324A"), ("accent", "#FFD34E"),
                         ("textColor", "#FFFFFF"), ("subColor", "#C9D2E0")):
        rgb = hex_to_rgb(m.get(key), default)
        card[key] = "#%02X%02X%02X" % rgb
    card["angle"] = _rnd(_clamp(_num(m.get("angle"), 160), 0, 360)) % 360
    card["intro"] = round(_clamp(_num(m.get("intro"), 0.7), 0.1, 3), 2)
    if card["align"] not in ("left", "center"):
        card["align"] = "left" if card["layout"] == "lower" else "center"
    card["eyebrow"] = " ".join(str(card["eyebrow"] or "").split())[:60]
    card["title"] = str(card["title"] or "")[:240]
    card["subtitle"] = str(card["subtitle"] or "")[:240]
    return card


def ease_out_cubic(p):
    u = _clamp(p, 0.0, 1.0)
    return 1.0 - (1.0 - u) ** 3


def anim_state(card, local, duration):
    anim = card.get("anim") or "none"
    intro = max(0.1, _num(card.get("intro"), 0.7))
    dur = max(0.2, _num(duration, 3))
    t = _clamp(_num(local, 0.0), 0.0, dur)
    p = _clamp(t / intro, 0.0, 1.0)
    e = ease_out_cubic(p)
    st = {"alpha": 1.0, "dx": 0.0, "dy": 0.0, "scale": 1.0, "reveal": -1, "caret": False,
          "sub_alpha": 1.0, "anim": anim}
    if anim == "fadeUp":
        st["alpha"] = e
        st["dy"] = (1.0 - e) * 0.055
    elif anim == "slideLeft":
        st["alpha"] = e
        st["dx"] = (1.0 - e) * 0.10
    elif anim == "zoomIn":
        st["alpha"] = e
        st["scale"] = 0.86 + 0.14 * e
    elif anim == "typewriter":
        total = len(list(str(card.get("title") or "")))
        st["reveal"] = total if p >= 0.999 else int(math.floor(p * total))
        st["caret"] = st["reveal"] < total
        st["sub_alpha"] = _clamp((t - intro * 0.55) / max(0.12, intro * 0.45), 0.0, 1.0)
    return st


def gradient_line(w, h, angle_deg):
    a = math.radians(_num(angle_deg, 160))
    dx, dy = math.cos(a), math.sin(a)
    half = (abs(w * dx) + abs(h * dy)) / 2.0
    cx, cy = w / 2.0, h / 2.0
    return (cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half)


# ---------------------------------------------------------------- 폰트
class _Fonts:
    """Pretendard 를 연다 (없으면 Pillow 기본 폰트로 폴백 — 그림은 달라도 렌더는 계속된다)."""

    def __init__(self):
        from PIL import ImageFont  # noqa: WPS433
        self._ImageFont = ImageFont
        self._cache = {}
        self._paths = {}
        for weight, cands in FONT_CANDIDATES.items():
            self._paths[weight] = next((p for p in cands if os.path.isfile(p)), "")

    def path(self, weight):
        return self._paths.get(800 if _num(weight, 500) >= 700 else 500, "")

    def get(self, size, weight=800):
        size = max(6, int(size))
        key = (size, 800 if _num(weight, 800) >= 700 else 500)
        f = self._cache.get(key)
        if f is not None:
            return f
        path = self.path(key[1])
        try:
            f = self._ImageFont.truetype(path, size) if path else self._ImageFont.load_default(size)
        except Exception:  # noqa: BLE001
            f = self._ImageFont.load_default(size)
        self._cache[key] = f
        return f


# ---------------------------------------------------------------- 줄바꿈 / 레이아웃
def wrap_lines(text, max_width, measure: Callable[[str], float]) -> list[str]:
    """JS wrapLines 와 같은 글자 단위 그리디 줄바꿈."""
    out: list[str] = []
    for para in str(text if text is not None else "").split("\n"):
        chars = list(para)
        if not chars:
            out.append("")
            continue
        line = ""
        for ch in chars:
            test = line + ch
            if line and measure(test) > max_width:
                out.append(line)
                line = ch
            else:
                line = test
        out.append(line)
    while len(out) > 1 and out[-1] == "":
        out.pop()
    return out


def compute_layout(card: dict, w: int, h: int, fonts: _Fonts) -> dict:
    s = design_scale(w, h)
    layout = card.get("layout") or "title"
    align = card.get("align") or ("left" if layout == "lower" else "center")
    max_w = w * CARD_GEO["maxWidth"]
    eyebrow = str(card.get("eyebrow") or "").strip().upper()
    title = str(card.get("title") or "").strip()
    subtitle = str(card.get("subtitle") or "").strip()

    def m(text, size, weight):
        return fonts.get(size, weight).getlength(text)

    title_size = _rnd(CARD_GEO["titleSizes"][-1] * s)
    title_lines: list[str] = []
    if title and layout != "color":
        for base in CARD_GEO["titleSizes"]:
            size = _rnd(base * s)
            lines = wrap_lines(title, max_w, lambda t, sz=size: m(t, sz, 800))
            if len(lines) <= CARD_GEO["titleMaxLines"]:
                title_size, title_lines = size, lines
                break
        if not title_lines:
            title_lines = wrap_lines(title, max_w, lambda t: m(t, title_size, 800))
    title_lh = _rnd(title_size * CARD_GEO["titleLH"])

    sub_size = _rnd(CARD_GEO["subSize"] * s)
    sub_lh = _rnd(sub_size * CARD_GEO["subLH"])
    pill = layout == "cta" and bool(subtitle)
    sub_max_w = max(40, max_w - 2 * _rnd(CARD_GEO["pillPadX"] * s)) if pill else max_w
    sub_lines = wrap_lines(subtitle, sub_max_w, lambda t: m(t, sub_size, 500)) \
        if (subtitle and layout != "color") else []

    eyebrow_size = _rnd(CARD_GEO["eyebrowSize"] * s)
    eyebrow_gap = _rnd(CARD_GEO["eyebrowGap"] * s)
    accent_gap = _rnd(CARD_GEO["accentGap"] * s)
    accent_h = _rnd(CARD_GEO["accentH"] * s)
    accent_w = _rnd(CARD_GEO["accentW"] * s)
    sub_gap = _rnd(CARD_GEO["subGap"] * s)
    pill_pad_x = _rnd(CARD_GEO["pillPadX"] * s)
    pill_pad_y = _rnd(CARD_GEO["pillPadY"] * s)

    y = 0
    blocks: list[dict] = []
    if eyebrow and layout != "color":
        bh = _rnd(eyebrow_size * CARD_GEO["eyebrowLH"])
        blocks.append({"kind": "eyebrow", "text": eyebrow, "y": y, "h": bh, "size": eyebrow_size,
                       "gap": _rnd(eyebrow_size * CARD_GEO["eyebrowSpace"])})
        y += bh + eyebrow_gap
    if title_lines:
        bh = len(title_lines) * title_lh
        blocks.append({"kind": "title", "text": title, "lines": title_lines, "y": y, "h": bh,
                       "size": title_size, "lh": title_lh})
        y += bh
    show_accent = bool(title_lines) and layout in ("title", "lower", "center")
    accent = None
    if show_accent:
        accent = {"x": 0 if align == "left" else -accent_w / 2, "y": y + accent_gap,
                  "w": accent_w, "h": accent_h, "r": _rnd(CARD_GEO["accentRadius"] * s)}
        y += accent_gap + accent_h
    pill_box = None
    if sub_lines:
        text_w = max(m(line, sub_size, 500) for line in sub_lines)
        if pill:
            bh = len(sub_lines) * sub_lh + 2 * pill_pad_y
            bw = min(max_w, text_w + 2 * pill_pad_x)
            pill_box = {"x": 0 if align == "left" else -bw / 2, "y": y + sub_gap, "w": bw, "h": bh,
                        "r": _rnd(bh / 2)}
            blocks.append({"kind": "pill", "box": pill_box})
            blocks.append({"kind": "sub", "lines": sub_lines, "y": y + sub_gap + pill_pad_y,
                           "h": len(sub_lines) * sub_lh, "size": sub_size, "lh": sub_lh})
            y += sub_gap + bh
        else:
            blocks.append({"kind": "sub", "lines": sub_lines, "y": y + sub_gap,
                           "h": len(sub_lines) * sub_lh, "size": sub_size, "lh": sub_lh})
            y += sub_gap + len(sub_lines) * sub_lh

    total = y
    cy = h * CARD_GEO["lowerY"] if layout == "lower" else h * (0.48 if layout == "center" else CARD_GEO["centerY"])
    top = _rnd(cy - total / 2.0)
    for b in blocks:
        if "y" in b:
            b["y"] += top
        if "box" in b:
            b["box"]["y"] += top
    if accent:
        accent["y"] += top
    return {
        "s": s, "w": w, "h": h, "layout": layout, "align": align, "maxW": max_w,
        "x": _rnd(w * CARD_GEO["sideMargin"]) if align == "left" else _rnd(w / 2),
        "blocks": blocks, "accent": accent, "pillBox": pill_box, "top": top, "total": total,
        "titleSize": title_size, "titleLH": title_lh, "subSize": sub_size, "subLH": sub_lh,
        "eyebrowSize": eyebrow_size,
    }


# ---------------------------------------------------------------- 배경
def _background(card: dict, w: int, h: int):
    """배경(그라데이션 + 격자)을 한 번만 만든다 — 프레임마다 다시 계산하지 않는다."""
    from PIL import Image  # noqa: WPS433
    key = hashlib.sha1(
        f"{card['bg']}|{card['bgColor']}|{card['bgColor2']}|{card['angle']}|{card['pattern']}|{w}x{h}".encode()
    ).hexdigest()
    cached = _BACKGROUND_CACHE.get(key)
    if cached is not None:
        return cached
    c1 = hex_to_rgb(card["bgColor"], "#0B0F18")
    if card["bg"] == "solid":
        img = Image.new("RGB", (w, h), c1)
    else:
        c2 = hex_to_rgb(card["bgColor2"], "#23324A")
        x0, y0, x1, y1 = gradient_line(w, h, card["angle"])
        dx, dy = x1 - x0, y1 - y0
        denom = dx * dx + dy * dy
        cx, cy = w / 2.0, h / 2.0
        # 각 픽셀의 축 투영 → 0..1 (캔버스 createLinearGradient 와 같은 선형 보간)
        try:
            import numpy as np  # noqa: WPS433
            xs = np.arange(w, dtype=np.float32) - cx
            ys = np.arange(h, dtype=np.float32) - cy
            t = (xs[None, :] * dx + ys[:, None] * dy) / (denom or 1.0) + 0.5
            t = np.clip(t, 0.0, 1.0)[..., None]
            arr = np.array(c1, dtype=np.float32) * (1 - t) + np.array(c2, dtype=np.float32) * t
            img = Image.fromarray(arr.astype("uint8"), "RGB")
        except Exception:  # noqa: BLE001  (numpy 없이도 렌더는 되어야 한다)
            img = Image.new("RGB", (w, h), c1)
            px = img.load()
            for yy in range(h):
                for xx in range(w):
                    t = _clamp(((xx - cx) * dx + (yy - cy) * dy) / (denom or 1.0) + 0.5, 0.0, 1.0)
                    px[xx, yy] = tuple(int(c1[i] * (1 - t) + c2[i] * t) for i in range(3))
    if card["pattern"] == "grid":
        from PIL import ImageDraw  # noqa: WPS433
        d = ImageDraw.Draw(img, "RGBA")
        s = design_scale(w, h)
        step = max(8, _rnd(CARD_GEO["gridStep"] * s))
        a = int(round(255 * CARD_GEO["gridAlpha"]))
        lw = max(1, _rnd(CARD_GEO["gridWidth"] * s))
        for x in range(step, w, step):
            d.line([(x, 0), (x, h)], fill=(255, 255, 255, a), width=lw)
        for y in range(step, h, step):
            d.line([(0, y), (w, y)], fill=(255, 255, 255, a), width=lw)
    _BACKGROUND_CACHE[key] = img
    return img


_BACKGROUND_CACHE: dict = {}


# ---------------------------------------------------------------- 한 프레임
def draw_card_frame(card: dict, w: int, h: int, local: float, duration: float, fonts: _Fonts,
                    alpha: float = 1.0):
    """카드 한 프레임(RGB) — web/js/motion.js drawCard 와 같은 규칙."""
    from PIL import Image, ImageDraw  # noqa: WPS433
    outer = _clamp(_num(alpha, 1.0), 0.0, 1.0)
    bg = _background(card, w, h)
    if outer <= 0.002:
        return Image.new("RGB", (w, h), (0, 0, 0))
    L = compute_layout(card, w, h, fonts)
    st = anim_state(card, local, duration)

    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    bx = L["x"] + st["dx"] * w
    dy = st["dy"] * h
    a_block = _clamp(st["alpha"], 0.0, 1.0)
    text_rgb = hex_to_rgb(card["textColor"], "#FFFFFF")
    sub_rgb = hex_to_rgb(card["subColor"], "#C9D2E0")
    accent_rgb = hex_to_rgb(card["accent"], "#FFD34E")
    bg_rgb = hex_to_rgb(card["bgColor"], "#0B0F18")

    def alpha_fill(rgb, a):
        return (rgb[0], rgb[1], rgb[2], int(round(255 * _clamp(a, 0.0, 1.0))))

    for b in L["blocks"]:
        kind = b["kind"]
        if kind == "eyebrow":
            f = fonts.get(b["size"], 800)
            chars = list(b["text"])
            widths = [f.getlength(ch) for ch in chars]
            total = sum(widths) + b["gap"] * max(0, len(chars) - 1)
            cur = bx - total / 2.0 if L["align"] == "center" else bx
            yy = b["y"] + b["h"] / 2.0 + dy
            for i, ch in enumerate(chars):
                d.text((cur, yy), ch, font=f, fill=alpha_fill(accent_rgb, a_block), anchor="lm")
                cur += widths[i] + b["gap"]
        elif kind == "title":
            f = fonts.get(b["size"], 800)
            lines = b["lines"]
            if st["anim"] == "typewriter" and st["reveal"] >= 0:
                shown = "".join(list(str(b.get("text") or ""))[: max(0, st["reveal"])])
                lines = wrap_lines(shown, L["maxW"], lambda t: f.getlength(t))
                if st["caret"] and lines:
                    lines[-1] = lines[-1] + "▌"
            for i, line in enumerate(lines):
                yy = b["y"] + b["lh"] * i + b["lh"] / 2.0 + dy
                anchor = "lm" if L["align"] == "left" else "mm"
                d.text((bx, yy), line, font=f, fill=alpha_fill(text_rgb, a_block), anchor=anchor)
        elif kind == "pill":
            box = b["box"]
            d.rounded_rectangle(
                [(bx + box["x"], box["y"] + dy), (bx + box["x"] + box["w"], box["y"] + box["h"] + dy)],
                radius=box["r"], fill=alpha_fill(accent_rgb, a_block))
        elif kind == "sub":
            a_sub = a_block * (st["sub_alpha"] if st["anim"] == "typewriter" else 1.0)
            f = fonts.get(b["size"], 500)
            for i, line in enumerate(b["lines"]):
                yy = b["y"] + b["lh"] * i + b["lh"] / 2.0 + dy
                if L["pillBox"]:
                    xx = bx + L["pillBox"]["x"] + L["pillBox"]["w"] / 2.0
                    d.text((xx, yy), line, font=f, fill=alpha_fill(bg_rgb, a_sub), anchor="mm")
                else:
                    anchor = "lm" if L["align"] == "left" else "mm"
                    d.text((bx, yy), line, font=f, fill=alpha_fill(sub_rgb, a_sub), anchor=anchor)
    if L["accent"]:
        ac = L["accent"]
        d.rounded_rectangle(
            [(bx + ac["x"], ac["y"] + dy), (bx + ac["x"] + ac["w"], ac["y"] + ac["h"] + dy)],
            radius=ac["r"], fill=alpha_fill(accent_rgb, a_block))

    if st["scale"] != 1.0:
        cy = L["top"] + L["total"] / 2.0
        ns = float(st["scale"])
        small = layer.resize((max(1, int(round(w * ns))), max(1, int(round(h * ns)))),
                             resample=Image.BILINEAR)
        layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        layer.paste(small, (int(round(w * (1 - ns) / 2.0)), int(round(cy * (1 - ns)))), small)

    frame = bg.convert("RGBA")
    frame.alpha_composite(layer)
    out = frame.convert("RGB")
    if outer < 0.999:
        black = Image.new("RGB", (w, h), (0, 0, 0))
        out = Image.blend(black, out, outer)
    return out


# ---------------------------------------------------------------- 프레임 묶음
def render_card_frames(clip: dict, out_dir: str, w: int, h: int, fps: float,
                       pad_in: float = 0.0, total_dur: float | None = None) -> dict:
    """카드 클립 하나의 PNG 프레임을 out_dir 에 쓴다.

    반환: {"pattern": ".../cardN_%04d.png", "count": n, "fps": fps}
    프레임 0 은 클립 로컬 -pad_in 시각이다 — render.py 의 t0(=pad_in) 규칙과 맞춘다.
    그리기는 빠르고(10ms) PNG 저장이 느리므로 저장만 2개 스레드로 넘긴다(메모리는 6장까지만).
    """
    from concurrent.futures import ThreadPoolExecutor  # noqa: WPS433
    os.makedirs(out_dir, exist_ok=True)
    card = normalize_card(clip.get("motion") or {})
    dur = max(0.05, _num(clip.get("duration"), 3.0))
    ext = max(dur, _num(total_dur, dur))
    n = int(math.ceil((ext + 0.35) * max(1.0, fps)))
    fonts = _Fonts()

    def _save(frame, path):
        frame.save(path, "PNG", compress_level=1)
        return path

    pending = []
    with ThreadPoolExecutor(max_workers=2) as ex:
        for i in range(n):
            local = i / float(fps) - pad_in
            frame = draw_card_frame(card, w, h, local, dur, fonts, alpha=1.0)
            pending.append(ex.submit(_save, frame, os.path.join(out_dir, f"card{i:04d}.png")))
            if len(pending) >= 6:
                pending.pop(0).result()
        for f in pending:
            f.result()
    return {"pattern": os.path.join(out_dir, "card%04d.png"), "count": n, "fps": fps}


def card_fingerprint(clip: dict) -> str:
    card = normalize_card(clip.get("motion") or {})
    return hashlib.sha1(repr(sorted(card.items())).encode()).hexdigest()[:12]
