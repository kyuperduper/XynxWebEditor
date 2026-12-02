#!/usr/bin/env bash
# =============================================================================
#  Xynx 쇼츠 스튜디오 — NVIDIA Jetson TX2 (Ubuntu ARM64) 원클릭 세팅
#
#  하는 일
#    1. python3(3.7+) · ffmpeg · 한글 폰트 확인(없으면 apt 설치)
#    2. systemd 서비스 등록 (/etc/systemd/system/xynx-render.service, Restart=always)
#    3. tailscale serve --bg 로 https://<기기>.<tailnet>.ts.net 주소 발급
#    4. 로컬/원격 /health 확인 후 웹앱에 붙여넣을 주소를 출력
#
#  사용 (TX2 에서)
#    curl -fsSL https://raw.githubusercontent.com/kyuperduper/XynxWebEditor/main/local/setup-tx2.sh | bash
#
#  이미 저장소를 받아 두었다면
#    bash local/setup-tx2.sh
#
#  옵션
#    --port 4789          엔진 포트 (기본 4789)
#    --dir /경로/local     server.py 가 있는 폴더 직접 지정
#    --python /usr/bin/python3.10  사용할 파이썬 직접 지정
#    --no-tailscale       tailscale serve 설정을 건너뛴다
#    --no-apt             apt 설치를 하지 않는다 (이미 준비된 경우)
#    --print-url          세팅 후 URL 만 출력 (스크립트용)
#    --with-ai            AI 기능 설치 — faster-whisper(자동 자막) + rembg(누끼) + onnxruntime
#    --with-ai-stt        자동 자막만 설치 (faster-whisper)
#    --with-ai-bg         누끼만 설치 (rembg onnxruntime)
#    --ai-dry-run         --with-ai 설치 목록만 보여 주고 끝낸다 (설치 안 함)
#    -h, --help           도움말
# =============================================================================
set -euo pipefail

SERVICE_NAME="${SERVICE_NAME:-xynx-render}"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
PORT="${PORT:-4789}"
REPO_BRANCH="${REPO_BRANCH:-main}"
RAW_BASE="${RAW_BASE:-https://raw.githubusercontent.com/kyuperduper/XynxWebEditor/${REPO_BRANCH}/local}"
WEB_APP_URL="${WEB_APP_URL:-https://kyuperduper.github.io/XynxWebEditor/web/}"

DO_TAILSCALE=1
DO_APT=1
PRINT_URL_ONLY=0
AI_STT=0
AI_BG=0
AI_DRY_RUN=0
LOCAL_DIR=""
PYTHON_BIN="${PYTHON_BIN:-}"

# ── 출력 헬퍼 ─────────────────────────────────────────────────────────------
if [ -t 1 ] && [ "${NO_COLOR:-}" = "" ]; then
  C_RESET=$'\033[0m'; C_DIM=$'\033[2m'; C_B=$'\033[1m'
  C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_ACC=$'\033[36m'
else
  C_RESET=""; C_DIM=""; C_B=""; C_OK=""; C_WARN=""; C_ERR=""; C_ACC=""
fi

step() { printf '\n%s▶ %s%s\n' "$C_B" "$*" "$C_RESET"; }
info() { printf '  %s\n' "$*"; }
ok()   { printf '  %s✓ %s%s\n' "$C_OK" "$*" "$C_RESET"; }
warn() { printf '  %s! %s%s\n' "$C_WARN" "$*" "$C_RESET"; }
die()  { printf '\n%s✗ %s%s\n' "$C_ERR" "$*" "$C_RESET" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Xynx 쇼츠 스튜디오 — Jetson TX2 (Ubuntu ARM64) 원클릭 세팅

사용법
  curl -fsSL https://raw.githubusercontent.com/kyuperduper/XynxWebEditor/main/local/setup-tx2.sh | bash
  bash local/setup-tx2.sh [옵션]

옵션
  --port 4789          엔진 포트 (기본 4789)
  --dir /경로/local     server.py 가 있는 폴더 직접 지정
  --python /usr/bin/python3.10  사용할 파이썬 직접 지정
  --no-tailscale       tailscale serve 설정을 건너뛴다
  --no-apt             apt 설치를 하지 않는다
  --print-url          세팅 후 URL 만 출력
  --with-ai            AI 기능 설치 (faster-whisper + rembg + onnxruntime)
  --with-ai-stt        자동 자막만 설치 (faster-whisper)
  --with-ai-bg         누끼만 설치 (rembg onnxruntime)
  --ai-dry-run         설치 목록만 출력 (--with-ai 와 함께)
  -h, --help           이 도움말
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port)        PORT="${2:?--port 값이 필요합니다}"; shift 2 ;;
    --dir)         LOCAL_DIR="${2:?--dir 값이 필요합니다}"; shift 2 ;;
    --python)      PYTHON_BIN="${2:?--python 값이 필요합니다}"; shift 2 ;;
    --no-tailscale) DO_TAILSCALE=0; shift ;;
    --no-apt)      DO_APT=0; shift ;;
    --print-url)   PRINT_URL_ONLY=1; shift ;;
    --with-ai)     AI_STT=1; AI_BG=1; shift ;;
    --with-ai-stt) AI_STT=1; shift ;;
    --with-ai-bg)  AI_BG=1; shift ;;
    --ai-dry-run)  AI_DRY_RUN=1; shift ;;
    -h|--help)     usage; exit 0 ;;
    *)             die "알 수 없는 옵션: $1 (--help 참고)" ;;
  esac
