#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""macOS launchd 자동 시작 스크립트 검증 (install-mac-service.sh · uninstall-mac-service.sh)

리눅스 작업 환경에서는 실제 launchctl 을 부를 수 없으므로, **launchctl 호출 직전까지**를
가짜 `launchctl`(인자를 로그로 남기고 0 으로 끝나는 스텁)과 임시 HOME 으로 그대로 실행해 본다.
엔진은 진짜 `local/server.py` 를 테스트 포트에 띄워 /health 200 경로까지 확인한다.

검증
  1. bash -n 문법 (4개 파일: .sh 2 · .command 2)
  2. --dry-run 은 아무 파일도 쓰지 않고, plist XML 을 보여 준다
  3. 설치: ~/Library/LaunchAgents/<label>.plist 생성 · plistlib 파싱 · plist 키/값
     (RunAtLoad · KeepAlive · ProgramArguments 절대경로 · --port · --ffmpeg · 로그 경로 · PATH 두 아키텍처)
  4. /health 가 200 이면 성공 메시지 · 아니면 안내 + 종료 코드 3 (plist 는 남음)
  5. 재설치(idempotent): bootout → bootstrap 순서
  6. 해제: plist 삭제 · 다시 실행해도 안전(종료 0)

사용:
  python3 tests/test_mac_service.py
