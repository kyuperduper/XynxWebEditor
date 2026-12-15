#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor — MCP 서버 (stdio · HTTP /mcp 공용)

이 파일 하나로 두 가지 방식으로 AI 클라이언트(Claude Desktop · Claude Code ·
Cursor · 기타 MCP 호스트)에 연결할 수 있다.

  1) 로컬 stdio  :  python3 local/mcp_server.py
  2) 원격 HTTP   :  local/server.py 의  POST /mcp  (Tailscale HTTPS 등)

구현 범위 (외부 패키지 없이 Python 3.8+ 표준 라이브러리만)
  · JSON-RPC 2.0 : initialize · notifications/initialized · ping · tools/list · tools/call
  · render.py(v2 멀티클립 스키마)와 100% 호환되는 툴 9종
  · 프로젝트 파일은 웹 편집기의 project.json(v2) 그대로 — 원자적 저장(임시 파일 → replace)
  · 렌더 진행률은 stderr 로만 출력한다(stdio 의 stdout 은 프로토콜 전용).

툴 목록
  inspect_media  create_project  get_project   add_clip      set_transition
  add_subtitle   set_bgm         render_video  extract_audio
  2차 확장 (AI·캡컷 패리티)
  add_sfx        set_effect      add_pip       set_subtitle_animation
  set_chromakey  auto_captions   remove_background
  list_tracks    add_track       set_track     add_track_item
  3차 확장 (로컬 미디어 폴더)
  list_media_dir  add_local_media_clip

문서: local/README.md §8, README.md §9
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import render as R  # noqa: E402  (같은 폴더의 렌더 엔진)
import ai as AI  # noqa: E402  (배경 제거 · 자동 자막 — 선택 패키지)
import sfx as SFX  # noqa: E402  (내장 효과음 12종)
import media_dir as MD  # noqa: E402  (지정 미디어 폴더 — XYNX_MEDIA_DIR)

SERVICE = "xynx-web-editor"
VERSION = "1.8.0"

# 지원하는 MCP 프로토콜 버전 (최신이 기본)
MCP_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
LATEST_PROTOCOL = MCP_VERSIONS[0]

ASPECTS = R.ASPECTS  # {"9:16": (1080, 1920), ...}
TRANSITION_TYPES = ("none", "fade", "dissolve", "wipeleft")
VISUAL_EFFECTS = R.VISUAL_EFFECTS
SUB_ANIMS = R.SUB_ANIMS
SFX_IDS = tuple(SFX.SFX_KINDS)
SFX_DURATIONS = dict(SFX.SFX_KINDS)
BG_MODES = ("original", "solid", "blur")
PIP_MIN, PIP_MAX = 0.3, 60.0
AUDIO_EXTS = (".m4a", ".mp3", ".wav", ".aac", ".flac", ".ogg", ".oga", ".opus",
              ".wma", ".aiff", ".aif", ".m4b", ".caf")
IMAGE_MAX_SECONDS = 60.0
CLIP_MIN_SECONDS = 0.1
SUBTITLE_MAX_CHARS = 240

# 웹 state.js 의 FILTER_PRESETS 와 같은 값 (프리뷰 Canvas = FFmpeg eq)
FILTER_PRESETS = {
    "none": {"brightness": 0.0, "contrast": 1.0, "saturation": 1.0},
    "vivid": {"brightness": 0.02, "contrast": 1.10, "saturation": 1.30},
    "cinema": {"brightness": -0.03, "contrast": 1.16, "saturation": 0.90},
    "mono": {"brightness": 0.0, "contrast": 1.08, "saturation": 0.0},
    "soft": {"brightness": 0.04, "contrast": 0.95, "saturation": 0.92},
    "punch": {"brightness": 0.0, "contrast": 1.25, "saturation": 1.18},
}

_FFMPEG: str | None = None


class ToolError(Exception):
    """툴 입력/실행 오류 — JSON-RPC 오류가 아니라 isError 결과로 돌려준다."""

    def __init__(self, message: str, payload: dict | None = None):
        super().__init__(message)
        self.payload = payload or {}


# ---------------------------------------------------------------------------
# 작은 유틸
# ---------------------------------------------------------------------------

def _ffmpeg() -> str:
    global _FFMPEG
    if not _FFMPEG:
        _FFMPEG = R.find_ffmpeg()
    return _FFMPEG


def _abs(path: str) -> str:
    return os.path.abspath(os.path.expanduser(str(path)))


# ---------------------------------------------------------------------------
# 프로젝트 파일 경로 제한
#   MCP 도구는 프로젝트 JSON 만 읽고 쓴다. 임의 경로(..·절대경로·심볼릭 링크)로
#   기기 안의 다른 파일을 건드리지 못하도록 허용 폴더 아래 .json 만 받는다.
#   허용 폴더: XYNX_PROJECT_ROOT (여러 개는 ':' 또는 ',' 구분)
#              — 미설정 시 현재 작업 폴더 · 저장소 · 홈 · 임시 폴더
# ---------------------------------------------------------------------------

PROJECT_EXTENSIONS = (".json",)
# 허용 폴더 안이라도 자격 증명·설정이 모인 숨김 폴더는 건드리지 않는다
DENIED_SEGMENTS = {".ssh", ".aws", ".gnupg", ".kube", ".docker", ".password-store",
                   ".config", ".gnome", ".mozilla", ".git"}


def project_roots(env=None) -> list:
    env = env if env is not None else os.environ
    raw = (env.get("XYNX_PROJECT_ROOT") or env.get("XYNX_WORKSPACE") or "").strip()
    roots = []
    if raw:
        for item in re.split(r"[:,]", raw):
            item = item.strip()
            if item:
                roots.append(os.path.realpath(_abs(item)))
    if not roots:
        for cand in (os.getcwd(), HERE, os.path.dirname(HERE),
                     os.path.expanduser("~"), tempfile.gettempdir()):
            try:
                roots.append(os.path.realpath(cand))
            except OSError:
                continue
    return roots


def guard_project_path(path: str, env=None) -> str:
    """프로젝트 파일 경로를 검사해 절대 경로를 돌려준다 (허용 밖이면 ToolError)."""
    full = _abs(path)
    ext = os.path.splitext(full)[1].lower()
    if ext not in PROJECT_EXTENSIONS:
        raise ToolError("프로젝트 파일은 .json 만 다룹니다 (받은 경로: "
                        + full + "). project_path 를 .json 파일로 지정하세요.")
    real = os.path.realpath(full)
    for part in real.split(os.sep):
        if part.lower() in DENIED_SEGMENTS:
            raise ToolError("자격 증명·설정 폴더는 MCP 로 열 수 없습니다: " + real)
    for root in project_roots(env):
        if real == root or real.startswith(root.rstrip(os.sep) + os.sep):
            return full
    roots = ", ".join(project_roots(env)[:4])
    raise ToolError("허용된 작업 폴더 밖의 경로입니다: " + real
                    + " — 허용: " + roots
                    + " …  다른 폴더를 쓰려면 XYNX_PROJECT_ROOT 로 지정하세요.")


# ---------------------------------------------------------------------------
# 출력·입력 미디어 경로 제한 (M2)
#   render_video·extract_audio 가 받는 출력 경로도 프로젝트와 같은 허용 폴더 안,
#   정해진 확장자만 쓴다. 이미 있는 파일은 overwrite=true 일 때만 덮어쓴다.
#   extract_audio 의 원본도 허용 폴더 안의 미디어 확장자만 연다.
# ---------------------------------------------------------------------------

VIDEO_OUTPUT_EXTENSIONS = (".mp4", ".mov", ".m4v")
MEDIA_INPUT_EXTENSIONS = (
    ".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi", ".mts", ".m2ts", ".ts",
    ".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".oga", ".opus",
)


def _inside_roots(real: str, env=None) -> bool:
    for root in project_roots(env):
        if real == root or real.startswith(root.rstrip(os.sep) + os.sep):
            return True
    return False


def _denied_segment(real: str) -> bool:
    return any(part.lower() in DENIED_SEGMENTS for part in real.split(os.sep))


def guard_output_path(path: str, extensions, field: str, overwrite: bool = False, env=None) -> str:
    """출력 파일 경로를 검사해 절대 경로를 돌려준다 (허용 밖·확장자 불일치·덮어쓰기면 ToolError)."""
    raw = str(path or "").strip()
    if not raw:
        raise ToolError(f"{field} 가 비었습니다.")
    full = _abs(raw)
    ext = os.path.splitext(full)[1].lower()
    if ext not in tuple(extensions):
        raise ToolError(f"{field} 는 {', '.join(extensions)} 파일이어야 합니다 (받은 경로: {full}).")
    real = os.path.realpath(full)
    if _denied_segment(real):
        raise ToolError(f"{field} 를 자격 증명·설정 폴더 안에 쓸 수 없습니다: {real}")
    if not _inside_roots(real, env):
        roots = ", ".join(project_roots(env)[:4])
        raise ToolError(f"{field} 가 허용된 작업 폴더 밖입니다: {real} — 허용: {roots} … "
                        "다른 폴더를 쓰려면 XYNX_PROJECT_ROOT 로 지정하세요.")
    if os.path.isdir(real):
        raise ToolError(f"{field} 가 폴더입니다: {real}")
    if os.path.lexists(full) and not overwrite:
        raise ToolError(f"{field} 에 이미 파일이 있습니다: {full} — 덮어쓰려면 overwrite=true 를 함께 주세요.",
                        {"code": "exists"})
    return full


def guard_media_input(path: str, field: str = "media_path", env=None) -> str:
    """원본 미디어 경로를 검사해 절대 경로를 돌려준다."""
    full = _abs(str(path or ""))
    ext = os.path.splitext(full)[1].lower()
    if ext not in MEDIA_INPUT_EXTENSIONS:
        raise ToolError(f"{field} 는 영상·오디오 파일이어야 합니다 (받은 경로: {full}).")
    real = os.path.realpath(full)
    if _denied_segment(real):
        raise ToolError(f"{field} 는 자격 증명·설정 폴더 안의 파일을 열 수 없습니다: {real}")
    if not _inside_roots(real, env):
        roots = ", ".join(project_roots(env)[:4])
        raise ToolError(f"{field} 가 허용된 작업 폴더 밖입니다: {real} — 허용: {roots} … "
                        "다른 폴더를 쓰려면 XYNX_PROJECT_ROOT 로 지정하세요.")
    return full


def _num(value, default: float, lo: float | None = None, hi: float | None = None) -> float:
    if value is None or isinstance(value, bool):
        return default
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


def _int(value, default: int, lo: int | None = None, hi: int | None = None) -> int:
    return int(round(_num(value, float(default), lo, hi)))


