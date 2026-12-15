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
import math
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

# v66 — 오디오 간 디졸브 (같은 트랙에서 이어지는 두 오디오 블록)
AUDIO_DISSOLVE_MIN = 0.1
AUDIO_DISSOLVE_MAX = 3.0
AUDIO_DISSOLVE_EPS = 0.08
TRANSITION_MIN = 0.1
TRANSITION_MAX = 1.0
DEFAULT_TRANSITION_DURATION = 0.4

# 화면 맞춤 줌(크롭) 허용 범위 — 1 미만은 화면보다 작게 축소 (web/js/state.js · render-core.js 와 같은 값)
CROP_ZOOM_MIN = 0.2
CROP_ZOOM_MAX = 4.0
XFADE_NAMES = {
    "fade": "fadeblack",
    # v61 — 디졸브는 xfade 의 'dissolve' 가 아니라 'fade'(선형 크로스페이드)로 건다.
    #  이 빌드(ffmpeg 9.x)의 dissolve 는 프레임마다 임의 패턴으로 섞여 블렛딩 비율이 들쭉날쭉했다
    #  (실측: 1.4~2.0초 구간의 빨간값이 0→38→17→…→253 로 튐). 'fade' 는 0→13→26→…→253 로
    #  선형이라 프리뷰(canvas globalAlpha=p)와 같다. "완전 겹쳐지며 넘어간다"는 뜻은 그대로다.
    "dissolve": "fade",
    "wipeleft": "wipeleft",
}

DEFAULT_BGM = {"volume": 0.35, "loop": True, "muted": False, "trackStart": 0.0,
               "trimStart": 0.0, "trimEnd": 0.0}

IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".heic", ".heif", ".tif", ".tiff")

# ---------------------------------------------------------------------------
# HEIC / HEIF
#   아이폰 기본 사진 형식. ffmpeg 은 HEIC 을 '한 프레임' 으로는 디코딩하지만
#   HEIF 디머서가 image2 옵션(-loop 1)을 모르므로 사진 입력으로는 바로 못 쓴다.
#   → 미리보기(POST /preview/heic)와 렌더 입력 준비가 같은 변환기를 쓴다.
#   변환기는 pillow-heif → macOS sips → ffmpeg 순서로 시도하고, 되는 것을 쓴다.
# ---------------------------------------------------------------------------

HEIC_EXTENSIONS = (".heic", ".heif")
HEIC_MIME = "image/jpeg"
HEIC_JPEG_QUALITY = 90
_HEIC_BRANDS = (b"heic", b"heix", b"hevc", b"heim", b"heis", b"hevm", b"hevs", b"mif1", b"msf1", b"mif2")


def is_heic_path(path: str) -> bool:
    return os.path.splitext(str(path or ""))[1].lower() in HEIC_EXTENSIONS


def heic_engines() -> list[str]:
    """지금 이 컴퓨터에서 쓸 수 있는 HEIC 변환기 목록"""
    out: list[str] = []
    try:
        import pillow_heif  # noqa: F401,WPS433
        out.append("pillow-heif")
    except Exception:  # noqa: BLE001
        pass
    if shutil.which("sips"):
        out.append("sips")
    try:
        if find_ffmpeg():
            out.append("ffmpeg")
    except Exception:  # noqa: BLE001
        pass
    return out


def _heic_with_pillow(src: str, out: str, ffmpeg: str | None = None) -> str:
    import pillow_heif  # noqa: WPS433
    from PIL import Image  # noqa: WPS433
    pillow_heif.register_heif_opener()
    with Image.open(src) as img:
        frame = img.convert("RGB") if img.mode not in ("RGB", "L") else img
        frame.save(out, "JPEG", quality=HEIC_JPEG_QUALITY, optimize=True)
    return "pillow-heif"


def _heic_with_sips(src: str, out: str, ffmpeg: str | None = None) -> str:
    exe = shutil.which("sips")
    if not exe:
        raise FileNotFoundError("sips 없음")
    proc = subprocess.run(
        [exe, "-s", "format", "jpeg", "-s", "formatOptions", str(HEIC_JPEG_QUALITY), src, "--out", out],
        capture_output=True, text=True, timeout=90)
    if proc.returncode != 0 or not os.path.isfile(out):
        raise RuntimeError((proc.stderr or proc.stdout or "sips 변환 실패").strip()[:200])
    return "sips"


def _heic_with_ffmpeg(src: str, out: str, ffmpeg: str | None = None) -> str:
    exe = ffmpeg or find_ffmpeg()
    proc = subprocess.run(
        [exe, "-hide_banner", "-loglevel", "error", "-y", "-i", src,
         "-frames:v", "1", "-q:v", "2", out],
        capture_output=True, text=True, timeout=120)
    if proc.returncode != 0 or not os.path.isfile(out):
        raise RuntimeError((proc.stderr or "ffmpeg 변환 실패").strip()[:200])
    return "ffmpeg"


def heic_to_jpeg(src: str, out: str, ffmpeg: str | None = None) -> str:
    """HEIC/HEIF 한 장을 고화질 JPEG 로 변환하고 실제로 쓴 변환기 이름을 돌려준다.
    앞의 변환기가 없거나 실패하면 다음 것으로 넘어간다(실패한 출력은 지운다)."""
    errors: list[str] = []
    for fn in (_heic_with_pillow, _heic_with_sips, _heic_with_ffmpeg):
        try:
            name = fn(src, out, ffmpeg)
            if os.path.isfile(out) and os.path.getsize(out) > 0:
                return name
            errors.append(f"{fn.__name__}: 결과 없음")
        except Exception as exc:  # noqa: BLE001 — 다음 변환기로 넘어간다
            errors.append(f"{fn.__name__}: {exc}")
            try:
                if os.path.isfile(out):
                    os.remove(out)
            except OSError:
                pass
    raise RenderError(
        "HEIC 미리보기를 만들지 못했습니다 — pillow-heif · sips · ffmpeg 모두 실패했습니다. ("
        + "; ".join(errors)[:300] + ")"
    )

# libass Fontsize -> Canvas px 보정 (같은 문자열 78px: Canvas 583 / ASS 398)
FONT_SCALE = 1.4645

FFMPEG_CANDIDATES = [
    os.environ.get("FFMPEG_BIN", ""),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
    "C:\\ffmpeg\\bin\\ffmpeg.exe",
]

BUNDLED_FONTS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts")

FONT_CANDIDATES = [
    ("Pretendard", BUNDLED_FONTS_DIR),
    ("Apple SD Gothic Neo", "/System/Library/Fonts"),
    ("Malgun Gothic", "C:\\Windows\\Fonts"),
    ("Noto Sans CJK KR", "/usr/share/fonts"),
    ("Noto Sans KR", "/usr/share/fonts"),
    ("NanumGothic", "/usr/share/fonts/truetype/nanum"),
]

FONT_FILE_CANDIDATES = [
    os.path.join(BUNDLED_FONTS_DIR, "Pretendard-Regular.otf"),
    os.path.join(BUNDLED_FONTS_DIR, "Pretendard-Regular.ttf"),
    os.path.join(BUNDLED_FONTS_DIR, "NanumGothic-Regular.ttf"),
    os.path.join(BUNDLED_FONTS_DIR, "NotoSansKR-Regular.ttf"),
    "/System/Library/Fonts/AppleSDGothicNeo.ttc",
    "/System/Library/Fonts/Supplemental/AppleGothic.ttf",
    "C:/Windows/Fonts/malgun.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJKkr-Regular.otf",
    "/usr/share/fonts/truetype/noto/NotoSansKR-Regular.ttf",
    "/usr/share/fonts/pickle-hwp/NotoSansCJKkr-Regular.otf",
    "/usr/share/fonts/truetype/nanum/NanumGothic.ttf",
]
FONT_FILE_PATTERNS = ("Pretendard", "NotoSansCJK", "NotoSansKR", "NanumGothic", "malgun.ttf",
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


_FILTERS_CACHE: dict[str, set[str]] = {}


def available_filters(ffmpeg: str) -> set[str]:
    """`ffmpeg -filters` 로 이 빌드가 실제로 가진 필터 이름을 모은다 (경로별 캐시)."""
    key = str(ffmpeg or "")
    cached = _FILTERS_CACHE.get(key)
    if cached is not None:
        return cached
    names: set[str] = set()
    try:
        proc = subprocess.run([ffmpeg, "-hide_banner", "-nostdin", "-filters"],
                              capture_output=True, text=True, timeout=30)
        for line in (proc.stdout or "").splitlines():
            parts = line.split()
            # 예) " .. ass               V->V       Render ASS subtitles ..."
            if len(parts) >= 3 and parts[1][:1] not in ("", "-") and not line.startswith("Filters:"):
                cand = parts[1]
                if re.fullmatch(r"[a-zA-Z0-9_]+", cand):
                    names.add(cand)
    except (OSError, subprocess.SubprocessError):
        names = set()
    _FILTERS_CACHE[key] = names
    return names


def subtitle_filter_support(ffmpeg: str) -> dict:
    """자막 필터(libass) 지원 여부 — ass / subtitles 를 정확히 구분해 보고한다."""
    names = available_filters(ffmpeg)
    has_ass = "ass" in names
    has_subs = "subtitles" in names
    if has_ass:
        current = "ass"
    elif has_subs:
        current = "subtitles"
    else:
        current = ""
    warning = ""
    if not current:
        warning = ("이 ffmpeg 빌드에는 libass 자막 필터(ass/subtitles)가 없습니다 — "
                   "자막이 있는 프로젝트는 렌더할 수 없습니다. libass 포함 ffmpeg 로 다시 설치하세요.")
    elif not has_ass and has_subs:
        warning = ("ass 필터가 없어 subtitles 필터로 자막을 렌더합니다 (같은 libass — 결과는 동일).")
    return {
        "assFilter": has_ass,
        "subtitlesFilter": has_subs,
        "subtitlesAss": has_ass,
        "filter": current,
        "ok": bool(current),
        "warning": warning,
    }


# ---------------------------------------------------------------- 무음 구간 감지
# FFmpeg 의 silencedetect 필터만으로 무음 구간을 찾는다 (추가 파이썬 패키지 없음).
# POST /auto-cut 이 이 함수를 쓴다 — 결과는 원본(소스) 시간 기준이다.

DEFAULT_NOISE_DB = -35.0     # 이보다 조용하면 무음 (-80 ~ 0 dB)
DEFAULT_MIN_SILENCE = 0.45   # 이 길이 이상 이어져야 무음 (초)
DEFAULT_PAD = 0.08           # 말소리 앞뒤로 남겨 둘 여유 (초)
MIN_KEEP_SEGMENT = 0.12      # 이보다 짧은 남길 조각은 버린다 (초) — 웹 편집기 최소 클립과 같은 결

_SILENCE_START_RE = re.compile(r"silence_start:\s*(-?\d+(?:\.\d+)?)")
_SILENCE_END_RE = re.compile(r"silence_end:\s*(-?\d+(?:\.\d+)?)")


def silencedetect_support(ffmpeg: str) -> dict:
    """이 ffmpeg 빌드에 silencedetect 필터가 있는지 — /health features.autoCut 용."""
    names = available_filters(ffmpeg) if ffmpeg else set()
    ok = "silencedetect" in names
    warning = ""
    if not ffmpeg:
        warning = "ffmpeg 를 찾지 못해 무음 구간 자동 컷을 쓸 수 없습니다."
    elif not ok:
        warning = ("이 ffmpeg 빌드에는 silencedetect 필터가 없습니다 — "
                   "무음 구간 자동 컷을 쓸 수 없습니다. 표준 ffmpeg 로 다시 설치하세요.")
    return {"available": ok, "engine": "ffmpeg-silencedetect", "warning": warning}


def _merge_ranges(ranges: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """겹치는 (start, end) 구간을 합친다."""
    out: list[list[float]] = []
    for s, e in sorted((float(a), float(b)) for a, b in ranges if b > a):
        if out and s <= out[-1][1] + 1e-6:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return [(a, b) for a, b in out]


def _parse_silence_log(text: str, duration: float) -> list[tuple[float, float]]:
    """silencedetect 의 stderr 로그 → [(start, end)] (초). 끝을 못 읽은 마지막 무음은 파일 끝까지."""
    silences: list[tuple[float, float]] = []
    pending: float | None = None
    for line in (text or "").splitlines():
        m = _SILENCE_START_RE.search(line)
        if m:
            try:
                pending = float(m.group(1))
            except ValueError:
                pending = None
            continue
        m = _SILENCE_END_RE.search(line)
        if m and pending is not None:
            try:
                end = float(m.group(1))
            except ValueError:
                end = duration
            silences.append((pending, end))
            pending = None
    if pending is not None:
        silences.append((pending, duration if duration > pending else pending))
    clean: list[tuple[float, float]] = []
    for s, e in silences:
        s = max(0.0, s)
        e = min(duration, e) if duration > 0 else e
        if e - s > 1e-4:
            clean.append((s, e))
    return _merge_ranges(clean)


def _complement_ranges(removed: list[tuple[float, float]], duration: float) -> list[tuple[float, float]]:
    """[0, duration] 에서 removed 를 뺀 남길 구간."""
    keep: list[tuple[float, float]] = []
    cursor = 0.0
    for s, e in removed:
        if s - cursor > 1e-6:
            keep.append((cursor, min(s, duration) if duration > 0 else s))
        cursor = max(cursor, e)
    if duration > 0 and duration - cursor > 1e-6:
        keep.append((cursor, duration))
    return keep


def detect_silence(path: str, ffmpeg: str, noise_db: float = DEFAULT_NOISE_DB,
                   min_silence: float = DEFAULT_MIN_SILENCE, pad: float = DEFAULT_PAD,
                   meta: dict | None = None, timeout: int = 600) -> dict:
    """영상/오디오에서 무음 구간을 찾아 silences · keepSegments · removedSec 를 돌려준다.

    pad 는 말소리 앞뒤로 남겨 둘 여유(초)다 — 무음 양 끝에서 pad 만큼은 잘라내지 않고 남긴다.
    오디오 트랙이 없으면 무음 0개 · 남길 구간 [0, length] 로 답한다.
    """
    if not ffmpeg:
        raise RenderError("ffmpeg 를 찾지 못해 무음 구간을 감지할 수 없습니다.")
    if not os.path.isfile(path):
        raise RenderError(f"미디어 파일을 찾을 수 없습니다: {path}")
    support = silencedetect_support(ffmpeg)
    if not support["available"]:
        raise RenderError(support["warning"])

    noise_db = max(-80.0, min(0.0, float(noise_db)))
    min_silence = max(0.05, min(10.0, float(min_silence)))
    pad = max(0.0, min(2.0, float(pad)))
    meta = meta or probe_media(path, ffmpeg)
    duration = float(meta.get("duration") or 0.0)
    result = {
        "ok": True,
        "engine": "ffmpeg-silencedetect",
        "durationSec": round(duration, 3),
        "noiseDb": noise_db,
        "minSilenceSec": min_silence,
        "padSec": pad,
        "hasAudio": bool(meta.get("has_audio")),
        "silences": [],
        "keepSegments": [],
        "removedSec": 0.0,
    }
    if not result["hasAudio"]:
        result["keepSegments"] = [{"start": 0.0, "end": round(duration, 3)}] if duration > 0 else []
        result["warning"] = "이 미디어에는 오디오 트랙이 없어 무음 구간이 없습니다."
        return result

    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-i", path,
           "-map", "0:a:0", "-vn", "-sn", "-dn",
           "-af", f"silencedetect=noise={noise_db:g}dB:d={min_silence:g}",
           "-f", "null", "-"]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise RenderError("무음 구간 감지가 시간 안에 끝나지 않았습니다 (파일이 너무 큽니까?).") from exc
    except OSError as exc:
        raise RenderError(f"ffmpeg 를 실행하지 못했습니다: {exc}") from exc
    if proc.returncode != 0 and "silence_start" not in (proc.stderr or ""):
        tail = (proc.stderr or "").strip().splitlines()[-3:]
        raise RenderError("무음 구간을 감지하지 못했습니다: " + " / ".join(tail) if tail
                          else "무음 구간을 감지하지 못했습니다.")

    silences = _parse_silence_log(proc.stderr or "", duration)
    result["silences"] = [{"start": round(s, 3), "end": round(e, 3)} for s, e in silences]

    # 양 끝 여유(pad)만큼은 남긴다 — 무음 양 끝을 pad 씩 줄여 잘라낼 구간으로 쓴다.
    removals: list[tuple[float, float]] = []
    for s, e in silences:
        rs = min(e, s + pad)
        re_ = max(rs, e - pad)
        if re_ - rs > MIN_KEEP_SEGMENT:
            removals.append((rs, re_))
    removals = _merge_ranges(removals)
    keep = _complement_ranges(removals, duration)
    keep = [(s, e) for s, e in keep if e - s >= MIN_KEEP_SEGMENT]
    result["keepSegments"] = [{"start": round(s, 3), "end": round(e, 3)} for s, e in keep]
    kept = sum(e - s for s, e in keep)
    result["removedSec"] = round(max(0.0, duration - kept), 3) if duration > 0 else 0.0
    return result


_FPS_SYNC_CACHE: dict[str, tuple[str, str]] = {}


def _fps_sync_args(ffmpeg: str) -> tuple[str, str]:
    """FFmpeg 5.1+ 는 -fps_mode cfr, 4.x 이하 구버전은 -vsync cfr 를 사용한다."""
    cached = _FPS_SYNC_CACHE.get(ffmpeg)
    if cached:
        return cached
    ver = ffmpeg_version(ffmpeg)
    m = re.search(r"ffmpeg version\s+n?(\d+)\.(\d+)", ver)
    if m and (int(m.group(1)), int(m.group(2))) < (5, 1):
        res = ("-vsync", "cfr")
    else:
        res = ("-fps_mode", "cfr")
    _FPS_SYNC_CACHE[ffmpeg] = res
    return res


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


def _color_info_from(space: str, transfer: str, primaries: str, pix_fmt: str) -> dict:
    """스트림의 색공간 정보 → HDR 여부\u00b7비트 깊이 (아이폰 HDR .MOV 대응)"""
    space = str(space or "").lower()
    transfer = str(transfer or "").lower()
    primaries = str(primaries or "").lower()
    pix = str(pix_fmt or "").lower()
    hdr = (transfer in ("arib-std-b67", "smpte2084")
           or primaries in ("bt2020",) or space in ("bt2020nc", "bt2020c"))
    depth = 10 if ("10le" in pix or "10be" in pix or "p010" in pix) else (12 if "12" in pix else 8)
    return {"space": space, "transfer": transfer, "primaries": primaries,
            "pix_fmt": pix, "hdr": hdr, "depth": depth,
            "convert": bool(hdr or depth > 8)}


def _color_info_line(vline: str) -> dict:
    """ffmpeg -i 의 스트림 한 줄에서 색 태그를 읽는다.
    ffmpeg 는 `pix_fmt(range, primaries/space/transfer, ...)` 순서로 인쇄한다.
    예) h264 (High), yuv420p10le(tv, bt2020/bt2020nc/arib-std-b67), 1080x1920"""
    m = re.search(r"([a-z0-9_]+)\(([^)]*)\)", vline or "")
    if not m:
        return _color_info_from("", "", "", "")
    pix = m.group(1)
    inside = m.group(2)
    # 괄호 안은 "range, primaries/space/transfer, flags" 형태 — '/' 가 들어 있는 조각만 본다
    seg = next((s.strip() for s in inside.split(",") if "/" in s), "")
    tags = [t.strip() for t in seg.split("/")] if seg else []
    # ffmpeg 인쇄 순서: space(행렬)/primaries/transfer
    space = tags[0] if len(tags) > 0 else ""
    primaries = tags[1] if len(tags) > 1 else ""
    transfer = tags[2] if len(tags) > 2 else ""
    return _color_info_from(space, transfer, primaries, pix)


def probe_media(path: str, ffmpeg: str, kind_hint: str | None = None) -> dict:
    """영상/사진 메타데이터(width·height·duration·fps·has_audio·색공간)를 구한다."""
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
                    "color": _color_info_from(v.get("color_space"), v.get("color_transfer"),
                                               v.get("color_primaries"), v.get("pix_fmt")),
                }
            if a:
                # 오디오 전용 파일 (BGM·자유 오디오 트랙)
                duration = 0.0
                for src in (a.get("duration"), (data.get("format") or {}).get("duration")):
                    try:
                        duration = float(src)
                        break
                    except (TypeError, ValueError):
                        continue
                return {
                    "kind": "audio", "path": path, "width": 0, "height": 0,
                    "duration": round(duration, 3), "fps": 0.0,
                    "has_audio": True, "rotation": 0,
                }
        except (subprocess.SubprocessError, ValueError, OSError):
            pass

    proc = subprocess.run([ffmpeg, "-hide_banner", "-i", path],
                          capture_output=True, text=True, timeout=60)
    text = proc.stderr or ""
    vline = next((l for l in text.splitlines() if " Video:" in l), "")
    m = re.search(r"(\d{2,5})x(\d{2,5})", vline)
    if not m:
        if " Audio:" in text:
            dur_m2 = re.search(r"Duration:\s*(\d+:\d+:\d+\.?\d*)", text)
            return {
                "kind": "audio", "path": path, "width": 0, "height": 0,
                "duration": round(_parse_hms(dur_m2.group(1)) if dur_m2 else 0.0, 3),
                "fps": 0.0, "has_audio": True, "rotation": 0,
            }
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
        "color": _color_info_line(vline),
    }


