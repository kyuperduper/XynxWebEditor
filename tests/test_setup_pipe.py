#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""setup-tx2.sh 파이프 실행 검증 — curl … | bash 로 내려받아 /health 까지 확인한다.

검증
  1.  RAW_BASE 가리키는 정적 서버에서 모듈(server·render·mcp_server·sfx·ai)이 모두 내려받아지는가
  2.  임포트 검사(1b)를 통과하는가
  3.  systemd 없는 환경에서 nohup 으로 뜨고 /health 가 응답하는가
  4.  내려받은 폴더에 5개 .py 가 모두 있는가
  5.  기본 파이프 실행은 AI 패키지를 설치하지 않고, --with-ai --ai-dry-run 은 목록만 보여 주는가

사용:
  python3 tests/test_setup_pipe.py
"""
from __future__ import annotations

import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL = os.path.join(ROOT, "local")
PORT = 8731
ENGINE_PORT = 4799


def ffmpeg_bin() -> str:
    env = os.environ.get("FFMPEG_BIN")
    if env:
        return env
    p = shutil.which("ffmpeg")
    if p:
        return p
    import imageio_ffmpeg  # type: ignore
    return imageio_ffmpeg.get_ffmpeg_exe()


def free(port: int) -> bool:
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) != 0


def main() -> int:
    if not free(PORT) or not free(ENGINE_PORT):
        print("포트가 이미 사용 중입니다.")
        return 2

    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=LOCAL, **kw)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    httpd.daemon_threads = True
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    home = tempfile.mkdtemp(prefix="xynx_pipe_home_")
    env = dict(os.environ)
    env.update({
        "RAW_BASE": f"http://127.0.0.1:{PORT}",
        "XDG_DATA_HOME": os.path.join(home, "share"),
        "HOME": home,
        "NO_COLOR": "1",
        "FFMPEG_BIN": ffmpeg_bin(),
    })
    # curl … | bash 와 같은 파이프 실행 (스크립트는 표준입력으로 들어간다)
    script = open(os.path.join(LOCAL, "setup-tx2.sh"), encoding="utf-8").read()
    print("· curl … | bash 파이프 실행 (systemd 없는 환경 → nohup)")
    proc = subprocess.run(
        ["bash", "-s", "--", "--no-apt", "--no-tailscale", "--port", str(ENGINE_PORT)],
        input=script, text=True, capture_output=True, env=env, timeout=300)
    print(proc.stdout[-2500:])
    if proc.stderr.strip():
        print("STDERR:", proc.stderr[-1200:])

    ok = True
    data_dir = os.path.join(home, "share", "xynx-render")
    for name in ("server.py", "render.py", "mcp_server.py", "sfx.py", "ai.py"):
        path = os.path.join(data_dir, name)
        exists = os.path.isfile(path)
        print(f"  {'✅' if exists else '❌'} 내려받음: {name}")
        ok = ok and exists
    print(f"  {'✅' if proc.returncode == 0 else '❌'} 스크립트 종료 코드 0 (실제 {proc.returncode})")
    ok = ok and proc.returncode == 0

    health = None
    for _ in range(10):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{ENGINE_PORT}/health", timeout=3) as r:
                health = json.loads(r.read())
            break
        except Exception:
            time.sleep(0.5)
    print(f"  {'✅' if health else '❌'} /health 응답")
    if health:
        feats = health.get("features", {})
        print(f"     version={health.get('version')} sfx={len(feats.get('sfx', []))} pip={feats.get('pip')} "
              f"mcp={bool(feats.get('mcp'))}")
    ok = ok and bool(health)

    text = proc.stdout + proc.stderr
    print(f"  {'✅' if '--with-ai' in text else '❌'} 기본 실행은 AI 설치를 건너뛴다 (안내만)")
    ok = ok and ("--with-ai" in text) and ("faster-whisper" not in text.split("AI 기능(자동 자막·누끼)")[0])

    # ---- --with-ai --ai-dry-run : 목록만 확인 (설치 안 함)
    home2 = tempfile.mkdtemp(prefix="xynx_pipe_home2_")
    env2 = dict(env)
    env2.update({"XDG_DATA_HOME": os.path.join(home2, "share"), "HOME": home2})
    dry_port = ENGINE_PORT + 7
    proc2 = subprocess.run(
        ["bash", "-s", "--", "--no-apt", "--no-tailscale", "--port", str(dry_port),
         "--with-ai", "--ai-dry-run"],
        input=script, text=True, capture_output=True, env=env2, timeout=300)
    out2 = proc2.stdout + proc2.stderr
    has_stt = "faster-whisper" in out2
    has_bg = "rembg" in out2 and "onnxruntime" in out2
    print(f"  {'✅' if has_stt and has_bg else '❌'} --with-ai 목록에 faster-whisper·rembg 안내")
    ok = ok and has_stt and has_bg
    print(f"  {'✅' if '--ai-dry-run' in out2 else '❌'} --ai-dry-run 으로 설치하지 않음")
    ok = ok and ("--ai-dry-run" in out2)
    data2 = os.path.join(home2, "share", "xynx-render")
    pid2 = os.path.join(data2, "xynx-render.pid")
    if os.path.isfile(pid2):
        try:
            os.kill(int(open(pid2).read().strip()), 15)
        except Exception:
            pass

    # 정리
    pid_file = os.path.join(data_dir, "xynx-render.pid")
    if os.path.isfile(pid_file):
        try:
            os.kill(int(open(pid_file).read().strip()), 15)
        except Exception:
            pass
    httpd.shutdown()
    print("\n결과:", "통과" if ok else "실패")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