done

case "$PORT" in ''|*[!0-9]*) die "포트가 올바르지 않습니다: $PORT" ;; esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "포트 범위를 벗어났습니다: $PORT"

# ── sudo / 사용자 ──────────────────────────────────────────────────────────
# ── sudo / 사용자 ──────────────────────────────────────────────────────────
default_user() {
  local u
  u="$(id -un 2>/dev/null | head -1 || true)"
  [ -n "$u" ] || u="${USER:-root}"
  printf '%s' "$u"
}

if [ "$(id -u)" -eq 0 ]; then
  SUDO=""
  RUN_USER="${SUDO_USER:-$(default_user)}"
else
  # sudo 는 필요한 단계(apt·systemd)에서만 요구한다 — 파이프 실행·no-apt 모드는 없어도 된다.
  SUDO="$(command -v sudo 2>/dev/null || true)"
  RUN_USER="${SUDO_USER:-$(default_user)}"
fi
RUN_HOME="$(getent passwd "$RUN_USER" 2>/dev/null | cut -d: -f6 || true)"
[ -n "$RUN_HOME" ] || RUN_HOME="$HOME"

# ── 환경 확인 ──────────────────────────────────────────────────────────────
step "환경 확인"
ARCH="$(uname -m)"
info "기기: $(uname -srm)"
case "$ARCH" in
  aarch64|arm64) ok "ARM64 (Jetson TX2) 확인" ;;
  *)             warn "ARM64 가 아닙니다 ($ARCH) — Jetson 이 아니어도 동작합니다" ;;
esac
info "실행 사용자: $RUN_USER (홈: $RUN_HOME)"

# server.py 위치: --dir > 스크립트 폴더 > 내려받기
if [ -n "$LOCAL_DIR" ]; then
  LOCAL_DIR="$(cd "$LOCAL_DIR" && pwd)"
else
  LOCAL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo "")"
fi

# 엔진이 필요로 하는 모든 파이썬 모듈 — 하나라도 빠지면 ImportError 로 서비스가 죽는다.
ENGINE_FILES="${ENGINE_FILES:-server.py render.py mcp_server.py media_dir.py suno_mcp.py sfx.py ai.py README.md}"

if [ -z "$LOCAL_DIR" ] || [ ! -f "$LOCAL_DIR/server.py" ]; then
  step "렌더 엔진 파일 내려받기 (server.py · render.py · mcp_server.py · media_dir.py · suno_mcp.py · sfx.py · ai.py)"
  DATA_DIR="${XDG_DATA_HOME:-$RUN_HOME/.local/share}/xynx-render"
  mkdir -p "$DATA_DIR"
  command -v curl >/dev/null 2>&1 || die "curl 이 필요합니다: sudo apt-get install -y curl"
  for f in $ENGINE_FILES; do
    info "· $RAW_BASE/$f"
    curl -fsSL --retry 3 "$RAW_BASE/$f" -o "$DATA_DIR/$f" \
      || die "내려받기 실패: $RAW_BASE/$f (네트워크·저장소 공개 여부 확인)"
  done
  LOCAL_DIR="$DATA_DIR"
  ok "저장 위치: $LOCAL_DIR"
else
  ok "엔진 폴더: $LOCAL_DIR"
fi
[ -f "$LOCAL_DIR/server.py" ] || die "server.py 를 찾을 수 없습니다: $LOCAL_DIR"

