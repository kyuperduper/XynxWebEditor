#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v69 프록시 미디어 검증 — 실제 FFmpeg 와 엔진(local/server.py)으로 사본을 만들어 본다.

  · 크기 계산: 짧은 변 맞춤 · 짝수 · 회전 반영 · 이미 작으면 건너뜀
  · 사본: 해상도 · 0.5초 키프레임 · 오디오 · faststart · 캐시 재사용
  · 엔진 POST /preview/proxy: mp4 응답 · 크기 헤더 · 작은 원본은 skipped · 잘못된 요청 거부

사용:
  python3 tests/v69_proxy_check.py
"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))
import proxy  # noqa: E402
import render  # noqa: E402

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")


def ff() -> str:
    return shutil.which("ffmpeg") or ""


def probe_streams(path: str) -> dict:
    out = subprocess.run([shutil.which("ffprobe"), "-v", "error", "-print_format", "json",
                          "-show_streams", "-show_format", path], capture_output=True, text=True).stdout
    return json.loads(out or "{}")


def key_times(path: str) -> list[float]:
    out = subprocess.run([shutil.which("ffprobe"), "-v", "error", "-select_streams", "v:0",
                          "-skip_frame", "nokey", "-show_entries", "frame=pts_time", "-of", "csv=p=0", path],
                         capture_output=True, text=True).stdout
    return [float(x.strip(",")) for x in out.split() if x.strip(", ")]


def make_src(path: str, w: int, h: int, seconds: float = 3.0, audio: bool = True, rotate: int = 0) -> None:
    cmd = [ff(), "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=size={w}x{h}:rate=30:duration={seconds}"]
    if audio:
        cmd += ["-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}", "-c:a", "aac"]
    cmd += ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    if not rotate:
        subprocess.run(cmd + [path], check=True)
        return
    # 회전 표시(Display Matrix)만 붙인다 — 새 FFmpeg 는 -metadata rotate 를 무시한다
    raw = path + ".raw.mp4"
    subprocess.run(cmd + [raw], check=True)
    subprocess.run([ff(), "-v", "error", "-y", "-display_rotation", str(rotate), "-i", raw, "-c", "copy", path], check=True)
    os.remove(raw)


def check_sizes() -> None:
    print("▶ 크기 계산")
    check("1920×1080 → 960×540", proxy.proxy_size(1920, 1080, 540) == (960, 540), str(proxy.proxy_size(1920, 1080, 540)))
    check("3840×2160 세로 회전 → 540×960", proxy.proxy_size(3840, 2160, 540, 90) == (540, 960))
    check("1080×1920 360 → 360×640", proxy.proxy_size(1080, 1920, 360) == (360, 640))
    check("홀수 비율도 짝수", all(v % 2 == 0 for v in proxy.proxy_size(1438, 1080, 540)))
    check("이미 작으면 None", proxy.proxy_size(960, 540, 540) is None)
    check("모르는 높이는 540", proxy.proxy_size(1920, 1080, 999) == (960, 540))


def check_make(tmp: str) -> None:
    print("▶ 사본 만들기 (FFmpeg)")
    src = os.path.join(tmp, "src.mp4")
    make_src(src, 1280, 720)
    meta = render.probe_media(src, ff())
    cache = os.path.join(tmp, "cache")
    t0 = time.time()
    res = proxy.make_proxy(src, cache, ff(), meta, 360)
    took = time.time() - t0
    info = probe_streams(res["path"])
    v = next(s for s in info["streams"] if s["codec_type"] == "video")
    a = [s for s in info["streams"] if s["codec_type"] == "audio"]
    check("해상도 640×360", (v["width"], v["height"]) == (640, 360), f"{v['width']}×{v['height']}")
    check("H.264 · yuv420p", v["codec_name"] == "h264" and v["pix_fmt"] == "yuv420p")
    check("오디오 AAC 유지", len(a) == 1 and a[0]["codec_name"] == "aac")
    dur = float(info["format"]["duration"])
    check("길이 유지", abs(dur - 3.0) < 0.1, f"{dur:.2f}s")
    ks = key_times(res["path"])
    gaps = [b - a for a, b in zip(ks, ks[1:])]
    check("키프레임 0.5초 간격", ks and max(gaps or [0]) <= 0.51, f"{len(ks)}개, 최대 {max(gaps or [0]):.2f}s")
    with open(res["path"], "rb") as fh:
        head = fh.read(64 * 1024)
    check("faststart (moov 가 mdat 앞)", head.find(b"moov") >= 0 and (head.find(b"mdat") < 0 or head.find(b"moov") < head.find(b"mdat")))
    again = proxy.make_proxy(src, cache, ff(), meta, 360)
    check("두 번째는 캐시", again.get("cached") is True and again["path"] == res["path"], f"처음 {took:.2f}s")
    check("다른 높이는 다른 파일", proxy.make_proxy(src, cache, ff(), meta, 540)["path"] != res["path"])

    rot = os.path.join(tmp, "rot.mp4")
    make_src(rot, 1280, 720, 1.0, audio=False, rotate=90)
    rmeta = render.probe_media(rot, ff())
    rres = proxy.make_proxy(rot, cache, ff(), rmeta, 360)
    rv = next(s for s in probe_streams(rres["path"])["streams"] if s["codec_type"] == "video")
    check("회전 원본은 세로 사본 (오디오 없어도 됨)", (rv["width"], rv["height"]) == (360, 640),
          f"{rv['width']}×{rv['height']} (rotation {rmeta.get('rotation')})")
    small = os.path.join(tmp, "small.mp4")
    make_src(small, 320, 240, 1.0, audio=False)
    check("작은 원본은 건너뜀", proxy.make_proxy(small, cache, ff(), render.probe_media(small, ff()), 360).get("skipped") is True)


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def post(url: str, body: bytes, ctype: str = "application/json"):
    req = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": ctype})
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            return res.status, dict(res.headers), res.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read()


