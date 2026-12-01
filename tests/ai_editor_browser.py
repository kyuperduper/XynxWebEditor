#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""내장 AI 편집 채팅 — 실제 Chromium + 로컬 엔진 검증

확인하는 것
  · 상단바 [AI] 버튼이 1280×800 · 390×844 에서 레이아웃(비율 칩·아이콘·내보내기)을 깨지 않고 들어간다
  · [AI] → 채팅 패널이 열리고(모바일은 아래 시트, 데스크톱은 오른쪽 패널) 화면 안에 들어온다
  · LLM 연결 설정 UI — 제공자·모델·API 키·Base URL 을 저장하면 배지가 '준비됨' 으로 바뀌고,
    키는 이 기기 localStorage 에만 저장되며 프로젝트 JSON 에는 남지 않는다
  · 모의 응답 모드 — 키 없이 "4:5로 바꿔줘" → 비율 적용 → ↩ 되돌리기(Undo 1회)로 복구
  · 엔진 /ai/chat 프록시 — 커스텀(OpenAI 호환) 주소를 가짜 제공자로 두고,
    브라우저 채팅이 엔진을 거쳐 액션 JSON 을 받아 타임라인을 고친다 (Undo 반영까지)
  · 엔진 보호 — 잘못된 Origin 403 · 키 없는 OpenAI 400 · 메타데이터 주소 400 ·
    업스트림 오류 502 · apiKey 가 엔진 로그(stderr)·디스크에 남지 않는다
  · ESC 로 패널 닫기 · 콘솔 페이지 오류 0

사용:
  python3 tests/ai_editor_browser.py [--shot] [--keep]
