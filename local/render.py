#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor — 로컬 FFmpeg 렌더러 (멀티 클립)

project.json 과 미디어 파일들(영상·사진)을 받아 선택한 비율의 H.264/AAC MP4 를 만든다.
외부 패키지 없이 표준 라이브러리 + ffmpeg 실행 파일만 사용한다.

지원
  · 여러 클립(영상 + 사진)을 순서대로 이어 붙이기
  · 클립 사이 전환 none / fade(검정 경유) / dissolve / wipeleft  (xfade)
  · 클립별 트림·배속·볼륨·음소거·크롭(줌/팬)·색감(eq)
  · 자유 좌표 자막 (\\pos(x,y)) — 웹 프리뷰와 같은 위치
  · BGM 트랙(시작 위치·트림·반복·볼륨)

사용 예
  python3 render.py --clip a.mp4 --clip b.mp4 --clip photo.png --project project.json --out out.mp4
  python3 render.py --clip a.mp4 --project project.json --out out.mp4 --bgm bgm.mp3
  python3 render.py --video legacy.mp4 --project v1_project.json --out out.mp4   (v1 segments 호환)
  python3 render.py --check
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

# ---------------------------------------------------------------------------
# 상수 / 기본값
# ---------------------------------------------------------------------------

OUT_W, OUT_H = 1080, 1920
DEFAULT_FPS = 30
DEFAULT_CRF = 18
DEFAULT_PRESET = "medium"

ASPECTS = {
    "9:16": (OUT_W, OUT_H),
    "4:5": (1080, 1350),
    "1:1": (1080, 1080),
    "16:9": (1920, 1080),
}
DEFAULT_ASPECT = "9:16"

TRANSITION_TYPES = ("none", "fade", "dissolve", "wipeleft")
TRANSITION_MIN = 0.1
TRANSITION_MAX = 1.0
DEFAULT_TRANSITION_DURATION = 0.4
XFADE_NAMES = {"fade": "fadeblack", "dissolve": "dissolve", "wipeleft": "wipeleft"}

DEFAULT_BGM = {"volume": 0.35, "loop": True, "muted": False, "trackStart": 0.0,
               "trimStart": 0.0, "trimEnd": 0.0}

IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".heic", ".tif", ".tiff")

# libass Fontsize -> Canvas px 보정 (같은 문자열 78px: Canvas 583 / ASS 398)
FONT_SCALE = 1.4645

FFMPEG_CANDIDATES = [
    os.environ.get("FFMPEG_BIN", ""),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
    "C:\\ffmpeg\\bin\\ffmpeg.exe",
]

FONT_CANDIDATES = [
    ("Apple SD Gothic Neo", "/System/Library/Fonts"),
    ("Malgun Gothic", "C:\\Windows\\Fonts"),
    ("Noto Sans CJK KR", "/usr/share/fonts"),
    ("Noto Sans KR", "/usr/share/fonts"),
    ("NanumGothic", "/usr/share/fonts/truetype/nanum"),
]

FONT_FILE_CANDIDATES = [
    "/System/Library/Fonts/AppleSDGothicNeo.ttc",
    "/System/Library/Fonts/Supplemental/AppleGothic.ttf",
    "C:/Windows/Fonts/malgun.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJKkr-Regular.otf",
    "/usr/share/fonts/truetype/noto/NotoSansKR-Regular.ttf",
    "/usr/share/fonts/pickle-hwp/NotoSansCJKkr-Regular.otf",
    "/usr/share/fonts/truetype/nanum/NanumGothic.ttf",
]
FONT_FILE_PATTERNS = ("NotoSansCJK", "NotoSansKR", "NanumGothic", "malgun.ttf",
                      "AppleSDGothic", "AppleGothic", "NotoSansCJKkr")

AUDIO_FORMATS = ("m4a", "mp3", "wav")


class RenderError(RuntimeError):
    """렌더링 실패를 사용자에게 보여줄 메시지로 감싼 예외."""


# ---------------------------------------------------------------------------
# ffmpeg 탐색 / 프로빙
# ---------------------------------------------------------------------------

def find_ffmpeg() -> str:
    for cand in FFMPEG_CANDIDATES:
        if not cand:
            continue
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg  # type: ignore
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        pass
    raise RenderError(
        "ffmpeg를 찾을 수 없습니다. https://ffmpeg.org/download.html 에서 설치한 뒤 "
        "PATH에 추가하거나 --ffmpeg 옵션으로 경로를 지정하세요."
    )


def find_ffprobe(ffmpeg: str) -> str | None:
    d = os.path.dirname(ffmpeg)
    for name in ("ffprobe", "ffprobe.exe"):
        p = os.path.join(d, name)
        if os.path.isfile(p):
            return p
    return shutil.which("ffprobe")


def ffmpeg_version(ffmpeg: str) -> str:
    try:
        out = subprocess.run([ffmpeg, "-version"], capture_output=True, text=True, timeout=20).stdout
        return out.splitlines()[0].strip() if out else "unknown"
    except Exception:
        return "unknown"


def _parse_hms(value: str) -> float:
    parts = value.strip().split(":")
    try:
        nums = [float(p) for p in parts]
    except ValueError:
        return 0.0
    while len(nums) < 3:
        nums.insert(0, 0.0)
    return nums[0] * 3600 + nums[1] * 60 + nums[2]


def _rotation_of(stream: dict) -> int:
    try:
        for sd in stream.get("side_data_list", []) or []:
            if "rotation" in sd:
                return int(float(sd["rotation"]))
    except (TypeError, ValueError):
        pass
    try:
        return int(stream.get("tags", {}).get("rotate", 0))
    except (TypeError, ValueError):
        return 0


