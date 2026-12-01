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

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")
CLIP_L = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
GREEN = os.path.join(MEDIA, "clip_green.mp4")
BGM = os.path.join(MEDIA, "bgm_loop.m4a")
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

    missing = [p for p in (CLIP_L, GREEN, BGM) if not os.path.isfile(p)]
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
