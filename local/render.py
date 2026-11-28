#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""쇼츠·릴스 편집기 - 로컬 FFmpeg 렌더러 (CLI)

project.json(편집 내역)과 원본 영상을 받아 선택한 비율의 H.264/AAC MP4를 만든다.
외부 패키지 없이 표준 라이브러리 + ffmpeg 실행 파일만 사용한다.

지원 비율 (project.json 의 aspect / outputWidth / outputHeight)
  9:16  1080×1920  (기본)
  4:5   1080×1350  (인스타 피드)
  1:1   1080×1080  (정사각)
  16:9  1920×1080  (가로)

사용 예:
  python3 render.py --video clip.mp4 --project project.json --out out.mp4
  python3 render.py --video clip.mp4 --project project.json --out out.mp4 --crf 16 --preset slow
  python3 render.py --video clip.mp4 --project project.json --out out.mp4 --bgm bgm.mp3
  python3 render.py --video clip.mp4 --extract-audio --audio-format m4a --out audio.m4a
  python3 render.py --check                     # ffmpeg/폰트 감지 결과만 출력

컷 사이 전환(트랜지션)
  project.json 의 transitions[i] = {type: none|fade|dissolve|wipeleft, duration: 초}
  효과가 있는 구간은 xfade + acrossfade 로 이어 붙이고, 없으면 concat 을 쓴다.
  트랜지션 길이만큼 두 구간이 겹치므로 결과 길이가 그만큼 짧아진다(웹과 같은 규칙).

BGM(배경음)
  bgm 파일을 추가 입력으로 받고 amix 로 원본 오디오와 섞는다. 볼륨·반복은 project.json 의 bgm.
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

OUT_W, OUT_H = 1080, 1920          # 기본 출력 해상도 (9:16)
DEFAULT_FPS = 30
DEFAULT_CRF = 18
DEFAULT_PRESET = "medium"

# 지원 비율 -> 출력 해상도. project.json 의 aspect 가 이 중 하나면 해상도를 이 값으로 맞춘다.
ASPECTS = {
    "9:16": (OUT_W, OUT_H),
    "4:5": (1080, 1350),
    "1:1": (1080, 1080),
    "16:9": (1920, 1080),
}
DEFAULT_ASPECT = "9:16"

# 컷 사이 전환 효과. 웹(web/js/state.js)과 같은 규칙·같은 기본값을 쓴다.
TRANSITION_TYPES = ("none", "fade", "dissolve", "wipeleft")
TRANSITION_MIN = 0.1
TRANSITION_MAX = 1.0
DEFAULT_TRANSITION_DURATION = 0.5
# 우리 타입 -> FFmpeg xfade 전환 이름 (fade 는 검정을 거치는 페이드)
XFADE_NAMES = {"fade": "fadeblack", "dissolve": "dissolve", "wipeleft": "wipeleft"}

# BGM 기본값 (project.json 의 bgm)
DEFAULT_BGM = {"volume": 0.35, "loop": True, "muted": False}

# 자막 세로 위치별 여백 (1080px 짧은 변 기준 px). 실제 값은 출력 비율에 맞게 비례 축소한다.
MARGIN_V = {"top": 220, "middle": 0, "bottom": 260}

# libass 의 Fontsize 단위를 브라우저 Canvas 의 px 폰트 크기에 맞추는 보정 계수.
# (같은 문자열을 78px 로 그리면 Canvas 583px / ASS 398px → 583/398 = 1.4645)
# PlayRes 와 출력 해상도가 같을 때 해상도와 무관하게 같은 비율을 유지한다.
FONT_SCALE = 1.4645

FFMPEG_CANDIDATES = [
    os.environ.get("FFMPEG_BIN", ""),
    "/opt/homebrew/bin/ffmpeg",           # macOS (Apple Silicon)
    "/usr/local/bin/ffmpeg",              # macOS (Intel) / 일반 Linux
    "/usr/bin/ffmpeg",
    "C:\\ffmpeg\\bin\\ffmpeg.exe",         # Windows 수동 설치
]