def probe_media(path: str, ffmpeg: str, kind_hint: str | None = None) -> dict:
    """영상/사진 메타데이터(width·height·duration·fps·has_audio)를 구한다."""
    if not os.path.isfile(path):
        raise RenderError(f"미디어 파일을 찾을 수 없습니다: {path}")
    ext = os.path.splitext(path)[1].lower()
    kind = kind_hint or ("image" if ext in IMAGE_EXT else "video")

    ffprobe = find_ffprobe(ffmpeg)
    if ffprobe:
        try:
            cmd = [ffprobe, "-v", "error", "-print_format", "json",
                   "-show_format", "-show_streams", path]
            raw = subprocess.run(cmd, capture_output=True, text=True, timeout=60).stdout
            data = json.loads(raw or "{}")
            streams = data.get("streams", [])
            v = next((s for s in streams if s.get("codec_type") == "video"), None)
            a = next((s for s in streams if s.get("codec_type") == "audio"), None)
            if v:
                fps = 0.0
                for key in ("avg_frame_rate", "r_frame_rate"):
                    r = str(v.get(key) or "")
                    if "/" in r:
                        n, d = (r.split("/") + ["1"])[:2]
                        try:
                            if float(d) > 0:
                                fps = float(n) / float(d)
                                break
                        except ValueError:
                            pass
                duration = 0.0
                for src in (v.get("duration"), (data.get("format") or {}).get("duration")):
                    try:
                        duration = float(src)
                        break
                    except (TypeError, ValueError):
                        continue
                if kind == "image" and duration <= 0:
                    duration = 0.0
                return {
                    "kind": kind,
                    "path": path,
                    "width": int(v.get("width") or 0),
                    "height": int(v.get("height") or 0),
                    "duration": round(duration, 3),
                    "fps": round(fps or DEFAULT_FPS, 3),
                    "has_audio": a is not None,
                    "rotation": _rotation_of(v),
                }
        except (subprocess.SubprocessError, ValueError, OSError):
            pass

    proc = subprocess.run([ffmpeg, "-hide_banner", "-i", path],
                          capture_output=True, text=True, timeout=60)
    text = proc.stderr or ""
    vline = next((l for l in text.splitlines() if " Video:" in l), "")
    m = re.search(r"(\d{2,5})x(\d{2,5})", vline)
    if not m:
        raise RenderError("미디어 스트림을 읽지 못했습니다. 지원되는 형식인지 확인하세요.")
    dur_m = re.search(r"Duration:\s*(\d+:\d+:\d+\.?\d*)", text)
    fps_m = re.search(r"(\d+\.?\d*)\s*fps", vline)
    return {
        "kind": kind,
        "path": path,
        "width": int(m.group(1)),
        "height": int(m.group(2)),
        "duration": round(_parse_hms(dur_m.group(1)) if dur_m else 0.0, 3),
        "fps": float(fps_m.group(1)) if fps_m else float(DEFAULT_FPS),
        "has_audio": " Audio:" in text,
        "rotation": 0,
    }


# ---------------------------------------------------------------------------
# 정규화 유틸
# ---------------------------------------------------------------------------

def _num(value, default: float, lo: float | None = None, hi: float | None = None) -> float:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return default
    if v != v:
        return default
    if lo is not None and v < lo:
        v = lo
    if hi is not None and v > hi:
        v = hi
    return v


def _even(n: float) -> int:
    n = int(round(n))
    return n if n % 2 == 0 else n + 1


def _hex_color(value, default: str) -> str:
    s = str(value or "").strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return s.upper()
    if re.fullmatch(r"#[0-9a-fA-F]{3}", s):
        return ("#" + "".join(c * 2 for c in s[1:])).upper()
    return default


def aspect_by_ratio(width: int, height: int) -> str:
    if width <= 0 or height <= 0:
        return ""
    r = width / height
    for key, (aw, ah) in ASPECTS.items():
        if abs(aw / ah - r) < 0.005:
            return key
    return ""


def resolve_output(project: dict) -> tuple[str, int, int]:
    out = project.get("output") or {}
    raw_aspect = str(project.get("aspect") or out.get("aspect") or "").strip()
    width = project.get("outputWidth", out.get("width"))
    height = project.get("outputHeight", out.get("height"))
    if raw_aspect in ASPECTS:
        ow, oh = ASPECTS[raw_aspect]
        return raw_aspect, ow, oh
    has_size = width is not None or height is not None
    ow = _even(_num(width, ASPECTS[DEFAULT_ASPECT][0], 16, 7680))
    oh = _even(_num(height, ASPECTS[DEFAULT_ASPECT][1], 16, 7680))
    aspect = aspect_by_ratio(ow, oh)
    if not aspect and not has_size:
        aspect = DEFAULT_ASPECT
        ow, oh = ASPECTS[DEFAULT_ASPECT]
    return aspect, ow, oh


def design_scale(ow: int, oh: int) -> float:
    short = min(int(ow), int(oh))
    return short / 1080.0 if short > 0 else 1.0


def compute_crop(vw: int, vh: int, ow: int, oh: int, zoom: float,
                 pan_x: float, pan_y: float) -> dict:
    """cover 로 채운 뒤 zoom/pan 을 적용한 그리기 사각형 (웹 render-core.js 와 동일)."""
    if vw <= 0 or vh <= 0:
        raise RenderError("원본 미디어 크기를 알 수 없습니다.")
    base = max(ow / vw, oh / vh)
    scale = base * max(1.0, min(8.0, zoom))
    dw = max(_even(vw * scale), ow)
    dh = max(_even(vh * scale), oh)
    over_x = dw - ow
    over_y = dh - oh
    cx = _even(over_x / 2 - pan_x * over_x / 2)
    cy = _even(over_y / 2 - pan_y * over_y / 2)
    cx = int(max(0, min(cx, over_x)))
    cy = int(max(0, min(cy, over_y)))
    return {"dw": dw, "dh": dh, "cx": cx, "cy": cy}


def atempo_chain(speed: float) -> str:
    """atempo 는 0.5~2.0 범위만 받으므로 필요한 만큼 이어 붙인다."""
    s = max(0.25, min(4.0, float(speed or 1.0)))
    parts: list[str] = []
    while s > 2.0 + 1e-9:
        parts.append("atempo=2.0")
        s /= 2.0
    while s < 0.5 - 1e-9:
        parts.append("atempo=0.5")
        s *= 2.0
    parts.append(f"atempo={s:.4f}")
    return ",".join(parts)


