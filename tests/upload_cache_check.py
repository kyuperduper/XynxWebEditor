#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""업로드 조각 조립·캐시 상한 회귀 검증 (M1) — local/server.py

  · 정상 업로드는 sha256 키와 내용이 맞으면 조립된다
  · 내용 해시가 키와 다르면 400, 조각을 지워 다음 업로드가 처음부터 받는다
  · 크기가 다르면 400, 조각을 지운다
  · 조각 수(조각 크기)가 다른 업로드는 서로 다른 조각 폴더를 쓴다
  · 오래된 미완성 조각은 지워진다
  · 완성본 합계가 상한을 넘으면 오래 안 쓴 것부터 지운다 (막 쓴 것은 남긴다)

사용:
  python3 tests/upload_cache_check.py
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "local"))

import server as SRV  # noqa: E402

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def send_chunk(base: str, key: str, index: int, total: int, size: int, body: bytes, name="clip.mp4"):
    req = urllib.request.Request(base + "/upload/chunk", data=body, method="POST", headers={
        "Content-Type": "application/octet-stream", "X-Upload-Key": key, "X-Upload-Name": name,
        "X-Upload-Index": str(index), "X-Upload-Total": str(total), "X-Upload-Size": str(size)})
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read() or b"{}")


def upload(base: str, key: str, data: bytes, chunk: int):
    total = max(1, (len(data) + chunk - 1) // chunk)
    last = (0, {})
    for i in range(total):
        last = send_chunk(base, key, i, total, len(data), data[i * chunk:(i + 1) * chunk])
        if last[0] != 200:
            return last
    return last


def parts_dirs() -> list[str]:
    return os.listdir(os.path.join(SRV.STATE["cacheDir"], "parts"))


def main() -> int:
    print("=" * 72)
    print("업로드 조각 조립·캐시 상한 검증")
    print("=" * 72)
    cache = tempfile.mkdtemp(prefix="xynx_upload_cache_")
    httpd = SRV.build_server("127.0.0.1", 0, cache_dir=cache)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        data = os.urandom(300_000)
        good_key = "sha256:" + hashlib.sha256(data).hexdigest()

        print("\n· 정상 업로드")
        st, body = upload(base, good_key, data, 100_000)
        check("sha256 키와 내용이 맞으면 조립", st == 200 and body.get("done") and body.get("mediaId"), str(body))
        entry = SRV.cache_lookup(good_key)
        ok = bool(entry) and open(entry["path"], "rb").read() == data
        check("조립된 파일 내용이 원본과 같음", ok)
        check("조립 뒤 조각 폴더가 남지 않음", parts_dirs() == [], str(parts_dirs()))

        print("\n· 내용 해시가 키와 다를 때")
        bad_key = "sha256:" + "0" * 64
        st, body = upload(base, bad_key, data, 100_000)
        check("마지막 조각에서 400", st == 400 and "해시" in (body.get("error") or ""), f"{st} {body}")
        check("캐시에 등록되지 않음", SRV.cache_lookup(bad_key) is None)
        check("틀린 조각을 지움", parts_dirs() == [], str(parts_dirs()))

        print("\n· 크기가 다를 때")
        other = os.urandom(250_000)
        key3 = "sha256:" + hashlib.sha256(other).hexdigest()
        total = 3
        st = 200
        body = {}
        for i in range(total):   # 실제 250000 바이트인데 260000 이라고 보낸다
            st, body = send_chunk(base, key3, i, total, 260_000, other[i * 100_000:(i + 1) * 100_000])
        check("크기 불일치 → 400", st == 400 and "크기" in (body.get("error") or ""), f"{st} {body}")
        check("크기 불일치 조각을 지움", parts_dirs() == [], str(parts_dirs()))

        print("\n· 조각 크기가 다른 업로드는 섞이지 않음")
        key4 = "sha256:" + hashlib.sha256(other).hexdigest()
        send_chunk(base, key4, 0, 3, len(other), other[:100_000])            # 100KB 조각 3개 중 0번
        st, body = send_chunk(base, key4, 0, 2, len(other), other[:125_000])  # 125KB 조각 2개 중 0번
        check("조각 수가 다르면 다른 폴더", len(parts_dirs()) == 2 and st == 200 and not body.get("done"),
              str(parts_dirs()))
        st, body = send_chunk(base, key4, 1, 2, len(other), other[125_000:])
        entry = SRV.cache_lookup(key4)
        check("두 번째 업로드가 제 조각만으로 조립", st == 200 and body.get("done")
              and open(entry["path"], "rb").read() == other, f"{st} {body}")
        req = urllib.request.Request(base + f"/upload/check?key=x&size=300000&chunk=100000")
        with urllib.request.urlopen(req, timeout=10) as res:
            info = json.loads(res.read())
        check("/upload/check 는 조각 정보를 그대로 돌려줌", info.get("total") == 3 and info.get("haveParts") == [],
              str(info))

        print("\n· 오래된 미완성 조각 정리")
        left = [d for d in parts_dirs()]
        check("남은 미완성 조각 폴더 1개", len(left) == 1, str(left))
        removed = SRV.sweep_stale_parts(now=time.time() + SRV.PART_MAX_AGE_SEC + 60, force=True)
        check("하루 넘게 방치된 조각을 지움", removed == 1 and parts_dirs() == [], f"removed {removed}")
        send_chunk(base, "sha256:" + "1" * 64, 0, 3, 300_000, data[:100_000])
        removed = SRV.sweep_stale_parts(force=True)
        check("새 조각은 남김", removed == 0 and len(parts_dirs()) == 1, f"removed {removed}")

        print("\n· 캐시 상한")
        old_cap = SRV.CACHE_MAX_BYTES
        try:
            now = time.time()
            with SRV.CACHE_LOCK:
                SRV.CACHE_INDEX[good_key]["used"] = now - 7200   # 오래 안 씀
                SRV.CACHE_INDEX[key4]["used"] = now               # 방금 씀
            SRV.CACHE_MAX_BYTES = 400_000
            good_path = SRV.CACHE_INDEX[good_key]["path"]
            removed = SRV.enforce_cache_limit(now=now)
            check("상한을 넘으면 오래 안 쓴 것부터 지움", removed == 1 and SRV.cache_lookup(good_key) is None
                  and not os.path.exists(good_path), f"removed {removed}")
            check("방금 쓴 미디어는 남김", SRV.cache_lookup(key4) is not None)
            SRV.CACHE_MAX_BYTES = 10
            removed = SRV.enforce_cache_limit(now=now)
            check("상한을 넘어도 막 쓴 미디어는 지우지 않음", removed == 0 and SRV.cache_lookup(key4) is not None)
            mid = SRV.CACHE_INDEX[key4]["mediaId"]
            with SRV.CACHE_LOCK:
                SRV.CACHE_INDEX[key4]["used"] = now - 7200
            SRV.cache_by_media_id(mid)
            check("렌더에서 쓰면 사용 시각이 갱신됨", SRV.CACHE_INDEX[key4]["used"] > now - 60)
        finally:
            SRV.CACHE_MAX_BYTES = old_cap
    finally:
        httpd.shutdown()
        shutil.rmtree(cache, ignore_errors=True)

    print()
    print(f"결과: {len(PASS)} 통과 / {len(FAIL)} 실패")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
