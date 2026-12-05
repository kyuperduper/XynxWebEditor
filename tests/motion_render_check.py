#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v63 검증 — 모션 그래픽 카드 FFmpeg 렌더 (실제 MP4 픽셀 실측)

확인하는 것
  1) 기하 상수 — web/js/motion.js CARD_GEO == local/motion.py CARD_GEO (프리뷰·FFmpeg 같은 식)
  2) 카드만 있는 프로젝트 — 미디어 없이도 렌더되고 길이·해상도가 맞다
  3) 등장 애니메이션 — 0.1초(거의 빈 화면) → 1.0초(글자 보임) 픽셀이 실제로 달라진다
  4) 카드 → 영상 디졸브 — 길이 불변(Σdur), 경계에서 두 그림이 섞인다
  5) 단색 카드 + 포인트 버튼(cta) — 버튼 색 픽셀이 보인다
  6) 타이핑 — 시간이 갈수록 글자 픽셀이 늘어난다
  7) 줄바꿈 — 프레임 안에서 글자가 화면 폭을 넘지 않는다 (가장자리 여백 확인)

사용:
  python3 tests/motion_render_check.py [--keep]
ffmpeg 는 PATH 또는 imageio-ffmpeg 번들을 쓴다.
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
WEB_JS = os.path.join(ROOT, "web", "js", "motion.js")
PY_MOTION = os.path.join(ROOT, "local", "motion.py")
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")

sys.path.insert(0, os.path.join(ROOT, "local"))
PASS: list[str] = []
FAIL: list[str] = []


def check(name, cond, detail=""):
    ok = bool(cond)
    if ok:
        PASS.append(name)
        print(f"  ✅ {name}{(' — ' + detail) if detail else ''}")
    else:
        FAIL.append(name + ((" — " + detail) if detail else ""))
        print(f"  ❌ {name}{(' — ' + detail) if detail else ''}")
    return ok


def find_ffmpeg() -> str:
    for cand in (os.environ.get("XYNX_FFMPEG"), shutil.which("ffmpeg")):
        if cand and os.path.isfile(cand):
            return cand
    try:
        import imageio_ffmpeg  # noqa: WPS433
        p = imageio_ffmpeg.get_ffmpeg_exe()
        if p and os.path.isfile(p):
            return p
    except Exception:  # noqa: BLE001
        pass
    return ""


def grab(ffmpeg: str, video: str, t: float, out: str) -> bool:
    proc = subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{t:.3f}",
                           "-i", video, "-frames:v", "1", out], capture_output=True, text=True)
    return proc.returncode == 0 and os.path.isfile(out)


def pixels(path: str):
    from PIL import Image  # noqa: WPS433
    with Image.open(path) as img:
        return img.convert("RGB")


def region_stat(img, box):
    """영역의 (평균 RGB, 표준편차 근사, 어두운 픽셀 비율)"""
    crop = img.crop(box)
    px = list(crop.getdata())
    n = max(1, len(px))
    avg = tuple(sum(p[i] for p in px) / n for i in range(3))
    lum = [0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2] for p in px]
    mean = sum(lum) / n
    var = sum((v - mean) ** 2 for v in lum) / n
    bright = sum(1 for v in lum if v > 170) / n
    return {"avg": avg, "sd": var ** 0.5, "bright": bright, "lum": mean}


def card_clip(motion: dict, dur: float, transition=None, kind="motion"):
    c = {"kind": kind, "start": 0, "end": dur, "speed": 1, "muted": True, "volume": 0,
         "motion": motion,
         "transition": transition or {"type": "none", "duration": 0.4}}
    return c