# ---------------------------------------------------------------------------
# 프로젝트 정규화
# ---------------------------------------------------------------------------

def _normalize_transition(raw, dur_a: float, dur_b: float) -> dict:
    raw = raw if isinstance(raw, dict) else {}
    ttype = str(raw.get("type") or "none").strip().lower()
    if ttype not in TRANSITION_TYPES:
        ttype = "none"
    want = _num(raw.get("duration"), DEFAULT_TRANSITION_DURATION, TRANSITION_MIN, TRANSITION_MAX)
    limit = min(TRANSITION_MAX, dur_a * 0.5, dur_b * 0.5)
    eff = 0.0 if (ttype == "none" or limit < TRANSITION_MIN) else min(want, limit)
    return {"type": ttype, "duration": round(eff, 3)}


def _normalize_filter(raw) -> dict:
    f = raw if isinstance(raw, dict) else {}
    return {
        "brightness": round(_num(f.get("brightness"), 0.0, -0.5, 0.5), 3),
        "contrast": round(_num(f.get("contrast"), 1.0, 0.4, 2.0), 3),
        "saturation": round(_num(f.get("saturation"), 1.0, 0.0, 3.0), 3),
    }


def normalize_project(project: dict, metas: list[dict], paths: list[str]) -> dict:
    """project.json + 미디어 메타 → 렌더에 필요한 정규화 구조."""
    if not isinstance(project, dict):
        raise RenderError("project.json 형식이 올바르지 않습니다 (JSON 객체가 아님).")

    aspect, ow, oh = resolve_output(project)
    out = project.get("output") or {}
    fps = _num(out.get("fps"), DEFAULT_FPS, 1, 120)
    crf = int(_num(out.get("crf"), DEFAULT_CRF, 0, 51))
    preset = str(out.get("preset") or DEFAULT_PRESET)
    if preset not in ("ultrafast", "superfast", "veryfast", "faster", "fast",
                      "medium", "slow", "slower", "veryslow"):
        preset = DEFAULT_PRESET

    audio = project.get("audio") or {}
    master_volume = 0.0 if audio.get("muted") else _num(audio.get("volume"), 1.0, 0.0, 2.0)

    raw_clips = project.get("clips")
    clips: list[dict] = []

    if not raw_clips and project.get("segments"):
        # v1: 한 원본의 구간 목록 → 같은 파일을 쓰는 클립들
        meta = metas[0] if metas else {"width": 0, "height": 0, "duration": 0, "has_audio": True}
        src_dur = _num((project.get("source") or {}).get("duration"), _num(meta.get("duration"), 0.0))
        crop = project.get("crop") or {}
        trs = project.get("transitions") or []
        for i, seg in enumerate(project["segments"]):
            seg = seg if isinstance(seg, dict) else {}
            start = _num(seg.get("start"), 0.0, 0.0)
            end = _num(seg.get("end"), src_dur, 0.0)
            if src_dur:
                start = min(start, max(0.0, src_dur - 0.05))
                end = min(end, src_dur)
            if end - start < 0.05:
                continue
            clips.append({
                "index": len(clips), "kind": "video", "path": paths[0] if paths else meta.get("path", ""),
                "width": meta.get("width", 0), "height": meta.get("height", 0),
                "has_audio": bool(meta.get("has_audio")),
                "start": start, "end": end, "speed": _num(seg.get("speed"), 1.0, 0.25, 4.0),
                "volume": 1.0, "muted": False,
                "zoom": _num(crop.get("zoom"), 1.0, 1.0, 4.0),
                "pan_x": _num(crop.get("panX"), 0.0, -1.0, 1.0),
                "pan_y": _num(crop.get("panY"), 0.0, -1.0, 1.0),
                "filter": _normalize_filter(None),
                "transition_raw": trs[i] if i < len(trs) else None,
            })
    else:
        for i, raw in enumerate(raw_clips or []):
            if not isinstance(raw, dict):
                continue
            meta = metas[i] if i < len(metas) else {}
            kind = "image" if str(raw.get("kind") or meta.get("kind")) == "image" else "video"
            src_dur = _num(meta.get("duration"), _num(raw.get("sourceDuration"), 0.0), 0.0)
            start = _num(raw.get("start"), 0.0, 0.0)
            end = _num(raw.get("end"), src_dur if kind == "video" else 3.0, 0.0)
            if kind == "video" and src_dur > 0:
                start = min(start, max(0.0, src_dur - 0.05))
                end = min(end, src_dur)
            if kind == "image":
                start = 0.0
                end = max(0.2, min(60.0, end))
            if end - start < 0.05:
                continue
            crop = raw.get("crop") or {}
            clips.append({
                "index": len(clips), "kind": kind,
                "path": paths[i] if i < len(paths) else meta.get("path", ""),
                "width": int(meta.get("width") or raw.get("width") or 0),
                "height": int(meta.get("height") or raw.get("height") or 0),
                "has_audio": bool(meta.get("has_audio")) and kind == "video",
                "start": start, "end": end, "speed": _num(raw.get("speed"), 1.0, 0.25, 4.0),
                "volume": _num(raw.get("volume"), 1.0, 0.0, 1.0),
                "muted": bool(raw.get("muted")),
                "zoom": _num(crop.get("zoom"), 1.0, 1.0, 4.0),
                "pan_x": _num(crop.get("panX"), 0.0, -1.0, 1.0),
                "pan_y": _num(crop.get("panY"), 0.0, -1.0, 1.0),
                "filter": _normalize_filter(raw.get("filter")),
                "transition_raw": raw.get("transition"),
            })

    if not clips:
        raise RenderError("렌더할 클립이 없습니다. 편집기에 미디어를 추가하세요.")

    for c in clips:
        c["duration"] = round(max(0.05, (c["end"] - c["start"]) / max(0.001, c["speed"])), 4)
        c["volume"] = round(c["volume"] * master_volume, 4)
        if not c["has_audio"]:
            c["volume"] = 0.0

    for i, c in enumerate(clips):
        c["transition"] = _normalize_transition(
            c.pop("transition_raw", None),
            c["duration"],
            clips[i + 1]["duration"] if i + 1 < len(clips) else 0.0,
        )
    if clips:
        clips[-1]["transition"] = {"type": "none", "duration": 0.0}

    bgm_raw = project.get("bgm") or {}
    bgm = {
        "volume": _num(bgm_raw.get("volume"), DEFAULT_BGM["volume"], 0.0, 1.0),
        "loop": bool(bgm_raw.get("loop", DEFAULT_BGM["loop"])),
        "muted": bool(bgm_raw.get("muted", False)),
        "name": str(bgm_raw.get("name") or "")[:120],
        "track_start": max(0.0, _num(bgm_raw.get("trackStart"), 0.0)),
        "trim_start": max(0.0, _num(bgm_raw.get("trimStart"), 0.0)),
        "trim_end": max(0.0, _num(bgm_raw.get("trimEnd"), 0.0)),
        "duration": max(0.0, _num(bgm_raw.get("duration"), 0.0)),
    }
    if bgm["trim_end"] <= bgm["trim_start"]:
        bgm["trim_end"] = 0.0

    subs: list[dict] = []
    for idx, s in enumerate(project.get("subtitles") or []):
        if not isinstance(s, dict):
            continue
        text = str(s.get("text") or "").strip()
        if not text:
            continue
        st = _num(s.get("start"), 0.0, 0.0)
        en = _num(s.get("end"), st + 2.0, 0.0)
        if en - st < 0.05:
            continue
        pos = str(s.get("position") or "bottom").lower()
        if pos not in ("top", "middle", "bottom"):
            pos = "bottom"
        default_y = {"top": 0.16, "middle": 0.5, "bottom": 0.82}[pos]
        bg = str(s.get("background") or "box").lower()
        if bg not in ("none", "box", "outline"):
            bg = "box"
        subs.append({
            "id": str(s.get("id") or f"sub{idx + 1}"),
            "start": round(st, 3),
            "end": round(en, 3),
            "text": text,
            "x": _num(s.get("x"), 0.5, 0.0, 1.0),
            "y": _num(s.get("y"), default_y, 0.0, 1.0),
            "fontSize": int(_num(s.get("fontSize"), 64, 16, 200)),
            "color": _hex_color(s.get("color"), "#FFFFFF"),
            "bold": bool(s.get("bold", True)),
            "background": bg,
            "bgColor": _hex_color(s.get("bgColor"), "#000000"),
            "bgOpacity": _num(s.get("bgOpacity"), 0.55, 0.0, 1.0),
        })

    return {
        "aspect": aspect,
        "output": {"width": ow, "height": oh, "fps": fps, "crf": crf, "preset": preset},
        "clips": clips,
        "audio": {"volume": master_volume, "muted": bool(audio.get("muted"))},
        "bgm": bgm,
        "subtitles": subs,
    }


