#!/usr/bin/env bash
# 무인 에이전트 원커맨드 실행 진입점:
# Preflight -> Setup -> Day 0 1~9 검증 -> 자동 Teardown(R2 버킷 비우기·삭제) -> JSON 판정 출력
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec uv run --script "$SCRIPT_DIR/run_smoke.py" --all --delete-bucket --json-summary "$@"
