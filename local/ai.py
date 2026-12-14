#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor — AI 기능 (배경 제거 · 자동 자막)

두 가지 AI 기능을 선택 패키지로 붙인다. 무거운 의존성은 **선택 설치**이며,
없는 환경에서도 서버·MCP 가 죽지 않고 '설치 안내 + 상태' 를 돌려준다.

  · 배경 제거(누끼)   rembg (+ onnxruntime)
        pip install rembg onnxruntime
  · 자동 자막(STT)    faster-whisper
        pip install faster-whisper
    대안             openai-whisper
        pip install openai-whisper

공개 함수
  stt_status() / bg_status()            → 기능 상태 dict (available·engine·hint)
  transcribe(path, language)            → 타임코드 자막 세그먼트
  segments_to_srt(segments)             → SRT 문자열
  remove_background(src, dst)           → 이미지 누끼 PNG(RGBA)
  make_matte(src, dst, ...)             → 영상 누끼 마스크(흑백 MP4)

환경 변수
  XYNX_AI_MOCK=1       모델 없이 결정론적 결과 (테스트·CI)
  XYNX_AI_DISABLE=1    설치돼 있어도 AI 를 끈다 (미설치 경로 검증)
  XYNX_WHISPER_MODEL   자막 모델 이름 (기본 base / whisper 는 base)
  XYNX_REMBG_MODEL     누끼 모델 이름 (기본 u2netp — 가볍고 빠름)
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

SERVICE = "xynx-ai"
VERSION = "1.0.0"

STT_INSTALL = "pip install faster-whisper"
STT_INSTALL_ALT = "pip install openai-whisper"
BG_INSTALL = "pip install rembg onnxruntime"

STT_LANGUAGES = ("auto", "ko", "en")
BG_MODES = ("original", "solid", "blur")

# 모의(mock) 누끼가 남기는 전경 영역 — 화면 대비 비율 (x0, y0, x1, y1)
MOCK_FG_BOX = (0.28, 0.12, 0.72, 0.92)

_MOCK_STT_KO = [
    "안녕하세요, 오늘은 짧은 영상 만드는 법을 알려드릴게요.",
    "첫 장면은 시선을 잡는 한 문장으로 시작합니다.",
    "자막은 화면 아래쪽에 크게, 두 줄을 넘기지 않게 넣어 주세요.",
    "효과음은 장면이 바뀌는 순간에만 짧게 넣습니다.",
    "마지막에 구독과 저장을 부탁하는 한마디로 마무리합니다.",
]
_MOCK_STT_EN = [
    "Hi, today I will show you how to make a short video.",
    "Open with one line that grabs attention.",
    "Keep the captions large and at most two lines.",
    "Add a sound effect only when the scene changes.",
    "Close with a simple call to action.",
]


class AIUnavailable(RuntimeError):
    """선택 패키지가 없거나 기능이 꺼져 있을 때. status 를 함께 담는다."""

    def __init__(self, message: str, status: dict | None = None):
        super().__init__(message)
        self.status = status or {}


# ---------------------------------------------------------------------------
# 환경
# ---------------------------------------------------------------------------

def _env_flag(name: str) -> bool:
    return str(os.environ.get(name) or "").strip().lower() in ("1", "true", "yes", "on")


def mock_enabled() -> bool:
    return _env_flag("XYNX_AI_MOCK")


def disabled() -> bool:
    return _env_flag("XYNX_AI_DISABLE")


def _module(name: str):
    """설치 여부만 조용히 확인한다 (import 실패는 None)."""
    try:
        return __import__(name)
    except Exception:  # noqa: BLE001 — 어떤 실패든 '없음' 으로 본다
        return None


def stt_engine() -> str | None:
    if disabled():
        return None
    if _module("faster_whisper") is not None:
        return "faster-whisper"
    if _module("whisper") is not None:
        return "whisper"
    return None


def bg_engine() -> str | None:
    if disabled():
        return None
    if _module("rembg") is not None:
        return "rembg"
    return None


def _model_name(default: str) -> str:
    return str(os.environ.get("XYNX_WHISPER_MODEL") or default).strip() or default