# 한글 자막용 폰트 후보: (패밀리명, 폰트 디렉터리)
FONT_CANDIDATES = [
    ("Apple SD Gothic Neo", "/System/Library/Fonts"),
    ("Malgun Gothic", "C:\\Windows\\Fonts"),
    ("Noto Sans CJK KR", "/usr/share/fonts"),
    ("Noto Sans KR", "/usr/share/fonts"),
    ("NanumGothic", "/usr/share/fonts/truetype/nanum"),
]

# 자동 탐색할 폰트 파일 (위에서부터 우선). 있으면 이 파일을 렌더 작업 폴더로 복사해
# fontsdir로 넘기므로 시스템 fontconfig 설정과 무관하게 동일한 결과가 나온다.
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
    # imageio-ffmpeg가 설치되어 있으면 그 정적 바이너리를 사용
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
    """ffprobe가 있으면 같은 디렉터리에서 찾고, 없으면 PATH에서 찾는다."""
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


def probe_video(video: str, ffmpeg: str) -> dict:
    """영상 메타데이터(width/height/duration/fps/has_audio)를 구한다.
    ffprobe가 있으면 JSON으로, 없으면 `ffmpeg -i` 출력을 파싱한다."""
    if not os.path.isfile(video):
        raise RenderError(f"원본 영상을 찾을 수 없습니다: {video}")

    ffprobe = find_ffprobe(ffmpeg)
    if ffprobe:
        cmd = [ffprobe, "-v", "error", "-print_format", "json",
               "-show_format", "-show_streams", video]
        try:
            raw = subprocess.run(cmd, capture_output=True, text=True, timeout=60).stdout
            data = json.loads(raw or "{}")
            streams = data.get("streams", [])
            v = next((s for s in streams if s.get("codec_type") == "video"), None)
            a = next((s for s in streams if s.get("codec_type") == "audio"), None)
            if v:
                fps = 0.0
                for key in ("avg_frame_rate", "r_frame_rate"):
                    r = v.get(key) or ""
                    if "/" in r:
                        num, den = r.split("/")[:2]
                        try:
                            if float(den) > 0:
                                fps = float(num) / float(den)
                                break
                        except ValueError:
                            pass
                duration = 0.0
                for src in (v.get("duration"), data.get("format", {}).get("duration")):
                    try:
                        duration = float(src)
                        break
                    except (TypeError, ValueError):
                        continue
                return {
                    "width": int(v.get("width") or 0),
                    "height": int(v.get("height") or 0),
                    "duration": round(duration, 3),
                    "fps": round(fps or DEFAULT_FPS, 3),
                    "has_audio": a is not None,
                    "rotation": _rotation_of(v),
                }
        except (subprocess.SubprocessError, ValueError, OSError):
            pass  # ffprobe 실패 시 아래 파싱으로 폴백

    # ffmpeg -i 폴백 파싱
    proc = subprocess.run([ffmpeg, "-hide_banner", "-i", video],
                          capture_output=True, text=True, timeout=60)
    text = proc.stderr or ""
    vline = next((l for l in text.splitlines() if " Video:" in l), "")
    m = re.search(r"(\d{2,5})x(\d{2,5})", vline)
    if not m:
        raise RenderError("영상 스트림을 읽지 못했습니다. 지원되는 형식인지 확인하세요.")
    dur_m = re.search(r"Duration:\s*(\d+:\d+:\d+\.?\d*)", text)
    fps_m = re.search(r"(\d+\.?\d*)\s*fps", vline)
    return {
        "width": int(m.group(1)),
        "height": int(m.group(2)),
        "duration": round(_parse_hms(dur_m.group(1)) if dur_m else 0.0, 3),
        "fps": float(fps_m.group(1)) if fps_m else float(DEFAULT_FPS),
        "has_audio": " Audio:" in text,
        "rotation": 0,
    }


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


# ---------------------------------------------------------------------------
# 프로젝트(편집 내역) 정규화
# ---------------------------------------------------------------------------

def _num(value, default: float, lo: float | None = None, hi: float | None = None) -> float:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return default
    if v != v:  # NaN
        return default
    if lo is not None and v < lo:
        v = lo
    if hi is not None and v > hi:
        v = hi
    return v