# 파이프(curl | bash) 실행도 같은 폴더에 모듈이 다 있는지 여기서 한 번 더 확인한다.
missing=""
for f in $ENGINE_FILES; do
  case "$f" in *.py) [ -f "$LOCAL_DIR/$f" ] || missing="$missing $f" ;; esac
done
if [ -n "$missing" ]; then
  warn "다음 모듈이 없습니다:$missing → 다시 내려받습니다"
  for f in $missing; do
    curl -fsSL --retry 3 "$RAW_BASE/$f" -o "$LOCAL_DIR/$f" \
      || die "모듈 내려받기 실패: $RAW_BASE/$f"
  done
fi

# ── 1) python3 ────────────────────────────────────────────────────────────
step "1/4  python3 확인 (3.7 이상 필요)"
py_ok() { "$1" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)' >/dev/null 2>&1; }

if [ -n "$PYTHON_BIN" ]; then
  command -v "$PYTHON_BIN" >/dev/null 2>&1 || die "파이썬을 찾을 수 없습니다: $PYTHON_BIN"
  py_ok "$PYTHON_BIN" || die "$PYTHON_BIN 버전이 3.7 미만입니다. 3.7+ 를 설치하거나 --python 으로 지정하세요."
else
  for cand in python3 python3.12 python3.11 python3.10 python3.9 python3.8 python3.7; do
    if command -v "$cand" >/dev/null 2>&1 && py_ok "$cand"; then PYTHON_BIN="$(command -v "$cand")"; break; fi
  done
  if [ -z "$PYTHON_BIN" ] && [ "$DO_APT" -eq 1 ]; then
    [ -n "$SUDO" ] || die "python3.7+ 가 없고 sudo 도 없습니다. 파이썬을 직접 설치하거나 --python 으로 지정하세요."
    info "python3(3.7+) 가 없습니다 → apt 로 설치 시도"
    $SUDO apt-get update -y
    DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y python3
    for cand in python3 python3.8 python3.9 python3.10; do
      if command -v "$cand" >/dev/null 2>&1 && py_ok "$cand"; then PYTHON_BIN="$(command -v "$cand")"; break; fi
    done
  fi
  [ -n "$PYTHON_BIN" ] || die "python3.7+ 가 필요합니다.
   JetPack 4.x(Ubuntu 18.04)는 기본 파이썬이 3.6 입니다. 다음 중 하나를 먼저 하세요.
     · sudo apt-get install -y python3.8   (저장소에 있는 경우)
     · deadsnakes PPA 등으로 3.8+ 설치 후  bash setup-tx2.sh --python /usr/bin/python3.8
     · JetPack 5.x/6.x(Ubuntu 20.04+)로 업데이트"
fi
ok "python: $PYTHON_BIN ($("$PYTHON_BIN" -V 2>&1))"

step "1b/4  엔진 모듈 임포트 검사"
if ! "$PYTHON_BIN" - "$LOCAL_DIR" <<'PYCHECK'
import importlib, sys, traceback
sys.path.insert(0, sys.argv[1])
failed = []
for name in ("render", "sfx", "media_dir", "mcp_server", "ai", "server"):
    try:
        importlib.import_module(name)
    except Exception:
        failed.append(name)
        traceback.print_exc()
print("modules ok" if not failed else "missing: " + ",".join(failed))
sys.exit(0 if not failed else 1)
PYCHECK
then
  die "엔진 모듈을 불러오지 못했습니다. $LOCAL_DIR 의 파일을 확인하세요 (mcp_server.py · media_dir.py · sfx.py 포함)."
fi
ok "server · render · mcp_server · media_dir · sfx · ai 모듈 확인"

