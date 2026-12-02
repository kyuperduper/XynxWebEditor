#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""코드 리뷰 수정 회귀 검증 (렌더 엔진) — 3건

  · [P1] 숨긴 V1 영상이 MP4 에 남는 문제 — V1 hidden 이면 검정 베이스 + 소리는 유지
  · [P1] S1 자막 숨김이 무시되고 S2+ 자막이 렌더에서 빠지던 문제
  · [P1] V1 보다 뒤에 놓인 오디오·영상이 V1 길이에서 잘리던 문제
  · [P2] ffmpeg 에 libass 필터가 없을 때 상태를 정확히 보고하고 자막 렌더를 명확히 거부하는지

사용:
  python3 tests/review_check.py [--keep]
필요: ffmpeg (libass 포함 권장)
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

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from heic_sample import ensure_heic, heic_size  # noqa: E402 — tests/heic_sample.py

MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
GREEN = os.path.join(MEDIA, "clip_green.mp4")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
RENDER = os.path.join(ROOT, "local", "render.py")

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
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


def probe(path: str) -> dict:
    out = subprocess.run([ffmpeg_bin(), "-hide_banner", "-i", path],
                         capture_output=True, text=True).stderr
    dur = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", out)
    vid = re.search(r"Video:\s*([^\n]+)", out)
    aud = re.search(r"Audio:\s*([^\n]+)", out)
    seconds = 0.0
    if dur:
        seconds = int(dur.group(1)) * 3600 + int(dur.group(2)) * 60 + float(dur.group(3))
    size = re.search(r"(\d{2,5})x(\d{2,5})", vid.group(1)) if vid else None
    return {"duration": round(seconds, 2), "width": int(size.group(1)) if size else 0,
            "height": int(size.group(2)) if size else 0, "audio": bool(aud)}


def frame_at(video: str, t: float, out: str) -> bool:
    subprocess.run([ffmpeg_bin(), "-hide_banner", "-y", "-ss", f"{t:.3f}", "-i", video,
                    "-frames:v", "1", out], capture_output=True)
    return os.path.isfile(out) and os.path.getsize(out) > 0


def px(png: str, x: int, y: int) -> tuple:
    from PIL import Image  # 테스트 환경 전제(없으면 회색)
    im = Image.open(png).convert("RGB")
    w, h = im.size
    return im.getpixel((max(0, min(w - 1, x)), max(0, min(h - 1, y))))


def px_ratio(png: str, rx: float, ry: float) -> tuple:
    """화면 비율 좌표(0~1)의 픽셀 — 출력 해상도(비율→ASPECTS)에 상관없이 확인한다."""
    from PIL import Image  # 테스트 환경 전제
    im = Image.open(png).convert("RGB")
    w, h = im.size
    return im.getpixel((int(w * rx), int(h * ry)))


def region_max_diff(png_a: str, png_b: str, box: tuple) -> int:
    """두 프레임의 지정 영역에서 가장 큰 채널 차이 (자막이 그려졌는지 판별)."""
    from PIL import Image, ImageChops
    a = Image.open(png_a).convert("RGB")
    b = Image.open(png_b).convert("RGB")
    if a.size != b.size:
        return 255
    x0, y0, x1, y1 = box
    x1 = min(x1, a.size[0])
    y1 = min(y1, a.size[1])
    diff = ImageChops.difference(a.crop((x0, y0, x1, y1)), b.crop((x0, y0, x1, y1)))
    return max(max(ch) for ch in diff.getextrema())

def mean_volume(video: str, start: float, dur: float) -> float:
    """구간 평균 음량(dB). 무음이면 -91 근처."""
    proc = subprocess.run([ffmpeg_bin(), "-hide_banner", "-nostdin", "-ss", f"{start:.3f}",
                           "-t", f"{dur:.3f}", "-i", video, "-af", "volumedetect",
                           "-f", "null", "-"], capture_output=True, text=True)
    m = re.search(r"mean_volume:\s*(-?[\d.]+) dB", proc.stderr or "")
    return float(m.group(1)) if m else -99.0


def base_project(clips: list, tracks: list | None = None, subtitles: list | None = None,
                 crf: int = 30) -> dict:
    return {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 540, "height": 960, "fps": 24, "crf": crf, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False},
        "bgm": {"volume": 0.3, "loop": True, "muted": False, "name": "", "mediaId": "",
                "duration": 0, "trackStart": 0, "trimStart": 0, "trimEnd": 0},
        "clips": clips,
        "subtitles": subtitles or [],
        "pips": [], "sfx": [],
        "tracks": tracks or [],
    }