def timeline_duration(project: dict) -> float:
    """결과 길이 = Σ 클립 길이 - Σ 전환 길이 (겹치는 만큼 짧아진다)."""
    total = 0.0
    clips = project.get("clips") or []
    for i, c in enumerate(clips):
        total += c["duration"]
        if i > 0:
            total -= clips[i - 1]["transition"]["duration"]
    return max(0.0, total)


# ---------------------------------------------------------------------------
# 자막(ASS)
# ---------------------------------------------------------------------------

def detect_font(font_family: str | None = None, font_dir: str | None = None) -> tuple[str, str | None]:
    if font_family:
        return font_family, font_dir
    path = find_font_file()
    if path:
        family = _font_family_from_file(path)
        if family:
            return family, font_dir or os.path.dirname(path)
    fc = shutil.which("fc-list")
    if fc:
        try:
            raw = subprocess.run([fc, ":lang=ko", "family"], capture_output=True,
                                 text=True, timeout=15).stdout
            names: list[str] = []
            for line in raw.splitlines():
                for part in line.split(","):
                    name = part.strip()
                    if name and name not in names:
                        names.append(name)
            if names:
                def score(name: str) -> int:
                    low = name.lower()
                    s = 0
                    if "sans" in low or "gothic" in low or "malgun" in low or "apple sd" in low:
                        s += 10
                    if "serif" in low or "unifont" in low or "wenquanyi" in low or "batang" in low:
                        s -= 10
                    if "mono" in low or "bold" in low or "light" in low or "medium" in low or "regular" in low:
                        s -= 2
                    return s
                return sorted(names, key=score, reverse=True)[0], font_dir
        except (subprocess.SubprocessError, OSError):
            pass
    for family, directory in FONT_CANDIDATES:
        if os.path.isdir(directory):
            return family, (font_dir or directory)
    return "sans-serif", font_dir


def find_font_file(explicit: str | None = None) -> str | None:
    if explicit:
        return explicit if os.path.isfile(explicit) else None
    for cand in FONT_FILE_CANDIDATES:
        if os.path.isfile(cand):
            return cand
    roots = ["/usr/share/fonts", "/usr/local/share/fonts", os.path.expanduser("~/.fonts"),
             os.path.expanduser("~/Library/Fonts"), "/Library/Fonts", "C:/Windows/Fonts",
             "/System/Library/Fonts"]
    for root in roots:
        if not os.path.isdir(root):
            continue
        for dirpath, _dirs, files in os.walk(root):
            for name in sorted(files):
                if any(pat.lower() in name.lower() for pat in FONT_FILE_PATTERNS):
                    if name.lower().endswith((".ttf", ".otf", ".ttc")):
                        return os.path.join(dirpath, name)
    return None


_font_family_cache: dict[str, str | None] = {}