# ── 2) ffmpeg · 한글 폰트 ─────────────────────────────────────────────────
step "2/4  ffmpeg · 한글 폰트 확인"
need_apt=0
# FFMPEG_BIN 이 있으면 그 경로를 쓰고, 없으면 PATH 에서 찾는다 (render.py 와 같은 규칙)
ff_ok() {
  if [ -n "${FFMPEG_BIN:-}" ] && [ -x "${FFMPEG_BIN}" ]; then return 0; fi
  command -v ffmpeg >/dev/null 2>&1
}
ff_desc() {
  if [ -n "${FFMPEG_BIN:-}" ] && [ -x "${FFMPEG_BIN}" ]; then
    printf '%s %s' "$FFMPEG_BIN" "$("$FFMPEG_BIN" -version 2>/dev/null | head -1)"
  else
    printf '%s %s' "$(command -v ffmpeg)" "$(ffmpeg -version 2>/dev/null | head -1)"
  fi
}
if ff_ok; then ok "ffmpeg: $(ff_desc)"; else warn "ffmpeg 없음"; need_apt=1; fi
if [ "$need_apt" -eq 1 ]; then
  [ "$DO_APT" -eq 1 ] || die "ffmpeg 가 없습니다. sudo apt-get install -y ffmpeg 후 다시 실행하세요."
  [ -n "$SUDO" ] || die "ffmpeg 설치에는 sudo 가 필요합니다. 직접 설치 후 --no-apt 로 다시 실행하세요."
  info "apt 로 ffmpeg 설치 (몇 분 걸릴 수 있습니다)"
  $SUDO apt-get update -y
  DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y ffmpeg
  ff_ok || die "ffmpeg 설치에 실패했습니다."
  ok "ffmpeg: $(ff_desc)"
fi

if fc-list :lang=ko 2>/dev/null | grep -q .; then
  ok "한글 폰트: $(fc-list :lang=ko 2>/dev/null | head -1 | cut -d: -f2- | sed 's/^ *//')"
elif [ "$DO_APT" -eq 1 ]; then
  info "한글 폰트가 없습니다 → fonts-nanum 설치 (자막 한글 깨짐 방지)"
  if DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y fonts-nanum >/dev/null 2>&1; then
    $SUDO fc-cache -f >/dev/null 2>&1 || true
    ok "한글 폰트: fonts-nanum 설치됨"
  else
    warn "fonts-nanum 설치 실패 — fonts-noto-cjk 를 시도해 보세요 (용량 큼)"
  fi
else
  warn "한글 폰트 없음 (자막이 네모로 보일 수 있습니다): sudo apt-get install -y fonts-nanum"
fi

# ── 2b) AI 기능 (선택) ──────────────────────────────────────────────────────
AI_PKGS=""
if [ "$AI_STT" -eq 1 ]; then AI_PKGS="$AI_PKGS faster-whisper"; fi
if [ "$AI_BG" -eq 1 ]; then AI_PKGS="$AI_PKGS rembg onnxruntime"; fi

if [ -n "$AI_PKGS" ]; then
  step "2b/4  AI 기능 설치 (선택)$( [ "$AI_DRY_RUN" -eq 1 ] && printf " · dry-run" )"
  info "설치 목록:$AI_PKGS"
  info "  · faster-whisper  자동 자막(STT) — 모델은 처음 받아쓸 때 내려받습니다"
  info "  · rembg onnxruntime  배경 제거(누끼) — u2netp 모델을 씁니다"
  if [ "$AI_DRY_RUN" -eq 1 ]; then
    ok "--ai-dry-run: 설치하지 않고 목록만 확인했습니다"
  else
    info "용량이 큽니다(수백 MB). 기본 파이프 실행은 설치하지 않습니다."
    if "$PYTHON_BIN" -m pip --version >/dev/null 2>&1; then
      PIP_ARGS=""
      if [ "$(id -u)" -ne 0 ]; then PIP_ARGS="--user"; fi
      if "$PYTHON_BIN" -m pip install $PIP_ARGS --upgrade $AI_PKGS >/tmp/xynx-ai-pip.log 2>&1; then
        ok "AI 패키지 설치 완료:$AI_PKGS"
      else
        warn "AI 패키지 설치 실패 — 로그: /tmp/xynx-ai-pip.log"
        info "직접 설치: $PYTHON_BIN -m pip install --user$AI_PKGS"
      fi
    else
      warn "pip 가 없어 AI 패키지를 설치하지 못했습니다 ($PYTHON_BIN -m ensurepip)"
    fi
    if "$PYTHON_BIN" - "$LOCAL_DIR" <<'AICHECK'
import sys
sys.path.insert(0, sys.argv[1])
import ai
st = ai.stt_status()
bg = ai.bg_status()
print("stt=%s bg=%s" % (st["engine"], bg["engine"]))
sys.exit(0 if (st["available"] or bg["available"]) else 1)
AICHECK
    then ok "AI 엔진 확인"; else warn "AI 엔진이 아직 비활성입니다 — 서버를 다시 시작한 뒤 /health 로 확인하세요"; fi
  fi
else
  info "AI 기능(자동 자막·누끼)은 기본으로 설치하지 않습니다 — 필요할 때 --with-ai"
fi

# ── 3) systemd 서비스 ─────────────────────────────────────────────────────
HAS_SYSTEMD=0
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then HAS_SYSTEMD=1; fi

