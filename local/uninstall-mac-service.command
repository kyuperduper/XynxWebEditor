#!/usr/bin/env bash
# Finder 더블클릭용 — 터미널이 열리고 uninstall-mac-service.sh 를 실행한다.
cd "$(dirname "$0")" || exit 1
bash ./uninstall-mac-service.sh "$@"
code=$?
echo
printf '종료 코드: %s\n' "$code"
printf 'Enter 키를 누르면 창이 닫힙니다… '
read -r _ || true
exit "$code"