# ---------------------------------------------------------------------------
# 정규화 유틸
# ---------------------------------------------------------------------------

def normalize_rotation(raw) -> float:
    """화면 회전 각도(도) — -180 ~ +180, 시계 방향이 +. 숫자가 아니면 0 (state.js 와 같은 규칙)."""
    try:
        v = float(raw)
    except (TypeError, ValueError):
        return 0.0
    if v != v or v in (float("inf"), float("-inf")):
        return 0.0
    a = ((v + 180.0) % 360.0 + 360.0) % 360.0 - 180.0
    if abs(a + 180.0) < 1e-9:
        a = 180.0
    return round(a, 2)


def _rotate_part(deg: float, fill: str = "black") -> str:
    """FFmpeg rotate 필터 — 프레임 크기는 그대로 두고 중심을 축으로 돌린다 (웹 drawFrame 과 같은 규칙)."""
    return (f"rotate=a='{deg:.4f}*PI/180':ow=iw:oh=ih:c={fill}")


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


# ---------------------------------------------------------------------------
# HDR → SDR 색 정규화 (v61)
# 아이폰 HLG/PQ·bt2020·10bit 클립을 bt709 yuv420p 로 맞춘다. 섞어 놓으면
# 렌더 결과에서 특정 클립만 얼굴이 붉거나 채도가 터지는 문제를 막는다.
# ---------------------------------------------------------------------------
_SDR_CACHE: dict[str, str] = {}
_ACTIVE_FFMPEG = ""


def sdr_chain(ffmpeg: str | None = None) -> str:
    """이 ffmpeg 빌드에서 쓸 수 있는 HDR→SDR 체인.
    zscale+tonemap(제일 좋음) → colorspace(변환·태그만) → format(비트뎌만 낮춤) 순서로 물러난다."""
    key = str(ffmpeg or _ACTIVE_FFMPEG or "")
    if key in _SDR_CACHE:
        return _SDR_CACHE[key]
    try:
        have = available_filters(key) if key else set()
    except Exception:
        have = set()
    if {"zscale", "tonemap"} <= have:
        chain = ("zscale=t=linear:npl=100,format=gbrpf32le,"
                 "zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
                 "zscale=t=bt709:m=bt709:r=tv,format=yuv420p")
    elif "colorspace" in have:
        chain = "colorspace=all=bt709:fast=1,format=yuv420p"
    else:
        chain = "format=yuv420p"
    _SDR_CACHE[key] = chain
    return chain


def compute_crop(vw: int, vh: int, ow: int, oh: int, zoom: float,
                 pan_x: float, pan_y: float) -> dict:
    """cover 로 채운 뒤 zoom/pan 을 적용한 그리기 사각형 (웹 render-core.js 와 동일).

    · dw·dh: 원본을 확대/축소한 크기(출력 픽셀) — zoom<1 이면 화면보다 작아진다
    · ox·oy: 그 그림을 놓을 위치(출력 좌상단 기준, 음수면 화면 밖)
    · cx·cy: 확대일 때 잘라낸 기준점 · pad_x·pad_y·crop_x·crop_y: FFmpeg pad→crop 좌표
    """
    if vw <= 0 or vh <= 0:
        raise RenderError("원본 미디어 크기를 알 수 없습니다.")
    base = max(ow / vw, oh / vh)
    scale = base * max(CROP_ZOOM_MIN, min(CROP_ZOOM_MAX, float(zoom or 1.0)))
    dw = max(2, _even(vw * scale))
    dh = max(2, _even(vh * scale))
    move_x = abs(dw - ow) / 2.0
    move_y = abs(dh - oh) / 2.0
    px = max(-1.0, min(1.0, float(pan_x or 0.0)))
    py = max(-1.0, min(1.0, float(pan_y or 0.0)))
    ox = int(round((ow - dw) / 2.0 + px * move_x))
    oy = int(round((oh - dh) / 2.0 + py * move_y))
    # 확대: 그림이 화면 밖으로 나간 만큼 잘라낸다 / 축소: 화면 안 여백만큼 밀어 놓는다
    crop_x = int(max(0, min(-ox, dw - ow))) if dw > ow else 0
    crop_y = int(max(0, min(-oy, dh - oh))) if dh > oh else 0
    pad_x = int(max(0, min(ox, ow - dw))) if dw < ow else 0
    pad_y = int(max(0, min(oy, oh - dh))) if dh < oh else 0
    return {"dw": dw, "dh": dh, "ox": ox, "oy": oy, "cx": crop_x, "cy": crop_y,
            "pad_x": pad_x, "pad_y": pad_y,
            "pad_w": max(ow, dw), "pad_h": max(oh, dh)}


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


VISUAL_EFFECTS = ("none", "vignette", "blur", "glitch", "grain", "shake", "retro", "mirror")
VOICE_PRESETS = ("none", "speech", "high", "low", "robot")
SUB_ANIMS = ("none", "fade", "pop", "slideUp", "typewriter")
# v69 — 자막 글꼴 id → libass 가 찾을 글꼴 이름 (web/js/state.js SUB_FONTS 와 같다).
# pretendard 는 앱에 든 글꼴(_prepare_fonts 가 찾은 이름)을 쓴다. 나머지는 엔진 컴퓨터에 깔려 있어야 한다.
SUB_FONT_NAMES = {
    "pretendard": None,
    "serif": "Noto Serif KR",
    "round": "NanumSquareRound",
    "hand": "Nanum Pen Script",
    "mono": "D2Coding",
}
SUB_HIGHLIGHTS = ("none", "color", "box")
SUB_WORDS_MAX = 120
SFX_KINDS = ("whoosh", "pop", "click", "dingdong", "boing", "dun",
             "glitch", "sparkle", "ring", "thud", "swish", "notify")
CHROMA_DEFAULT = {"enabled": False, "color": "#00FF00", "similarity": 0.32, "blend": 0.12}
BG_MODES = ("original", "solid", "blur")
BG_DEFAULT = {"enabled": False, "mode": "blur", "color": "#101014",
              "feather": 0.35, "mask_path": ""}


def _normalize_visual(raw) -> dict:
    v = raw if isinstance(raw, dict) else {}
    effect = str(v.get("effect") or "none").lower()
    if effect not in VISUAL_EFFECTS:
        effect = "none"
    return {"effect": effect, "intensity": round(_num(v.get("intensity"), 1.0, 0.0, 2.0), 2)}


def _normalize_chroma(raw) -> dict:
    c = raw if isinstance(raw, dict) else {}
    return {
        "enabled": bool(c.get("enabled")),
        "color": _hex_color(c.get("color"), CHROMA_DEFAULT["color"]),
        "similarity": round(_num(c.get("similarity"), CHROMA_DEFAULT["similarity"], 0.01, 1.0), 3),
        "blend": round(_num(c.get("blend"), CHROMA_DEFAULT["blend"], 0.0, 1.0), 3),
    }


def _normalize_bg_remove(raw, source_path: str = "") -> dict:
    """누끼(AI 배경 제거) 설정 — 마스크 파일이 있으면 함께 기억한다.

    maskPath 가 없으면 원본 옆의 `<이름>.matte.mp4`(또는 .png)를 자동으로 찾는다.
    서버/CLI 의 ai.make_matte 가 만든 마스크가 그 자리에 놓인다.
    """
    b = raw if isinstance(raw, dict) else {}
    mode = str(b.get("mode") or "blur").lower()
    if mode not in BG_MODES:
        mode = "blur"
    mask = str(b.get("maskPath") or b.get("matte") or b.get("mask") or "").strip()
    if mask:
        mask = os.path.abspath(os.path.expanduser(mask))
    if not mask and source_path:
        base = os.path.splitext(os.path.abspath(source_path))[0]
        for cand in (base + ".matte.mp4", base + ".matte.png"):
            if os.path.isfile(cand):
                mask = cand
                break
    if mask and not os.path.isfile(mask):
        mask = ""
    return {
        "enabled": bool(b.get("enabled")),
        "mode": mode,
        "color": _hex_color(b.get("color"), BG_DEFAULT["color"]),
        "feather": round(_num(b.get("feather"), BG_DEFAULT["feather"], 0.0, 1.0), 3),
        "mask_path": mask,
    }


def _normalize_keyframes(raw, dur: float) -> list[dict]:
    if not isinstance(raw, list):
        return []
    limit = max(0.1, dur)
    out = []
    for k in raw[:24]:
        if not isinstance(k, dict):
            continue
        out.append({
            "t": round(_num(k.get("t"), 0.0, 0.0, limit), 3),
            "x": round(_num(k.get("x"), 0.0, -1.0, 1.0), 3),
            "y": round(_num(k.get("y"), 0.0, -1.0, 1.0), 3),
            "scale": round(_num(k.get("scale"), 1.0, CROP_ZOOM_MIN, CROP_ZOOM_MAX), 3),
            "opacity": round(_num(k.get("opacity"), 1.0, 0.0, 1.0), 3),
        })
    out.sort(key=lambda k: k["t"])
    return out


def keyframe_at(list_: list[dict], t: float) -> dict | None:
    """웹 state.keyframeAt 과 같은 선형 보간"""
    if not list_:
        return None
    if t <= list_[0]["t"]:
        return dict(list_[0])
    last = list_[-1]
    if t >= last["t"]:
        return dict(last)
    for i in range(1, len(list_)):
        a, b = list_[i - 1], list_[i]
        if t <= b["t"]:
            u = (t - a["t"]) / max(1e-6, b["t"] - a["t"])
            return {
                "t": t,
                "x": a["x"] + (b["x"] - a["x"]) * u,
                "y": a["y"] + (b["y"] - a["y"]) * u,
                "scale": a["scale"] + (b["scale"] - a["scale"]) * u,
                "opacity": a["opacity"] + (b["opacity"] - a["opacity"]) * u,
            }
    return dict(last)


def _piecewise_expr(points: list[tuple[float, float]], var: str = "t") -> str:
    """[(t0,v0),(t1,v1)...] → ffmpeg 식 (선형 보간, t 는 초)"""
    if not points:
        return "0"
    pts = sorted(points)
    if len(pts) == 1:
        return f"{pts[0][1]:.4f}"
    expr = f"{pts[-1][1]:.4f}"
    for i in range(len(pts) - 2, -1, -1):
        t0, v0 = pts[i]
        t1, v1 = pts[i + 1]
        span = max(1e-4, t1 - t0)
        seg = f"({v0:.4f}+({v1 - v0:.4f})*({var}-{t0:.4f})/{span:.4f})"
        expr = f"if(lt({var},{t1:.4f}),{seg},{expr})"
    return expr


DUCK_MAX_INTERVALS = 300


def normalize_ducking(raw) -> dict:
    """web/js/ducking.js normalize 와 같은 규칙. 구간은 웹이 파형으로 찾아 저장한 값을 쓴다."""
    r = raw if isinstance(raw, dict) else {}
    intervals = []
    for x in r.get("intervals") or []:
        if not isinstance(x, dict):
            continue
        a = max(0.0, _num(x.get("start"), 0.0))
        b = max(0.0, _num(x.get("end"), 0.0))
        if b - a > 0.01:
            intervals.append((round(a, 3), round(b, 3)))
    intervals.sort()
    return {
        "enabled": bool(r.get("enabled")),
        "amount": _num(r.get("amount"), 0.6, 0.0, 0.95),
        "attack": _num(r.get("attack"), 0.12, 0.02, 2.0),
        "release": _num(r.get("release"), 0.45, 0.02, 3.0),
        "intervals": intervals[:DUCK_MAX_INTERVALS],
    }


def duck_gain_at(d: dict, t: float) -> float:
    """ducking.js gainAt 과 같은 곡선 (테스트용)."""
    if not d.get("enabled") or d.get("amount", 0) <= 0:
        return 1.0
    low = 1.0 - d["amount"]
    g = 1.0
    for a, b in d["intervals"]:
        if t < a - d["attack"]:
            break
        if t < a:
            r = (t - (a - d["attack"])) / d["attack"]
        elif t <= b:
            r = 1.0
        else:
            r = 1.0 - (t - b) / d["release"]
        r = max(0.0, min(1.0, r))
        g = min(g, 1.0 - (1.0 - low) * r)
    return g