def _even(n: float) -> int:
    n = int(round(n))
    return n if n % 2 == 0 else n + 1


def aspect_by_ratio(width: int, height: int) -> str:
    """해상도가 프리셋과 같은 비율이면 그 id, 아니면 빈 문자열."""
    if width <= 0 or height <= 0:
        return ""
    r = width / height
    for key, (aw, ah) in ASPECTS.items():
        if abs(aw / ah - r) < 0.005:
            return key
    return ""


def resolve_output(project: dict) -> tuple[str, int, int]:
    """project.json 에서 (비율 id, 출력 폭, 출력 높이)를 정한다.

    - `aspect` 가 프리셋이면 그 해상도를 그대로 쓴다 (비율이 정본)
    - 없으면 `outputWidth`/`outputHeight` → `output.width`/`output.height` 순으로 읽고,
      그 해상도가 프리셋과 같은 비율이면 해당 id 를 붙인다(임의 해상도는 그대로 유지)
    - 아무 크기 정보도 없으면 9:16(1080×1920)으로 폴백한다
    """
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
    """1080px 짧은 변 기준 스케일. 자막 크기·여백을 모든 비율에서 같게 보이게 한다."""
    short = min(int(ow), int(oh))
    return short / 1080.0 if short > 0 else 1.0


def margins(ow: int, oh: int) -> dict[str, int]:
    """출력 비율에 맞춘 자막 세로 여백 (PlayRes px)."""
    s = design_scale(ow, oh)
    return {k: (0 if not v else int(round(v * s))) for k, v in MARGIN_V.items()}


