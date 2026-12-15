#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MCP 출력·입력 경로 제한 회귀 검증 (M2) — local/mcp_server.py

  · render_video·extract_audio 의 출력은 허용 작업 폴더 안, 정해진 확장자만
  · 이미 있는 파일은 overwrite=true 일 때만 덮어쓴다
  · extract_audio 원본은 허용 작업 폴더 안의 영상·오디오만
  · 자격 증명 폴더(.ssh 등)와 심볼릭 링크로 빠져나가는 경로는 막는다

사용:
  python3 tests/mcp_output_guard_check.py      (실제 추출·렌더는 ffmpeg 필요)
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def raises(fn, *args, **kw) -> str:
    try:
        fn(*args, **kw)
    except Exception as exc:  # noqa: BLE001
        return f"{type(exc).__name__}: {exc}"
    return ""


def main() -> int:
    print("=" * 72)
    print("MCP 출력·입력 경로 제한 검증")
    print("=" * 72)
    work = tempfile.mkdtemp(prefix="xynx_mcp_guard_")
    outside = tempfile.mkdtemp(prefix="xynx_mcp_outside_", dir=os.path.expanduser("~"))
    os.environ["XYNX_PROJECT_ROOT"] = work
    import mcp_server as MCP  # noqa: E402 — 환경변수를 정한 뒤 읽는다

    try:
        print("\n· guard_output_path")
        ok_path = os.path.join(work, "out", "a.mp4")
        check("허용 폴더 안 .mp4 는 통과",
              MCP.guard_output_path(ok_path, MCP.VIDEO_OUTPUT_EXTENSIONS, "output_mp4") == ok_path)
        err = raises(MCP.guard_output_path, os.path.join(outside, "a.mp4"), MCP.VIDEO_OUTPUT_EXTENSIONS, "o")
        check("허용 폴더 밖은 거부", "작업 폴더 밖" in err, err[:80])
        err = raises(MCP.guard_output_path, os.path.join(work, "a.sh"), MCP.VIDEO_OUTPUT_EXTENSIONS, "o")
        check("확장자가 다르면 거부", "파일이어야" in err, err[:80])
        err = raises(MCP.guard_output_path, os.path.join(work, ".ssh", "a.mp4"), MCP.VIDEO_OUTPUT_EXTENSIONS, "o")
        check("자격 증명 폴더 안은 거부", "자격 증명" in err, err[:80])
        link = os.path.join(work, "escape")
        os.symlink(outside, link)
        err = raises(MCP.guard_output_path, os.path.join(link, "a.mp4"), MCP.VIDEO_OUTPUT_EXTENSIONS, "o")
        check("심볼릭 링크로 밖에 쓰는 것 거부", "작업 폴더 밖" in err, err[:80])
        existing = os.path.join(work, "exists.mp4")
        open(existing, "wb").close()
        err = raises(MCP.guard_output_path, existing, MCP.VIDEO_OUTPUT_EXTENSIONS, "o")
        check("이미 있는 파일은 overwrite 없이 거부", "overwrite=true" in err, err[:80])
        check("overwrite=true 면 통과",
              MCP.guard_output_path(existing, MCP.VIDEO_OUTPUT_EXTENSIONS, "o", overwrite=True) == existing)

        print("\n· guard_media_input")
        err = raises(MCP.guard_media_input, os.path.join(outside, "a.mp4"))
        check("허용 폴더 밖 원본 거부", "작업 폴더 밖" in err, err[:80])
        err = raises(MCP.guard_media_input, os.path.join(work, "notes.txt"))
        check("미디어가 아닌 원본 거부", "영상·오디오" in err, err[:80])

        print("\n· 툴 스키마")
        tools = {t["name"]: t for t in MCP.TOOLS} if hasattr(MCP, "TOOLS") else {}
        for name in ("render_video", "extract_audio"):
            props = ((tools.get(name) or {}).get("inputSchema") or {}).get("properties") or {}
            check(f"{name} 에 overwrite 인자", props.get("overwrite", {}).get("type") == "boolean")

        if not shutil.which("ffmpeg"):
            print("  (ffmpeg 없음 — 실제 추출·렌더 검사 건너뜀)")
            return 1 if FAIL else 0

        print("\n· 실제 extract_audio")
        clip = os.path.join(work, "clip.mp4")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                        "testsrc=size=320x240:rate=15", "-f", "lavfi", "-i", "sine=frequency=440",
                        "-t", "1", "-pix_fmt", "yuv420p", "-shortest", clip], check=True)
        out = os.path.join(work, "voice.m4a")
        res = MCP.tool_extract_audio({"media_path": clip, "output_path": out})
        check("허용 폴더 안으로 추출", res.get("ok") is True and os.path.isfile(out))
        err = raises(MCP.tool_extract_audio, {"media_path": clip, "output_path": out})
        check("같은 경로 다시 추출은 overwrite 없이 거부", "overwrite=true" in err, err[:80])
        res = MCP.tool_extract_audio({"media_path": clip, "output_path": out, "overwrite": True})
        check("overwrite=true 면 다시 추출", res.get("ok") is True)
        err = raises(MCP.tool_extract_audio, {"media_path": clip, "output_path": os.path.join(outside, "v.m4a")})
        check("허용 폴더 밖으로 추출 거부", "작업 폴더 밖" in err and not os.listdir(outside), err[:80])
        err = raises(MCP.tool_extract_audio, {"media_path": clip, "output_path": clip, "overwrite": True})
        check("원본 위에 덮어쓰기 거부", bool(err), err[:80])

        print("\n· 실제 render_video")
        proj = os.path.join(work, "p.json")
        MCP.tool_create_project({"project_path": proj})
        MCP.tool_add_clip({"project_path": proj, "media_path": clip})
        err = raises(MCP.tool_render_video, {"project_path": proj, "output_mp4": os.path.join(outside, "r.mp4")})
        check("허용 폴더 밖으로 렌더 거부", "작업 폴더 밖" in err and not os.listdir(outside), err[:80])
        err = raises(MCP.tool_render_video, {"project_path": proj, "output_mp4": existing})
        check("이미 있는 MP4 위로 렌더 거부", "overwrite=true" in err, err[:80])
        res = MCP.tool_render_video({"project_path": proj, "output_mp4": os.path.join(work, "r.mp4")})
        check("허용 폴더 안으로 렌더", res.get("ok") is True and os.path.getsize(os.path.join(work, "r.mp4")) > 1000)
    finally:
        shutil.rmtree(work, ignore_errors=True)
        shutil.rmtree(outside, ignore_errors=True)

    print()
    print(f"결과: {len(PASS)} 통과 / {len(FAIL)} 실패")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
