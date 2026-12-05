#!/usr/bin/env bash
# =============================================================================
#  XynxWebEditor — macOS 로컬 FFmpeg 엔진 자동 시작 해제
#
#  하는 일
#    1. launchctl bootout gui/<uid>/com.xynx.webeditor.local 로 서비스를 내린다
#       (구버전 macOS 는 launchctl unload -w 로 폴백)
#    2. ~/Library/LaunchAgents/com.xynx.webeditor.local.plist 를 지운다
#    3. --purge-logs 를 주면 ~/Library/Logs/xynx-local-engine.log 도 지운다
#
#  사용
#    bash local/uninstall-mac-service.sh
#    bash local/uninstall-mac-service.sh --purge-logs
#    bash local/uninstall-mac-service.sh --dry-run    # 무엇을 지울지만 보여 준다
#
#  Finder 더블클릭: local/uninstall-mac-service.command
# =============================================================================
set -euo pipefail

LABEL="${XYNX_LAUNCHD_LABEL:-com.xynx.webeditor.local}"
PURGE_LOGS=0
DRY_RUN=0

HOME_DIR="${HOME:?HOME 이 비어 있습니다}"
PLIST="$HOME_DIR/Library/LaunchAgents/$LABEL.plist"
LOG_FILE="$HOME_DIR/Library/Logs/xynx-local-engine.log"

if [ -t 1 ] && [ "${NO_COLOR:-}" = "" ]; then
  C_RESET=$'\033[0m'; C_DIM=$'\033[2m'; C_B=$'\033[1m'
  C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'
else
  C_RESET=""; C_DIM=""; C_B=""; C_OK=""; C_WARN=""; C_ERR=""
fi
step() { printf '\n%s▶ %s%s\n' "$C_B" "$*" "$C_RESET"; }
info() { printf '  %s\n' "$*"; }
dim()  { printf '  %s%s%s\n' "$C_DIM" "$*" "$C_RESET"; }
ok()   { printf '  %s✓ %s%s\n' "$C_OK" "$*" "$C_RESET"; }
warn() { printf '  %s! %s%s\n' "$C_WARN" "$*" "$C_RESET"; }
die()  { printf '\n%s✗ %s%s\n' "$C_ERR" "$*" "$C_RESET" >&2; exit 1; }

usage() {
  cat <<'USAGE'
XynxWebEditor — macOS 로컬 엔진 자동 시작 해제

사용법
  bash local/uninstall-mac-service.sh [옵션]

옵션
  --purge-logs   로그 파일(~/Library/Logs/xynx-local-engine.log)도 지운다
  --dry-run      아무것도 지우지 않고 무엇을 할지 보여 준다
  -h, --help     이 도움말
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --purge-logs) PURGE_LOGS=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "알 수 없는 옵션: $1  (--help 참고)" ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ] && [ "${XYNX_MAC_TEST:-0}" != "1" ]; then
  die "이 스크립트는 macOS 전용입니다 (launchd)."
fi

DOMAIN="gui/$(id -u)"
FOUND=0
[ -f "$PLIST" ] && FOUND=1

if [ "$DRY_RUN" -eq 1 ]; then
  step "dry-run — 아무것도 지우지 않습니다"
  info "내릴 서비스: $DOMAIN/$LABEL"
  info "지울 plist:  $PLIST $([ "$FOUND" -eq 1 ] && echo '(있음)' || echo '(없음)')"
  [ "$PURGE_LOGS" -eq 1 ] && info "지울 로그:   $LOG_FILE"
  echo
  dim "launchctl bootout $DOMAIN/$LABEL"
  dim "rm -f \"$PLIST\""
  [ "$PURGE_LOGS" -eq 1 ] && dim "rm -f \"$LOG_FILE\""
  exit 0
fi

step "서비스 내리기"
if command -v launchctl >/dev/null 2>&1; then
  if launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 \
     || launchctl bootout "$DOMAIN" "$PLIST" >/dev/null 2>&1; then
    ok "서비스를 내렸습니다."
  elif [ "$FOUND" -eq 1 ] && launchctl unload -w "$PLIST" >/dev/null 2>&1; then
    ok "launchctl unload -w 로 내렸습니다 (구버전 macOS)."
  else
    dim "등록된 서비스가 없습니다."
  fi
else
  warn "launchctl 을 찾지 못했습니다 — plist 만 지웁니다."
fi

step "plist 지우기"
if [ "$FOUND" -eq 1 ]; then
  rm -f "$PLIST"
  ok "지웠습니다: $PLIST"
else
  warn "plist 가 없습니다(이미 해제됨): $PLIST"
fi

if [ "$PURGE_LOGS" -eq 1 ]; then
  step "로그 지우기"
  if [ -f "$LOG_FILE" ]; then
    rm -f "$LOG_FILE"
    ok "지웠습니다: $LOG_FILE"
  else
    dim "로그 파일이 없습니다: $LOG_FILE"
  fi
else
  [ -f "$LOG_FILE" ] && dim "로그는 남겨 둡니다: $LOG_FILE (지우려면 --purge-logs)"
fi

echo
printf '  %s자동 시작을 해제했습니다. 엔진을 쓰려면 직접 실행하세요:%s\n' "$C_OK" "$C_RESET"
info "  cd \"$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)\" && python3 server.py"
exit 0
