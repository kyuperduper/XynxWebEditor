#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""쇼츠·릴스 편집기 - 로컬 FFmpeg 렌더 서버

127.0.0.1:4789 에서만 열리는 HTTP 서버. GitHub Pages 등 외부에 올린 웹 편집기에서
fetch 로 호출할 수 있도록 CORS 를 허용한다.

엔드포인트
  GET  /health                      상태/ffmpeg/폰트/기능 정보
  POST /render                      렌더링
       - multipart/form-data: video(파일) + project(JSON 문자열) [+ bgm(파일)]
       - application/json : {"videoPath": "...", "project": {...}}
       - ?async=1 : 즉시 {"job": "..."} 반환 후 진행률 조회
  POST /extract-audio               오디오만 추출 (multipart: video + project + format)
  GET  /render?job=<id>             진행률/결과 상태
  GET  /render?job=<id>&download=1  완성된 MP4 다운로드
  GET  /                            간단한 사용 안내 페이지

사용 예:
  python3 server.py                 # 기본 127.0.0.1:4789
  python3 server.py --port 5000 --font-file /경로/NotoSansKR-Regular.ttf
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import traceback
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from render import (  # noqa: E402  (같은 폴더 모듈)
    ASPECTS,
    AUDIO_FORMATS,
    DEFAULT_ASPECT,
    RenderError,
    detect_font,
    extract_audio,
    ffmpeg_version,
    find_ffmpeg,
    find_ffprobe,
    find_font_file,
    render,
)

SERVICE = "shorts-editor-renderer"
VERSION = "1.2.0"
HOST_DEFAULT = "127.0.0.1"
PORT_DEFAULT = 4789
MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024  # 4GB
JOB_TTL_SECONDS = 60 * 60                   # 완료된 작업 결과 보관 시간

STATE = {
    "ffmpeg": None,
    "ffmpeg_version": "unknown",
    "font_family": "sans-serif",
    "font_file": None,
    "started_at": time.time(),
    "renders": 0,
    "extracts": 0,
}
JOBS: dict[str, dict] = {}
JOBS_LOCK = threading.Lock()
RENDER_SLOTS = threading.Semaphore(2)       # 동시 렌더 2개까지


# ---------------------------------------------------------------------------
# 멀티파트 파싱 (표준 라이브러리만 사용, 대용량 파일은 디스크로 스풀)
# ---------------------------------------------------------------------------

def _scan_boundaries(path: str, boundary: bytes) -> list[int]:
    """파일에서 boundary 마커의 시작 오프셋들을 찾는다."""
    marker = b"--" + boundary
    positions: list[int] = []
    overlap = len(marker) + 4
    with open(path, "rb") as fh:
        tail = b""
        pos = 0
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            buf = tail + chunk
            start = 0
            while True:
                idx = buf.find(marker, start)
                if idx < 0:
                    break
                absolute = pos - len(tail) + idx
                # 앞이 CRLF 이거나 파일 시작이어야 실제 구분자
                if absolute == 0 or buf[max(0, idx - 2):idx] == b"\r\n":
                    positions.append(absolute)
                start = idx + len(marker)
            pos += len(chunk)
            tail = buf[-overlap:]
    return positions


def _parse_headers(blob: bytes) -> dict[str, str]:
    headers: dict[str, str] = {}
    for line in blob.split(b"\r\n"):
        if b":" not in line:
            continue
        key, _, value = line.partition(b":")
        headers[key.decode("latin-1").strip().lower()] = value.decode("utf-8", "replace").strip()
    return headers


def _disposition_param(value: str, name: str) -> str | None:
    m = re.search(rf'{name}="([^"]*)"', value) or re.search(rf"{name}=([^;]+)", value)
    return m.group(1).strip() if m else None