# ---------------------------------------------------------------- 1) 상수 일치
def sec_constants():
    print("\n[1] 기하 상수 — JS == PY")
    import motion as M  # noqa: WPS433
    js = open(WEB_JS, encoding="utf-8").read()
    block = js.split("const CARD_GEO = {")[1].split("};")[0]
    js_geo = {}
    for line in block.split("\n"):
        m = re.search(r"([A-Za-z]+):\s*(\[[^\]]*\]|[0-9.]+)", line)
        if not m:
            continue
        raw = m.group(2)
        js_geo[m.group(1)] = json.loads(raw.replace(",]", "]")) if raw.startswith("[") else float(raw)
    same = True
    for key, val in M.CARD_GEO.items():
        if key not in js_geo:
            check(f"CARD_GEO.{key} 가 JS 에 있다", False)
            same = False
            continue
        if abs(float(js_geo[key]) - float(val)) > 1e-9 if not isinstance(val, list) else js_geo[key] != val:
            check(f"CARD_GEO.{key} 값 일치", False, f"js={js_geo[key]} py={val}")
            same = False
    check("CARD_GEO 전 항목이 JS·PY 에서 같다", same, f"{len(M.CARD_GEO)}개 항목")
    # 카드 기본값도 같은가
    for key in ("layout", "anim", "bg", "angle", "accent", "bgColor", "textColor", "subColor", "intro", "pattern"):
        assert key in M.DEFAULT_MOTION
    check("DEFAULT_MOTION 기본값 존재", True, ", ".join(f"{k}={M.DEFAULT_MOTION[k]}" for k in ("layout", "anim", "angle")))