def clip(media_id: str, end: float, start: float = 0.0, cid: str = "c1") -> dict:
    return {"id": cid, "kind": "video", "mediaId": media_id, "name": os.path.basename(CLIP_L),
            "start": start, "end": end, "speed": 1,
            "crop": {"zoom": 1, "panX": 0, "panY": 0},
            "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
            "transition": {"type": "none", "duration": 0}}


def core_tracks(v1_hidden: bool = False, s1_hidden: bool = False, s1_items: list | None = None) -> list:
    return [
        {"id": "v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips",
         "hidden": v1_hidden, "items": []},
        {"id": "s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles",
         "hidden": s1_hidden, "items": s1_items or []},
        {"id": "a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
        {"id": "sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []},
    ]


def layer_item(media_id: str, tl_start: float, end: float, iid: str = "L1") -> dict:
    return {"id": iid, "kind": "video", "mediaId": media_id, "name": os.path.basename(GREEN),
            "start": 0, "end": end, "speed": 1, "volume": 0.0, "muted": True,
            "crop": {"zoom": 1, "panX": 0, "panY": 0},
            "filter": {"preset": "none", "brightness": 0, "contrast": 1, "saturation": 1},
            "transition": {"type": "none", "duration": 0},
            "visual": {"effect": "none", "intensity": 1},
            "chroma": {"enabled": False, "color": "#00FF00", "similarity": 0.32, "blend": 0.12},
            "bgRemove": {"enabled": False, "mode": "blur", "color": "#101014", "feather": 0.35, "maskPath": ""},
            "opacity": 1.0, "keyframes": [],
            "tlStart": tl_start, "trackId": "v2", "x": 0.5, "y": 0.5, "scale": 1.0}


def audio_item(media_id: str, start: float, duration: float, iid: str = "A2i") -> dict:
    return {"id": iid, "kind": "audio", "mediaId": media_id, "name": os.path.basename(BGM),
            "start": start, "duration": duration, "trimStart": 0, "trimEnd": duration,
            "sourceDuration": duration, "loop": False, "volume": 1.0, "muted": False,
            "fadeIn": 0, "fadeOut": 0, "trackId": "a2"}


def pip_item(media_id: str, start: float, duration: float, iid: str = "p1") -> dict:
    return {"id": iid, "mediaId": media_id, "name": os.path.basename(PHOTO), "kind": "image",
            "start": start, "duration": duration, "x": 0.75, "y": 0.25, "scale": 0.4,
            "opacity": 1.0,
            "chroma": {"enabled": False, "color": "#00FF00", "similarity": 0.32, "blend": 0.12},
            "bgRemove": {"enabled": False, "mode": "blur", "color": "#101014",
                         "feather": 0.35, "maskPath": ""},
            "keyframes": []}


def run_render(project: dict, clips: list, tracks: dict, out: str, extra: list | None = None,
               ffmpeg: str | None = None) -> tuple[int, dict, str]:
    pj = out.replace(".mp4", ".json")
    with open(pj, "w", encoding="utf-8") as fh:
        json.dump(project, fh, ensure_ascii=False)
    cmd = [sys.executable, RENDER]
    for c in clips:
        cmd += ["--clip", c]
    cmd += ["--project", pj, "--out", out, "--json"]
    for mid, path in tracks.items():
        cmd += ["--track", f"{mid}={path}"]
    if ffmpeg:
        cmd += ["--ffmpeg", ffmpeg]
    cmd += extra or []
    proc = subprocess.run(cmd, capture_output=True, text=True)
    payload: dict = {}
    if "{" in proc.stdout:
        try:
            payload = json.loads(proc.stdout[proc.stdout.index("{"):])
        except ValueError:
            payload = {}
    return proc.returncode, payload, (proc.stderr or "")[-800:]


def norm(project: dict, clips: list) -> dict:
    """normalize_project 단위 확인 (렌더 없이 자막·숨김 해석만 본다)"""
    sys.path.insert(0, os.path.join(ROOT, "local"))
    import render as R  # noqa: WPS433
    ff = ffmpeg_bin()
    metas = [R.probe_media(p, ff) for p in clips]
    return R.normalize_project(project, metas, clips)


def main() -> int:
    ap = argparse.ArgumentParser(description="코드 리뷰 수정 회귀 검증")
    ap.add_argument("--keep", action="store_true", help="출력 파일 유지")
    args = ap.parse_args()

    missing = [p for p in (CLIP_L, GREEN, BGM, PHOTO) if not os.path.isfile(p)]
    if missing:
        print("테스트 미디어가 없습니다: " + ", ".join(missing))
        print("  python3 tests/render_check.py 를 한 번 실행하면 tests/media 가 만들어진다.")
        return 2
    os.makedirs(OUT_DIR, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="xynx-review-")
    print("=" * 72)
    print("XynxWebEditor 코드 리뷰 수정 회귀 검증")
    print(f"  ffmpeg: {ffmpeg_bin()}")
    print("=" * 72)

    try:
        # ---------------------------------------------------------------- 3-a) 숨긴 V1
        print("\n· [P1] V1 숨김 — 영상은 빠지고(검정) 소리는 남는다")
        common = {
            "m2": GREEN,
        }
        vis = base_project([clip("m1", 3.0)], core_tracks(v1_hidden=False), crf=34)
        vis["tracks"].append({"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None,
                              "items": [layer_item("m2", 0.0, 1.0)]})
        hid = json.loads(json.dumps(vis))
        hid["tracks"][0]["hidden"] = True
        out_vis = os.path.join(tmp, "v1-visible.mp4")
        out_hid = os.path.join(tmp, "v1-hidden.mp4")
        code1, r1, err1 = run_render(vis, [CLIP_L], common, out_vis)
        code2, r2, err2 = run_render(hid, [CLIP_L], common, out_hid)
        if code1 != 0 or code2 != 0:
            check("V1 숨김 렌더 성공", False, (err1 or err2)[-300:])
        else:
            check("V1 숨김 렌더 성공", True)
            f_vis = os.path.join(tmp, "vis-2.2.png")
            f_hid = os.path.join(tmp, "hid-2.2.png")
            frame_at(out_vis, 2.2, f_vis)
            frame_at(out_hid, 2.2, f_hid)
            pv = px(f_vis, 270, 480)
            ph = px(f_hid, 270, 480)
            check("V1 숨김 — 화면이 검정", max(ph) <= 24, str(ph))
            check("V1 표시 — 화면에 영상이 있다", max(pv) > 40, str(pv))
            check("V1 숨김 — 클립 소리는 유지", mean_volume(out_hid, 0.2, 1.5) > -45,
                  f"{mean_volume(out_hid, 0.2, 1.5):.1f} dB")
            f_lay_vis = os.path.join(tmp, "vis-0.4.png")
            f_lay_hid = os.path.join(tmp, "hid-0.4.png")
            frame_at(out_vis, 0.4, f_lay_vis)
            frame_at(out_hid, 0.4, f_lay_hid)
            gv = px(f_lay_vis, 270, 480)
            gh = px(f_lay_hid, 270, 480)
            check("V1 숨김 — V2 레이어는 그대로 합성", gh[1] > 120 and gh[0] < 90, str(gh))

        # ---------------------------------------------------------------- 3-b) 자막 S1 숨김 · S2
        print("\n· [P1] 자막 — S1 숨김은 빠지고 S2 자막은 MP4 에 들어간다")
        s1_item = {"id": "s1a", "start": 0.2, "end": 1.8, "text": "S1 자막입니다", "position": "bottom"}
        s2_item = {"id": "s2a", "start": 0.2, "end": 2.0, "text": "S2 자막입니다", "position": "bottom"}
        tracks_sub = core_tracks(s1_items=[s1_item])
        tracks_sub.append({"id": "s2", "type": "subtitle", "name": "S2", "order": 2, "legacy": None,
                           "items": [s2_item]})
        proj_sub = base_project([clip("m1", 3.0)], tracks_sub, subtitles=[s1_item])
        n_all = norm(proj_sub, [CLIP_L])
        check("S1·S2 자막 모두 수집", [s["text"] for s in n_all["subtitles"]] == ["S1 자막입니다", "S2 자막입니다"],
              str([s["text"] for s in n_all["subtitles"]]))
        proj_hide = json.loads(json.dumps(proj_sub))
        proj_hide["tracks"][1]["hidden"] = True            # S1 숨김
        n_hide = norm(proj_hide, [CLIP_L])
        check("S1 숨김 — S1 자막 제외", [s["text"] for s in n_hide["subtitles"]] == ["S2 자막입니다"],
              str([s["text"] for s in n_hide["subtitles"]]))
        proj_both = json.loads(json.dumps(proj_hide))
        proj_both["tracks"][-1]["hidden"] = True
        n_both = norm(proj_both, [CLIP_L])
        check("S1·S2 모두 숨김 — 자막 0개", n_both["subtitles"] == [], str(n_both["subtitles"]))

        out_sub = os.path.join(tmp, "sub-s2.mp4")
        out_nosub = os.path.join(tmp, "sub-none.mp4")
        code3, r3, err3 = run_render(proj_hide, [CLIP_L], {}, out_sub)
        code4, r4, err4 = run_render(proj_both, [CLIP_L], {}, out_nosub)
        if code3 != 0 or code4 != 0:
            check("S2 자막 렌더 성공", False, (err3 or err4)[-300:])
        else:
            check("S2 자막 렌더 성공", r3.get("subtitles") == 1, str(r3.get("subtitles")))
            fa = os.path.join(tmp, "sub-a.png")
            fb = os.path.join(tmp, "sub-b.png")
            frame_at(out_sub, 1.0, fa)
            frame_at(out_nosub, 1.0, fb)
            # 자막은 아래쪽(bottom)에 그려진다 — 그 영역의 픽셀이 달라야 한다
            diff = region_max_diff(fa, fb, (0, int(1920 * 0.7), 1080, 1920))
            check("S2 자막이 MP4 픽셀에 나타난다", diff >= 24, f"max diff {diff}")

        # ---------------------------------------------------------------- 5) V1 이후 오디오·영상
        print("\n· [P1] V1(1초) 뒤에 놓인 A2 오디오·V2 영상이 잘리지 않는다")
        tracks_long = core_tracks()
        tracks_long.append({"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None,
                            "items": [layer_item("m2", 3.0, 1.5)]})
        tracks_long.append({"id": "a2", "type": "audio", "name": "A2", "order": 2, "legacy": None,
                            "items": [audio_item("m3", 2.0, 3.0)]})
        proj_long = base_project([clip("m1", 1.0)], tracks_long, crf=34)
        out_long = os.path.join(tmp, "long.mp4")
        code5, r5, err5 = run_render(proj_long, [CLIP_L], {"m2": GREEN, "m3": BGM}, out_long)
        if code5 != 0:
            check("V1 이후 트랙 렌더 성공", False, err5[-400:])
        else:
            check("V1 이후 트랙 렌더 성공", True)
            pr = probe(out_long)
            check("결과 길이 = A2 끝(5초)", abs(pr["duration"] - 5.0) < 0.45, f"{pr['duration']}s")
            check("오디오 스트림 있음", pr["audio"], str(pr))
            v25 = mean_volume(out_long, 3.0, 1.0)
            check("V1 이후에도 소리가 들린다", v25 > -45, f"{v25:.1f} dB")
            f_late = os.path.join(tmp, "late.png")
            ok_frame = frame_at(out_long, 3.6, f_late)
            check("V1 이후 프레임이 존재", ok_frame, "frame capture")
            if ok_frame:
                pl = px(f_late, 270, 480)
                check("V1 이후 V2 레이어가 보인다", pl[1] > 110 and pl[0] < 100, str(pl))
            v0 = mean_volume(out_long, 0.1, 0.6)
            check("V1 구간 소리도 유지", v0 > -45, f"{v0:.1f} dB")

        # ---------------------------------------------------------------- 2-b) V1 이 빈 프로젝트
        print("\n· [P1] V1 클립이 하나도 없고 V2 레이어만 있어도 렌더된다 (검정 베이스)")
        tracks_empty = core_tracks()
        tracks_empty.append({"id": "v2", "type": "video", "name": "V2", "order": 2, "legacy": None,
                             "items": [layer_item("m2", 1.0, 1.0)]})
        proj_empty = base_project([], tracks_empty, crf=34)
        out_empty = os.path.join(tmp, "v1-empty.mp4")
        code6, r6, err6 = run_render(proj_empty, [], {"m2": GREEN}, out_empty)
        if code6 != 0:
            check("V1 없는 프로젝트 렌더 성공", False, err6[-400:])
        else:
            check("V1 없는 프로젝트 렌더 성공", r6.get("ok") is True, str(r6.get("error", ""))[:120])
            pe = probe(out_empty)
            check("V1 없음 — 길이 = V2 끝(2초)", abs(pe["duration"] - 2.0) < 0.3, f"{pe['duration']}s")
            f_e = os.path.join(tmp, "empty-1.5.png")
            if frame_at(out_empty, 1.5, f_e):
                pex = px(f_e, 270, 480)
                check("V1 없음 — V2 레이어가 화면에 보인다", pex[1] > 110 and pex[0] < 100, str(pex))
            f_e2 = os.path.join(tmp, "empty-0.4.png")
            if frame_at(out_empty, 0.4, f_e2):
                pex2 = px(f_e2, 270, 480)
                check("V1 없음 — 레이어 밖은 검정 베이스", max(pex2) <= 24, str(pex2))

        # ---------------------------------------------------------------- 2-c) V1 없이 PIP 만
        print("\n· [P2] V1 클립이 없어도 PIP 만 있으면 검정 캔버스에 렌더된다 (FFmpeg · MCP)")
        proj_pip = base_project([], core_tracks(), crf=34)
        proj_pip["pips"] = [pip_item("m4", 1.0, 2.0)]
        out_pip = os.path.join(tmp, "pip-only.mp4")
        code7, r7, err7 = run_render(proj_pip, [], {}, out_pip, extra=["--pip", f"m4={PHOTO}"])
        if code7 != 0:
            check("V1 없이 PIP 만 렌더 성공", False, err7[-400:])
        else:
            check("V1 없이 PIP 만 렌더 성공", r7.get("ok") is True and r7.get("pips") == 1,
                  str(r7.get("error", ""))[:120])
            pp = probe(out_pip)
            check("PIP 만 — 길이 = PIP 끝(3초)", abs(pp["duration"] - 3.0) < 0.35, f"{pp['duration']}s")
            f_p1 = os.path.join(tmp, "pop-2.0.png")
            if frame_at(out_pip, 2.0, f_p1):
                c_p1 = px_ratio(f_p1, 0.75, 0.25)
                check("PIP 만 — PIP 가 화면에 보인다", max(c_p1) > 60, str(c_p1))
            f_p0 = os.path.join(tmp, "pop-0.4.png")
            if frame_at(out_pip, 0.4, f_p0):
                c_p0 = px_ratio(f_p0, 0.75, 0.25)
                check("PIP 만 — PIP 시작 전은 검정", max(c_p0) <= 24, str(c_p0))

        # MCP tool_render_video 도 V1 클립 없이 PIP 만으로 렌더해야 한다
        sys.path.insert(0, os.path.join(ROOT, "local"))
        import mcp_server as MCP  # noqa: WPS433
        mcp_proj = json.loads(json.dumps(proj_pip))
        mcp_proj["pips"][0]["path"] = PHOTO
        mcp_json = os.path.join(tmp, "mcp-pip-only.json")
        with open(mcp_json, "w", encoding="utf-8") as fh:
            json.dump(mcp_proj, fh, ensure_ascii=False)
        mcp_out = os.path.join(tmp, "mcp-pip-only.mp4")
        try:
            mcp_res = MCP.tool_render_video({"project_path": mcp_json, "output_mp4": mcp_out})
        except Exception as exc:  # noqa: BLE001
            mcp_res = {"ok": False, "error": str(exc)}
        check("MCP 렌더 — V1 없이 PIP 만 허용", mcp_res.get("ok") is True
              and mcp_res.get("pips") == 1, str(mcp_res.get("error", ""))[:160])
        if mcp_res.get("ok"):
            check("MCP 렌더 — 길이 3초", abs(float(mcp_res.get("duration") or 0) - 3.0) < 0.35,
                  str(mcp_res.get("duration")))

        # ---------------------------------------------------------------- 4) V1 뒤 PIP 시각
        print("\n· [P2] V1(1초) 뒤에 둔 PIP 가 앞당겨지지 않고 총길이도 잘리지 않는다")
        proj_late = base_project([clip("m1", 1.0)], core_tracks(), crf=34)
        proj_late["pips"] = [pip_item("m4", 2.0, 1.0)]
        out_late = os.path.join(tmp, "pip-late.mp4")
        code9, r9, err9 = run_render(proj_late, [CLIP_L], {}, out_late, extra=["--pip", f"m4={PHOTO}"])
        if code9 != 0:
            check("V1 뒤 PIP 렌더 성공", False, err9[-400:])
        else:
            check("V1 뒤 PIP 렌더 성공", r9.get("ok") is True and r9.get("pips") == 1,
                  str(r9.get("error", ""))[:120])
            pl2 = probe(out_late)
            check("V1 뒤 PIP — 총길이 = PIP 끝(3초)", abs(pl2["duration"] - 3.0) < 0.35, f"{pl2['duration']}s")
            f_late2 = os.path.join(tmp, "late-2.5.png")
            if frame_at(out_late, 2.5, f_late2):
                cl2 = px_ratio(f_late2, 0.75, 0.25)
                check("V1 뒤 PIP — 2.5초에 PIP 가 보인다", max(cl2) > 60, str(cl2))
            f_gap = os.path.join(tmp, "late-1.5.png")
            if frame_at(out_late, 1.5, f_gap):
                cg = px_ratio(f_gap, 0.75, 0.25)
                check("V1 뒤 PIP — 1.5초(PIP 전)는 검정", max(cg) <= 24, str(cg))
            f_v1 = os.path.join(tmp, "late-0.5.png")
            if frame_at(out_late, 0.5, f_v1):
                cv1 = px_ratio(f_v1, 0.75, 0.25)
                check("V1 뒤 PIP — 0.5초는 V1 영상", max(cv1) > 40, str(cv1))

        # ---------------------------------------------------------------- 2-d) HTTP /render — PIP 만
        print("\n· [P2] POST /render — mediaId 매핑만으로 PIP 만 렌더 (웹 편집기 경로)")
        import threading
        import urllib.request
        import server as SRV  # noqa: WPS433 — local/server.py
        httpd_engine = SRV.build_server("127.0.0.1", 0, ffmpeg=ffmpeg_bin(),
                                        cache_dir=os.path.join(tmp, "cache"))
        threading.Thread(target=httpd_engine.serve_forever, daemon=True).start()
        base_engine = f"http://127.0.0.1:{httpd_engine.server_address[1]}"
        try:
            with open(PHOTO, "rb") as fh:
                photo_bytes = fh.read()
            up_req = urllib.request.Request(
                base_engine + "/upload/chunk", data=photo_bytes, method="POST",
                headers={"X-Upload-Key": "t:pip-only", "X-Upload-Name": "photo_portrait.png",
                         "X-Upload-Index": "0", "X-Upload-Total": "1",
                         "X-Upload-Size": str(len(photo_bytes)),
                         "Content-Type": "application/octet-stream"})
            up = json.loads(urllib.request.urlopen(up_req, timeout=120).read().decode("utf-8"))
            media_id = str(up.get("mediaId") or "")
            check("청크 업로드로 mediaId 발급", bool(media_id), json.dumps(up, ensure_ascii=False)[:120])
            proj_http = base_project([], core_tracks(), crf=34)
            proj_http["pips"] = [pip_item("m4", 1.0, 2.0)]
            body = json.dumps({"project": proj_http, "media": {"m4": media_id},
                               "name": "pip-only"}, ensure_ascii=False).encode("utf-8")
            render_req = urllib.request.Request(
                base_engine + "/render", data=body, method="POST",
                headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(render_req, timeout=600) as res:
                ctype = res.headers.get("Content-Type") or ""
                info = json.loads(res.headers.get("X-Render-Info") or "{}")
                blob = res.read()
            check("HTTP /render — V1 없이 PIP 만 → 200 MP4",
                  ctype.startswith("video/") and len(blob) > 1000,
                  f"{ctype} · {len(blob)}B")
            check("HTTP /render — 길이 = PIP 끝(3초)",
                  abs(float(info.get("duration") or 0) - 3.0) < 0.35, str(info.get("duration")))
        except Exception as exc:  # noqa: BLE001
            check("HTTP /render — V1 없이 PIP 만", False, f"{type(exc).__name__}: {exc}"[:200])
        finally:
            httpd_engine.shutdown()

        # ---------------------------------------------------------------- 2-e) POST /preview/heic
        print("\n· [P2] POST /preview/heic — HEIC/HEIF → 고화질 JPEG (편집기 미리보기)")
        sys.path.insert(0, os.path.join(ROOT, "local"))
        import glob
        import threading
        import urllib.error
        import urllib.request
        import server as SRV  # noqa: WPS433 — local/server.py
        heic_src = os.path.join(MEDIA, "photo_test.heic")
        if not ensure_heic(heic_src):
            check("HEIC 샘플 준비", False, heic_src)
        else:
            httpd_h = SRV.build_server("127.0.0.1", 0, ffmpeg=ffmpeg_bin(),
                                       cache_dir=os.path.join(tmp, "cache-heic"))
            threading.Thread(target=httpd_h.serve_forever, daemon=True).start()
            base_h = f"http://127.0.0.1:{httpd_h.server_address[1]}"

            def multipart(path: str, filename: str = "photo.heic", ctype: str = "image/heic"):
                boundary = "----xynxheic" + os.urandom(8).hex()
                with open(path, "rb") as fh:
                    data = fh.read()
                body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                        f'filename="{filename}"\r\nContent-Type: {ctype}\r\n\r\n').encode() + data \
                    + f"\r\n--{boundary}--\r\n".encode()
                return body, {"Content-Type": f"multipart/form-data; boundary={boundary}"}

            def post(path: str, body: bytes, headers: dict, timeout: int = 180):
                req = urllib.request.Request(base_h + path, data=body, method="POST", headers=headers)
                return urllib.request.urlopen(req, timeout=timeout)

            left_over = glob.glob(os.path.join(tempfile.gettempdir(), "xynx_heic_*"))
            try:
                body, headers = multipart(heic_src)
                with post("/preview/heic", body, headers) as res:
                    blob = res.read()
                    ctype = res.headers.get("Content-Type") or ""
                    engine = res.headers.get("X-Preview-Engine") or ""
                    status = res.status
                check("HEIC → 200 image/jpeg", status == 200 and ctype.startswith("image/jpeg"), f"{status} {ctype}")
                check("JPEG 시그니처(FF D8 FF)", blob[:3] == b"\xff\xd8\xff", blob[:3].hex())
                want = heic_size(heic_src)
                # 샘플 크기에 맞춘 최소값 — pillow-heif 가 없으면 64×36 샘플(≈1.1KB)을 쓰므로
                # 그 JPEG 이 1KB 미만인 것은 정상이다 (깨진 변환 출력과 구분하려면 EOI 까지 본다).
                min_bytes = 1000 if (want[0] or 0) >= 200 else 300
                check("변환 결과가 유효한 크기", len(blob) > min_bytes and blob[-2:] == b"\xff\xd9",
                      f"{len(blob)}B · 최소 {min_bytes}B · 샘플 {want[0]}x{want[1]}")
                check("변환 엔진을 헤더로 보고", engine in ("pillow-heif", "sips", "ffmpeg"), engine)

                with post("/preview/heic?format=json", body, headers) as res2:
                    info = json.loads(res2.read().decode("utf-8"))
                check("?format=json — 변환 정보",
                      info.get("ok") is True and info.get("bytes", 0) == len(blob) and info.get("bytes", 0) > min_bytes,
                      json.dumps(info, ensure_ascii=False)[:160])
                check("?format=json — 원본 해상도 유지",
                      (info.get("width"), info.get("height")) == want if want != (0, 0) else info.get("width", 0) > 0,
                      f"{info.get('width')}x{info.get('height')} · 샘플 {want[0]}x{want[1]}")

                # 첫 변환기가 없으면 다음 변환기로 넘어간다 (pillow-heif → sips → ffmpeg)
                import render as RHEIC  # noqa: WPS433 — 변환기는 render.py 에 있다
                orig = RHEIC._heic_with_pillow

                def _no_pillow(src, out, ffmpeg=None):
                    raise RuntimeError("pillow-heif 없음 (테스트)")

                RHEIC._heic_with_pillow = _no_pillow
                try:
                    with post("/preview/heic?format=json", body, headers) as res3:
                        info3 = json.loads(res3.read().decode("utf-8"))
                    check("pillow-heif 불가 → 다음 변환기로 폴백",
                          info3.get("ok") is True and info3.get("engine") in ("sips", "ffmpeg"),
                          json.dumps(info3, ensure_ascii=False)[:160])
                finally:
                    RHEIC._heic_with_pillow = orig

                # HEIC 이 아닌 파일은 거부
                body_png, headers_png = multipart(PHOTO, filename="photo.png", ctype="image/png")
                try:
                    post("/preview/heic", body_png, headers_png)
                    check("HEIC 아닌 파일 거부", False, "통과해 버렸다")
                except urllib.error.HTTPError as exc:
                    check("HEIC 아닌 파일 거부 — 415", exc.code == 415, str(exc.code))

                # 확장자가 .jpg 여도 내용이 HEIC 이면 변환 (아이폰이 이름을 바꿔 보내는 경우)
                body_m, headers_m = multipart(heic_src, filename="photo.jpg", ctype="image/jpeg")
                with post("/preview/heic", body_m, headers_m) as res4:
                    check("확장자가 .jpg 여도 내용이 HEIC 이면 변환",
                          (res4.headers.get("Content-Type") or "").startswith("image/jpeg"))

                # 업로드 캐시의 mediaId 로도 변환 (JSON 본문)
                with open(heic_src, "rb") as fh:
                    raw = fh.read()
                up_req = urllib.request.Request(
                    base_h + "/upload/chunk", data=raw, method="POST",
                    headers={"X-Upload-Key": "t:heic-preview", "X-Upload-Name": "photo_test.heic",
                             "X-Upload-Index": "0", "X-Upload-Total": "1",
                             "X-Upload-Size": str(len(raw)),
                             "Content-Type": "application/octet-stream"})
                upload = json.loads(urllib.request.urlopen(up_req, timeout=120).read().decode("utf-8"))
                media_id = str(upload.get("mediaId") or "")
                with post("/preview/heic?format=json", json.dumps({"mediaId": media_id}).encode(),
                          {"Content-Type": "application/json"}) as res5:
                    info5 = json.loads(res5.read().decode("utf-8"))
                check("mediaId 로도 변환 (업로드 캐시 경로)",
                      info5.get("ok") is True and info5.get("width", 0) > 0,
                      json.dumps(info5, ensure_ascii=False)[:160])

                # 렌더 — HEIC 사진 클립도 MP4 로 만들어진다 (-loop 1 이 안 먹는 형식이라 입력 직전에 변환)
                proj_heic = base_project([clip("m1", 2.0)], core_tracks(), crf=30)
                proj_heic["clips"][0]["kind"] = "image"
                proj_heic["clips"][0]["name"] = "photo_test.heic"
                out_heic = os.path.join(tmp, "heic-image.mp4")
                code_h, res_h, err_h = run_render(proj_heic, [heic_src], {}, out_heic)
                check("HEIC 사진 클립 렌더 성공", code_h == 0 and os.path.isfile(out_heic),
                      (err_h or "").strip()[-160:])
                if code_h == 0:
                    frame = os.path.join(tmp, "heic-frame.png")
                    if frame_at(out_heic, 1.0, frame):
                        mid = px_ratio(frame, 0.5, 0.5)
                        check("HEIC 사진이 검정이 아니라 실제 색으로 그려진다", max(mid) > 60, str(mid))
                    else:
                        check("HEIC 사진 프레임 추출", False, frame)

                # 임시 파일 정리 (응답 본문을 다 받은 뒤 서버 스레드의 finally 가 끝날 때까지 조금 기다린다)
                def leftovers():
                    return [p for p in glob.glob(os.path.join(tempfile.gettempdir(), "xynx_heic_*"))
                            if p not in left_over]

                now_left = leftovers()
                for _ in range(40):
                    if not now_left:
                        break
                    time.sleep(0.05)
                    now_left = leftovers()
                check("변환 임시 폴더를 남기지 않는다", not now_left, str(now_left[:3]))
            except Exception as exc:  # noqa: BLE001
                check("POST /preview/heic", False, f"{type(exc).__name__}: {exc}"[:240])
            finally:
                httpd_h.shutdown()

        # ---------------------------------------------------------------- 8) ass/subtitles 필터
        print("\n· [P2] ffmpeg libass 필터 지원 보고 · 미지원 시 명확한 오류")
        sys.path.insert(0, os.path.join(ROOT, "local"))
        import render as R  # noqa: WPS433
        sup = R.subtitle_filter_support(ffmpeg_bin())
        check("실제 ffmpeg — 자막 필터 지원 보고", sup["assFilter"] is True and sup["ok"] is True, str(sup))
        check("실제 ffmpeg — 경고 없음", sup["warning"] == "", sup["warning"][:80])

        # ass 필터가 없는 ffmpeg 흉내 (다른 기능은 실제 ffmpeg 로 위임)
        fake_dir = os.path.join(tmp, "fakeff")
        os.makedirs(fake_dir, exist_ok=True)
        fake = os.path.join(fake_dir, "ffmpeg")
        with open(fake, "w", encoding="utf-8") as fh:
            fh.write("#!/bin/sh\n"
                     "for a in \"$@\"; do\n"
                     "  if [ \"$a\" = \"-filters\" ]; then\n"
                     "    echo 'Filters:'\n"
                     "    echo ' .. eq                V->V       EQ'\n"
                     "    exit 0\n"
                     "  fi\n"
                     "done\n"
                     f"exec '{ffmpeg_bin()}' \"$@\"\n")
        os.chmod(fake, 0o755)
        R._FILTERS_CACHE.pop(fake, None)
        sup_fake = R.subtitle_filter_support(fake)
        check("필터 없는 빌드 — subtitlesAss=false 보고",
              sup_fake["assFilter"] is False and sup_fake["subtitlesAss"] is False, str(sup_fake))
        check("필터 없는 빌드 — 경고 문구", "libass" in sup_fake["warning"], sup_fake["warning"][:80])

        chk = subprocess.run([sys.executable, RENDER, "--ffmpeg", fake, "--check"],
                             capture_output=True, text=True)
        info = {}
        if "{" in chk.stdout:
            info = json.loads(chk.stdout[chk.stdout.index("{"):])
        feats = info.get("features") or {}
        check("--check features.subtitlesAss=false", feats.get("subtitlesAss") is False, str(feats.get("subtitlesAss")))
        check("--check warnings 에 경고", bool(info.get("warnings")), str(info.get("warnings"))[:100])

        proj_sub_only = base_project([clip("m1", 2.0)], core_tracks(), subtitles=[s1_item])
        code8, r8, err8 = run_render(proj_sub_only, [CLIP_L], {},
                                     os.path.join(tmp, "nosub.mp4"), ffmpeg=fake)
        check("자막 렌더 요청 — 조용히 성공하지 않고 실패", code8 != 0, f"exit {code8}")
        check("자막 미지원 오류 문구", "libass" in (err8 or ""), (err8 or "").strip().splitlines()[-1][:120] if err8 else "")
    finally:
        if args.keep:
            print(f"\n작업 폴더 유지: {tmp}")
        else:
            shutil.rmtree(tmp, ignore_errors=True)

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