def parse_multipart_file(path: str, boundary: bytes, dest_dir: str) -> dict:
    """스풀된 멀티파트 본문을 필드/파일로 나눈다.
    반환: {"fields": {name: str}, "files": {name: (filename, path)}}"""
    positions = _scan_boundaries(path, boundary)
    if len(positions) < 2:
        raise RenderError("멀티파트 본문을 해석하지 못했습니다 (boundary 없음).")

    fields: dict[str, str] = {}
    files: dict[str, tuple[str, str]] = {}
    size = os.path.getsize(path)

    for i in range(len(positions) - 1):
        start = positions[i]
        end = positions[i + 1]
        with open(path, "rb") as fh:
            fh.seek(start)
            head = fh.read(min(8192, end - start))
        # "--boundary\r\n" 이후 헤더 블록
        if head.startswith(b"--"):
            nl = head.find(b"\r\n")
            head = head[nl + 2:] if nl >= 0 else b""
        sep = head.find(b"\r\n\r\n")
        if sep < 0:
            continue
        headers = _parse_headers(head[:sep])
        disp = headers.get("content-disposition", "")
        name = _disposition_param(disp, "name")
        if not name:
            continue
        filename = _disposition_param(disp, "filename")

        # 본문 범위: 마커 라인 + 헤더 + 빈 줄 이후 ~ 다음 마커 앞 CRLF 전까지
        with open(path, "rb") as fh:
            fh.seek(start)
            prefix = fh.read(max(0, min(end - start, 16384)))
        marker_nl = prefix.find(b"\r\n")
        body_start = start + (marker_nl + 2 if marker_nl >= 0 else 0) + sep + 4
        body_end = max(body_start, end - 2)

        if filename is not None:
            safe = re.sub(r"[^\w.\-가-힣]+", "_", os.path.basename(filename)) or "upload.bin"
            out_path = os.path.join(dest_dir, f"{uuid.uuid4().hex[:8]}_{safe}")
            with open(path, "rb") as src, open(out_path, "wb") as dst:
                src.seek(body_start)
                remaining = body_end - body_start
                while remaining > 0:
                    chunk = src.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    dst.write(chunk)
                    remaining -= len(chunk)
            files[name] = (filename, out_path)
        else:
            with open(path, "rb") as fh:
                fh.seek(body_start)
                raw = fh.read(max(0, body_end - body_start))
            fields[name] = raw.decode("utf-8", "replace")
    return {"fields": fields, "files": files}


# ---------------------------------------------------------------------------
# 작업(Job) 관리
# ---------------------------------------------------------------------------

def _cleanup_jobs() -> None:
    now = time.time()
    with JOBS_LOCK:
        for job_id in [j for j, v in JOBS.items() if now - v.get("updated", now) > JOB_TTL_SECONDS]:
            info = JOBS.pop(job_id, None)
            if info:
                _purge_job_files(info)


def _purge_job_files(info: dict) -> None:
    workdir = info.get("workdir")
    if workdir and os.path.isdir(workdir):
        shutil.rmtree(workdir, ignore_errors=True)


def _new_job() -> str:
    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {"state": "queued", "progress": 0.0, "message": "대기 중",
                        "created": time.time(), "updated": time.time()}
    return job_id


def _set_job(job_id: str, **kwargs) -> None:
    with JOBS_LOCK:
        if job_id in JOBS:
            JOBS[job_id].update(kwargs)
            JOBS[job_id]["updated"] = time.time()


def _run_job(job_id: str, video_path: str, project: dict, out_path: str,
             font_family: str | None, font_dir: str | None, font_file: str | None,
             bgm_path: str | None = None) -> None:
    with RENDER_SLOTS:
        _set_job(job_id, state="running", message="렌더링 중", progress=0.01)

        def on_progress(pct: float) -> None:
            _set_job(job_id, progress=round(min(0.99, max(0.01, pct)), 3))

        try:
            result = render(video_path, project, out_path, ffmpeg=STATE["ffmpeg"],
                            font_family=font_family, font_dir=font_dir,
                            font_file=font_file, progress_cb=on_progress,
                            bgm=bgm_path)
            _set_job(job_id, state="done", progress=1.0, message="완료",
                     result=result, out=out_path)
            with JOBS_LOCK:
                STATE["renders"] += 1
        except RenderError as exc:
            _set_job(job_id, state="error", message=str(exc), error=str(exc))
        except Exception as exc:  # noqa: BLE001 - 예기치 못한 오류도 사용자에게 전달
            traceback.print_exc()
            _set_job(job_id, state="error", message=f"렌더 실패: {exc}", error=str(exc))


