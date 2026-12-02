#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""터널 토큰 인증 · 지정 미디어 폴더 조회 · MCP 로컬 영상 편집 검증

  · 토큰을 주지 않으면 지금까지와 똑같이 동작한다 (100% 하위 호환)
  · --auth-token / XYNX_AUTH_TOKEN 을 주면 /health 는 최소 응답,
    /mcp · /render · /upload/* · /media-dir/* · /suno/* · /ai/* 는 401 (헤더 없음/틀림)
    → Authorization: Bearer 또는 X-Xynx-Token 으로 200
  · --media-dir 폴더는 목록(GET /media-dir/list)과 MCP list_media_dir 로 조회되고
    `../` · 절대 경로 · 바깥을 가리키는 심볼릭 링크 · 허용 밖 확장자는 막힌다
  · MCP list_media_dir → add_local_media_clip(V1/V2/A2) → render_video 로 실제 MP4 를 만든다

사용:
  python3 tests/test_tunnel_auth.py
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import threading
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))

import media_dir as MD  # noqa: E402
import mcp_server as M  # noqa: E402
import server as SRV  # noqa: E402

OUT = os.path.join(ROOT, "tests", "out", "tunnel-auth")
MEDIA_LIB = os.path.join(ROOT, "tests", "media")
TOKEN = "tok-tunnel-7f3a9c"

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


# --------------------------------------------------------------------------- HTTP

def request(base: str, path: str, method: str = "GET", body: bytes | None = None,
            headers: dict | None = None):
    req = urllib.request.Request(base + path, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            return res.status, res.read(), dict(res.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), dict(exc.headers)


def get_json(base: str, path: str, headers: dict | None = None):
    status, raw, hdrs = request(base, path, headers=headers)
    try:
        data = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        data = {"raw": raw[:200].decode("utf-8", "replace")}
    return status, data, hdrs


def post_json(base: str, path: str, payload, headers: dict | None = None):
    body = json.dumps(payload).encode("utf-8")
    return get_json_status_body(base, path, body, {"Content-Type": "application/json", **(headers or {})})


def get_json_status_body(base: str, path: str, body: bytes, headers: dict):
    status, raw, hdrs = request(base, path, method="POST", body=body, headers=headers)
    try:
        data = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        data = {"raw": raw[:200].decode("utf-8", "replace")}
    return status, data, hdrs


def rpc(base: str, method: str, params: dict | None = None, headers: dict | None = None,
        mid: int = 1):
    payload = {"jsonrpc": "2.0", "id": mid, "method": method}
    if params is not None:
        payload["params"] = params
    status, data, _ = post_json(base, "/mcp", payload, headers)
    return status, data


def rpc_tool(base: str, name: str, args: dict, headers: dict | None = None, mid: int = 2):
    status, data = rpc(base, "tools/call", {"name": name, "arguments": args}, headers, mid)
    result = (data or {}).get("result") or {}
    structured = result.get("structuredContent") or {}
    return status, result, structured


# --------------------------------------------------------------------------- 준비

def build_media_library() -> str:
    """검증용 미디어 폴더 — 영상·사진·오디오·하위 폴더 + 밖을 가리키는 심볼릭 링크."""
    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    lib = os.path.join(OUT, "media")
    nested = os.path.join(lib, "2026-12")
    os.makedirs(nested, exist_ok=True)
    shutil.copyfile(os.path.join(MEDIA_LIB, "clip_portrait.mp4"), os.path.join(lib, "clip_one.mp4"))
    shutil.copyfile(os.path.join(MEDIA_LIB, "clip_landscape.mp4"), os.path.join(nested, "clip_two.mp4"))
    shutil.copyfile(os.path.join(MEDIA_LIB, "photo_portrait.png"), os.path.join(lib, "photo_one.png"))
    shutil.copyfile(os.path.join(MEDIA_LIB, "bgm_loop.m4a"), os.path.join(lib, "music_one.m4a"))
    with open(os.path.join(lib, "notes.txt"), "w", encoding="utf-8") as fh:
        fh.write("미디어가 아닌 파일 — 목록에 나오면 안 된다\n")
    with open(os.path.join(lib, "secret.env"), "w", encoding="utf-8") as fh:
        fh.write("TOKEN=should-not-leak\n")
    outside = os.path.join(OUT, "outside.mp4")
    shutil.copyfile(os.path.join(MEDIA_LIB, "clip_green.mp4"), outside)
    link = os.path.join(lib, "escape.mp4")
    try:
        os.symlink(outside, link)
    except (OSError, NotImplementedError):
        pass
    return lib


def main() -> int:
    print("=" * 72)
    print("터널 토큰 인증 · 미디어 폴더 · MCP 로컬 편집 검증")
    print("=" * 72)

    saved_env = {}
    for key in ("XYNX_AUTH_TOKEN", "XYNX_MCP_TOKEN", "XYNX_MEDIA_DIR"):
        saved_env[key] = os.environ.pop(key, None)
    lib = build_media_library()

    try:
        # ---------------------------------------------------------------- 순수 함수
        print("\n· 토큰 검사 · 공개 경로")
        check("상수 시간 비교 — 같은 값", SRV.token_matches("abc", "abc"))
        check("상수 시간 비교 — 다른 값", not SRV.token_matches("abc", "abd"))
        check("빈 기대값은 항상 불일치", not SRV.token_matches("", ""))
        check("정적 편집기 · /health 는 공개", SRV.is_public_path("/app/index.html")
              and SRV.is_public_path("/health") and SRV.is_public_path("/js/engine-config.js"))
        check("/render · /upload · /media-dir · /mcp 는 비공개",
              not any(SRV.is_public_path(p) for p in
                      ("/render", "/upload/chunk", "/media-dir/list", "/mcp", "/suno/status", "/ai/chat")))
        check("공개 경로에서는 토큰 없이 통과", SRV.auth_error({}) is None)

        # ---------------------------------------------------------------- 토큰 없음 (하위 호환)
        print("\n· 토큰 없이 실행 — 기존과 똑같이 동작")
        httpd = SRV.build_server("127.0.0.1", 0, auth_token="", media_dir=lib)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{httpd.server_address[1]}"
        try:
            status, health, _ = get_json(base, "/health")
            check("토큰 없음 · /health 200 + 전체 정보", status == 200 and "ffmpeg" in health,
                  f"status {status}")
            check("토큰 없음 · auth.required=false", bool((health.get("auth") or {}).get("required") is False))
            check("토큰 없음 · /health 에 mediaDir 표시",
                  bool((health.get("mediaDir") or {}).get("enabled")), str(health.get("mediaDir")))
            status, data = rpc(base, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                                    "clientInfo": {"name": "tunnel-auth", "version": "1"}})
            check("토큰 없음 · POST /mcp 200 (루프백)", status == 200 and "result" in (data or {}),
                  f"status {status}")
            status, listing, _ = get_json(base, "/media-dir/list")
            check("토큰 없음 · GET /media-dir/list 200", status == 200 and listing.get("ok") is True,
                  f"status {status}")
            status, body, _ = get_json_status_body(
                base, "/render", b"{}", {"Content-Type": "application/json"})
            check("토큰 없음 · POST /render 는 인증이 아니라 입력 오류로 응답",
                  status in (400, 500), f"status {status}")
        finally:
            httpd.shutdown()
            httpd.server_close()

        # ---------------------------------------------------------------- 토큰 설정
        print("\n· --auth-token 설정 — 인증 없으면 401, 맞으면 200")
        env_token_server = SRV.build_server("127.0.0.1", 0, auth_token=TOKEN, media_dir=lib)
        threading.Thread(target=env_token_server.serve_forever, daemon=True).start()
        tbase = f"http://127.0.0.1:{env_token_server.server_address[1]}"
        bearer = {"Authorization": f"Bearer {TOKEN}"}
        xhdr = {"X-Xynx-Token": TOKEN}
        try:
            status, health, _ = get_json(tbase, "/health")
            check("토큰 있음 · /health 200 이지만 최소 응답",
                  status == 200 and "ffmpeg" not in health and "features" not in health,
                  f"status {status} keys={sorted(health)[:6]}")
            check("토큰 있음 · 최소 응답이 auth.required=true 를 알린다",
                  bool((health.get("auth") or {}).get("required") is True))
            status, health2, _ = get_json(tbase, "/health", bearer)
            check("토큰 있음 · 토큰을 주면 /health 전체 정보", status == 200 and "ffmpeg" in health2)

            status, body, hdrs = get_json_status_body(
                tbase, "/mcp", json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                           "params": {}}).encode(),
                {"Content-Type": "application/json"})
            check("토큰 없이 /mcp → 401", status == 401, f"status {status}")
            check("401 에 WWW-Authenticate 헤더", "Bearer" in str(hdrs.get("WWW-Authenticate", "")),
                  str(hdrs.get("WWW-Authenticate")))
            status, body, _ = get_json_status_body(
                tbase, "/mcp", b"{}", {"Content-Type": "application/json", "X-Xynx-Token": "wrong"})
            check("틀린 토큰 → 401", status == 401, f"status {status}")

            for name, headers in (("Authorization: Bearer", bearer), ("X-Xynx-Token", xhdr)):
                status, data = rpc(tbase, "initialize", {"protocolVersion": "2025-06-18"}, headers)
                check(f"맞는 토큰({name}) · /mcp 200", status == 200 and "result" in (data or {}),
                      f"status {status}")

            status, _, _ = get_json(tbase, "/upload/check?key=k&name=a.mp4&size=1")
            check("/upload/check 토큰 없음 → 401", status == 401, f"status {status}")
            status, data, _ = get_json(tbase, "/upload/check?key=k&name=a.mp4&size=1", xhdr)
            check("/upload/check 토큰 있음 → 200", status == 200 and data.get("ok") is True,
                  f"status {status}")
            status, _, _ = get_json_status_body(tbase, "/render", b"{}", {"Content-Type": "application/json"})
            check("/render 토큰 없음 → 401", status == 401, f"status {status}")
            status, _, _ = get_json_status_body(tbase, "/render", b"{}",
                                                {"Content-Type": "application/json", **xhdr})
            check("/render 토큰 있음 → 401 아님", status != 401, f"status {status}")
            status, _, _ = get_json(tbase, "/media-dir/list")
            check("/media-dir/list 토큰 없음 → 401", status == 401, f"status {status}")
            status, _, _ = get_json(tbase, "/suno/status")
            check("/suno/status 토큰 없음 → 401", status == 401, f"status {status}")
            status, _, _ = get_json(tbase, "/ai/chat")
            check("/ai/chat 토큰 없음 → 401", status == 401, f"status {status}")

            status, raw, _ = request(tbase, "/app/index.html")
            check("/app/ 편집기 정적 파일은 토큰 없이 로드", status == 200 and b"<html" in raw.lower(),
                  f"status {status}")
            status, raw, _ = request(tbase, "/")
            check("도움말 페이지 / 는 공개", status == 200 and b"XynxWebEditor" in raw, f"status {status}")
            status, _, hdrs = request(tbase, "/render", method="OPTIONS")
            check("CORS preflight OPTIONS 는 토큰 없이 통과",
                  status == 204 and "X-Xynx-Token" in str(hdrs.get("Access-Control-Allow-Headers", "")),
                  f"status {status}")
        finally:
            env_token_server.shutdown()
            env_token_server.server_close()

        # ---------------------------------------------------------------- 환경변수 토큰
        print("\n· XYNX_AUTH_TOKEN · XYNX_MEDIA_DIR 환경변수로도 켜진다")
        os.environ["XYNX_AUTH_TOKEN"] = TOKEN
        os.environ["XYNX_MEDIA_DIR"] = os.path.realpath(lib)
        env_srv = SRV.build_server("127.0.0.1", 0)
        threading.Thread(target=env_srv.serve_forever, daemon=True).start()
        ebase = f"http://127.0.0.1:{env_srv.server_address[1]}"
        try:
            check("환경변수 토큰 · SRV.auth_token() 반영", SRV.auth_token() == TOKEN)
            status, health, _ = get_json(ebase, "/health")
            check("환경변수 토큰 · /health 최소 응답", status == 200 and "ffmpeg" not in health,
                  f"status {status}")
            status, data, _ = get_json(ebase, "/media-dir/list", xhdr)
            check("환경변수 토큰 · 토큰 있으면 /media-dir/list 200",
                  status == 200 and data.get("count") == 4, f"status {status} count {data.get('count')}")
            check("환경변수 미디어 폴더도 /health 에 보인다",
                  bool((health2.get("mediaDir") or {}).get("enabled"))
                  if (health2 := get_json(ebase, "/health", xhdr)[1]) else False)
        finally:
            env_srv.shutdown()
            env_srv.server_close()
            os.environ.pop("XYNX_AUTH_TOKEN", None)
            os.environ.pop("XYNX_MEDIA_DIR", None)

        # ---------------------------------------------------------------- 미디어 폴더 보안
        print("\n· 미디어 폴더 — 목록·경로 탈출 차단")
        root = os.path.realpath(lib)
        listing = MD.list_media(root)
        paths = sorted(it["path"] for it in listing["items"])
        check("영상·사진·오디오만 목록에 나온다",
              paths == ["2026-12/clip_two.mp4", "clip_one.mp4", "music_one.m4a", "photo_one.png"],
              ", ".join(paths))
        kinds = {it["path"]: it["kind"] for it in listing["items"]}
        check("종류를 정확히 구분", kinds.get("clip_one.mp4") == "video"
              and kinds.get("music_one.m4a") == "audio" and kinds.get("photo_one.png") == "image",
              str(kinds))
        check("크기·수정 시각을 함께 돌려준다",
              all(it["size"] > 0 and it["mtime"] > 0 for it in listing["items"]))
        check("미디어가 아닌 파일(.txt·.env)은 제외", "notes.txt" not in paths and "secret.env" not in paths)
        check("폴더 밖을 가리키는 심볼릭 링크는 목록에서 빠진다", "escape.mp4" not in paths, str(paths))
        filtered = MD.list_media(root, q="clip", kind="video")
        check("검색어·종류 필터", [it["path"] for it in filtered["items"]] == ["2026-12/clip_two.mp4",
                                                                    "clip_one.mp4"],
              str([it["path"] for it in filtered["items"]]))
        sub = MD.list_media(root, sub="2026-12")
        check("하위 폴더 조회", [it["path"] for it in sub["items"]] == ["2026-12/clip_two.mp4"],
              str([it["path"] for it in sub["items"]]))

        def denied(rel: str, want: int) -> bool:
            try:
                MD.resolve(root, rel)
            except MD.MediaDirError as exc:
                return exc.status == want
            return False

        check("`../` 탈출 → 403", denied("../outside.mp4", 403))
        check("중첩 `../` 탈출 → 403", denied("2026-12/../../outside.mp4", 403))
        check("절대 경로 → 403", denied("/etc/passwd", 403))
        check("홈 경로 → 403", denied("~/secret.mp4", 403))
        check("바깥을 가리키는 심볼릭 링크 → 403", denied("escape.mp4", 403))
        check("숨김·자격 증명 파일 → 403", denied(".env", 403))
        check("허용 밖 확장자 → 415", denied("notes.txt", 415))
        check("없는 파일 → 404", denied("nope.mp4", 404))
        ok_path, ok_kind, ok_clean = MD.resolve(root, "2026-12/clip_two.mp4")
        check("정상 경로는 절대 경로·종류·상대 경로로 풀린다",
              os.path.isfile(ok_path) and ok_kind == "video" and ok_clean == "2026-12/clip_two.mp4")

        # HTTP 로도 같은 차단
        srv = SRV.build_server("127.0.0.1", 0, auth_token=TOKEN, media_dir=lib)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        hbase = f"http://127.0.0.1:{srv.server_address[1]}"
        try:
            status, data, _ = get_json(hbase, "/media-dir/list?path=" + urllib.request.quote("../"), xhdr)
            check("HTTP `../` → 403", status == 403 and data.get("code") == "path_traversal",
                  f"status {status} {data.get('code')}")
            status, data, _ = get_json(hbase, "/media-dir/list?path=%2Fetc", xhdr)
            check("HTTP 절대 경로 → 403", status == 403, f"status {status}")
            status, data, _ = get_json(hbase, "/media-dir/list?path=escape.mp4", xhdr)
            check("HTTP 심볼릭 링크 파일 → 403", status == 403, f"status {status}")
            status, data, _ = get_json(hbase, "/media-dir/list?q=clip&kind=video", xhdr)
            check("HTTP 목록 필터 200", status == 200 and data.get("count") == 2,
                  f"status {status} count {data.get('count')}")
            status, data, _ = get_json(hbase, "/media-dir/list",
                                       {"Host": "evil.example.com", **xhdr})
            check("토큰이 있으면 터널 호스트 이름으로도 접근된다", status == 200, f"status {status}")
        finally:
            srv.shutdown()
            srv.server_close()

        # ---------------------------------------------------------------- MCP 로컬 편집 → 렌더
        print("\n· MCP — list_media_dir → add_local_media_clip → render_video")
        os.environ["XYNX_MEDIA_DIR"] = root
        work = os.path.join(OUT, "project")
        os.makedirs(work, exist_ok=True)
        project_path = os.path.join(work, "local-edit.json")
        out_mp4 = os.path.join(work, "local-edit.mp4")
        for stale in (project_path, out_mp4):
            if os.path.isfile(stale):
                os.unlink(stale)

        msrv = SRV.build_server("127.0.0.1", 0, auth_token=TOKEN, media_dir=lib)
        threading.Thread(target=msrv.serve_forever, daemon=True).start()
        mbase = f"http://127.0.0.1:{msrv.server_address[1]}"
        try:
            status, data = rpc(mbase, "tools/list", {}, xhdr)
            names = [t["name"] for t in ((data.get("result") or {}).get("tools") or [])]
            check("MCP 툴 목록에 list_media_dir · add_local_media_clip",
                  "list_media_dir" in names and "add_local_media_clip" in names,
                  f"{len(names)}종")
            check("기존 툴도 그대로 있다 (add_clip · render_video)",
                  "add_clip" in names and "render_video" in names)

            status, result, listed = rpc_tool(mbase, "list_media_dir", {"q": "clip"}, xhdr, 3)
            check("MCP list_media_dir 200 · 2개", status == 200 and listed.get("count") == 2,
                  f"status {status} count {listed.get('count')}")
            check("MCP list_media_dir 는 상대 경로만 준다",
                  all(not str(it["path"]).startswith("/") for it in listed.get("items") or []))

            status, result, escaped = rpc_tool(mbase, "list_media_dir", {"dir": "../"}, xhdr, 4)
            check("MCP list_media_dir `../` 는 오류", result.get("isError") is True
                  and "상위 폴더" in str(escaped.get("error") or ""),
                  str(escaped.get("error") or "")[:80])

            status, result, created = rpc_tool(mbase, "create_project",
                                               {"project_path": project_path, "aspect": "9:16"}, xhdr, 5)
            check("MCP create_project", status == 200 and created.get("ok") is True,
                  str(created.get("error") or ""))

            status, result, added = rpc_tool(mbase, "add_local_media_clip",
                                             {"project_path": project_path,
                                              "media_path": "clip_one.mp4", "track": "V1",
                                              "src_end": 2.0}, xhdr, 6)
            check("MCP add_local_media_clip(V1) 로컬 영상 추가",
                  status == 200 and added.get("ok") is True,
                  str(added.get("error") or added.get("media")))

            status, result, layer = rpc_tool(mbase, "add_local_media_clip",
                                             {"project_path": project_path,
                                              "media_path": "2026-12/clip_two.mp4", "track": "V2",
                                              "track_start": 0.5, "scale": 0.45,
                                              "x": 0.5, "y": 0.3}, xhdr, 7)
            check("MCP add_local_media_clip(V2) 레이어 추가",
                  status == 200 and layer.get("ok") is True and (layer.get("item") or {}).get("tlStart") == 0.5,
                  str(layer.get("error") or ""))

            status, result, audio = rpc_tool(mbase, "add_local_media_clip",
                                             {"project_path": project_path,
                                              "media_path": "music_one.m4a", "track": "A2",
                                              "track_start": 0.0, "volume": 0.4}, xhdr, 8)
            check("MCP add_local_media_clip(A2) 오디오 추가",
                  status == 200 and audio.get("ok") is True,
                  str(audio.get("error") or ""))

            status, result, escape = rpc_tool(mbase, "add_local_media_clip",
                                              {"project_path": project_path,
                                               "media_path": "../outside.mp4", "track": "V1"}, xhdr, 9)
            check("MCP `../` 경로는 isError", result.get("isError") is True,
                  str(escape.get("error") or "")[:80])
            status, result, linked = rpc_tool(mbase, "add_local_media_clip",
                                              {"project_path": project_path,
                                               "media_path": "escape.mp4", "track": "V1"}, xhdr, 10)
            check("MCP 바깥 심볼릭 링크는 isError", result.get("isError") is True,
                  str(linked.get("error") or "")[:80])
            status, result, image_to_audio = rpc_tool(mbase, "add_local_media_clip",
                                                      {"project_path": project_path,
                                                       "media_path": "photo_one.png", "track": "A2"}, xhdr, 11)
            check("MCP 사진을 오디오 트랙에 넣으면 isError", result.get("isError") is True)

            status, result, summary = rpc_tool(mbase, "get_project", {"project_path": project_path}, xhdr, 12)
            tracks = {t.get("name"): t.get("itemCount") for t in summary.get("tracks") or []}
            check("MCP get_project — V1 클립 1 · V2 레이어 1 · A2 오디오 1",
                  status == 200 and summary.get("clipCount") == 1 and tracks.get("V2") == 1
                  and tracks.get("A2") == 1,
                  f"clipCount {summary.get('clipCount')} tracks {tracks}")

            status, result, rendered = rpc_tool(mbase, "render_video",
                                                {"project_path": project_path,
                                                 "output_mp4": out_mp4}, xhdr, 13)
            check("MCP render_video 로 실제 MP4 렌더", status == 200 and rendered.get("ok") is True
                  and os.path.isfile(out_mp4), str(rendered.get("error") or "")[:120])
            if os.path.isfile(out_mp4):
                size = os.path.getsize(out_mp4)
                check("렌더 결과가 비어 있지 않다", size > 20000, f"{size} bytes")
                with open(out_mp4, "rb") as fh:
                    head = fh.read(12)
                check("결과가 MP4 컨테이너", b"ftyp" in head, str(head[:12]))

            status, result, told = rpc_tool(mbase, "list_media_dir", {"q": "clip"}, xhdr, 14)
            check("MCP 목록은 렌더 뒤에도 그대로", told.get("count") == 2)
        finally:
            msrv.shutdown()
            msrv.server_close()
    finally:
        for key, value in saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    print("\n" + "=" * 72)
    print(f"통과 {len(PASS)} · 실패 {len(FAIL)}")
    if FAIL:
        for item in FAIL:
            print("  실패:", item)
        print("=" * 72)
        return 1
    print("모든 검증 통과")
    print("=" * 72)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
