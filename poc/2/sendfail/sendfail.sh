#!/bin/sh
# Break and restore events `send()` on the PoC 2 fault Worker (hapsu-p3-sendfail), without any
# product-code hook. NOT YET RUN against Cloudflare: rehearse it once (README "send() failure").
#
#   sendfail.sh setup     deploy the fault Worker bound to the real staging streams, set its secret
#   sendfail.sh break     bind EVENTS_STREAM to a disposable stream, then delete that stream
#   sendfail.sh restore   bind EVENTS_STREAM back to the real staging stream
#
# Inputs (environment): CF_API_TOKEN, CF_ACCOUNT_ID, P2_STAGING_EVENTS_STREAM_ID,
# P2_STAGING_EDGES_STREAM_ID; for setup also P2_INGEST_WRITE_KEYS_JSON (the same JSON as the
# staging Worker's INGEST_WRITE_KEYS secret). Nothing is printed from these.
#
# Order matters for loss accounting: the harness routes traffic to the fault Worker only after
# `break` has returned (the disposable stream is already gone, so nothing can be accepted into
# it) and stops routing new traffic before `restore`. Retries of the failed requests then go to
# the restored Worker and must land in the real stream.
set -eu
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
STATE="$ROOT/poc/.state/p2-sendfail"
WRANGLER="$ROOT/node_modules/.bin/wrangler"
PROVISION="$ROOT/poc/lib/provision/provision.py"
mkdir -p "$STATE"
export CLOUDFLARE_API_TOKEN="${CF_API_TOKEN:?CF_API_TOKEN is not set}"
export CLOUDFLARE_ACCOUNT_ID="${CF_ACCOUNT_ID:?CF_ACCOUNT_ID is not set}"
: "${P2_STAGING_EVENTS_STREAM_ID:?}" "${P2_STAGING_EDGES_STREAM_ID:?}"

render() {
  sed -e "s/__EVENTS_STREAM_ID__/$1/" -e "s/__EDGES_STREAM_ID__/$P2_STAGING_EDGES_STREAM_ID/" \
    "$ROOT/poc/2/sendfail/wrangler.template.jsonc" > "$STATE/wrangler.jsonc"
}

deploy() {
  "$WRANGLER" deploy --config "$STATE/wrangler.jsonc" > "$STATE/deploy.log" 2>&1 \
    || { tail -5 "$STATE/deploy.log"; exit 1; }
}

case "${1:-}" in
  setup)
    render "$P2_STAGING_EVENTS_STREAM_ID"
    deploy
    printf '%s' "${P2_INGEST_WRITE_KEYS_JSON:?}" \
      | "$WRANGLER" secret put INGEST_WRITE_KEYS --config "$STATE/wrangler.jsonc" > /dev/null
    ;;
  break)
    # A disposable stack whose name follows the account safety rule (hapsu-<task>-<random>).
    uv run --script "$PROVISION" up --task p3f > "$STATE/up.json"
    PREFIX=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["stack"]["prefix"])' "$STATE/up.json")
    STREAM=$(echo "$PREFIX" | tr '-' '_')_events_stream
    ID=$("$WRANGLER" basin pipelines streams get "$STREAM" --json \
      | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("id") or d["result"]["id"])')
    render "$ID"
    deploy
    uv run --script "$PROVISION" down --prefix "$PREFIX" > "$STATE/down.json"
    ;;
  restore)
    render "$P2_STAGING_EVENTS_STREAM_ID"
    deploy
    ;;
  *)
    echo "usage: sendfail.sh setup|break|restore" >&2
    exit 2
    ;;
esac
