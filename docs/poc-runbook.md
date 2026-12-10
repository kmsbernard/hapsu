# Hapsu PoC Execution Runbook — Dedicated Long-Running Machine

> **Historical maintainer runbook:** Used to execute PoC 2 (24-hour soak) and PoC 3 (TTL & GDPR verification), both now complete (see [completed work](./completed-work.md)). Self-hosters do not need this file.
> Audience: An agent running only the PoCs on a dedicated machine that can stay powered on continuously.
> Scope: **PoC 2 (24-hour soak)** and **PoC 3 (TTL & GDPR, same-day main run + ~4 days of follow-up checks)**. PoC 1 is complete (`poc/1/report.md`, verdict `PASS`). Product implementation is out of scope for this document.
> Requirements live in [hapsu-project-brief.md](./hapsu-project-brief.md) §6.8, overall progress in [issue tracking](issue-tracking.md), and working rules in the repo root's `AGENTS.md`.

---

## 1. What This Machine Owns (and Does Not Own)

| In Scope | Out of Scope |
|---|---|
| Provisioning PoC instances, running harnesses, waiting, verifying, and writing reports | Modifying product code (`apps/`, `packages/`) |
| Pushing reports on a dedicated branch | Pushing directly to `main`, making G1 verdicts |
| Recording defects observed during execution in reports | Fixing product defects — log them and notify a human |

You may edit under `poc/` only if the harness itself is broken and cannot execute, and any harness changes must be documented in the report.

## 2. Machine Setup

1. **Tools**: Node 24 (`.nvmrc`, minimum 22.12), pnpm 10, `uv`, Docker (daemon running), `git`, `curl`. Either macOS or Linux works.
2. **Repo**: `git clone`, then `pnpm install` and `pnpm --filter @hapsu/cli build`.
3. **Credentials**: Create `.env` at the repo root with owner-only permissions (`chmod 600 .env`). This file is gitignored.

   ```bash
   CF_ACCOUNT_ID="<account ID>"
   CF_API_TOKEN="<API token>"
   ```

   Required token scopes: R2 Storage Admin Read & Write, Basin Pipelines / Catalog / SQL, Workers Scripts Edit (including Workflows & Containers), Account Analytics Read. A single token has covered all of these so far. Never leave tokens or account IDs in logs, reports, or commits.
4. **Preflight check**: `set -a; . ./.env; set +a; uv run --script poc/lib/provision/provision.py preflight`
5. **Prevent sleep**: Launch long-running jobs with `nohup` plus `caffeinate -i -w <PID>` on macOS, or `systemd-inhibit` / sleep disabled on Linux. `tmux` alone does not prevent sleep.
6. **Before every command**: `set -a; . ./.env; set +a`. Calling the Cloudflare API with Python `urllib` triggers bot blocking (403, code 1010); use `curl` or Node `fetch`.

## 3. Existing Account Resources (Do Not Touch)

Inspect with `uv run --script poc/lib/provision/provision.py list`.

| Resource | Purpose | Rule |
|---|---|---|
| `hapsu-staging-*` instances | Dev machine staging | Never deploy, delete, or load-test |
| Bucket listed in `poc/1/STACK` | PoC 1 100M-row dataset (no pipelines) | Use only if explicitly directed by the PoC 3 harness. Never purge-drop `events_x6` because it shares `events` data files |
| Any other `hapsu-<label>-<6chars>` | Temporary resources from other tasks | Delete only resources you created |

Create instances exclusively via `hapsu init --label <label>`, and store instance names and credentials only under `poc/.state/` (gitignored).

## 4. PoC 2 — 24-Hour Soak

**Goal**: Under 24 hours of load, confirm zero lost acknowledged events, query visibility latency p95 < 150 s, and schema violations blocked at the Worker. Harness details are in `poc/2/README.md`.

**Estimated cost**: $0.15–$1. **Calendar time**: 30 min prep, 15 min rehearsal, 24 h main run, 10 min verification.

### 4.1 Provision Instance

```bash
nvm use            # Node 24 from .nvmrc
set -a; . ./.env; set +a
export CLOUDFLARE_API_TOKEN="$CF_API_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT_ID"
mkdir -p poc/.state/p2 && umask 077
node packages/cli/dist/hapsu.js init --label soak --project soak --single-token --json \
  > poc/.state/soak-instance.json 2> poc/.state/soak-init.log
```

Extract `instance`, `urls.ingest`, and `credentials.write_key` from the output JSON. Never print these values to stdout.

### 4.2 Second Write Key and Run Configuration