def normalize_project(project: dict, meta: dict | None = None) -> dict:
    """project.json을 안전한 값으로 정규화한다. 누락 필드는 기본값을 채운다."""
    if not isinstance(project, dict):
        raise RenderError("project.json 형식이 올바르지 않습니다 (JSON 객체가 아님).")

    meta = meta or {}
    src_dur = _num((project.get("source") or {}).get("duration"),
                   _num(meta.get("duration"), 0.0), 0.0)

    out = project.get("output") or {}
    aspect, ow, oh = resolve_output(project)
    fps = _num(out.get("fps"), DEFAULT_FPS, 1, 120)
    crf = int(_num(out.get("crf"), DEFAULT_CRF, 0, 51))
    preset = str(out.get("preset") or DEFAULT_PRESET)
    if preset not in ("ultrafast", "superfast", "veryfast", "faster", "fast",
                      "medium", "slow", "slower", "veryslow"):
        preset = DEFAULT_PRESET

    crop = project.get("crop") or {}
    zoom = _num(crop.get("zoom"), 1.0, 1.0, 8.0)
    pan_x = _num(crop.get("panX"), 0.0, -1.0, 1.0)
    pan_y = _num(crop.get("panY"), 0.0, -1.0, 1.0)

    raw_segments = project.get("segments") or []
    segments: list[dict] = []
    for seg in raw_segments:
        if not isinstance(seg, dict):
            continue
        start = _num(seg.get("start"), 0.0, 0.0)
        end = _num(seg.get("end"), src_dur, 0.0)
        speed = _num(seg.get("speed"), 1.0, 0.25, 4.0)
        if src_dur:
            start = min(start, max(0.0, src_dur - 0.05))
            end = min(end, src_dur)
        if end - start < 0.05:
            continue
        segments.append({"start": round(start, 3), "end": round(end, 3),
                         "speed": round(speed, 3)})
    if not segments:
        segments = [{"start": 0.0, "end": round(src_dur, 3), "speed": 1.0}]

    # 트랜지션: 구간 사이(길이 = 구간 수 - 1) 목록. 실제 길이는 구간 길이의 절반으로 제한한다.
    raw_trs = project.get("transitions") or []
    transitions: list[dict] = []
    for i in range(len(segments) - 1):
        raw = raw_trs[i] if i < len(raw_trs) and isinstance(raw_trs[i], dict) else {}
        ttype = str(raw.get("type") or "none").strip().lower()
        if ttype not in TRANSITION_TYPES:
            ttype = "none"
        want = _num(raw.get("duration"), DEFAULT_TRANSITION_DURATION,
                    TRANSITION_MIN, TRANSITION_MAX)
        seg_a, seg_b = segments[i], segments[i + 1]
        dur_a = max(0.0, seg_a["end"] - seg_a["start"]) / max(0.001, seg_a["speed"])
        dur_b = max(0.0, seg_b["end"] - seg_b["start"]) / max(0.001, seg_b["speed"])
        limit = min(TRANSITION_MAX, dur_a * 0.5, dur_b * 0.5)
        eff = 0.0 if (ttype == "none" or limit < TRANSITION_MIN) else min(want, limit)
        transitions.append({"type": ttype, "duration": round(eff, 3)})

    audio = project.get("audio") or {}
    volume = 0.0 if audio.get("muted") else _num(audio.get("volume"), 1.0, 0.0, 3.0)

    bgm_raw = project.get("bgm") or {}
    bgm = {
        "volume": _num(bgm_raw.get("volume"), DEFAULT_BGM["volume"], 0.0, 1.0),
        "loop": bool(bgm_raw.get("loop", DEFAULT_BGM["loop"])),
        "muted": bool(bgm_raw.get("muted", False)),
        "name": str(bgm_raw.get("name") or "")[:120],
    }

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
        bg = str(s.get("background") or "box").lower()
        if bg not in ("none", "box", "outline"):
            bg = "box"
        subs.append({
            "id": str(s.get("id") or f"sub{idx + 1}"),
            "start": round(st, 3),
            "end": round(en, 3),
            "text": text,
            "position": pos,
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
        "crop": {"zoom": zoom, "panX": pan_x, "panY": pan_y},
        "segments": segments,
        "transitions": transitions,
        "audio": {"volume": volume, "muted": bool(audio.get("muted", False))},
        "bgm": bgm,
        "subtitles": subs,
        "source": {"duration": src_dur},
    }


def _hex_color(value, default: str) -> str:
    s = str(value or "").strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return s.upper()
    if re.fullmatch(r"#[0-9a-fA-F]{3}", s):
        return ("#" + "".join(c * 2 for c in s[1:])).upper()
    return default


def timeline_duration(project: dict) -> float:
    """결과 길이 = Σ 구간 길이 - Σ 트랜지션 길이 (겹치는 만큼 짧아진다)."""
    total = 0.0
    trs = project.get("transitions") or []
    for i, seg in enumerate(project["segments"]):
        total += max(0.0, seg["end"] - seg["start"]) / max(0.001, seg["speed"])
        if i > 0:
            total -= trs[i - 1]["duration"] if i - 1 < len(trs) else 0.0
    return max(0.0, total)


# ---------------------------------------------------------------------------
# 크롭 계산 (웹 프리뷰와 동일한 수식)
# ---------------------------------------------------------------------------

def compute_crop(vw: int, vh: int, ow: int, oh: int, zoom: float,
                 pan_x: float, pan_y: float) -> dict:
    """cover 방식으로 채운 뒤 zoom/pan을 적용한 그리기 사각형을 계산한다.

    반환: scaled width/height, 그리고 좌상단 crop 오프셋(cx, cy).
    웹 프리뷰(web/js/render-core.js)의 computeCrop과 같은 결과를 내야 한다.
    """
    if vw <= 0 or vh <= 0:
        raise RenderError("원본 영상 크기를 알 수 없습니다.")
    base = max(ow / vw, oh / vh)
    scale = base * zoom
    dw = _even(vw * scale)
    dh = _even(vh * scale)
    dw = max(dw, ow)
    dh = max(dh, oh)
    over_x = dw - ow
    over_y = dh - oh
    cx = _even(over_x / 2 - pan_x * over_x / 2)
    cy = _even(over_y / 2 - pan_y * over_y / 2)
    cx = int(max(0, min(cx, over_x)))
    cy = int(max(0, min(cy, over_y)))
    return {"dw": dw, "dh": dh, "cx": cx, "cy": cy}


# ---------------------------------------------------------------------------
# 자막(ASS) 파일 생성
# ---------------------------------------------------------------------------

def detect_font(font_family: str | None = None, font_dir: str | None = None) -> tuple[str, str | None]:
    """자막에 쓸 폰트 패밀리와 폰트 디렉터리를 정한다.
    시스템에 설치된 한글 폰트 중 산세리프 계열을 우선 선택한다."""
    if font_family:
        return font_family, font_dir
    file_path = find_font_file()
    if file_path:
        family = _font_family_from_file(file_path)
        if family:
            return family, font_dir or os.path.dirname(file_path)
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
    """한글을 그릴 수 있는 폰트 파일 경로를 찾는다."""
    if explicit:
        return explicit if os.path.isfile(explicit) else None
    for cand in FONT_FILE_CANDIDATES:
        if os.path.isfile(cand):
            return cand
    search_roots = ["/usr/share/fonts", "/usr/local/share/fonts",
                    os.path.expanduser("~/.fonts"),
                    os.path.expanduser("~/Library/Fonts"),
                    "/Library/Fonts", "C:/Windows/Fonts", "/System/Library/Fonts"]
    for root in search_roots:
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
    """TTF/OTF/TTC의 name 테이블에서 패밀리명을 읽는다 (표준 라이브러리만 사용)."""
    if path in _font_family_cache:
        return _font_family_cache[path]
    result: str | None = None
    try:
        with open(path, "rb") as fh:
            data = fh.read()
        base = 0
        if data[:4] == b"ttcf":  # 폰트 모음: 첫 번째 폰트 사용
            base = int.from_bytes(data[12:16], "big")
        num_tables = int.from_bytes(data[base + 4:base + 6], "big")
        name_off = name_len = 0
        for i in range(num_tables):
            rec = base + 12 + i * 16
            tag = data[rec:rec + 4]
            if tag == b"name":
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
                encoding = int.from_bytes(table[rec + 2:rec + 4], "big")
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
                # typographic family(16) > family(1), Windows(3) > Mac(1)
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
    """#RRGGBB + 불투명도 -> &HAABBGGRR (ASS는 알파 00=불투명)."""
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
    """자막 목록을 ASS 문서로 만든다 (libass가 렌더링).
    PlayRes 를 출력 해상도와 같게 두고, 글자 크기·여백은 짧은 변 기준으로 비례시켜
    웹 프리뷰(render-core.js)와 같은 비율로 보이게 한다."""
    scale = design_scale(ow, oh)
    mv = margins(ow, oh)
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
        # 기본 스타일(자막별 스타일을 쓰지 않는 도구 호환용)
        f"Style: Default,{font_family},{round(64 * scale)},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,"
        f"-1,0,0,0,100,100,0,0,1,4,0,2,70,70,{mv['bottom']},1",
    ]
    events: list[str] = []

    for idx, sub in enumerate(subtitles, start=1):
        align = {"bottom": 2, "middle": 5, "top": 8}[sub["position"]]
        boxed = sub["background"] == "box"
        border_style = 3 if boxed else 1
        # ASS Fontsize 는 Canvas px 와 단위가 달라 보정하고, 비율에 맞춰 짧은 변 기준으로 축소한다
        size = max(1, round(sub["fontSize"] * scale * FONT_SCALE))
        outline = (max(6.0, size * 0.22) if boxed
                   else max(2.0, size * 0.06))
        outline_colour = (_ass_color(sub["bgColor"], sub["bgOpacity"]) if boxed
                          else "&H00000000")
        shadow = 0 if boxed else round(size * 0.03)
        style = f"S{idx}"
        head.append(
            f"Style: {style},{font_family},{size},{_ass_color(sub['color'])},"
            f"&H000000FF,{outline_colour},&H00000000,{-1 if sub['bold'] else 0},0,0,0,"
            f"100,100,0,0,{border_style},{outline:.1f},{shadow},{align},70,70,"
            f"{mv[sub['position']]},1"
        )
        events.append(
            f"Dialogue: 0,{_ass_time(sub['start'])},{_ass_time(sub['end'])},{style},,0,0,0,,"
            f"{_ass_escape(sub['text'])}"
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
# 필터 그래프 / 렌더 실행
# ---------------------------------------------------------------------------

def _escape_filter_path(path: str) -> str:
    """filtergraph 안의 파일 경로 이스케이프."""
    p = path.replace("\\", "/") if os.name != "nt" else path.replace("\\", "/")
    p = p.replace(":", "\\:").replace("'", "\\'").replace("[", "\\[").replace("]", "\\]")
    p = p.replace(",", "\\,").replace(";", "\\;")
    return p


def _transition_groups(transitions: list[dict], count: int) -> list[list[int]]:
    """전환 효과로 이어진 구간끼리 묶는다. 효과가 없는 경계는 concat 으로 이어 붙인다."""
    groups: list[list[int]] = [[0]]
    for i in range(1, count):
        td = transitions[i - 1]["duration"] if i - 1 < len(transitions) else 0.0
        if td > 0:
            groups[-1].append(i)
        else:
            groups.append([i])
    return groups


def _segment_durations(project: dict) -> list[float]:
    return [max(0.0, s["end"] - s["start"]) / max(0.001, s["speed"])
            for s in project["segments"]]


def build_command(ffmpeg: str, video: str, project: dict, probe: dict,
                  out_path: str, ass_name: str | None,
                  font_dir: str | None, bgm_path: str | None = None) -> list[str]:
    ow = project["output"]["width"]
    oh = project["output"]["height"]
    fps = project["output"]["fps"]
    crop = compute_crop(probe["width"], probe["height"], ow, oh,
                        project["crop"]["zoom"], project["crop"]["panX"], project["crop"]["panY"])
    total = timeline_duration(project)
    durations = _segment_durations(project)
    transitions = project.get("transitions") or []

    parts: list[str] = []
    inputs: list[str] = ["-i", video]
    next_input = 1
    has_audio = bool(probe.get("has_audio"))
    silence_input = None
    if not has_audio:
        silence_input = next_input
        inputs += ["-f", "lavfi", "-t", f"{total:.3f}", "-i",
                   "anullsrc=channel_layout=stereo:sample_rate=48000"]
        next_input += 1

    bgm_input = None
    if bgm_path:
        if project["bgm"]["loop"]:
            inputs += ["-stream_loop", "-1", "-i", bgm_path]
        else:
            inputs += ["-i", bgm_path]
        bgm_input = next_input
        next_input += 1

    audio_src_index = 0 if has_audio else silence_input
    for i, seg in enumerate(project["segments"]):
        start, end, speed = seg["start"], seg["end"], seg["speed"]
        parts.append(
            f"[0:v]trim=start={start:.3f}:end={end:.3f},setpts=(PTS-STARTPTS)/{speed:.4f},"
            f"fps={fps},settb=AVTB[v{i}]")
        if has_audio:
            parts.append(
                f"[0:a]atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS,"
                f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
                f"atempo={speed:.4f}[a{i}]"
            )
        else:
            parts.append(
                f"[{silence_input}:a]atrim=start=0:end={(end - start) / speed:.3f},"
                f"asetpts=PTS-STARTPTS,"
                f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a{i}]"
            )

    # 전환으로 이어진 구간 묶음: 묶음 안은 xfade/acrossfade, 묶음 사이는 concat
    groups = _transition_groups(transitions, len(project["segments"]))
    group_v: list[str] = []
    group_a: list[str] = []
    for gi, group in enumerate(groups):
        cur_v, cur_a = f"v{group[0]}", f"a{group[0]}"
        acc = durations[group[0]]
        for k in range(1, len(group)):
            idx = group[k]
            td = transitions[idx - 1]["duration"]
            xname = XFADE_NAMES.get(transitions[idx - 1]["type"], "fadeblack")
            offset = max(0.0, acc - td)
            nv, na = f"vx{gi}_{k}", f"ax{gi}_{k}"
            parts.append(
                f"[{cur_v}][v{idx}]xfade=transition={xname}:duration={td:.3f}:offset={offset:.3f}[{nv}]")
            parts.append(f"[{cur_a}][a{idx}]acrossfade=d={td:.3f}:c1=tri:c2=tri[{na}]")
            cur_v, cur_a = nv, na
            acc = acc + durations[idx] - td
        group_v.append(cur_v)
        group_a.append(cur_a)

    if len(groups) > 1:
        pairs = "".join(f"[{v}][{a}]" for v, a in zip(group_v, group_a))
        parts.append(f"{pairs}concat=n={len(groups)}:v=1:a=1[vcat][acat]")
        vsrc, asrc = "vcat", "acat"
    else:
        vsrc, asrc = group_v[0], group_a[0]

    vf = (f"[{vsrc}]scale={crop['dw']}:{crop['dh']}:flags=lanczos,setsar=1,"
          f"crop={ow}:{oh}:{crop['cx']}:{crop['cy']}")
    if ass_name:
        sub_filter = f"subtitles={ass_name}"
        if font_dir:
            sub_filter += f":fontsdir={_escape_filter_path(font_dir)}"
        vf += f",{sub_filter}"
    vf += ",format=yuv420p[vout]"
    parts.append(vf)

    vol = project["audio"]["volume"]
    parts.append(f"[{asrc}]volume={vol:.3f}[amain]")

    # BGM 믹싱: 원본 오디오와 amix (볼륨은 각자 적용, normalize=0 으로 합산)
    bgm = project["bgm"]
    if bgm_input is not None and not bgm["muted"] and bgm["volume"] > 0:
        parts.append(
            f"[{bgm_input}:a]atrim=start=0:end={total:.3f},asetpts=PTS-STARTPTS,"
            f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"volume={bgm['volume']:.3f}[bgm]")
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
           "-movflags", "+faststart",
           "-progress", "pipe:1", "-nostats", "-loglevel", "error",
           out_path]
    return cmd


