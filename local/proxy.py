"""proxy.py — 프리뷰용 저해상 사본(프록시) 만들기 (v69)

4K·고비트레이트 원본은 브라우저 프리뷰에서 디코딩이 무겁다. 엔진이 짧은 변 기준
360/540/720px 의 H.264 사본을 만들어 주면, 편집기는 프리뷰에만 사본을 쓰고
렌더(FFmpeg)는 언제나 원본을 쓴다.

· 시크가 잦으므로 키프레임 간격을 짧게(0.5초) 둔다.
· HDR/10bit 원본은 렌더와 같은 SDR 체인으로 바꿔 프리뷰 색이 결과와 같게 한다.
· 결과는 (원본 경로·크기·수정 시각·목표 높이) 로 이름 지은 캐시 파일에 두고 다시 쓴다.
"""
from __future__ import annotations

import hashlib
import os
import subprocess

PROXY_HEIGHTS = (360, 540, 720)
DEFAULT_HEIGHT = 540


def proxy_size(width: int, height: int, target: int = DEFAULT_HEIGHT, rotation: int = 0) -> tuple[int, int] | None:
    """화면에 보이는 방향(회전 반영) 기준으로 짧은 변을 target 에 맞춘 짝수 크기.
    원본이 이미 target 이하이면 None (사본이 필요 없다)."""
    w, h = int(width or 0), int(height or 0)
    if w <= 0 or h <= 0:
        return None
    if int(rotation or 0) % 180:
        w, h = h, w
    t = int(target if target in PROXY_HEIGHTS else DEFAULT_HEIGHT)
    short = min(w, h)
    if short <= t:
        return None
    k = t / float(short)

    def even(v: float) -> int:
        return max(2, int(round(v / 2.0)) * 2)

    return (even(w * k), even(h * k)) if w != h else (even(t), even(t))


def proxy_args(ffmpeg: str, src: str, out: str, size: tuple[int, int], fps: float = 30.0,
               sdr: str = "") -> list[str]:
    """FFmpeg 명령. 오디오는 있으면 AAC 96k 스테레오로, 없으면 생략(0:a:0?)."""
    w, h = size
    gop = max(6, int(round((fps or 30.0) * 0.5)))
    vf = []
    if sdr:
        vf.append(sdr)
    vf += [f"scale={w}:{h}:flags=bilinear", "setsar=1", "format=yuv420p"]
    return [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", src,
        "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", ",".join(vf),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "27",
        "-g", str(gop), "-keyint_min", str(gop), "-sc_threshold", "0", "-bf", "0",
        "-c:a", "aac", "-b:a", "96k", "-ac", "2",
        "-movflags", "+faststart", out,
    ]


def cache_name(src: str, target: int) -> str:
    st = os.stat(src)
    key = f"{os.path.realpath(src)}|{st.st_size}|{int(st.st_mtime)}|{int(target)}"
    return "proxy_" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:24] + f"_{int(target)}.mp4"


def make_proxy(src: str, cache_dir: str, ffmpeg: str, meta: dict, target: int = DEFAULT_HEIGHT,
               sdr: str = "", timeout: float = 3600) -> dict:
    """프록시를 만들거나 캐시에서 찾는다.
    반환: {"skipped": True} (원본이 이미 작다) 또는 {"path", "width", "height", "cached"}"""
    size = proxy_size(meta.get("width"), meta.get("height"), target, meta.get("rotation") or 0)
    if not size:
        return {"skipped": True, "width": int(meta.get("width") or 0), "height": int(meta.get("height") or 0)}
    os.makedirs(cache_dir, exist_ok=True)
    out = os.path.join(cache_dir, cache_name(src, target))
    if os.path.isfile(out) and os.path.getsize(out) > 0:
        return {"path": out, "width": size[0], "height": size[1], "cached": True}
    tmp = out + ".part.mp4"
    cmd = proxy_args(ffmpeg, src, tmp, size, float(meta.get("fps") or 30.0), sdr)
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        _rm(tmp)
        raise RuntimeError("프록시를 만드는 데 시간이 너무 걸렸습니다.") from exc
    if proc.returncode != 0 or not os.path.isfile(tmp):
        _rm(tmp)
        tail = (proc.stderr or "").strip().splitlines()[-3:]
        raise RuntimeError("프록시를 만들지 못했습니다: " + (" / ".join(tail) or f"코드 {proc.returncode}"))
    os.replace(tmp, out)
    return {"path": out, "width": size[0], "height": size[1], "cached": False}


def _rm(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass
