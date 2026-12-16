#!/usr/bin/env bash
# Live proof of the per-write-key byte quota (src/quota/) on a disposable instance:
#
#   bash apps/ingest/scripts/quota-live.sh            # from the repository root
#
# 1. `hapsu init --name hapsu-quota-<6 chars>` with a 100 MB daily / 1 GB hourly budget per key;
# 2. a second write key added to the Worker's INGEST_WRITE_KEYS variable (hapsu keys import);
# 3. `wrangler tail` captured while scripts/quota-check.ts measures latency, floods key 1
#    past the budget, checks the refusal and that key 2 is unaffected;
# 4. Durable Object request counts for the run from the GraphQL Analytics API (best effort;
#    the tail's `quota_call` counts are exact for the quota's own calls);
# 5. `hapsu teardown`, always (trap), then a listing that nothing named after the instance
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
WRANGLER="${WRANGLER:-$ROOT/node_modules/.bin/wrangler}"
HAPSU=(node "$ROOT/packages/cli/dist/hapsu.js")

WORK="$(mktemp -d)"
chmod 700 "$WORK"
SELF_PGID="$(ps -o pgid= -p $$ | tr -d ' ')"
NAME=""
INSTANCE_CREATED=0
TAIL_PID=""
TAIL_PGID=""
FG_PID=""
FG_PGID=""
CLEANUP_DONE=0

proc_pgid() {
  local p
  p="$(ps -o pgid= -p "$1" 2>/dev/null | tr -d ' ' || true)"
  if [[ "$p" =~ ^[0-9]+$ ]] && [ "$p" -gt 1 ] && [ "$p" != "$SELF_PGID" ]; then
    printf '%s\n' "$p"
  fi
}

pgid_has_live_procs() {
  local pgid="$1"
  ps -eo pgid=,stat= 2>/dev/null | awk -v g="$pgid" '$1 == g && $2 !~ /^Z/ { found = 1; exit } END { exit !found }'
}

collect_descendants() {
  local root_pid="$1"
  ps -eo pid=,ppid= 2>/dev/null | awk -v root="$root_pid" '
    { children[$2] = children[$2] " " $1 }
    function walk(p,   n, arr, i) {
      n = split(children[p], arr, " ")
      for (i = 1; i <= n; i++) {
        if (arr[i] != "") {
          walk(arr[i])
          print arr[i]
        }
      }
    }
    END { walk(root) }
  '
}

pid_tree_has_live_procs() {
  local root_pid="$1"
  local live_root
  live_root="$(ps -o stat= -p "$root_pid" 2>/dev/null | awk '$1 !~ /^Z/ { print "1" }' || true)"
  [ -n "$live_root" ] && return 0
  [ -n "$(collect_descendants "$root_pid" || true)" ]
}

stop_proc_group() {
  local pid="$1"
  local pgid="$2"
  local wait_tenths="${3:-50}"
  [ -n "$pid" ] || [ -n "$pgid" ] || return 0

  if [ -n "$pgid" ]; then
    kill -TERM -"$pgid" 2>/dev/null || true
    local i
    for ((i = 0; i < wait_tenths; i++)); do
      pgid_has_live_procs "$pgid" || break
      sleep 0.1
    done
    if pgid_has_live_procs "$pgid"; then
      kill -KILL -"$pgid" 2>/dev/null || true
      for ((i = 0; i < 20; i++)); do
        pgid_has_live_procs "$pgid" || break
        sleep 0.1
      done
    fi
  elif [ -n "$pid" ]; then
    local desc
    desc="$(collect_descendants "$pid" || true)"
    # shellcheck disable=SC2086
    [ -n "$desc" ] && kill -TERM $desc 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
    local i
    for ((i = 0; i < wait_tenths; i++)); do
      pid_tree_has_live_procs "$pid" || break
      sleep 0.1
    done
    if pid_tree_has_live_procs "$pid"; then
      desc="$(collect_descendants "$pid" || true)"
      # shellcheck disable=SC2086
      [ -n "$desc" ] && kill -KILL $desc 2>/dev/null || true
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi

  if [ -n "$pid" ]; then
    wait "$pid" 2>/dev/null || true
  fi
}

start_tail() {
  set -m
  (cd "$WORK" && exec "$WRANGLER" tail "$NAME-ingest" --format json </dev/null >"$WORK/tail.jsonl" 2>"$WORK/tail.err") &
  TAIL_PID=$!
  set +m
  TAIL_PGID="$(proc_pgid "$TAIL_PID")"
}

stop_tail() {
  [ -n "$TAIL_PID" ] || [ -n "$TAIL_PGID" ] || return 0
  stop_proc_group "$TAIL_PID" "$TAIL_PGID" 50
  TAIL_PID=""
  TAIL_PGID=""
}

