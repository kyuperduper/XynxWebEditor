#!/usr/bin/env bash
# =============================================================================
#  XynxWebEditor — macOS 로컬 FFmpeg 엔진(127.0.0.1:4789) 로그인 시 자동 시작
#
#  하는 일
#    1. python3 · ffmpeg 를 찾는다 (Apple Silicon /opt/homebrew · Intel /usr/local 둘 다)
#    2. ~/Library/LaunchAgents/com.xynx.webeditor.local.plist 를 만든다
#       RunAtLoad(로그인 시 시작) + KeepAlive(죽으면 다시 시작)
#    3. launchctl bootstrap gui/<uid> 로 등록 (구버전 macOS 는 launchctl load -w 로 폴백)
#    4. http://127.0.0.1:4789/health 가 200 인지 확인해 결과를 보여 준다
#    5. 이미 설치돼 있으면 내렸다가 다시 올린다 (여러 번 실행해도 안전)
#
#  사용 (저장소 폴더에서 — sudo 필요 없음)
#    bash local/install-mac-service.sh
#    bash local/install-mac-service.sh --port 4790
#    bash local/install-mac-service.sh --dry-run      # 만들 plist·명령만 보여 준다
#
#  해제
#    bash local/uninstall-mac-service.sh
#
#  Finder 더블클릭: local/install-mac-service.command
#
#  로그
#    ~/Library/Logs/xynx-local-engine.log
# =============================================================================
set -euo pipefail

LABEL="${XYNX_LAUNCHD_LABEL:-com.xynx.webeditor.local}"
PORT="${PORT:-4789}"
FFMPEG_BIN_OPT=""
PYTHON_OPT=""
ASSUME_YES=0
DRY_RUN=0
NO_START=0
HEALTH_WAIT="${HEALTH_WAIT:-20}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SERVER_PY="$SCRIPT_DIR/server.py"
HOME_DIR="${HOME:?HOME 이 비어 있습니다}"
PLIST_DIR="$HOME_DIR/Library/LaunchAgents"
PLIST="$PLIST_DIR/$LABEL.plist"
LOG_DIR="$HOME_DIR/Library/Logs"
LOG_FILE="$LOG_DIR/xynx-local-engine.log"
HEALTH_URL=""  # 포트 인자를 읽은 뒤에 만든다

# ── 출력 헬퍼 ────────────────────────────────────────────────────────────────
if [ -t 1 ] && [ "${NO_COLOR:-}" = "" ]; then
  C_RESET=$'\033[0m'; C_DIM=$'\033[2m'; C_B=$'\033[1m'
  C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_ACC=$'\033[36m'
else
  C_RESET=""; C_DIM=""; C_B=""; C_OK=""; C_WARN=""; C_ERR=""; C_ACC=""
fi
step() { printf '\n%s▶ %s%s\n' "$C_B" "$*" "$C_RESET"; }
info() { printf '  %s\n' "$*"; }
dim()  { printf '  %s%s%s\n' "$C_DIM" "$*" "$C_RESET"; }
ok()   { printf '  %s✓ %s%s\n' "$C_OK" "$*" "$C_RESET"; }
warn() { printf '  %s! %s%s\n' "$C_WARN" "$*" "$C_RESET"; }
die()  { printf '\n%s✗ %s%s\n' "$C_ERR" "$*" "$C_RESET" >&2; exit 1; }

usage() {
  cat <<'USAGE'
XynxWebEditor — macOS 로컬 엔진 자동 시작(launchd) 설치

사용법
  bash local/install-mac-service.sh [옵션]

옵션
  --port 4789          엔진 포트 (기본 4789)
  --python /경로/python3   사용할 파이썬 직접 지정
  --ffmpeg /경로/ffmpeg    사용할 ffmpeg 직접 지정 (기본: PATH → Homebrew → /usr/bin)
  --no-start           plist 만 만들고 launchctl 등록은 하지 않는다
  --dry-run            아무것도 쓰지 않고, 만들 plist 와 실행할 명령만 보여 준다
  -y, --yes            묻지 않고 진행 (ffmpeg 가 없을 때도 그대로 설치)
  -h, --help           이 도움말

환경 변수
  PORT                 포트 (--port 가 우선)
  HEALTH_WAIT          /health 확인 대기 초 (기본 20)
  XYNX_LAUNCHD_LABEL   다른 Label 로 설치 (기본 com.xynx.webeditor.local)

해제: bash local/uninstall-mac-service.sh
로그: ~/Library/Logs/xynx-local-engine.log
USAGE
}