The soak uses separate write keys for steady traffic and flood injection. Put a JSON mapping both keys to the same project into the Ingest Worker's `INGEST_WRITE_KEYS` secret. Updating the secret creates a new Worker deployment, so the same command also serves as the deploy trigger for the "traffic during deploys" check.

- `poc/.state/p2/write-keys.json`: `{"<write_key>": "soak", "<new flood key>": "soak"}`
- `poc/.state/p2/redeploy.sh`: `wrangler secret put INGEST_WRITE_KEYS --name <instance>-ingest < poc/.state/p2/write-keys.json`
- `poc/.state/p2/env.sh`: `export` the variables below

| Variable | Value |
|---|---|
| `P2_INGEST_URL` | `urls.ingest` |
| `P2_WRITE_KEY`, `P2_FLOOD_WRITE_KEY` | Both keys |
| `P2_PROJECT_ID` | `soak` |
| `P2_BUCKET` | Instance name |
| `P2_NAMESPACE` | `hapsu` |
| `P2_WORKER_SCRIPT` | `<instance>-ingest` |
| `P2_SQL_TOKEN` | `$CF_API_TOKEN` |
| `P2_DEPLOY_CMD` | `sh poc/.state/p2/redeploy.sh` |
| `P2_TAIL_CMD` | `apps/ingest/node_modules/.bin/wrangler tail <instance>-ingest --format json` |

Run `redeploy.sh` once, then send one test event with each key and confirm HTTP 200.

### 4.3 Rehearsal and Main Run

```bash
N="node --experimental-transform-types --no-warnings"
. poc/.state/p2/env.sh
$N poc/2/soak.ts all --short > poc/.state/p2/rehearsal.log 2>&1     # 10 min + reconciliation
nohup $N poc/2/soak.ts all > poc/.state/p2/run.log 2>&1 &           # 24 hours
```

- Start the main run only if the rehearsal shows **0 lost events, 0 lost edges, visibility p95 < 150 s, and 0 lost during deploy**. Dev-machine rehearsal baseline: 14,702 events / 0 lost, p95 80 s, CPU p50 0.64 ms.
- If the main run dies mid-flight, resume the same run using the `resume --run-dir ...` command logged at the top of `run.log`. Because the ledger lives on disk, loss accounting remains intact.
- Every 6 hours, check `tail -1 poc/.state/p2/run.log` to verify `acked` tracks `requests`.

### 4.4 Known Exceptions (Do Not Count as PoC Failure)

| Item | Reason |
|---|---|
| Rate Limiting fault injections (`ip_rate_limit`, `byte_rate_limit`) reported as "not limited" | Workers Rate Limiting only engages at several multiples of the configured limit (historical decision 11; see [completed work](./completed-work.md)). The harness expectation is wrong; strict spend caps are handled by the DO quota |
| `send_failure` reported as "not run" | Injection mechanism is unverified, so omitted for this run |

Both cause the fault-injection check (C8) to flag as FAIL. Document these reasons in the report and **base the verdict on C3 (event loss), C5 (latency), C6 (schema-violation quarantine), C9 (loss across deploys), C12 (duplicate rate), and C13 (steady traffic responses).** Report edge loss (C4) separately (edges are rebuildable from `events`, so not a brief failure gate).

### 4.5 Wrap-Up

1. The report is written to `poc/2/report.md` and `report.json`. Put the verdict, estimated spend, and the exceptions above at the very top.
2. Tear down the instance: `node packages/cli/dist/hapsu.js teardown --name <instance> --yes`, then confirm your instance name is gone via `provision.py list`.
3. Push the report as described in Section 6.

**If PoC 2 fails**: Losing even a single acknowledged event is a Cloudflare-ingest failure under the brief's decision rules. **Do not delete the instance**—record the lost event IDs, request responses, and timestamps in the report and notify a human.

## 5. PoC 3 — TTL & GDPR Verification

**Harness**: `poc/3/`. Design and rehearsal results are in `poc/3/README.md` and `poc/3/rehearsal/report.md`. Do not reuse PoC 1 data; create a dedicated instance (`hapsu init --label p4`). Follow the latest commands and flags in `poc/3/README.md`.

**What Is Verified** (brief §6.8, PoC 3 row)