if [ "$HAS_SYSTEMD" -eq 0 ]; then
  step "3/4  백그라운드 실행 (systemd 없음)"
  LOG_FILE="${LOCAL_DIR}/xynx-render.log"
  PID_FILE="${LOCAL_DIR}/xynx-render.pid"
  info "systemd 가 없어 nohup 으로 띄웁니다 (Docker·WSL·CI 등)"
  if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null; then
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    sleep 1
  fi
  if [ -n "${FFMPEG_BIN:-}" ]; then export FFMPEG_BIN; fi
  nohup "$PYTHON_BIN" "$LOCAL_DIR/server.py" --host 127.0.0.1 --port "$PORT" >> "$LOG_FILE" 2>&1 &
  echo $! > "$PID_FILE"
  ok "실행 중 (pid $(cat "$PID_FILE")) · 로그 ${LOG_FILE}"
  info "127.0.0.1:${PORT}/health 대기 중…"
  healthy=0
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then healthy=1; break; fi
    sleep 1
  done
  if [ "$healthy" -ne 1 ]; then
    warn "엔진이 응답하지 않습니다. 최근 로그:"
    tail -n 25 "$LOG_FILE" 2>/dev/null || true
    die "서비스 시작 실패 — 위 로그를 확인하세요."
  fi
  ok "로컬 엔진 응답: http://127.0.0.1:${PORT}/health"
  if [ "$DO_TAILSCALE" -eq 1 ] && command -v tailscale >/dev/null 2>&1; then
    if tailscale serve --bg "$PORT" >/dev/null 2>&1; then
      ok "tailscale serve --bg ${PORT} 설정 완료"
    fi
  fi
  printf '\n  중지: kill $(cat %s)\n  다시 실행: 같은 설치 명령을 다시 실행하면 새 프로세스로 교체됩니다.\n\n' "$PID_FILE"
  exit 0
fi

[ -n "$SUDO" ] || die "systemd 서비스 등록에는 root 권한이 필요합니다 (sudo 없음)."
step "3/4  systemd 서비스 등록 (${SERVICE_NAME})"
UNIT="${UNIT_DIR}/${SERVICE_NAME}.service"
TMP_UNIT="$(mktemp)"
cat > "$TMP_UNIT" <<UNIT_EOF
[Unit]
Description=Xynx Web Editor FFmpeg render engine (Jetson TX2)
Documentation=https://github.com/kyuperduper/XynxWebEditor
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${LOCAL_DIR}
Environment=HOME=${RUN_HOME}
Environment=PYTHONUNBUFFERED=1
Environment=PYTHONDONTWRITEBYTECODE=1
$( [ -n "${FFMPEG_BIN:-}" ] && printf 'Environment=FFMPEG_BIN=%s\n' "$FFMPEG_BIN" )
ExecStart=${PYTHON_BIN} ${LOCAL_DIR}/server.py --host 127.0.0.1 --port ${PORT}
Restart=always
RestartSec=3
KillSignal=SIGINT
TimeoutStopSec=20
SyslogIdentifier=${SERVICE_NAME}

[Install]
WantedBy=multi-user.target
UNIT_EOF

$SUDO install -m 0644 "$TMP_UNIT" "$UNIT"
rm -f "$TMP_UNIT"
ok "유닛 파일: $UNIT"

$SUDO systemctl daemon-reload
$SUDO systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || warn "enable 실패 (계속 진행)"
$SUDO systemctl restart "$SERVICE_NAME"

info "127.0.0.1:${PORT}/health 대기 중…"
healthy=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then healthy=1; break; fi
  sleep 1
done
if [ "$healthy" -ne 1 ]; then
  warn "엔진이 응답하지 않습니다. 최근 로그:"
  $SUDO journalctl -u "$SERVICE_NAME" -n 25 --no-pager || true
  die "서비스 시작 실패 — 위 로그를 확인하세요. (수동 실행: $PYTHON_BIN $LOCAL_DIR/server.py --port $PORT)"
fi
ok "로컬 엔진 응답: http://127.0.0.1:${PORT}/health"

# ── 4) Tailscale serve ────────────────────────────────────────────────────
step "4/4  Tailscale HTTPS 주소 만들기"
TS_URL=""
if [ "$DO_TAILSCALE" -eq 0 ]; then
  warn "--no-tailscale: serve 설정을 건너뜁니다"