# ---------------------------------------------------------------- 2~7) 렌더
def sec_render(ffmpeg: str, keep: bool):
    import render as R  # noqa: WPS433
    import motion as M  # noqa: WPS433
    from PIL import Image  # noqa: WPS433,F401

    os.makedirs(OUT_DIR, exist_ok=True)
    work = tempfile.mkdtemp(prefix="xynx-v63-")

    # (A) 카드만 — 오프닝 타이틀 3초 + CTA 2.5초
    p_card = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 20, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False}, "bgm": {},
        "clips": [
            card_clip({"layout": "title", "eyebrow": "XYNX STUDIO", "title": "여름의 끝",
                       "subtitle": "3일간의 기록", "anim": "fadeUp", "intro": 0.7}, 3.0),
            card_clip({"layout": "cta", "eyebrow": "지금 확인", "title": "구독과 좋아요",
                       "subtitle": "매주 새 영상", "anim": "zoomIn", "bg": "solid",
                       "accent": "#00E0A4", "bgColor": "#101018"}, 2.5),
        ],
        "tracks": [], "subtitles": [], "pips": [], "sfx": [],
    }
    print("\n[2] 카드만 있는 프로젝트 (미디어 0개)")
    out_card = os.path.join(OUT_DIR, "v63-cards-only.mp4")
    res = R.render([], p_card, out_path=out_card, ffmpeg=ffmpeg)
    check("렌더 성공", res.get("ok") and os.path.isfile(out_card), res.get("out", ""))
    check("길이 = 5.50초 (3 + 2.5)", abs(res["duration"] - 5.5) < 0.05, str(res["duration"]))
    check("해상도 1080×1920", res["width"] == 1080 and res["height"] == 1920, f"{res['width']}×{res['height']}")
    check("카드 클립 2개로 집계", res["clips"] == 2, str(res["clips"]))

    print("\n[3] 등장 애니메이션 — 시간에 따라 픽셀이 변한다")
    f_early = os.path.join(work, "card-early.png")
    f_mid = os.path.join(work, "card-mid.png")
    f_late = os.path.join(work, "card-late.png")
    ok = grab(ffmpeg, out_card, 0.10, f_early) and grab(ffmpeg, out_card, 1.00, f_mid) and grab(ffmpeg, out_card, 2.20, f_late)
    check("프레임 추출 (0.1 · 1.0 · 2.2초)", ok)
    if ok:
        e, m, l = pixels(f_early), pixels(f_mid), pixels(f_late)
        title_box = (60, int(1920 * 0.42), 1020, int(1920 * 0.58))
        se = region_stat(e, title_box)
        sm = region_stat(m, title_box)
        sl = region_stat(l, title_box)
        check("0.1초 — 글자가 아직 거의 없다", se["bright"] < 0.01, f"밝은 픽셀 {se['bright']:.3f}")
        check("1.0초 — 제목이 보인다", sm["bright"] > 0.02, f"밝은 픽셀 {sm['bright']:.3f}")
        check("2.2초 — 제목이 확실히 보인다 (페이드업 완료)", sl["bright"] >= sm["bright"] * 0.9,
              f"밝은 픽셀 {sl['bright']:.3f}")
        bg = e.getpixel((8, 8))
        check("배경이 카드 색 계열 (검정이 아니다)", sum(bg) > 20, str(bg))

    print("\n[4] 카드 → 영상 디졸브 — 길이 불변 · 경계 블렌딩")
    video = os.path.join(MEDIA, "clip_landscape.mp4")
    if not os.path.isfile(video):
        check("검증용 영상이 있다", False, video)
    else:
        p_mix = {
            "app": "shorts-editor", "version": 3, "aspect": "9:16",
            "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 20, "preset": "veryfast"},
            "audio": {"volume": 1, "muted": False}, "bgm": {},
            "clips": [
                card_clip({"layout": "center", "title": "핵심 문구", "anim": "none", "intro": 0.2}, 2.0,
                          {"type": "dissolve", "duration": 0.4}),
                {"kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4", "start": 0, "end": 3,
                 "sourceDuration": 10, "transition": {"type": "none", "duration": 0}},
            ],
            "tracks": [], "subtitles": [], "pips": [], "sfx": [],
        }
        out_mix = os.path.join(OUT_DIR, "v63-card-dissolve.mp4")
        res2 = R.render(["", video], p_mix, out_path=out_mix, ffmpeg=ffmpeg)
        check("디졸브 프로젝트 렌더", res2.get("ok"), res2.get("out", ""))
        check("길이 = 5.00초 (2 + 3, 전환은 길이를 바꾸지 않는다)", abs(res2["duration"] - 5.0) < 0.05, str(res2["duration"]))
        fb = os.path.join(work, "mix-before.png")
        fm = os.path.join(work, "mix-mid.png")
        fa = os.path.join(work, "mix-after.png")
        ok2 = grab(ffmpeg, out_mix, 1.60, fb) and grab(ffmpeg, out_mix, 2.00, fm) and grab(ffmpeg, out_mix, 2.40, fa)
        check("경계 프레임 추출 (1.6 · 2.0 · 2.4초)", ok2)
        if ok2:
            before, mid, after = pixels(fb), pixels(fm), pixels(fa)
            box = (0, 0, 1080, 1920)
            sb, smid, sa = region_stat(before, box), region_stat(mid, box), region_stat(after, box)
            check("경계 전 — 카드(어두운 배경)", sb["lum"] < 90, f"휘도 {sb['lum']:.1f}")
            check("경계 후 — 영상(밝은 테스트 패턴)", sa["lum"] > 110, f"휘도 {sa['lum']:.1f}")
            check("경계 — 두 그림이 섞였다 (중간 휘도)",
                  sb["lum"] + 12 < smid["lum"] < sa["lum"] - 12, f"휘도 {smid['lum']:.1f}")
            check("경계 — 색이 섞였다 (카드 색 + 영상 색)",
                  any(abs(a - b) > 18 for a, b in zip(smid["avg"], sb["avg"])), f"{smid['avg']} vs {sb['avg']}")

    print("\n[5] 단색 CTA 카드 — 포인트 버튼 픽셀")
    f_cta = os.path.join(work, "cta.png")
    ok3 = grab(ffmpeg, out_card, 4.8, f_cta)
    check("CTA 프레임 추출 (4.8초)", ok3)
    if ok3:
        img = pixels(f_cta)
        # 버튼은 제목 아래 가운데 — 가로 가운데 30% 구간에서 포인트 색(#00E0A4)을 찾는다
        found = False
        for yy in range(int(1920 * 0.45), int(1920 * 0.62), 4):
            for xx in range(int(1080 * 0.35), int(1080 * 0.65), 4):
                r, g, b = img.getpixel((xx, yy))
                if g > 150 and r < 110 and b > 110:
                    found = True
                    break
            if found:
                break
        check("포인트 색(버튼) 픽셀이 있다", found, "#00E0A4 근처")
        center = img.getpixel((540, int(1920 * 0.2)))
        check("단색 배경이 지정한 색 계열", abs(center[0] - 16) < 26 and abs(center[2] - 24) < 30, str(center))

    print("\n[6] 타이핑 — 시간이 갈수록 글자가 늘어난다")
    p_type = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 20, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False}, "bgm": {},
        "clips": [card_clip({"layout": "center", "title": "가나다라마바사아자차카타파하",
                             "anim": "typewriter", "intro": 1.4, "pattern": "none"}, 3.0)],
        "tracks": [], "subtitles": [], "pips": [], "sfx": [],
    }
    out_type = os.path.join(OUT_DIR, "v63-typewriter.mp4")
    res3 = R.render([], p_type, out_path=out_type, ffmpeg=ffmpeg)
    check("타이핑 카드 렌더", res3.get("ok"), res3.get("out", ""))
    counts = []
    for t in (0.15, 0.7, 1.35):
        f = os.path.join(work, f"tw-{t}.png")
        if grab(ffmpeg, out_type, t, f):
            img = pixels(f)
            counts.append(region_stat(img, (0, int(1920 * 0.44), 1080, int(1920 * 0.56)))["bright"])
        else:
            counts.append(-1)
    check("타이핑 픽셀이 시간에 따라 늘어난다", counts[0] < counts[1] < counts[2], str(counts))

    print("\n[7] 줄바꿈 — 글자가 화면 밖으로 나가지 않는다")
    fonts = M._Fonts()
    card = M.normalize_card({"layout": "title", "title": "아주 긴 제목을 넣으면 자동으로 줄을 바꾸고 글자 크기도 줄어야 한다는 것을 보여 주는 예",
                             "subtitle": "부제도 화면 폭 안에서 두 줄로 나뉜다"})
    L = M.compute_layout(card, 1080, 1920, fonts)
    ok_width = True
    for b in L["blocks"]:
        if b.get("kind") in ("title", "sub"):
            f = fonts.get(b["size"], 800 if b["kind"] == "title" else 500)
            for line in b["lines"]:
                if f.getlength(line) > L["maxW"] + 2:
                    ok_width = False
    check("모든 줄이 최대 폭(82%) 안에 있다", ok_width, f"maxW={L['maxW']:.0f}")
    check("긴 제목은 3줄 이내", len(L["blocks"][0]["lines"]) <= 3 if L["blocks"] else False,
          str([b.get("lines") for b in L["blocks"] if b.get("kind") == "title"]))

    if keep:
        print(f"\n(작업 폴더 유지: {work})")
    else:
        shutil.rmtree(work, ignore_errors=True)