run_fg() {
  local out="$1"
  local err="$2"
  shift 2
  set -m
  if [ "$out" != "-" ] && [ "$err" != "-" ]; then
    "$@" </dev/null >"$out" 2>"$err" &
  elif [ "$out" != "-" ]; then
    "$@" </dev/null >"$out" &
  elif [ "$err" != "-" ]; then
    "$@" </dev/null 2>"$err" &
  else
    "$@" </dev/null &
  fi
  FG_PID=$!
  set +m
  FG_PGID="$(proc_pgid "$FG_PID")"
  local rc=0
  wait "$FG_PID" || rc=$?
  FG_PID=""
  FG_PGID=""
  return "$rc"
}

wait_seconds() {
  run_fg - - sleep "$1"
}

cleanup() {
  if [ "$CLEANUP_DONE" -eq 1 ]; then
    return
  fi
  CLEANUP_DONE=1
  trap '' INT TERM HUP
  stop_proc_group "$FG_PID" "$FG_PGID" 20
  FG_PID=""
  FG_PGID=""
  stop_tail
  if [ "$INSTANCE_CREATED" -eq 1 ] && [ -n "$NAME" ]; then
    echo "== teardown $NAME"
    "${HAPSU[@]}" teardown --name "$NAME" --yes --json >"$WORK/teardown.json" 2>"$WORK/teardown.err" || true
    node -e '
      const t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      console.log(JSON.stringify({ ok: t.ok, deleted: t.deleted, leftovers: t.leftovers, warnings: t.warnings }, null, 2));
    ' "$WORK/teardown.json" || cat "$WORK/teardown.err" 2>/dev/null || true
    echo "== account listing for $NAME after teardown"
    curl -sf -H "authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/durable_objects/namespaces?per_page=1000" |
      node -e '
        let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
          const left = JSON.parse(s).result.filter((n) => (n.name ?? "").startsWith(process.argv[1]) || (n.script ?? "").startsWith(process.argv[1]));
          console.log(`Durable Object namespaces named ${process.argv[1]}*: ${left.length}`);
        });
      ' "$NAME" || echo "namespace listing failed"
    "${HAPSU[@]}" status --name "$NAME" --json 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).resources.filter(x=>x.state!=="MISSING"&&x.state!=="-");console.log(`status: resources still present: ${JSON.stringify(r)}`)})' || true
  fi
  [ -n "$WORK" ] && rm -rf "$WORK"
}

on_signal() {
  case "$1" in
    INT)  exit 130 ;;
    TERM) exit 143 ;;
    HUP)  exit 129 ;;
    *)    exit 1 ;;
  esac
}

trap cleanup EXIT
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM
trap 'on_signal HUP' HUP

NAME="hapsu-quota-$(node -e 'const a="abcdefghijklmnopqrstuvwxyz0123456789",c=require("crypto");let s="";for(let i=0;i<6;i++)s+=a[c.randomInt(a.length)];console.log(s)')"
echo "== init $NAME (100 MB/day, 1 GB/hour per key)"
INSTANCE_CREATED=1
run_fg "$WORK/init.json" "$WORK/init.err" \
  "${HAPSU[@]}" init --name "$NAME" --single-token --teardown-on-failure --json --quota-daily 100MB --quota-hourly 1GB \
  || { tail -30 "$WORK/init.err" 2>/dev/null || true; exit 1; }
read_init() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(eval("j."+process.argv[2]))' "$WORK/init.json" "$1"; }
NAME="$(read_init instance)"
URL="$(read_init urls.ingest)"
HAPSU_WRITE_KEY="$(read_init credentials.write_key)"
HAPSU_WRITE_KEY_2="hk_$(node -e 'console.log(require("crypto").randomBytes(20).toString("hex"))')"
export HAPSU_WRITE_KEY HAPSU_WRITE_KEY_2
echo "instance $NAME, ingest $URL, quota $(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const {object_name,...q}=j.quota;console.log(JSON.stringify(q))' "$WORK/init.json")"

echo "== second write key"
# `hapsu keys import` adds to the INGEST_WRITE_KEYS variable (one settings call, no redeploy).
node -e 'console.log(JSON.stringify({[process.env.HAPSU_WRITE_KEY]:"default",[process.env.HAPSU_WRITE_KEY_2]:"second"}))' |
  "${HAPSU[@]}" keys import --name "$NAME" --yes >/dev/null
wait_seconds 20

echo "== wrangler tail $NAME-ingest"
start_tail
wait_seconds 15
START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "== quota-check"
run_fg "$WORK/check.json" - \
  node --experimental-strip-types apps/ingest/scripts/quota-check.ts --url "$URL" \
  --daily-budget "$DAILY_BYTES" --tail-file "$WORK/tail.jsonl" --json || true
stop_tail
END="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "== Durable Object requests from GraphQL Analytics ($START .. $END)"
wait_seconds 60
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