elif ! command -v tailscale >/dev/null 2>&1; then
  warn "tailscale 이 설치되어 있지 않습니다"
  info "설치:  curl -fsSL https://tailscale.com/install.sh | sh"
  info "로그인: sudo tailscale up"
  info "그 다음 다시 실행:  bash $0"
else
  ts() { if [ -n "$SUDO" ]; then $SUDO tailscale "$@"; else tailscale "$@"; fi; }

  if ! tailscale status >/dev/null 2>&1; then
    warn "tailscale 로그인이 필요합니다 → sudo tailscale up  (브라우저에서 승인)"
    info "로그인 후 다시 실행:  bash $0"
  else
    TS_IP="$(tailscale ip -4 2>/dev/null | head -1 || true)"
    [ -n "$TS_IP" ] && ok "tailscale 연결됨 (${TS_IP})"

    if ts serve --bg "$PORT" >/dev/null 2>&1; then
      ok "tailscale serve --bg ${PORT} 설정 완료"
    else
      warn "tailscale serve 설정 실패 — 직접 실행해 보세요: sudo tailscale serve --bg ${PORT}"
    fi

    DNS="$(ts status --json 2>/dev/null | "$PYTHON_BIN" -c \
      'import json,sys
try:
    d = json.load(sys.stdin)
    print((d.get("Self", {}).get("DNSName") or "").rstrip("."))
except Exception:
    print("")' 2>/dev/null || true)"
    [ -n "$DNS" ] && TS_URL="https://${DNS}"
  fi
fi

REMOTE_OK=0
if [ -n "$TS_URL" ]; then
  info "원격 주소 확인: ${TS_URL}/health"
  for _ in $(seq 1 15); do
    if curl -fsS --max-time 5 "${TS_URL}/health" >/dev/null 2>&1; then REMOTE_OK=1; break; fi
    sleep 1
  done
  [ "$REMOTE_OK" -eq 1 ] && ok "원격 HTTPS 연결 확인" || warn "원격 주소가 아직 응답하지 않습니다 (인증서·DNS 전파에 몇 분 걸릴 수 있음)"
fi

# ── 결과 ──────────────────────────────────────────────────────────────────
SHARE_URL="$WEB_APP_URL"
[ -n "$TS_URL" ] && SHARE_URL="${WEB_APP_URL}?engine=$(printf '%s' "$TS_URL" | sed 's|:|%3A|g; s|/|%2F|g')"

if [ "$PRINT_URL_ONLY" -eq 1 ]; then
  [ -n "$TS_URL" ] && printf '%s\n' "$TS_URL" || printf 'http://127.0.0.1:%s\n' "$PORT"
  exit 0
fi

printf '\n%s' "$C_B"
printf '════════════════════════════════════════════════════════════\n'
printf '  TX2 렌더 엔진 세팅 완료\n'
printf '════════════════════════════════════════════════════════════%s\n' "$C_RESET"
printf '  이 기기에서   %shttp://127.0.0.1:%s%s\n' "$C_ACC" "$PORT" "$C_RESET"
if [ -n "$TS_URL" ]; then
  if [ "$REMOTE_OK" -eq 1 ]; then
    printf '  원격(HTTPS)   %s%s%s   ← 웹앱에 넣을 주소\n' "$C_OK" "$TS_URL" "$C_RESET"
  else
    printf '  원격(HTTPS)   %s%s%s   (아직 응답 확인 안 됨)\n' "$C_ACC" "$TS_URL" "$C_RESET"
  fi
else
  printf '  원격(HTTPS)   %s(없음 — tailscale serve 설정 필요)%s\n' "$C_WARN" "$C_RESET"
fi
printf '\n  웹앱에서 붙이는 방법\n'
printf '    1) %s%s%s 열기\n' "$C_ACC" "$WEB_APP_URL" "$C_RESET"
printf '    2) 상단 "FFmpeg 연결됨 / 미연결" 배지 클릭 → 주소 입력 → [연결 확인] → [저장]\n'
if [ -n "$TS_URL" ]; then
  printf '    또는 아래 링크를 그대로 열면 자동 설정됩니다\n       %s%s%s\n' "$C_DIM" "$SHARE_URL" "$C_RESET"
fi
printf '\n  관리 명령\n'
printf '    sudo systemctl status %s\n' "$SERVICE_NAME"
printf '    sudo journalctl -u %s -f\n' "$SERVICE_NAME"
printf '    sudo systemctl restart %s\n' "$SERVICE_NAME"
printf '    sudo tailscale serve status\n'
printf '\n'
