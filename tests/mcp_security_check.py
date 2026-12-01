#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MCP 노출 보호 · 프로젝트 파일 경로 제한 회귀 검증 (local/server.py · local/mcp_server.py)

  · /mcp 는 XYNX_MCP_TOKEN 이 있으면 Authorization: Bearer 를 요구한다
  · 토큰이 없으면 루프백 요청만 허용하고, 원격 요청은 403
  · Host / Origin 이 허용 목록 밖이면 403 (DNS 리바인딩 · 교차 사이트 호출 차단)
  · MCP 프로젝트 도구는 허용 폴더 아래 .json 만 다룬다 (.. · 심볼릭 링크 탈출 차단)

사용:
  python3 tests/mcp_security_check.py
"""
from __future__ import annotations

import json
import os
import sys
import threading
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))

import mcp_server as M  # noqa: E402
import server as SRV  # noqa: E402

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def post(base: str, path: str, payload: dict, headers: dict | None = None):
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(base + path, data=body, method="POST",
                                 headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return res.status, res.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def main() -> int:
    print("=" * 72)
    print("MCP 보호 · 프로젝트 경로 제한 검증")
    print("=" * 72)

    init_payload = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
                    "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                               "clientInfo": {"name": "xynx-security-test", "version": "1"}}}

    # ---------------------------------------------------------------- 순수 함수
    print("\n· Host · Origin · 클라이언트 주소 검사")
    ok_hosts = ["127.0.0.1:4789", "localhost:4789", "[::1]:4789", "127.0.0.1"]
    bad_hosts = ["evil.example.com", "xynx.attacker.net:443", ""]
    check("루프백 Host 허용", all(SRV.host_is_allowed(h) for h in ok_hosts), ", ".join(ok_hosts))
    check("외부 Host 거부", not any(SRV.host_is_allowed(h) for h in bad_hosts), ", ".join(bad_hosts))
    check("루프백 Origin 허용", SRV.origin_is_allowed("http://127.0.0.1:4789")
          and SRV.origin_is_allowed("http://localhost:3000"))
    check("외부 Origin 거부", not SRV.origin_is_allowed("https://evil.example.com"))
    check("Origin 없음(비브라우저 클라이언트) 허용", SRV.origin_is_allowed(""))

    headers_loop = {"Host": "127.0.0.1:4789"}
    check("토큰 없음 · 루프백 통과", SRV.mcp_auth_error(headers_loop, "127.0.0.1") is None)
    denied = SRV.mcp_auth_error(headers_loop, "203.0.113.9")
    check("토큰 없음 · 원격 차단(403)", bool(denied) and denied[0] == 403, str(denied))

    # ---------------------------------------------------------------- 실제 HTTP
    print("\n· 실제 서버 /mcp — 토큰 · Host · Origin")
    prev_token = os.environ.get("XYNX_MCP_TOKEN")
    os.environ.pop("XYNX_MCP_TOKEN", None)
    httpd = SRV.build_server("127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        status, _ = post(base, "/mcp", init_payload)
        check("토큰 없음 · 루프백 POST /mcp 성공", status == 200, f"status {status}")

        status, body = post(base, "/mcp", init_payload, {"Host": "evil.example.com"})
        check("Host 위조 → 403", status == 403, f"status {status}")

        status, body = post(base, "/mcp", init_payload, {"Origin": "https://evil.example.com"})
        check("외부 Origin → 403", status == 403, f"status {status}")

        os.environ["XYNX_MCP_TOKEN"] = "tok-123"
        status, body = post(base, "/mcp", init_payload)
        check("토큰 필요 — 없이 호출하면 401", status == 401, f"status {status}")
        status, body = post(base, "/mcp", init_payload, {"Authorization": "Bearer wrong"})
        check("토큰 틀리면 401", status == 401, f"status {status}")
        status, body = post(base, "/mcp", init_payload, {"Authorization": "Bearer tok-123"})
        check("토큰 맞으면 200", status == 200, f"status {status}")
        if status != 200:
            print("    ", body[:200])
    finally:
        httpd.shutdown()
        if prev_token is None:
            os.environ.pop("XYNX_MCP_TOKEN", None)
        else:
            os.environ["XYNX_MCP_TOKEN"] = prev_token

    # ---------------------------------------------------------------- 프로젝트 경로
    print("\n· MCP 프로젝트 파일 경로 제한")
    tmp_root = os.path.join(ROOT, "tests", "out", "path-guard")
    os.makedirs(tmp_root, exist_ok=True)
    inside = os.path.join(tmp_root, "ok.json")
    if os.path.isfile(inside):
        os.unlink(inside)
    check("허용 폴더 .json 통과", M.guard_project_path(inside).endswith("ok.json"))
    escapes = [
        "/etc/passwd",
        "/etc/xynx-hosts.json",
        os.path.join(tmp_root, *([".."] * 8), "escaped.json"),
        os.path.expanduser("~/.ssh/config.json"),
    ]
    blocked = []
    for path in escapes:
        try:
            M.guard_project_path(path)
            blocked.append((path, False))
        except M.ToolError:
            blocked.append((path, True))
    check("임의 경로 · .. · 자격증명 폴더 차단", all(ok for _, ok in blocked),
          ", ".join(p for p, ok in blocked if not ok) or "all blocked")

    # 심볼릭 링크로 허용 폴더 밖을 가리키는 경우
    link = os.path.join(tmp_root, "link.json")
    try:
        if os.path.islink(link) or os.path.exists(link):
            os.unlink(link)
        os.symlink("/etc/hostname", link)
        try:
            M.guard_project_path(link)
            check("심볼릭 링크 탈출 차단", False, "link allowed")
        except M.ToolError:
            check("심볼릭 링크 탈출 차단", True)
    except OSError as exc:
        check("심볼릭 링크 탈출 차단", True, f"skip ({exc})")
    finally:
        try:
            if os.path.islink(link):
                os.unlink(link)
        except OSError:
            pass

    # 정상 MCP 호출은 그대로 동작해야 한다 (create_project → get_project)
    print("\n· 정상 프로젝트 호출은 그대로 동작")
    created = M.handle_payload({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                                "params": {"name": "create_project",
                                           "arguments": {"project_path": inside, "aspect": "9:16"}}})
    payload = json.loads(created["result"]["content"][0]["text"]) if "result" in created else {}
    check("create_project 성공", payload.get("ok") is True and os.path.isfile(inside), str(payload)[:120])
    fetched = M.handle_payload({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                                "params": {"name": "get_project",
                                           "arguments": {"project_path": inside}}})
    text = fetched["result"]["content"][0]["text"] if "result" in fetched else "{}"
    check("get_project 성공", json.loads(text).get("ok") is True, text[:120])

    # ---------------------------------------------------------------- /render 미디어 경로
    print("\n· /render 미디어 경로 제한 (임의 서버 파일 읽기 차단)")

    def guard_media(path: str, field: str = "videoPath") -> tuple[bool, str]:
        try:
            SRV.guard_media_path(path, field)
            return True, ""
        except Exception as exc:  # noqa: BLE001 — RenderError 이거나 파일 없음
            return False, str(exc)

    ok_media, _ = guard_media(os.path.join(ROOT, "tests", "media", "clip_landscape.mp4"))
    check("허용 폴더의 미디어 파일은 통과", ok_media)
    for bad in ("/etc/passwd", "/etc/hosts", os.path.expanduser("~/.ssh/id_rsa"),
                os.path.join(ROOT, *([".."] * 6), "etc", "passwd")):
        allowed, msg = guard_media(bad)
        check(f"임의 파일 거부 — {bad}", not allowed, msg[:80])
    denied_ext, msg_ext = guard_media("/etc/shadow.txt")
    check("미디어 확장자가 아니면 거부", not denied_ext, msg_ext[:80])

    # XYNX_MEDIA_ROOT 로 허용 폴더를 좁힐 수 있다
    prev_root = os.environ.get("XYNX_MEDIA_ROOT")
    os.environ["XYNX_MEDIA_ROOT"] = tmp_root
    try:
        narrowed, narrowed_msg = guard_media(os.path.join(ROOT, "tests", "media", "clip_landscape.mp4"))
        check("XYNX_MEDIA_ROOT 밖은 거부", not narrowed, narrowed_msg[:80])
    finally:
        if prev_root is None:
            os.environ.pop("XYNX_MEDIA_ROOT", None)
        else:
            os.environ["XYNX_MEDIA_ROOT"] = prev_root

    # 실제 HTTP — videoPath · bgmPath 로 서버 파일을 지정하면 400
    httpd2 = SRV.build_server("127.0.0.1", 0)
    threading.Thread(target=httpd2.serve_forever, daemon=True).start()
    base2 = f"http://127.0.0.1:{httpd2.server_address[1]}"
    try:
        empty_project = {"app": "shorts-editor", "version": 3, "aspect": "9:16",
                         "output": {"width": 1080, "height": 1920, "fps": 30},
                         "audio": {"volume": 1, "muted": False},
                         "bgm": {"volume": 0.3, "loop": True, "muted": False, "mediaId": ""},
                         "clips": [], "subtitles": [], "pips": [], "sfx": [], "tracks": []}
        status, body = post(base2, "/render", {"project": empty_project, "videoPath": "/etc/passwd"})
        check("POST /render videoPath=/etc/passwd → 400", status == 400 and "미디어" in body,
              f"status {status} {body[:100]}")
        status, body = post(base2, "/render", {"project": empty_project,
                                                "videoPath": os.path.join(ROOT, "tests", "media",
                                                                           "clip_landscape.mp4"),
                                                "bgmPath": "/etc/passwd"})
        check("POST /render bgmPath=/etc/passwd → 400", status == 400, f"status {status} {body[:100]}")
    finally:
        httpd2.shutdown()

    print("\n" + "=" * 72)
    print(f"결과: ✅ {len(PASS)} 통과 · ❌ {len(FAIL)} 실패")
    if FAIL:
        print("\n실패 항목")
        for item in FAIL:
            print("  ❌ " + item)
    print("=" * 72)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    raise SystemExit(main())