def _font_family_from_file(path: str) -> str | None:
    if path in _font_family_cache:
        return _font_family_cache[path]
    result: str | None = None
    try:
        with open(path, "rb") as fh:
            data = fh.read()
        base = 0
        if data[:4] == b"ttcf":
            base = int.from_bytes(data[12:16], "big")
        num_tables = int.from_bytes(data[base + 4:base + 6], "big")
        name_off = name_len = 0
        for i in range(num_tables):
            rec = base + 12 + i * 16
            if data[rec:rec + 4] == b"name":
                name_off = int.from_bytes(data[rec + 8:rec + 12], "big")
                name_len = int.from_bytes(data[rec + 12:rec + 16], "big")
                break
        if name_off:
            table = data[name_off:name_off + name_len]
            count = int.from_bytes(table[2:4], "big")
            str_off = int.from_bytes(table[4:6], "big")
            best: tuple[int, str] | None = None
            for i in range(count):
                rec = 6 + i * 12
                platform = int.from_bytes(table[rec:rec + 2], "big")
                name_id = int.from_bytes(table[rec + 6:rec + 8], "big")
                length = int.from_bytes(table[rec + 8:rec + 10], "big")
                offset = int.from_bytes(table[rec + 10:rec + 12], "big")
                if name_id not in (1, 16):
                    continue
                raw = table[str_off + offset:str_off + offset + length]
                try:
                    text = raw.decode("utf-16-be") if platform in (0, 3) else raw.decode("latin-1")
                except UnicodeDecodeError:
                    continue
                text = text.strip("\x00").strip()
                if not text:
                    continue
                weight = (10 if name_id == 16 else 0) + (5 if platform == 3 else 0)
                if best is None or weight > best[0]:
                    best = (weight, text)
            if best:
                result = best[1]
    except (OSError, IndexError, ValueError):
        result = None
    _font_family_cache[path] = result
    return result


def _ass_color(hex_color: str, opacity: float = 1.0) -> str:
    h = _hex_color(hex_color, "#FFFFFF").lstrip("#")
    r, g, b = h[0:2], h[2:4], h[4:6]
    alpha = int(round((1.0 - max(0.0, min(1.0, opacity))) * 255))
    return f"&H{alpha:02X}{b}{g}{r}"


def _ass_escape(text: str) -> str:
    text = text.replace("\\", "\\\\")
    text = text.replace("{", "\\{").replace("}", "\\}")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return text.replace("\n", "\\N")