# ---------------------------------------------------------------------------
# HTTP 핸들러
# ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = f"{SERVICE}/{VERSION}"
    protocol_version = "HTTP/1.1"

    # --- 공통 -------------------------------------------------------------
    def log_message(self, fmt, *args):  # 기본 로그를 간단히
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def _cors(self) -> None:
        origin = self.headers.get("Origin") or "*"
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept, Range, Origin, X-Requested-With")
        self.send_header("Access-Control-Expose-Headers", "Content-Disposition, Content-Length, Content-Type, X-Render-Info")
        self.send_header("Access-Control-Max-Age", "86400")
        # 공개 페이지(HTTPS) → 127.0.0.1 요청 시 Chromium 의 프라이빗 네트워크 사전요청 허용
        if (self.headers.get("Access-Control-Request-Private-Network") or "").lower() == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, data: bytes, content_type: str, filename: str | None = None,
                    extra: dict | None = None) -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def _send_file(self, path: str, filename: str, content_type: str = "video/mp4",
                   extra: dict | None = None) -> None:
        size = os.path.getsize(path)
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self._cors()
        self.end_headers()
        with open(path, "rb") as fh:
            shutil.copyfileobj(fh, self.wfile, length=1024 * 1024)

    # --- 라우팅 -----------------------------------------------------------
    def do_OPTIONS(self):  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def do_GET(self):  # noqa: N802
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)

        if parsed.path in ("/health", "/api/health"):
            return self._health()
        if parsed.path == "/render":
            job_id = (query.get("job") or [""])[0]
            if not job_id:
                return self._send_json(
                    {"ok": False, "error": "GET /render 는 job 파라미터가 필요합니다."},
                    status=400)
            return self._job_status(job_id, download=bool(query.get("download")))
        if parsed.path in ("/", "/index.html"):
            return self._help_page()
        return self._send_json({"ok": False, "error": "not found", "path": parsed.path},
                               status=404)

    def do_POST(self):  # noqa: N802
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        route = parsed.path
        if route in ("/api/render", "/api/extract-audio"):
            route = route[4:]
        if route not in ("/render", "/extract-audio"):
            return self._send_json({"ok": False, "error": "not found"}, status=404)
        try:
            ctype = (self.headers.get("Content-Type") or "").lower()
            if route == "/extract-audio":
                if not ctype.startswith("multipart/form-data"):
                    return self._send_json(
                        {"ok": False, "error": "extract-audio 는 multipart/form-data 만 지원합니다 (video, project, format)."},
                        status=415)
                return self._extract_audio_multipart(query)
            if ctype.startswith("application/json"):
                return self._render_json(query)
            if ctype.startswith("multipart/form-data"):
                return self._render_multipart(query)
            return self._send_json(
                {"ok": False, "error": "Content-Type 은 multipart/form-data 또는 application/json 이어야 합니다."},
                status=415)
        except RenderError as exc:
            return self._send_json({"ok": False, "error": str(exc)}, status=400)
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return self._send_json({"ok": False, "error": f"서버 오류: {exc}"}, status=500)

    # --- 엔드포인트 -------------------------------------------------------
    def _health(self) -> None:
        _cleanup_jobs()
        with JOBS_LOCK:
            running = sum(1 for j in JOBS.values() if j["state"] in ("queued", "running"))
        payload = {
            "status": "ok",
            "ok": True,
            "service": SERVICE,
            "version": VERSION,
            "ffmpeg": STATE["ffmpeg"],
            "ffmpegVersion": STATE["ffmpeg_version"],
            "ffprobe": STATE.get("ffprobe"),
            "font": {"family": STATE["font_family"], "file": STATE["font_file"]},
            "features": {
                "transitions": ["none", "fade", "dissolve", "wipeleft"],
                "bgm": True,
                "extractAudio": list(AUDIO_FORMATS),
            },
            "output": {"width": ASPECTS[DEFAULT_ASPECT][0], "height": ASPECTS[DEFAULT_ASPECT][1],
                       "aspect": DEFAULT_ASPECT, "fps": 30,
                       "aspects": [{"id": k, "width": v[0], "height": v[1]} for k, v in ASPECTS.items()],
                       "video": "H.264 (libx264 / yuv420p)", "audio": "AAC 192k 48kHz"},
            "jobs": {"active": running, "totalRendered": STATE["renders"]},
            "uptimeSeconds": round(time.time() - STATE["started_at"], 1),
        }
        self._send_json(payload)

    def _job_status(self, job_id: str, download: bool = False) -> None:
        _cleanup_jobs()
        with JOBS_LOCK:
            info = dict(JOBS.get(job_id) or {})
        if not info:
            return self._send_json({"ok": False, "error": "작업을 찾을 수 없습니다 (만료되었을 수 있음)."},
                                   status=404)
        if download:
            if info.get("state") != "done" or not info.get("out") or not os.path.isfile(info["out"]):
                return self._send_json({"ok": False, "state": info.get("state"),
                                        "error": "아직 결과 파일이 없습니다."}, status=409)
            result = info.get("result") or {}
            name = os.path.basename(info["out"])
            return self._send_file(info["out"], name, extra={
                "X-Render-Info": json.dumps({k: result.get(k) for k in
                                             ("width", "height", "fps", "duration", "bytes", "elapsed")})
            })
        public = {k: info.get(k) for k in ("state", "progress", "message", "result", "error")}
        public["ok"] = info.get("state") != "error"
        public["job"] = job_id
        return self._send_json(public)

    def _render_json(self, query: dict) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(body.decode("utf-8"))
        except json.JSONDecodeError as exc:
            raise RenderError(f"JSON 본문을 해석하지 못했습니다: {exc}") from exc
        video_path = data.get("videoPath") or data.get("video")
        if not video_path:
            raise RenderError("videoPath 가 필요합니다 (로컬 파일 경로).")
        if not os.path.isfile(video_path):
            raise RenderError(f"파일이 없습니다: {video_path}")
        project = data.get("project")
        if not isinstance(project, dict):
            raise RenderError("project(편집 내역 JSON)가 필요합니다.")
        self._start_render(query, video_path, project, os.path.basename(video_path))

    def _render_multipart(self, query: dict) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise RenderError("본문이 비어 있습니다.")
        if length > MAX_UPLOAD_BYTES:
            raise RenderError("업로드가 너무 큽니다 (최대 4GB).")
        ctype = self.headers.get("Content-Type") or ""
        m = re.search(r'boundary="?([^";]+)"?', ctype)
        if not m:
            raise RenderError("multipart boundary 를 찾지 못했습니다.")
        boundary = m.group(1).encode("latin-1")

        workdir = tempfile.mkdtemp(prefix="shorts_upload_")
        try:
            body_path = os.path.join(workdir, "_body.bin")
            remaining = length
            with open(body_path, "wb") as fh:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    remaining -= len(chunk)
            if remaining > 0:
                raise RenderError("업로드가 중간에 끊겼습니다. 다시 시도해 주세요.")
            parsed = parse_multipart_file(body_path, boundary, workdir)
            files = parsed["files"]
            fields = parsed["fields"]
            if "video" not in files:
                raise RenderError("video 파일 필드가 필요합니다.")
            original_name, video_path = files["video"]
            project_raw = fields.get("project") or fields.get("projectJson")
            if not project_raw:
                raise RenderError("project(편집 내역 JSON 문자열) 필드가 필요합니다.")
            try:
                project = json.loads(project_raw)
            except json.JSONDecodeError as exc:
                raise RenderError(f"project JSON 해석 실패: {exc}") from exc
            os.remove(body_path)
            bgm_file = files.get("bgm")
            bgm_path = bgm_file[1] if bgm_file else None
            self._start_render(query, video_path, project, original_name, workdir=workdir,
                               bgm_path=bgm_path)
        except Exception:
            shutil.rmtree(workdir, ignore_errors=True)
            raise

    def _extract_audio_multipart(self, query: dict) -> None:
        """원본 영상에서 오디오만 추출해 바로 돌려준다 (동기).
        project 가 있으면 첫 구간 시작~마지막 구간 끝을 잘라낸다."""
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise RenderError("본문이 비었습니다.")
        if length > MAX_UPLOAD_BYTES:
            raise RenderError("업로드가 너무 큽니다 (최대 4GB).")
        ctype = self.headers.get("Content-Type") or ""
        m = re.search(r'boundary="?([^";]+)"?', ctype)
        if not m:
            raise RenderError("multipart boundary 를 찾지 못했습니다.")
        boundary = m.group(1).encode("latin-1")

        workdir = tempfile.mkdtemp(prefix="shorts_audio_")
        try:
            body_path = os.path.join(workdir, "_body.bin")
            remaining = length
            with open(body_path, "wb") as fh:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    fh.write(chunk)
                    remaining -= len(chunk)
            if remaining > 0:
                raise RenderError("업로드가 중간에 끊겼습니다. 다시 시도해 주세요.")
            parsed = parse_multipart_file(body_path, boundary, workdir)
            files, fields = parsed["files"], parsed["fields"]
            if "video" not in files:
                raise RenderError("video 파일 필드가 필요합니다.")
            original_name, video_path = files["video"]
            os.remove(body_path)

            fmt = str(fields.get("format") or (query.get("format") or ["m4a"])[0]).lower()
            start, end = 0.0, None
            project_raw = fields.get("project") or fields.get("projectJson")
            if project_raw:
                try:
                    project = json.loads(project_raw)
                except json.JSONDecodeError as exc:
                    raise RenderError(f"project JSON 해석 실패: {exc}") from exc
                segs = [s for s in (project.get("segments") or []) if isinstance(s, dict)]
                if segs:
                    start = min(float(s.get("start") or 0) for s in segs)
                    last = max(float(s.get("end") or 0) for s in segs)
                    end = last if last > start else None

            out_path = os.path.join(workdir, f"audio.{'mp3' if fmt == 'mp3' else 'm4a'}")
            result = extract_audio(video_path, out_path, start, end, fmt, ffmpeg=STATE["ffmpeg"])
            with JOBS_LOCK:
                STATE["extracts"] = STATE.get("extracts", 0) + 1
            ctype_out = "audio/mpeg" if result["format"] == "mp3" else "audio/mp4"
            with open(out_path, "rb") as fh:
                data = fh.read()
            name = f"{os.path.splitext(os.path.basename(original_name))[0] or 'audio'}_audio.{result['format']}"
            self._send_bytes(data, ctype_out, filename=name, extra={
                "X-Audio-Info": json.dumps({k: result.get(k) for k in
                                            ("format", "start", "end", "duration", "bytes")},
                                           ensure_ascii=False),
            })
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    def _read_body(self):
        return self.rfile


    def _start_render(self, query: dict, video_path: str, project: dict,
                      original_name: str, workdir: str | None = None,
                      bgm_path: str | None = None) -> None:
        base = os.path.splitext(os.path.basename(original_name))[0] or "shorts"
        out_dir = workdir or tempfile.mkdtemp(prefix="shorts_out_")
        out_path = os.path.join(out_dir, f"{base}_shorts.mp4")
        font_family = (query.get("fontFamily") or [None])[0]
        font_dir = (query.get("fontDir") or [None])[0]
        font_file = (query.get("fontFile") or [None])[0]
        async_req = str((query.get("async") or ["0"])[0]).lower() in ("1", "true", "yes")

        if async_req:
            job_id = _new_job()
            with JOBS_LOCK:
                JOBS[job_id].update({"out": out_path, "workdir": out_dir})
            thread = threading.Thread(
                target=_run_job,
                args=(job_id, video_path, project, out_path, font_family, font_dir, font_file,
                      bgm_path),
                daemon=True)
            thread.start()
            return self._send_json({"ok": True, "job": job_id, "state": "queued",
                                    "poll": f"/render?job={job_id}"}, status=202)

        with RENDER_SLOTS:
            try:
                result = render(video_path, project, out_path, ffmpeg=STATE["ffmpeg"],
                                font_family=font_family, font_dir=font_dir,
                                font_file=font_file, bgm=bgm_path)
                with JOBS_LOCK:
                    STATE["renders"] += 1
            finally:
                pass
        try:
            self._send_file(out_path, os.path.basename(out_path), extra={
                "X-Render-Info": json.dumps(result, ensure_ascii=False)
            })
        finally:
            shutil.rmtree(out_dir, ignore_errors=True)

    def _help_page(self) -> None:
        html = """<!doctype html><html lang="ko"><meta charset="utf-8">
<title>쇼츠·릴스 로컬 렌더러</title>
<style>body{font-family:system-ui,-apple-system,'Malgun Gothic',sans-serif;background:#0e0f13;
color:#e7e9ee;margin:0;padding:48px;line-height:1.7}code{background:#1b1e26;padding:2px 6px;
border-radius:6px}a{color:#7cd8ff}h1{font-size:22px}li{margin:4px 0}</style>
<h1>쇼츠·릴스 로컬 렌더러가 실행 중입니다</h1>
<p>이 서버는 이 컴퓨터(127.0.0.1)에서만 열려 있습니다.</p>
<ul>
<li><code>GET /health</code> — 상태 확인</li>
<li><code>POST /render</code> — multipart(video, project[, bgm]) 또는 JSON(videoPath, project)<br>
project.json 의 <code>aspect</code>(9:16·4:5·1:1·16:9)·<code>transitions</code>·<code>bgm</code> 대로 렌더링합니다.</li>
<li><code>POST /extract-audio</code> — multipart(video, project, format=m4a|mp3) → 오디오만 추출</li>
<li><code>GET /render?job=ID</code> — 진행률, <code>&amp;download=1</code> — 결과 다운로드</li>
</ul>
<p>웹 편집기를 열고 상단 배지가 <b>FFmpeg 연결됨</b>으로 바뀌는지 확인하세요.</p>
</html>"""
        return self._send_bytes(html.encode("utf-8"), "text/html; charset=utf-8")