def parse_progress(line: str, total: float) -> float | None:
    """ffmpeg -progress 출력에서 진행률(0~1)을 계산한다."""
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
    """렌더 작업 폴더 안에 폰트를 준비하고 (패밀리명, fontsdir)를 돌려준다.
    fontsdir는 ffmpeg의 cwd(작업 폴더) 기준 경로다."""
    def _place(path: str) -> tuple[str, str | None]:
        family = _font_family_from_file(path) or os.path.splitext(os.path.basename(path))[0]
        sub = os.path.join(workdir, "fonts")
        os.makedirs(sub, exist_ok=True)
        target = os.path.join(sub, os.path.basename(path))
        if not os.path.exists(target):
            try:
                os.link(path, target)          # 같은 파일시스템이면 하드링크(복사 없음)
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


def render(video: str, project: dict, out_path: str | None = None,
           ffmpeg: str | None = None, font_family: str | None = None,
           font_dir: str | None = None, font_file: str | None = None,
           progress_cb=None, keep_workdir: bool = False,
           bgm: str | None = None) -> dict:
    """원본 영상 + 프로젝트를 선택한 비율(9:16·4:5·1:1·16:9)의 MP4로 렌더링한다.

    bgm: 배경음 파일 경로(선택). project['bgm'] 의 볼륨·반복 설정으로 원본 오디오와 섞는다.
    """
    ffmpeg = ffmpeg or find_ffmpeg()
    video = os.path.abspath(video)
    if bgm:
        bgm = os.path.abspath(bgm)
    probe = probe_video(video, ffmpeg)
    norm = normalize_project(project, probe)
    total = timeline_duration(norm)

    if out_path is None:
        base = os.path.splitext(os.path.basename(video))[0] or "shorts"
        out_path = os.path.join(os.path.dirname(video), f"{base}_shorts.mp4")
    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)

    workdir = tempfile.mkdtemp(prefix="shorts_render_")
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

        cmd = build_command(ffmpeg, video, norm, probe, out_path, ass_name, fontsdir_arg,
                            bgm_path=bgm if (bgm and os.path.isfile(bgm)) else None)
        started = time.time()
        proc = subprocess.Popen(cmd, cwd=workdir, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, bufsize=1)
        assert proc.stdout is not None and proc.stderr is not None
        stderr_tail: list[str] = []
        for line in proc.stdout:
            pct = parse_progress(line, total)
            if pct is not None and progress_cb:
                progress_cb(pct)
        err = proc.stderr.read()
        code = proc.wait()
        if code != 0:
            raise RenderError("ffmpeg 렌더링 실패 (exit {code})\n{err}".format(
                code=code, err=(err or "").strip()[-1500:]))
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
            "segments": len(norm["segments"]),
            "transitions": sum(1 for t in norm.get("transitions", []) if t["duration"] > 0),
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
# 오디오 추출 (음성 분리)
# ---------------------------------------------------------------------------

