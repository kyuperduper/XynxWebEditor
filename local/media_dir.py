#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""XynxWebEditor — 지정 미디어 폴더(허용 목록) 조회

`local/server.py --media-dir <PATH>` 또는 `XYNX_MEDIA_DIR` 로 폴더 하나를 열고,
그 안의 영상·사진·오디오만 상대 경로로 다룬다. 원격(MCP·HTTP)에서 들어온 경로가
이 폴더 밖으로 나가지 못하게 하는 것이 이 모듈의 역할이다.

막는 것
  · `../` 로 위로 올라가기, 절대 경로(`/etc/passwd`, `C:\\Windows\\…`)
  · 폴더 안의 심볼릭 링크가 바깥을 가리키는 경우 (realpath 로 확인)
  · 허용 확장자가 아닌 파일(.json·.env 같은 문서/설정)
  · 숨김 폴더(.ssh·.git…)와 자격 증명 폴더

여는 것
  · VIDEO / AUDIO / IMAGE 확장자만, 폴더 안쪽 상대 경로
"""

from __future__ import annotations

import os
import re

# 확장자 → 종류 (편집기에 넣을 수 있는 것만)
KIND_BY_EXT: dict[str, str] = {}


def _add(kind: str, exts: str) -> None:
    for ext in exts.split():
        KIND_BY_EXT["." + ext] = kind


_add("video", "mp4 mov webm mkv m4v avi mpg mpeg ts m2ts 3gp ogv")
_add("audio", "m4a mp3 wav aac flac ogg oga opus wma aiff aif m4b caf")
_add("image", "png jpg jpeg webp gif bmp avif heic heif tif tiff")

MEDIA_EXTENSIONS = tuple(sorted(KIND_BY_EXT))
KINDS = ("video", "audio", "image")

# 폴더 안이라도 열지 않는 이름 — 자격 증명·설정·저장소 내부
DENIED_NAMES = {".ssh", ".aws", ".gnupg", ".kube", ".docker", ".password-store",
                ".config", ".gnome", ".mozilla", ".git", ".env", "id_rsa", "id_ed25519",
                ".netrc", ".npmrc", ".pypirc"}
DENIED_SUFFIXES = (".pem", ".key", ".p12", ".pfx", ".keystore", ".kdbx")

MAX_LIST_LIMIT = 500
DEFAULT_LIST_LIMIT = 200
MAX_SCAN_ENTRIES = 20000
MAX_DEPTH = 8


class MediaDirError(Exception):
    """미디어 폴더 오류 — HTTP 상태 코드를 함께 들고 다닌다 (400/403/404/415)."""

    def __init__(self, message: str, status: int = 400, code: str = "media_dir"):
        super().__init__(message)
        self.status = status
        self.code = code

    def as_dict(self) -> dict:
        return {"ok": False, "error": str(self), "code": self.code}


# ---------------------------------------------------------------------------
# 폴더 루트
# ---------------------------------------------------------------------------

def media_root(explicit: str | None = None, env=None) -> str:
    """허용 미디어 폴더의 실제 경로. 지정이 없으면 MediaDirError."""
    env = os.environ if env is None else env
    raw = str(explicit or env.get("XYNX_MEDIA_DIR") or "").strip()
    if not raw:
        raise MediaDirError(
            "미디어 폴더가 지정되지 않았습니다 — 서버를 --media-dir <폴더> 로 실행하거나 "
            "XYNX_MEDIA_DIR 환경변수를 설정하세요.", 400, "media_dir_unset")
    full = os.path.realpath(os.path.abspath(os.path.expanduser(raw)))
    if not os.path.isdir(full):
        raise MediaDirError(f"미디어 폴더를 찾을 수 없습니다: {raw}", 404, "media_dir_missing")
    return full


def kind_of(name: str) -> str:
    ext = os.path.splitext(str(name or ""))[1].lower()
    return KIND_BY_EXT.get(ext, "")


def _denied(name: str) -> bool:
    low = str(name or "").strip().lower()
    if low in DENIED_NAMES or low.startswith("."):
        return True
    return low.endswith(DENIED_SUFFIXES)


def inside(root: str, path: str) -> bool:
    root = os.path.realpath(root)
    real = os.path.realpath(path)
    return real == root or real.startswith(root.rstrip(os.sep) + os.sep)


def normalize_rel(raw: str) -> str:
    """상대 경로 문자열 검사 — 절대 경로·`..`·NUL 은 MediaDirError."""
    text = str(raw or "").strip()
    if not text:
        return ""
    if "\x00" in text:
        raise MediaDirError("경로에 사용할 수 없는 문자( NUL )가 있습니다.", 400, "bad_path")
    text = text.replace("\\", "/")
    if text.startswith("/") or re.match(r"^[A-Za-z]:", text):
        raise MediaDirError("절대 경로는 열 수 없습니다 — 미디어 폴더 안의 상대 경로로 지정하세요.",
                            403, "absolute_path")
    if text.startswith("~"):
        raise MediaDirError("홈(~) 경로는 열 수 없습니다 — 미디어 폴더 안의 상대 경로로 지정하세요.",
                            403, "absolute_path")
    parts = [p for p in text.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise MediaDirError("상위 폴더(..)로는 나갈 수 없습니다.", 403, "path_traversal")
    parts = [p for p in parts if not _denied(p)]
    if parts != [p for p in text.split("/") if p not in ("", ".")]:
        raise MediaDirError("숨김·자격 증명 폴더는 열 수 없습니다.", 403, "denied_path")
    return "/".join(parts)


def resolve(root: str, rel: str, must_exist: bool = True) -> tuple[str, str, str]:
    """상대 경로 → (실제 절대 경로, 종류 video/audio/image, 정규화된 상대 경로)."""
    clean = normalize_rel(rel)
    if not clean:
        raise MediaDirError("path(미디어 폴더 안의 상대 경로)가 필요합니다.", 400, "path_required")
    candidate = os.path.join(root, *clean.split("/"))
    real = os.path.realpath(candidate)
    if not inside(root, real):
        raise MediaDirError("미디어 폴더 밖의 경로입니다 (심볼릭 링크 포함).", 403, "outside_media_dir")
    if must_exist and not os.path.isfile(real):
        raise MediaDirError(f"파일을 찾을 수 없습니다: {clean}", 404, "not_found")
    kind = kind_of(clean)
    if not kind:
        allowed = " ".join(MEDIA_EXTENSIONS[:8]) + " …"
        raise MediaDirError(
            f"지원하지 않는 파일 형식입니다: {os.path.splitext(clean)[1] or clean} (허용: {allowed})",
            415, "unsupported_extension")
    return real, kind, clean


def entry(root: str, clean: str, full: str, kind: str, with_probe: bool = False) -> dict:
    try:
        st = os.stat(full)
    except OSError as exc:
        raise MediaDirError(f"파일 정보를 읽지 못했습니다: {clean} ({exc})", 500, "stat_failed") from exc
    item = {
        "path": clean,
        "name": os.path.basename(clean),
        "dir": os.path.dirname(clean),
        "kind": kind,
        "ext": os.path.splitext(clean)[1].lower(),
        "size": int(st.st_size),
        "mtime": round(float(st.st_mtime), 3),
    }
    if with_probe:
        item["absolutePath"] = full
    return item


# ---------------------------------------------------------------------------
# 목록
# ---------------------------------------------------------------------------

def list_media(root: str, sub: str = "", q: str = "", kind: str = "",
               limit: int = DEFAULT_LIST_LIMIT, recursive: bool = True) -> dict:
    """미디어 폴더 목록 — 상대 경로·종류·크기·수정 시각."""
    clean_sub = normalize_rel(sub)
    base = os.path.join(root, *clean_sub.split("/")) if clean_sub else root
    base_real = os.path.realpath(base)
    if not inside(root, base_real):
        raise MediaDirError("미디어 폴더 밖의 경로입니다.", 403, "outside_media_dir")
    if not os.path.isdir(base_real):
        raise MediaDirError(f"폴더를 찾을 수 없습니다: {clean_sub or '.'}", 404, "not_found")

    kind = str(kind or "").strip().lower()
    if kind and kind not in KINDS:
        raise MediaDirError(f"kind 는 {', '.join(KINDS)} 중 하나여야 합니다 (받은 값: {kind!r}).",
                            400, "bad_kind")
    needle = str(q or "").strip().lower()
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = DEFAULT_LIST_LIMIT
    limit = max(1, min(MAX_LIST_LIMIT, limit))

    items: list[dict] = []
    dirs: list[str] = []
    scanned = 0
    truncated = False

    def walk(directory: str, rel_dir: str, depth: int) -> None:
        nonlocal scanned, truncated
        if truncated or depth > MAX_DEPTH:
            return
        try:
            entries = sorted(os.scandir(directory), key=lambda e: e.name.lower())
        except OSError:
            return
        for ent in entries:
            scanned += 1
            if scanned > MAX_SCAN_ENTRIES:
                truncated = True
                return
            name = ent.name
            if _denied(name):
                continue
            rel = f"{rel_dir}/{name}" if rel_dir else name
            try:
                is_dir = ent.is_dir(follow_symlinks=False)
                is_link = ent.is_symlink()
            except OSError:
                continue
            if is_link:
                # 폴더 밖을 가리키는 링크는 목록에도 넣지 않는다
                real = os.path.realpath(ent.path)
                if not inside(root, real):
                    continue
                is_dir = os.path.isdir(real)
            if is_dir:
                if recursive:
                    dirs.append(rel)
                    walk(os.path.join(directory, name), rel, depth + 1)
                else:
                    dirs.append(rel)
                continue
            file_kind = kind_of(name)
            if not file_kind:
                continue
            if kind and file_kind != kind:
                continue
            if needle and needle not in rel.lower():
                continue
            try:
                items.append(entry(root, rel, ent.path, file_kind))
            except MediaDirError:
                continue

    walk(base_real, clean_sub, 0)
    items.sort(key=lambda it: (-it["mtime"], it["path"]))
    total = len(items)
    shown = items[:limit]
    counts = {k: sum(1 for it in items if it["kind"] == k) for k in KINDS}
    return {
        "ok": True,
        "root": root,
        "dir": clean_sub,
        "recursive": bool(recursive),
        "query": needle,
        "count": len(shown),
        "total": total,
        "truncated": bool(truncated or total > len(shown)),
        "counts": counts,
        "dirs": dirs[:MAX_LIST_LIMIT],
        "items": shown,
        "extensions": list(MEDIA_EXTENSIONS),
    }


def describe(root: str) -> dict:
    """폴더 요약 — /health 가 자주 불리므로 최상위 폴더만 가볍게 센다."""
    try:
        listing = list_media(root, limit=1, recursive=False)
        return {"enabled": True, "name": os.path.basename(root),
                "topLevelCounts": listing["counts"], "subdirs": len(listing["dirs"])}
    except MediaDirError as exc:
        return {"enabled": True, "name": os.path.basename(root), "error": str(exc)}