# ── 인자 ────────────────────────────────────────────────────────────────────
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="${2:-}"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --python) PYTHON_OPT="${2:-}"; shift 2 ;;
    --python=*) PYTHON_OPT="${1#*=}"; shift ;;
    --ffmpeg) FFMPEG_BIN_OPT="${2:-}"; shift 2 ;;
    --ffmpeg=*) FFMPEG_BIN_OPT="${1#*=}"; shift ;;
    --no-start) NO_START=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -y | --yes) ASSUME_YES=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "알 수 없는 옵션: $1  (--help 참고)" ;;
  esac
done

case "$PORT" in
  '' | *[!0-9]*) die "포트는 숫자여야 합니다: '$PORT'" ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "포트 범위(1~65535)를 벗어났습니다: $PORT"
HEALTH_URL="http://127.0.0.1:$PORT/health"

# macOS 가 아니면 실제 등록은 하지 않는다 (테스트는 XYNX_MAC_TEST=1 로 통과)
if [ "$(uname -s)" != "Darwin" ] && [ "${XYNX_MAC_TEST:-0}" != "1" ]; then
  die "이 스크립트는 macOS 전용입니다 (launchd). Linux 는 bash local/setup-tx2.sh 를 쓰세요."
fi

# Apple Silicon(/opt/homebrew) 과 Intel(/usr/local) 을 모두 PATH 앞에 둔다.
# launchd 는 로그인 셸 PATH 를 물려받지 않으므로 plist 에도 같은 PATH 를 넣는다.
dedupe_path() {  # 중복 폴더 제거 (순서 유지) — awk 없이 bash 만으로
  local out="" p
  local IFS=:
  for p in $1; do
    [ -n "$p" ] || continue
    case ":$out:" in *":$p:"*) continue ;; esac
    out="${out:+$out:}$p"
  done
  printf '%s' "$out"
}

BASE_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if [ -n "${XYNX_EXTRA_BIN_DIRS:-}" ]; then
  SEARCH_PATH="$XYNX_EXTRA_BIN_DIRS:$BASE_PATH:${PATH:-}"
else
  SEARCH_PATH="$BASE_PATH:${PATH:-}"
fi
# 같은 폴더가 여러 번 들어가지 않게 순서를 지키며 중복을 지운다
SEARCH_PATH="$(dedupe_path "$SEARCH_PATH")"
export PATH="$SEARCH_PATH"

find_bin() {  # find_bin <이름> <후보 절대경로…>
  local name="$1"; shift
  local p
  p="$(command -v "$name" 2>/dev/null || true)"
  [ -n "$p" ] && { printf '%s' "$p"; return 0; }
  for p in "$@"; do
    [ -x "$p" ] && { printf '%s' "$p"; return 0; }
  done
  return 1
}

# ── python3 ────────────────────────────────────────────────────────────────
step "python3 찾기"
PY=""
if [ -n "$PYTHON_OPT" ]; then
  [ -x "$PYTHON_OPT" ] || die "지정한 파이썬이 실행 파일이 아닙니다: $PYTHON_OPT"
  PY="$PYTHON_OPT"
else
  PY="$(find_bin python3 /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3)" \
    || die "python3 를 찾지 못했습니다. 'xcode-select --install' 또는 'brew install python' 후 다시 실행하세요."
fi
PY_VERSION="$("$PY" -c 'import sys;print("%d.%d.%d"%sys.version_info[:3])' 2>/dev/null || echo '?')"
ok "python3: $PY ($PY_VERSION)"
case "$PY_VERSION" in
  3.[0-7].* | 2.* | '?') warn "Python 3.8+ 를 권장합니다 (지금 $PY_VERSION)." ;;
esac
[ -f "$SERVER_PY" ] || die "server.py 를 찾지 못했습니다: $SERVER_PY (저장소의 local/ 폴더에서 실행하세요)"

# ── ffmpeg ─────────────────────────────────────────────────────────────────
step "ffmpeg 찾기"
FFMPEG=""
if [ -n "$FFMPEG_BIN_OPT" ]; then
  [ -x "$FFMPEG_BIN_OPT" ] || die "지정한 ffmpeg 가 실행 파일이 아닙니다: $FFMPEG_BIN_OPT"
  FFMPEG="$FFMPEG_BIN_OPT"