def build_ass(subtitles: list[dict], ow: int, oh: int, font_family: str) -> str:
    """자유 좌표 자막을 ASS 로. PlayRes = 출력 해상도, \\an5\\pos(x,y) 로 중심을 맞춘다."""
    scale = design_scale(ow, oh)
    head = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {ow}",
        f"PlayResY: {oh}",
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "YCbCr Matrix: TV.709",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, "
        "BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, "
        "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        f"Style: Default,{font_family},{round(64 * scale)},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,"
        f"-1,0,0,0,100,100,0,0,1,4,0,5,0,0,0,1",
    ]
    events: list[str] = []

    for idx, sub in enumerate(subtitles, start=1):
        boxed = sub["background"] == "box"
        border_style = 3 if boxed else 1
        size = max(1, round(sub["fontSize"] * scale * FONT_SCALE))
        outline = max(6.0, size * 0.22) if boxed else max(2.0, size * 0.06)
        outline_colour = _ass_color(sub["bgColor"], sub["bgOpacity"]) if boxed else "&H00000000"
        shadow = 0 if boxed else round(size * 0.03)
        style = f"S{idx}"
        head.append(
            f"Style: {style},{font_family},{size},{_ass_color(sub['color'])},"
            f"&H000000FF,{outline_colour},&H00000000,{-1 if sub['bold'] else 0},0,0,0,"
            f"100,100,0,0,{border_style},{outline:.1f},{shadow},5,0,0,0,1"
        )
        px = max(0, min(ow, round(sub["x"] * ow)))
        py = max(0, min(oh, round(sub["y"] * oh)))
        events.append(
            f"Dialogue: 0,{_ass_time(sub['start'])},{_ass_time(sub['end'])},{style},,0,0,0,,"
            f"{{\\an5\\pos({px},{py})}}{_ass_escape(sub['text'])}"
        )

    tail = ["", "[Events]",
            "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]
    return "\n".join(head + tail + events) + "\n"


def _ass_time(seconds: float) -> str:
    seconds = max(0.0, float(seconds))
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = seconds % 60
    return f"{h}:{m:02d}:{s:05.2f}"


# ---------------------------------------------------------------------------
# 필터 그래프
# ---------------------------------------------------------------------------

def _escape_filter_path(path: str) -> str:
    p = path.replace("\\", "/")
    p = p.replace(":", "\\:").replace("'", "\\'").replace("[", "\\[").replace("]", "\\]")
    p = p.replace(",", "\\,").replace(";", "\\;")
    return p


def _transition_groups(clips: list[dict]) -> list[list[int]]:
    groups: list[list[int]] = [[0]]
    for i in range(1, len(clips)):
        td = clips[i - 1]["transition"]["duration"] if i - 1 < len(clips) else 0.0
        if td > 0:
            groups[-1].append(i)
        else:
            groups.append([i])
    return groups


def _clip_video_filter(clip: dict, ow: int, oh: int, fps: float) -> str:
    dur = clip["duration"]
    f = clip["filter"]
    crop = compute_crop(clip["width"], clip["height"], ow, oh,
                        clip["zoom"], clip["pan_x"], clip["pan_y"])
    vf: list[str] = []
    if clip["kind"] == "image":
        vf.append("setpts=PTS-STARTPTS")
    else:
        vf.append(f"trim=start={clip['start']:.3f}:end={clip['end']:.3f}")
        vf.append(f"setpts=(PTS-STARTPTS)/{clip['speed']:.4f}")
    vf.append(f"scale={crop['dw']}:{crop['dh']}:flags=lanczos")
    vf.append("setsar=1")
    vf.append(f"crop={ow}:{oh}:{crop['cx']}:{crop['cy']}")
    if abs(f["brightness"]) > 1e-6 or abs(f["contrast"] - 1.0) > 1e-6 or abs(f["saturation"] - 1.0) > 1e-6:
        vf.append(f"eq=brightness={f['brightness']:.3f}:contrast={f['contrast']:.3f}:saturation={f['saturation']:.3f}")
    vf.append(f"fps={fps:g}")
    vf.append(f"trim=duration={dur:.4f}")
    vf.append("setpts=PTS-STARTPTS")
    vf.append("format=yuv420p")
    return ",".join(vf)


def build_command(ffmpeg: str, project: dict, out_path: str, ass_name: str | None,
                  font_dir: str | None, bgm_path: str | None = None,
                  workdir: str | None = None, keep_source_audio: bool = True) -> list[str]:
    ow = project["output"]["width"]
    oh = project["output"]["height"]
    fps = project["output"]["fps"]
    clips = project["clips"]
    total = timeline_duration(project)

    inputs: list[str] = []
    parts: list[str] = []
    next_input = 0
    video_index: list[int] = []
    audio_index: list[int] = []
    silence_indexes: list[int | None] = []

    for c in clips:
        dur = c["duration"]
        if c["kind"] == "image":
            inputs += ["-loop", "1", "-framerate", f"{fps:g}", "-t", f"{dur + 0.5:.3f}", "-i", c["path"]]
        else:
            inputs += ["-i", c["path"]]
        video_index.append(next_input)
        next_input += 1

    # 클립별 무음 소스 (소리가 없는 클립/사진)
    for c in clips:
        if c["has_audio"] and keep_source_audio:
            silence_indexes.append(None)
        else:
            inputs += ["-f", "lavfi", "-t", f"{c['duration'] + 0.3:.3f}", "-i",
                       "anullsrc=channel_layout=stereo:sample_rate=48000"]
            silence_indexes.append(next_input)
            next_input += 1

    for i, c in enumerate(clips):
        vi = video_index[i]
        parts.append(f"[{vi}:v]{_clip_video_filter(c, ow, oh, fps)}[v{i}]")
        if silence_indexes[i] is None:
            parts.append(
                f"[{vi}:a]atrim=start={c['start']:.3f}:end={c['end']:.3f},asetpts=PTS-STARTPTS,"
                f"{atempo_chain(c['speed'])},aresample=48000,"
                f"aformat=sample_fmts=fltp:channel_layouts=stereo,"
                f"volume={c['volume']:.4f},atrim=duration={c['duration']:.4f},asetpts=PTS-STARTPTS[a{i}]"
            )
        else:
            si = silence_indexes[i]
            parts.append(
                f"[{si}:a]atrim=duration={c['duration']:.4f},asetpts=PTS-STARTPTS,"
                f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0[a{i}]"
            )

    groups = _transition_groups(clips)
    group_v: list[str] = []
    group_a: list[str] = []
    for gi, group in enumerate(groups):
        cur_v, cur_a = f"v{group[0]}", f"a{group[0]}"
        acc = clips[group[0]]["duration"]
        for k in range(1, len(group)):
            idx = group[k]
            tr = clips[idx - 1]["transition"]
            td = tr["duration"]
            xname = XFADE_NAMES.get(tr["type"], "fadeblack")
            offset = max(0.0, acc - td)
            nv, na = f"vx{gi}_{k}", f"ax{gi}_{k}"
            parts.append(f"[{cur_v}][v{idx}]xfade=transition={xname}:duration={td:.3f}:offset={offset:.3f}[{nv}]")
            parts.append(f"[{cur_a}][a{idx}]acrossfade=d={td:.3f}:c1=tri:c2=tri[{na}]")
            cur_v, cur_a = nv, na
            acc = acc + clips[idx]["duration"] - td
        group_v.append(cur_v)
        group_a.append(cur_a)

    if len(groups) > 1:
        pairs = "".join(f"[{v}][{a}]" for v, a in zip(group_v, group_a))
        parts.append(f"{pairs}concat=n={len(groups)}:v=1:a=1[vcat][acat]")
        vsrc, asrc = "vcat", "acat"
    else:
        vsrc, asrc = group_v[0], group_a[0]

    vf = f"[{vsrc}]"
    if ass_name:
        sub_filter = f"ass={ass_name}"
        if font_dir:
            sub_filter += f":fontsdir={font_dir}"
        vf += f"{sub_filter},"
    vf += "format=yuv420p[vout]"
    parts.append(vf)

    parts.append(f"[{asrc}]volume=1.0[amain]")

    bgm = project["bgm"]
    if bgm_path and not bgm["muted"] and bgm["volume"] > 0:
        if bgm["loop"]:
            inputs += ["-stream_loop", "-1", "-i", bgm_path]
        else:
            inputs += ["-i", bgm_path]
        bi = next_input
        next_input += 1
        t_start = bgm["trim_start"]
        t_end = bgm["trim_end"] if bgm["trim_end"] > bgm["trim_start"] else total + t_start
        delay_ms = int(round(bgm["track_start"] * 1000))
        parts.append(
            f"[{bi}:a]atrim=start={t_start:.3f}:end={t_end:.3f},asetpts=PTS-STARTPTS,"
            f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"volume={bgm['volume']:.4f},"
            + (f"adelay=delays={delay_ms}:all=1," if delay_ms > 0 else "")
            + f"apad,atrim=duration={total:.4f}[bgm]"
        )
        parts.append("[amain][bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amixed]")
        parts.append("[amixed]alimiter=limit=0.98,aresample=48000[aout]")
    else:
        parts.append("[amain]alimiter=limit=0.98,aresample=48000[aout]")

    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-y", *inputs,
           "-filter_complex", ";".join(parts),
           "-map", "[vout]", "-map", "[aout]",
           "-c:v", "libx264", "-preset", project["output"]["preset"],
           "-crf", str(project["output"]["crf"]),
           "-profile:v", "high", "-level", "4.1",
           "-pix_fmt", "yuv420p", "-g", str(int(fps) * 2),
           "-r", f"{fps:g}", "-fps_mode", "cfr",
           "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
           "-t", f"{total:.3f}",
           "-movflags", "+faststart",
           "-progress", "pipe:1", "-nostats", "-loglevel", "error",
           out_path]
    return cmd


