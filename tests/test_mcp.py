#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor MCP 서버 자동 검증 — stdio + HTTP(/mcp)

검증 항목
  1.  stdio initialize(프로토콜 협상) · notifications/initialized · ping
  2.  tools/list — 툴 16종의 이름·입력 스키마
  3.  inspect_media — 영상/사진/오디오 메타데이터
  4.  create_project — v2 project.json 생성
  5.  add_clip ×2 (영상 트림 + 사진) · color_preset · zoom/pan
  6.  set_transition · add_subtitle(자유 좌표) · set_bgm
  7.  get_project — 타임라인 요약(클립/자막/BGM/총 길이)
  8.  render_video — 실제 MP4(1080×1920 · 길이 · 오디오) 검증
  9.  extract_audio — 실제 M4A 추출 검증
  10. 2차 확장 — add_sfx · set_effect · add_pip · set_subtitle_animation ·
      set_chromakey · auto_captions(mock) · remove_background(mock) · 통합 렌더
  11. AI 미설치 경로 — XYNX_AI_DISABLE=1 에서 auto_captions 가 설치 안내를 돌려주는가
  12. 오류 처리 — 중복 create_project · 마지막 클립 전환 · 오디오 클립 · 없는 툴
  13. POST /mcp + /auto-captions · /remove-bg (server.py)
  11. POST /mcp — initialize · tools/list · tools/call · 알림(202) · 파싱 오류(400)
  12. CORS 프리플라이트 · GET /mcp 405

사용:
  python3 tests/test_mcp.py [--keep]
