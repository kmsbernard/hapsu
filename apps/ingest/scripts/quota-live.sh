#!/usr/bin/env bash
# Live proof of the per-write-key byte quota (src/quota/) on a disposable instance:
#
#   bash apps/ingest/scripts/quota-live.sh            # from the repository root
#
# 1. `hapsu cf init --label quota` with a 100 MB daily / 1 GB hourly budget per key;
# 2. a second write key added to the Worker's INGEST_WRITE_KEYS;
# 3. `wrangler tail` captured while scripts/quota-check.ts measures latency, floods key 1
#    past the budget, checks the refusal and that key 2 is unaffected;
# 4. Durable Object request counts for the run from the GraphQL Analytics API (best effort;
#    the tail's `quota_call` counts are exact for the quota's own calls);
# 5. `hapsu cf teardown`, always (trap), then a listing that nothing named after the instance
#    is left, Durable Object namespaces included.
#
# Cost: at most ~100 MB through the Pipelines sink (~$0.01), plus the usual init.
# Reads CF_API_TOKEN and CF_ACCOUNT_ID from .env. Prints no token, account ID or write key;
# the init output with the credentials stays in a mode-0700 temporary directory, removed at
# the end. Results: $RESULTS (default ./quota-live-results.json), no secrets in it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
RESULTS="${RESULTS:-$ROOT/quota-live-results.json}"
DAILY_BYTES=100000000
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
export CLOUDFLARE_API_TOKEN="${CF_API_TOKEN:?CF_API_TOKEN missing}"
export CLOUDFLARE_ACCOUNT_ID="${CF_ACCOUNT_ID:?CF_ACCOUNT_ID missing}"
WRANGLER="$ROOT/node_modules/.bin/wrangler"
HAPSU=(node "$ROOT/packages/cli/dist/hapsu.js")

WORK="$(mktemp -d)"
chmod 700 "$WORK"
NAME=""
TAIL_PID=""
cleanup() {
  [ -n "$TAIL_PID" ] && kill "$TAIL_PID" 2>/dev/null || true
  if [ -n "$NAME" ]; then
    echo "== teardown $NAME"
    "${HAPSU[@]}" cf teardown --name "$NAME" --yes --json >"$WORK/teardown.json" 2>"$WORK/teardown.err" || true
    node -e '
      const t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      console.log(JSON.stringify({ ok: t.ok, deleted: t.deleted, leftovers: t.leftovers, warnings: t.warnings }, null, 2));
    ' "$WORK/teardown.json" || cat "$WORK/teardown.err"
    echo "== account listing for $NAME after teardown"
    curl -sf -H "authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/durable_objects/namespaces?per_page=1000" |
      node -e '
        let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
          const left = JSON.parse(s).result.filter((n) => (n.name ?? "").startsWith(process.argv[1]) || (n.script ?? "").startsWith(process.argv[1]));
          console.log(`Durable Object namespaces named ${process.argv[1]}*: ${left.length}`);
        });
      ' "$NAME" || echo "namespace listing failed"
    "${HAPSU[@]}" cf status --name "$NAME" --json 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).resources.filter(x=>x.state!=="MISSING"&&x.state!=="-");console.log(`status: resources still present: ${JSON.stringify(r)}`)})' || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "== cf init (100 MB/day, 1 GB/hour per key)"
"${HAPSU[@]}" cf init --label quota --single-token --json --quota-daily 100MB --quota-hourly 1GB \
  >"$WORK/init.json" 2>"$WORK/init.err" || { tail -30 "$WORK/init.err"; exit 1; }
read_init() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(eval("j."+process.argv[2]))' "$WORK/init.json" "$1"; }
NAME="$(read_init instance)"
URL="$(read_init urls.ingest)"
export HAPSU_WRITE_KEY="$(read_init credentials.write_key)"
export HAPSU_WRITE_KEY_2="hk_$(node -e 'console.log(require("crypto").randomBytes(20).toString("hex"))')"
echo "instance $NAME, ingest $URL, quota $(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const {object_name,...q}=j.quota;console.log(JSON.stringify(q))' "$WORK/init.json")"

echo "== second write key"
node -e 'console.log(JSON.stringify({[process.env.HAPSU_WRITE_KEY]:"default",[process.env.HAPSU_WRITE_KEY_2]:"second"}))' |
  (cd "$WORK" && "$WRANGLER" secret put INGEST_WRITE_KEYS --name "$NAME-ingest" >/dev/null)
sleep 20

echo "== wrangler tail $NAME-ingest"
(cd "$WORK" && "$WRANGLER" tail "$NAME-ingest" --format json >"$WORK/tail.jsonl" 2>"$WORK/tail.err") &
TAIL_PID=$!
sleep 15
START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "== quota-check"
node --experimental-strip-types apps/ingest/scripts/quota-check.ts --url "$URL" \
  --daily-budget "$DAILY_BYTES" --tail-file "$WORK/tail.jsonl" --json >"$WORK/check.json" || true
kill "$TAIL_PID" 2>/dev/null || true
TAIL_PID=""
END="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "== Durable Object requests from GraphQL Analytics ($START .. $END)"
sleep 60
QUERY='query($a:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:100,filter:{datetime_geq:$s,datetime_leq:$e}){sum{requests}dimensions{namespaceId}}}}}'
node -e 'console.log(JSON.stringify({query:process.argv[1],variables:{a:process.env.CLOUDFLARE_ACCOUNT_ID,s:process.argv[2],e:process.argv[3]}}))' "$QUERY" "$START" "$END" >"$WORK/gql.json"
curl -s -H "authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "content-type: application/json" \
  --data @"$WORK/gql.json" https://api.cloudflare.com/client/v4/graphql >"$WORK/gql.out" || true
curl -sf -H "authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/durable_objects/namespaces?per_page=1000" >"$WORK/ns.json" || echo '{"result":[]}' >"$WORK/ns.json"

node -e '
  const fs = require("fs");
  const [checkFile, gqlFile, nsFile, name, out] = process.argv.slice(1);
  const check = JSON.parse(fs.readFileSync(checkFile, "utf8"));
  const ns = JSON.parse(fs.readFileSync(nsFile, "utf8")).result.find((n) => n.script === `${name}-ingest` && n.class === "WriteKeyQuota");
  let doRequests = "unavailable";
  try {
    const g = JSON.parse(fs.readFileSync(gqlFile, "utf8"));
    if (g.errors?.length) doRequests = `unavailable: ${g.errors.map((e) => e.message).join("; ")}`;
    else doRequests = g.data.viewer.accounts[0].durableObjectsInvocationsAdaptiveGroups
      .filter((r) => !ns || r.dimensions.namespaceId === ns.id)
      .reduce((t, r) => t + r.sum.requests, 0);
  } catch {}
  const result = { instance: name, quota_namespace: ns?.name ?? null, ...check, durable_object_requests_graphql: doRequests };
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
' "$WORK/check.json" "$WORK/gql.out" "$WORK/ns.json" "$NAME" "$RESULTS"
echo "results written to $RESULTS"
