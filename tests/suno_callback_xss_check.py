#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Suno 로그인 콜백 페이지 스크립트 삽입(H1) 회귀 검증 — 로컬 엔진(local/server.py)

  · URL 의 error_description 이 </script> 로 스크립트를 닫고 새 스크립트를 넣지 못한다
  · 응답에 nonce CSP 가 붙고, 페이지 스크립트의 nonce 와 같다
  · 긴 오류 문구는 잘린다

사용:
  python3 tests/suno_callback_xss_check.py
"""
from __future__ import annotations

import os
import re
import sys
import threading
import urllib.parse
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


def fetch(base: str, query: str):
    with urllib.request.urlopen(base + "/suno/auth/callback?" + query, timeout=20) as res:
        return dict(res.headers), res.read().decode("utf-8")


def main() -> int:
    print("=" * 72)
    print("Suno 콜백 페이지 스크립트 삽입 검증 (엔진)")
    print("=" * 72)
    check("script_json 이 < > & U+2028 을 이스케이프",
          SRV.script_json({"m": "</script>&\u2028"}) == '{"m": "\\u003c/script\\u003e\\u0026\\u2028"}',
          SRV.script_json({"m": "</script>&\u2028"}))

    httpd = SRV.build_server("127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        attack = "</script><script>alert(document.domain)</script>"
        headers, html = fetch(base, "error=x&error_description=" + urllib.parse.quote(attack))
        check("스크립트 태그는 페이지 자신의 것 하나뿐", html.count("<script") == 1, str(html.count("<script")))
        check("삽입된 스크립트 없음", "<script>alert" not in html)
        check("본문은 HTML 이스케이프", "&lt;/script&gt;" in html)

        csp = headers.get("Content-Security-Policy") or ""
        m = re.search(r"'nonce-([A-Za-z0-9]+)'", csp)
        check("CSP nonce", bool(m) and "default-src 'none'" in csp, csp)
        check("스크립트 nonce 일치", bool(m) and f'<script nonce="{m.group(1)}">' in html)
        check("nosniff", headers.get("X-Content-Type-Options") == "nosniff")

        _h, html = fetch(base, "error=x&error_description=" + "A" * 5000)
        check("긴 오류 문구 자름", "A" * 400 not in html and ("A" * 300 + "…") in html)
    finally:
        httpd.shutdown()

    print()
    print(f"결과: {len(PASS)} 통과 / {len(FAIL)} 실패")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