"""
from __future__ import annotations

import os
import plistlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL = os.path.join(ROOT, "local")
INSTALL = os.path.join(LOCAL, "install-mac-service.sh")
UNINSTALL = os.path.join(LOCAL, "uninstall-mac-service.sh")
LABEL = "com.xynx.webeditor.local"
ENGINE_PORT = 4879
FREE_PORT = 4893

OK = "✅"
BAD = "❌"
failures: list[str] = []


def check(cond: bool, label: str, detail: str = "") -> bool:
    print(f"  {OK if cond else BAD} {label}" + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        failures.append(label)
    return cond


def free(port: int) -> bool:
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) != 0


def make_home(tag: str) -> str:
    home = tempfile.mkdtemp(prefix=f"xynx_mac_{tag}_")
    return home


def make_fake_launchctl(bindir: str, log_path: str) -> str:
    os.makedirs(bindir, exist_ok=True)
    path = os.path.join(bindir, "launchctl")
    with open(path, "w", encoding="utf-8") as f:
        f.write("#!/usr/bin/env bash\n")
        f.write(f'printf \'%s\\n\' "$*" >> "{log_path}"\n')
        f.write("exit 0\n")
    os.chmod(path, 0o755)
    return path


def run(script: str, args: list[str], home: str, bindir: str, log_path: str,
        extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env.update({
        "HOME": home,
        "PATH": f"{bindir}:{env.get('PATH', '/usr/bin:/bin')}",
        "XYNX_MAC_TEST": "1",
        "NO_COLOR": "1",
        "FAKE_LAUNCHCTL_LOG": log_path,
        "XYNX_CACHE_DIR": os.path.join(home, "cache"),
    })
    env.pop("FFMPEG_BIN", None)
    if extra_env:
        env.update(extra_env)
    return subprocess.run(["bash", script, *args], capture_output=True, text=True,
                          env=env, timeout=120)


def start_engine(port: int, cache_dir: str) -> subprocess.Popen:
    env = dict(os.environ)
    env["XYNX_CACHE_DIR"] = cache_dir
    env.setdefault("NO_COLOR", "1")
    proc = subprocess.Popen([sys.executable, os.path.join(LOCAL, "server.py"),
                             "--port", str(port), "--host", "127.0.0.1"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    for _ in range(40):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                if r.status == 200:
                    return proc
        except Exception:
            time.sleep(0.25)
    proc.terminate()
    raise RuntimeError(f"테스트 엔진이 {port} 에서 뜨지 않았습니다")


def main() -> int:
    print("· bash -n 문법 검사")
    for name in ("install-mac-service.sh", "uninstall-mac-service.sh",
                 "install-mac-service.command", "uninstall-mac-service.command"):
        p = subprocess.run(["bash", "-n", os.path.join(LOCAL, name)],
                           capture_output=True, text=True)
        check(p.returncode == 0, f"bash -n {name}", p.stderr.strip())

    if not free(ENGINE_PORT) or not free(FREE_PORT):
        print("테스트 포트가 이미 사용 중입니다.")
        return 2

    engine = start_engine(ENGINE_PORT, tempfile.mkdtemp(prefix="xynx_mac_engine_"))
    try:
        # ---------- 1) --dry-run : 파일을 쓰지 않는다 ----------
        print("\n· --dry-run")
        home = make_home("dry")
        bindir = os.path.join(home, "bin")
        fake_log = os.path.join(home, "launchctl.log")
        make_fake_launchctl(bindir, fake_log)
        p = run(INSTALL, ["--dry-run", "--port", "4789"], home, bindir, fake_log)
        out = p.stdout + p.stderr
        check(p.returncode == 0, "--dry-run 종료 코드 0", out[-400:])
        check("<plist version=\"1.0\">" in out and f"<string>{LABEL}</string>" in out,
              "--dry-run 이 plist XML 을 보여 준다")
        check("<key>RunAtLoad</key>" in out and "<key>KeepAlive</key>" in out,
              "--dry-run plist 에 RunAtLoad · KeepAlive")
        check(not os.path.exists(os.path.join(home, "Library")),
              "--dry-run 은 아무 파일도 만들지 않는다")
        check(not os.path.exists(fake_log) or open(fake_log).read() == "",
              "--dry-run 은 launchctl 을 부르지 않는다")

        # ---------- 2) 실제 설치 (가짜 launchctl + 진짜 엔진) ----------
        print("\n· 설치 (가짜 launchctl · 엔진 실행 중)")
        home = make_home("install")
        bindir = os.path.join(home, "bin")
        fake_log = os.path.join(home, "launchctl.log")
        make_fake_launchctl(bindir, fake_log)
        fake_ffmpeg = os.path.join(bindir, "ffmpeg")
        with open(fake_ffmpeg, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\necho 'ffmpeg version 7.1-test'\n")
        os.chmod(fake_ffmpeg, 0o755)

        p = run(INSTALL, ["--port", str(ENGINE_PORT), "--ffmpeg", fake_ffmpeg],
                home, bindir, fake_log)
        out = p.stdout + p.stderr
        plist_path = os.path.join(home, "Library", "LaunchAgents", f"{LABEL}.plist")
        check(p.returncode == 0, "설치 종료 코드 0", out[-600:])
        check(os.path.isfile(plist_path), f"plist 생성: {plist_path}")
        check("HTTP 200" in out, "설치가 /health 200 을 확인한다", out[-300:])

        plist = {}
        if os.path.isfile(plist_path):
            with open(plist_path, "rb") as f:
                plist = plistlib.load(f)
        check(plist.get("Label") == LABEL, "plist Label", str(plist.get("Label")))
        check(plist.get("RunAtLoad") is True, "plist RunAtLoad = true")
        check(plist.get("KeepAlive") is True, "plist KeepAlive = true")
        log_path = os.path.join(home, "Library", "Logs", "xynx-local-engine.log")
        check(plist.get("StandardOutPath") == log_path, "로그 경로 StandardOutPath")
        check(plist.get("StandardErrorPath") == log_path, "로그 경로 StandardErrorPath")

        args = [str(a) for a in (plist.get("ProgramArguments") or [])]
        check(all(a.startswith("/") for a in args[:2]),
              "ProgramArguments 앞 두 개는 절대 경로", str(args[:2]))
        check(all(not a.startswith("~") for a in args), "ProgramArguments 에 ~ 경로 없음", str(args))
        check(args[:2] == [sys.executable, os.path.join(LOCAL, "server.py")]
              or (len(args) > 1 and args[0].endswith("python3") and args[1].endswith("server.py")),
              "ProgramArguments = python3 · server.py", str(args[:2]))
        check("--host" in args and "127.0.0.1" in args, "ProgramArguments --host 127.0.0.1")
        check("--port" in args and args[args.index("--port") + 1] == str(ENGINE_PORT),
              "ProgramArguments --port", str(args))
        check("--ffmpeg" in args and args[args.index("--ffmpeg") + 1] == fake_ffmpeg,
              "ProgramArguments --ffmpeg", str(args))
        check(plist.get("WorkingDirectory") == LOCAL, "WorkingDirectory = local/", str(plist.get("WorkingDirectory")))
        env_path = (plist.get("EnvironmentVariables") or {}).get("PATH", "")
        check("/opt/homebrew/bin" in env_path, "plist PATH 에 Apple Silicon /opt/homebrew/bin")
        check("/usr/local/bin" in env_path, "plist PATH 에 Intel /usr/local/bin")

        # XML 원문 검사 — launchd 가 읽는 형식 그대로인지
        if os.path.isfile(plist_path):
            raw = open(plist_path, encoding="utf-8").read()
            check(raw.startswith("<?xml version=\"1.0\"") and "<!DOCTYPE plist" in raw,
                  "plist XML 머리말 · DOCTYPE")
            check("</plist>" in raw, "plist XML 닫힘")

        calls = open(fake_log).read().splitlines() if os.path.exists(fake_log) else []
        check(any(c.startswith("bootstrap gui/") and c.endswith(f"{LABEL}.plist") for c in calls),
              "launchctl bootstrap gui/<uid> <plist>", str(calls))
        check(any(c.startswith(f"enable gui/") for c in calls), "launchctl enable", str(calls))
        check(any(c.startswith("kickstart") for c in calls), "launchctl kickstart", str(calls))

        # ---------- 3) 재설치: 먼저 내리고 다시 올린다 ----------
        print("\n· 재설치 (idempotent)")
        before = len(calls)
        p2 = run(INSTALL, ["--port", str(ENGINE_PORT), "--ffmpeg", fake_ffmpeg],
                 home, bindir, fake_log)
        check(p2.returncode == 0, "재설치 종료 코드 0", (p2.stdout + p2.stderr)[-400:])
        calls2 = open(fake_log).read().splitlines()
        new_calls = calls2[before:]
        bootout = [i for i, c in enumerate(new_calls) if c.startswith("bootout")]
        bootstrap = [i for i, c in enumerate(new_calls) if c.startswith("bootstrap")]
        check(bool(bootout) and bool(bootstrap) and bootout[0] < bootstrap[0],
              "재설치 전에 bootout → bootstrap", str(new_calls))

        # ---------- 4) /health 실패 → 안내 + 종료 3 ----------
        print("\n· /health 가 없을 때")
        home2 = make_home("nohealth")
        bindir2 = os.path.join(home2, "bin")
        fake_log2 = os.path.join(home2, "launchctl.log")
        make_fake_launchctl(bindir2, fake_log2)
        p3 = run(INSTALL, ["--port", str(FREE_PORT)], home2, bindir2, fake_log2,
                 {"HEALTH_WAIT": "1"})
        out3 = p3.stdout + p3.stderr
        check(p3.returncode == 3, "응답 없으면 종료 코드 3", str(p3.returncode))
        check("200 이 아닙니다" in out3, "응답 없음 안내")
        check("xynx-local-engine.log" in out3, "로그 확인 안내")
        check(os.path.isfile(os.path.join(home2, "Library", "LaunchAgents", f"{LABEL}.plist")),
              "실패해도 plist 는 남는다 (KeepAlive 재시도)")

        # ---------- 5) ffmpeg 없음 안내 ----------
        print("\n· ffmpeg 가 없을 때")
        if shutil.which("ffmpeg") is None:
            p4 = run(INSTALL, ["--dry-run"], home2, bindir2, fake_log2)
            out4 = p4.stdout + p4.stderr
            check("brew install ffmpeg" in out4, "brew install ffmpeg 안내")
            check("ffmpeg 가 없습니다" in out4, "ffmpeg 없음 경고")
        else:
            print("  (이 환경에 ffmpeg 가 이미 있어 건너뜀)")

        # ---------- 6) 해제 ----------
        print("\n· 해제")
        os.makedirs(os.path.dirname(log_path), exist_ok=True)
        open(log_path, "a", encoding="utf-8").write("engine log line\n")
        p5 = run(UNINSTALL, [], home, bindir, fake_log)
        out5 = p5.stdout + p5.stderr
        check(p5.returncode == 0, "해제 종료 코드 0", out5[-300:])
        check(not os.path.exists(plist_path), "plist 삭제")
        calls5 = open(fake_log).read().splitlines()
        check(any(c.startswith("bootout") for c in calls5[len(calls2):]),
              "해제 시 launchctl bootout", str(calls5[len(calls2):]))
        check(os.path.exists(log_path), "로그는 --purge-logs 없이는 남는다")

        p6 = run(UNINSTALL, [], home, bindir, fake_log)
        check(p6.returncode == 0, "두 번째 해제도 종료 코드 0")
        check("이미 해제됨" in (p6.stdout + p6.stderr), "이미 해제됨 안내")

        # ---------- 7) --purge-logs ----------
        print("\n· --purge-logs")
        p7 = run(INSTALL, ["--port", str(ENGINE_PORT)], home, bindir, fake_log)
        check(p7.returncode == 0, "다시 설치")
        open(log_path, "a", encoding="utf-8").write("dummy\n")
        p8 = run(UNINSTALL, ["--purge-logs"], home, bindir, fake_log)
        check(p8.returncode == 0, "--purge-logs 종료 코드 0")
        check(not os.path.exists(log_path), "--purge-logs 는 로그도 지운다")

        # ---------- 8) dry-run 해제 ----------
        print("\n· 해제 --dry-run")
        p9 = run(UNINSTALL, ["--dry-run"], home, bindir, fake_log)
        check(p9.returncode == 0 and "bootout" in (p9.stdout + p9.stderr),
              "해제 --dry-run 은 명령만 보여 준다")
    finally:
        engine.terminate()
        try:
            engine.wait(timeout=5)
        except Exception:
            engine.kill()

    print("\n결과:", "통과" if not failures else f"실패 {len(failures)}건 — {failures}")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
