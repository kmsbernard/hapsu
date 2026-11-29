#!/usr/bin/env bash
# PoC 1 harness. See poc/1/README.md.
#
#   poc/1/run.sh all       # new stack -> load -> measure -> report; tears the stack down on failure
#   poc/1/run.sh measure   # re-measure the stack in poc/1/STACK (no reload), then report
#   poc/1/run.sh report    # rebuild report.json / report.md from poc/1/results/
#
# Credentials: CF_API_TOKEN and CF_ACCOUNT_ID from the environment, or from $HAPSU_ENV_FILE
# (default: <repo>/.env). They are never printed.
set -euo pipefail

POC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$POC/../.." && pwd)"
ENV_FILE="${HAPSU_ENV_FILE:-$ROOT/.env}"
if [[ -z "${CF_API_TOKEN:-}" && -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi
export HAPSU_ENV_FILE="$ENV_FILE"
NODE_BIN="${NODE_BIN:-$HOME/.nvm/versions/node/v22.20.0/bin}"
[[ -d "$NODE_BIN" ]] && export PATH="$NODE_BIN:$PATH"
DATA="${POC1_DATA:-${TMPDIR:-/tmp}/hapsu-poc1-data}"
ROWS="${POC1_ROWS:-100000000}"
USERS="${POC1_USERS:-1000000}"
SEED="${POC1_SEED:-1}"

measure() {
  node --experimental-transform-types --no-warnings "$POC/measure.ts" "$@"
}

report() {
  uv run --script "$POC/report.py"
  # Python writes JSON with its own layout; keep poc/1 clean for `pnpm lint`.
  "$ROOT/node_modules/.bin/biome" check --write "$POC" >/dev/null 2>&1 || true
}

all() {
  local free_gb
  free_gb=$(df -g "$(dirname "$DATA")" | awk 'NR==2 {print $4}')
  if (( free_gb < 30 )); then
    echo "need about 25 GB free under $(dirname "$DATA"), have ${free_gb} GB" >&2
    exit 1
  fi
  local up prefix
  up=$(uv run --script "$ROOT/poc/lib/provision/provision.py" up --task p2 --http-ingest)
  prefix=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["stack"]["prefix"])' <<<"$up")
  echo "$prefix" >"$POC/STACK"
  echo "stack $prefix"
  # The report contract: a failed run leaves nothing behind.
  trap 'echo "run failed: tearing down $prefix" >&2; uv run --script "$ROOT/poc/lib/provision/provision.py" down --prefix "$prefix" >/dev/null; rm -rf "$DATA"' ERR

  uv run --script "$POC/bootstrap.py"
  uv run --script "$ROOT/poc/lib/generate/generate.py" --rows "$ROWS" --users "$USERS" --seed "$SEED" \
    --out "$DATA/main" --overwrite
  cp "$DATA/main/ground_truth.json" "$DATA/main/generation_stats.json" "$POC/results/"
  uv run --script "$POC/load.py" --data "$DATA/main"
  uv run --script "$POC/local_truth.py" --data "$DATA/main"
  for side in after before; do
    flag=()
    [[ $side == before ]] && flag=(--posthog-legacy-properties)
    uv run --script "$ROOT/poc/lib/generate/generate.py" --rows 10000000 --users 100000 --months 1 \
      --seed "$SEED" "${flag[@]}" --out "$DATA/ctx_$side" --overwrite
    uv run --script "$POC/load.py" --data "$DATA/ctx_$side" --table "events_ctx_$side" --create --events-only
  done
  uv run --script "$POC/layout.py" --ctx-data "$DATA/ctx_after"
  uv run --script "$POC/scale6.py"
  rm -rf "$DATA"   # every expected value is now in poc/1/results/
  trap - ERR

  measure
  report
  echo "stack $prefix left running (tear down: uv run --script poc/lib/provision/provision.py down --prefix $prefix)"
}

case "${1:-}" in
  all) all ;;
  measure) shift; measure "$@"; report ;;
  report) report ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