def duck_expr(d: dict, var: str = "t") -> str | None:
    """더킹 곡선 → ffmpeg volume 식. 구간은 웹에서 이미 겹치지 않게 합쳐져 있으므로 각 구간 사다리꼴의 합으로 쓴다.
    1 - amount * Σ min(clip((t-(a-at))/at,0,1), clip((b+rel-t)/rel,0,1))"""
    if not d.get("enabled") or d.get("amount", 0) <= 0 or not d.get("intervals"):
        return None
    at, rel = d["attack"], d["release"]
    terms = [f"min(clip(({var}-{a - at:.3f})/{at:.3f},0,1),clip(({b + rel:.3f}-{var})/{rel:.3f},0,1))"
             for a, b in d["intervals"]]
    return f"max(0,1-{d['amount']:.3f}*({'+'.join(terms)}))"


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
                "tl_start_raw": seg.get("tlStart"),
                "width": meta.get("width", 0), "height": meta.get("height", 0),
                "has_audio": bool(meta.get("has_audio")),
                "start": start, "end": end, "speed": _num(seg.get("speed"), 1.0, 0.25, 4.0),
                "volume": 1.0, "muted": False,
                "zoom": _num(crop.get("zoom"), 1.0, CROP_ZOOM_MIN, CROP_ZOOM_MAX),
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
            clip_path = paths[i] if i < len(paths) else meta.get("path", "")
            # v63 — 모션 카드: 원본 파일이 없다. 배경·글자를 local/motion.py 가 프레임으로 그린다.
            if str(raw.get("kind") or "") == "motion":
                dur = _num(raw.get("end"), 3.0, 0.2, 60.0) - _num(raw.get("start"), 0.0, 0.0, 60.0)
                dur = max(0.2, min(60.0, dur))
                clips.append({
                    "index": len(clips), "kind": "motion", "path": "",
                    "tl_start_raw": raw.get("tlStart"),
                    "width": ow, "height": oh, "has_audio": False,
                    "start": 0.0, "end": dur, "speed": 1.0, "source_duration": dur,
                    "volume": 0.0, "muted": True, "color": {},
                    "zoom": 1.0, "pan_x": 0.0, "pan_y": 0.0,
                    "filter": _normalize_filter(None),
                    "transition_raw": raw.get("transition"),
                    "visual": _normalize_visual(None),
                    "chroma": _normalize_chroma(None),
                    "bg_remove": _normalize_bg_remove(None, ""),
                    "fade_in": _num(raw.get("fadeIn"), 0.0, 0.0, 5.0),
                    "fade_out": _num(raw.get("fadeOut"), 0.0, 0.0, 5.0),
                    "voice": "none", "denoise": False, "reverse": False, "freeze_at": 0.0,
                    "opacity": _num(raw.get("opacity"), 1.0, 0.0, 1.0),
                    "keyframes": [],
                    "rotation": normalize_rotation(raw.get("rotation")),
                    "motion": raw.get("motion") or {},
                })
                continue
            is_image_file = os.path.splitext(clip_path)[1].lower() in IMAGE_EXT
            kind = "image" if (str(raw.get("kind") or meta.get("kind")) == "image" or is_image_file) else "video"
            if str(raw.get("kind")) == "freeze" and not is_image_file:
                kind = "freeze"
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
            # 키프레임 시간축 = 클립 길이. (예전엔 1.0초로 잘라 정규화해 1초 뒤 키프레임이
            #  모두 1초 지점으로 뭉개졌다 — 974줄에서 길이로 다시 정규화해도 이미 잘린 뒤였다)
            kf_dur = (end - start) if kind != "video" else (end - start) / max(0.001, _num(raw.get("speed"), 1.0, 0.25, 4.0))
            clips.append({
                "index": len(clips), "kind": kind,
                "tl_start_raw": raw.get("tlStart"),
                "path": clip_path,
                "width": int(meta.get("width") or raw.get("width") or 0),
                "height": int(meta.get("height") or raw.get("height") or 0),
                "has_audio": bool(meta.get("has_audio")) and kind == "video",
                "start": start, "end": end, "speed": _num(raw.get("speed"), 1.0, 0.25, 4.0),
                "source_duration": src_dur,
                "volume": _num(raw.get("volume"), 1.0, 0.0, 3.0),
                "muted": bool(raw.get("muted")),
                # v61 — HDR(HLG/PQ·bt2020·10bit) 클립을 클립별로 SDR 로 맞춘다
                "color": meta.get("color") or {},
                "zoom": _num(crop.get("zoom"), 1.0, CROP_ZOOM_MIN, CROP_ZOOM_MAX),
                "pan_x": _num(crop.get("panX"), 0.0, -1.0, 1.0),
                "pan_y": _num(crop.get("panY"), 0.0, -1.0, 1.0),
                "filter": _normalize_filter(raw.get("filter")),
                "transition_raw": raw.get("transition"),
                "visual": _normalize_visual(raw.get("visual")),
                "chroma": _normalize_chroma(raw.get("chroma")),
                "bg_remove": _normalize_bg_remove(raw.get("bgRemove") or raw.get("bg_remove"),
                                                  clip_path),
                "fade_in": _num(raw.get("fadeIn"), 0.0, 0.0, 5.0),
                "fade_out": _num(raw.get("fadeOut"), 0.0, 0.0, 5.0),
                "voice": str(raw.get("voice") or "none").lower(),
                "denoise": bool(raw.get("denoise")),
                "reverse": bool(raw.get("reverse")),
                "freeze_at": _num(raw.get("freezeAt"), start, 0.0),
                "opacity": _num(raw.get("opacity"), 1.0, 0.0, 1.0),
                "keyframes": _normalize_keyframes(raw.get("keyframes"), kf_dur),
                "rotation": normalize_rotation(raw.get("rotation")),
            })

    if not clips:
        # V1 이 비어 있어도 V2·V3 레이어 · PIP · 자유 오디오가 있으면 검정 베이스로 렌더한다
        has_track_media = False
        for t in project.get("tracks") or []:
            if not isinstance(t, dict) or str(t.get("type")) not in ("video", "audio"):
                continue
            if str(t.get("legacy") or "") in ("clips", "bgm", "sfx"):
                continue
            for it in t.get("items") or []:
                if isinstance(it, dict) and str(it.get("mediaId") or ""):
                    has_track_media = True
                    break
            if has_track_media:
                break
        if not has_track_media:
            # PIP(오버레이)만 있는 프로젝트도 검정 캔버스 위에 얹어 내보낼 수 있다
            has_track_media = any(isinstance(p, dict) and str(p.get("mediaId") or "")
                                  for p in (project.get("pips") or []))
        if not has_track_media:
            raise RenderError("렌더할 클립이 없습니다. 편집기에 미디어를 추가하세요.")

    for c in clips:
        c["duration"] = round(max(0.05, (c["end"] - c["start"]) / max(0.001, c["speed"])), 4)
        c["volume"] = round(c["volume"] * master_volume, 4)
        if not c["has_audio"]:
            c["volume"] = 0.0
        if c["kind"] in ("image", "freeze"):
            c["duration"] = round(max(0.05, c["duration"]), 4)
        c.setdefault("visual", _normalize_visual(None))
        c.setdefault("chroma", _normalize_chroma(None))
        c.setdefault("bg_remove", _normalize_bg_remove(None, c.get("path", "")))
        c.setdefault("fade_in", 0.0)
        c.setdefault("fade_out", 0.0)
        c.setdefault("voice", "none")
        if c["voice"] not in VOICE_PRESETS:
            c["voice"] = "none"
        c.setdefault("denoise", False)
        c.setdefault("reverse", False)
        c.setdefault("freeze_at", c["start"])
        c.setdefault("opacity", 1.0)
        c.setdefault("keyframes", [])
        c["keyframes"] = _normalize_keyframes(c["keyframes"], c["duration"])
        if c["kind"] == "freeze":
            c["speed"] = 1.0

    # v64 — V1 자유 배치: 각 클립의 타임라인 자리(tl_start). 예전 JSON 처럼 없으면 앞 클립 끝에 잇는다.
    #        겹치게 저장된 클립은 앞 클립 끝으로 밀어 낸다 (web/js/state.js normalizeClipLayout 과 같은 규칙).
    prev_end = 0.0
    for c in clips:
        raw_ts = c.pop("tl_start_raw", None)
        ts = _num(raw_ts, prev_end) if raw_ts is not None else prev_end
        if not math.isfinite(ts):
            ts = prev_end
        if ts < prev_end - 0.0005:
            ts = prev_end
        c["tl_start"] = round(max(0.0, ts), 4)
        prev_end = c["tl_start"] + c["duration"]

    for i, c in enumerate(clips):
        c["transition"] = _normalize_transition(
            c.pop("transition_raw", None),
            c["duration"],
            clips[i + 1]["duration"] if i + 1 < len(clips) else 0.0,
        )
    if clips:
        clips[-1]["transition"] = {"type": "none", "duration": 0.0}

    warnings: list[str] = []
    for c in clips:
        bg = c.get("bg_remove") or {}
        if bg.get("enabled") and bg.get("mode") != "original" and not bg.get("mask_path"):
            warnings.append(
                f"클립 {c['index']} 누끼: 마스크가 없어 원본 배경으로 렌더했습니다 — "
                "python3 local/ai.py --matte <영상> 또는 pip install rembg onnxruntime 후 다시 렌더하세요.")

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
        "fade_in": _num(bgm_raw.get("fadeIn"), 0.0, 0.0, 5.0),
        "fade_out": _num(bgm_raw.get("fadeOut"), 0.0, 0.0, 5.0),
    }
    if bgm["trim_end"] <= bgm["trim_start"]:
        bgm["trim_end"] = 0.0

    flags = _track_flags(project)
    v1_hidden = any(fl.get("legacy") == "clips" and fl.get("hidden") for fl in flags.values())
    s1_hidden = any(fl.get("legacy") == "subtitles" and fl.get("hidden") for fl in flags.values())

    subs: list[dict] = []
    counter = {"n": 0}

    def add_sub(raw) -> None:
        if not isinstance(raw, dict):
            return
        text = str(raw.get("text") or "").strip()
        if not text:
            return
        st = _num(raw.get("start"), 0.0, 0.0)
        en = _num(raw.get("end"), st + 2.0, 0.0)
        if en - st < 0.05:
            return
        counter["n"] += 1
        idx = counter["n"]
        pos = str(raw.get("position") or "bottom").lower()
        if pos not in ("top", "middle", "bottom"):
            pos = "bottom"
        default_y = {"top": 0.16, "middle": 0.5, "bottom": 0.82}[pos]
        bg = str(raw.get("background") or "box").lower()
        if bg not in ("none", "box", "outline"):
            bg = "box"
        # v61 — 자막 페이드 인/아웃(초). 두 값의 합이 자막 길이를 넘지 않게 비율로 줄인다.
        span = max(0.05, en - st)
        fi = min(span, _num(raw.get("fadeIn"), 0.0, 0.0, 5.0))
        fo = min(span, _num(raw.get("fadeOut"), 0.0, 0.0, 5.0))
        if fi + fo > span and fi + fo > 0:
            k = span / (fi + fo)
            fi *= k
            fo *= k
        subs.append({
            "id": str(raw.get("id") or f"sub{idx}"),
            "start": round(st, 3),
            "end": round(en, 3),
            "text": text,
            "x": _num(raw.get("x"), 0.5, 0.0, 1.0),
            "y": _num(raw.get("y"), default_y, 0.0, 1.0),
            "fontSize": int(_num(raw.get("fontSize"), 64, 16, 200)),
            "color": _hex_color(raw.get("color"), "#FFFFFF"),
            "bold": bool(raw.get("bold", True)),
            "background": bg,
            "bgColor": _hex_color(raw.get("bgColor"), "#000000"),
            "bgOpacity": _num(raw.get("bgOpacity"), 0.55, 0.0, 1.0),
            "anim": str(raw.get("anim") or "none").lower() if str(raw.get("anim") or "none").lower() in SUB_ANIMS else "none",
            "fade_in": round(fi, 3),
            "fade_out": round(fo, 3),
            # v69 — 글꼴·단어 강조. words 는 자막 시작에서 잰 초(상대 시각)다.
            "fontFamily": str(raw.get("fontFamily") or "pretendard") if str(raw.get("fontFamily") or "pretendard") in SUB_FONT_NAMES else "pretendard",
            "hl": str(raw.get("hl") or "none") if str(raw.get("hl") or "none") in SUB_HIGHLIGHTS else "none",
            "hlColor": _hex_color(raw.get("hlColor"), "#FFE14D"),
            "words": _norm_words(raw.get("words"), span),
        })

    # S1(project.subtitles) — 숨김 트랙이면 렌더에서 제외한다
    if not s1_hidden:
        for s in project.get("subtitles") or []:
            add_sub(s)
    # S2·S3… 자유 자막 트랙 — 숨김이 아닌 트랙의 자막을 모두 모은다
    for t in project.get("tracks") or []:
        if not isinstance(t, dict) or str(t.get("type")) != "subtitle":
            continue
        if str(t.get("legacy") or "") == "subtitles":
            continue
        fl = flags.get(str(t.get("id") or ""), {})
        if fl.get("hidden"):
            continue
        for s in t.get("items") or []:
            add_sub(s)

    total = timeline_duration({"clips": clips})

    # ---------- v3 자유 멀티트랙 (V2·V3… 비디오 레이어 · A2·A3… 오디오) ----------
    layers_raw: list[dict] = []
    audio_raw: list[dict] = []
    for t in project.get("tracks") or []:
        if not isinstance(t, dict):
            continue
        ttype = str(t.get("type") or "")
        legacy = str(t.get("legacy") or "")
        tid = str(t.get("id") or "")
        fl = flags.get(tid, {})
        if ttype == "video" and legacy != "clips":
            if fl.get("hidden"):
                continue
            for it in t.get("items") or []:
                if not isinstance(it, dict) or not str(it.get("mediaId") or ""):
                    continue
                dur = _raw_item_duration(it)
                start = max(0.0, _num(it.get("tlStart"), 0.0))
                total = max(total, start + dur)
                layers_raw.append({"raw": it, "tl_start": start, "duration": dur,
                                   "muted": bool(fl.get("muted")), "audible": bool(fl.get("audible", True))})
        elif ttype == "audio" and legacy not in ("bgm", "sfx"):
            for it in t.get("items") or []:
                if not isinstance(it, dict) or not str(it.get("mediaId") or ""):
                    continue
                dur = max(0.05, _num(it.get("duration"), 1.0, 0.05, 3600.0))
                start = max(0.0, _num(it.get("start"), 0.0))
                total = max(total, start + dur)
                audio_raw.append({"raw": it, "start": start, "duration": dur,
                                  "track": tid,
                                  "audible": bool(fl.get("audible", True))})

    # V1 트랙 음소거 · (오디오/비디오) 다른 트랙 솔로 → V1 클립 소리 끄기
    # (web/js/state.js videoTrackGain 과 같은 규칙 — 트랙 flags 의 audible 하나로 판단한다)
    for tid, fl in flags.items():
        if fl.get("legacy") == "clips" and not fl.get("audible", True):
            for c in clips:
                c["volume"] = 0.0

    pips: list[dict] = []
    # PIP 시작 시각을 V1 길이로 자르지 않는다 — 1초 V1 뒤에 둔 2~3초 PIP 가 1초로 앞당겨지던 문제.
    # PIP 끝(start+duration)까지 총 길이에 넣고, 그 범위 안에서만 start 를 클램프한다.
    pip_span = 0.0
    for idx, p in enumerate(project.get("pips") or []):
        if not isinstance(p, dict):
            continue
        mid = str(p.get("mediaId") or "")
        if not mid:
            continue
        dur = _num(p.get("duration"), 3.0, 0.3, 60.0)
        start = max(0.0, _num(p.get("start"), 0.0))
        pip_span = max(pip_span, start + dur)
        pips.append({
            "id": str(p.get("id") or f"pip{idx + 1}"),
            "mediaId": mid,
            "kind": "video" if str(p.get("kind")) == "video" else "image",
            "start": round(start, 3),
            "duration": round(dur, 3),
            "x": _num(p.get("x"), 0.72, -0.5, 1.5),
            "y": _num(p.get("y"), 0.28, -0.5, 1.5),
            "scale": _num(p.get("scale"), 0.3, 0.05, 1.5),
            "opacity": _num(p.get("opacity"), 1.0, 0.0, 1.0),
            "chroma": _normalize_chroma(p.get("chroma")),
            "bg_remove": _normalize_bg_remove(p.get("bgRemove") or p.get("bg_remove")),
            "keyframes": _normalize_keyframes(p.get("keyframes"), dur),
            "rotation": normalize_rotation(p.get("rotation")),
        })

    sfx: list[dict] = []
    for idx, b in enumerate(project.get("sfx") or []):
        if not isinstance(b, dict):
            continue
        kind = str(b.get("kind") or "pop").lower()
        if kind not in SFX_KINDS:
            kind = "pop"
        dur = _num(b.get("duration"), 0.5, 0.05, 4.0)
        sfx.append({
            "id": str(b.get("id") or f"sfx{idx + 1}"),
            "kind": kind,
            "start": round(max(0.0, _num(b.get("start"), 0.0)), 3),
            "duration": round(dur, 3),
            "volume": _num(b.get("volume"), 0.8, 0.0, 1.0),
            "fade_in": min(dur, _num(b.get("fadeIn"), 0.0, 0.0, 5.0)),
            "fade_out": min(dur, _num(b.get("fadeOut"), 0.0, 0.0, 5.0)),
        })

    # 표시되는 모든 트랙의 마지막 시각까지가 결과 길이다 —
    # V1 보다 뒤에 놓인 A2·V2·자막이 잘리지 않도록 총 길이를 넓힌다.
    bgm_len = max(0.0, bgm["trim_end"] - bgm["trim_start"])
    if bgm_len <= 0 and bgm["duration"] > 0:
        bgm_len = max(0.0, bgm["duration"] - bgm["trim_start"])
    if not bgm["muted"] and not bgm["loop"] and bgm_len > 0:
        total = max(total, bgm["track_start"] + bgm_len)
    total = max(total, pip_span)
    for p in pips:
        total = max(total, p["start"] + p["duration"])
    for b in sfx:
        total = max(total, b["start"] + b["duration"])
    for sub in subs:
        total = max(total, sub["end"])
    total = round(max(0.0, total), 4)

    return {
        "aspect": aspect,
        "output": {"width": ow, "height": oh, "fps": fps, "crf": crf, "preset": preset,
                   # v69 — 음량 맞추기(EBU R128 -14 LUFS, 쇼츠 플랫폼 기준)
                   "loudnorm": bool(out.get("loudnorm"))},
        "ducking": normalize_ducking(project.get("ducking")),
        "clips": clips,
        "v1_hidden": v1_hidden,
        "track_count": len(project.get("tracks") or []),
        "layers": layers_raw,
        "audio_items": audio_raw,
        "audio": {"volume": master_volume, "muted": bool(audio.get("muted"))},
        "bgm": bgm,
        "subtitles": subs,
        "pips": pips,
        "sfx": sfx,
        "total": total,
        "warnings": warnings,
    }


def _raw_item_duration(it: dict) -> float:
    """미디어 메타 없이 아이템 길이를 추정한다 (프로젝트 총 길이 계산용)."""
    if it.get("duration") is not None:
        return max(0.05, _num(it.get("duration"), 1.0))
    kind = str(it.get("kind") or "video")
    speed = _num(it.get("speed"), 1.0, 0.25, 4.0)
    start = _num(it.get("start"), 0.0)
    end = _num(it.get("end"), start + 1.0)
    if kind in ("image", "freeze"):
        return max(0.05, end - start)
    return max(0.05, (end - start) / speed)


def _norm_video_item(raw: dict, meta: dict, path: str) -> dict | None:
    """자유 비디오 트랙 아이템(V2, V3…) 하나를 렌더용 구조로 정규화한다."""
    if not isinstance(raw, dict):
        return None
    is_image_file = os.path.splitext(path)[1].lower() in IMAGE_EXT
    kind = "image" if (str(raw.get("kind") or meta.get("kind")) == "image" or is_image_file) else "video"
    if str(raw.get("kind")) == "freeze" and not is_image_file:
        kind = "freeze"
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
        return None
    crop = raw.get("crop") or {}
    speed = _num(raw.get("speed"), 1.0, 0.25, 4.0)
    duration = round(max(0.05, (end - start) / max(0.001, speed)), 4)
    if kind in ("image", "freeze"):
        duration = round(max(0.05, end - start), 4)
    tl_start = max(0.0, _num(raw.get("tlStart"), 0.0))
    return {
        "index": 0, "kind": kind, "path": path,
        "mediaId": str(raw.get("mediaId") or ""),
        "width": int(meta.get("width") or raw.get("width") or 0),
        "height": int(meta.get("height") or raw.get("height") or 0),
        "has_audio": bool(meta.get("has_audio")) and kind == "video",
        "start": start, "end": end, "speed": speed, "duration": duration,
        "volume": _num(raw.get("volume"), 1.0, 0.0, 3.0),
        "muted": bool(raw.get("muted")),
        "color": meta.get("color") or {},
        "zoom": _num(crop.get("zoom"), 1.0, CROP_ZOOM_MIN, CROP_ZOOM_MAX),
        "pan_x": _num(crop.get("panX"), 0.0, -1.0, 1.0),
        "pan_y": _num(crop.get("panY"), 0.0, -1.0, 1.0),
        "filter": _normalize_filter(raw.get("filter")),
        "visual": _normalize_visual(raw.get("visual")),
        "chroma": _normalize_chroma(raw.get("chroma")),
        "bg_remove": _normalize_bg_remove(raw.get("bgRemove") or raw.get("bg_remove"), path),
        "fade_in": _num(raw.get("fadeIn"), 0.0, 0.0, 5.0),
        "fade_out": _num(raw.get("fadeOut"), 0.0, 0.0, 5.0),
        "voice": str(raw.get("voice") or "none").lower(),
        "denoise": bool(raw.get("denoise")),
        "reverse": bool(raw.get("reverse")),
        "freeze_at": _num(raw.get("freezeAt"), start, 0.0),
        "opacity": _num(raw.get("opacity"), 1.0, 0.0, 1.0),
        "keyframes": _normalize_keyframes(raw.get("keyframes"), duration),
        "rotation": normalize_rotation(raw.get("rotation")),
        "transition": {"type": "none", "duration": 0.0},
        "tl_start": tl_start,
        "scale": _num(raw.get("scale"), 1.0, 0.05, 2.0),
        "x": _num(raw.get("x"), 0.5, -0.5, 1.5),
        "y": _num(raw.get("y"), 0.5, -0.5, 1.5),
        "track": str(raw.get("trackId") or ""),
    }