# ---------------------------------------------------------------------------
# 실행
# ---------------------------------------------------------------------------

def build_server(host: str = HOST_DEFAULT, port: int = PORT_DEFAULT,
                 ffmpeg: str | None = None, font_family: str | None = None,
                 font_dir: str | None = None, font_file: str | None = None) -> ThreadingHTTPServer:
    STATE["ffmpeg"] = ffmpeg or find_ffmpeg()
    STATE["ffmpeg_version"] = ffmpeg_version(STATE["ffmpeg"])
    STATE["ffprobe"] = find_ffprobe(STATE["ffmpeg"])
    family, _fdir = detect_font(font_family, font_dir)
    STATE["font_family"] = family
    STATE["font_file"] = find_font_file(font_file)
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    return httpd


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="쇼츠·릴스 편집기 로컬 렌더 서버")
    ap.add_argument("--host", default=HOST_DEFAULT, help="바인드 주소 (기본 127.0.0.1)")
    ap.add_argument("--port", type=int, default=PORT_DEFAULT, help=f"포트 (기본 {PORT_DEFAULT})")
    ap.add_argument("--ffmpeg", help="ffmpeg 실행 파일 경로")
    ap.add_argument("--font-family", help="자막 폰트 패밀리")
    ap.add_argument("--font-dir", help="폰트 디렉터리")
    ap.add_argument("--font-file", help="자막용 폰트 파일 경로")
    args = ap.parse_args(argv)

    try:
        httpd = build_server(args.host, args.port, args.ffmpeg,
                             args.font_family, args.font_dir, args.font_file)
    except RenderError as exc:
        print(f"오류: {exc}", file=sys.stderr)
        return 2
    except OSError as exc:
        if getattr(exc, "errno", None) in (48, 98, 10048):
            print(f"오류: 포트 {args.port} 가 이미 사용 중입니다. 다른 포트로 실행하세요.", file=sys.stderr)
        else:
            print(f"오류: {exc}", file=sys.stderr)
        return 1

    host, port = httpd.server_address[0], httpd.server_address[1]
    print(f"쇼츠·릴스 로컬 렌더러 v{VERSION}")
    print(f"  주소: http://{host}:{port}/   (health: /health)")
    print(f"  ffmpeg: {STATE['ffmpeg']}")
    print(f"  자막 폰트: {STATE['font_family']} ({STATE['font_file'] or '시스템 기본'})")
    print("  중지: Ctrl+C")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n종료합니다.")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