def stt_status() -> dict:
    engine = "mock" if mock_enabled() and not disabled() else stt_engine()
    return {
        "feature": "autoCaptions",
        "available": bool(engine),
        "engine": engine or "none",
        "mocked": engine == "mock",
        "model": _model_name("base"),
        "languages": list(STT_LANGUAGES),
        "installed": engine in ("faster-whisper", "whisper"),
        "hint": ("설치되어 있지 않습니다. 로컬 엔진에서 한 번만 설치하면 됩니다 — "
                 f"{STT_INSTALL} (또는 {STT_INSTALL_ALT}) 후 엔진을 다시 시작하세요."
                 if not engine else ""),
        "installCommand": STT_INSTALL,
        "installCommandAlt": STT_INSTALL_ALT,
    }


def bg_status() -> dict:
    engine = "mock" if mock_enabled() and not disabled() else bg_engine()
    return {
        "feature": "backgroundRemoval",
        "available": bool(engine),
        "engine": engine or "none",
        "mocked": engine == "mock",
        "model": str(os.environ.get("XYNX_REMBG_MODEL") or "u2netp"),
        "modes": list(BG_MODES),
        "installed": engine == "rembg",
        "hint": ("설치되어 있지 않습니다. 웹 프리뷰는 브라우저 AI(Selfie Segmentation)로 누끼를 "
                 f"보여 주고, 내보내기(FFmpeg)는 {BG_INSTALL} 후 사용할 수 있습니다."
                 if not engine else ""),
        "installCommand": BG_INSTALL,
    }


def ai_status() -> dict:
    return {"service": SERVICE, "version": VERSION,
            "mock": mock_enabled() and not disabled(), "disabled": disabled(),
            "autoCaptions": stt_status(), "backgroundRemoval": bg_status()}


# ---------------------------------------------------------------------------
# 미디어 길이 (ffmpeg 출력 파싱 — render.probe_media 사용)
# ---------------------------------------------------------------------------

def _probe(path: str) -> dict:
    try:
        import render as R  # 같은 폴더
        return R.probe_media(path, R.find_ffmpeg())
    except Exception:  # noqa: BLE001
        return {"duration": 0.0, "width": 0, "height": 0}


def _ffmpeg() -> str:
    import render as R
    return R.find_ffmpeg()


# ---------------------------------------------------------------------------
# 자동 자막 (STT)
# ---------------------------------------------------------------------------

def _split_sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[.!?。？！])\s+", " ".join(str(text).split()))
    return [p.strip() for p in parts if p.strip()]


def _spread_words(text: str, start: float, end: float) -> list[dict]:
    """단어 시간을 모를 때(목업·openai-whisper) 글자 수 비율로 나눈 단어 목록 (절대 초)."""
    toks = str(text or "").split()
    total = sum(len(t) for t in toks) or 1
    out, at = [], float(start)
    for i, t in enumerate(toks):
        e = float(end) if i == len(toks) - 1 else at + (float(end) - float(start)) * len(t) / total
        out.append({"word": t, "start": round(at, 3), "end": round(e, 3)})
        at = e
    return out


def _seg_words(seg) -> list[dict]:
    """faster-whisper 세그먼트의 단어 시간 (절대 초). 빈 단어는 뺀다."""
    out = []
    for w in getattr(seg, "words", None) or []:
        word = str(getattr(w, "word", "") or "").strip()
        if not word:
            continue
        out.append({"word": word, "start": round(float(w.start), 3), "end": round(float(w.end), 3)})
    return out