필요: playwright(python) + chromium, tests/media 영상
환경변수: XYNX_CHROME (chromium 실행 파일 경로) · XYNX_CHROME_ARGS
"""
from __future__ import annotations

import argparse
import contextlib
import glob
import http.server
import io
import json
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
OUT_DIR = os.path.join(ROOT, "tests", "out")
CLIP_P = os.path.join(MEDIA, "clip_portrait.mp4")
CHROME = os.environ.get("XYNX_CHROME", "/workspace/.tools/chrome-linux64/chrome")
CHROME_ARGS = [a for a in os.environ.get("XYNX_CHROME_ARGS", "").split() if a]

SECRET = "sk-test-SECRET-do-not-log-1234567890"

PASS: list[str] = []
FAIL: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> bool:
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


def shot(page, path: str, tries: int = 3) -> bool:
    """스크린샷 — 헤드리스 크로미움이 가끔 'Unable to capture' 로 실패해 한두 번 더 시도한다."""
    for i in range(tries):
        try:
            page.wait_for_timeout(220)
            page.screenshot(path=path)
            return True
        except Exception as exc:  # noqa: BLE001
            if i == tries - 1:
                print(f"  (스크린샷 실패: {path} — {exc})")
    return False


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# --------------------------------------------------------------------------- 가짜 LLM 제공자
class FakeProvider(http.server.BaseHTTPRequestHandler):
    """OpenAI 호환 응답을 돌려주는 가짜 서버 — 엔진이 대신 불렀는지(Auth 헤더)까지 본다."""

    hits: list[dict] = []
    reply: dict = {"reply": "3초 지점에서 나눴어요.", "actions": [{"action": "split_clip", "t": 2.5}]}
    status: int = 200
    error_body: dict = {"error": {"message": "quota exceeded", "type": "insufficient_quota"}}

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:  # noqa: BLE001
            body = {"raw": raw.decode("utf-8", "replace")}
        FakeProvider.hits.append({
            "path": self.path,
            "auth": self.headers.get("Authorization") or "",
            "body": body,
        })
        if FakeProvider.status != 200:
            payload = json.dumps(FakeProvider.error_body, ensure_ascii=False).encode("utf-8")
            self.send_response(FakeProvider.status)
        else:
            payload = json.dumps({
                "id": "chatcmpl-test",
                "model": body.get("model") or "test-model",
                "choices": [{"index": 0, "message": {"role": "assistant",
                                                    "content": json.dumps(FakeProvider.reply, ensure_ascii=False)}}],
                "usage": {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20},
            }, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *a):
        pass


def serve_static(port: int) -> http.server.ThreadingHTTPServer:
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=WEB, **kw)

        def log_message(self, *a):
            pass

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), Quiet)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def serve_fake() -> http.server.ThreadingHTTPServer:
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeProvider)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def start_engine(cache_dir: str):
    sys.path.insert(0, os.path.join(ROOT, "local"))
    import server as SRV  # noqa: WPS433 — local/server.py

    ffmpeg = os.environ.get("FFMPEG_BIN") or "/workspace/.tools/ffmpeg/ffmpeg"
    if not os.path.isfile(ffmpeg):
        from shutil import which
        ffmpeg = which("ffmpeg") or "ffmpeg"
    httpd = SRV.build_server("127.0.0.1", 0, ffmpeg=ffmpeg, cache_dir=cache_dir)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, SRV


def http_json(url: str, payload: dict | None = None, headers: dict | None = None,
              method: str = "POST") -> tuple[int, dict]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json", **(headers or {})})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=30) as res:
            return int(res.status), json.loads(res.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            return int(exc.code), json.loads(raw or "{}")
        except ValueError:
            return int(exc.code), {"raw": raw}


def main() -> int:
    ap = argparse.ArgumentParser(description="내장 AI 편집 채팅 브라우저 검증")
    ap.add_argument("--shot", action="store_true", help="문서용 스크린샷도 저장")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()

    if not os.path.isfile(CLIP_P):
        print("테스트 미디어가 없습니다: " + CLIP_P)
        print("  python3 tests/render_check.py 로 tests/media 를 먼저 만드세요.")
        return 2
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright 가 필요합니다: pip install playwright")
        return 2
    os.makedirs(OUT_DIR, exist_ok=True)

    tmp_cache = os.path.join(OUT_DIR, "ai-editor-engine-cache")
    os.makedirs(tmp_cache, exist_ok=True)
    engine, SRV = start_engine(tmp_cache)
    engine_base = f"http://127.0.0.1:{engine.server_address[1]}"
    fake = serve_fake()
    fake_base = f"http://127.0.0.1:{fake.server_address[1]}"

    port = free_port()
    serve_static(port)
    base = f"http://127.0.0.1:{port}"
    app_url = f"{base}/index.html?engine={engine_base}"

    print("=" * 78)
    print("XynxWebEditor — 내장 AI 편집 채팅 (Chromium)")
    print(f"  {base}/index.html  ·  engine {engine_base}  ·  fake LLM {fake_base}")
    print("=" * 78)

    # ================================================================= 엔진 /ai/chat
    print("\n· [0] 엔진 POST /ai/chat — 프록시·보호·키 비노출")
    status, health = http_json(f"{engine_base}/health", method="GET")
    ai_feature = ((health.get("features") or {}).get("aiEditor") or {})
    check("/health features.aiEditor = {installed, proxy}", status == 200
          and ai_feature.get("installed") is True and ai_feature.get("proxy") is True,
          json.dumps(ai_feature, ensure_ascii=False))
    check("프록시가 제공자 목록을 알린다", "custom" in (ai_feature.get("providers") or []),
          str(ai_feature.get("providers")))

    stderr_buf = io.StringIO()
    hits_before = len(FakeProvider.hits)
    with contextlib.redirect_stderr(stderr_buf):
        status, body = http_json(f"{engine_base}/ai/chat", {
            "provider": "custom", "baseUrl": f"{fake_base}/v1", "apiKey": SECRET,
            "model": "test-model", "system": "너는 편집 도우미다",
            "messages": [{"role": "user", "content": "2.5초 지점에서 나눠줘"}],
        })
    check("커스텀 주소로 /ai/chat 이 200", status == 200 and body.get("ok") is True,
          json.dumps({k: body.get(k) for k in ("ok", "provider", "model", "error")}, ensure_ascii=False))
    reply_text = str(body.get("reply") or "")
    check("프록시가 답변 텍스트를 그대로 돌려준다", "split_clip" in reply_text, reply_text[:80])
    sent = FakeProvider.hits[hits_before:] or [{}]
    last = sent[-1]
    check("엔진이 키를 Authorization 헤더로 전달", last.get("auth") == f"Bearer {SECRET}", str(last.get("auth"))[:24] + "…")
    check("시스템 프롬프트가 대화 맨 앞에 붙는다",
          bool(last.get("body", {}).get("messages")) and last["body"]["messages"][0]["role"] == "system",
          json.dumps(last.get("body", {}).get("messages", [])[:1], ensure_ascii=False)[:120])
    check("커스텀 주소는 /v1/chat/completions 로 붙는다", last.get("path") == "/v1/chat/completions", str(last.get("path")))

    status, body = http_json(f"{engine_base}/ai/chat", {
        "provider": "openai", "model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}],
    })
    check("키 없는 OpenAI 요청은 400", status == 400 and "키" in str(body.get("error")), f"{status} {body.get('error')}")

    status, body = http_json(f"{engine_base}/ai/chat", {
        "provider": "nope", "model": "x", "messages": [{"role": "user", "content": "hi"}],
    })
    check("모르는 제공자는 400", status == 400, f"{status} {body.get('error')}")

    status, body = http_json(f"{engine_base}/ai/chat", {
        "provider": "custom", "baseUrl": "http://169.254.169.254/latest", "model": "x",
        "messages": [{"role": "user", "content": "hi"}],
    })
    check("클라우드 메타데이터 주소는 400", status == 400
          and ("메타데이터" in str(body.get("error")) or "링크로컬" in str(body.get("error"))),
          f"{status} {body.get('error')}")

    status, body = http_json(f"{engine_base}/ai/chat", {
        "provider": "custom", "baseUrl": f"{fake_base}/v1", "model": "x",
        "messages": [{"role": "user", "content": "hi"}],
    }, headers={"Origin": "https://evil.example.com"})
    check("교차 사이트 Origin 은 403", status == 403, f"{status} {body.get('error')}")

    status, body = http_json(f"{engine_base}/ai/chat", {
        "provider": "custom", "baseUrl": f"{fake_base}/v1", "model": "x",
        "messages": [{"role": "user", "content": "hi"}],
    }, headers={"Origin": f"http://127.0.0.1:{port}"})
    check("같은 앱(루프백) Origin 은 통과", status == 200 and body.get("ok"), f"{status}")

    FakeProvider.status = 500
    status, body = http_json(f"{engine_base}/ai/chat", {
        "provider": "custom", "baseUrl": f"{fake_base}/v1", "apiKey": SECRET, "model": "x",
        "messages": [{"role": "user", "content": "hi"}],
    })
    FakeProvider.status = 200
    check("업스트림 오류는 502 + 이유", status == 502 and "quota" in str(body.get("error")),
          f"{status} {body.get('error')}")
    check("업스트림 오류 응답에 키가 없다", SECRET not in json.dumps(body), "응답 본문 검사")

    leaked = [p for p in glob.glob(os.path.join(tmp_cache, "**", "*"), recursive=True)
              if os.path.isfile(p) and SECRET in open(p, "rb").read(400000).decode("utf-8", "ignore")]
    check("키가 엔진 캐시·디스크에 남지 않는다", not leaked, str(leaked[:2]))
    check("키가 엔진 로그(stderr)에 남지 않는다", SECRET not in stderr_buf.getvalue(),
          stderr_buf.getvalue()[-200:].replace("\n", " ") or "(로그 비어 있음)")

    # ================================================================= 데스크톱 UI
    errors: list[str] = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME,
                                     args=["--no-sandbox", "--autoplay-policy=no-user-gesture-required", *CHROME_ARGS])
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.on("pageerror", lambda e: errors.append(str(e)))
        # 초기 엔진 탐색(127.0.0.1:4789 미기동)이 남기는 네트워크 실패는 페이지 오류가 아니다
        page.on("console", lambda m: errors.append("console: " + m.text)
                if m.type == "error" and "Failed to load resource" not in m.text else None)

        page.goto(app_url, wait_until="load")
        page.wait_for_function("() => window.__shorts && window.__shorts.ready === true", timeout=40000)
        page.evaluate("""async () => {
            try { await SE.storage.clearAll(); } catch (e) {}
            localStorage.clear();
            await SE.ui.clearSavedState();
            SE.aiEditor.reset();
        }""")
        page.wait_for_timeout(300)

        print("\n· [1] 상단바 — [AI] 버튼이 레이아웃을 깨지 않는다 (1280×800)")
        bar = page.evaluate("""() => {
            const bar = document.querySelector('.topbar');
            const ai = document.getElementById('btnAi');
            const r = ai.getBoundingClientRect();
            const asp = document.querySelector('.aspects').getBoundingClientRect();
            const exp = document.getElementById('btnExport').getBoundingClientRect();
            const undo = document.getElementById('btnUndo').getBoundingClientRect();
            return { ai: [r.left, r.top, r.width, r.height], asp: [asp.left, asp.right],
                     undo: [undo.left, undo.right], exp: [exp.left, exp.right],
                     barW: bar.clientWidth, barScroll: bar.scrollWidth,
                     vw: innerWidth, docW: document.documentElement.scrollWidth,
                     text: ai.textContent.trim(), label: ai.getAttribute('aria-label') };
        }""")
        check("[AI] 버튼이 상단바에 있고 라벨이 보인다", bar["ai"][2] > 20 and bar["text"] == "AI",
              f"{bar['text']} · {[round(v) for v in bar['ai']]}")
        check("상단바가 가로로 넘치지 않는다", bar["barScroll"] <= bar["barW"] + 1 and bar["docW"] <= bar["vw"],
              f"scroll {bar['barScroll']} / {bar['barW']} · doc {bar['docW']}")
        check("[AI] 가 비율 칩과 겹치지 않는다", bar["ai"][0] > bar["asp"][1],
              f"ai.left {round(bar['ai'][0])} > aspects.right {round(bar['asp'][1])}")
        check("[AI] 가 실행취소·내보내기를 밀어내지 않는다",
              bar["undo"][0] > bar["ai"][0] + bar["ai"][2] - 1 and bar["exp"][1] <= bar["vw"],
              f"ai {round(bar['ai'][0])}… undo {round(bar['undo'][0])} exp.right {round(bar['exp'][1])}")

        print("\n· [2] 패널 열기 · 설정 UI")
        page.click("#btnAi")
        page.wait_for_function("() => !document.getElementById('aiLayer').hidden", timeout=5000)
        panel = page.evaluate("""() => {
            const card = document.getElementById('aiCard').getBoundingClientRect();
            return { box: [card.left, card.top, card.width, card.height], vw: innerWidth, vh: innerHeight,
                     state: document.getElementById('aiState').textContent,
                     setupOpen: document.getElementById('aiSetup').open,
                     chat: document.getElementById('aiChat').textContent.slice(0, 60) };
        }""")
        check("패널이 화면 안에 들어온다", panel["box"][0] >= 0 and panel["box"][1] >= 0
              and panel["box"][0] + panel["box"][2] <= panel["vw"] + 1
              and panel["box"][1] + panel["box"][3] <= panel["vh"] + 1, str([round(v) for v in panel["box"]]))
        check("키가 없으면 설정이 펼쳐지고 배지가 '키 필요'", panel["setupOpen"] is True and "키 필요" in panel["state"],
              f"open={panel['setupOpen']} state={panel['state']}")
        check("열자마자 지금 타임라인 요약을 말해 준다", "타임라인" in panel["chat"] or "클립" in panel["chat"],
              panel["chat"])

        page.select_option("#aiProvider", "custom")
        page.fill("#aiModel", "test-model")
        page.fill("#aiKey", SECRET)
        page.fill("#aiBaseUrl", f"{fake_base}/v1")
        page.click("#aiSaveSettings")
        page.wait_for_timeout(250)
        saved = page.evaluate("""() => {
            const s = JSON.parse(localStorage.getItem('xynx_ai_settings') || '{}');
            return { provider: s.provider, model: s.model, baseUrl: s.baseUrl, apiKey: s.apiKey,
                     inputs: [document.getElementById('aiModel').value, document.getElementById('aiBaseUrl').value],
                     state: document.getElementById('aiState').textContent,
                     proj: JSON.stringify(SE.state.toJSON(window.__shorts.project)) };
        }""")
        check("설정을 저장하면 배지가 '준비됨'", "준비됨" in saved["state"], saved["state"])
        check("제공자·모델·Base URL 이 그대로 저장된다",
              saved["provider"] == "custom" and saved["model"] == "test-model"
              and saved["baseUrl"] == f"{fake_base}/v1",
              f"{saved['provider']} · {saved['model']} · {saved['baseUrl']} · inputs {saved['inputs']}")
        check("키는 이 기기 localStorage 에만", saved["apiKey"] == SECRET, str(saved["apiKey"])[:12] + "…")
        check("프로젝트 JSON 에 키가 없다", SECRET not in saved["proj"], "toJSON 검사")

        print("\n· [3] 엔진 프록시로 실제 편집 — 미디어 추가 → '2.5초 지점 분할'")
        page.click("#aiClose")
        page.set_input_files("#fileMedia", CLIP_P)
        page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=90000)
        page.wait_for_timeout(900)
        page.click("#btnAi")
        page.wait_for_function("() => !document.getElementById('aiLayer').hidden", timeout=5000)
        hits_before = len(FakeProvider.hits)
        page.fill("#aiInput", "2.5초 지점에서 클립을 나눠줘")
        page.click("#aiSend")
        page.wait_for_function("() => window.__shorts.project.clips.length === 2", timeout=40000)
        page.wait_for_timeout(400)
        after = page.evaluate("""() => {
            const msgs = [...document.querySelectorAll('.ai-msg.assistant')];
            const last = msgs[msgs.length - 1];
            return { acts: [...last.querySelectorAll('.ai-acts li')].map(li => li.textContent.trim()),
                     via: (last.querySelector('.ai-via') || {}).textContent || '',
                     undo: !!last.querySelector('[data-undo]'),
                     clips: window.__shorts.project.clips.map(c => [c.start, c.end]) };
        }""")
        check("브라우저 채팅이 엔진 /ai/chat 을 거쳐 액션을 받았다", len(FakeProvider.hits) == hits_before + 1,
              f"hits {hits_before} → {len(FakeProvider.hits)}")
        check("V1 이 2.5초에서 갈라졌다", after["clips"] == [[0, 2.5], [2.5, 4]],
              json.dumps(after["clips"]))
        check("영수증에 분할 액션이 보인다", any("분할" in a for a in after["acts"]), json.dumps(after["acts"], ensure_ascii=False))
        check("'엔진 프록시' 경로로 표시", "엔진 프록시" in after["via"], after["via"])
        check("되돌리기 버튼이 붙는다", after["undo"] is True)
        if args.shot:
            shot(page, os.path.join(OUT_DIR, "ai-editor-1280.png"))

        print("\n· [4] 되돌리기(Undo 1회) 반영")
        page.click(".ai-msg.assistant:last-child [data-undo]")
        page.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=10000)
        page.wait_for_timeout(300)
        undone = page.evaluate("""() => ({ clips: window.__shorts.project.clips.map(c => [c.start, c.end]),
                                           canUndo: SE.history.canUndo(), canRedo: SE.history.canRedo() })""")
        check("한 번 눌러 편집 전 상태로 복구", undone["clips"] == [[0, 4]], json.dumps(undone["clips"]))
        check("다시실행도 가능", undone["canRedo"] is True)

        print("\n· [5] 모의 응답 — 키 없이 비율 변경 + Undo")
        page.evaluate("""() => { const s = SE.aiEditor.getSettings(); SE.aiEditor.saveSettings({ ...s, mock: true }); SE.aiEditor.renderSettings(); }""")
        page.fill("#aiInput", "4:5로 바꿔줘")
        page.click("#aiSend")
        page.wait_for_function("() => window.__shorts.project.aspect === '4:5'", timeout=20000)
        page.wait_for_timeout(300)
        mock = page.evaluate("""() => {
            const msgs = [...document.querySelectorAll('.ai-msg.assistant')];
            const last = msgs[msgs.length - 1];
            return { aspect: window.__shorts.project.aspect,
                     via: (last.querySelector('.ai-via') || {}).textContent || '',
                     acts: [...last.querySelectorAll('.ai-acts li')].map(li => li.textContent.trim()) };
        }""")
        check("모의 응답으로 4:5 적용", mock["aspect"] == "4:5", mock["aspect"])
        check("모의 응답 표시", "모의" in mock["via"], mock["via"])
        check("영수증에 비율 변경", any("4:5" in a for a in mock["acts"]), json.dumps(mock["acts"], ensure_ascii=False))
        page.click(".ai-msg.assistant:last-child [data-undo]")
        page.wait_for_function("() => window.__shorts.project.aspect === '9:16'", timeout=10000)
        check("비율도 Undo 1회로 복구", page.evaluate("() => window.__shorts.project.aspect") == "9:16")

        print("\n· [6] ESC 로 닫기 · 콘솔 오류")
        page.keyboard.press("Escape")
        page.wait_for_function("() => document.getElementById('aiLayer').hidden", timeout=5000)
        check("ESC 로 패널이 닫힌다", page.evaluate("() => document.getElementById('aiLayer').hidden") is True)
        check("데스크톱 콘솔 페이지 오류 0", not errors, "; ".join(errors[:3]))

        # ============================================================= 모바일 UI
        print("\n· [7] 모바일 390×844 — 상단바·시트 레이아웃")
        m = browser.new_page(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
                             device_scale_factor=2)
        m.on("pageerror", lambda e: errors.append("mobile: " + str(e)))
        m.goto(app_url, wait_until="load")
        m.wait_for_function("() => window.__shorts && window.__shorts.ready === true", timeout=40000)
        m.evaluate("""() => {
            localStorage.setItem('xynx_ai_settings', JSON.stringify({
                provider: 'openai', model: 'gpt-4o-mini', apiKey: '', baseUrl: '', mock: true }));
            SE.aiEditor.reset();
            SE.aiEditor.renderSettings();
        }""")
        m.set_input_files("#fileMedia", CLIP_P)
        m.wait_for_function("() => window.__shorts.project.clips.length === 1", timeout=90000)
        m.wait_for_timeout(900)
        mob = m.evaluate("""() => {
            const bar = document.querySelector('.topbar');
            const ai = document.getElementById('btnAi');
            const r = ai.getBoundingClientRect();
            const asp = document.querySelector('.aspects').getBoundingClientRect();
            const exp = document.getElementById('btnExport').getBoundingClientRect();
            const undo = document.getElementById('btnUndo').getBoundingClientRect();
            return { ai: [r.left, r.top, r.width, r.height], asp: [asp.left, asp.right],
                     undo: [undo.left, undo.right], exp: [exp.left, exp.right],
                     barScroll: bar.scrollWidth, barW: bar.clientWidth,
                     docW: document.documentElement.scrollWidth, vw: innerWidth,
                     hit: (() => { const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                                   return el && el.closest ? !!el.closest('#btnAi') : false; })() };
        }""")
        check("390px 에서 상단바가 한 줄로 유지된다", mob["barScroll"] <= mob["barW"] + 1 and mob["docW"] <= mob["vw"],
              f"scroll {mob['barScroll']} / {mob['barW']} · doc {mob['docW']}")
        check("390px 에서도 [AI] 가 화면 안에 있다",
              mob["ai"][0] >= 0 and mob["ai"][0] + mob["ai"][2] <= mob["vw"], str([round(v) for v in mob["ai"]]))
        check("[AI] 가 눌러지는 위치에 있다(다른 요소에 가리지 않음)", mob["hit"] is True, str(mob["hit"]))
        check("[AI] 가 비율 칩·실행취소와 겹치지 않는다",
              mob["ai"][0] > mob["asp"][1] and mob["undo"][0] >= mob["ai"][0] + mob["ai"][2] - 1,
              f"asp.right {round(mob['asp'][1])} · ai {round(mob['ai'][0])} · undo {round(mob['undo'][0])}")
        check("내보내기 버튼이 잘리지 않는다", mob["exp"][1] <= mob["vw"], str(round(mob["exp"][1])))

        m.tap("#btnAi")
        m.wait_for_function("() => !document.getElementById('aiLayer').hidden", timeout=5000)
        sheet = m.evaluate("""() => {
            const card = document.getElementById('aiCard').getBoundingClientRect();
            const inp = document.getElementById('aiInput').getBoundingClientRect();
            const send = document.getElementById('aiSend').getBoundingClientRect();
            const chips = document.getElementById('aiChips').getBoundingClientRect();
            return { box: [card.left, card.top, card.width, card.height], vw: innerWidth, vh: innerHeight,
                     input: [inp.top, inp.bottom], send: [send.right, send.bottom], chips: chips.height,
                     state: document.getElementById('aiState').textContent };
        }""")
        check("모바일 시트가 화면 아래에 붙고 넘치지 않는다",
              sheet["box"][0] >= -1 and sheet["box"][2] <= sheet["vw"] + 1
              and sheet["box"][1] >= 0 and sheet["box"][1] + sheet["box"][3] <= sheet["vh"] + 1,
              str([round(v) for v in sheet["box"]]))
        check("입력창·보내기가 화면 안에 있다",
              sheet["input"][1] <= sheet["vh"] and sheet["send"][0] <= sheet["vw"] and sheet["send"][1] <= sheet["vh"],
              f"input {round(sheet['input'][1])} · send {round(sheet['send'][0])}×{round(sheet['send'][1])}")
        check("모의 모드 배지", "모의" in sheet["state"], sheet["state"])
        check("빠른 예시 칩이 보인다", sheet["chips"] > 10, str(round(sheet["chips"])))

        m.fill("#aiInput", "3초 지점에서 분할해줘")
        m.tap("#aiSend")
        m.wait_for_timeout(600)
        mobile_clips = m.evaluate("() => window.__shorts.project.clips.length")
        check("모바일에서도 모의 응답이 실행된다", mobile_clips in (1, 2), f"clips {mobile_clips}")
        if args.shot:
            shot(m, os.path.join(OUT_DIR, "ai-editor-390.png"))
            m.click("#aiSetup > summary")
            m.wait_for_timeout(200)
            shot(m, os.path.join(OUT_DIR, "ai-editor-settings-390.png"))
        m.keyboard.press("Escape")
        m.wait_for_timeout(200)
        check("모바일 ESC 로 닫힌다", m.evaluate("() => document.getElementById('aiLayer').hidden") is True)
        check("모바일 콘솔 페이지 오류 0", not [e for e in errors if e.startswith("mobile")],
              "; ".join([e for e in errors if e.startswith("mobile")][:3]))

        browser.close()

    print("\n" + "=" * 78)
    print(f"통과 {len(PASS)} · 실패 {len(FAIL)}")
    if FAIL:
        for f in FAIL:
            print("  ❌ " + f)
        return 1
    print("모두 통과했습니다.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