def _normalize_audio_transition(raw) -> dict:
    """오디오 블록의 다음 블록과의 디졸브 설정 (web/js/state.js normalizeAudioTransition 과 같은 규칙)."""
    t = raw if isinstance(raw, dict) else {}
    if str(t.get("type") or "") != "dissolve":
        return {"type": "none", "duration": 0.0}
    d = _num(t.get("duration"), 0.5, AUDIO_DISSOLVE_MIN, AUDIO_DISSOLVE_MAX)
    return {"type": "dissolve", "duration": round(d, 3)}


def _audio_tail_room(item: dict) -> float:
    """블록 끝 너머로 더 읽을 수 있는 원본 여유(초) — 잘라 둔 꼬리 + 원본 끝까지."""
    if item.get("loop"):
        return 0.0
    from_ = float(item.get("trim_start") or 0.0)
    trim_end = max(from_, float(item.get("trim_end") or 0.0))
    dur = float(item.get("duration") or 0.0)
    src = max(trim_end, float(item.get("src_dur") or 0.0))
    block_end = from_ + min(dur, trim_end - from_)
    return max(0.0, src - block_end)


def _audio_head_room(item: dict) -> float:
    """블록 시작 앞으로 미리 들을 수 있는 원본 여유(초) — trimStart 앞부분."""
    if item.get("loop"):
        return 0.0
    return max(0.0, float(item.get("trim_start") or 0.0))


def _audio_dissolve_pair(a: dict, b: dict) -> dict | None:
    """a → b 오디오 디졸브 기하 (web/js/state.js audioDissolvePair 와 같은 규칙)."""
    if not a or not b:
        return None
    tr = a.get("transition") or {}
    if tr.get("type") != "dissolve":
        return None
    boundary = float(a["start"]) + float(a["duration"])
    gap = float(b["start"]) - boundary
    if gap > AUDIO_DISSOLVE_EPS or gap < -AUDIO_DISSOLVE_MAX:
        return None
    over = max(0.0, -gap)
    d = min(
        max(AUDIO_DISSOLVE_MIN, min(AUDIO_DISSOLVE_MAX, float(tr.get("duration") or 0.5))),
        float(a["duration"]), float(b["duration"]),
    )
    if d < AUDIO_DISSOLVE_MIN - 1e-6:
        return None
    tail = _audio_tail_room(a)
    head = _audio_head_room(b)
    left = min(d / 2.0, over + head)
    right = min(d / 2.0, tail)
    width = left + right
    if width <= 0.02:
        return {"mode": "fade", "boundary": boundary, "d": d,
                "start": boundary - d / 2.0, "end": boundary + d / 2.0, "length": d,
                "left": 0.0, "right": 0.0}
    return {"mode": "cross", "boundary": boundary, "d": d,
            "start": boundary - left, "end": boundary + right, "length": width,
            "left": left, "right": right}


def _audio_dissolve_expr(geo: dict, role: str, offset: float) -> str:
    """volume eval=frame 식 — 프리뷰(web/js/state.js audioDissolveGain)와 같은 cos/sin 곡선.

    offset 은 이 오디오 체인의 0초가 놓이는 타임라인 시각이다 (앞머리 여유만큼 앞당겨져 있다).
    """
    out = role == "out"
    if geo["mode"] == "fade":
        half = float(geo["d"]) / 2.0
        s = geo["boundary"] - half if out else geo["boundary"]
        e = geo["boundary"] if out else geo["boundary"] + half
    else:
        s = geo["start"]
        e = geo["end"]
    length = max(1e-4, float(e) - float(s))
    a = float(s) - offset
    b = float(e) - offset
    lo, hi = (1, 0) if out else (0, 1)
    fn = "cos" if out else "sin"
    return (f"if(lt(t,{a:.4f}),{lo},if(gte(t,{b:.4f}),{hi},"
            f"{fn}((t-({a:.4f}))/{length:.4f}*PI/2)))")


def _norm_audio_item(raw: dict, meta: dict, path: str) -> dict | None:
    """자유 오디오 트랙 아이템(A2, A3…) 하나를 렌더용 구조로 정규화한다."""
    if not isinstance(raw, dict) or not str(raw.get("mediaId") or ""):
        return None
    src_dur = _num(meta.get("duration"), _num(raw.get("sourceDuration"), 0.0), 0.0)
    trim_start = max(0.0, _num(raw.get("trimStart"), 0.0))
    trim_end = _num(raw.get("trimEnd"), src_dur, 0.0)
    if src_dur > 0:
        trim_start = min(trim_start, max(0.0, src_dur - 0.05))
        trim_end = min(max(trim_end, trim_start + 0.05), src_dur)
    if trim_end <= trim_start:
        trim_end = max(trim_start + 0.05, src_dur)
    one_pass = max(0.05, trim_end - trim_start)
    duration = _num(raw.get("duration"), one_pass, 0.05, 3600.0)
    return {
        "mediaId": str(raw.get("mediaId") or ""),
        "path": path,
        "start": max(0.0, _num(raw.get("start"), 0.0)),
        "duration": round(duration, 3),
        "trim_start": round(trim_start, 3),
        "trim_end": round(trim_end, 3),
        "loop": bool(raw.get("loop")) and duration > one_pass + 0.05,
        "volume": _num(raw.get("volume"), 0.8, 0.0, 3.0),
        "muted": bool(raw.get("muted")),
        "fade_in": _num(raw.get("fadeIn"), 0.0, 0.0, 5.0),
        "fade_out": _num(raw.get("fadeOut"), 0.0, 0.0, 5.0),
        "track": str(raw.get("trackId") or ""),
        "src_dur": round(src_dur, 3),
        # v69 — 배경음 자동 줄이기 대상
        "duck": bool(raw.get("duck")),
        "speech": bool(raw.get("speech")),
        # v66 — 다음 블록과의 오디오 디졸브
        "transition": _normalize_audio_transition(raw.get("transition") or raw.get("transitionOut")),
    }


def _track_flags(project: dict) -> dict:
    """트랙별 음소거·숨김·잠금 + 솔로 상태.

    v61 — 솔로는 프리뷰(web/js/state.js soloActive·videoSoloActive·videoTrackGain)와 같은 규칙:
      · 오디오 트랙 중 하나라도 솔로 → 오디오 트랙·V1·V2… 의 소리는 솔로된 트랙만
      · 비디오 트랙 중 하나라도 솔로 → 영상 트랙(V1 포함)의 소리는 솔로된 트랙만
    """
    out: dict[str, dict] = {}
    any_audio_solo = False
    any_video_solo = False
    for t in project.get("tracks") or []:
        if not isinstance(t, dict):
            continue
        flags = {
            "type": str(t.get("type") or ""),
            "legacy": str(t.get("legacy") or ""),
            "muted": bool(t.get("muted")),
            "solo": bool(t.get("solo")),
            "hidden": bool(t.get("hidden")),
            "locked": bool(t.get("locked")),
        }
        if flags["type"] == "audio" and flags["solo"]:
            any_audio_solo = True
        if flags["type"] == "video" and flags["solo"]:
            any_video_solo = True
        out[str(t.get("id") or "")] = flags
    for flags in out.values():
        solo_ok = True
        if flags["type"] == "video":
            if any_video_solo and not flags["solo"]:
                solo_ok = False
            if any_audio_solo and not flags["solo"]:
                solo_ok = False
        elif flags["type"] == "audio":
            if any_audio_solo and not flags["solo"]:
                solo_ok = False
        flags["audible"] = (not flags["muted"]) and solo_ok
    return out


def timeline_duration(project: dict) -> float:
    """V1 길이 = 마지막 클립이 끝나는 시각.

    v62 — 전환은 클립 경계 양쪽으로 td/2 씩 '걸쳐' 놓일 뿐 길이를 줄이지 않는다.
    v64 — 클립은 각자 자리(tl_start)에 서고 사이에 빈 공간이 있을 수 있다.
          (자리가 없는 예전 JSON 은 Σ 클립 길이 — web/js/state.js timeline() 과 같은 규칙)
    """
    clips = project.get("clips") or []
    if not clips:
        return 0.0
    if any("tl_start" in c for c in clips):
        return max(0.0, max(float(c.get("tl_start") or 0.0) + float(c.get("duration") or 0.0)
                            for c in clips))
    return max(0.0, sum(float(c.get("duration") or 0.0) for c in clips))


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
    if os.path.isdir(BUNDLED_FONTS_DIR):
        bundled = sorted(
            f for f in os.listdir(BUNDLED_FONTS_DIR)
            if f.lower().endswith((".ttf", ".otf", ".ttc"))
            and os.path.isfile(os.path.join(BUNDLED_FONTS_DIR, f))
        )
        if bundled:
            regular = next((f for f in bundled if "regular" in f.lower()), bundled[0])
            return os.path.join(BUNDLED_FONTS_DIR, regular)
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


def _norm_words(raw, span: float) -> list[dict]:
    """단어 시간 목록 — web state.normalizeWords 와 같은 규칙 (자막 시작 기준 상대 초)."""
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    last = 0.0
    for w in raw:
        if not isinstance(w, dict):
            continue
        text = str(w.get("w", w.get("word", "")) or "").strip()[:40]
        if not text:
            continue
        s = min(span, max(0.0, _num(w.get("s", w.get("start")), last)))
        e = min(span, max(0.0, _num(w.get("e", w.get("end")), s + 0.2)))
        s = max(s, last)
        if e < s + 0.02:
            e = min(span, s + 0.02)
        out.append({"w": text, "s": round(s, 3), "e": round(e, 3)})
        last = s
        if len(out) >= SUB_WORDS_MAX:
            break
    return out


def subtitle_tokens(text: str) -> list[dict]:
    return [{"w": m.group(0), "a": m.start(), "b": m.end()} for m in re.finditer(r"\S+", str(text or ""))]


def word_timings(sub: dict) -> list[dict]:
    """낱말마다 강조 시간 — web state.wordTimings 와 같은 규칙.

    받아쓰기 단어 수와 공백 낱말 수가 같으면 단어 시간을, 아니면 글자 수 비율로 나눈다."""
    toks = subtitle_tokens(sub.get("text"))
    if not toks:
        return []
    st = float(sub.get("start") or 0.0)
    en = max(st + 0.05, float(sub.get("end") or st + 1.0))
    words = sub.get("words") or []
    out: list[dict] = []
    if len(words) == len(toks):
        for i, t in enumerate(toks):
            s = min(en, max(st, st + float(words[i].get("s") or 0.0)))
            nxt = min(en, max(st, st + float(words[i + 1].get("s") or 0.0))) if i + 1 < len(toks) else en
            out.append(dict(t, s=round(s, 3), e=round(max(s, nxt), 3)))
        return out
    total = sum(len(t["w"]) for t in toks) or 1
    at = st
    for i, t in enumerate(toks):
        length = (en - st) * (len(t["w"]) / total)
        s = at
        e = en if i == len(toks) - 1 else at + length
        at = e
        out.append(dict(t, s=round(s, 3), e=round(e, 3)))
    return out


def _kf_tags(keys: list[tuple[int, str]], offset_ms: int, interp) -> str:
    """시작 오프셋(ms)부터 이어지는 \\t 애니메이션 — 자막을 단어마다 나눠도 곡선이 끊기지 않게."""
    tags = interp(offset_ms)
    prev = 0
    for k in range(1, len(keys)):
        t0, t1 = keys[k - 1][0], keys[k][0]
        if t1 <= offset_ms:
            continue
        a = max(0, t0 - offset_ms)
        b = t1 - offset_ms
        tags += f"\\t({a},{b},{keys[k][1]})"
        prev = b
    del prev
    return tags