필요: python3, ffmpeg(없으면 imageio-ffmpeg), tests/media/*.mp4|png|m4a
"""
from __future__ import annotations

import argparse
import json
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL = os.path.join(ROOT, "local")
MEDIA = os.path.join(ROOT, "tests", "media")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
GREEN = os.path.join(MEDIA, "clip_green.mp4")
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")

PASS: list[str] = []
FAIL: list[str] = []
SKIP: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    tag = "" if not detail else " — " + detail
    if cond:
        PASS.append(name + tag)
        print(f"  ✅ {name}{tag}")
    else:
        FAIL.append(name + tag)
        print(f"  ❌ {name}{tag}")
    return bool(cond)


def ffmpeg_bin() -> str:
    env = os.environ.get("FFMPEG_BIN")
    if env:
        return env
    found = shutil.which("ffmpeg")
    if found:
        return found
    import imageio_ffmpeg  # type: ignore
    return imageio_ffmpeg.get_ffmpeg_exe()


def frame_px(video: str, t: float, x: int, y: int, tag: str) -> tuple:
    """영상의 t초 프레임에서 (x,y) 픽셀 RGB (PIL 없으면 ffmpeg rawvideo 폴백)."""
    out = os.path.join(tempfile.gettempdir(), f"xynx-px-{tag}.png")
    subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-ss", f"{t:.3f}", "-i", video,
                    "-frames:v", "1", out], capture_output=True)
    try:
        from PIL import Image
        im = Image.open(out).convert("RGB")
        w, h = im.size
        return im.getpixel((max(0, min(w - 1, x)), max(0, min(h - 1, y))))
    except ImportError:
        pr = probe(out)
        w = max(1, pr["width"])
        h = max(1, pr["height"])
        cx = max(0, min(w - 1, int(x)))
        cy = max(0, min(h - 1, int(y)))
        raw = subprocess.run(
            [ffmpeg_bin(), "-hide_banner", "-i", out, "-vf", f"crop=1:1:{cx}:{cy}",
             "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
            capture_output=True
        ).stdout
        return (raw[0], raw[1], raw[2]) if len(raw) >= 3 else (0, 0, 0)


def probe(path: str) -> dict:
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path],
                         capture_output=True, text=True).stderr
    dur = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", out)
    vid = re.search(r"Video:\s*([^\n]+)", out)
    seconds = 0.0
    if dur:
        seconds = int(dur.group(1)) * 3600 + int(dur.group(2)) * 60 + float(dur.group(3))
    size = re.search(r"(\d{2,5})x(\d{2,5})", vid.group(1)) if vid else None
    return {"duration": round(seconds, 2),
            "width": int(size.group(1)) if size else 0,
            "height": int(size.group(2)) if size else 0,
            "audio": " Audio:" in out}


# ---------------------------------------------------------------------------
# stdio 클라이언트
# ---------------------------------------------------------------------------

class MCPStdio:
    def __init__(self, env_extra: dict | None = None) -> None:
        env = dict(os.environ)
        env.update(env_extra or {})
        self.proc = subprocess.Popen(
            [sys.executable, os.path.join(LOCAL, "mcp_server.py")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", bufsize=1, cwd=ROOT, env=env)
        self.inbox: "queue.Queue[dict | None]" = queue.Queue()
        self.notes: list[dict] = []
        self.stderr: list[str] = []
        self._id = 0
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                self.inbox.put(json.loads(line))
            except ValueError:
                self.stderr.append("[non-json stdout] " + line[:400])
        self.inbox.put(None)

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self.stderr.append(line.rstrip())

    def send(self, obj: dict) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()

    def notify(self, method: str, params: dict | None = None) -> None:
        msg = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        self.send(msg)

    def request(self, method: str, params: dict | None = None, timeout: float = 600) -> dict:
        self._id += 1
        mid = self._id
        msg = {"jsonrpc": "2.0", "id": mid, "method": method}
        if params is not None:
            msg["params"] = params
        self.send(msg)
        deadline = time.time() + timeout
        while True:
            left = deadline - time.time()
            if left <= 0:
                raise TimeoutError(f"{method} 응답 없음 ({timeout}s)")
            try:
                item = self.inbox.get(timeout=left)
            except queue.Empty:
                raise TimeoutError(f"{method} 응답 없음 ({timeout}s)")
            if item is None:
                raise RuntimeError("MCP 서버가 종료되었습니다: " + " | ".join(self.stderr[-4:]))
            if "id" not in item:
                self.notes.append(item)
                continue
            if item.get("id") == mid:
                return item

    def call(self, name: str, arguments: dict, timeout: float = 600) -> dict:
        """tools/call → (payload, is_error). raises on JSON-RPC error."""
        resp = self.request("tools/call", {"name": name, "arguments": arguments}, timeout=timeout)
        if "error" in resp:
            raise RuntimeError(f"{name} JSON-RPC 오류: {resp['error']}")
        result = resp.get("result") or {}
        payload = result.get("structuredContent")
        if payload is None:
            text = (result.get("content") or [{}])[0].get("text", "")
            payload = json.loads(text) if text else {}
        return {"payload": payload, "isError": bool(result.get("isError")), "raw": result}

    def close(self) -> None:
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.proc.kill()


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

def http_post(url: str, payload, timeout: float = 600):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if not isinstance(payload, bytes) else payload
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/json",
                                          "Accept": "application/json, text/event-stream"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            return resp.status, dict(resp.headers), (json.loads(body) if body else None)
    except urllib.error.HTTPError as exc:
        body = exc.read()
        try:
            parsed = json.loads(body) if body else None
        except ValueError:
            parsed = body[:400]
        return exc.code, dict(exc.headers), parsed


def http_post_raw(url: str, payload, timeout: float = 300):
    """(status, headers, body bytes) — PNG 같은 바이너리 응답용"""
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read()


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# ---------------------------------------------------------------------------
# 시나리오
# ---------------------------------------------------------------------------

def run_stdio(tmp: str) -> dict:
    print("\n[1] stdio MCP — initialize → tools/list")
    cli = MCPStdio({"XYNX_AI_MOCK": "1"})
    info: dict = {}
    try:
        init = cli.request("initialize", {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "xynx-test", "version": "1.0"},
        }, timeout=60)
        r = init.get("result") or {}
        info["init"] = r
        check("initialize 응답", "result" in init, json.dumps(init.get("error", ""))[:200])
        check("프로토콜 협상", r.get("protocolVersion") == "2024-11-05", str(r.get("protocolVersion")))
        check("tools capability", isinstance((r.get("capabilities") or {}).get("tools"), dict))
        check("serverInfo.name", (r.get("serverInfo") or {}).get("name") == "xynx-web-editor",
              str(r.get("serverInfo")))
        check("instructions 포함", bool(str(r.get("instructions") or "").strip()))

        cli.notify("notifications/initialized")
        pong = cli.request("ping", timeout=30)
        check("ping → {}", (pong.get("result") == {}))

        listing = cli.request("tools/list", timeout=30)
        tools = (listing.get("result") or {}).get("tools") or []
        names = [t.get("name") for t in tools]
        expected = ["inspect_media", "create_project", "get_project", "add_clip", "set_transition",
                    "add_subtitle", "set_bgm", "render_video", "extract_audio",
                    "add_sfx", "set_effect", "add_pip", "set_subtitle_animation",
                    "set_chromakey", "auto_captions", "remove_background"]
        v3_tools = ["list_tracks", "add_track", "set_track", "add_track_item"]
        media_tools = ["list_media_dir", "add_local_media_clip"]
        check("tools/list 22종 (기존 16 + v3 트랙 4 + 미디어 폴더 2)",
              len(tools) == 22 and names[:16] == expected and names[16:20] == v3_tools
              and names[20:] == media_tools,
              ", ".join(map(str, names)))
        check("모든 툴에 description", all(str(t.get("description") or "").strip() for t in tools))
        check("모든 툴 inputSchema object", all(
            (t.get("inputSchema") or {}).get("type") == "object" for t in tools))
        by_name = {t["name"]: t for t in tools}
        clip_schema = (by_name.get("add_clip") or {}).get("inputSchema") or {}
        clip_props = clip_schema.get("properties") or {}
        check("add_clip 스키마 파라미터", all(k in clip_props for k in (
            "project_path", "media_path", "src_start", "src_end", "speed",
            "color_preset", "zoom", "pan_x", "pan_y")), ", ".join(clip_props))
        check("add_clip 필수값", set(clip_schema.get("required") or []) == {"project_path", "media_path"})
        check("add_clip color_preset enum", set((clip_props.get("color_preset") or {}).get("enum") or [])
              == {"none", "vivid", "cinema", "mono", "soft", "punch"})
        check("set_transition 필수/선택", set(((by_name.get("set_transition") or {}).get("inputSchema") or {})
                                         .get("required") or []) == {"project_path", "clip_index"})
        check("render_video 필수값", set(((by_name.get("render_video") or {}).get("inputSchema") or {})
                                     .get("required") or []) == {"project_path", "output_mp4"})
        check("extract_audio format enum", set((((by_name.get("extract_audio") or {}).get("inputSchema") or {})
                                                .get("properties") or {}).get("format", {}).get("enum") or [])
              == {"m4a", "mp3", "wav"})
        sfx_schema = (by_name.get("add_sfx") or {}).get("inputSchema") or {}
        check("add_sfx 스키마", set(sfx_schema.get("required") or []) == {"project_path", "sfx_id", "track_start"}
              and len((sfx_schema.get("properties") or {}).get("sfx_id", {}).get("enum") or []) == 12)
        eff_schema = (by_name.get("set_effect") or {}).get("inputSchema") or {}
        check("set_effect 스키마", set((eff_schema.get("properties") or {}).get("effect", {}).get("enum") or [])
              == {"none", "vignette", "blur", "glitch", "grain", "shake", "retro", "mirror"})
        pip_schema = (by_name.get("add_pip") or {}).get("inputSchema") or {}
        check("add_pip 스키마", all(k in (pip_schema.get("properties") or {}) for k in
                                  ("project_path", "media_path", "track_start", "duration", "x", "y", "scale", "opacity")))
        anim_schema = (by_name.get("set_subtitle_animation") or {}).get("inputSchema") or {}
        check("set_subtitle_animation 스키마", set(((anim_schema.get("properties") or {})
                                                   .get("animation", {})).get("enum") or [])
              == {"none", "fade", "pop", "slideUp", "typewriter"})
        chroma_schema = (by_name.get("set_chromakey") or {}).get("inputSchema") or {}
        check("set_chromakey 스키마", all(k in (chroma_schema.get("properties") or {}) for k in
                                         ("color", "similarity", "blend")))
        bg_schema = (by_name.get("remove_background") or {}).get("inputSchema") or {}
        check("remove_background 스키마", set(((bg_schema.get("properties") or {})
                                              .get("bg_mode", {})).get("enum") or []) == {"original", "solid", "blur"})
        cap_schema = (by_name.get("auto_captions") or {}).get("inputSchema") or {}
        check("auto_captions 스키마", set(((cap_schema.get("properties") or {})
                                          .get("language", {})).get("enum") or []) == {"auto", "ko", "en"})
        check("알림 처리 후에도 서버 응답", isinstance(pong.get("result"), dict))
        info["tools"] = names

        print("\n[2] inspect_media — 영상 · 사진 · 오디오")
        video_meta = cli.call("inspect_media", {"path": CLIP_P}, timeout=120)
        vp = video_meta["payload"]
        check("영상 메타", vp.get("kind") == "video" and vp.get("width") == 720
              and vp.get("height") == 1280 and 4.0 <= float(vp.get("duration") or 0) <= 5.0,
              f"{vp.get('width')}x{vp.get('height')} {vp.get('duration')}s audio={vp.get('has_audio')}")
        check("영상 오디오 유무", vp.get("has_audio") is True)
        photo_meta = cli.call("inspect_media", {"path": PHOTO}, timeout=120)["payload"]
        check("사진 메타", photo_meta.get("kind") == "image" and photo_meta.get("width") == 1080
              and photo_meta.get("height") == 1920 and photo_meta.get("has_audio") is False,
              f"{photo_meta.get('width')}x{photo_meta.get('height')}")
        bgm_meta = cli.call("inspect_media", {"path": BGM}, timeout=120)["payload"]
        check("오디오 메타", bgm_meta.get("kind") == "audio"
              and float(bgm_meta.get("duration") or 0) > 0 and bgm_meta.get("has_audio"),
              f"{bgm_meta.get('duration')}s {bgm_meta.get('sampleRate')}Hz")

        print("\n[2b] v3 트랙 툴 — list_tracks · add_track · set_track · add_track_item")
        tr_proj = os.path.join(tmp, "mcp-tracks.json")
        cli.call("create_project", {"project_path": tr_proj, "aspect": "9:16"}, timeout=60)
        base = cli.call("list_tracks", {"project_path": tr_proj}, timeout=60)["payload"]
        check("list_tracks 기본 4트랙",
              [t["name"] for t in (base.get("tracks") or [])] == ["V1", "S1", "A1", "SFX"],
              ", ".join(t["name"] for t in (base.get("tracks") or [])))
        v2 = cli.call("add_track", {"project_path": tr_proj, "type": "video"}, timeout=60)["payload"]
        check("add_track → V2", (v2.get("track") or {}).get("name") == "V2",
              str(v2.get("track")))
        layer = cli.call("add_track_item", {"project_path": tr_proj, "track": "V2",
                                             "media_path": CLIP_P, "track_start": 1.0,
                                             "duration": 2.0, "scale": 0.5,
                                             "x": 0.25, "y": 0.25, "opacity": 0.8},
                          timeout=120)["payload"]
        li = layer.get("item") or {}
        check("add_track_item → V2 레이어", li.get("tlStart") == 1.0 and li.get("scale") == 0.5
              and li.get("x") == 0.25 and li.get("mediaId"), str(li)[:160])
        a2 = cli.call("add_track", {"project_path": tr_proj, "type": "audio"}, timeout=60)["payload"]
        check("add_track → A2", (a2.get("track") or {}).get("name") == "A2", str(a2.get("track")))
        ait = cli.call("add_track_item", {"project_path": tr_proj, "track": "A2",
                                           "media_path": BGM, "track_start": 0.5,
                                           "duration": 2.0, "volume": 0.6, "loop": False},
                       timeout=120)["payload"]
        ai = ait.get("item") or {}
        check("add_track_item → A2 오디오", ai.get("start") == 0.5 and ai.get("duration") == 2.0
              and ai.get("mediaId"), str(ai)[:160])
        st = cli.call("set_track", {"project_path": tr_proj, "track": "A2",
                                     "solo": True, "muted": False}, timeout=60)["payload"]
        check("set_track solo", (st.get("track") or {}).get("solo") is True, str(st.get("track")))
        lock = cli.call("set_track", {"project_path": tr_proj, "track": "V2", "locked": True},
                        timeout=60)["payload"]
        check("set_track locked", (lock.get("track") or {}).get("locked") is True, str(lock.get("track")))
        summary = cli.call("get_project", {"project_path": tr_proj}, timeout=60)["payload"]
        check("get_project tracks 요약", any(t["name"] == "V2" for t in (summary.get("tracks") or []))
              and float(summary.get("duration") or 0) >= 3.0, str(summary.get("duration")))

        print("\n[3] create_project → add_clip ×2 → set_transition → add_subtitle → set_bgm")
        project_path = os.path.join(tmp, "mcp-project.json")
        created = cli.call("create_project", {"project_path": project_path, "aspect": "9:16", "fps": 30},
                           timeout=60)
        check("create_project", created["payload"].get("ok") is True and os.path.isfile(project_path),
              str(created["payload"].get("error", "")))
        on_disk = json.load(open(project_path, encoding="utf-8"))
        check("v3 스키마 필드", on_disk.get("app") == "shorts-editor" and on_disk.get("version") == 3
              and on_disk.get("aspect") == "9:16"
              and (on_disk.get("output") or {}).get("width") == 1080
              and (on_disk.get("output") or {}).get("height") == 1920
              and (on_disk.get("output") or {}).get("fps") == 30,
              json.dumps(on_disk.get("output")))
        check("빈 클립/자막/PIP/효과음 배열", on_disk.get("clips") == [] and on_disk.get("subtitles") == []
              and on_disk.get("pips") == [] and on_disk.get("sfx") == []
              and isinstance(on_disk.get("bgm"), dict))
        empty = cli.call("get_project", {"project_path": project_path}, timeout=60)["payload"]
        check("get_project 초기", empty.get("clipCount") == 0 and empty.get("duration") == 0)

        add1 = cli.call("add_clip", {"project_path": project_path, "media_path": CLIP_P,
                                     "src_start": 0, "src_end": 2.0, "speed": 1.0,
                                     "color_preset": "vivid", "zoom": 1.1, "pan_x": 0.1,
                                     "pan_y": -0.1}, timeout=120)
        p1 = add1["payload"]
        check("add_clip 영상", p1.get("ok") is True and p1.get("clip_index") == 0
              and abs(float(p1.get("clip", {}).get("duration") or 0) - 2.0) < 0.01,
              str(p1.get("error", "")) + f" duration={p1.get('clip', {}).get('duration')}")
        check("add_clip 색감/크롭 반영", (p1.get("clip", {}).get("crop") or {}).get("zoom") == 1.1
              and (p1.get("clip", {}).get("crop") or {}).get("panX") == 0.1)
        add2 = cli.call("add_clip", {"project_path": project_path, "media_path": PHOTO,
                                     "src_end": 2.0}, timeout=120)
        p2 = add2["payload"]
        check("add_clip 사진(2초)", p2.get("ok") is True and p2.get("clip_index") == 1
              and p2.get("clip", {}).get("kind") == "image", str(p2.get("error", "")))
        check("사진 안내 경고", any("표시" in w for w in (p2.get("warnings") or [])),
              " / ".join(p2.get("warnings") or []))

        tr = cli.call("set_transition", {"project_path": project_path, "clip_index": 0,
                                         "type": "dissolve", "duration": 0.5}, timeout=60)["payload"]
        check("set_transition", tr.get("ok") is True and tr.get("transition", {}).get("type") == "dissolve"
              and abs(float(tr.get("effectiveDuration") or 0) - 0.5) < 0.01,
              str(tr.get("error", "")))
        # v62 규칙 — 전환은 경계에 걸치고 길이를 바꾸지 않는다 (Σdur = 4.0초)
        check("전환 반영 총 길이 4.0s (길이 불변)", abs(float(tr.get("duration") or 0) - 4.0) < 0.01,
              str(tr.get("duration")))

        sub = cli.call("add_subtitle", {"project_path": project_path, "text": "MCP 자동 테스트 자막",
                                        "start": 0.3, "end": 2.0, "x": 0.5, "y": 0.3,
                                        "font_size": 72, "color": "#FFE066"}, timeout=60)["payload"]
        sub_obj = sub.get("subtitle") or {}
        check("add_subtitle", sub.get("ok") is True and sub_obj.get("text") == "MCP 자동 테스트 자막"
              and sub_obj.get("x") == 0.5 and sub_obj.get("y") == 0.3
              and sub_obj.get("fontSize") == 72 and sub_obj.get("color") == "#FFE066",
              str(sub.get("error", "")))

        bgm = cli.call("set_bgm", {"project_path": project_path, "audio_path": BGM,
                                   "volume": 0.3, "loop": True, "track_start": 0}, timeout=60)["payload"]
        check("set_bgm", bgm.get("ok") is True and abs(float((bgm.get("bgm") or {}).get("volume") or 0) - 0.3) < 1e-6
              and (bgm.get("bgm") or {}).get("loop") is True, str(bgm.get("error", "")))

        summary = cli.call("get_project", {"project_path": project_path}, timeout=60)["payload"]
        check("get_project 요약", summary.get("clipCount") == 2 and summary.get("subtitleCount") == 1
              and summary.get("hasBgm") is True and abs(float(summary.get("duration") or 0) - 4.0) < 0.01,
              f"clips={summary.get('clipCount')} subs={summary.get('subtitleCount')} "
              f"dur={summary.get('duration')} bgm={summary.get('hasBgm')}")
        check("get_project 경고 없음", not summary.get("warnings"), " / ".join(summary.get("warnings") or []))
        check("클립별 전환 요약", (summary.get("clips") or [{}])[0].get("transition", {}).get("type") == "dissolve")

        print("\n[4] render_video — 실제 MP4")
        out_mp4 = os.path.join(tmp, "mcp-render.mp4")
        t0 = time.time()
        rendered = cli.call("render_video", {"project_path": project_path,
                                             "output_mp4": out_mp4}, timeout=900)["payload"]
        took = time.time() - t0
        check("render_video ok", rendered.get("ok") is True and os.path.isfile(out_mp4),
              str(rendered.get("error", ""))[:300])
        check("MP4 크기 > 0", os.path.getsize(out_mp4) > 50_000 if os.path.isfile(out_mp4) else False,
              f"{os.path.getsize(out_mp4) if os.path.isfile(out_mp4) else 0} bytes, {took:.1f}s")
        check("결과 해상도 1080×1920", rendered.get("width") == 1080 and rendered.get("height") == 1920,
              f"{rendered.get('width')}x{rendered.get('height')}")
        check("결과 길이 ≈4.0s", abs(float(rendered.get("duration") or 0) - 4.0) <= 0.2,
              str(rendered.get("duration")))
        check("전환/자막/BGM 반영", rendered.get("transitions") == 1
              and rendered.get("subtitles") == 1 and rendered.get("bgm") is True,
              f"transitions={rendered.get('transitions')} subs={rendered.get('subtitles')} bgm={rendered.get('bgm')}")
        disk = probe(out_mp4) if os.path.isfile(out_mp4) else {}
        check("ffmpeg 재확인 해상도/길이/오디오", disk.get("width") == 1080 and disk.get("height") == 1920
              and abs(float(disk.get("duration") or 0) - 4.0) <= 0.3 and disk.get("audio") is True,
              f"{disk.get('width')}x{disk.get('height')} {disk.get('duration')}s audio={disk.get('audio')}")
        check("검증 메타 함께 반환", (rendered.get("verified") or {}).get("width") == 1080)

        print("\n[5] extract_audio — 실제 M4A")
        out_m4a = os.path.join(tmp, "mcp-audio.m4a")
        extracted = cli.call("extract_audio", {"media_path": CLIP_P, "output_path": out_m4a,
                                               "format": "m4a", "start": 0.5, "end": 1.5},
                             timeout=300)["payload"]
        check("extract_audio ok", extracted.get("ok") is True and os.path.isfile(out_m4a),
              str(extracted.get("error", ""))[:300])
        check("M4A 길이 ≈1.0s", abs(float(extracted.get("duration") or 0) - 1.0) <= 0.2,
              str(extracted.get("duration")))
        check("M4A 오디오 스트림", (extracted.get("verified") or {}).get("duration", 0) > 0
              and probe(out_m4a).get("audio") is True,
              f"{probe(out_m4a) if os.path.isfile(out_m4a) else {}}")

        print("\n[6] 2차 확장 — SFX · 이펙트 · PIP · 자막 애니메이션 · 크로마키 · AI 자막 · 누끼")
        ext_path = os.path.join(tmp, "mcp-ext.json")
        ext = cli.call("create_project", {"project_path": ext_path, "aspect": "9:16"}, timeout=60)["payload"]
        check("확장 프로젝트 생성 (v3)", ext.get("ok") is True and ext.get("clips") == 0)
        e1 = cli.call("add_clip", {"project_path": ext_path, "media_path": CLIP_P,
                                   "src_end": 2.0}, timeout=120)["payload"]
        e2 = cli.call("add_clip", {"project_path": ext_path, "media_path": GREEN,
                                   "src_end": 1.5}, timeout=120)["payload"]
        check("확장 클립 2개", e1.get("clipCount") == 1 and e2.get("clipCount") == 2)

        eff = cli.call("set_effect", {"project_path": ext_path, "clip_index": 0,
                                      "effect": "vignette", "intensity": 0.8}, timeout=60)["payload"]
        check("set_effect 적용", (eff.get("visual") or {}).get("effect") == "vignette"
              and abs((eff.get("visual") or {}).get("intensity", 0) - 0.8) < 0.01, str(eff.get("visual")))
        bad_eff = cli.call("set_effect", {"project_path": ext_path, "clip_index": 0, "effect": "nope"}, timeout=60)
        check("set_effect 잘못된 값 거부", bad_eff["isError"] is True)

        chroma = cli.call("set_chromakey", {"project_path": ext_path, "clip_index": 1,
                                            "color": "#00FF00", "similarity": 0.35, "blend": 0.1},
                          timeout=60)["payload"]
        check("set_chromakey 적용", (chroma.get("chroma") or {}).get("enabled") is True
              and (chroma.get("chroma") or {}).get("color") == "#00FF00", str(chroma.get("chroma")))

        sfx = cli.call("add_sfx", {"project_path": ext_path, "sfx_id": "whoosh",
                                   "track_start": 0.6, "volume": 0.9}, timeout=60)["payload"]
        check("add_sfx 적용", (sfx.get("sfx") or {}).get("kind") == "whoosh"
              and abs((sfx.get("sfx") or {}).get("start", 0) - 0.6) < 0.01, str(sfx.get("sfx")))
        bad_sfx = cli.call("add_sfx", {"project_path": ext_path, "sfx_id": "nope", "track_start": 0}, timeout=60)
        check("add_sfx 잘못된 종류 거부", bad_sfx["isError"] is True)

        pip = cli.call("add_pip", {"project_path": ext_path, "media_path": PHOTO,
                                   "track_start": 0.3, "duration": 2.4, "x": 0.74, "y": 0.26,
                                   "scale": 0.32, "opacity": 0.95}, timeout=120)["payload"]
        check("add_pip 적용", (pip.get("pip") or {}).get("name") == os.path.basename(PHOTO)
              and abs((pip.get("pip") or {}).get("scale", 0) - 0.32) < 0.01, str(pip.get("pip")))

        sub = cli.call("add_subtitle", {"project_path": ext_path, "text": "2차 확장 자막",
                                        "start": 0.4, "end": 2.0}, timeout=60)["payload"]
        sub_idx = sub.get("subtitleCount", 1) - 1
        anim = cli.call("set_subtitle_animation", {"project_path": ext_path, "sub_index": sub_idx,
                                                   "animation": "pop"}, timeout=60)["payload"]
        check("set_subtitle_animation 적용", anim.get("animation") == "pop")
        bad_anim = cli.call("set_subtitle_animation", {"project_path": ext_path, "sub_index": 0,
                                                       "animation": "nope"}, timeout=60)
        check("set_subtitle_animation 잘못된 값 거부", bad_anim["isError"] is True)

        caps = cli.call("auto_captions", {"project_path": ext_path, "language": "ko"}, timeout=300)["payload"]
        check("auto_captions (mock) 자막 생성", caps.get("ok") is True and int(caps.get("added") or 0) > 0
              and caps.get("engine") == "mock", f"added={caps.get('added')} engine={caps.get('engine')}")
        caps_start = (caps.get("subtitles") or [{}])[0].get("start", 0)
        check("자동 자막 타임코드(타임라인 기준)", 0.0 <= caps_start < 2.0, str(caps_start))

        bg = cli.call("remove_background", {"project_path": ext_path, "clip_index": 0,
                                            "bg_mode": "solid", "color": "#223344"}, timeout=300)["payload"]
        mask_path = (bg.get("bgRemove") or {}).get("maskPath") or ""
        check("remove_background 설정 + 마스크 생성", (bg.get("bgRemove") or {}).get("enabled") is True
              and os.path.isfile(mask_path), f"mask={mask_path} warnings={bg.get('warnings')}")
        bad_bg = cli.call("remove_background", {"project_path": ext_path, "clip_index": 0,
                                                "bg_mode": "nope"}, timeout=60)
        check("remove_background 잘못된 모드 거부", bad_bg["isError"] is True)

        summary_ext = cli.call("get_project", {"project_path": ext_path}, timeout=60)["payload"]
        check("get_project 확장 요약", summary_ext.get("pipCount") == 1 and summary_ext.get("sfxCount") == 1
              and (summary_ext.get("clips") or [{}])[0].get("visual", {}).get("effect") == "vignette",
              f"pips={summary_ext.get('pipCount')} sfx={summary_ext.get('sfxCount')}")

        out_ext = os.path.join(tmp, "mcp-ext-render.mp4")
        r_ext = cli.call("render_video", {"project_path": ext_path, "output_mp4": out_ext}, timeout=900)["payload"]
        check("확장 렌더 ok", r_ext.get("ok") is True and os.path.isfile(out_ext),
              str(r_ext.get("error", ""))[:300])
        check("확장 렌더 메타", r_ext.get("pips") == 1 and r_ext.get("sfx") == 1
              and r_ext.get("bgRemoval") == 1 and int(r_ext.get("subtitles") or 0) >= 2,
              f"pips={r_ext.get('pips')} sfx={r_ext.get('sfx')} bg={r_ext.get('bgRemoval')} subs={r_ext.get('subtitles')}")
        check("확장 렌더 경고 없음", not (r_ext.get("warnings") or []), " / ".join(r_ext.get("warnings") or []))
        if os.path.isfile(out_ext):
            corner = frame_px(out_ext, 0.8, 40, 40, "ext-corner")
            check("누끼: 클립 배경이 단색(#223344)으로", all(abs(corner[i] - v) < 26 for i, v in enumerate((0x22, 0x33, 0x44))),
                  str(corner))

        print("\n[7] AI 미설치 경로 (XYNX_AI_DISABLE=1)")
        cli2 = MCPStdio({"XYNX_AI_DISABLE": "1"})
        try:
            cli2.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                        "clientInfo": {"name": "xynx-test", "version": "1"}}, timeout=60)
            missing_caps = cli2.call("auto_captions", {"project_path": ext_path, "language": "ko"}, timeout=120)
            hint = str(missing_caps["payload"].get("hint") or "") + str(missing_caps["payload"].get("error") or "")
            check("auto_captions 미설치 → isError", missing_caps["isError"] is True,
                  str(missing_caps["payload"])[:160])
            check("설치 명령 안내 포함", "faster-whisper" in hint or "pip install" in hint, hint[:160])
            bg2 = cli2.call("remove_background", {"project_path": ext_path, "clip_index": 1,
                                                  "bg_mode": "blur"}, timeout=120)
            check("remove_background 미설치 → 설정 저장 + 경고",
                  bg2["isError"] is False and (bg2["payload"].get("bgRemove") or {}).get("enabled") is True
                  and bool(bg2["payload"].get("warnings")),
                  str(bg2["payload"].get("warnings"))[:200])
        finally:
            cli2.close()

        print("\n[8] 오류 처리")
        duplicate = cli.call("create_project", {"project_path": project_path}, timeout=60)
        check("기존 파일 덮어쓰지 않음", duplicate["isError"] is True
              and "이미 파일이" in str(duplicate["payload"].get("error")), str(duplicate["payload"].get("error"))[:120])
        last_tr = cli.call("set_transition", {"project_path": project_path, "clip_index": 1,
                                              "type": "fade", "duration": 0.3}, timeout=60)
        check("마지막 클립 전환 거부", last_tr["isError"] is True
              and "마지막" in str(last_tr["payload"].get("error")))
        audio_clip = cli.call("add_clip", {"project_path": project_path, "media_path": BGM}, timeout=120)
        check("오디오를 클립으로 추가 거부", audio_clip["isError"] is True
              and "BGM" in str(audio_clip["payload"].get("error")))
        missing = cli.call("inspect_media", {"path": os.path.join(tmp, "nope.mp4")}, timeout=60)
        check("없는 파일 오류", missing["isError"] is True)
        unknown = cli.request("tools/call", {"name": "nope", "arguments": {}}, timeout=30)
        check("없는 툴 JSON-RPC -32602", (unknown.get("error") or {}).get("code") == -32602,
              str(unknown.get("error"))[:120])
        bad_method = cli.request("no/such", {}, timeout=30)
        check("없는 메서드 -32601", (bad_method.get("error") or {}).get("code") == -32601,
              str(bad_method.get("error"))[:120])
        bad_json = cli.request("tools/call", {"name": "get_project", "arguments": "x"}, timeout=30)
        check("arguments 타입 오류", (bad_json.get("result") or {}).get("isError") is True)

        info["project"] = project_path
        info["rendered"] = rendered
    finally:
        cli.close()
        info["stderr"] = cli.stderr
    return info


def run_http() -> dict:
    print("\n[9] HTTP POST /mcp · AI 엔드포인트 — server.py")
    sys.path.insert(0, LOCAL)
    import server as engine  # noqa: E402

    os.environ["XYNX_AI_MOCK"] = "1"
    port = free_port()
    cache = tempfile.mkdtemp(prefix="xynx-mcp-cache-")
    httpd = engine.build_server("127.0.0.1", port, cache_dir=cache)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}"
    try:
        time.sleep(0.4)
        health = json.loads(urllib.request.urlopen(base + "/health", timeout=10).read())
        mcp_feat = (health.get("features") or {}).get("mcp") or {}
        check("/health 에 mcp 기능 노출", mcp_feat.get("path") == "/mcp"
              and mcp_feat.get("server") == "xynx-web-editor"
              and len(mcp_feat.get("tools") or []) == 22
              and "add_track_item" in (mcp_feat.get("tools") or [])
              and "add_local_media_clip" in (mcp_feat.get("tools") or []),
              json.dumps(mcp_feat, ensure_ascii=False)[:160])
        feats = health.get("features") or {}
        check("/health AI 기능 노출", (feats.get("autoCaptions") or {}).get("engine") == "mock"
              and (feats.get("backgroundRemoval") or {}).get("engine") == "mock",
              json.dumps({"stt": feats.get("autoCaptions"), "bg": feats.get("backgroundRemoval")},
                         ensure_ascii=False)[:200])

        status, headers, body = http_post(base + "/mcp", {
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": "http-test", "version": "1"}},
        })
        r = (body or {}).get("result") or {}
        check("POST /mcp initialize", status == 200 and r.get("protocolVersion") == "2025-06-18",
              f"status={status} proto={r.get('protocolVersion')}")
        check("응답 Content-Type JSON", "application/json" in (headers.get("Content-Type") or ""),
              headers.get("Content-Type") or "")
        check("CORS 허용", headers.get("Access-Control-Allow-Origin") == "*",
              str(headers.get("Access-Control-Allow-Origin")))

        status, _h, body = http_post(base + "/mcp", {"jsonrpc": "2.0", "method": "notifications/initialized"})
        check("알림 → 202 본문 없음", status == 202 and body is None, f"status={status} body={body}")

        status, _h, body = http_post(base + "/mcp", {"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        names = [t.get("name") for t in ((body or {}).get("result") or {}).get("tools") or []]
        check("POST /mcp tools/list 22종", status == 200 and len(names) == 22
              and "list_tracks" in names and "list_media_dir" in names, ", ".join(map(str, names)))

        status, _h, body = http_post(base + "/mcp", {
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": {"name": "inspect_media", "arguments": {"path": PHOTO}},
        })
        payload = ((body or {}).get("result") or {}).get("structuredContent") or {}
        check("POST /mcp tools/call", status == 200 and payload.get("kind") == "image"
              and payload.get("width") == 1080, json.dumps(payload, ensure_ascii=False)[:160])

        status, _h, body = http_post(base + "/mcp", b"{not json")
        check("파싱 오류 → 400 / -32700", status == 400 and (body or {}).get("error", {}).get("code") == -32700,
              f"status={status} body={str(body)[:120]}")

        status, _h, body = http_post(base + "/mcp", [
            {"jsonrpc": "2.0", "id": 4, "method": "ping"},
            {"jsonrpc": "2.0", "id": 5, "method": "tools/list"},
        ])
        check("배치 요청", status == 200 and isinstance(body, list) and len(body) == 2,
              f"status={status} n={len(body) if isinstance(body, list) else '?'}")

        req = urllib.request.Request(base + "/mcp", method="OPTIONS", headers={
            "Origin": "https://kyuperduper.github.io",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type, mcp-protocol-version",
        })
        with urllib.request.urlopen(req, timeout=10) as resp:
            opt_status = resp.status
            opt_headers = dict(resp.headers)
        check("OPTIONS /mcp CORS", opt_status == 204
              and opt_headers.get("Access-Control-Allow-Origin") == "https://kyuperduper.github.io"
              and "POST" in (opt_headers.get("Access-Control-Allow-Methods") or ""),
              f"status={opt_status} origin={opt_headers.get('Access-Control-Allow-Origin')}")

        status, _h, body = http_post(base + "/auto-captions",
                                     {"path": CLIP_P, "language": "ko"}, timeout=300)
        check("POST /auto-captions (mock)", status == 200 and (body or {}).get("ok") is True
              and len((body or {}).get("segments") or []) > 0 and bool((body or {}).get("srt")),
              f"status={status} segs={len((body or {}).get('segments') or [])}")

        status, headers, raw = http_post_raw(base + "/remove-bg", {"path": PHOTO}, timeout=300)
        check("POST /remove-bg 이미지 → PNG", status == 200
              and "image/png" in (headers.get("Content-Type") or "") and raw[:8] == b"\x89PNG\r\n\x1a\n",
              f"status={status} type={headers.get('Content-Type')} bytes={len(raw)}")

        status, _h, body = http_post(base + "/remove-bg",
                                     {"path": CLIP_P, "fps": 6}, timeout=600)
        matte = (body or {}).get("maskPath") or ""
        check("POST /remove-bg 영상 → 마스크 MP4", status == 200 and (body or {}).get("ok") is True
              and os.path.isfile(matte), f"status={status} mask={matte}")
        if os.path.isfile(matte):
            mp = probe(matte)
            check("마스크 규격 (흑백·길이)", mp.get("width", 0) > 0 and mp.get("duration", 0) > 1,
                  f"{mp.get('width')}x{mp.get('height')} {mp.get('duration')}s")
            os.remove(matte)

        os.environ["XYNX_AI_DISABLE"] = "1"
        try:
            status, _h, body = http_post(base + "/auto-captions", {"path": CLIP_P, "language": "ko"})
            check("/auto-captions 미설치 → ok:false + 안내", status == 200
                  and (body or {}).get("ok") is False and (body or {}).get("installed") is False
                  and bool((body or {}).get("hint")), json.dumps(body, ensure_ascii=False)[:200])
            status, _h, body = http_post(base + "/remove-bg", {"path": PHOTO})
            check("/remove-bg 미설치 → ok:false + 안내", status == 200
                  and (body or {}).get("ok") is False and bool((body or {}).get("hint")),
                  json.dumps(body, ensure_ascii=False)[:200])
        finally:
            os.environ.pop("XYNX_AI_DISABLE", None)

        try:
            urllib.request.urlopen(base + "/mcp", timeout=10)
            get_status = 200
        except urllib.error.HTTPError as exc:
            get_status = exc.code
        check("GET /mcp → 405", get_status == 405, f"status={get_status}")
    finally:
        httpd.shutdown()
        httpd.server_close()
        shutil.rmtree(cache, ignore_errors=True)
        os.environ.pop("XYNX_AI_MOCK", None)
    return {}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="XynxWebEditor MCP 서버 테스트")
    ap.add_argument("--keep", action="store_true", help="임시 폴더 유지")
    args = ap.parse_args(argv)

    missing = [p for p in (CLIP_P, PHOTO, BGM) if not os.path.isfile(p)]
    if missing:
        print("테스트 미디어가 없습니다: " + ", ".join(missing))
        print("  python3 tests/make_test_video.sh 또는 기존 tests/media 를 사용하세요.")
        return 2

    print("=" * 72)
    print("XynxWebEditor MCP 서버 검증")
    print(f"  ffmpeg: {ffmpeg_bin()}")
    print(f"  python: {sys.version.split()[0]}")
    print("=" * 72)

    if not os.path.isfile(GREEN):
        os.makedirs(MEDIA, exist_ok=True)
        subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-f", "lavfi",
                        "-i", "color=c=0x00FF00:s=720x1280:r=30:d=3",
                        "-vf", "drawbox=x=260:y=200:w=200:h=200:color=red@1:t=fill",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", GREEN],
                       check=True, capture_output=True)

    tmp = tempfile.mkdtemp(prefix="xynx-mcp-test-")
    info: dict = {}
    try:
        info = run_stdio(tmp)
        run_http()
    finally:
        if args.keep:
            print(f"\n임시 폴더 유지: {tmp}")
        else:
            shutil.rmtree(tmp, ignore_errors=True)

    print("\n" + "=" * 72)
    print(f"결과: ✅ {len(PASS)} 통과 · ❌ {len(FAIL)} 실패" + (f" · ⏭ {len(SKIP)} 건너뜀" if SKIP else ""))
    if FAIL:
        print("\n실패 항목")
        for item in FAIL:
            print("  ❌ " + item)
        tail = (info.get("stderr") or [])[-25:]
        if tail:
            print("\nMCP 서버 stderr (마지막 25줄)")
            for line in tail:
                print("  " + line)
    print("=" * 72)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    raise SystemExit(main())