def _mock_transcribe(path: str, language: str) -> dict:
    dur = float(_probe(path).get("duration") or 0.0)
    if dur <= 0.2:
        dur = 4.0
    lang = "en" if str(language).lower().startswith("en") else "ko"
    script = _MOCK_STT_EN if lang == "en" else _MOCK_STT_KO
    n = max(1, min(len(script), int(dur // 1.6) or 1))
    step = dur / n
    segments = []
    for i in range(n):
        st = round(i * step, 2)
        en = round(min(dur, (i + 1) * step - 0.06), 2)
        text = script[i % len(script)]
        segments.append({"start": st, "end": en, "text": text,
                         "words": _spread_words(text, st, en)})
    return {"ok": True, "engine": "mock", "mocked": True, "model": "mock",
            "language": lang, "languageProbability": 1.0, "duration": round(dur, 2),
            "segments": segments, "text": " ".join(s["text"] for s in segments)}


def transcribe(path: str, language: str = "auto", model: str | None = None,
               word_timestamps: bool = False) -> dict:
    """영상/오디오 → 타임코드 자막. 실패하면 AIUnavailable(status 포함)."""
    full = os.path.abspath(os.path.expanduser(str(path or "")))
    if not os.path.isfile(full):
        raise FileNotFoundError(f"미디어 파일을 찾을 수 없습니다: {full}")
    lang = str(language or "auto").lower()
    if lang not in STT_LANGUAGES:
        lang = "auto"
    if disabled():
        raise AIUnavailable("AI 기능이 꺼져 있습니다 (XYNX_AI_DISABLE=1).", stt_status())
    if mock_enabled():
        return _mock_transcribe(full, lang)

    engine = stt_engine()
    if engine is None:
        status = stt_status()
        raise AIUnavailable(status["hint"] or "STT 엔진이 없습니다.", status)

    name = model or _model_name("base" if engine == "whisper" else "base")
    started = time.time()
    whisper_lang = None if lang == "auto" else lang
    segments: list[dict] = []
    prob = 0.0
    if engine == "faster-whisper":
        from faster_whisper import WhisperModel  # type: ignore
        whisper = WhisperModel(name, device="cpu", compute_type="int8")
        iterator, info = whisper.transcribe(full, language=whisper_lang, vad_filter=True,
                                            word_timestamps=word_timestamps)
        prob = float(getattr(info, "language_probability", 0.0) or 0.0)
        if not whisper_lang:
            whisper_lang = getattr(info, "language", None) or "auto"
        for seg in iterator:
            text = str(getattr(seg, "text", "") or "").strip()
            if text:
                item = {"start": round(float(seg.start), 2),
                        "end": round(float(seg.end), 2), "text": text}
                if word_timestamps:
                    item["words"] = _seg_words(seg)
                segments.append(item)
    else:
        import whisper as openai_whisper  # type: ignore
        whisper = openai_whisper.load_model(name)
        result = whisper.transcribe(full, language=whisper_lang, fp16=False,
                                    word_timestamps=word_timestamps)
        if not whisper_lang:
            whisper_lang = result.get("language") or "auto"
        for seg in result.get("segments") or []:
            text = str(seg.get("text") or "").strip()
            if text:
                item = {"start": round(float(seg.get("start", 0)), 2),
                        "end": round(float(seg.get("end", 0)), 2), "text": text}
                if word_timestamps:
                    words = [{"word": str(w.get("word") or "").strip(),
                              "start": round(float(w.get("start", 0)), 3),
                              "end": round(float(w.get("end", 0)), 3)}
                             for w in (seg.get("words") or []) if str(w.get("word") or "").strip()]
                    item["words"] = words or _spread_words(text, item["start"], item["end"])
                segments.append(item)

    return {
        "ok": True, "engine": engine, "mocked": False, "model": name,
        "language": whisper_lang or lang,
        "languageProbability": round(prob, 3),
        "duration": round(float(_probe(full).get("duration") or 0.0), 2),
        "segments": segments,
        "text": " ".join(s["text"] for s in segments),
        "elapsed": round(time.time() - started, 2),
    }


def segments_to_srt(segments: list[dict]) -> str:
    def ts(sec: float) -> str:
        sec = max(0.0, float(sec))
        h = int(sec // 3600)
        m = int((sec % 3600) // 60)
        s = int(sec % 60)
        ms = int(round((sec - int(sec)) * 1000))
        if ms == 1000:
            s += 1
            ms = 0
        return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

    lines = []
    for i, seg in enumerate(segments or [], 1):
        lines.append(str(i))
        lines.append(f"{ts(seg.get('start', 0))} --> {ts(seg.get('end', 0))}")
        lines.append(str(seg.get("text") or "").strip())
        lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 배경 제거 (누끼)
# ---------------------------------------------------------------------------

def _mock_alpha_filter() -> str:
    x0, y0, x1, y1 = MOCK_FG_BOX
    return (f"format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':"
            f"a='if(between(X,W*{x0},W*{x1})*between(Y,H*{y0},H*{y1}),255,0)'")


def _mock_matte_filter(width: int, height: int) -> str:
    x0, y0, x1, y1 = MOCK_FG_BOX
    w = max(2, int(round(width * (x1 - x0) / 2)) * 2)
    h = max(2, int(round(height * (y1 - y0) / 2)) * 2)
    x = max(0, int(round(width * x0)))
    y = max(0, int(round(height * y0)))
    return f"format=gray,drawbox=x={x}:y={y}:w={w}:h={h}:color=white:t=fill"


def remove_background(src: str, dst: str | None = None, mock: bool | None = None) -> dict:
    """이미지 → 누끼 PNG(RGBA). rembg 가 없으면 AIUnavailable."""
    full = os.path.abspath(os.path.expanduser(str(src or "")))
    if not os.path.isfile(full):
        raise FileNotFoundError(f"이미지 파일을 찾을 수 없습니다: {full}")
    out = os.path.abspath(dst or (os.path.splitext(full)[0] + "-nukgi.png"))
    use_mock = mock_enabled() if mock is None else bool(mock)
    started = time.time()
    if disabled():
        raise AIUnavailable("AI 기능이 꺼져 있습니다 (XYNX_AI_DISABLE=1).", bg_status())
    if use_mock:
        os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
        proc = subprocess.run([_ffmpeg(), "-hide_banner", "-nostdin", "-y", "-i", full,
                               "-vf", _mock_alpha_filter(), "-frames:v", "1", out],
                              capture_output=True, text=True)
        if proc.returncode != 0 or not os.path.isfile(out):
            raise RuntimeError("모의 누끼 생성 실패: " + (proc.stderr or "")[-400:])
        engine = "mock"
    else:
        if bg_engine() is None:
            status = bg_status()
            raise AIUnavailable(status["hint"] or "rembg 가 없습니다.", status)
        from rembg import new_session, remove  # type: ignore
        session = new_session(str(os.environ.get("XYNX_REMBG_MODEL") or "u2netp"))
        with open(full, "rb") as fh:
            data = fh.read()
        result = remove(data, session=session, post_process_mask=True)
        os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
        with open(out, "wb") as fh:
            fh.write(result)
        engine = "rembg"
    return {"ok": True, "engine": engine, "mocked": engine == "mock", "out": out,
            "bytes": os.path.getsize(out), "width": _probe(out).get("width", 0),
            "height": _probe(out).get("height", 0),
            "elapsed": round(time.time() - started, 2)}


def make_matte(src: str, dst: str | None = None, fps: float = 12.0,
               max_side: int = 480, mock: bool | None = None) -> dict:
    """영상 → 누끼 마스크 MP4(흑백, 전경=흰색). 렌더는 이 마스크로 알파 합성한다."""
    full = os.path.abspath(os.path.expanduser(str(src or "")))
    if not os.path.isfile(full):
        raise FileNotFoundError(f"영상 파일을 찾을 수 없습니다: {full}")
    meta = _probe(full)
    duration = float(meta.get("duration") or 0.0)
    if duration <= 0.05:
        raise RuntimeError("영상 길이를 읽지 못했습니다 — 파일을 확인하세요.")
    out = os.path.abspath(dst or (os.path.splitext(full)[0] + ".matte.mp4"))
    use_mock = mock_enabled() if mock is None else bool(mock)
    started = time.time()
    if disabled():
        raise AIUnavailable("AI 기능이 꺼져 있습니다 (XYNX_AI_DISABLE=1).", bg_status())

    width = int(meta.get("width") or 0) or 720
    height = int(meta.get("height") or 0) or 1280
    scale = 1.0
    short_side = max(1, min(width, height))
    if max_side and short_side > max_side:
        scale = max_side / float(short_side)
    mw = max(2, int(round(width * scale)) // 2 * 2)
    mh = max(2, int(round(height * scale)) // 2 * 2)

    if use_mock:
        # 모의 마스크: 검정 캔버스에 전경 사각형만 흰색 (원본 픽셀과 무관·결정론적)
        proc = subprocess.run([
            _ffmpeg(), "-hide_banner", "-nostdin", "-y",
            "-f", "lavfi", "-i", f"color=c=black:s={mw}x{mh}:r={fps:g}",
            "-vf", _mock_matte_filter(mw, mh), "-t", f"{duration:.3f}",
            "-c:v", "libx264", "-pix_fmt", "gray", "-crf", "18", "-an", out],
            capture_output=True, text=True)
        if proc.returncode != 0 or not os.path.isfile(out):
            raise RuntimeError("모의 마스크 생성 실패: " + (proc.stderr or "")[-400:])
        return {"ok": True, "engine": "mock", "mocked": True, "out": out,
                "width": mw, "height": mh, "fps": round(fps, 3),
                "duration": round(duration, 3), "bytes": os.path.getsize(out),
                "elapsed": round(time.time() - started, 2)}

    if bg_engine() is None:
        status = bg_status()
        raise AIUnavailable(status["hint"] or "rembg 가 없습니다.", status)

    from rembg import new_session, remove  # type: ignore
    session = new_session(str(os.environ.get("XYNX_REMBG_MODEL") or "u2netp"))
    work = tempfile.mkdtemp(prefix="xynx_matte_")
    try:
        frames_dir = os.path.join(work, "src")
        masks_dir = os.path.join(work, "mask")
        os.makedirs(frames_dir, exist_ok=True)
        os.makedirs(masks_dir, exist_ok=True)
        proc = subprocess.run([
            _ffmpeg(), "-hide_banner", "-nostdin", "-y", "-i", full,
            "-vf", f"fps={fps:g},scale={mw}:{mh}",
            os.path.join(frames_dir, "f_%05d.png")],
            capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError("프레임 추출 실패: " + (proc.stderr or "")[-400:])
        names = sorted(os.listdir(frames_dir))
        if not names:
            raise RuntimeError("프레임을 하나도 추출하지 못했습니다.")
        for i, name in enumerate(names, 1):
            with open(os.path.join(frames_dir, name), "rb") as fh:
                cut = remove(fh.read(), session=session, post_process_mask=True)
            # 알파 채널만 흑백으로 저장 (렌더는 gray 마스크를 알파로 쓴다)
            tmp_png = os.path.join(masks_dir, name)
            with open(tmp_png, "wb") as fh:
                fh.write(cut)
            mask_png = os.path.join(masks_dir, "m_%05d.png" % i)
            subprocess.run([_ffmpeg(), "-hide_banner", "-nostdin", "-y", "-i", tmp_png,
                            "-vf", "alphaextract", "-frames:v", "1", mask_png],
                           capture_output=True, text=True)
            os.unlink(tmp_png)
            if i % 10 == 0:
                sys.stderr.write(f"[ai] matte {i}/{len(names)}\\n")
                sys.stderr.flush()
        proc = subprocess.run([
            _ffmpeg(), "-hide_banner", "-nostdin", "-y", "-framerate", f"{fps:g}",
            "-i", os.path.join(masks_dir, "m_%05d.png"),
            "-c:v", "libx264", "-pix_fmt", "gray", "-crf", "16", "-an", out],
            capture_output=True, text=True)
        if proc.returncode != 0 or not os.path.isfile(out):
            raise RuntimeError("마스크 인코딩 실패: " + (proc.stderr or "")[-400:])
        return {"ok": True, "engine": "rembg", "mocked": False, "out": out,
                "width": mw, "height": mh, "fps": round(fps, 3),
                "duration": round(duration, 3), "bytes": os.path.getsize(out),
                "frames": len(names), "elapsed": round(time.time() - started, 2)}
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main(argv=None) -> int:
    """python3 ai.py --status | --captions <file> | --remove-bg <image> | --matte <video>"""
    import argparse
    import json
    ap = argparse.ArgumentParser(description="XynxWebEditor AI 기능 (배경 제거 · 자동 자막)")
    ap.add_argument("--status", action="store_true", help="AI 기능 상태(JSON)")
    ap.add_argument("--captions", metavar="MEDIA", help="자동 자막(JSON)")
    ap.add_argument("--language", default="auto", choices=list(STT_LANGUAGES))
    ap.add_argument("--remove-bg", metavar="IMAGE", help="이미지 누끼 PNG")
    ap.add_argument("--matte", metavar="VIDEO", help="영상 누끼 마스크 MP4")
    ap.add_argument("--out", help="출력 경로")
    ap.add_argument("--fps", type=float, default=12.0)
    args = ap.parse_args(argv)

    if args.status:
        print(json.dumps(ai_status(), ensure_ascii=False, indent=2))
        return 0
    try:
        if args.captions:
            res = transcribe(args.captions, args.language)
            res["srt"] = segments_to_srt(res["segments"])
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        if args.remove_bg:
            res = remove_background(args.remove_bg, args.out)
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        if args.matte:
            res = make_matte(args.matte, args.out, fps=args.fps)
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0
    except AIUnavailable as exc:
        print(json.dumps({"ok": False, "installed": False, "error": str(exc),
                          **(exc.status or {})}, ensure_ascii=False, indent=2))
        return 3
    ap.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