def _bool(value, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    return str(value).strip().lower() in ("1", "true", "yes", "y", "on")


def _hex(value, default: str = "#FFFFFF") -> str:
    s = str(value or "").strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", s):
        return s.upper()
    if re.fullmatch(r"#[0-9a-fA-F]{3}", s):
        return ("#" + "".join(c * 2 for c in s[1:])).upper()
    return default


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _arg(args: dict, name: str, required: bool = True):
    if name in args and args[name] is not None:
        return args[name]
    if required:
        raise ToolError(f"'{name}' 파라미터가 필요합니다.")
    return None


def _clip_duration(clip: dict) -> float:
    start = _num(clip.get("start"), 0.0)
    end = _num(clip.get("end"), 0.0)
    speed = _num(clip.get("speed"), 1.0, 0.25, 4.0)
    return max(0.0, (end - start) / max(0.01, speed))


def _transition_effective(clips: list[dict], index: int) -> float:
    """clip[index] → clip[index+1] 전환의 실제 길이 (웹·FFmpeg 과 같은 규칙)."""
    if index < 0 or index + 1 >= len(clips):
        return 0.0
    tr = clips[index].get("transition") or {}
    if str(tr.get("type") or "none") not in TRANSITION_TYPES or tr.get("type") == "none":
        return 0.0
    limit = min(R.TRANSITION_MAX, _clip_duration(clips[index]) * 0.5,
                _clip_duration(clips[index + 1]) * 0.5)
    if limit < R.TRANSITION_MIN:
        return 0.0
    return round(min(_num(tr.get("duration"), R.DEFAULT_TRANSITION_DURATION,
                          R.TRANSITION_MIN, R.TRANSITION_MAX), limit), 3)


# ---------------------------------------------------------------------------
# v3 트랙 헬퍼 (MCP 가 만든 project.json 도 웹 편집기와 같은 구조를 갖게 한다)
# ---------------------------------------------------------------------------

TRACK_TYPES = ("video", "audio", "subtitle")


def _ensure_tracks(project: dict) -> list[dict]:
    """코어 트랙(V1·S1·A1·SFX)을 보장하고 이름·순서를 정리한다."""
    tracks = [t for t in (project.get("tracks") or []) if isinstance(t, dict) and t.get("type") in TRACK_TYPES]
    project["tracks"] = tracks

    def core(marker: str, ttype: str) -> dict:
        for t in tracks:
            if t.get("legacy") == marker:
                t["type"] = ttype
                return t
        t = {"id": "trk_" + uuid.uuid4().hex[:7], "type": ttype, "name": "", "order": 1,
             "muted": False, "solo": False, "hidden": False, "locked": False,
             "legacy": marker, "items": []}
        tracks.append(t)
        return t

    v1 = core("clips", "video")
    s1 = core("subtitles", "subtitle")
    a1 = core("bgm", "audio")
    a2 = core("sfx", "audio")
    v1["items"] = project.setdefault("clips", [])
    s1["items"] = project.setdefault("subtitles", [])
    bgm = project.get("bgm") or {}
    a1["items"] = [bgm] if (bgm.get("mediaId") or bgm.get("path")) else []
    a2["items"] = project.setdefault("sfx", [])

    prefix = {"video": "V", "audio": "A", "subtitle": "S"}
    for ttype in TRACK_TYPES:
        group = [t for t in tracks if t.get("type") == ttype]
        pinned = {"video": v1, "audio": a1, "subtitle": s1}[ttype]
        rest = [t for t in group if t is not pinned and not (ttype == "audio" and t is a2)]
        rest.sort(key=lambda t: _num(t.get("order"), 1))
        ordered = [pinned] + rest + ([a2] if ttype == "audio" else [])
        for i, t in enumerate(ordered):
            t["order"] = i + 1
            t["id"] = t.get("id") or ("trk_" + uuid.uuid4().hex[:7])
            t["items"] = t.get("items") if isinstance(t.get("items"), list) else []
            t["name"] = ("SFX" if t.get("legacy") == "sfx" else f"{prefix[ttype]}{i + 1}")
            for k in ("muted", "solo", "hidden", "locked"):
                t[k] = bool(t.get(k))
    project["tracks"] = ([t for t in tracks if t.get("type") == "video"]
                         + [t for t in tracks if t.get("type") == "subtitle"]
                         + [t for t in tracks if t.get("type") == "audio"])
    return project["tracks"]


def _find_track(project: dict, ref) -> dict:
    """id 또는 이름(V2·A2…)으로 트랙을 찾는다."""
    text = str(ref or "").strip()
    if not text:
        raise ToolError("track(id 또는 이름)이 필요합니다.")
    for t in _ensure_tracks(project):
        if text in (str(t.get("id")), str(t.get("name"))):
            return t
    raise ToolError(f"트랙을 찾지 못했습니다: {text} (list_tracks 로 이름을 확인하세요)")


def _item_duration(item: dict) -> float:
    if item.get("duration") is not None:
        return max(0.05, _num(item.get("duration"), 1.0))
    kind = str(item.get("kind") or "video")
    speed = _num(item.get("speed"), 1.0, 0.25, 4.0)
    start = _num(item.get("start"), 0.0)
    end = _num(item.get("end"), start + 1.0)
    if kind in ("image", "freeze", "motion"):
        return max(0.05, end - start)
    return max(0.05, (end - start) / speed)

def _timeline_total(project: dict) -> float:
    """프로젝트 총 길이 — v62 규칙: 전환은 경계에 걸치고 **길이를 바꾸지 않는다**.
    (예전에는 전환 길이만큼 빼서 render.py 결과(Σdur)와 0.5초씩 어긋났다)"""
    clips = [c for c in (project.get("clips") or []) if isinstance(c, dict)]
    total = 0.0
    for clip in clips:
        total += _clip_duration(clip)
    for t in project.get("tracks") or []:
        if not isinstance(t, dict) or str(t.get("type")) not in ("video", "audio"):
            continue
        if str(t.get("legacy") or "") in ("clips", "bgm", "sfx"):
            continue
        for it in t.get("items") or []:
            if not isinstance(it, dict):
                continue
            start = _num(it.get("tlStart"), 0.0) if str(t.get("type")) == "video" else _num(it.get("start"), 0.0)
            total = max(total, start + _item_duration(it))
    for p in project.get("pips") or []:
        if isinstance(p, dict):
            total = max(total, _num(p.get("start"), 0.0) + _num(p.get("duration"), 0.0))
    return max(0.0, round(total, 3))


# ---------------------------------------------------------------------------
# 프로젝트 파일 입출력 (원자적 저장 · v2 스키마 유지)
# ---------------------------------------------------------------------------

def _read_project(path: str) -> tuple[dict, str]:
    full = guard_project_path(path)
    if not os.path.isfile(full):
        raise ToolError(f"프로젝트 파일을 찾을 수 없습니다: {full}")
    try:
        with open(full, "r", encoding="utf-8") as fh:
            project = json.load(fh)
    except (ValueError, UnicodeDecodeError) as exc:
        raise ToolError(f"project.json 을 읽지 못했습니다 ({exc}): {full}") from exc
    except OSError as exc:
        raise ToolError(f"project.json 을 열지 못했습니다 ({exc}): {full}") from exc
    if not isinstance(project, dict):
        raise ToolError("project.json 형식이 올바르지 않습니다 (JSON 객체가 아님).")
    if not isinstance(project.get("clips"), list):
        # v1(segments) 프로젝트는 이 서버의 편집 대상이 아니다 — 덮어쓰지 않고 알린다.
        if project.get("segments"):
            raise ToolError("v1(segments) 프로젝트입니다. create_project 로 v2 프로젝트를 새로 만드세요.")
        project["clips"] = []
    if not isinstance(project.get("subtitles"), list):
        project["subtitles"] = []
    if not isinstance(project.get("pips"), list):
        project["pips"] = []
    if not isinstance(project.get("sfx"), list):
        project["sfx"] = []
    if not isinstance(project.get("bgm"), dict):
        project["bgm"] = _default_bgm()
    if not isinstance(project.get("audio"), dict):
        project["audio"] = {"volume": 1, "muted": False}
    project.setdefault("app", "shorts-editor")
    project.setdefault("version", 3)
    _ensure_tracks(project)
    return project, full


def _write_project(project: dict, path: str) -> None:
    path = guard_project_path(path)
    folder = os.path.dirname(path) or "."
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".project_", suffix=".json", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(project, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _default_bgm() -> dict:
    return {"volume": 0.35, "loop": True, "muted": False, "name": "", "mediaId": "",
            "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0}


def _default_clip(**values) -> dict:
    clip = {
        "id": "clip_" + uuid.uuid4().hex[:8],
        "kind": "video",
        "mediaId": "",
        "name": "",
        "path": "",
        "width": 0,
        "height": 0,
        "sourceDuration": 0,
        "start": 0,
        "end": 0,
        "speed": 1.0,
        "volume": 1.0,
        "muted": False,
        "crop": {"zoom": 1.0, "panX": 0.0, "panY": 0.0},
        "filter": {"preset": "none", "brightness": 0.0, "contrast": 1.0, "saturation": 1.0},
        "transition": {"type": "none", "duration": R.DEFAULT_TRANSITION_DURATION},
        "visual": {"effect": "none", "intensity": 1.0},
        "chroma": dict(R.CHROMA_DEFAULT),
        "bgRemove": {"enabled": False, "mode": "blur", "color": "#101014", "feather": 0.35,
                     "maskPath": ""},
        "fadeIn": 0.0, "fadeOut": 0.0, "voice": "none", "denoise": False,
        "reverse": False, "freezeAt": 0.0, "opacity": 1.0, "keyframes": [], "speedCurve": None,
    }
    clip.update(values)
    return clip


# ---------------------------------------------------------------------------
# 미디어 프로빙 (영상·이미지·오디오)
# ---------------------------------------------------------------------------

def _probe_audio(path: str) -> dict:
    """ffprobe 없이 `ffmpeg -i` 출력으로 오디오 메타데이터를 읽는다."""
    ff = _ffmpeg()
    proc = subprocess.run([ff, "-hide_banner", "-nostdin", "-i", path],
                          capture_output=True, text=True, timeout=120)
    text = proc.stderr or ""
    if not os.path.isfile(path):
        raise ToolError(f"미디어 파일을 찾을 수 없습니다: {path}")
    if "Audio:" not in text:
        raise ToolError("오디오 스트림을 읽지 못했습니다. 지원되는 오디오 형식인지 확인하세요.")
    dur_m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
    seconds = 0.0
    if dur_m:
        seconds = int(dur_m.group(1)) * 3600 + int(dur_m.group(2)) * 60 + float(dur_m.group(3))
    line = next((l for l in text.splitlines() if " Audio:" in l), "")
    rate_m = re.search(r"(\d+)\s*Hz", line)
    ch_m = re.search(r"Hz,\s*([a-z0-9(). ]+?),\s*", line)
    br_m = re.search(r"(\d+)\s*kb/s", line)
    ch = (ch_m.group(1).strip() if ch_m else "")
    return {
        "kind": "audio",
        "path": path,
        "name": os.path.basename(path),
        "width": 0,
        "height": 0,
        "duration": round(seconds, 3),
        "fps": 0.0,
        "has_audio": True,
        "rotation": 0,
        "sampleRate": int(rate_m.group(1)) if rate_m else 0,
        "channels": ch,
        "bitrateKbps": int(br_m.group(1)) if br_m else 0,
        "bytes": os.path.getsize(path),
    }


def _probe_media(path: str) -> dict:
    full = _abs(path)
    if not os.path.isfile(full):
        raise ToolError(f"미디어 파일을 찾을 수 없습니다: {full}")
    ext = os.path.splitext(full)[1].lower()
    if ext in AUDIO_EXTS and ext not in R.IMAGE_EXT:
        return _probe_audio(full)
    try:
        meta = R.probe_media(full, _ffmpeg())
    except R.RenderError as exc:
        # 확장자가 영상이지만 오디오 전용 파일인 경우(예: .mp4 컨테이너의 오디오) 폴백
        try:
            return _probe_audio(full)
        except ToolError:
            raise ToolError(str(exc)) from exc
    meta = dict(meta)
    if meta.get("kind") == "image":
        meta["fps"] = 0.0  # 사진에는 프레임레이트가 없다 (ffmpeg 기본값 25 를 그대로 쓰지 않는다)
    meta["name"] = os.path.basename(full)
    meta["bytes"] = os.path.getsize(full)
    meta["aspect"] = ("%.4g:%.4g" % (meta["width"], meta["height"])) if meta.get("width") else ""
    return meta


# ---------------------------------------------------------------------------
# 툴 1 — inspect_media
# ---------------------------------------------------------------------------

def tool_inspect_media(args: dict) -> dict:
    path = _arg(args, "path")
    meta = _probe_media(str(path))
    return {"ok": True, **meta}


# ---------------------------------------------------------------------------
# 툴 2 — create_project
# ---------------------------------------------------------------------------

def tool_create_project(args: dict) -> dict:
    path = _abs(_arg(args, "project_path"))
    aspect = str(args.get("aspect") or R.DEFAULT_ASPECT).strip()
    if aspect not in ASPECTS:
        raise ToolError(f"aspect 는 {', '.join(ASPECTS)} 중 하나여야 합니다 (받은 값: {aspect!r}).")
    fps = _num(args.get("fps"), 30, 1, 120)
    if os.path.exists(path):
        raise ToolError(f"이미 파일이 있습니다: {path} — 덮어쓰지 않았습니다. "
                        "새 경로를 쓰거나 기존 파일을 직접 지우세요.")
    width, height = ASPECTS[aspect]
    project = {
        "app": "shorts-editor",
        "version": 3,
        "aspect": aspect,
        "output": {"width": width, "height": height, "fps": round(fps, 3), "crf": 18,
                   "preset": "medium"},
        "clips": [],
        "audio": {"volume": 1, "muted": False},
        "bgm": _default_bgm(),
        "subtitles": [],
        "pips": [],
        "sfx": [],
        "tracks": [],
        "createdAt": _now(),
    }
    _ensure_tracks(project)
    _write_project(project, path)
    return {"ok": True, "project_path": path, "aspect": aspect, "width": width,
            "height": height, "fps": round(fps, 3), "clips": 0, "duration": 0.0,
            "createdAt": project["createdAt"]}


# ---------------------------------------------------------------------------
# 툴 3 — get_project
# ---------------------------------------------------------------------------

def tool_get_project(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    clips = [c for c in project.get("clips") or [] if isinstance(c, dict)]
    subtitles = [s for s in project.get("subtitles") or [] if isinstance(s, dict)]
    bgm = project.get("bgm") or {}
    out = project.get("output") or {}
    summary = []
    for i, c in enumerate(clips):
        summary.append({
            "index": i,
            "id": c.get("id") or "",
            "kind": c.get("kind") or "video",
            "name": c.get("name") or os.path.basename(str(c.get("path") or "")),
            "path": c.get("path") or "",
            "width": int(_num(c.get("width"), 0)),
            "height": int(_num(c.get("height"), 0)),
            "sourceStart": round(_num(c.get("start"), 0), 3),
            "sourceEnd": round(_num(c.get("end"), 0), 3),
            "sourceDuration": round(_num(c.get("sourceDuration"), 0), 3),
            "speed": round(_num(c.get("speed"), 1, 0.25, 4), 3),
            "duration": round(_clip_duration(c), 3),
            "volume": round(_num(c.get("volume"), 1, 0, 1), 3),
            "muted": bool(c.get("muted")),
            "crop": c.get("crop") or {"zoom": 1, "panX": 0, "panY": 0},
            "filter": c.get("filter") or {"preset": "none", "brightness": 0,
                                          "contrast": 1, "saturation": 1},
            "transition": c.get("transition") or {"type": "none", "duration": 0},
            "transitionEffective": _transition_effective(clips, i),
            "visual": c.get("visual") or {"effect": "none", "intensity": 1},
            "chroma": c.get("chroma") or dict(R.CHROMA_DEFAULT),
            "bgRemove": c.get("bgRemove") or {"enabled": False, "mode": "blur"},
            "fadeIn": _num(c.get("fadeIn"), 0), "fadeOut": _num(c.get("fadeOut"), 0),
            "opacity": _num(c.get("opacity"), 1),
            "keyframes": len(c.get("keyframes") or []),
        })
    total = _timeline_total(project)
    warnings = []
    for i, c in enumerate(clips):
        if not c.get("path"):
            warnings.append(f"클립 {i} 에 파일 경로(path)가 없습니다 — render_video 가 이 클립을 찾지 못합니다.")
        elif not os.path.isfile(str(c["path"])):
            warnings.append(f"클립 {i} 파일이 없습니다: {c['path']}")
    if bgm.get("path") and not os.path.isfile(str(bgm["path"])):
        warnings.append(f"BGM 파일이 없습니다: {bgm['path']}")
    return {
        "ok": True,
        "project_path": path,
        "app": project.get("app") or "shorts-editor",
        "version": project.get("version") or 2,
        "aspect": project.get("aspect") or R.DEFAULT_ASPECT,
        "output": {"width": int(_num(out.get("width"), 1080)),
                   "height": int(_num(out.get("height"), 1920)),
                   "fps": _num(out.get("fps"), 30), "crf": _num(out.get("crf"), 18),
                   "preset": out.get("preset") or "medium"},
        "duration": total,
        "clipCount": len(clips),
        "subtitleCount": len(subtitles),
        "pipCount": len(project.get("pips") or []),
        "sfxCount": len(project.get("sfx") or []),
        "hasBgm": bool(bgm.get("path") or bgm.get("name")) and not bool(bgm.get("muted")),
        "audio": {"volume": _num((project.get("audio") or {}).get("volume"), 1),
                  "muted": bool((project.get("audio") or {}).get("muted"))},
        "tracks": [_track_summary(t) for t in _ensure_tracks(project)],
        "clips": summary,
        "pips": [{"index": i, "id": p.get("id") or "", "name": p.get("name") or "",
                  "kind": p.get("kind") or "image", "path": p.get("path") or "",
                  "start": _num(p.get("start"), 0), "duration": _num(p.get("duration"), 3),
                  "x": _num(p.get("x"), 0.5), "y": _num(p.get("y"), 0.5),
                  "scale": _num(p.get("scale"), 0.35), "opacity": _num(p.get("opacity"), 1),
                  "bgRemove": p.get("bgRemove") or {"enabled": False, "mode": "blur"}}
                 for i, p in enumerate(project.get("pips") or []) if isinstance(p, dict)],
        "sfx": [{"index": i, "kind": s2.get("kind") or "", "start": _num(s2.get("start"), 0),
                 "duration": _num(s2.get("duration"), 0), "volume": _num(s2.get("volume"), 0.8)}
                for i, s2 in enumerate(project.get("sfx") or []) if isinstance(s2, dict)],
        "subtitles": subtitles,
        "bgm": {"volume": _num(bgm.get("volume"), 0.35), "loop": bool(bgm.get("loop", True)),
                "muted": bool(bgm.get("muted")), "name": bgm.get("name") or "",
                "path": bgm.get("path") or "", "duration": _num(bgm.get("duration"), 0),
                "trackStart": _num(bgm.get("trackStart"), 0),
                "trimStart": _num(bgm.get("trimStart"), 0),
                "trimEnd": _num(bgm.get("trimEnd"), 0)},
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 툴 4 — add_clip
# ---------------------------------------------------------------------------

def tool_add_clip(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    media_arg = _arg(args, "media_path")
    meta = _probe_media(str(media_arg))
    if meta["kind"] == "audio":
        raise ToolError("오디오 파일은 클립이 아니라 BGM 으로 넣습니다 — set_bgm(audio_path=...) 을 쓰세요.")
    kind = "image" if meta["kind"] == "image" else "video"
    speed = _num(args.get("speed"), 1.0, 0.25, 4.0)
    preset = str(args.get("color_preset") or "none").strip().lower()
    if preset not in FILTER_PRESETS:
        raise ToolError(f"color_preset 은 {', '.join(FILTER_PRESETS)} 중 하나여야 합니다 "
                        f"(받은 값: {preset!r}).")
    zoom = _num(args.get("zoom"), 1.0, 1.0, 4.0)
    pan_x = _num(args.get("pan_x"), 0.0, -1.0, 1.0)
    pan_y = _num(args.get("pan_y"), 0.0, -1.0, 1.0)

    source_duration = _num(meta.get("duration"), 0.0)
    warnings: list[str] = []
    if kind == "video":
        if source_duration <= 0:
            raise ToolError("영상 길이를 읽지 못했습니다 — 파일이 손상되지 않았는지 확인하세요.")
        start = _num(args.get("src_start"), 0.0, 0.0, max(0.0, source_duration - CLIP_MIN_SECONDS))
        if start >= source_duration - CLIP_MIN_SECONDS:
            raise ToolError(f"src_start({start:.2f}s) 가 영상 길이({source_duration:.2f}s)보다 뒤입니다.")
        end_raw = args.get("src_end")
        end = source_duration if end_raw is None else _num(end_raw, source_duration, 0.0)
        if end > source_duration:
            warnings.append(f"src_end({end:.2f}s) 를 영상 길이({source_duration:.2f}s)로 줄였습니다.")
            end = source_duration
        if end - start < CLIP_MIN_SECONDS:
            raise ToolError(f"클립 길이가 너무 짧습니다 ({end - start:.2f}s) — src_start < src_end 여야 합니다.")
        display = round((end - start) / speed, 3)
    else:
        start = 0.0
        length = _num(args.get("src_end"), 3.0, 0.2, IMAGE_MAX_SECONDS)
        if args.get("src_start") not in (None, 0, 0.0):
            warnings.append("사진 클립은 src_start 를 쓰지 않습니다 (start=0).")
        end = round(length, 3)
        display = round(length / speed, 3)
        warnings.append(f"사진 클립은 {end:.2f}초 동안 표시됩니다 (src_end = 표시 길이).")

    f = FILTER_PRESETS[preset]
    clip = _default_clip(
        kind=kind,
        name=os.path.basename(meta["path"]),
        path=meta["path"],
        width=int(_num(meta.get("width"), 0)),
        height=int(_num(meta.get("height"), 0)),
        sourceDuration=round(source_duration if kind == "video" else 0.0, 3),
        start=round(start, 3),
        end=round(end, 3),
        speed=round(speed, 3),
        volume=1.0,
        muted=False,
        crop={"zoom": round(zoom, 3), "panX": round(pan_x, 3), "panY": round(pan_y, 3)},
        filter={"preset": preset, **f},
        transition={"type": "none", "duration": R.DEFAULT_TRANSITION_DURATION},
    )
    project["clips"].append(clip)
    _write_project(project, path)
    return {
        "ok": True,
        "clip_index": len(project["clips"]) - 1,
        "clip": {"id": clip["id"], "kind": kind, "name": clip["name"], "path": clip["path"],
                 "start": clip["start"], "end": clip["end"], "speed": clip["speed"],
                 "duration": display, "color_preset": preset,
                 "crop": clip["crop"], "width": clip["width"], "height": clip["height"]},
        "clipCount": len(project["clips"]),
        "duration": _timeline_total(project),
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 툴 5 — set_transition
# ---------------------------------------------------------------------------

def tool_set_transition(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    clips = [c for c in project.get("clips") or [] if isinstance(c, dict)]
    if not clips:
        raise ToolError("클립이 없습니다 — add_clip 으로 먼저 미디어를 넣으세요.")
    index = _int(_arg(args, "clip_index"), 0)
    if not 0 <= index < len(clips):
        raise ToolError(f"clip_index 는 0~{len(clips) - 1} 범위여야 합니다 (받은 값: {index}).")
    if index == len(clips) - 1:
        raise ToolError(f"클립 {index} 는 마지막이라 뒤에 전환할 클립이 없습니다. "
                        f"0~{len(clips) - 2} 중에서 고르세요.")
    ttype = str(args.get("type") or "dissolve").strip().lower()
    if ttype not in TRANSITION_TYPES:
        raise ToolError(f"type 은 {', '.join(TRANSITION_TYPES)} 중 하나여야 합니다 (받은 값: {ttype!r}).")
    duration = _num(args.get("duration"), R.DEFAULT_TRANSITION_DURATION,
                    R.TRANSITION_MIN, R.TRANSITION_MAX)
    clips[index]["transition"] = {"type": ttype, "duration": round(duration, 3)}
    _write_project(project, path)
    effective = _transition_effective(clips, index)
    warnings = []
    if ttype != "none" and effective < R.TRANSITION_MIN:
        warnings.append("인접 클립이 짧아 전환이 실제로는 적용되지 않습니다(0.1초 미만).")
    elif ttype != "none" and effective < duration:
        warnings.append(f"클립 길이의 절반 제한으로 전환 길이가 {effective:.2f}초로 줄었습니다.")
    return {
        "ok": True, "clip_index": index,
        "from": {"index": index, "name": clips[index].get("name") or "",
                 "duration": round(_clip_duration(clips[index]), 3)},
        "to": {"index": index + 1, "name": clips[index + 1].get("name") or "",
               "duration": round(_clip_duration(clips[index + 1]), 3)},
        "transition": {"type": ttype, "duration": round(duration, 3)},
        "effectiveDuration": effective,
        "duration": _timeline_total(project),
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 툴 6 — add_subtitle
# ---------------------------------------------------------------------------

def tool_add_subtitle(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    text = str(_arg(args, "text")).strip()
    if not text:
        raise ToolError("자막 text 가 비어 있습니다.")
    warnings = []
    if len(text) > SUBTITLE_MAX_CHARS:
        text = text[:SUBTITLE_MAX_CHARS]
        warnings.append(f"자막은 {SUBTITLE_MAX_CHARS}자까지만 저장됩니다(웹 편집기와 동일).")
    total = _timeline_total(project)
    start = _num(_arg(args, "start"), 0.0, 0.0)
    end = _num(_arg(args, "end"), start + 2.0)
    if total > 0 and start >= total - 0.05:
        raise ToolError(f"자막 시작({start:.2f}s)이 타임라인 길이({total:.2f}s)보다 뒤입니다.")
    if end <= start:
        raise ToolError(f"end({end:.2f}s) 는 start({start:.2f}s) 보다 커야 합니다.")
    if total > 0 and end > total:
        warnings.append(f"자막 끝을 타임라인 길이({total:.2f}s)로 줄였습니다.")
        end = total
    if end - start < 0.1:
        raise ToolError("자막 길이가 0.1초 미만입니다.")
    x = _num(args.get("x"), 0.5, 0.0, 1.0)
    y = _num(args.get("y"), 0.78, 0.0, 1.0)
    font_size = _int(args.get("font_size"), 64, 16, 200)
    color = _hex(args.get("color"), "#FFFFFF")
    position = "top" if y < 0.33 else ("middle" if y < 0.66 else "bottom")
    subtitle = {
        "id": "sub_" + uuid.uuid4().hex[:8],
        "start": round(start, 3),
        "end": round(end, 3),
        "text": text,
        "position": position,
        "x": round(x, 4),
        "y": round(y, 4),
        "fontSize": font_size,
        "color": color,
        "bold": True,
        "background": "box",
        "bgColor": "#000000",
        "bgOpacity": 0.55,
    }
    project["subtitles"].append(subtitle)
    _write_project(project, path)
    return {"ok": True, "subtitle": subtitle, "subtitleCount": len(project["subtitles"]),
            "duration": total, "warnings": warnings}


# ---------------------------------------------------------------------------
# 툴 7 — set_bgm
# ---------------------------------------------------------------------------

def tool_set_bgm(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    media = _abs(_arg(args, "audio_path"))
    meta = _probe_media(media)
    if not meta.get("has_audio"):
        raise ToolError(f"오디오 트랙이 없는 파일입니다: {media}")
    volume = _num(args.get("volume"), R.DEFAULT_BGM["volume"], 0.0, 1.0)
    loop = _bool(args.get("loop"), True)
    track_start = _num(args.get("track_start"), 0.0, 0.0)
    bgm = _default_bgm()
    bgm.update({
        "volume": round(volume, 3),
        "loop": loop,
        "muted": False,
        "name": os.path.basename(media),
        "path": media,
        "duration": round(_num(meta.get("duration"), 0.0), 3),
        "trackStart": round(track_start, 3),
    })
    project["bgm"] = bgm
    _write_project(project, path)
    result = {"ok": True, "bgm": {k: bgm[k] for k in ("name", "path", "volume", "loop",
                                                      "duration", "trackStart")},
              "duration": _timeline_total(project)}
    total = _timeline_total(project)
    if not loop and track_start + bgm["duration"] < total - 0.05:
        result["warnings"] = [f"BGM({bgm['duration']:.2f}s)이 타임라인({total:.2f}s)보다 짧고 loop=false 라 "
                              "뒷부분은 무음이 됩니다."]
    return result


# ---------------------------------------------------------------------------
# 툴 8 — render_video
# ---------------------------------------------------------------------------

def tool_render_video(args: dict, emit=None, progress_token=None) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    clips = [c for c in project.get("clips") or [] if isinstance(c, dict)]
    # V1 클립이 없어도 V2·V3 레이어나 PIP 가 있으면 검정 베이스 위에 합쳐 렌더한다
    has_layer = False
    for t in project.get("tracks") or []:
        if not isinstance(t, dict) or str(t.get("type")) not in ("video", "audio"):
            continue
        if str(t.get("legacy") or "") in ("clips", "bgm", "sfx"):
            continue
        if any(isinstance(it, dict) and str(it.get("mediaId") or "") for it in t.get("items") or []):
            has_layer = True
            break
    has_pip = any(isinstance(p, dict) and str(p.get("mediaId") or "")
                  for p in (project.get("pips") or []))
    if not clips and not has_layer and not has_pip:
        raise ToolError("클립이 없습니다 — add_clip 으로 미디어를 넣은 뒤 렌더하세요.")
    paths: list[str] = []
    missing: list[str] = []
    for i, clip in enumerate(clips):
        p = str(clip.get("path") or "").strip()
        if not p:
            missing.append(f"{i}번(경로 없음)")
        elif not os.path.isfile(p):
            missing.append(f"{i}번({p})")
        else:
            paths.append(p)
    if missing:
        raise ToolError("다음 클립 파일을 찾지 못했습니다: " + ", ".join(missing))
    out = guard_output_path(_arg(args, "output_mp4"), VIDEO_OUTPUT_EXTENSIONS, "output_mp4",
                            overwrite=_bool(args.get("overwrite")))
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)

    bgm_path = None
    bgm = project.get("bgm") or {}
    if bgm.get("path") and not bgm.get("muted"):
        if os.path.isfile(str(bgm["path"])):
            bgm_path = str(bgm["path"])
        else:
            raise ToolError(f"BGM 파일을 찾지 못했습니다: {bgm['path']} (set_bgm 으로 다시 지정하세요)")

    expected = _timeline_total(project)
    last_report = {"pct": -1.0}

    def on_progress(pct: float) -> None:
        step = round(pct * 100)
        if step % 10 and pct < 1.0:
            return
        if step == last_report["pct"]:
            return
        last_report["pct"] = step
        sys.stderr.write(f"[mcp] render {step}%\n")
        sys.stderr.flush()
        if emit and progress_token is not None:
            emit({"jsonrpc": "2.0", "method": "notifications/progress",
                  "params": {"progressToken": progress_token, "progress": round(pct * 100, 1),
                             "total": 100}})

    pip_paths: dict[str, str] = {}
    for pip in project.get("pips") or []:
        if not isinstance(pip, dict):
            continue
        pp = str(pip.get("path") or "").strip()
        if pp and os.path.isfile(pp):
            pip_paths[str(pip.get("mediaId") or "")] = pp

    track_paths: dict[str, str] = {}
    for t in project.get("tracks") or []:
        if not isinstance(t, dict) or str(t.get("type")) not in ("video", "audio"):
            continue
        for it in t.get("items") or []:
            if not isinstance(it, dict):
                continue
            mid = str(it.get("mediaId") or "")
            ip = str(it.get("path") or "").strip()
            if mid and ip and os.path.isfile(ip):
                track_paths[mid] = ip

    started = time.time()
    try:
        result = R.render(paths, project, out, ffmpeg=_ffmpeg(), bgm=bgm_path,
                          pip_paths=pip_paths, track_paths=track_paths,
                          progress_cb=on_progress)
    except R.RenderError as exc:
        raise ToolError(str(exc)) from exc
    verify = _probe_media(out)
    delta = round(_num(verify.get("duration"), 0.0) - _num(expected, 0.0), 3)
    return {
        "ok": True,
        "output": result.get("out") or out,
        "project_path": path,
        "bytes": result.get("bytes"),
        "width": result.get("width"),
        "height": result.get("height"),
        "fps": result.get("fps"),
        "duration": result.get("duration"),
        "expectedDuration": expected,
        "durationDelta": delta,
        "aspect": result.get("aspect"),
        "clips": result.get("clips"),
        "images": result.get("images"),
        "transitions": result.get("transitions"),
        "subtitles": result.get("subtitles"),
        "pips": result.get("pips"),
        "sfx": result.get("sfx"),
        "bgRemoval": result.get("bgRemoval"),
        "tracks": len(project.get("tracks") or []),
        "layers": len([l for t in (project.get("tracks") or []) if isinstance(t, dict)
                       and t.get("type") == "video" and t.get("legacy") != "clips"
                       for l in (t.get("items") or []) if isinstance(l, dict)]),
        "audioItems": len([l for t in (project.get("tracks") or []) if isinstance(t, dict)
                           and t.get("type") == "audio" and t.get("legacy") not in ("bgm", "sfx")
                           for l in (t.get("items") or []) if isinstance(l, dict)]),
        "warnings": result.get("warnings") or [],
        "bgm": result.get("bgm"),
        "font": result.get("font"),
        "elapsed": result.get("elapsed"),
        "verified": {"width": verify.get("width"), "height": verify.get("height"),
                     "duration": verify.get("duration"), "has_audio": verify.get("has_audio"),
                     "bytes": verify.get("bytes")},
        "serverElapsed": round(time.time() - started, 2),
    }


# ---------------------------------------------------------------------------
# 툴 17~20 — v3 트랙 관리
# ---------------------------------------------------------------------------

def _track_summary(t: dict) -> dict:
    return {
        "id": t.get("id"), "name": t.get("name"), "type": t.get("type"),
        "order": t.get("order"), "legacy": t.get("legacy") or None,
        "muted": bool(t.get("muted")), "solo": bool(t.get("solo")),
        "hidden": bool(t.get("hidden")), "locked": bool(t.get("locked")),
        "itemCount": len([i for i in (t.get("items") or []) if isinstance(i, dict)]),
    }


def tool_list_tracks(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    tracks = _ensure_tracks(project)
    return {"ok": True, "project_path": path,
            "duration": _timeline_total(project),
            "tracks": [_track_summary(t) for t in tracks]}


def tool_add_track(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    ttype = str(args.get("type") or "video").strip().lower()
    if ttype not in TRACK_TYPES:
        raise ToolError(f"type 은 {', '.join(TRACK_TYPES)} 중 하나여야 합니다 (받은 값: {ttype!r}).")
    _ensure_tracks(project)
    max_order = 0
    for t in project["tracks"]:
        if t.get("type") == ttype:
            max_order = max(max_order, int(_num(t.get("order"), 1)))
    track = {"id": "trk_" + uuid.uuid4().hex[:7], "type": ttype, "name": "", "order": max_order + 1,
             "muted": False, "solo": False, "hidden": False, "locked": False,
             "legacy": "", "items": []}
    project["tracks"].append(track)
    _ensure_tracks(project)
    found = next(t for t in project["tracks"] if t["id"] == track["id"])
    if args.get("name"):
        found["name"] = str(args["name"])[:40]
    _write_project(project, path)
    return {"ok": True, "project_path": path, "track": _track_summary(found)}


def tool_set_track(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    track = _find_track(project, _arg(args, "track"))
    changed = {}
    for key in ("muted", "solo", "hidden", "locked"):
        if key in args and args[key] is not None:
            track[key] = bool(args[key])
            changed[key] = track[key]
    if args.get("name"):
        track["name"] = str(args["name"])[:40]
        changed["name"] = track["name"]
    if not changed:
        raise ToolError("바꿀 값이 없습니다 — muted / solo / hidden / locked / name 중 하나를 주세요.")
    if track.get("solo") and changed.get("solo"):
        track["muted"] = False
    _write_project(project, path)
    return {"ok": True, "project_path": path, "track": _track_summary(track), "changed": changed}


def tool_add_track_item(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    track = _find_track(project, _arg(args, "track"))
    ttype = str(track.get("type") or "video")
    start = max(0.0, _num(args.get("track_start"), 0.0))

    if ttype == "subtitle":
        text = str(_arg(args, "text") or "").strip()
        if not text:
            raise ToolError("자막 트랙에는 text 가 필요합니다.")
        dur = max(0.2, _num(args.get("duration"), 2.5, 0.2, 600.0))
        item = {"id": "sub_" + uuid.uuid4().hex[:8], "start": round(start, 3),
                "end": round(start + dur, 3), "text": text[:240],
                "position": "bottom", "x": _num(args.get("x"), 0.5, 0.0, 1.0),
                "y": _num(args.get("y"), 0.82, 0.0, 1.0),
                "fontSize": int(_num(args.get("font_size"), 64, 16, 200)),
                "color": "#FFFFFF", "bold": True, "background": "box",
                "bgColor": "#000000", "bgOpacity": 0.55, "anim": "none"}
        track.setdefault("items", []).append(item)
        _write_project(project, path)
        return {"ok": True, "project_path": path, "track": _track_summary(track),
                "item": item, "duration": _timeline_total(project)}

    media = _abs(_arg(args, "media_path"))
    if not os.path.isfile(media):
        raise ToolError(f"미디어 파일을 찾을 수 없습니다: {media}")
    meta = _probe_media(media)
    src_dur = _num(meta.get("duration"), 0.0)
    ext = os.path.splitext(media)[1].lower()
    is_image = ext in R.IMAGE_EXT or str(meta.get("kind")) == "image"
    media_id = "m_" + uuid.uuid4().hex[:8]

    if ttype == "video":
        speed = _num(args.get("speed"), 1.0, 0.25, 4.0)
        dur = _num(args.get("duration"), (src_dur or 3.0), 0.2, 600.0)
        dur = min(dur, src_dur) if (src_dur > 0 and not is_image) else dur
        item = {
            "id": "clip_" + uuid.uuid4().hex[:8], "kind": "image" if is_image else "video",
            "mediaId": media_id, "path": media, "name": os.path.basename(media),
            "width": int(meta.get("width") or 0), "height": int(meta.get("height") or 0),
            "sourceDuration": round(src_dur, 3),
            "start": _num(args.get("source_start"), 0.0, 0.0),
            "end": round(min(src_dur, _num(args.get("source_start"), 0.0) + dur * speed), 3) if not is_image
                   else round(dur, 3),
            "speed": speed, "volume": _num(args.get("volume"), 1.0, 0.0, 1.0), "muted": bool(args.get("muted")),
            "crop": {"zoom": 1.0, "panX": 0.0, "panY": 0.0},
            "filter": {"preset": "none", "brightness": 0.0, "contrast": 1.0, "saturation": 1.0},
            "transition": {"type": "none", "duration": 0.0},
            "visual": {"effect": "none", "intensity": 1.0},
            "chroma": dict(R.CHROMA_DEFAULT),
            "bgRemove": {"enabled": False, "mode": "blur", "color": "#101014", "feather": 0.35, "maskPath": ""},
            "fadeIn": 0.0, "fadeOut": 0.0, "voice": "none", "denoise": False, "reverse": False,
            "freezeAt": 0.0, "opacity": _num(args.get("opacity"), 1.0, 0.0, 1.0),
            "keyframes": [], "speedCurve": None,
            "tlStart": round(start, 3), "trackId": track["id"],
            "x": _num(args.get("x"), 0.5, -0.5, 1.5),
            "y": _num(args.get("y"), 0.5, -0.5, 1.5),
            "scale": _num(args.get("scale"), 1.0, 0.05, 2.0),
        }
    else:  # audio
        trim_end = _num(args.get("trim_end"), src_dur, 0.05, 36000.0) if src_dur else _num(args.get("duration"), 3.0)
        dur = _num(args.get("duration"), max(0.05, trim_end - _num(args.get("trim_start"), 0.0)), 0.05, 3600.0)
        item = {
            "id": "aitem_" + uuid.uuid4().hex[:8], "kind": "audio", "mediaId": media_id,
            "path": media, "name": os.path.basename(media),
            "start": round(start, 3), "duration": round(dur, 3),
            "trimStart": _num(args.get("trim_start"), 0.0, 0.0),
            "trimEnd": round(trim_end, 3), "sourceDuration": round(src_dur, 3),
            "loop": bool(args.get("loop", True)) and dur > max(0.05, trim_end - _num(args.get("trim_start"), 0.0)) + 0.05,
            "volume": _num(args.get("volume"), 0.8, 0.0, 1.0), "muted": bool(args.get("muted")),
            "fadeIn": _num(args.get("fade_in"), 0.0, 0.0, 5.0),
            "fadeOut": _num(args.get("fade_out"), 0.0, 0.0, 5.0),
            "trackId": track["id"],
        }
    track.setdefault("items", []).append(item)
    _write_project(project, path)
    return {"ok": True, "project_path": path, "track": _track_summary(track),
            "item": item, "duration": _timeline_total(project)}


# ---------------------------------------------------------------------------
# 지정 미디어 폴더 — list_media_dir · add_local_media_clip
#   서버가 --media-dir / XYNX_MEDIA_DIR 로 열어 둔 폴더만 본다. 경로 탈출(../·절대경로·
#   심볼릭 링크)은 media_dir 모듈이 막고, 여기서는 ToolError 로 돌려준다.
# ---------------------------------------------------------------------------

LOCAL_TRACKS = ("V1", "V2", "A1", "A2")


def media_root() -> str:
    """지정 미디어 폴더 (없으면 ToolError 로 실행 방법을 알려준다)."""
    try:
        return MD.media_root()
    except MD.MediaDirError as exc:
        raise ToolError(str(exc), {"code": exc.code}) from exc


def _resolve_local_media(rel: str) -> tuple[str, str, str]:
    """미디어 폴더 안의 상대 경로 → (절대 경로, 종류, 정규화 상대 경로)."""
    root = media_root()
    try:
        return MD.resolve(root, rel)
    except MD.MediaDirError as exc:
        raise ToolError(str(exc), {"code": exc.code}) from exc


def tool_list_media_dir(args: dict) -> dict:
    root = media_root()
    try:
        listing = MD.list_media(
            root,
            sub=str(args.get("dir") or args.get("subdir") or args.get("path") or ""),
            q=str(args.get("q") or args.get("query") or ""),
            kind=str(args.get("kind") or ""),
            limit=_int(args.get("limit"), MD.DEFAULT_LIST_LIMIT, 1, MD.MAX_LIST_LIMIT),
            recursive=_bool(args.get("recursive"), True),
        )
    except MD.MediaDirError as exc:
        raise ToolError(str(exc), {"code": exc.code}) from exc
    listing["rootName"] = os.path.basename(root)
    listing.pop("root", None)
    listing["hint"] = ("add_local_media_clip(project_path=…, media_path=<items[i].path>, track='V1') 로 "
                       "타임라인에 넣은 뒤 render_video 로 바로 렌더할 수 있습니다.")
    return listing


def _ensure_media_track(project: dict, ref: str) -> dict:
    """V1/V2/A1/A2 트랙을 찾고, 없으면 요청한 이름으로 만든다."""
    for t in _ensure_tracks(project):
        if str(t.get("name")) == ref:
            return t
    ttype = "video" if ref.startswith("V") else "audio"
    track = {"id": "trk_" + uuid.uuid4().hex[:7], "type": ttype, "name": "", "order": 2,
             "muted": False, "solo": False, "hidden": False, "locked": False, "items": []}
    project["tracks"].append(track)
    _ensure_tracks(project)
    if str(track.get("name")) != ref:
        raise ToolError(f"{ref} 트랙을 만들지 못했습니다 (지금 이름: {track.get('name')}). "
                        "list_tracks 로 트랙 이름을 확인하세요.")
    return track


def _local_media_item(track: dict, meta: dict, full: str, kind: str, ref: str, args: dict) -> dict:
    """V2(영상 레이어) · A2(자유 오디오) 아이템 — add_track_item 과 같은 스키마."""
    start = max(0.0, _num(args.get("track_start"), 0.0))
    speed = _num(args.get("speed"), 1.0, 0.25, 4.0)
    src_dur = _num(meta.get("duration"), 0.0)
    media_id = "m_" + uuid.uuid4().hex[:8]
    if track.get("type") == "video":
        if kind == "audio":
            raise ToolError("오디오 파일은 영상 트랙(V1·V2)에 넣을 수 없습니다 — A1(BGM)·A2(오디오)를 쓰세요.")
        if kind == "image":
            dur = _num(args.get("duration") if args.get("duration") is not None else args.get("src_end"),
                       3.0, 0.2, IMAGE_MAX_SECONDS)
            src_start = 0.0
        else:
            src_start = _num(args.get("src_start") if args.get("src_start") is not None
                             else args.get("source_start"), 0.0, 0.0)
            end_raw = args.get("src_end")
            src_end = src_dur if end_raw is None else _num(end_raw, src_dur, 0.0)
            if src_dur > 0:
                src_end = min(src_end, src_dur)
            if src_end - src_start < CLIP_MIN_SECONDS:
                raise ToolError(f"클립 길이가 너무 짧습니다 ({src_end - src_start:.2f}s): "
                                f"src_start({src_start:.2f}) < src_end({src_end:.2f}) 여야 합니다.")
            dur = (src_end - src_start) / speed
        preset = str(args.get("color_preset") or "none").strip().lower()
        if preset not in FILTER_PRESETS:
            raise ToolError(f"color_preset 은 {', '.join(FILTER_PRESETS)} 중 하나여야 합니다 "
                            f"(받은 값: {preset!r}).")
        f = FILTER_PRESETS[preset]
        return {
            "id": "clip_" + uuid.uuid4().hex[:8], "kind": "image" if kind == "image" else "video",
            "mediaId": media_id, "path": full, "name": os.path.basename(full),
            "width": int(meta.get("width") or 0), "height": int(meta.get("height") or 0),
            "sourceDuration": round(src_dur, 3),
            "start": round(src_start, 3),
            "end": round(dur if kind == "image" else src_end, 3),
            "speed": speed, "volume": _num(args.get("volume"), 1.0, 0.0, 1.0),
            "muted": bool(args.get("muted")),
            "crop": {"zoom": _num(args.get("zoom"), 1.0, 1.0, 4.0),
                     "panX": _num(args.get("pan_x"), 0.0, -1.0, 1.0),
                     "panY": _num(args.get("pan_y"), 0.0, -1.0, 1.0)},
            "filter": {"preset": preset, **f},
            "transition": {"type": "none", "duration": 0.0},
            "visual": {"effect": "none", "intensity": 1.0},
            "chroma": dict(R.CHROMA_DEFAULT),
            "bgRemove": {"enabled": False, "mode": "blur", "color": "#101014", "feather": 0.35,
                         "maskPath": ""},
            "fadeIn": _num(args.get("fade_in"), 0.0, 0.0, 5.0),
            "fadeOut": _num(args.get("fade_out"), 0.0, 0.0, 5.0),
            "voice": "none", "denoise": False, "reverse": False, "freezeAt": 0.0,
            "opacity": _num(args.get("opacity"), 1.0, 0.0, 1.0),
            "keyframes": [], "speedCurve": None,
            "tlStart": round(start, 3), "trackId": track["id"],
            "x": _num(args.get("x"), 0.5, -0.5, 1.5),
            "y": _num(args.get("y"), 0.5, -0.5, 1.5),
            "scale": _num(args.get("scale"), 1.0, 0.05, 2.0),
        }
    # 자유 오디오 트랙 (A2)
    if kind == "image":
        raise ToolError("사진은 오디오 트랙에 넣을 수 없습니다 — V1·V2 를 쓰세요.")
    if not meta.get("has_audio"):
        raise ToolError(f"오디오 스트림이 없는 파일입니다: {os.path.basename(full)}")
    trim_start = _num(args.get("src_start") if args.get("src_start") is not None
                      else args.get("trim_start"), 0.0, 0.0)
    trim_end = src_dur if args.get("src_end") is None else _num(args.get("src_end"), src_dur, 0.05)
    trim_end = min(trim_end, src_dur) if src_dur > 0 else trim_end
    dur = _num(args.get("duration"), max(0.05, trim_end - trim_start), 0.05, 3600.0)
    return {
        "id": "aitem_" + uuid.uuid4().hex[:8], "kind": "audio", "mediaId": media_id,
        "path": full, "name": os.path.basename(full),
        "start": round(start, 3), "duration": round(dur, 3),
        "trimStart": round(trim_start, 3), "trimEnd": round(max(trim_start + 0.05, trim_end), 3),
        "sourceDuration": round(src_dur, 3),
        "loop": _bool(args.get("loop"), True) and dur > max(0.05, trim_end - trim_start) + 0.05,
        "volume": _num(args.get("volume"), 0.8, 0.0, 1.0), "muted": bool(args.get("muted")),
        "fadeIn": _num(args.get("fade_in"), 0.0, 0.0, 5.0),
        "fadeOut": _num(args.get("fade_out"), 0.0, 0.0, 5.0),
        "trackId": track["id"],
    }


def tool_add_local_media_clip(args: dict) -> dict:
    """미디어 폴더의 영상·사진·오디오를 V1/V2/A1/A2 트랙에 넣는다.
    V1 은 타임라인 본선(add_clip), A1 은 BGM(set_bgm), V2·A2 는 레이어 항목이다."""
    project_path = _arg(args, "project_path")
    rel = _arg(args, "media_path")
    full, kind, clean = _resolve_local_media(str(rel))
    ref = str(args.get("track") or "V1").strip().upper()
    if ref not in LOCAL_TRACKS:
        raise ToolError(f"track 은 {', '.join(LOCAL_TRACKS)} 중 하나여야 합니다 (받은 값: {ref!r}).")
    media_info = {"path": clean, "name": os.path.basename(clean), "kind": kind,
                  "size": os.path.getsize(full)}

    if ref == "A1":
        if kind == "image":
            raise ToolError("사진은 BGM 으로 넣을 수 없습니다.")
        payload = tool_set_bgm({
            "project_path": project_path, "audio_path": full,
            "volume": args.get("volume"), "loop": args.get("loop"),
            "track_start": args.get("track_start"),
        })
        payload.update({"track": "A1", "media": media_info,
                        "hint": "A1 은 BGM 트랙입니다 — 프로젝트 BGM 으로 들어갔습니다."})
        return payload

    if ref == "V1":
        if kind == "audio":
            raise ToolError("오디오 파일은 V1 에 넣을 수 없습니다 — A1(BGM)·A2(오디오)를 쓰세요.")
        clip_args = {"project_path": project_path, "media_path": full}
        for key in ("src_start", "src_end", "speed", "color_preset", "zoom", "pan_x", "pan_y"):
            if args.get(key) is not None:
                clip_args[key] = args[key]
        payload = tool_add_clip(clip_args)
        payload.update({"track": "V1", "media": media_info})
        payload.pop("clip_index", None)
        payload["clipIndex"] = len(_read_project(project_path)[0].get("clips") or []) - 1
        return payload

    project, path = _read_project(project_path)
    track = _ensure_media_track(project, ref)
    meta = _probe_media(full)
    if str(track.get("type")) == "video" and str(meta.get("kind")) == "audio":
        raise ToolError("오디오 파일은 영상 트랙에 넣을 수 없습니다 — A2 를 쓰세요.")
    item = _local_media_item(track, meta, full, kind, ref, args)
    track.setdefault("items", []).append(item)
    _write_project(project, path)
    return {
        "ok": True, "project_path": path, "track": ref, "trackId": track["id"],
        "media": media_info, "item": item, "duration": _timeline_total(project),
    }


# ---------------------------------------------------------------------------
# 툴 9 — extract_audio
# ---------------------------------------------------------------------------

def tool_extract_audio(args: dict) -> dict:
    media = guard_media_input(_arg(args, "media_path"))
    if not os.path.isfile(media):
        raise ToolError(f"미디어 파일을 찾을 수 없습니다: {media}")
    fmt = str(args.get("format") or "m4a").strip().lower().lstrip(".")
    if fmt not in R.AUDIO_FORMATS:
        raise ToolError(f"format 은 {', '.join(R.AUDIO_FORMATS)} 중 하나여야 합니다 (받은 값: {fmt!r}).")
    out = guard_output_path(_arg(args, "output_path"), tuple("." + f for f in R.AUDIO_FORMATS),
                            "output_path", overwrite=_bool(args.get("overwrite")))
    if os.path.realpath(out) == os.path.realpath(media):
        raise ToolError("output_path 가 원본과 같은 파일입니다.")
    start = args.get("start")
    start = 0.0 if start is None else _num(start, 0.0, 0.0)
    end = args.get("end")
    end = None if end is None else _num(end, 0.0, 0.0)
    if end is not None and end <= start:
        raise ToolError(f"end({end:.2f}s) 는 start({start:.2f}s) 보다 커야 합니다.")
    try:
        result = R.extract_audio(media, out, start=start, end=end, fmt=fmt, ffmpeg=_ffmpeg())
    except R.RenderError as exc:
        raise ToolError(str(exc)) from exc
    verify = _probe_audio(out) if os.path.isfile(out) else {}
    return {"ok": True, **result,
            "verified": {"format": verify.get("kind") or fmt,
                         "duration": verify.get("duration"),
                         "sampleRate": verify.get("sampleRate"),
                         "channels": verify.get("channels"),
                         "bytes": verify.get("bytes")}}


# ---------------------------------------------------------------------------
# 툴 10~16 — 2차 확장 (효과음·이펙트·PIP·자막 애니메이션·크로마키·AI 자막·누끼)
# ---------------------------------------------------------------------------

SFX_LABELS = {
    "whoosh": "슈웅", "pop": "팝", "click": "찰칵", "dingdong": "딩동", "boing": "뿅",
    "dun": "두둥", "glitch": "글리치", "sparkle": "반짝", "ring": "띠링", "thud": "쿵",
    "swish": "스위시", "notify": "알림",
}


def _clip_starts(clips: list[dict]) -> list[float]:
    """클립이 결과 타임라인에서 시작하는 시각 (전환 겸침 반영)."""
    starts: list[float] = []
    t = 0.0
    for i, c in enumerate(clips):
        td = _transition_effective(clips, i - 1) if i > 0 else 0.0
        start = max(0.0, t - td)
        starts.append(start)
        t = start + _clip_duration(c)
    return starts


def _clip_arg(project: dict, args: dict) -> tuple[list[dict], int, dict]:
    clips = [c for c in project.get("clips") or [] if isinstance(c, dict)]
    if not clips:
        raise ToolError("클립이 없습니다 — add_clip 으로 먼저 미디어를 넣으세요.")
    index = _int(_arg(args, "clip_index"), 0)
    if not 0 <= index < len(clips):
        raise ToolError(f"clip_index 는 0~{len(clips) - 1} 범위여야 합니다 (받은 값: {index}).")
    return clips, index, clips[index]


# 툴 10 — add_sfx
def tool_add_sfx(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    kind = str(_arg(args, "sfx_id")).strip().lower()
    if kind not in SFX_IDS:
        raise ToolError(f"sfx_id 는 {', '.join(SFX_IDS)} 중 하나여야 합니다 (받은 값: {kind!r}).")
    total = _timeline_total(project)
    if total <= 0.05:
        raise ToolError("타임라인이 비었습니다 — 클립을 먼저 넣으세요.")
    start = _num(_arg(args, "track_start"), 0.0, 0.0)
    warnings: list[str] = []
    if start >= total - 0.05:
        raise ToolError(f"track_start({start:.2f}s) 가 타임라인 길이({total:.2f}s)보다 뒤입니다.")
    kind_max = float(SFX_DURATIONS[kind])
    duration = _num(args.get("duration"), kind_max, 0.05, kind_max)
    volume = _num(args.get("volume"), 0.8, 0.0, 1.0)
    if start + duration > total:
        duration = round(max(0.05, total - start), 3)
        warnings.append(f"효과음이 타임라인 끝을 넘어 {duration:.2f}초로 줄었습니다.")
    block = {
        "id": "sfx_" + uuid.uuid4().hex[:8],
        "kind": kind,
        "name": SFX_LABELS.get(kind, kind),
        "start": round(start, 3),
        "duration": round(duration, 3),
        "volume": round(volume, 3),
    }
    project["sfx"].append(block)
    _write_project(project, path)
    return {"ok": True, "sfx": block, "sfxCount": len(project["sfx"]),
            "duration": total, "warnings": warnings}


# 툴 11 — set_effect
def tool_set_effect(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    clips, index, clip = _clip_arg(project, args)
    effect = str(_arg(args, "effect")).strip().lower()
    if effect not in VISUAL_EFFECTS:
        raise ToolError(f"effect 는 {', '.join(VISUAL_EFFECTS)} 중 하나여야 합니다 (받은 값: {effect!r}).")
    intensity = _num(args.get("intensity"), 0.7, 0.0, 2.0)
    clip["visual"] = {"effect": effect, "intensity": round(intensity, 2)}
    _write_project(project, path)
    return {"ok": True, "clip_index": index, "visual": clip["visual"],
            "duration": _timeline_total(project)}


# 툴 12 — add_pip
def tool_add_pip(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    media = _abs(_arg(args, "media_path"))
    meta = _probe_media(media)
    if meta["kind"] == "audio":
        raise ToolError("오디오 파일은 PIP 로 넣을 수 없습니다 — set_bgm 을 쓰세요.")
    total = _timeline_total(project)
    if total <= 0.1:
        raise ToolError("타임라인이 비었습니다 — add_clip 으로 배경 클립을 먼저 넣으세요.")
    start = _num(args.get("track_start"), 0.0, 0.0, max(0.0, total - 0.2))
    duration = _num(args.get("duration"), 3.0, PIP_MIN, PIP_MAX)
    warnings: list[str] = []
    if start + duration > total:
        duration = round(max(PIP_MIN, total - start), 3)
        warnings.append(f"PIP 가 타임라인 끝을 넘어 {duration:.2f}초로 줄었습니다.")
    kind = "image" if meta["kind"] == "image" else "video"
    pip = {
        "id": "pip_" + uuid.uuid4().hex[:8],
        "mediaId": "pip_" + uuid.uuid4().hex[:10],
        "name": os.path.basename(media),
        "path": media,
        "kind": kind,
        "start": round(start, 3),
        "duration": round(duration, 3),
        "x": round(_num(args.get("x"), 0.5, 0.0, 1.0), 4),
        "y": round(_num(args.get("y"), 0.5, 0.0, 1.0), 4),
        "scale": round(_num(args.get("scale"), 0.35, 0.05, 1.5), 3),
        "opacity": round(_num(args.get("opacity"), 1.0, 0.0, 1.0), 3),
        "chroma": dict(R.CHROMA_DEFAULT),
        "bgRemove": {"enabled": False, "mode": "blur", "color": "#101014",
                     "feather": 0.35, "maskPath": ""},
        "keyframes": [],
    }
    project["pips"].append(pip)
    _write_project(project, path)
    return {"ok": True, "pip_index": len(project["pips"]) - 1, "pip": pip,
            "pipCount": len(project["pips"]), "duration": total, "warnings": warnings}


# 툴 13 — set_subtitle_animation
def tool_set_subtitle_animation(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    subs = [s for s in project.get("subtitles") or [] if isinstance(s, dict)]
    if not subs:
        raise ToolError("자막이 없습니다 — add_subtitle 로 먼저 자막을 넣으세요.")
    index = _int(_arg(args, "sub_index"), 0)
    if not 0 <= index < len(subs):
        raise ToolError(f"sub_index 는 0~{len(subs) - 1} 범위여야 합니다 (받은 값: {index}).")
    animation = str(args.get("animation") or "pop").strip()
    if animation not in SUB_ANIMS:
        raise ToolError(f"animation 은 {', '.join(SUB_ANIMS)} 중 하나여야 합니다 (받은 값: {animation!r}).")
    subs[index]["anim"] = animation
    _write_project(project, path)
    return {"ok": True, "sub_index": index, "animation": animation,
            "subtitle": {"text": subs[index].get("text") or "",
                         "start": _num(subs[index].get("start"), 0),
                         "end": _num(subs[index].get("end"), 0)}}


# 툴 14 — set_chromakey
def tool_set_chromakey(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    clips, index, clip = _clip_arg(project, args)
    enabled = _bool(args.get("enabled"), True)
    chroma = {
        "enabled": enabled,
        "color": _hex(args.get("color"), "#00FF00"),
        "similarity": round(_num(args.get("similarity"), 0.3, 0.01, 1.0), 3),
        "blend": round(_num(args.get("blend"), 0.1, 0.0, 1.0), 3),
    }
    clip["chroma"] = chroma
    _write_project(project, path)
    warnings = []
    if enabled and _num(chroma["similarity"], 0.3) < 0.05:
        warnings.append("유사도가 너무 낮아 거의 지워지지 않습니다 (0.1~0.4 권장).")
    return {"ok": True, "clip_index": index, "chroma": chroma,
            "duration": _timeline_total(project), "warnings": warnings}


# 툴 15 — auto_captions
def tool_auto_captions(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    clips = [c for c in project.get("clips") or [] if isinstance(c, dict)]
    if not clips:
        raise ToolError("클립이 없습니다 — add_clip 으로 미디어를 넣은 뒤 자막을 생성하세요.")
    language = str(args.get("language") or "ko").strip().lower()
    if language not in ("auto", "ko", "en"):
        raise ToolError(f"language 는 auto·ko·en 중 하나여야 합니다 (받은 값: {language!r}).")
    only = args.get("clip_index")
    if only is None:
        targets = list(range(len(clips)))
    else:
        idx = _int(only, 0)
        if not 0 <= idx < len(clips):
            raise ToolError(f"clip_index 는 0~{len(clips) - 1} 범위여야 합니다 (받은 값: {idx}).")
        targets = [idx]

    status = AI.stt_status()
    if not status.get("available"):
        raise ToolError(status.get("hint") or "STT 엔진이 없습니다.",
                        {k: status.get(k) for k in ("installed", "engine", "hint",
                                                    "installCommand", "installCommandAlt")})

    total = _timeline_total(project)
    starts = _clip_starts(clips)
    added: list[dict] = []
    warnings: list[str] = []
    engine = None
    mocked = False
    model = None
    for i in targets:
        clip = clips[i]
        src = str(clip.get("path") or "").strip()
        if not src or not os.path.isfile(src):
            warnings.append(f"클립 {i} 파일을 찾지 못해 건너뛰었습니다: {src or '(경로 없음)'}")
            continue
        try:
            res = AI.transcribe(src, language,
                                model=str(args.get("model")) if args.get("model") else None)
        except AI.AIUnavailable as exc:
            raise ToolError(str(exc), {k: (exc.status or {}).get(k) for k in
                                       ("installed", "engine", "hint", "installCommand")}) from exc
        engine = res.get("engine") or engine
        mocked = bool(res.get("mocked")) or mocked
        model = res.get("model") or model
        cs = _num(clip.get("start"), 0.0)
        ce = _num(clip.get("end"), 0.0)
        speed = _num(clip.get("speed"), 1.0, 0.25, 4.0)
        for seg in res.get("segments") or []:
            s = max(float(seg.get("start") or 0.0), cs)
            e = min(float(seg.get("end") or 0.0), ce)
            if e - s < 0.12:
                continue
            out_s = round(starts[i] + (s - cs) / speed, 3)
            out_e = round(starts[i] + (e - cs) / speed, 3)
            if total > 0:
                out_e = min(out_e, total)
            if out_e - out_s < 0.1:
                continue
            text = str(seg.get("text") or "").strip()[:SUBTITLE_MAX_CHARS]
            if not text:
                continue
            sub = {
                "id": "sub_" + uuid.uuid4().hex[:8],
                "start": out_s, "end": out_e, "text": text,
                "position": "bottom", "x": 0.5, "y": 0.82,
                "fontSize": 64, "color": "#FFFFFF", "bold": True,
                "background": "box", "bgColor": "#000000", "bgOpacity": 0.55,
                "anim": "pop",
            }
            project["subtitles"].append(sub)
            added.append(sub)

    if args.get("overwrite"):
        keep = [s for s in project["subtitles"] if s not in added]
        project["subtitles"] = keep + added

    _write_project(project, path)
    return {"ok": True, "added": len(added), "subtitleCount": len(project["subtitles"]),
            "engine": engine, "mocked": mocked, "model": model,
            "language": language, "duration": total,
            "subtitles": [{"start": s["start"], "end": s["end"], "text": s["text"]}
                          for s in added],
            "warnings": warnings}


# 툴 16 — remove_background
def tool_remove_background(args: dict) -> dict:
    project, path = _read_project(_arg(args, "project_path"))
    clips, index, clip = _clip_arg(project, args)
    mode = str(args.get("bg_mode") or "blur").strip().lower()
    if mode not in BG_MODES:
        raise ToolError(f"bg_mode 는 {', '.join(BG_MODES)} 중 하나여야 합니다 (받은 값: {mode!r}).")
    color = _hex(args.get("color"), "#101014")
    feather = round(_num(args.get("feather"), 0.35, 0.0, 1.0), 3)
    cfg = {"enabled": mode != "original", "mode": mode, "color": color,
           "feather": feather, "maskPath": ""}
    clip["bgRemove"] = cfg
    warnings: list[str] = []
    mask = None
    if cfg["enabled"]:
        src = str(clip.get("path") or "").strip()
        status = AI.bg_status()
        if not src or not os.path.isfile(src):
            warnings.append("클립 파일 경로가 없어 누끼 마스크를 만들지 못했습니다 (렌더 시 원본 배경).")
        elif not status.get("available"):
            warnings.append(status.get("hint") or "rembg 가 없습니다.")
        else:
            try:
                out = os.path.splitext(src)[0] + ".matte.mp4"
                mask = AI.make_matte(src, out, fps=_num(args.get("mask_fps"), 10.0, 2.0, 30.0))
                cfg["maskPath"] = mask["out"]
            except (AI.AIUnavailable, RuntimeError, OSError) as exc:
                warnings.append(f"누끼 마스크 생성 실패 — 원본 배경으로 렌더합니다: {exc}")
    _write_project(project, path)
    status = AI.bg_status()
    return {"ok": True, "clip_index": index, "bgRemove": cfg,
            "engine": status.get("engine"), "installed": status.get("installed"),
            "mask": mask, "duration": _timeline_total(project),
            "warnings": warnings}


# ---------------------------------------------------------------------------
# MCP 툴 정의
# ---------------------------------------------------------------------------

TOOLS: list[dict] = [
    {
        "name": "inspect_media",
        "title": "미디어 정보 조회",
        "description": ("영상·이미지·오디오 파일의 메타데이터(해상도 width/height, 길이 duration(초), "
                        "fps, 오디오 유무 has_audio, 회전, 파일 크기)를 읽습니다. "
                        "클립을 넣기 전에 원본 길이와 방향을 확인할 때 씁니다. 읽기 전용."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "미디어 파일 경로 (절대/상대 모두 가능)"},
            },
            "required": ["path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "create_project",
        "title": "프로젝트 만들기",
        "description": ("빈 XynxWebEditor v2 프로젝트(project.json)를 만듭니다. 비율(9:16·4:5·1:1·16:9)과 "
                        "fps 를 정하고, 이후 add_clip·set_transition·add_subtitle·set_bgm 으로 채웁니다. "
                        "이미 파일이 있으면 덮어쓰지 않고 오류를 돌려줍니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "만들 project.json 경로"},
                "aspect": {"type": "string", "enum": list(ASPECTS), "default": "9:16",
                           "description": "출력 비율 (기본 9:16 = 1080×1920)"},
                "fps": {"type": "number", "minimum": 1, "maximum": 120, "default": 30,
                        "description": "출력 프레임레이트 (기본 30)"},
            },
            "required": ["project_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "get_project",
        "title": "프로젝트 상태 조회",
        "description": ("프로젝트 상태와 타임라인 요약(클립 순서·길이·전환·자막·BGM·총 길이)을 조회합니다. "
                        "읽기 전용 — 파일을 바꾸지 않습니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
            },
            "required": ["project_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "add_clip",
        "title": "클립 추가",
        "description": ("영상 또는 사진을 타임라인 끝에 추가합니다. 원본 구간(src_start~src_end), 배속, "
                        "색감 프리셋, 크롭 줌/팬을 지정할 수 있습니다. 사진은 src_end 가 표시 길이(초)입니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "media_path": {"type": "string", "description": "영상/사진 파일 경로"},
                "src_start": {"type": "number", "minimum": 0, "default": 0,
                              "description": "원본에서 시작할 초 (영상 전용)"},
                "src_end": {"type": ["number", "null"], "default": None,
                            "description": "원본에서 끝날 초 (영상: 기본 원본 끝, 사진: 표시 길이 초, 기본 3)"},
                "speed": {"type": "number", "minimum": 0.25, "maximum": 4, "default": 1.0,
                          "description": "배속 (0.25~4)"},
                "color_preset": {"type": "string", "enum": list(FILTER_PRESETS), "default": "none",
                                 "description": "색감 프리셋 (웹 편집기와 동일한 값)"},
                "zoom": {"type": "number", "minimum": 1, "maximum": 4, "default": 1.0,
                         "description": "크롭 줌 (1 = 꽉 채움, 4 = 최대 확대)"},
                "pan_x": {"type": "number", "minimum": -1, "maximum": 1, "default": 0.0,
                          "description": "좌우 팬 (-1 왼쪽 ~ 1 오른쪽)"},
                "pan_y": {"type": "number", "minimum": -1, "maximum": 1, "default": 0.0,
                          "description": "상하 팬 (-1 위 ~ 1 아래)"},
            },
            "required": ["project_path", "media_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "set_transition",
        "title": "클립 전환 설정",
        "description": ("clip_index 클립과 그 다음 클립 사이의 전환을 설정합니다 "
                        "(none/fade/dissolve/wipeleft, 0.1~1.0초, 인접 클립 길이의 절반으로 자동 제한). "
                        "마지막 클립에는 전환이 없습니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "clip_index": {"type": "integer", "minimum": 0,
                               "description": "전환을 시작할 클립 번호 (0부터, 마지막 클립 제외)"},
                "type": {"type": "string", "enum": list(TRANSITION_TYPES), "default": "dissolve",
                         "description": "전환 종류"},
                "duration": {"type": "number", "minimum": 0.1, "maximum": 1.0, "default": 0.5,
                             "description": "전환 길이(초)"},
            },
            "required": ["project_path", "clip_index"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "add_subtitle",
        "title": "자막 추가",
        "description": ("결과 타임라인 시간(start~end초)에 자유 위치 자막을 추가합니다. x·y 는 화면 비율 "
                        "좌표(0~1, 블록 중심, 기본 0.5·0.78)이고 font_size 는 짧은 변 1080 기준 픽셀입니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "text": {"type": "string", "maxLength": SUBTITLE_MAX_CHARS,
                         "description": "자막 내용 (줄바꿈 \\n 허용, 최대 240자)"},
                "start": {"type": "number", "minimum": 0, "description": "시작 초 (결과 타임라인 기준)"},
                "end": {"type": "number", "minimum": 0, "description": "끝 초 (결과 타임라인 기준)"},
                "x": {"type": "number", "minimum": 0, "maximum": 1, "default": 0.5,
                      "description": "가로 위치 0(왼쪽)~1(오른쪽)"},
                "y": {"type": "number", "minimum": 0, "maximum": 1, "default": 0.78,
                      "description": "세로 위치 0(위)~1(아래)"},
                "font_size": {"type": "integer", "minimum": 16, "maximum": 200, "default": 64,
                              "description": "글자 크기 (짧은 변 1080 기준)"},
                "color": {"type": "string", "pattern": "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$",
                          "default": "#FFFFFF", "description": "글자 색 (#RRGGBB)"},
            },
            "required": ["project_path", "text", "start", "end"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "set_bgm",
        "title": "BGM 설정",
        "description": ("배경음악을 설정합니다(볼륨, 반복, 타임라인 시작 위치). 영상의 원래 소리와 섞입니다. "
                        "같은 프로젝트의 BGM 은 하나이며 다시 호출하면 교체됩니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "audio_path": {"type": "string", "description": "오디오 파일 경로 (m4a/mp3/wav 등)"},
                "volume": {"type": "number", "minimum": 0, "maximum": 1, "default": 0.35,
                           "description": "BGM 볼륨 (0~1)"},
                "loop": {"type": "boolean", "default": True, "description": "타임라인 끝까지 반복"},
                "track_start": {"type": "number", "minimum": 0, "default": 0,
                                "description": "BGM 이 시작할 타임라인 시각(초)"},
            },
            "required": ["project_path", "audio_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "render_video",
        "title": "MP4 렌더",
        "description": ("프로젝트를 실제 FFmpeg 로 렌더해 H.264/AAC MP4 를 만듭니다(클립·전환·자막·색감·BGM). "
                        "긴 영상은 시간이 걸릴 수 있고, 결과 해상도·길이를 다시 읽어 함께 돌려줍니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "output_mp4": {"type": "string",
                               "description": "저장할 MP4 경로 (.mp4·.mov·.m4v, 허용 작업 폴더 안)"},
                "overwrite": {"type": "boolean", "default": False,
                              "description": "이미 있는 파일을 덮어쓸지 (기본 false)"},
            },
            "required": ["project_path", "output_mp4"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "extract_audio",
        "title": "오디오 추출",
        "description": ("영상에서 소리만 뽑아 m4a·mp3·wav 로 저장합니다. 구간(start~end초)을 줄 수 있습니다. "
                        "음성 분리·BGM 재사용에 씁니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "media_path": {"type": "string", "description": "원본 영상/오디오 경로"},
                "output_path": {"type": "string",
                                "description": "저장할 오디오 파일 경로 (.m4a·.mp3·.wav, 허용 작업 폴더 안)"},
                "overwrite": {"type": "boolean", "default": False,
                              "description": "이미 있는 파일을 덮어쓸지 (기본 false)"},
                "format": {"type": "string", "enum": list(R.AUDIO_FORMATS), "default": "m4a",
                           "description": "출력 형식"},
                "start": {"type": ["number", "null"], "default": None,
                          "description": "추출 시작 초 (기본 0)"},
                "end": {"type": ["number", "null"], "default": None,
                        "description": "추출 끝 초 (기본 원본 끝)"},
            },
            "required": ["media_path", "output_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "add_sfx",
        "title": "효과음 추가",
        "description": ("결과 타임라인의 track_start 초에 내장 효과음(12종)을 넣습니다. "
                        "외부 파일이 필요 없고 웹 프리뷰와 FFmpeg 렌더가 같은 소리를 냅니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "sfx_id": {"type": "string", "enum": list(SFX_IDS),
                           "description": "효과음 종류 (whoosh·pop·click·dingdong·boing·dun·glitch·sparkle·ring·thud·swish·notify)"},
                "track_start": {"type": "number", "minimum": 0,
                                "description": "타임라인에서 소리가 시작할 초"},
                "volume": {"type": "number", "minimum": 0, "maximum": 1, "default": 0.8,
                           "description": "볼륨 (0~1)"},
                "duration": {"type": ["number", "null"], "default": None,
                             "description": "길이(초) — 기본은 그 효과음의 최대 길이"},
            },
            "required": ["project_path", "sfx_id", "track_start"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "set_effect",
        "title": "비주얼 이펙트 설정",
        "description": ("클립에 비주얼 이펙트(비네트·블러·글리치·그레인·흔들림·레트로·거울)와 "
                        "강도를 지정합니다. 웹 프리뷰와 FFmpeg 렌더가 같은 이펙트를 씁니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "clip_index": {"type": "integer", "minimum": 0, "description": "클립 번호 (0부터)"},
                "effect": {"type": "string", "enum": list(VISUAL_EFFECTS),
                           "description": "이펙트 종류 (none 이면 해제)"},
                "intensity": {"type": "number", "minimum": 0, "maximum": 2, "default": 0.7,
                              "description": "강도 (0~2, 1 = 기본)"},
            },
            "required": ["project_path", "clip_index", "effect"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "add_pip",
        "title": "PIP 오버레이 추가",
        "description": ("영상·사진을 화면 위 작은 창(PIP)으로 얹습니다. x·y 는 화면 중심 비율(0~1), "
                        "scale 은 화면 가로 대비 폭, track_start/duration 은 타임라인 시각(초)입니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "media_path": {"type": "string", "description": "PIP 로 쓸 영상/사진 경로"},
                "track_start": {"type": "number", "minimum": 0, "default": 0,
                                "description": "타임라인 시작 초"},
                "duration": {"type": "number", "minimum": PIP_MIN, "maximum": PIP_MAX, "default": 3.0,
                             "description": "표시 길이(초)"},
                "x": {"type": "number", "minimum": 0, "maximum": 1, "default": 0.5,
                      "description": "가로 중심 (0 왼쪽 ~ 1 오른쪽)"},
                "y": {"type": "number", "minimum": 0, "maximum": 1, "default": 0.5,
                      "description": "세로 중심 (0 위 ~ 1 아래)"},
                "scale": {"type": "number", "minimum": 0.05, "maximum": 1.5, "default": 0.35,
                          "description": "화면 가로 대비 폭 (0.35 = 35%)"},
                "opacity": {"type": "number", "minimum": 0, "maximum": 1, "default": 1.0,
                            "description": "불투명도"},
            },
            "required": ["project_path", "media_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "set_subtitle_animation",
        "title": "자막 애니메이션 설정",
        "description": ("자막에 등장 애니메이션을 지정합니다 (none·fade·pop·slideUp·typewriter). "
                        "프리뷰(Canvas)와 FFmpeg(ASS)가 같은 곡선으로 움직입니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "sub_index": {"type": "integer", "minimum": 0, "description": "자막 번호 (0부터)"},
                "animation": {"type": "string", "enum": list(SUB_ANIMS), "default": "pop",
                              "description": "애니메이션 종류"},
            },
            "required": ["project_path", "sub_index"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "set_chromakey",
        "title": "크로마키 설정",
        "description": ("클립의 키 색(기본 초록)을 투명하게 만듭니다. similarity 는 색 허용 범위, "
                        "blend 는 경계 부드러움입니다 (웹 픽셀 키잉 = FFmpeg chromakey)."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "clip_index": {"type": "integer", "minimum": 0, "description": "클립 번호 (0부터)"},
                "color": {"type": "string", "pattern": "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$",
                          "default": "#00FF00", "description": "키 색"},
                "similarity": {"type": "number", "minimum": 0.01, "maximum": 1, "default": 0.3,
                               "description": "색 유사도 허용치"},
                "blend": {"type": "number", "minimum": 0, "maximum": 1, "default": 0.1,
                          "description": "경계 부드러움"},
                "enabled": {"type": "boolean", "default": True, "description": "크로마키 사용"},
            },
            "required": ["project_path", "clip_index"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "auto_captions",
        "title": "AI 자동 자막",
        "description": ("클립의 소리를 STT(faster-whisper/whisper)로 받아 타임코드 자막을 만듭니다. "
                        "클립 원본 구간을 결과 타임라인 시각으로 환산해 자막을 넣습니다. "
                        "STT 가 없으면 설치 명령과 함께 isError 로 알립니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "language": {"type": "string", "enum": ["auto", "ko", "en"], "default": "ko",
                             "description": "자막 언어 (auto = 자동 감지)"},
                "clip_index": {"type": ["integer", "null"], "default": None,
                               "description": "이 클립만 받아쓰기 (기본: 전체 클립)"},
                "model": {"type": ["string", "null"], "default": None,
                          "description": "whisper 모델 이름 (기본 base)"},
                "overwrite": {"type": "boolean", "default": False,
                              "description": "true 면 이번에 만든 자막만 남깁니다"},
            },
            "required": ["project_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "remove_background",
        "title": "AI 누끼(배경 제거)",
        "description": ("클립에 AI 배경 제거를 켜고 배경 모드(원본·단색·블러)를 정합니다. "
                        "rembg 가 설치돼 있으면 전경 마스크를 만들어 영상 옆에 캐시하고, "
                        "없으면 설정만 저장한 뒤 설치 안내를 warnings 로 돌려줍니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "clip_index": {"type": "integer", "minimum": 0, "description": "클립 번호 (0부터)"},
                "bg_mode": {"type": "string", "enum": list(BG_MODES), "default": "blur",
                            "description": "배경 처리 (original = 누끼 끔, solid = 단색, blur = 흐리게)"},
                "color": {"type": "string", "pattern": "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$",
                          "default": "#101014", "description": "단색 배경 색 (bg_mode=solid)"},
                "feather": {"type": "number", "minimum": 0, "maximum": 1, "default": 0.35,
                            "description": "배경 블러/경계 강도"},
                "mask_fps": {"type": "number", "minimum": 2, "maximum": 30, "default": 10,
                             "description": "마스크 생성 프레임레이트"},
            },
            "required": ["project_path", "clip_index"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "list_tracks",
        "title": "트랙 목록",
        "description": ("v3 프로젝트의 트랙(V1·V2…, S1·S2…, A1·A2…, SFX)과 각 트랙의 상태"
                        "(음소거·솔로·숨김·잠금)와 아이템 수를 돌려줍니다."),
        "inputSchema": {
            "type": "object",
            "properties": {"project_path": {"type": "string", "description": "project.json 경로"}},
            "required": ["project_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "add_track",
        "title": "트랙 추가",
        "description": ("자유 멀티트랙을 하나 더 만듭니다. video 는 V2·V3…(위에 겹치는 레이어), "
                        "audio 는 A2·A3…(자유 오디오), subtitle 은 S2·S3… 트랙이 됩니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "type": {"type": "string", "enum": ["video", "audio", "subtitle"], "default": "video",
                         "description": "트랙 종류"},
                "name": {"type": "string", "description": "트랙 이름 (기본은 V2·A2·S2 자동)"},
            },
            "required": ["project_path", "type"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "set_track",
        "title": "트랙 상태 변경",
        "description": ("트랙의 음소거(muted)·솔로(solo)·숨김(hidden)·잠금(locked)을 켜고 끕니다. "
                        "solo 가 켜지면 그 오디오 트랙만 들립니다. locked 트랙은 편집기에서 이동·트림이 막힙니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "track": {"type": "string", "description": "트랙 id 또는 이름 (예: V2, A2, S1)"},
                "muted": {"type": ["boolean", "null"], "default": None},
                "solo": {"type": ["boolean", "null"], "default": None},
                "hidden": {"type": ["boolean", "null"], "default": None},
                "locked": {"type": ["boolean", "null"], "default": None},
                "name": {"type": ["string", "null"], "default": None},
            },
            "required": ["project_path", "track"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True},
    },
    {
        "name": "add_track_item",
        "title": "트랙에 클립 추가",
        "description": ("트랙에 아이템을 놓습니다. video 트랙이면 track_start 초에 레이어 클립(scale·x·y·opacity), "
                        "audio 트랙이면 track_start 초에 오디오 클립(trim·volume·loop), "
                        "subtitle 트랙이면 text 자막을 넣습니다. FFmpeg 렌더가 V1 위에 overlay/amix 로 합성합니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "track": {"type": "string", "description": "트랙 id 또는 이름 (예: V2, A2, S2)"},
                "media_path": {"type": "string", "description": "영상·사진·오디오 경로 (자막 트랙은 생략)"},
                "text": {"type": "string", "description": "자막 트랙일 때 자막 내용"},
                "track_start": {"type": "number", "minimum": 0, "default": 0,
                                "description": "타임라인에서 시작할 초"},
                "duration": {"type": "number", "minimum": 0.05, "description": "길이(초)"},
                "source_start": {"type": "number", "minimum": 0, "default": 0,
                                 "description": "비디오: 원본에서 시작할 초"},
                "trim_start": {"type": "number", "minimum": 0, "default": 0,
                               "description": "오디오: 원본 트림 시작 초"},
                "trim_end": {"type": ["number", "null"], "default": None,
                             "description": "오디오: 원본 트림 끝 초"},
                "volume": {"type": "number", "minimum": 0, "maximum": 1, "description": "볼륨 (0~1)"},
                "loop": {"type": "boolean", "default": True, "description": "오디오를 길이만큼 반복"},
                "x": {"type": "number", "minimum": -0.5, "maximum": 1.5, "default": 0.5,
                      "description": "비디오 레이어 가로 중심"},
                "y": {"type": "number", "minimum": -0.5, "maximum": 1.5, "default": 0.5,
                      "description": "비디오 레이어 세로 중심"},
                "scale": {"type": "number", "minimum": 0.05, "maximum": 2, "default": 1.0,
                          "description": "비디오 레이어 크기 (1 = 전체 프레임)"},
                "opacity": {"type": "number", "minimum": 0, "maximum": 1, "default": 1.0},
                "fade_in": {"type": "number", "minimum": 0, "maximum": 5, "default": 0},
                "fade_out": {"type": "number", "minimum": 0, "maximum": 5, "default": 0},
            },
            "required": ["project_path", "track"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
    {
        "name": "list_media_dir",
        "title": "미디어 폴더 목록",
        "description": ("서버가 --media-dir / XYNX_MEDIA_DIR 로 열어 둔 로컬 미디어 폴더의 영상·사진·오디오 "
                        "목록(상대 경로·종류·크기·수정 시각)을 읽습니다. 하위 폴더·검색어(q)·종류(kind)로 "
                        "고를 수 있고, 폴더 밖(../·절대 경로·심볼릭 링크)은 거부됩니다. 읽기 전용."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "dir": {"type": "string", "description": "볼 하위 폴더 (미디어 폴더 기준 상대 경로, 기본 전체)"},
                "q": {"type": "string", "description": "파일 경로에 포함될 검색어 (선택)"},
                "kind": {"type": "string", "enum": list(MD.KINDS), "description": "종류 필터 (선택)"},
                "limit": {"type": "integer", "minimum": 1, "maximum": MD.MAX_LIST_LIMIT,
                          "default": MD.DEFAULT_LIST_LIMIT, "description": "돌려줄 최대 개수"},
                "recursive": {"type": "boolean", "default": True, "description": "하위 폴더까지 볼지"},
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "add_local_media_clip",
        "title": "미디어 폴더 영상 넣기",
        "description": ("지정 미디어 폴더의 영상·사진·오디오를 프로젝트 타임라인에 바로 넣습니다. "
                        "track=V1(본선 타임라인) · V2(위 레이어) · A1(BGM) · A2(자유 오디오). "
                        "media_path 는 미디어 폴더 기준 상대 경로(list_media_dir 의 items[].path)입니다. "
                        "넣은 뒤 render_video 로 바로 렌더할 수 있습니다."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project_path": {"type": "string", "description": "project.json 경로"},
                "media_path": {"type": "string", "description": "미디어 폴더 기준 상대 경로 (예: 2026-12/shot01.mp4)"},
                "track": {"type": "string", "enum": list(LOCAL_TRACKS), "default": "V1",
                          "description": "넣을 트랙 (V1·V2·A1·A2)"},
                "track_start": {"type": "number", "minimum": 0, "default": 0,
                                "description": "타임라인에서 시작할 초 (V2·A1·A2)"},
                "src_start": {"type": "number", "minimum": 0, "default": 0,
                              "description": "원본에서 시작할 초 (영상·오디오)"},
                "src_end": {"type": ["number", "null"], "default": None,
                            "description": "원본에서 끝날 초 (사진은 표시 길이 초, 기본 3)"},
                "duration": {"type": ["number", "null"], "default": None,
                             "description": "타임라인에 놓을 길이(초) — A2·사진에서 기본값을 덮어쓴다"},
                "speed": {"type": "number", "minimum": 0.25, "maximum": 4, "default": 1.0,
                          "description": "배속 (0.25~4)"},
                "volume": {"type": "number", "minimum": 0, "maximum": 1,
                           "description": "볼륨 (기본: V1·V2 1.0, A1 0.35, A2 0.8)"},
                "muted": {"type": "boolean", "default": False},
                "loop": {"type": "boolean", "default": True, "description": "A1·A2: 길이만큼 반복"},
                "color_preset": {"type": "string", "enum": list(FILTER_PRESETS), "default": "none"},
                "zoom": {"type": "number", "minimum": 1, "maximum": 4, "default": 1.0},
                "pan_x": {"type": "number", "minimum": -1, "maximum": 1, "default": 0.0},
                "pan_y": {"type": "number", "minimum": -1, "maximum": 1, "default": 0.0},
                "x": {"type": "number", "minimum": -0.5, "maximum": 1.5, "default": 0.5,
                      "description": "V2 레이어 가로 중심"},
                "y": {"type": "number", "minimum": -0.5, "maximum": 1.5, "default": 0.5,
                      "description": "V2 레이어 세로 중심"},
                "scale": {"type": "number", "minimum": 0.05, "maximum": 2, "default": 1.0,
                          "description": "V2 레이어 크기"},
                "opacity": {"type": "number", "minimum": 0, "maximum": 1, "default": 1.0},
                "fade_in": {"type": "number", "minimum": 0, "maximum": 5, "default": 0},
                "fade_out": {"type": "number", "minimum": 0, "maximum": 5, "default": 0},
            },
            "required": ["project_path", "media_path"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False},
    },
]

TOOL_MAP = {
    "inspect_media": tool_inspect_media,
    "create_project": tool_create_project,
    "get_project": tool_get_project,
    "add_clip": tool_add_clip,
    "set_transition": tool_set_transition,
    "add_subtitle": tool_add_subtitle,
    "set_bgm": tool_set_bgm,
    "render_video": tool_render_video,
    "extract_audio": tool_extract_audio,
    "add_sfx": tool_add_sfx,
    "set_effect": tool_set_effect,
    "add_pip": tool_add_pip,
    "set_subtitle_animation": tool_set_subtitle_animation,
    "set_chromakey": tool_set_chromakey,
    "auto_captions": tool_auto_captions,
    "remove_background": tool_remove_background,
    "list_tracks": tool_list_tracks,
    "add_track": tool_add_track,
    "set_track": tool_set_track,
    "add_track_item": tool_add_track_item,
    "list_media_dir": tool_list_media_dir,
    "add_local_media_clip": tool_add_local_media_clip,
}

INSTRUCTIONS = (
    "XynxWebEditor 는 세로 쇼츠(9:16) 중심의 멀티클립 영상 편집기다. "
    "project.json(v3)은 클립·전환·자막·BGM·PIP·효과음을 담고, render.py 가 FFmpeg 로 MP4 를 만든다. "
    "일반 흐름: inspect_media → create_project → add_clip(반복) → set_transition / set_effect / "
    "set_chromakey / add_pip / add_sfx / add_subtitle / set_subtitle_animation / set_bgm → render_video. "
    "AI 기능: auto_captions(음성 → 자막), remove_background(누끼) — 선택 패키지가 없으면 설치 안내를 돌려준다. "
    "렌더 전에 get_project 로 총 길이와 클립 순서를 확인하면 좋다. "
    "자막 start/end 는 클립이 아니라 결과 타임라인 시간(초)이다. "
    "자유 멀티트랙: list_tracks 로 트랙을 보고, add_track(video/audio/subtitle) → "
    "add_track_item 으로 V2·A2·S2 에 클립을 놓고, set_track 으로 muted/solo/hidden/locked 를 바꾼다. "
    "로컬 미디어 폴더: 서버가 --media-dir · XYNX_MEDIA_DIR 로 폴더를 열어 두면 list_media_dir 로 "
    "영상·사진·오디오를 찾고, add_local_media_clip(media_path=상대 경로, track=V1/V2/A1/A2) 으로 "
    "바로 타임라인에 넣어 render_video 까지 한 번에 끝낼 수 있다 (폴더 밖 경로는 거부된다)."
)


# ---------------------------------------------------------------------------
# JSON-RPC 2.0
# ---------------------------------------------------------------------------

def _error(mid, code: int, message: str, data=None) -> dict:
    err = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": mid, "error": err}


def _result(mid, result: dict) -> dict:
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def _tool_result(payload: dict, is_error: bool = False) -> dict:
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    out = {"content": [{"type": "text", "text": text}],
           "structuredContent": payload,
           "isError": bool(is_error)}
    return out


def handle_message(msg: dict, emit=None) -> dict | None:
    """JSON-RPC 메시지 하나 → 응답 dict (알림이면 None)."""
    if not isinstance(msg, dict):
        return _error(None, -32600, "Invalid Request: JSON 객체가 아닙니다.")
    has_id = "id" in msg
    mid = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}
    if not isinstance(params, dict):
        params = {}
    if not isinstance(method, str):
        if not has_id:
            return None
        return _error(mid, -32600, "Invalid Request: method 가 없습니다.")

    if method == "initialize":
        requested = str(params.get("protocolVersion") or "")
        version = requested if requested in MCP_VERSIONS else LATEST_PROTOCOL
        client = params.get("clientInfo") or {}
        sys.stderr.write("[mcp] initialize — client %s %s, protocol %s\n" % (
            client.get("name", "?"), client.get("version", ""), version))
        sys.stderr.flush()
        return _result(mid, {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}, "logging": {}},
            "serverInfo": {"name": SERVICE, "title": "XynxWebEditor", "version": VERSION},
            "instructions": INSTRUCTIONS,
        })

    if method == "notifications/initialized" or method.startswith("notifications/"):
        return None

    if method == "ping":
        return _result(mid, {})

    if method == "tools/list":
        return _result(mid, {"tools": TOOLS})

    if method == "tools/call":
        name = params.get("name")
        arguments = params.get("arguments") or {}
        if not isinstance(arguments, dict):
            return _result(mid, _tool_result(
                {"ok": False, "error": "arguments 는 JSON 객체여야 합니다."}, True))
        fn = TOOL_MAP.get(str(name))
        if not fn:
            return _error(mid, -32602, f"알 수 없는 툴입니다: {name}",
                          {"tools": list(TOOL_MAP)})
        token = (params.get("_meta") or {}).get("progressToken") if isinstance(params.get("_meta"), dict) else None
        try:
            if fn is tool_render_video:
                payload = fn(arguments, emit=emit, progress_token=token)
            else:
                payload = fn(arguments)
            return _result(mid, _tool_result(payload, False))
        except ToolError as exc:
            return _result(mid, _tool_result(
                {"ok": False, "error": str(exc), **(exc.payload or {})}, True))
        except R.RenderError as exc:
            return _result(mid, _tool_result({"ok": False, "error": str(exc)}, True))
        except (OSError, subprocess.SubprocessError) as exc:
            return _result(mid, _tool_result(
                {"ok": False, "error": f"실행 오류: {exc}"}, True))
        except Exception as exc:  # noqa: BLE001 — 툴 하나의 실패가 서버를 죽이지 않게
            import traceback
            traceback.print_exc(file=sys.stderr)
            return _result(mid, _tool_result(
                {"ok": False, "error": f"서버 내부 오류: {exc}"}, True))

    if method in ("resources/list",):
        return _result(mid, {"resources": []})
    if method in ("resources/templates/list",):
        return _result(mid, {"resourceTemplates": []})
    if method in ("prompts/list",):
        return _result(mid, {"prompts": []})
    if method == "logging/setLevel":
        return _result(mid, {})
    if method == "completion/complete":
        return _result(mid, {"completion": {"values": [], "total": 0, "hasMore": False}})

    if not has_id:
        return None
    return _error(mid, -32601, f"지원하지 않는 메서드입니다: {method}")


def handle_payload(payload, emit=None):
    """JSON-RPC 한 덩어리(단일 또는 배치) → 응답(없으면 None)."""
    if isinstance(payload, list):
        if not payload:
            return _error(None, -32600, "Invalid Request: 빈 배치입니다.")
        responses = []
        for item in payload:
            try:
                resp = handle_message(item, emit=emit)
            except Exception as exc:  # noqa: BLE001
                resp = _error(item.get("id") if isinstance(item, dict) else None,
                              -32603, f"내부 오류: {exc}")
            if resp is not None:
                responses.append(resp)
        return responses or None
    return handle_message(payload, emit=emit)


# ---------------------------------------------------------------------------
# stdio 전송
# ---------------------------------------------------------------------------

def _read_message(inp) -> bytes | None:
    """한 줄 JSON 또는 Content-Length 프레임 한 개를 읽는다 (EOF → None)."""
    while True:
        line = inp.readline()
        if not line:
            return None
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.lower().startswith(b"content-length:"):
            try:
                length = int(stripped.split(b":", 1)[1].strip())
            except ValueError:
                return stripped
            # 헤더 나머지 소비
            while True:
                header = inp.readline()
                if not header or not header.strip():
                    break
            return inp.read(length)
        return stripped


def serve_stdio(stdin=None, stdout=None) -> int:
    inp = getattr(stdin, "buffer", stdin) or sys.stdin.buffer
    out = getattr(stdout, "buffer", stdout) or sys.stdout.buffer

    def send(obj) -> None:
        out.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n")
        out.flush()

    sys.stderr.write(f"[mcp] {SERVICE} v{VERSION} — stdio 준비 완료 (툴 {len(TOOLS)}개)\n")
    sys.stderr.flush()
    while True:
        raw = _read_message(inp)
        if raw is None:
            return 0
        if not raw.strip():
            continue
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            send(_error(None, -32700, f"Parse error: {exc}"))
            continue
        try:
            response = handle_payload(payload, emit=send)
        except Exception as exc:  # noqa: BLE001
            import traceback
            traceback.print_exc(file=sys.stderr)
            response = _error(None, -32603, f"Internal error: {exc}")
        if response is not None:
            send(response)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="XynxWebEditor MCP 서버 (stdio) — AI 클라이언트에 영상 편집 툴 9종 제공")
    ap.add_argument("--check", action="store_true", help="툴 목록·ffmpeg 상태를 JSON 으로 출력하고 종료")
    ap.add_argument("--version", action="store_true", help="버전 출력")
    args = ap.parse_args(argv)

    if args.version:
        print(f"{SERVICE} {VERSION}")
        return 0
    if args.check:
        try:
            ff = _ffmpeg()
            ff_info = {"path": ff, "version": R.ffmpeg_version(ff),
                       "ffprobe": R.find_ffprobe(ff)}
        except R.RenderError as exc:
            ff_info = {"path": None, "error": str(exc)}
        print(json.dumps({"service": SERVICE, "version": VERSION, "protocol": LATEST_PROTOCOL,
                          "ffmpeg": ff_info, "tools": [t["name"] for t in TOOLS]},
                         ensure_ascii=False, indent=2))
        return 0
    try:
        return serve_stdio()
    except KeyboardInterrupt:
        return 0
    except BrokenPipeError:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
