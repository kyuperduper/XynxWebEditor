#!/usr/bin/env bash
# Finder 더블클릭용 — 터미널이 열리고 install-mac-service.sh 를 실행한다.
# 결과를 읽을 수 있게 마지막에 Enter 를 기다린다.
cd "$(dirname "$0")" || exit 1
bash ./install-mac-service.sh "$@"
code=$?
echo
printf '종료 코드: %s\n' "$code"
printf 'Enter 키를 누르면 창이 닫힙니다… '
read -r _ || true
exit "$code"