elif [ -n "${FFMPEG_BIN:-}" ] && [ -x "${FFMPEG_BIN}" ]; then
  FFMPEG="${FFMPEG_BIN}"
else
  FFMPEG="$(find_bin ffmpeg /opt/homebrew/bin/ffmpeg /usr/local/bin/ffmpeg /usr/bin/ffmpeg)" || FFMPEG=""
fi

if [ -n "$FFMPEG" ]; then
  ok "ffmpeg: $FFMPEG"
  if FF_VER="$("$FFMPEG" -version 2>/dev/null | head -n 1)"; then
    dim "$FF_VER"
  fi
else
  warn "ffmpeg 가 없습니다 — 설치해도 편집기·/health 는 뜨지만 MP4 렌더는 실패합니다."
  info "설치:  ${C_B}brew install ffmpeg${C_RESET}"
  info "  (Homebrew 가 없다면 https://brew.sh 먼저 — Apple Silicon 은 자동으로 /opt/homebrew 를 씁니다)"
  info "  이미 다른 곳에 있다면: bash local/install-mac-service.sh --ffmpeg /경로/ffmpeg"
  if [ "$DRY_RUN" -eq 1 ] || [ "$ASSUME_YES" -eq 1 ] || [ ! -t 0 ]; then
    warn "ffmpeg 없이 계속 진행합니다 (나중에 설치하면 다음 로그인부터 자동으로 잡힙니다)."
  else
    printf '  그래도 지금 설치할까요? [Y/n] '
    read -r answer || answer=""
    case "$answer" in
      n | N | no | NO) die "ffmpeg 를 먼저 설치한 뒤 다시 실행하세요: brew install ffmpeg" ;;
      *) warn "ffmpeg 없이 계속 진행합니다." ;;
    esac
  fi
fi

# ── plist 생성 ─────────────────────────────────────────────────────────────
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

build_plist() {
  local py_x srv_x port_x log_x work_x path_x ff_block=""
  py_x="$(xml_escape "$PY")"
  srv_x="$(xml_escape "$SERVER_PY")"
  port_x="$(xml_escape "$PORT")"
  log_x="$(xml_escape "$LOG_FILE")"
  work_x="$(xml_escape "$SCRIPT_DIR")"
  path_x="$(xml_escape "$SEARCH_PATH")"
  if [ -n "$FFMPEG" ]; then
    ff_block="    <string>--ffmpeg</string>
    <string>$(xml_escape "$FFMPEG")</string>"
  fi
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$py_x</string>
    <string>$srv_x</string>
    <string>--host</string>
    <string>127.0.0.1</string>
    <string>--port</string>
    <string>$port_x</string>
$ff_block
  </array>
  <key>WorkingDirectory</key>
  <string>$work_x</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$path_x</string>
    <key>PYTHONUNBUFFERED</key>
    <string>1</string>
    <key>PYTHONIOENCODING</key>
    <string>utf-8</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$log_x</string>
  <key>StandardErrorPath</key>
  <string>$log_x</string>
</dict>
</plist>
PLIST
}

DOMAIN="gui/$(id -u)"

# ── dry-run ────────────────────────────────────────────────────────────────
if [ "$DRY_RUN" -eq 1 ]; then
  step "dry-run — 아무것도 쓰지 않습니다"
  info "plist: $PLIST"
  info "로그:  $LOG_FILE"
  info "확인:  $HEALTH_URL"
  echo
  build_plist
  echo
  info "실행할 명령:"
  dim "launchctl bootout $DOMAIN/$LABEL   # (이미 있으면 먼저 내림)"
  dim "launchctl bootstrap $DOMAIN \"$PLIST\""
  dim "launchctl enable $DOMAIN/$LABEL"
  dim "launchctl kickstart -k $DOMAIN/$LABEL"
  echo
  info "실제 설치: bash local/install-mac-service.sh"
  exit 0
fi

# ── 기존 서비스 내리기 (idempotent) ────────────────────────────────────────
step "기존 서비스 정리"
if command -v launchctl >/dev/null 2>&1; then
  stop_service() {
    launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 && return 0
    launchctl bootout "$DOMAIN" "$PLIST" >/dev/null 2>&1 && return 0
    if [ -f "$PLIST" ]; then
      launchctl unload -w "$PLIST" >/dev/null 2>&1 && return 0
    fi
    return 1
  }
  if stop_service; then
    ok "이미 등록된 서비스를 내렸습니다."
    sleep 0.5   # macOS 는 bootout 직후 bootstrap 이 가끔 EIO 로 실패한다
  else
    dim "등록된 서비스가 없습니다 (첫 설치)."
  fi