def parse_progress(line: str, total: float) -> float | None:
    if not line.startswith("out_time="):
        return None
    raw = line.split("=", 1)[1].strip()
    if not raw or raw.startswith("N/A") or total <= 0:
        return None
    seconds = _parse_hms(raw)
    if seconds <= 0:
        return None
    return max(0.0, min(0.999, seconds / total))


def _prepare_fonts(workdir: str, font_family: str | None, font_dir: str | None,
                   font_file: str | None) -> tuple[str, str | None]:
    def _place(path: str) -> tuple[str, str | None]:
        family = _font_family_from_file(path) or os.path.splitext(os.path.basename(path))[0]
        sub = os.path.join(workdir, "fonts")
        os.makedirs(sub, exist_ok=True)
        target = os.path.join(sub, os.path.basename(path))
        if not os.path.exists(target):
            try:
                os.link(path, target)
            except OSError:
                shutil.copy2(path, target)
        return family, "fonts"

    if font_file and os.path.isfile(font_file):
        return _place(font_file)
    if font_dir:
        return (font_family or detect_font(None, None)[0]), font_dir
    path = find_font_file()
    if path:
        return _place(path)
    return detect_font(font_family, None)


# ---------------------------------------------------------------------------
# 렌더 실행
# ---------------------------------------------------------------------------

def render(media_paths: list[str], project: dict, out_path: str | None = None,
           ffmpeg: str | None = None, font_family: str | None = None,
           font_dir: str | None = None, font_file: str | None = None,
           progress_cb=None, keep_workdir: bool = False,
           bgm: str | None = None) -> dict:
    """클립 파일들(프로젝트 클립 순서) + 프로젝트 → MP4.

    media_paths: 클립 순서대로의 파일 경로. v1(segments) 프로젝트는 1개면 된다.
    bgm: 배경음 파일 경로(선택).
    """
    ffmpeg = ffmpeg or find_ffmpeg()
    paths = [os.path.abspath(p) for p in (media_paths or []) if p]
    if not paths:
        raise RenderError("미디어 파일이 없습니다.")
    if bgm:
        bgm = os.path.abspath(bgm)

    raw_clips = project.get("clips") or []
    metas: list[dict] = []
    for i, p in enumerate(paths):
        hint = None
        if i < len(raw_clips) and isinstance(raw_clips[i], dict):
            hint = "image" if str(raw_clips[i].get("kind")) == "image" else "video"
        metas.append(probe_media(p, ffmpeg, hint))

    norm = normalize_project(project, metas, paths)
    total = timeline_duration(norm)

    if out_path is None:
        base = os.path.splitext(os.path.basename(paths[0]))[0] or "shorts"
        out_path = os.path.join(os.path.dirname(paths[0]), f"{base}_shorts.mp4")
    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)

    workdir = tempfile.mkdtemp(prefix="xynx_render_")
    ass_name = None
    family = "sans-serif"
    fontsdir_arg: str | None = None
    try:
        if norm["subtitles"]:
            family, fontsdir_arg = _prepare_fonts(workdir, font_family, font_dir, font_file)
            ass_name = "subs.ass"
            with open(os.path.join(workdir, ass_name), "w", encoding="utf-8") as fh:
                fh.write(build_ass(norm["subtitles"], norm["output"]["width"],
                                   norm["output"]["height"], family))

        cmd = build_command(ffmpeg, norm, out_path, ass_name, fontsdir_arg,
                            bgm_path=bgm if (bgm and os.path.isfile(bgm)) else None,
                            workdir=workdir)
        started = time.time()
        proc = subprocess.Popen(cmd, cwd=workdir, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, bufsize=1)
        assert proc.stdout is not None and proc.stderr is not None
        for line in proc.stdout:
            pct = parse_progress(line, total)
            if pct is not None and progress_cb:
                progress_cb(pct)
        err = proc.stderr.read()
        code = proc.wait()
        if code != 0:
            raise RenderError("ffmpeg 렌더링 실패 (exit {code})\n{err}".format(
                code=code, err=(err or "").strip()[-1800:]))
        if progress_cb:
            progress_cb(1.0)
        return {
            "ok": True,
            "out": out_path,
            "bytes": os.path.getsize(out_path),
            "aspect": norm.get("aspect", ""),
            "width": norm["output"]["width"],
            "height": norm["output"]["height"],
            "fps": norm["output"]["fps"],
            "duration": round(total, 3),
            "clips": len(norm["clips"]),
            "images": sum(1 for c in norm["clips"] if c["kind"] == "image"),
            "transitions": sum(1 for c in norm["clips"] if c["transition"]["duration"] > 0),
            "bgm": bool(bgm and os.path.isfile(bgm)),
            "subtitles": len(norm["subtitles"]),
            "font": family,
            "elapsed": round(time.time() - started, 2),
        }
    finally:
        if keep_workdir:
            print(f"[render] 작업 폴더 유지: {workdir}", file=sys.stderr)
        else:
            shutil.rmtree(workdir, ignore_errors=True)


def load_project(path_or_obj) -> dict:
    if isinstance(path_or_obj, dict):
        return path_or_obj
    with open(path_or_obj, "r", encoding="utf-8") as fh:
        return json.load(fh)


# ---------------------------------------------------------------------------
# 오디오 추출
# ---------------------------------------------------------------------------