- **Same-day gate criteria**: Partition drop (>365d) in < 30 s; two-phase commit while Pipelines advances the snapshot (`snap_changed=True`); deleting a user active over 400 days (brief requires ≥365 days, including PostHog `user_id IS NULL` rows) with shared-device protection; 0 orphan files after commit fault injection; rewritten GB, runtime, and peak memory.
- **Follow-up checks (non-blocking for G1)**: Physical disappearance of old R2 objects after `1d` snapshot expiration (~26 h post-commit) plus re-query at that time (no row resurrection, unchanged valid row counts); S+3+ delete-rewrite path on the day-S partition written directly by Pipelines.

**Schedule and Verdict Rules** (S = start day, estimated cost < $1; follow latest commands in `poc/3/README.md`)

| Phase | Timing | Scope | Gate Impact |
|---|---|---|---|
| 1. Same-day main run | Day S | Provision dedicated instance, load 400 days of history (incl. ~30 TTL-eligible days), run TTL & GDPR workflows and commit fault injection on the same day. **Machine must stay awake** | **This same-day report decides G1** |
| 2. Follow-up Check A | ~26 h after commit | Confirm old R2 objects disappeared after `1d` snapshot expiration and re-query at the same point to confirm 0 target rows and unchanged valid counts | Non-blocking for G1 |
| 3. Follow-up Check B | S+3 onward | On the retained instance, run one more deletion pass targeting the day-S partition written directly by Pipelines through `hapsu-ingest` (deferred on day S by the 48-hour closed-partition rule) | Non-blocking for G1 |
| 4. Teardown | After A & B finish (~4 days) | Tear down instance and confirm zero leftovers via `provision.py list` | — |

Follow-up Checks A & B do not block G1, but if either fails, reopen the defect even after G1 (A impacts the "~3-day physical deletion" promise; B impacts the cleanup job). Keep the instance alive until both A and B finish (~4 days).

**Watch-Outs**

- If the same-day run or Follow-up B lands on Sunday, start before 18:00 UTC or schedule after the weekly cron finishes. The instance's weekly schedule (Sunday 18:37 UTC) also triggers workflows, and a 4-day retention window may cross Sunday 18:37 UTC—plan around it.
- Snapshot expiration retains the 5 most recent snapshots, so keep live traffic running until 6 new snapshots are created after commit.
- Rehearsal baseline (small dataset): TTL 19.5 s; GDPR workflow 151 steps / 56 min / 0 retries; 37 Pipelines commits during a 2,496 s prepare window with `snap_changed=true` succeeding on attempt 1; 0 of 544 target rows remaining; other-user data exact; 0 Parquet orphans across all 3 commit fault modes.
- Three cleanup-job issues surfaced in the earlier rehearsal (`docs/completed-work.md` §7) were fixed on 2026-11-29 (commit `807ec97`) and verified on a disposable stack, though full-scale time savings remain to be measured. Report any remaining directory-marker objects as WARN on commit fault injection. Because ~17 s per-partition step overhead and slow post-commit cleanup lengthen a full-year run, record exact durations if the commit step approaches the 30-minute limit.

**Also record**: Duration of the longest Workflow step, whether the container survived the full run, cold-start times, and peak memory on ~128 MB files. These results decide cleanup-job container command dispatch (historical decision 7; see [completed work](./completed-work.md)).

**If PoC 3 fails**: If *only* concurrent commit (`snap_changed=True`) fails due to a platform limit, that triggers the brief's fallback rule (2-table architecture or deferring GDPR)—record the exact error response in the report and notify a human.

## 6. Reporting Results

- Create branch `poc/results-<YYYYMMDD>`, commit only `poc/2/report.*`, `poc/3/report.*`, and any necessary harness fixes, and push that branch. Never push to `main`.
- Before committing, verify no account IDs, tokens, write keys, or instance credentials appear in the diff (`git diff --cached | grep` against `.env` and `poc/.state/`).
- Follow the PoC report contract in `AGENTS.md`: `report.json` holds per-criterion measurements, thresholds, verdicts, and the overall verdict code; `report.md` puts the verdict at the top.
- Do not soften verdicts. Report any missed criterion plainly with numbers.

## 7. When to Stop and Notify a Human

- Projected cost looks likely to exceed thresholds (PoC 2 > $5, PoC 3 > $10)
- Progress requires deleting or modifying a resource you did not create
- Any data-correctness issue: lost acknowledged events, resurrected deleted rows, or a table referencing missing files
- Insufficient token permissions (name the required scopes)
- The harness behaves differently from documentation so results cannot be trusted

## 8. Expected Account State When Finished

Delete every instance and temporary stack created by this machine, while leaving all pre-existing resources in Section 3 intact. At the end, confirm via `provision.py list` that none of your labels remain and record that check in the report.