AUDIO_FORMATS = ("m4a", "mp3", "wav")


def extract_audio(video: str, out_path: str | None = None, start: float = 0.0,
                  end: float | None = None, fmt: str = "m4a",
                  ffmpeg: str | None = None) -> dict:
    """원본 영상에서 소리만 뽑아 오디오 파일로 저장한다.

    start/end 는 원본 시간(초) 기준 선택 구간이다. end 가 없으면 영상 끝까지.
    m4a(AAC 192k) · mp3(192k VBR) · wav(PCM 16bit) 를 지원한다.
    """
    ffmpeg = ffmpeg or find_ffmpeg()
    video = os.path.abspath(video)
    probe = probe_video(video, ffmpeg)
    if not probe.get("has_audio"):
        raise RenderError("원본 영상에 오디오 트랙이 없습니다.")

    src_dur = float(probe.get("duration") or 0.0)
    begin = max(0.0, _num(start, 0.0))
    finish = src_dur if end is None else min(_num(end, src_dur), src_dur)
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
        description="쇼츠·릴스 편집기 로컬 렌더러: project.json + 영상 -> 선택 비율 MP4 (기본 1080x1920)")
    ap.add_argument("--video", help="원본 영상 경로")
    ap.add_argument("--project", help="project.json 경로")
    ap.add_argument("--out", help="출력 MP4 경로 (기본: <원본>_shorts.mp4)")
    ap.add_argument("--ffmpeg", help="ffmpeg 실행 파일 경로")
    ap.add_argument("--font-family", help="자막 폰트 패밀리 (기본: 시스템 한글 폰트 자동)")
    ap.add_argument("--font-dir", help="폰트 디렉터리 (libass fontsdir)")
    ap.add_argument("--font-file", help="자막용 폰트 파일(.ttf/.otf/.ttc) 경로")
    ap.add_argument("--crf", type=int, help="화질(낮을수록 고화질, 기본 18)")
    ap.add_argument("--preset", help="x264 프리셋 (기본 medium)")
    ap.add_argument("--check", action="store_true", help="ffmpeg/폰트 감지만 수행")
    ap.add_argument("--bgm", help="BGM(배경음) 파일 경로 (project.json 의 bgm 설정으로 믹싱)")
    ap.add_argument("--extract-audio", action="store_true", help="오디오만 추출 (렌더 대신)")
    ap.add_argument("--audio-format", default="m4a", choices=list(AUDIO_FORMATS),
                    help="추출 오디오 포맷 (기본 m4a)")
    ap.add_argument("--start", type=float, default=0.0, help="추출 시작 초 (기본 0)")
    ap.add_argument("--end", type=float, default=None, help="추출 끝 초 (기본 영상 끝)")
    ap.add_argument("--json", action="store_true", help="결과를 JSON으로 출력")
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
                "font_file": find_font_file(args.font_file), "font_dir": fdir}
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0

    if not args.video or (not args.project and not args.extract_audio):
        ap.print_help()
        return 2

    if args.extract_audio:
        try:
            result = extract_audio(args.video, args.out, args.start, args.end,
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

        result = render(args.video, project, args.out, ffmpeg=ffmpeg,
                        font_family=args.font_family, font_dir=args.font_dir,
                        font_file=args.font_file, progress_cb=on_progress,
                        bgm=args.bgm)
        sys.stdout.write("\n")
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(f"완료: {result['out']}")
            print(f"  해상도 {result['width']}x{result['height']}" +
                  (f" ({result['aspect']})" if result.get("aspect") else "") +
                  f" · {result['duration']}초 · {result['bytes'] / 1_048_576:.2f}MB · {result['elapsed']}초 소요")
            print(f"  구간 {result['segments']}개 · 자막 {result['subtitles']}개 · 폰트 {result['font']}"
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