def sec_server(ffmpeg: str, keep: bool):
    """엔진 HTTP 경로 — multipart 업로드(fallback 엔진)에도 모션 카드가 섞여 렌더되는가.

    /render multipart 는 클립 순서대로 clip_0 … clip_N 파일을 받는다. 모션 카드는 파일이 없어
    클라이언트가 motionIndices 로 자리를 알려 주고, 서버가 paths 에 '' 를 넣어 순서를 지킨다.
    """
    import json as _json  # noqa: WPS433
    import threading  # noqa: WPS433
    import time  # noqa: WPS433
    import urllib.request  # noqa: WPS433
    import uuid  # noqa: WPS433

    import server as SRV  # noqa: WPS433

    video = os.path.join(MEDIA, "clip_landscape.mp4")
    print("\n[8] 엔진 /render (multipart) — 모션 카드 자리 표시")
    if not os.path.isfile(video):
        check("검증용 영상이 있다", False, video)
        return

    # (a) 순수 함수 — resolve_uploads 가 카드 자리를 '' 로 남긴다
    orig = SRV.cache_by_media_id
    try:
        SRV.cache_by_media_id = lambda mid: {"path": f"/tmp/{mid}.mp4"} if mid == "M1" else None
        paths, _bgm, _pips, _tracks = SRV.resolve_uploads(
            {"clips": [{"kind": "motion"}, {"mediaId": "M1"}, {"kind": "motion"}]}, {})
        check("resolve_uploads — 카드는 '', 미디어는 경로 (순서 유지)",
              paths == ["", "/tmp/M1.mp4", ""], str(paths))
    finally:
        SRV.cache_by_media_id = orig

    # (b) 실제 서버 — multipart 로 카드 + 영상 + 카드
    project = {
        "app": "shorts-editor", "version": 3, "aspect": "9:16",
        "output": {"width": 1080, "height": 1920, "fps": 30, "crf": 24, "preset": "veryfast"},
        "audio": {"volume": 1, "muted": False}, "bgm": {},
        "clips": [
            {"kind": "motion", "start": 0, "end": 2, "speed": 1, "muted": True,
             "motion": {"layout": "title", "title": "HTTP 카드", "anim": "fadeUp"},
             "transition": {"type": "none", "duration": 0.4}},
            {"kind": "video", "mediaId": "m1", "name": "clip_landscape.mp4", "start": 0, "end": 2,
             "sourceDuration": 10, "transition": {"type": "dissolve", "duration": 0.4}},
            {"kind": "motion", "start": 0, "end": 1.5, "speed": 1, "muted": True,
             "motion": {"layout": "color", "bgColor": "#221133", "pattern": "none"}},
        ],
        "tracks": [], "subtitles": [], "pips": [], "sfx": [],
    }
    boundary = "----xynx" + uuid.uuid4().hex
    parts: list[bytes] = []

    def field(name: str, value: str):
        parts.append((f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n"
                      f"{value}\r\n").encode("utf-8"))

    field("project", _json.dumps(project, ensure_ascii=False))
    field("name", "v63-server")
    field("clipCount", "3")
    field("motionIndices", "0,2")
    with open(video, "rb") as fh:
        blob = fh.read()
    parts.append((f"--{boundary}\r\nContent-Disposition: form-data; name=\"clip_1\"; "
                  f"filename=\"clip_landscape.mp4\"\r\nContent-Type: video/mp4\r\n\r\n").encode("utf-8"))
    parts.append(blob)
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)

    httpd = SRV.build_server("127.0.0.1", 0, auth_token="")
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        req = urllib.request.Request(base + "/render?async=1", data=body, method="POST",
                                     headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
        with urllib.request.urlopen(req, timeout=120) as res:
            job = _json.loads(res.read().decode("utf-8"))
        job_id = job.get("job") or job.get("id")
        check("multipart 렌더 작업 생성", bool(job_id), str(job)[:200])
        poll = str(job.get("poll") or f"/render?job={job_id}")
        result = {}
        for _ in range(200):
            with urllib.request.urlopen(base + poll, timeout=30) as res:
                result = _json.loads(res.read().decode("utf-8"))
            if result.get("status") in ("done", "error", "failed", "cancelled"):
                break
            time.sleep(0.5)
        check("렌더 완료", str(result.get("status") or result.get("state")) in ("done", "complete", "finished"),
              str(result)[:300])
        info = result.get("result") if isinstance(result.get("result"), dict) else {}
        check("길이 = 5.5초 (2 + 2 + 1.5, 전환 길이 불변)", abs(float(info.get("duration") or 0) - 5.5) < 0.1,
              str(info.get("duration")))
        check("카드 3클립 중 2개가 모션", info.get("clips") == 3 and info.get("transitions") == 1, str(info.get("clips")))
        out_path = str(info.get("out") or info.get("path") or "")
        check("결과 파일 존재", bool(out_path) and os.path.isfile(out_path), out_path)
        if out_path and os.path.isfile(out_path):
            frame = os.path.join(OUT_DIR, "v63-server-card.png")
            if grab(ffmpeg, out_path, 1.0, frame):
                img = pixels(frame)
                st = region_stat(img, (60, int(1920 * 0.42), 1020, int(1920 * 0.58)))
                check("multipart 렌더 결과에 카드 글자가 있다", st["bright"] > 0.02, f"밝은 픽셀 {st['bright']:.3f}")
    finally:
        httpd.shutdown()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--only", default="", help="constants | render")
    args = ap.parse_args()
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        print("ffmpeg 를 찾지 못했습니다 (PATH 또는 imageio-ffmpeg).")
        return 2
    print(f"ffmpeg: {ffmpeg}")
    try:
        if args.only in ("", "constants"):
            sec_constants()
        if args.only in ("", "render"):
            sec_render(ffmpeg, args.keep)
        if args.only in ("", "server"):
            sec_server(ffmpeg, args.keep)
    except Exception as exc:  # noqa: BLE001
        import traceback
        traceback.print_exc()
        check("검사 실행", False, str(exc)[:200])
    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    for f in FAIL:
        print("  ·", f)
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