else
  warn "launchctl 을 찾지 못했습니다 — plist 만 만들고 등록은 건너뜁니다."
  NO_START=1
fi

# ── plist 쓰기 ─────────────────────────────────────────────────────────────
step "plist 쓰기"
mkdir -p "$PLIST_DIR" "$LOG_DIR"
TMP_PLIST="$PLIST.tmp.$$"
trap 'rm -f "$TMP_PLIST"' EXIT
build_plist >"$TMP_PLIST"
# 같은 내용이면 덮어쓰지 않는다 (launchd 가 파일 변경을 감지해 다시 읽는 것을 피함)
if [ -f "$PLIST" ] && cmp -s "$TMP_PLIST" "$PLIST"; then
  ok "이미 같은 내용입니다: $PLIST"
else
  mv "$TMP_PLIST" "$PLIST"
  ok "만들었습니다: $PLIST"
fi
chmod 644 "$PLIST"

# ── 등록 ───────────────────────────────────────────────────────────────────
if [ "$NO_START" -eq 1 ]; then
  warn "등록은 건너뜁니다(--no-start). 다음 로그인 때 자동으로 시작됩니다."
else
  step "launchctl 등록 ($DOMAIN)"
  BOOTSTRAP_OK=0
  for _attempt in 1 2 3; do
    if launchctl bootstrap "$DOMAIN" "$PLIST" >/dev/null 2>&1; then
      BOOTSTRAP_OK=1
      break
    fi
    sleep 0.5
  done
  if [ "$BOOTSTRAP_OK" -eq 1 ]; then
    ok "bootstrap 완료"
  elif launchctl load -w "$PLIST" >/dev/null 2>&1; then
    ok "bootstrap 미지원 → launchctl load -w 로 등록했습니다 (구버전 macOS)"
  else
    die "서비스 등록에 실패했습니다. 'launchctl print $DOMAIN/$LABEL' 와 $LOG_FILE 을 확인하세요."
  fi
  launchctl enable "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
  launchctl kickstart -k "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
  ok "등록·시작 요청 완료 (RunAtLoad · KeepAlive)"
fi

# ── /health 확인 ───────────────────────────────────────────────────────────
probe_health() {
  "$PY" - "$HEALTH_URL" <<'PYHEALTH' 2>/dev/null
import sys, urllib.request
url = sys.argv[1]
try:
    with urllib.request.urlopen(url, timeout=2) as r:
        print(r.status)
except Exception:
    print(0)
PYHEALTH
}

if [ "$NO_START" -eq 1 ]; then
  step "건너뜀 — /health 확인 (등록하지 않았습니다)"
  info "나중에: curl -s $HEALTH_URL"
  exit 0
fi

step "엔진 응답 확인 ($HEALTH_URL)"
CODE=0
TRIES=$((HEALTH_WAIT * 2))
i=0
while [ "$i" -lt "$TRIES" ]; do
  CODE="$(probe_health | tr -dc '0-9' || true)"
  [ "${CODE:-0}" = "200" ] && break
  i=$((i + 1))
  sleep 0.5
done

echo
if [ "${CODE:-0}" = "200" ]; then
  ok "엔진이 응답합니다 — HTTP 200 ($HEALTH_URL)"
  info "편집기: http://127.0.0.1:$PORT/app/   ·   GitHub Pages 에서는 상단 ⚙ 에 엔진 주소를 넣으세요"
  info "로그:   $LOG_FILE"
  info "중지:   bash local/uninstall-mac-service.sh"
  echo
  printf '  %s이제 맥에 로그인할 때마다 엔진이 자동으로 켜지고, 꺼지면 다시 시작합니다.%s\n' "$C_OK" "$C_RESET"
  exit 0
else
  warn "/health 가 아직 200 이 아닙니다 (마지막 코드: ${CODE:-응답 없음})"
  info "plist 는 설치됐고 launchd 가 계속 재시도합니다(KeepAlive)."
  info "확인:  curl -s $HEALTH_URL"
  info "로그:  tail -n 40 \"$LOG_FILE\""
  if [ -f "$LOG_FILE" ]; then
    echo
    tail -n 8 "$LOG_FILE" | sed 's/^/    /'
  fi
  info "포트가 이미 다른 프로그램이 쓰고 있다면: bash local/install-mac-service.sh --port 4790"
  exit 3
fi