def build_ass(subtitles: list[dict], ow: int, oh: int, font_family: str) -> str:
    """자유 좌표 자막을 ASS 로. PlayRes = 출력 해상도, \\an5\\pos(x,y) 로 중심을 맞춘다.

    애니메이션은 web/render-core.js 의 subtitleAnim 과 같은 곡선을 쓴다.
      fade       → \\fad(300,240)
      pop        → 66% → 108% → 100% 스케일 + \\fad(100,0)
      slideUp    → 아래 5.5% 높이에서 올라오며 \\fad(240,200)
      typewriter → 글자 수만큼 Dialogue 를 나눠 한 자씩 나타낸다
    """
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
        fam = SUB_FONT_NAMES.get(sub.get("fontFamily") or "pretendard") or font_family
        head.append(
            f"Style: {style},{fam},{size},{_ass_color(sub['color'])},"
            f"&H000000FF,{outline_colour},&H00000000,{-1 if sub['bold'] else 0},0,0,0,"
            f"100,100,0,0,{border_style},{outline:.1f},{shadow},5,0,0,0,1"
        )
        px = max(0, min(ow, round(sub["x"] * ow)))
        py = max(0, min(oh, round(sub["y"] * oh)))
        anim = sub.get("anim") or "none"
        st, en = sub["start"], sub["end"]
        text = _ass_escape(sub["text"])

        def ev(start: float, end: float, body: str, tags: str) -> str:
            return (f"Dialogue: 0,{_ass_time(start)},{_ass_time(end)},{style},,0,0,0,,"
                    f"{{{tags}}}{body}")

        # v61 — 자막 페이드 인/아웃: 애니메이션 기본 페이드와 사용자가 정한 초를 합쳐
        # (더 긴 쪽으로) \fad(in_ms,out_ms) 하나로 건다. 웹(range-core.js)은 알파를 곱해 같은 곡선을 낸다.
        fi_ms = int(round(max(0.0, sub.get("fade_in", 0.0)) * 1000))
        fo_ms = int(round(max(0.0, sub.get("fade_out", 0.0)) * 1000))

        def fade_tags(in_ms: int, out_ms: int) -> str:
            i = max(int(in_ms), fi_ms)
            o = max(int(out_ms), fo_ms)
            return f"\\fad({i},{o})" if (i or o) else ""

        base = f"\\an5\\pos({px},{py})"
        hl = sub.get("hl") or "none"
        if hl != "none" and anim != "typewriter":
            events.extend(_highlight_events(sub, ev, px, py, oh, size, boxed, fi_ms, fo_ms))
            continue
        if anim == "fade":
            events.append(ev(st, en, text, base + fade_tags(300, 240)))
        elif anim == "pop":
            tags = (base + fade_tags(100, 0) + "\\fscx66\\fscy66"
                    "\\t(0,180,\\fscx108\\fscy108)\\t(180,320,\\fscx100\\fscy100)")
            events.append(ev(st, en, text, tags))
        elif anim == "slideUp":
            dy = round(oh * 0.055)
            tags = base + f"\\move({px},{py + dy},{px},{py},0,300)" + fade_tags(240, 200)
            events.append(ev(st, en, text, tags))
        elif anim == "typewriter":
            plain = sub["text"]
            chars = list(plain)
            per = max(0.012, min(0.055, ((en - st) * 0.55) / max(1, len(chars))))
            t = st
            k = 1
            while t < en - 0.01:
                shown = "".join(chars[:min(len(chars), k)])
                nxt = min(en, t + per)
                body = _ass_escape(shown + ("▌" if k < len(chars) else ""))
                # 글자마다 \fad 를 다시 걸면 매 글자가 깜빡인다 — 타이핑 자막은 페이드 없이
                events.append(ev(t, nxt, body, base))
                t = nxt
                k += 1
                if k > len(chars) + 1:
                    break
        else:
            events.append(ev(st, en, text, base + fade_tags(0, 0)))

    tail = ["", "[Events]",
            "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]
    return "\n".join(head + tail + events) + "\n"


def _highlight_events(sub: dict, ev, px: int, py: int, oh: int, size: int, boxed: bool,
                      fi_ms: int, fo_ms: int) -> list[str]:
    """v69 — 말하는 단어 강조. 낱말 시간 경계마다 Dialogue 를 나누고, 그 구간의 낱말만 색을 바꾼다.

    color: 낱말 글자색(\\1c)을 hlColor 로.
    box:   상자 자막이면 낱말 상자색(\\3c)을, 아니면 두꺼운 테두리(\\bord+\\3c)로 상자처럼.
    애니메이션(pop/slideUp)은 첫 조각의 시작부터 이어지도록 오프셋을 둔 \\t·\\move 로 잇고,
    페이드 인은 첫 조각, 페이드 아웃은 마지막 조각에만 건다."""
    st, en = float(sub["start"]), float(sub["end"])
    timings = word_timings(sub)
    text = sub["text"]
    cuts = sorted({round(st, 3), round(en, 3)} | {w["s"] for w in timings} | {w["e"] for w in timings})
    cuts = [c for c in cuts if st - 1e-6 <= c <= en + 1e-6]
    hl_col = _ass_color(sub.get("hlColor") or "#FFE14D")
    base_col = _ass_color(sub["color"])
    anim = sub.get("anim") or "none"
    out: list[str] = []
    pieces = [(cuts[i], cuts[i + 1]) for i in range(len(cuts) - 1) if cuts[i + 1] - cuts[i] > 0.005]
    for n, (a, b) in enumerate(pieces):
        word = None
        for w in timings:
            if w["s"] - 1e-6 <= a < w["e"] - 1e-6:
                word = w
                break
        if word is None:
            body = _ass_escape(text)
        else:
            before = _ass_escape(text[:word["a"]])
            mid = _ass_escape(text[word["a"]:word["b"]])
            after = _ass_escape(text[word["b"]:])
            if sub.get("hl") == "box":
                if boxed:
                    restore = _ass_color(sub["bgColor"], sub["bgOpacity"])
                    on, off = f"{{\\3c&H{hl_col[4:]}&\\3a&H00&}}", f"{{\\3c&H{restore[4:]}&\\3a&H{restore[2:4]}&}}"
                else:
                    bord = max(4.0, size * 0.16)
                    restore_b = max(2.0, size * 0.06)
                    on = f"{{\\3c&H{hl_col[4:]}&\\bord{bord:.1f}\\shad0}}"
                    off = f"{{\\3c&H000000&\\bord{restore_b:.1f}\\shad{round(size * 0.03)}}}"
                body = before + on + mid + off + after
            else:
                body = before + f"{{\\1c&H{hl_col[4:]}&}}" + mid + f"{{\\1c&H{base_col[4:]}&}}" + after
        off_ms = int(round((a - st) * 1000))
        tags = f"\\an5"
        if anim == "slideUp" and off_ms < 300:
            dy = round(oh * 0.055)
            cur = py + dy * (1 - off_ms / 300.0)
            tags += f"\\move({px},{round(cur)},{px},{py},0,{300 - off_ms})"
        else:
            tags += f"\\pos({px},{py})"
        if anim == "pop" and off_ms < 320:
            keys = [(0, "\\fscx66\\fscy66"), (180, "\\fscx108\\fscy108"), (320, "\\fscx100\\fscy100")]

            def pop_at(ms: int) -> str:
                if ms <= 180:
                    v = 66 + (108 - 66) * ms / 180.0
                else:
                    v = 108 + (100 - 108) * (ms - 180) / 140.0
                return f"\\fscx{v:.0f}\\fscy{v:.0f}"
            tags += _kf_tags(keys, off_ms, pop_at)
        anim_in = {"fade": 300, "pop": 100, "slideUp": 240}.get(anim, 0)
        anim_out = {"fade": 240, "slideUp": 200}.get(anim, 0)
        fin = max(anim_in, fi_ms) if n == 0 else 0
        fout = max(anim_out, fo_ms) if n == len(pieces) - 1 else 0
        if fin or fout:
            tags += f"\\fad({fin},{fout})"
        out.append(ev(a, b, body, tags))
    return out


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


def _v1_bounds(clip: dict) -> tuple[float, float, float, float]:
    """클립이 실제로 쓰는 소스 구간 (s0, s1) + 소스가 모자라 붙잡아야 하는 시간 (hold_in, hold_out).

    경계 중심 전환의 여유 핸들(pad_in/pad_out)을 포함한다. 초 단위는 모두 '결과 시간'이다.
    """
    speed = max(0.001, _num(clip.get("speed"), 1.0))
    pad_in = _num(clip.get("_pad_in"), 0.0, 0.0, 5.0)
    pad_out = _num(clip.get("_pad_out"), 0.0, 0.0, 5.0)
    start = _num(clip.get("start"), 0.0)
    end = _num(clip.get("end"), start)
    src_dur = _num(clip.get("source_duration"), 0.0)
    if clip.get("reverse"):
        return start, end, pad_in, pad_out
    s0 = start - pad_in * speed
    s1 = end + pad_out * speed
    hold_in = max(0.0, -s0) / speed
    hold_out = max(0.0, s1 - src_dur) / speed if src_dur > 0 else 0.0
    s0 = max(0.0, s0)
    if src_dur > 0:
        s1 = min(s1, src_dur)
    if s1 - s0 < 0.04:
        s1 = s0 + 0.04
    return s0, s1, hold_in, hold_out


def _v1_time_filters(clip: dict, fps: float) -> list[str]:
    """영상과 마스크의 시간축을 맞춘 뒤 전환에 부족한 프레임을 복제한다."""
    filters = [f"trim=start={_v1_src(clip, 'in'):.3f}:end={_v1_src(clip, 'out'):.3f}",
               "setpts=PTS-STARTPTS"]
    if clip.get("reverse"):
        filters.append("reverse")
    filters.append(f"setpts=(PTS-STARTPTS)/{clip['speed']:.4f}")
    _, _, head, tail = _v1_bounds(clip)
    if head > 0.001 or tail > 0.001:
        # tpad는 입력 fps로 복제 수를 계산한다. setpts 뒤에 fps를 복구하지 않으면
        # FFmpeg 7에서 전환 길이의 절반이 사라진다. hold는 출력 시간 기준이다.
        # 끝의 여유 프레임은 뒤의 trim=duration에서 정확히 잘린다.
        filters += [f"fps={fps:g}",
                    f"tpad=start_mode=clone:start_duration={head:.6f}:"
                    f"stop_mode=clone:stop_duration={tail + 0.3:.6f}"]
    return filters


def _v1_src(clip: dict, which: str) -> float:
    s0, s1, _h_in, _h_out = _v1_bounds(clip)
    return s0 if which == "in" else s1


def _v1_hold(clip: dict, which: str) -> float:
    _s0, _s1, h_in, h_out = _v1_bounds(clip)
    return h_in if which == "in" else h_out


def _identity_boundary(a: dict, b: dict) -> bool:
    """커팅한 두 클립이 화면상 '같은 그림'으로 이어지는 경계인가.

    web/js/state.js identityBoundary 와 같은 규칙 — 같은 원본·이어지는 시점·같은 속도·
    같은 색감/구도·페이드 없음. 이 경계에 전환을 넣으면 양쪽이 같은 소스 시각을 가리키므로
    섞어도 결과가 같고, 한 프레임도 튀지 않는다 (concat 으로 잇는다).
    """
    if a.get("kind") != "video" or b.get("kind") != "video":
        return False
    if a.get("reverse") or b.get("reverse"):
        return False
    if not a.get("path") or a.get("path") != b.get("path"):
        return False
    if abs(_num(a.get("speed"), 1.0) - _num(b.get("speed"), 1.0)) > 1e-6:
        return False
    if abs(_num(a.get("end"), 0.0) - _num(b.get("start"), 0.0)) > 0.05:
        return False
    for c in (a, b):
        if _num(c.get("fade_in"), 0.0) > 0.01 or _num(c.get("fade_out"), 0.0) > 0.01:
            return False
        if c.get("keyframes"):
            return False
    look = ("filter", "visual", "chroma", "bg_remove", "zoom", "pan_x", "pan_y",
            "opacity", "rotation", "muted", "volume", "voice", "denoise")
    return all(a.get(k) == b.get(k) for k in look)


def v1_gap_before(clips: list[dict], i: int) -> float:
    """i번 클립 앞의 빈 공간(초). 자리(tl_start)가 없으면 0."""
    if i <= 0 or i >= len(clips):
        return 0.0
    prev = clips[i - 1]
    cur = clips[i]
    if "tl_start" not in cur or "tl_start" not in prev:
        return 0.0
    prev_end = float(prev.get("tl_start") or 0.0) + float(prev.get("duration") or 0.0)
    return max(0.0, float(cur.get("tl_start") or 0.0) - prev_end)


def _v1_transitions(clips: list[dict]) -> tuple[list[dict], list[bool]]:
    """경계별 전환 배치 → (클립별 여유 핸들 pad_in/pad_out, 경계별 identity 여부).

    전환이 있는 경계는 앞 클립이 뒤로 td/2, 뒤 클립이 앞으로 td/2 만큼 소스를 더 쓴다.
    같은 그림이 이어지는 경계(identity)는 아무것도 섞지 않고 그대로 잇는다.
    v64 — 두 클립이 실제로 맞붙어 있을 때만 (빈 공간이 끼면 전환 없음).
    """
    pads = [{"in": 0.0, "out": 0.0} for _ in clips]
    ident = [False] * len(clips)
    for i in range(1, len(clips)):
        td = float((clips[i - 1].get("transition") or {}).get("duration") or 0.0)
        if td <= 0:
            continue
        if v1_gap_before(clips, i) > 0.01:
            continue
        if _identity_boundary(clips[i - 1], clips[i]):
            ident[i] = True
            continue
        half = td / 2.0
        pads[i - 1]["out"] = max(pads[i - 1]["out"], half)
        pads[i]["in"] = max(pads[i]["in"], half)
    return pads, ident


def _transition_groups(clips: list[dict], ident: list[bool] | None = None) -> list[list[int]]:
    """xfade 로 이어 붙일 클립 묶음. 전환이 없는 경계(또는 같은 그림이 이어지는 경계)에서 끊긴다."""
    groups: list[list[int]] = [[0]]
    for i in range(1, len(clips)):
        td = clips[i - 1]["transition"]["duration"] if i - 1 < len(clips) else 0.0
        same_shot = bool(ident[i]) if (ident and i < len(ident)) else False
        gap = v1_gap_before(clips, i)
        if td > 0 and not same_shot and gap <= 0.01:
            groups[-1].append(i)
        else:
            groups.append([i])
    return groups


def _alpha_expr(clip: dict, t0: float = 0.0) -> str:
    """클립 불투명도 식 (T = 로컬 초). 키프레임 opacity 가 있으면 보간식."""
    kfs = clip.get("keyframes") or []
    base = clip.get("opacity", 1.0)
    if not kfs:
        return f"{base:.4f}"
    var = f"(T-{t0:.4f})" if t0 > 0.0005 else "T"
    pts = [(0.0, _num(kfs[0].get("opacity"), 1.0) * base)]
    pts += [(k["t"], _num(k.get("opacity"), 1.0) * base) for k in kfs]
    pts.append((clip["duration"], _num(kfs[-1].get("opacity"), 1.0) * base))
    return _piecewise_expr(pts, var)


def _motion_exprs(clip: dict, t0: float = 0.0) -> tuple[str, str, str]:
    """키프레임 → (zoom, panx, pany) ffmpeg 식 (변수 t)

    t0 — 시간축 이돌(초). 경계 중심 전환으로 클립 앞뒤에 여유 핸들이 붙으면 필터 시간 0초가
    긴이름상 시작보다 t0 만큼 앞이므로, 키프레임을 그만큼 옮긴다.
    """
    var = f"(t-{t0:.4f})" if t0 > 0.0005 else "t"
    kfs = clip.get("keyframes") or []
    zs = [(0.0, kfs[0]["scale"])] + [(k["t"], k["scale"]) for k in kfs] + [(clip["duration"], kfs[-1]["scale"])]
    xs = [(0.0, kfs[0]["x"])] + [(k["t"], k["x"]) for k in kfs] + [(clip["duration"], kfs[-1]["x"])]
    ys = [(0.0, kfs[0]["y"])] + [(k["t"], k["y"]) for k in kfs] + [(clip["duration"], kfs[-1]["y"])]
    return _piecewise_expr(zs, var), _piecewise_expr(xs, var), _piecewise_expr(ys, var)


def _geometry_filters(clip: dict, ow: int, oh: int, t0: float = 0.0) -> tuple[list[str], dict | None]:
    """cover 크롭 + 줌/팬 (키프레임이 있으면 시간에 따라 변한다).

    반환값 = (필터 목록, overlay 정보 또는 None)
    · 정적(키프레임 없음): scale → (필요하면) pad → (필요하면) crop  (한 체인에서 끝난다)
      zoom<1 이면 낱개로 줄어 화면 가운데에 놓인다 (검은/배경 캔버스 위)
    · 키프레임 + 축소(scale<1): 프레임마다 크기가 달라져 정적 pad 를 쓸 수 없다 →
      투명 캔버스에 overlay 로 앉힌다 (좌표는 웹 render-core.js 와 같은 식)
    """
    kfs = clip.get("keyframes") or []
    if not kfs:
        crop = compute_crop(clip["width"], clip["height"], ow, oh,
                            clip["zoom"], clip["pan_x"], clip["pan_y"])
        parts = [f"scale={crop['dw']}:{crop['dh']}:flags=lanczos", "setsar=1"]
        if crop["dw"] < ow or crop["dh"] < oh:
            # 화면보다 작아진 클립 — 남는 자리는 투명(자유 트랙) 또는 검정(V1)으로 남긴다
            parts.append(f"format=rgba")
            parts.append(f"pad={crop['pad_w']}:{crop['pad_h']}:{crop['pad_x']}:{crop['pad_y']}:color=black@0")
        if crop["dw"] > ow or crop["dh"] > oh:
            parts.append(f"crop={ow}:{oh}:{crop['cx']}:{crop['cy']}")
        return parts, None

    zexpr, px, py = _motion_exprs(clip, t0)
    shrink = any(float(k.get("scale", 1.0)) < 0.999 for k in kfs)
    if shrink:
        # 크기가 프레임마다 바뀌므로 overlay 로 배치한다 — x = (ow-w)/2 + panx*abs(ow-w)/2
        parts = [
            f"scale={ow}:{oh}:force_original_aspect_ratio=increase:flags=lanczos",
            f"crop={ow}:{oh}",
            f"scale=w='{ow}*({zexpr})':h='{oh}*({zexpr})':eval=frame:flags=bicubic",
            "setsar=1",
            "format=rgba",
        ]
        return parts, {
            "x": f"({ow}-w)/2+({px})*abs({ow}-w)/2",
            "y": f"({oh}-h)/2+({py})*abs({oh}-h)/2",
        }
    return [
        f"scale={ow}:{oh}:force_original_aspect_ratio=increase:flags=lanczos",
        f"crop={ow}:{oh}",
        f"scale=w='{ow}*({zexpr})':h='{oh}*({zexpr})':eval=frame:flags=bicubic",
        "setsar=1",
        f"crop={ow}:{oh}:x='clip((in_w-{ow})/2-({px})*(in_w-{ow})/2,0,in_w-{ow})'"
        f":y='clip((in_h-{oh})/2-({py})*(in_h-{oh})/2,0,in_h-{oh})'",
    ], None


def _visual_filters(clip: dict, ow: int, oh: int) -> list[str]:
    v = clip.get("visual") or {"effect": "none", "intensity": 1.0}
    effect = v.get("effect") or "none"
    k = _num(v.get("intensity"), 1.0, 0.0, 2.0)
    if effect == "none" or k <= 0.001:
        return []
    if effect == "vignette":
        return [f"vignette=angle=PI/{max(3.2, 6.0 - 1.4 * k):.2f}"]
    if effect == "blur":
        return [f"gblur=sigma={max(0.5, 7.0 * k):.2f}"]
    if effect == "grain":
        return [f"noise=alls={int(max(2, round(20 * k)))}:allf=t+u"]
    if effect == "glitch":
        d = int(max(2, round(7 * k)))
        return [f"rgbashift=rh={-d}:bh={d}", "noise=alls=8:allf=t"]
    if effect == "shake":
        d = int(max(4, round(10 * k)))
        w = max(16, (ow // 2) * 2 - 2 * d)
        h = max(16, (oh // 2) * 2 - 2 * d)
        return [
            f"crop={w}:{h}:x='{d}+{max(1, d // 2)}*sin(t*23)':y='{d}+{max(1, d // 2)}*cos(t*19)'",
            f"scale={ow}:{oh}:flags=bicubic",
        ]
    if effect == "retro":
        return [
            "colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131",
            "eq=contrast=1.08:saturation=0.9",
            "vignette=angle=PI/4.4",
            "noise=alls=6:allf=t",
        ]
    return []


def _clip_video_stage(clip: dict, ow: int, oh: int, fps: float, pfx: str,
                      add_black, src_label: str, mask_label: str | None = None,
                      add_solid=None, rotate: bool = True) -> tuple[list[str], str]:
    """클립 하나의 비디오 체인 → (필터 문장들, 출력 라벨)

    트림/역재생/배속 → fps → 크롭·줌·팬(키프레임) → 색감 → 비주얼 이펙트
    → 거울(좌우) → 누끼(배경 분리·합성) → 크로마키 → 불투명도(검정과 합성)
    """
    stmts: list[str] = []
    parts: list[str] = []
    cur = src_label

    def flush(suffix: str) -> None:
        nonlocal cur, parts
        if not parts:
            return
        nxt = f"{pfx}{suffix}"
        stmts.append(f"[{cur}]{','.join(parts)}[{nxt}]")
        cur = nxt
        parts = []

    dur = clip["duration"]
    kind = clip["kind"]
    # v62 — 경계 중심 전환: 이 클립은 자기 앞뒤로 pad_in/pad_out 만큼 '바깥'까지 그린다.
    # 긴이름상 시작점은 시간축 pad_in 초 지점이다 → 페이드·키프레임 식은 pad_in(t0) 만큼 옮겨서 건다.
    pad_in = _num(clip.get("_pad_in"), 0.0, 0.0, 5.0)
    pad_out = _num(clip.get("_pad_out"), 0.0, 0.0, 5.0)
    t0 = pad_in
    ext_dur = dur + pad_in + pad_out
    if kind == "image":
        parts.append("setpts=PTS-STARTPTS")
    elif kind == "motion":
        # v63 — 카드 프레임이 이미 [로컬 -pad_in, 끝+pad_out] 구간을 덮는다 (자르지 않는다)
        parts.append("setpts=PTS-STARTPTS")
    elif kind == "freeze":
        at = clip.get("freeze_at", 0.0)
        parts.append(f"trim=start={at:.3f}:end={at + 0.12:.3f}")
        parts.append("setpts=PTS-STARTPTS")
        if pad_in > 0.001:
            # 정지 화면이라 앞쪽 여유는 같은 프레임을 더 붙잡는 것과 같다
            parts.append(f"tpad=start_mode=clone:start_duration={pad_in + 0.05:.3f}")
            parts.append("setpts=PTS-STARTPTS")
        parts.append(f"tpad=stop_mode=clone:stop_duration={ext_dur + 0.3:.3f}")
        parts.append(f"trim=duration={ext_dur:.4f}")
        parts.append("setpts=PTS-STARTPTS")
    else:
        parts.extend(_v1_time_filters(clip, fps))

    parts.append(f"fps={fps:g}")
    geo, geo_overlay = _geometry_filters(clip, ow, oh, t0=t0)
    parts.extend(geo)
    rot = normalize_rotation(clip.get("rotation")) if rotate else 0.0
    if abs(rot) > 0.01:
        # 화면 회전 — ow×oh 프레임의 중심 기준. 남는 모서리는 검정(아래 트랙이 비칠 자리)
        parts.append(_rotate_part(rot, "black"))
    if geo_overlay:
        # 키프레임으로 크기가 변하는 축소 클립 — 투명 캔버스 위에 원하는 위치로 앉힌다
        flush("g0")
        stmts.append(f"color=c=black@0.0:s={ow}x{oh}:r={fps:g}:d={ext_dur + 0.5:.3f},format=rgba[{pfx}gbase]")
        stmts.append(f"[{pfx}gbase][{cur}]overlay=x='{geo_overlay['x']}':y='{geo_overlay['y']}'"
                     f":eval=frame:shortest=1:format=auto[{pfx}go]")
        cur = f"{pfx}go"

    f = clip["filter"]
    if abs(f["brightness"]) > 1e-6 or abs(f["contrast"] - 1.0) > 1e-6 or abs(f["saturation"] - 1.0) > 1e-6:
        parts.append(f"eq=brightness={f['brightness']:.3f}:contrast={f['contrast']:.3f}:saturation={f['saturation']:.3f}")

    visual = (clip.get("visual") or {}).get("effect") or "none"
    parts.extend(_visual_filters(clip, ow, oh))

    if visual == "mirror":
        flush("m0")
        half = max(2, ((ow // 2) // 2) * 2)
        stmts.append(f"[{cur}]crop={half}:{oh}:0:0,split=2[{pfx}mL][{pfx}mR]")
        stmts.append(f"[{pfx}mR]hflip[{pfx}mRh]")
        stmts.append(f"[{pfx}mL][{pfx}mRh]hstack=inputs=2[{pfx}m]")
        cur = f"{pfx}m"

    parts.append(f"trim=duration={ext_dur:.4f}")
    parts.append("setpts=PTS-STARTPTS")
    # setpts 뒤에 프레임레이트가 비워진다 — xfade(전환)는 CFR 입력만 받으므로 fps 로 다시 박아 둔다
    # v61 — settb=AVTB: xfade 는 두 입력의 timebase 가 같아야 한다. 클립마다 timebase 가 달라
    #  전환 구간의 블렌딩 비율이 시간에 대해 선형으로 가지 않고 들쭉날쭉해졌다(디졸브가 '중간에 멈췄다 튐').
    parts.append(f"fps={fps:g}")
    parts.append("settb=AVTB")
    # v61 — HDR/10bit 원본은 여기서 SDR(bt709, yuv420p)로 정규화해, 같은 프로젝트에 섞인
    # SDR 클립과 색이 따로 놀지 않게 한다(아이폰 HDR .MOV 는 프리뷰와 달리 붉게 나왔다).
    color = clip.get("color") or {}
    if color.get("convert") and not clip.get("_sdr_done"):
        parts.append(sdr_chain())
    clip["_sdr_done"] = True
    flush("t")

    bg = clip.get("bg_remove") or {}
    if mask_label and bg.get("enabled") and bg.get("mode") != "original":
        # 누끼: 같은 시간축의 마스크를 알파로 합성하고, 배경은 단색 또는 블러
        if bg.get("mode") == "blur":
            sigma = max(2.0, 6.0 + 26.0 * _num(bg.get("feather"), 0.35, 0.0, 1.0))
            stmts.append(f"[{cur}]split=2[{pfx}bgs][{pfx}fgs]")
            stmts.append(f"[{pfx}bgs]gblur=sigma={sigma:.2f},eq=brightness=-0.05[{pfx}bg]")
        else:
            color = str(bg.get("color") or BG_DEFAULT["color"]).lstrip("#").upper()
            side = add_solid("0x" + color) if add_solid else add_black()
            stmts.append(f"[{cur}]null[{pfx}fgs]")
            stmts.append(f"[{side}:v]format=yuv420p[{pfx}bg]")

        mp: list[str] = []
        if kind == "image":
            mp.append("setpts=PTS-STARTPTS")
        elif kind == "freeze":
            at = clip.get("freeze_at", 0.0)
            mp += [f"trim=start={at:.3f}:end={at + 0.12:.3f}", "setpts=PTS-STARTPTS",
                   f"tpad=start_mode=clone:start_duration={pad_in + 0.05:.3f}" if pad_in > 0.001 else "null",
                   f"tpad=stop_mode=clone:stop_duration={ext_dur + 0.3:.3f}",
                   f"trim=duration={ext_dur:.4f}", "setpts=PTS-STARTPTS"]
        else:
            # 영상과 같은 구간·같은 여유 핸들로 맞춘다 (시간축을 어긋내면 누끼 경계가 흘러간다)
            mp.extend(_v1_time_filters(clip, fps))
        mp.append(f"fps={fps:g}")
        mover = None
        if clip.get("width") and clip.get("height"):
            mp.append(f"scale={clip['width']}:{clip['height']}:flags=bilinear")
            mgeo, mover = _geometry_filters(clip, ow, oh, t0=t0)
            mp.extend(mgeo)
        else:
            mp.append(f"scale={ow}:{oh}:flags=bilinear")
        if mover:
            # 마스크도 영상과 똑같이 축소·배치한다 (투명 자리는 가린 곳 = 검정)
            mp += ["format=gray", f"trim=duration={ext_dur:.4f}", "setpts=PTS-STARTPTS"]
            stmts.append(f"[{mask_label}]{','.join(mp)}[{pfx}maskraw]")
            stmts.append(f"color=c=black:s={ow}x{oh}:r={fps:g}:d={ext_dur + 0.5:.3f}[{pfx}mb]")
            stmts.append(f"[{pfx}mb][{pfx}maskraw]overlay=x='{mover['x']}':y='{mover['y']}'"
                         f":eval=frame:shortest=1:format=auto,format=gray[{pfx}mask]")
        else:
            mp += ["format=gray", f"trim=duration={ext_dur:.4f}", "setpts=PTS-STARTPTS"]
            stmts.append(f"[{mask_label}]{','.join(mp)}[{pfx}mask]")
        stmts.append(f"[{pfx}fgs]format=rgba[{pfx}fgr]")
        stmts.append(f"[{pfx}fgr][{pfx}mask]alphamerge[{pfx}fgm]")
        stmts.append(f"[{pfx}bg][{pfx}fgm]overlay=0:0:shortest=1:format=auto,format=yuv420p[{pfx}bgc]")
        cur = f"{pfx}bgc"

    # 화면 페이드 인/아웃 — 오디오 afade 와 같은 곡선. 누끼 합성 뒤에 걸어 배경까지 함께 어두워진다
    fi = _num(clip.get("fade_in"), 0.0, 0.0, 5.0)
    fo = _num(clip.get("fade_out"), 0.0, 0.0, 5.0)
    if fi > 0.02:
        parts.append(f"fade=t=in:st={t0:.3f}:d={min(fi, dur):.3f}:color=black")
    if fo > 0.02:
        parts.append(f"fade=t=out:st={max(0.0, t0 + dur - min(fo, dur)):.4f}:d={min(fo, dur):.3f}:color=black")
    if fi > 0.02 or fo > 0.02:
        flush("fd")

    chroma = clip.get("chroma") or {}
    alpha = _alpha_expr(clip, t0)
    const_alpha = (not clip.get("keyframes")) and clip.get("opacity", 1.0) < 0.999

    if chroma.get("enabled"):
        color = str(chroma.get("color") or "#00FF00").lstrip("#").upper()
        parts.append(f"chromakey=color=0x{color}:similarity={chroma['similarity']:.3f}:blend={chroma['blend']:.3f}")
        parts.append("format=rgba")
        if const_alpha:
            parts.append(f"colorchannelmixer=aa={clip.get('opacity', 1.0):.3f}")
        flush("k")
        bi = add_black()
        stmts.append(f"[{bi}:v][{pfx}k]overlay=0:0:shortest=1:format=auto[{pfx}ko]")
        cur = f"{pfx}ko"
        if not const_alpha and clip.get("keyframes"):
            # 키프레임 불투명도는 검정 합성으로 한 번 더 처리
            flush("ke")
            bi2 = add_black()
            expr = alpha.replace("T", "T")
            stmts.append(f"[{cur}]format=yuv420p[{pfx}kf]")
            stmts.append(f"[{bi2}:v]format=yuv420p[{pfx}kb]")
            stmts.append(f"[{pfx}kf][{pfx}kb]blend=all_expr='A*({expr})+B*(1-({expr}))'[{pfx}kfin]")
            cur = f"{pfx}kfin"
    else:
        if const_alpha:
            parts.append("format=yuv420p")
            flush("a0")
            bi = add_black()
            expr = f"{clip.get('opacity', 1.0):.4f}"
            stmts.append(f"[{cur}]format=yuv420p[{pfx}af]")
            stmts.append(f"[{bi}:v]format=yuv420p[{pfx}ab]")
            stmts.append(f"[{pfx}af][{pfx}ab]blend=all_expr='A*{expr}+B*(1-{expr})'[{pfx}ao]")
            cur = f"{pfx}ao"
        elif clip.get("keyframes") and any(k.get("opacity", 1.0) < 0.999 for k in clip["keyframes"]):
            flush("a0")
            bi = add_black()
            stmts.append(f"[{cur}]format=yuv420p[{pfx}af]")
            stmts.append(f"[{bi}:v]format=yuv420p[{pfx}ab]")
            stmts.append(f"[{pfx}af][{pfx}ab]blend=all_expr='A*({alpha})+B*(1-({alpha}))'[{pfx}ao]")
            cur = f"{pfx}ao"

    parts.append("format=yuv420p")
    flush("v")
    return stmts, cur


def _audio_delay(seconds: float) -> str:
    """오디오를 타임라인에서 seconds 만큼 뒤로 민다 (앞은 무음).

    adelay 를 쓰지 않는다 — iPhone MOV 처럼 첫 오디오 패킷 pts 가 음수(-0.044초)라 첫 프레임이
    짧은(832샘플) 원본에서 adelay 가 pts 없는(NOPTS) 프레임을 내보내고, 뒤의 apad·atrim 이 그 지연을
    통째로 버린다. 그러면 A2·BGM·효과음 블록이 모두 0초로 당겨져 겹쳐 들렸다.
    대신 pts 를 밀고 aresample(async) 가 그 앞 공백을 무음 샘플로 채우게 한다.
    """
    return f"asetpts=PTS+{max(0.0, seconds):.4f}/TB,aresample=async=1:first_pts=0"


def _clip_audio_stage(clip: dict, pfx: str, src_label: str | None) -> tuple[list[str], str | None]:
    """클립 하나의 오디오 체인. src_label 이 None 이면 무음.

    v62 — 경계 중심 전환: 영상과 같은 길이(앞뒤 여유 핸들 포함)로 자르고,
    핸들이 소스 밖으로 나가면 그 자리는 무음으로 채운다 (영상은 첫/끝 프레임을 붙잡는다).
    """
    dur = clip["duration"]
    if src_label is None:
        return [], None

    pad_in = _num(clip.get("_pad_in"), 0.0, 0.0, 5.0)
    pad_out = _num(clip.get("_pad_out"), 0.0, 0.0, 5.0)
    t0 = pad_in
    ext_dur = dur + pad_in + pad_out
    s0 = _v1_src(clip, "in")
    s1 = _v1_src(clip, "out")
    hold_in = 0.0 if clip.get("reverse") else _v1_hold(clip, "in")
    hold_out = 0.0 if clip.get("reverse") else _v1_hold(clip, "out")
    if clip.get("reverse"):
        hold_in, hold_out = pad_in, pad_out

    parts = [f"atrim=start={s0:.3f}:end={s1:.3f}", "asetpts=PTS-STARTPTS"]
    if clip.get("reverse"):
        parts.append("areverse")
    parts.append(atempo_chain(clip["speed"]))
    if hold_in > 0.001:
        # 소스 앞 여유가 없으면 그만큼 무음으로 미룬다 (영상의 첫 프레임 홀드와 같은 시간)
        parts.append(_audio_delay(hold_in))
    parts.append("aresample=48000")
    parts.append("aformat=sample_fmts=fltp:channel_layouts=stereo")
    # 클립 음소거(오디오 분리 뒤 원본 클립, 수동 음소거) — 프리뷰(player.js _audible)와 같은 규칙으로 0
    parts.append(f"volume={0.0 if clip.get('muted') else clip['volume']:.4f}")

    voice = clip.get("voice") or "none"
    if voice == "speech":
        # v61 — 음성 보정: 고역 노이즈(웅웅·바람) 컷 → FFT 노이즈 감쇄 → 자동 레벨 → 컴프레서.
        # 작은 말소리는 올리고 배경 잡음은 올리지 않는다(숨소리·키보드 소리를 같이 키우지 않게).
        parts.append("highpass=f=90")
        parts.append("afftdn=nr=20:nf=-30")
        parts.append("dynaudnorm=f=250:g=9:p=0.9:m=8")
        parts.append("acompressor=threshold=-20dB:ratio=3:attack=10:release=200")
    elif voice == "high":
        parts.append("highpass=f=260")
        parts.append("equalizer=f=3000:t=q:w=1.0:g=7")
        parts.append("lowpass=f=12000")
    elif voice == "low":
        parts.append("lowshelf=f=150:g=8")
        parts.append("lowpass=f=2600")
    elif voice == "robot":
        parts.append("highpass=f=200")
        parts.append("lowpass=f=3200")
        parts.append("tremolo=f=45:d=1")
    if clip.get("denoise"):
        parts.append("highpass=f=120")
        parts.append("afftdn=nr=12")
    fi = _num(clip.get("fade_in"), 0.0, 0.0, 5.0)
    fo = _num(clip.get("fade_out"), 0.0, 0.0, 5.0)
    if fi > 0.02:
        parts.append(f"afade=t=in:st={t0:.3f}:d={min(fi, dur):.3f}")
    if fo > 0.02:
        parts.append(f"afade=t=out:st={max(0.0, t0 + dur - fo):.4f}:d={min(fo, dur):.3f}")
    if hold_out > 0.001:
        parts.append(f"apad=pad_dur={hold_out + 0.2:.3f}")
    parts.append(f"atrim=duration={ext_dur:.4f}")
    parts.append("asetpts=PTS-STARTPTS")

    outp = f"{pfx}a"
    return [f"[{src_label}]{','.join(parts)}[{outp}]"], outp


def _sfx_filter(block: dict, in_label: str, total: float, out_label: str) -> str:
    delay = int(round(block["start"] * 1000))
    dur = max(0.05, block["duration"])
    # v61 — 효과음 페이드 인/아웃 (웹 프리뷰·브라우저 녹화와 같은 곡선)
    fi = min(dur, _num(block.get("fade_in"), 0.0, 0.0, 5.0))
    fo = min(dur, _num(block.get("fade_out"), 0.0, 0.0, 5.0))
    fade = ""
    if fi > 0.02:
        fade += f"afade=t=in:st=0:d={fi:.3f},"
    if fo > 0.02:
        fade += f"afade=t=out:st={max(0.0, dur - fo):.3f}:d={fo:.3f},"
    return (
        f"[{in_label}:a]atrim=duration={block['duration']:.3f},asetpts=PTS-STARTPTS,"
        f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
        f"volume={block['volume']:.4f},"
        + fade
        + (_audio_delay(delay / 1000.0) + "," if delay > 0 else "")
        + f"apad,atrim=duration={total:.4f}[{out_label}]"
    )


def _pip_stage(pip: dict, meta: dict, ow: int, oh: int, fps: float, pfx: str,
               in_label: str, out_label: str, mask_label: str | None = None,
               add_solid=None) -> tuple[list[str], str]:
    """PIP 오버레이: 크기·위치·투명도·크로마키·누끼 (키프레임 보간 포함)→(문장들, 출력 라벨)"""
    src_w = int(meta.get("width") or 0)
    src_h = int(meta.get("height") or 0)
    w = max(8, int(round(ow * pip["scale"])))
    ratio = (src_h / src_w) if (src_w > 0 and src_h > 0) else (oh / ow)
    h = max(8, int(round(w * ratio)))
    dur = pip["duration"]

    kfs = pip.get("keyframes") or []
    if kfs:
        zpts = [(0.0, pip["scale"] * kfs[0]["scale"])] + [(k["t"], pip["scale"] * k["scale"]) for k in kfs]
        w_expr = _piecewise_expr([(t, ow * v) for t, v in zpts], "t")
        # PIP 키프레임: x·y 는 중심 오프셋(-1~1 → ±화면 절반)
        xpts = [(0.0, pip["x"])] + [(k["t"], min(1.5, max(-0.5, pip["x"] + k["x"] * 0.5))) for k in kfs]
        ypts = [(0.0, pip["y"])] + [(k["t"], min(1.5, max(-0.5, pip["y"] + k["y"] * 0.5))) for k in kfs]
        x_expr = _piecewise_expr([(t, ow * v) for t, v in xpts], "t")
        y_expr = _piecewise_expr([(t, oh * v) for t, v in ypts], "t")
        x_expr = f"({x_expr})-w/2"
        y_expr = f"({y_expr})-h/2"
        scale_part = (f"scale=w='{w_expr}':h='-2':eval=frame:flags=lanczos")
    else:
        x_expr = f"{pip['x'] * ow - w / 2:.1f}"
        y_expr = f"{pip['y'] * oh - h / 2:.1f}"
        scale_part = f"scale={w}:{h}:flags=lanczos"

    parts = []
    if pip["kind"] == "video":
        parts.append(f"trim=duration={dur:.3f}")
        parts.append(f"setpts=PTS-STARTPTS+{pip['start']:.3f}/TB")
    else:
        parts.append("setpts=PTS-STARTPTS")
    # v61 — PIP 원본이 HDR/10bit 면 여기서 SDR 로 맞춘다 (프리뷰와 같은 색)
    if (meta.get("color") or {}).get("convert"):
        parts.append(sdr_chain())
    parts.append(scale_part)
    parts.append("setsar=1")
    prot = normalize_rotation(pip.get("rotation"))
    prot_part = _rotate_part(prot, "black@0") if abs(prot) > 0.01 else ""

    stmts: list[str] = []
    bg = pip.get("bg_remove") or {}
    if mask_label and bg.get("enabled") and bg.get("mode") != "original":
        # PIP 누끼: PIP 크기 안에서 전경만 남기고 배경은 단색/블러
        stmts.append(f"[{in_label}:v]{','.join(parts)}[{pfx}p]")
        if bg.get("mode") == "blur":
            stmts.append(f"[{pfx}p]split=2[{pfx}bgs][{pfx}fgs]")
            sigma = max(2.0, 6.0 + 22.0 * _num(bg.get("feather"), 0.35, 0.0, 1.0))
            stmts.append(f"[{pfx}bgs]gblur=sigma={sigma:.2f}[{pfx}bg]")
        else:
            stmts.append(f"[{pfx}p]null[{pfx}fgs]")
            color = str(bg.get("color") or BG_DEFAULT["color"]).lstrip("#").upper()
            si = add_solid("0x" + color) if add_solid else None
            src = f"{si}:v" if si is not None else f"{pfx}bgs"
            tail = (f"scale={w}:{h}:flags=bilinear" if not kfs
                    else f"scale=w='{w_expr}':h='-2':eval=frame:flags=bilinear")
            shift = f",setpts=PTS+{pip['start']:.3f}/TB" if pip["kind"] == "video" else ""
            stmts.append(f"[{src}]{tail},setsar=1,format=yuv420p{shift}[{pfx}bg]")
        mp = [f"trim=duration={dur:.3f}", "setpts=PTS-STARTPTS", f"fps={fps:g}",
              scale_part, "setsar=1"]
        if prot_part:
            # 마스크도 영상과 같은 각도로 돌려야 오려낸 자리가 어긋나지 않는다 (검정 = 가린 자리)
            mp.append(_rotate_part(prot, "black"))
        mp.append("format=gray")
        stmts.append(f"[{mask_label}]{','.join(mp)}[{pfx}mask]")
        stmts.append(f"[{pfx}fgs]format=rgba[{pfx}fgr]")
        stmts.append(f"[{pfx}fgr][{pfx}mask]alphamerge[{pfx}fgm]")
        stmts.append(f"[{pfx}bg][{pfx}fgm]overlay=0:0:shortest=1:format=auto,format=yuv420p[{pfx}pbg]")
        cur = f"{pfx}pbg"
    else:
        parts.append("format=rgba")
        if prot_part:
            parts.append(prot_part)
        stmts.append(f"[{in_label}:v]{','.join(parts)}[{pfx}p]")
        cur = f"{pfx}p"

    tail_parts = []
    chroma = pip.get("chroma") or {}
    if chroma.get("enabled"):
        color = str(chroma.get("color") or "#00FF00").lstrip("#").upper()
        tail_parts.append(f"chromakey=color=0x{color}:similarity={chroma['similarity']:.3f}:blend={chroma['blend']:.3f}")
    if pip.get("opacity", 1.0) < 0.999:
        tail_parts.append(f"colorchannelmixer=aa={pip['opacity']:.3f}")
    if tail_parts:
        stmts.append(f"[{cur}]{','.join(tail_parts)}[{pfx}pt]")
        cur = f"{pfx}pt"

    start = pip["start"]
    end = min(pip["start"] + dur, max(0.05, start + dur))
    enable = f"between(t,{start:.3f},{end:.3f})"
    stmts.append(
        f"[{out_label}][{cur}]overlay=x='{x_expr}':y='{y_expr}':enable='{enable}'"
        f":eof_action=pass:format=auto[{pfx}o]")
    return stmts, f"{pfx}o"


def _layer_stage(layer: dict, meta: dict, ow: int, oh: int, fps: float, pfx: str,
                 in_label: str, out_label: str, add_black, add_solid=None,
                 mask_label: str | None = None) -> tuple[list[str], str]:
    """자유 비디오 트랙 레이어: 전체 프레임으로 만든 뒤 위치·크기만큼 줄여 overlay.

    enable='between(t,s,e)' 로 그 구간에만 얹고, 알파(RGBA)를 유지해 아래 트랙이 비친다.
    """
    clip = dict(layer)
    chroma = clip.get("chroma") or {}
    clip["chroma"] = {"enabled": False, "color": "#00FF00", "similarity": 0.32, "blend": 0.12}
    clip["opacity"] = 1.0
    # 레이어는 검정과 섞지 않고 알파(RGBA)로 얹는다 — 키프레임 불투명도는 아래에서 상수로만 적용
    clip["keyframes"] = [dict(k, opacity=1.0) for k in (clip.get("keyframes") or [])]
    opacity = _num(layer.get("opacity"), 1.0, 0.0, 1.0)
    stmts, cur = _clip_video_stage(clip, ow, oh, fps, pfx + "c", add_black, in_label,
                                   mask_label=mask_label, add_solid=add_solid, rotate=False)
    parts = ["format=rgba"]
    if chroma.get("enabled"):
        color = str(chroma.get("color") or "#00FF00").lstrip("#").upper()
        parts.append(f"chromakey=color=0x{color}:similarity={_num(chroma.get('similarity'), 0.32, 0.01, 1.0):.3f}"
                     f":blend={_num(chroma.get('blend'), 0.12, 0.0, 1.0):.3f}")
    if opacity < 0.999:
        parts.append(f"colorchannelmixer=aa={opacity:.3f}")

    scale = _num(layer.get("scale"), 1.0, 0.05, 2.0)
    x = _num(layer.get("x"), 0.5, -0.5, 1.5)
    y = _num(layer.get("y"), 0.5, -0.5, 1.5)
    full = abs(scale - 1.0) < 0.002 and abs(x - 0.5) < 0.002 and abs(y - 0.5) < 0.002
    sw = sh = 0
    if not full:
        sw = max(8, int(round(ow * scale)))
        src_w = int(meta.get("width") or 0)
        src_h = int(meta.get("height") or 0)
        ratio = (src_h / src_w) if (src_w > 0 and src_h > 0) else (oh / ow)
        sh = max(8, int(round(sw * ratio)))
        parts.append(f"scale={sw}:{sh}:flags=lanczos")
        parts.append("setsar=1")
    lrot = normalize_rotation(layer.get("rotation"))
    if abs(lrot) > 0.01:
        # 레이어 회전 — 레이어 상자(sw×sh)의 중심 기준, 남는 모서리는 투명 (웹 drawLayerItem 과 같다)
        parts.append("format=rgba")
        parts.append(_rotate_part(lrot, "black@0"))
    parts.append(f"setpts=PTS+{layer['tl_start']:.3f}/TB")
    stmts.append(f"[{cur}]{','.join(parts)}[{pfx}L]")

    x_expr = "0" if full else f"{x * ow - sw / 2:.1f}"
    y_expr = "0" if full else f"{y * oh - sh / 2:.1f}"
    start = layer["tl_start"]
    end = start + layer["duration"]
    enable = f"between(t,{start:.3f},{end:.3f})"
    stmts.append(
        f"[{out_label}][{pfx}L]overlay=x='{x_expr}':y='{y_expr}':enable='{enable}'"
        f":eof_action=pass:format=auto[{pfx}o]")
    return stmts, f"{pfx}o"


def build_command(ffmpeg: str, project: dict, out_path: str, ass_name: str | None,
                  font_dir: str | None, bgm_path: str | None = None,
                  workdir: str | None = None, keep_source_audio: bool = True,
                  pip_paths: dict | None = None, sfx_dir: str | None = None,
                  track_paths: dict | None = None, sub_filter: str | None = None) -> list[str]:
    ow = project["output"]["width"]
    oh = project["output"]["height"]
    fps = project["output"]["fps"]
    global _ACTIVE_FFMPEG
    _ACTIVE_FFMPEG = ffmpeg        # sdr_chain() 이 이 빌드의 필터 가용성을 보고 고른다
    clips = project["clips"]
    total = _num(project.get("total"), 0.0) or timeline_duration(project)
    total = max(0.05, total)
    v1_len = timeline_duration(project) if clips else 0.0
    v1_hidden = bool(project.get("v1_hidden"))
    sub_filter_name = (sub_filter or "ass").strip() or "ass"
    pip_paths = pip_paths or {}
    track_paths = track_paths or {}
    master = _num((project.get("audio") or {}).get("volume"), 1.0, 0.0, 2.0)
    extra_audio: list[str] = []

    inputs: list[str] = []
    parts: list[str] = []
    next_input = 0

    def add_black() -> int:
        nonlocal next_input
        inputs.extend(["-f", "lavfi", "-i", f"color=c=black:s={ow}x{oh}:r={fps:g}"])
        idx = next_input
        next_input += 1
        return idx

    def add_solid(color: str) -> int:
        nonlocal next_input
        inputs.extend(["-f", "lavfi", "-i", f"color=c={color}:s={ow}x{oh}:r={fps:g}"])
        idx = next_input
        next_input += 1
        return idx

    def add_mask(clip: dict) -> str | None:
        """누끼 마스크 입력을 추가하고 라벨을 돌려준다 (없으면 None)."""
        nonlocal next_input
        bg = clip.get("bg_remove") or {}
        path = bg.get("mask_path") or ""
        if not (bg.get("enabled") and bg.get("mode") != "original" and path and os.path.isfile(path)):
            return None
        if os.path.splitext(path)[1].lower() in IMAGE_EXT:
            inputs.extend(["-loop", "1", "-framerate", f"{fps:g}",
                           "-t", f"{clip['duration'] + _num(clip.get('_pad_in'), 0.0) + _num(clip.get('_pad_out'), 0.0) + 0.6:.3f}", "-i", path])
        else:
            inputs.extend(["-i", path])
        label = f"{next_input}:v"
        next_input += 1
        return label

    video_labels: list[str] = []
    audio_labels: list[str | None] = []

    # v62 — 경계 중심 전환 배치: 클립별 앞뒤 여유 핸들(pad)과 '같은 그림' 경계(identity)
    pads, ident = _v1_transitions(clips)
    # 같은 원본이 이어지는 경계(연속)는 선형 크로스페이드(합=1)로 정확히 이어지고,
    # 서로 다른 소리는 등출력(cos/sin)으로 섞어야 가운데가 꺼지지 않는다.
    contiguous = [False] * len(clips)
    for i in range(1, len(clips)):
        a, b = clips[i - 1], clips[i]
        contiguous[i] = (a.get("kind") == "video" and b.get("kind") == "video"
                         and not a.get("reverse") and not b.get("reverse")
                         and bool(a.get("path")) and a.get("path") == b.get("path")
                         and abs(_num(a.get("speed"), 1.0) - _num(b.get("speed"), 1.0)) <= 1e-6
                         and abs(_num(a.get("end"), 0.0) - _num(b.get("start"), 0.0)) <= 0.05)

    def _across(i: int) -> str:
        curve = "tri" if contiguous[i] else "qsin"
        return f"c1={curve}:c2={curve}"

    for i, c in enumerate(clips):
        # v62 — 여유 핸들은 '소리'에도 필요하다 (V1 을 숨겨 영상만 안 그려도 클립 소리는 길이를 지키다).
        #   요청한 경계 중심 전환은 영상·소리 모두 경계에서 td 만큼 겹쳐 섞이므로,
        #   양쪽 오디오가 td/2 씩 더 있어야 acrossfade 뒤에도 전체 길이가 Σdur 이 된다.
        c["_pad_in"] = pads[i]["in"]
        c["_pad_out"] = pads[i]["out"]
        ext_dur = c["duration"] + c["_pad_in"] + c["_pad_out"]
        if c["kind"] == "image":
            inputs += ["-loop", "1", "-framerate", f"{fps:g}", "-t", f"{ext_dur + 0.6:.3f}", "-i", c["path"]]
        elif c["kind"] == "motion":
            # v63 — 모션 카드: local/motion.py 가 만든 PNG 프레임 묶음을 연속 영상으로 넣는다.
            #   프레임 0 이 로컬 -pad_in 시각이다 (단계의 t0=pad_in 과 같은 기준).
            try:
                from motion import render_card_frames  # 같은 폴더의 모듈
            except Exception:  # noqa: BLE001
                import importlib.util
                _spec = importlib.util.spec_from_file_location(
                    "xynx_motion", os.path.join(os.path.dirname(os.path.abspath(__file__)), "motion.py"))
                _mod = importlib.util.module_from_spec(_spec)
                _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
                render_card_frames = _mod.render_card_frames
            card_root = workdir or tempfile.mkdtemp(prefix="xynx_card_")
            card_dir = os.path.join(card_root, f"motion{i}")
            frames = render_card_frames(c, card_dir, ow, oh, fps, pad_in=c["_pad_in"], total_dur=ext_dur)
            inputs += ["-framerate", f"{fps:g}", "-start_number", "0", "-i",
                       os.path.abspath(frames["pattern"])]
        else:
            inputs += ["-i", c["path"]]
        vi = next_input
        next_input += 1

        pfx = f"c{i}_"
        if not v1_hidden:
            mask_label = add_mask(c)
            st, vlabel = _clip_video_stage(c, ow, oh, fps, pfx, add_black, f"{vi}:v",
                                           mask_label=mask_label, add_solid=add_solid)
            parts.extend(st)
            video_labels.append(vlabel)

        if c["has_audio"] and keep_source_audio:
            ast, alabel = _clip_audio_stage(c, pfx, f"{vi}:a")
            parts.extend(ast)
            audio_labels.append(alabel)
        else:
            inputs += ["-f", "lavfi", "-t", f"{ext_dur + 0.3:.3f}", "-i",
                       "anullsrc=channel_layout=stereo:sample_rate=48000"]
            si = next_input
            next_input += 1
            parts.append(
                f"[{si}:a]atrim=duration={ext_dur:.4f},asetpts=PTS-STARTPTS,"
                f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0[{pfx}a]"
            )
            audio_labels.append(f"{pfx}a")

    groups = _transition_groups(clips, ident)
    group_v: list[str] = []
    group_a: list[str] = []
    for gi, group in enumerate(groups if clips else []):
        cur_v = "" if v1_hidden else video_labels[group[0]]
        cur_a = audio_labels[group[0]] or ""
        acc = clips[group[0]]["duration"]
        for k in range(1, len(group)):
            idx = group[k]
            tr = clips[idx - 1]["transition"]
            td = tr["duration"]
            xname = XFADE_NAMES.get(tr["type"], "fadeblack")
            # v62 — 전환은 경계에 걸친다: 앞 클립은 td/2 더 길고, 겹침은 정확히 td → 결과 길이는 Σ dur
            offset = max(0.0, acc - td / 2.0)
            nv, na = f"vx{gi}_{k}", f"ax{gi}_{k}"
            if not v1_hidden:
                parts.append(f"[{cur_v}][{video_labels[idx]}]xfade=transition={xname}:duration={td:.3f}:offset={offset:.3f}[{nv}]")
            parts.append(f"[{cur_a}][{audio_labels[idx]}]acrossfade=d={td:.3f}:{_across(idx)}[{na}]")
            cur_v, cur_a = nv, na
            acc += clips[idx]["duration"]
        group_v.append(cur_v)
        group_a.append(cur_a)

    # v64 — V1 빈 공간(갭): 검정 화면 + 무음 세그먼트를 클립 묶음 사이에 끼워 concat 한다.
    #        (프리뷰 render-core.js 의 map.gap = 검정 + 무음과 같은 결과)
    seg_v: list[str] = []
    seg_a: list[str] = []
    gap_n = 0

    def _fill_gap(dur: float) -> None:
        nonlocal next_input, gap_n
        d = max(0.02, float(dur))
        inputs.extend(["-f", "lavfi", "-t", f"{d + 0.2:.3f}", "-i",
                       f"color=c=black:s={ow}x{oh}:r={fps:g}"])
        vi = next_input
        next_input += 1
        inputs.extend(["-f", "lavfi", "-t", f"{d + 0.4:.3f}", "-i",
                       "anullsrc=channel_layout=stereo:sample_rate=48000"])
        ai = next_input
        next_input += 1
        gv, ga = f"gv{gap_n}", f"ga{gap_n}"
        gap_n += 1
        if not v1_hidden:
            parts.append(f"[{vi}:v]trim=duration={d:.4f},setpts=PTS-STARTPTS,fps={fps:g},"
                         f"format=yuv420p[{gv}]")
        parts.append(f"[{ai}:a]atrim=duration={d:.4f},asetpts=PTS-STARTPTS,"
                     f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0[{ga}]")
        seg_v.append(gv)
        seg_a.append(ga)

    if clips:
        prev_end = 0.0
        for gi, group in enumerate(groups):
            first = clips[group[0]]
            if "tl_start" in first:
                gap = float(first.get("tl_start") or 0.0) - prev_end
                if gap > 0.01:
                    _fill_gap(gap)
            seg_v.append(group_v[gi])
            seg_a.append(group_a[gi])
            last = clips[group[-1]]
            prev_end = float(last.get("tl_start") or 0.0) + float(last.get("duration") or 0.0)

    if not clips:
        # V1 이 없는 프로젝트(V2 레이어·자막만) — 검정 베이스 + 무음
        base_v = add_black()
        parts.append(f"[{base_v}:v]trim=duration={total:.4f},setpts=PTS-STARTPTS,"
                     f"fps={fps:g},format=yuv420p[vbase]")
        inputs += ["-f", "lavfi", "-t", f"{total + 0.3:.3f}", "-i",
                   "anullsrc=channel_layout=stereo:sample_rate=48000"]
        base_a = next_input
        next_input += 1
        parts.append(f"[{base_a}:a]atrim=duration={total:.4f},asetpts=PTS-STARTPTS,"
                     f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
                     f"volume=0[aempty]")
        vsrc, asrc = "vbase", "aempty"
    elif v1_hidden:
        # V1 영상은 그리지 않는다 — 클립 소리·갭 무음을 순서대로 이어 붙인다
        cur_a = seg_a[0]
        for i in range(1, len(seg_a)):
            label = f"ah{i}"
            parts.append(f"[{cur_a}][{seg_a[i]}]concat=n=2:v=0:a=1[{label}]")
            cur_a = label
        asrc = cur_a
    elif len(seg_v) > 1:
        pairs = "".join(f"[{v}][{a}]" for v, a in zip(seg_v, seg_a))
        parts.append(f"{pairs}concat=n={len(seg_v)}:v=1:a=1[vcat][acat]")
        vsrc, asrc = "vcat", "acat"
    else:
        vsrc, asrc = seg_v[0], seg_a[0]

    if clips and v1_hidden:
        # V1 트랙 숨김 — 영상은 검정 베이스로(아래가 비친다), 클립 소리는 그대로 (V1 음소거 설정 따름)
        base_v = add_black()
        parts.append(f"[{base_v}:v]trim=duration={total:.4f},setpts=PTS-STARTPTS,"
                     f"fps={fps:g},format=yuv420p[vhidden]")
        vsrc = "vhidden"
    elif clips and total > v1_len + 0.02:
        # V1 보다 뒤까지 이어지는 레이어·오디오가 있으면 영상 베이스를 총 길이까지 늘린다
        parts.append(f"[{vsrc}]tpad=stop_mode=add:stop_duration={total - v1_len:.4f}"
                     f":color=black[vpad]")
        vsrc = "vpad"

    # V2·V3… 자유 비디오 트랙 (아래에서 위로)
    cur_v = vsrc
    for li, entry in enumerate(project.get("layers") or []):
        raw_item = entry["raw"]
        path = track_paths.get(str(raw_item.get("mediaId") or "")) or ""
        if not path or not os.path.isfile(path):
            continue
        meta = probe_media(path, ffmpeg,
                           "image" if str(raw_item.get("kind")) == "image" else "video")
        layer = _norm_video_item(raw_item, meta, path)
        if not layer:
            continue
        layer["tl_start"] = max(0.0, _num(layer.get("tl_start"), 0.0))
        track_quiet = bool(entry.get("muted")) or not bool(entry.get("audible", True))
        layer["volume"] = _num(layer.get("volume"), 1.0, 0.0, 1.0) * master * (0.0 if track_quiet else 1.0)
        if not layer["has_audio"]:
            layer["volume"] = 0.0
        if layer["kind"] == "image":
            inputs += ["-loop", "1", "-framerate", f"{fps:g}",
                       "-t", f"{layer['duration'] + layer.get('tl_start', 0.0) + 0.6:.3f}", "-i", path]
        else:
            inputs += ["-i", path]
        idx = next_input
        next_input += 1
        pfx = f"l{li}_"
        mask_label = add_mask(layer)
        st, label = _layer_stage(layer, meta, ow, oh, fps, pfx, f"{idx}:v", cur_v,
                                 add_black=add_black, add_solid=add_solid, mask_label=mask_label)
        parts.extend(st)
        cur_v = label
        if layer["has_audio"] and layer["volume"] > 0 and keep_source_audio:
            ast, alabel = _clip_audio_stage(layer, pfx, f"{idx}:a")
            parts.extend(ast)
            if alabel:
                delay = int(round(layer["tl_start"] * 1000))
                parts.append(f"[{alabel}]" + (_audio_delay(delay / 1000.0) + "," if delay > 0 else "")
                             + f"apad,atrim=duration={total:.4f}[{pfx}la]")
                extra_audio.append(f"{pfx}la")

    # PIP 오버레이
    for pi, pip in enumerate(project.get("pips") or []):
        path = pip_paths.get(pip["mediaId"])
        if not path or not os.path.isfile(path):
            continue
        meta = probe_media(path, ffmpeg, "image" if pip["kind"] == "image" else "video")
        if pip["kind"] == "image":
            # PIP 는 overlay 의 enable(start~end)으로 시각을 맞춘다 — 이미지 입력이 start 이전에
            # 끝나 버리면(예: 1초 V1 뒤 2초부터 나오는 PIP) 화면에 아예 안 나온다.
            inputs += ["-loop", "1", "-framerate", f"{fps:g}",
                       "-t", f"{pip['start'] + pip['duration'] + 0.6:.3f}", "-i", path]
        else:
            inputs += ["-i", path]
        idx = next_input
        next_input += 1
        pfx = f"p{pi}_"
        pmask = None
        pbg = pip.get("bg_remove") or {}
        ppath = pbg.get("mask_path") or ""
        if pbg.get("enabled") and pbg.get("mode") != "original" and ppath and os.path.isfile(ppath):
            if os.path.splitext(ppath)[1].lower() in IMAGE_EXT:
                inputs.extend(["-loop", "1", "-framerate", f"{fps:g}",
                               "-t", f"{pip['start'] + pip['duration'] + 0.6:.3f}", "-i", ppath])
            else:
                inputs.extend(["-i", ppath])
            pmask = f"{next_input}:v"
            next_input += 1
        st, plabel = _pip_stage(pip, meta, ow, oh, fps, pfx, str(idx), cur_v,
                                mask_label=pmask, add_solid=add_solid)
        parts.extend(st)
        cur_v = plabel

    vf = f"[{cur_v}]"
    if ass_name:
        chain = f"{sub_filter_name}={ass_name}"
        if font_dir:
            chain += f":fontsdir={_escape_filter_path(font_dir)}"
        vf += f"{chain},"
    vf += "format=yuv420p[vout]"
    parts.append(vf)

    # ---------- 오디오 믹스 ----------
    # V1 소리가 짧아도 총 길이까지 무음으로 채운다 — amix 가 [amain] 길이에서 잘리지 않게
    parts.append(f"[{asrc}]apad,atrim=duration={total:.4f},volume=1.0[amain]")

    mix_inputs = ["amain"]
    mix_parts = []

    bgm = project["bgm"]
    # v69 — 배경음 자동 줄이기 (BGM + duck 을 켠 A2 블록에 같은 곡선)
    duck = duck_expr(project.get("ducking") or {})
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
        # v61 — BGM 페이드 인/아웃 (웹 프리뷰와 같은 규칙: 블록 시작·끝 기준)
        block_len = max(0.01, t_end - t_start)
        bfi = min(block_len, _num(bgm.get("fade_in"), 0.0, 0.0, 5.0))
        bfo = min(block_len, _num(bgm.get("fade_out"), 0.0, 0.0, 5.0))
        bgm_fade = ""
        if bfi > 0.02:
            bgm_fade += f"afade=t=in:st=0:d={bfi:.3f},"
        if bfo > 0.02:
            bgm_fade += f"afade=t=out:st={max(0.0, block_len - bfo):.3f}:d={bfo:.3f},"
        parts.append(
            f"[{bi}:a]atrim=start={t_start:.3f}:end={t_end:.3f},asetpts=PTS-STARTPTS,"
            f"aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"volume={bgm['volume']:.4f},"
            + bgm_fade
            + (_audio_delay(delay_ms / 1000.0) + "," if delay_ms > 0 else "")
            + f"apad,atrim=duration={total:.4f}"
            + (f",volume=volume='{duck}':eval=frame" if duck else "")
            + "[bgm]"
        )
        mix_inputs.append("bgm")

    # A2·A3… 자유 오디오 트랙
    # v66 — 같은 트랙에서 이어지는 두 블록의 오디오 디졸브(cos/sin 등출력 크로스페이드)를 반영한다.
    #   · 앞 블록의 원본 뒤 여유(tail)·뒤 블록의 앞 여유(head)만큼 atrim 을 늘리고 adelay 를 앞당긴다
    #   · 크로스페이드 창에서는 volume eval=frame 으로 프리뷰와 같은 곡선을 곱한다
    #   · 여유가 없으면 경계 앞 d/2 페이드아웃 + 뒤 d/2 페이드인(같은 곡선)
    audio_all: list[dict] = []
    for ai, entry in enumerate(project.get("audio_items") or []):
        path = track_paths.get(entry["raw"].get("mediaId")) or ""
        if not path or not os.path.isfile(path):
            continue
        meta = probe_media(path, ffmpeg, "audio")
        item = _norm_audio_item(entry["raw"], meta, path)
        if not item:
            continue
        audio_all.append({
            "ai": ai, "item": item, "path": path,
            "play": bool(entry.get("audible", True)) and not item["muted"] and item["volume"] > 0,
        })

    # 이웃 관계는 음소거된 블록까지 포함해 계산한다 — 프리뷰(activeAudioItems)와 같은 짝이 되도록
    by_track: dict[str, list[dict]] = {}
    for rec in audio_all:
        by_track.setdefault(str(rec["item"].get("track") or ""), []).append(rec)
    for recs in by_track.values():
        recs.sort(key=lambda r: r["item"]["start"])
        for k, rec in enumerate(recs):
            rec["prev"] = _audio_dissolve_pair(recs[k - 1]["item"], rec["item"]) if k > 0 else None
            rec["next"] = (_audio_dissolve_pair(rec["item"], recs[k + 1]["item"])
                           if k + 1 < len(recs) else None)

    for rec in audio_all:
        if not rec["play"]:
            continue
        ai = rec["ai"]
        item = rec["item"]
        path = rec["path"]
        prev = rec.get("prev")
        nxt = rec.get("next")
        ext_l = float(prev["left"]) if prev else 0.0        # 블록 시작 앞으로 미리 듣는 길이
        ext_r = float(nxt["right"]) if nxt else 0.0        # 블록 끝 뒤로 더 듣는 길이
        if item["loop"]:
            inputs += ["-stream_loop", "-1", "-i", path]
        else:
            inputs += ["-i", path]
        idx = next_input
        next_input += 1
        label = f"at{ai}"
        src_dur = float(item.get("src_dur") or item["trim_end"])
        t_start = max(0.0, item["trim_start"] - ext_l)
        t_end = min(max(t_start + 0.05, item["trim_end"] + ext_r),
                    max(src_dur, item["trim_end"]))
        offset = max(0.0, item["start"] - ext_l)           # 이 체인의 0초가 놓이는 타임라인 시각
        chain = [
            f"atrim=start={t_start:.3f}:end={t_end:.3f}",
            "asetpts=PTS-STARTPTS", "aresample=48000",
            "aformat=sample_fmts=fltp:channel_layouts=stereo",
            f"volume={item['volume'] * master:.4f}",
        ]
        if item["fade_in"] > 0.02:
            chain.append(f"afade=t=in:st={item['start'] - offset:.3f}:d={min(item['fade_in'], item['duration']):.3f}")
        if item["fade_out"] > 0.02:
            chain.append(f"afade=t=out:st={max(0.0, item['start'] - offset + item['duration'] - item['fade_out']):.3f}"
                         f":d={min(item['fade_out'], item['duration']):.3f}")
        env = []
        if prev:
            env.append(_audio_dissolve_expr(prev, "in", offset))
        if nxt:
            env.append(_audio_dissolve_expr(nxt, "out", offset))
        for expr in env:
            chain.append(f"volume=volume='{expr}':eval=frame")
        delay = int(round(offset * 1000))
        if delay > 0:
            chain.append(_audio_delay(delay / 1000.0))
        chain.append("apad")
        chain.append(f"atrim=duration={total:.4f}")
        if duck and item.get("duck"):
            chain.append(f"volume=volume='{duck}':eval=frame")
        parts.append(f"[{idx}:a]{','.join(chain)}[{label}]")
        extra_audio.append(label)

    for si, block in enumerate(project.get("sfx") or []):
        if sfx_dir is None:
            break
        try:
            from sfx import sfx_path  # 같은 폴더의 모듈
            path = sfx_path(block["kind"], sfx_dir)
        except Exception:
            continue
        inputs += ["-i", path]
        idx = next_input
        next_input += 1
        label = f"sfx{si}"
        parts.append(_sfx_filter(block, str(idx), total, label))
        mix_inputs.append(label)

    mix_inputs.extend(extra_audio)

    # v69 — 음량 맞추기: 리미터 앞에서 -14 LUFS(유튜브·틱톡·인스타 기준)로 한 번에 맞춘다
    loud = "loudnorm=I=-14:TP=-1.5:LRA=11," if (project.get("output") or {}).get("loudnorm") else ""
    if len(mix_inputs) == 1:
        parts.append(f"[amain]{loud}alimiter=limit=0.98,aresample=48000[aout]")
    else:
        pairs = "".join(f"[{m}]" for m in mix_inputs)
        parts.append(f"{pairs}amix=inputs={len(mix_inputs)}:duration=longest:dropout_transition=0:normalize=0[amixed]")
        parts.append(f"[amixed]{loud}alimiter=limit=0.98,aresample=48000[aout]")

    fps_sync = _fps_sync_args(ffmpeg)
    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-y", *inputs,
           "-filter_complex", ";".join(parts),
           "-map", "[vout]", "-map", "[aout]",
           "-c:v", "libx264", "-preset", project["output"]["preset"],
           "-crf", str(project["output"]["crf"]),
           "-profile:v", "high", "-level", "4.1",
           "-pix_fmt", "yuv420p", "-g", str(int(fps) * 2),
           # v61 — 결과는 항상 SDR(bt709) 로 태그한다. HDR 클립이 섞여도 플레이어가
           # 다른 색공간으로 해석해 얼굴이 붉거나 하지 않게.
           "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
           "-r", f"{fps:g}", *fps_sync,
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
    def _link_one(src: str, dst_dir: str) -> None:
        target = os.path.join(dst_dir, os.path.basename(src))
        if not os.path.exists(target):
            try:
                os.link(src, target)
            except OSError:
                shutil.copy2(src, target)

    def _place(path: str) -> tuple[str, str | None]:
        family = _font_family_from_file(path) or os.path.splitext(os.path.basename(path))[0]
        sub = os.path.join(workdir, "fonts")
        os.makedirs(sub, exist_ok=True)
        _link_one(path, sub)
        # 동봉 폰트 폴더에서 불러올 때는 Bold 등 같은 패밀리의 웨이트 파일도 함께 연결한다.
        src_dir = os.path.abspath(os.path.dirname(path))
        if src_dir == os.path.abspath(BUNDLED_FONTS_DIR):
            for name in sorted(os.listdir(src_dir)):
                if not name.lower().endswith((".ttf", ".otf", ".ttc")):
                    continue
                sib = os.path.join(src_dir, name)
                if os.path.abspath(sib) == os.path.abspath(path) or not os.path.isfile(sib):
                    continue
                if _font_family_from_file(sib) == family:
                    _link_one(sib, sub)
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
           bgm: str | None = None, pip_paths: dict | None = None,
           track_paths: dict | None = None, process_cb=None) -> dict:
    """클립 파일들(프로젝트 클립 순서) + 프로젝트 → MP4.

    media_paths: 클립 순서대로의 파일 경로. v1(segments) 프로젝트는 1개면 된다.
    bgm: 배경음 파일 경로(선택).
    """
    ffmpeg = ffmpeg or find_ffmpeg()
    # v63 — 클립 순서를 지키려고 빈 자리(모션 카드)를 '' 로 남긴다. 아래에서 걸러 쓰지 않는다.
    paths = [os.path.abspath(p) if p else "" for p in (media_paths or [])]
    raw_clips_all = project.get("clips") or []
    has_motion = any(isinstance(c, dict) and str(c.get("kind")) == "motion" for c in raw_clips_all)
    if not any(paths) and not (track_paths or {}) and not (pip_paths or {}) and not has_motion:
        raise RenderError("미디어 파일이 없습니다.")
    if bgm:
        bgm = os.path.abspath(bgm)

    # HEIC/HEIF 사진은 ffmpeg 사진 입력(-loop 1)으로 못 얼린다 —
    # HEIF 디머서가 image2 옵션을 모르기 때문. JPEG 로 바꿔서 넣는다.
    heic_src_dir = ""
    heic_map: dict[str, str] = {}

    def _as_render_input(path: str) -> str:
        nonlocal heic_src_dir
        if not path or not is_heic_path(path):
            return path
        if path in heic_map:
            return heic_map[path]
        if not heic_src_dir:
            heic_src_dir = tempfile.mkdtemp(prefix="xynx_heic_src_")
        out = os.path.join(heic_src_dir, f"img{len(heic_map)}.jpg")
        heic_to_jpeg(path, out, ffmpeg)
        heic_map[path] = out
        return out

    if any(is_heic_path(p) for p in paths):
        paths = [_as_render_input(p) for p in paths]
    if pip_paths and any(is_heic_path(v) for v in pip_paths.values()):
        pip_paths = {k: _as_render_input(v) for k, v in pip_paths.items()}
    if track_paths and any(is_heic_path(v) for v in track_paths.values()):
        track_paths = {k: _as_render_input(v) for k, v in track_paths.items()}

    raw_clips = project.get("clips") or []
    metas: list[dict] = []
    for i, p in enumerate(paths):
        if not p:
            metas.append({})
            continue
        hint = None
        if i < len(raw_clips) and isinstance(raw_clips[i], dict):
            hint = "image" if str(raw_clips[i].get("kind")) == "image" else "video"
        metas.append(probe_media(p, ffmpeg, hint))

    norm = normalize_project(project, metas, paths)
    total = _num(norm.get("total"), 0.0) or timeline_duration(norm)

    first_path = next((p for p in paths if p), "")
    if out_path is None:
        base = (os.path.splitext(os.path.basename(first_path))[0] if first_path else "") or "shorts"
        folder = os.path.dirname(first_path) if first_path else os.getcwd()
        out_path = os.path.join(folder, f"{base}_shorts.mp4")
    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)

    # 자막을 그릴 수 있는 ffmpeg 인지 먼저 확인한다 (없으면 조용히 성공한 척하지 않는다)
    sub_support = subtitle_filter_support(ffmpeg)
    if norm["subtitles"] and not sub_support["ok"]:
        raise RenderError(
            f"이 ffmpeg 으로는 자막 {len(norm['subtitles'])}개를 그릴 수 없습니다 — "
            "빌드에 libass 자막 필터(ass/subtitles)가 없습니다. libass 포함 ffmpeg 로 다시 설치하거나 "
            "자막을 끄고 렌더하세요.")
    for warn in ([sub_support.get("warning")] if norm["subtitles"] else []):
        if warn:
            norm.setdefault("warnings", []).append(warn)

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
                            workdir=workdir, pip_paths=pip_paths or {}, sfx_dir=workdir,
                            track_paths=track_paths or {},
                            sub_filter=sub_support["filter"] or "ass")
        started = time.time()
        # stderr가 가득 차서 진행률 읽기가 멈추지 않도록 분리한다.
        with tempfile.TemporaryFile() as errors, subprocess.Popen(
                cmd, cwd=workdir, stdout=subprocess.PIPE, stderr=errors, text=True, bufsize=1) as proc:
            if process_cb:
                process_cb(proc)
            assert proc.stdout is not None
            for line in proc.stdout:
                pct = parse_progress(line, total)
                if pct is not None and progress_cb:
                    progress_cb(pct)
            code = proc.wait()
            if code:
                errors.seek(max(0, errors.tell() - 8192))
                err = errors.read().decode("utf-8", errors="replace")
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
            "subtitleFilter": sub_support["filter"],
            "pips": len(norm.get("pips") or []),
            "sfx": len(norm.get("sfx") or []),
            "tracks": int(norm.get("track_count") or 0),
            "layers": len(norm.get("layers") or []),
            "audioItems": len(norm.get("audio_items") or []),
            "bgRemoval": sum(1 for c in norm["clips"]
                             if (c.get("bg_remove") or {}).get("mask_path")
                             and (c.get("bg_remove") or {}).get("enabled")
                             and (c.get("bg_remove") or {}).get("mode") != "original"),
            "font": family,
            "warnings": norm.get("warnings") or [],
            "elapsed": round(time.time() - started, 2),
        }
    finally:
        if keep_workdir:
            print(f"[render] 작업 폴더 유지: {workdir}", file=sys.stderr)
        else:
            shutil.rmtree(workdir, ignore_errors=True)
        if heic_src_dir and not keep_workdir:
            shutil.rmtree(heic_src_dir, ignore_errors=True)


def load_project(path_or_obj) -> dict:
    if isinstance(path_or_obj, dict):
        return path_or_obj
    with open(path_or_obj, "r", encoding="utf-8") as fh:
        return json.load(fh)


def parse_pip_args(items: list[str] | None) -> dict:
    """["mediaId=경로", ...] → {mediaId: 경로}"""
    out: dict[str, str] = {}
    for raw in items or []:
        if not raw or "=" not in raw:
            continue
        mid, path = raw.split("=", 1)
        mid = mid.strip()
        path = path.strip()
        if mid and path and os.path.isfile(path):
            out[mid] = os.path.abspath(path)
    return out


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
    ap.add_argument("--pip", action="append", default=[], help="PIP 미디어 mediaId=경로 (반복)")
    ap.add_argument("--track", action="append", default=[],
                    help="v3 트랙 아이템 미디어 mediaId=경로 (반복)")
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
        sub_support = subtitle_filter_support(ffmpeg)
        info = {"ok": True, "ffmpeg": ffmpeg, "version": ffmpeg_version(ffmpeg),
                "ffprobe": find_ffprobe(ffmpeg), "font_family": family,
                "font_file": find_font_file(args.font_file), "font_dir": fdir,
                "warnings": [sub_support["warning"]] if sub_support["warning"] else [],
                "features": {"multiClip": True, "transitions": list(TRANSITION_TYPES),
                             "subtitlesAss": sub_support["assFilter"],
                             "assFilter": sub_support["assFilter"],
                             "subtitlesFilter": sub_support["subtitlesFilter"],
                             "subtitleFilter": sub_support["filter"],
                             "filters": ["eq"], "freeSubtitlePos": True, "bgm": True,
                             "visualEffects": list(VISUAL_EFFECTS), "chromaKey": True,
                             "pip": True, "sfx": list(SFX_KINDS), "keyframes": True,
                             "subtitleAnim": list(SUB_ANIMS), "audioFade": True,
                             "voicePresets": list(VOICE_PRESETS), "denoise": True,
                             "reverse": True, "freezeFrame": True,
                             "tracks": True, "videoLayers": True, "audioTracks": True}}
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0

    paths = list(args.clip or [])
    if not paths and args.video:
        paths = [args.video]

    if args.extract_audio and not paths:
        ap.print_help()
        return 2
    if not args.project:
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
                        bgm=args.bgm, pip_paths=parse_pip_args(args.pip),
                        track_paths=parse_pip_args(args.track))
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
                  + (f" · {result['tracks']}트랙({result['layers']}+{result['audioItems']})"
                     if result.get("tracks") else "")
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