def check_server(tmp: str) -> None:
    print("▶ 엔진 POST /preview/proxy")
    src = os.path.join(tmp, "engine_src.mp4")
    make_src(src, 1280, 720, 2.0)
    small = os.path.join(tmp, "engine_small.mp4")
    make_src(small, 320, 240, 1.0, audio=False)
    port = free_port()
    env = dict(os.environ, XYNX_MEDIA_ROOT=tmp)
    proc = subprocess.Popen([sys.executable, os.path.join(ROOT, "local", "server.py"), "--port", str(port),
                             "--cache-dir", os.path.join(tmp, "engine_cache")],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    base = f"http://127.0.0.1:{port}"
    try:
        for _ in range(100):
            try:
                with urllib.request.urlopen(base + "/health", timeout=1) as r:
                    health = json.loads(r.read())
                    break
            except Exception:  # noqa: BLE001
                time.sleep(0.1)
        else:
            check("엔진 시작", False)
            return
        check("health 에 proxy 기능", (health.get("features") or {}).get("proxy", {}).get("endpoint") == "/preview/proxy")
        st, hd, body = post(base + "/preview/proxy", json.dumps({"path": src, "height": 360}).encode())
        out = os.path.join(tmp, "got.mp4")
        with open(out, "wb") as fh:
            fh.write(body)
        ok = st == 200 and hd.get("Content-Type", "").startswith("video/mp4")
        check("mp4 응답", ok, f"HTTP {st} {hd.get('Content-Type')}")
        if ok:
            v = next(s for s in probe_streams(out)["streams"] if s["codec_type"] == "video")
            check("응답 사본 640×360 · 헤더 일치", (v["width"], v["height"]) == (640, 360)
                  and hd.get("X-Proxy-Width") == "640" and hd.get("X-Proxy-Height") == "360")
        st2, hd2, _ = post(base + "/preview/proxy", json.dumps({"path": src, "height": 360}).encode())
        check("두 번째 요청은 캐시", st2 == 200 and hd2.get("X-Proxy-Cached") == "1")
        st3, _, b3 = post(base + "/preview/proxy", json.dumps({"path": small}).encode())
        j3 = json.loads(b3 or b"{}")
        check("작은 원본은 skipped JSON", st3 == 200 and j3.get("skipped") is True, str(j3))
        st4, _, _ = post(base + "/preview/proxy", b"--x--", "multipart/form-data; boundary=x")
        check("JSON 이 아니면 415", st4 == 415)
        st5, _, _ = post(base + "/preview/proxy", json.dumps({"mediaId": "없음"}).encode())
        check("모르는 mediaId 는 400", st5 == 400)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def main() -> int:
    if not ff() or not shutil.which("ffprobe"):
        print("ffmpeg/ffprobe 가 없어 건너뜁니다.")
        return 0
    tmp = tempfile.mkdtemp(prefix="xynx_proxy_check_")
    try:
        check_sizes()
        check_make(tmp)
        check_server(tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n결과: {len(PASS)}/{len(PASS) + len(FAIL)} 통과")
    return 0 if not FAIL else 1


if __name__ == "__main__":
    sys.exit(main())