def extract_audio(video: str, out_path: str | None = None, start: float = 0.0,
                  end: float | None = None, fmt: str = "m4a",
                  ffmpeg: str | None = None) -> dict:
    ffmpeg = ffmpeg or find_ffmpeg()
    video = os.path.abspath(video)
    probe = probe_media(video, ffmpeg, "video")
    if not probe.get("has_audio"):
        raise RenderError("원본에 오디오 트랙이 없습니다.")

    src_dur = float(probe.get("duration") or 0.0)
    begin = max(0.0, _num(start, 0.0))
    finish = src_dur if end is None else min(_num(end, src_dur), src_dur or _num(end, 0.0))
    if finish - begin < 0.05:
        raise RenderError(f"추출 구간이 올바르지 않습니다 ({begin:.2f}~{finish:.2f}초).")

    fmt = str(fmt or "m4a").lower().lstrip(".")
    if fmt not in AUDIO_FORMATS:
        fmt = "m4a"
    if out_path is None:
        base = os.path.splitext(os.path.basename(video))[0] or "audio"
        out_path = os.path.join(os.path.dirname(video), f"{base}_audio.{fmt}")
    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)

    if fmt == "mp3":
        codec = ["-c:a", "libmp3lame", "-q:a", "2"]
    elif fmt == "wav":
        codec = ["-c:a", "pcm_s16le"]
    else:
        codec = ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]

    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-y",
           "-ss", f"{begin:.3f}", "-i", video,
           "-vn", "-sn", "-dn", "-t", f"{finish - begin:.3f}",
           *codec, "-nostats", "-loglevel", "error", out_path]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0 or not os.path.isfile(out_path):
        raise RenderError("ffmpeg 오디오 추출 실패 (exit {c})\n{e}".format(
            c=proc.returncode, e=(proc.stderr or "").strip()[-1200:]))

    return {
        "ok": True,
        "out": out_path,
        "format": fmt,
        "bytes": os.path.getsize(out_path),
        "start": round(begin, 3),
        "end": round(finish, 3),
        "duration": round(finish - begin, 3),
        "source": os.path.basename(video),
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="XynxWebEditor 로컬 렌더러: project.json + 미디어 → 선택 비율 MP4")
    ap.add_argument("--clip", action="append", default=[], help="클립 미디어 경로 (순서대로 반복)")
    ap.add_argument("--video", help="v1 단일 원본 경로 (segments 호환)")
    ap.add_argument("--project", help="project.json 경로")
    ap.add_argument("--out", help="출력 MP4 경로")
    ap.add_argument("--ffmpeg", help="ffmpeg 실행 파일 경로")
    ap.add_argument("--font-family", help="자막 폰트 패밀리")
    ap.add_argument("--font-dir", help="폰트 디렉터리 (libass fontsdir)")
    ap.add_argument("--font-file", help="자막용 폰트 파일 경로")
    ap.add_argument("--crf", type=int, help="화질 (낮을수록 고화질, 기본 18)")
    ap.add_argument("--preset", help="x264 프리셋 (기본 medium)")
    ap.add_argument("--check", action="store_true", help="ffmpeg/폰트 감지")
    ap.add_argument("--bgm", help="BGM 파일 경로")
    ap.add_argument("--extract-audio", action="store_true", help="오디오만 추출")
    ap.add_argument("--audio-format", default="m4a", choices=list(AUDIO_FORMATS))
    ap.add_argument("--start", type=float, default=0.0, help="추출 시작 초")
    ap.add_argument("--end", type=float, default=None, help="추출 끝 초")
    ap.add_argument("--json", action="store_true", help="결과를 JSON 으로 출력")
    args = ap.parse_args(argv)

    try:
        ffmpeg = args.ffmpeg or find_ffmpeg()
    except RenderError as exc:
        print(f"오류: {exc}", file=sys.stderr)
        return 2

    if args.check:
        family, fdir = detect_font(args.font_family, args.font_dir)
        info = {"ok": True, "ffmpeg": ffmpeg, "version": ffmpeg_version(ffmpeg),
                "ffprobe": find_ffprobe(ffmpeg), "font_family": family,
                "font_file": find_font_file(args.font_file), "font_dir": fdir,
                "features": {"multiClip": True, "transitions": list(TRANSITION_TYPES),
                             "filters": ["eq"], "freeSubtitlePos": True, "bgm": True}}
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0

    paths = list(args.clip or [])
    if not paths and args.video:
        paths = [args.video]

    if not paths or (not args.project and not args.extract_audio):
        ap.print_help()
        return 2

    if args.extract_audio:
        try:
            result = extract_audio(paths[0], args.out, args.start, args.end,
                                   args.audio_format, ffmpeg=ffmpeg)
        except RenderError as exc:
            print(f"\n오류: {exc}", file=sys.stderr)
            return 1
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(f"완료: {result['out']}")
            print(f"  {result['format']} · {result['start']}~{result['end']}초 "
                  f"({result['duration']}초) · {result['bytes'] / 1024:.0f}KB")
        return 0

    try:
        project = load_project(args.project)
        if args.crf is not None or args.preset:
            project.setdefault("output", {})
            if args.crf is not None:
                project["output"]["crf"] = args.crf
            if args.preset:
                project["output"]["preset"] = args.preset

        def on_progress(pct: float) -> None:
            bar = int(pct * 28)
            sys.stdout.write(f"\r렌더링 중 [{'#' * bar}{'.' * (28 - bar)}] {pct * 100:5.1f}%")
            sys.stdout.flush()

        result = render(paths, project, args.out, ffmpeg=ffmpeg,
                        font_family=args.font_family, font_dir=args.font_dir,
                        font_file=args.font_file, progress_cb=on_progress,
                        bgm=args.bgm)
        sys.stdout.write("\n")
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(f"완료: {result['out']}")
            print(f"  해상도 {result['width']}x{result['height']}"
                  + (f" ({result['aspect']})" if result.get("aspect") else "")
                  + f" · {result['duration']}초 · {result['bytes'] / 1_048_576:.2f}MB · {result['elapsed']}초 소요")
            print(f"  클립 {result['clips']}개(사진 {result['images']}개) · 자막 {result['subtitles']}개"
                  f" · 폰트 {result['font']}"
                  + (f" · 전환 {result['transitions']}개" if result.get("transitions") else "")
                  + (" · BGM 믹싱" if result.get("bgm") else ""))
        return 0
    except RenderError as exc:
        print(f"\n오류: {exc}", file=sys.stderr)
        return 1
    except (OSError, json.JSONDecodeError) as exc:
        print(f"\n오류: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
