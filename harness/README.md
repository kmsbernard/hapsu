# Hapsu Verification Harness

> **Contributor & maintainer guide:** For testing ingest adapters and history imports. Self-hosters do not need this directory — start with [`docs/guides/getting-started.md`](../docs/guides/getting-started.md).

Protocol-agnostic verification harness for Hapsu's ingest adapters (SDK protocols and webhook sources) and history imports.

- **Design & guarantees:** [docs/designs/protocol-verification-harness.md](../docs/designs/protocol-verification-harness.md)
- **Agent invariants & safety rules:** [AGENTS.md](../AGENTS.md)
- **Task status:** [GitHub issues](https://github.com/kmsbernard/hapsu/issues) ([issue workflow](../docs/issue-tracking.md))

---

## Quickstart

Use Node 24 (`.nvmrc`) and set `HAPSU_NO_STORED_AUTH=1` in automated or agent sessions so personal `hapsu auth` credentials are never touched:

```bash
nvm use
export HAPSU_NO_STORED_AUTH=1

# 1. Inspect local tools, state directory, and which cells can run here
pnpm harness preflight

# 2. Run all offline Level 1 ingest checks (replay, golden rows, conformance, self-test)
pnpm harness check

# 3. Verify one service cell through the uniform entry point
pnpm harness verify posthog ingest --level 1
pnpm harness verify posthog import --level 1
```

---

## The 6-Cell Verification Grid

Every service shares the same two axes (`ingest` and `import`) across three levels:

| Level | `ingest` | `import` | External accounts / cost |
|---|---|---|---|
| **1** | Offline replay of committed fixtures through the real `hapsu-ingest` Worker (Layer 1 invariants, Layer 2 call facts, Layer 3 golden `.rows.json`), manifest conformance, and §12 self-test | Offline replay of committed export fixtures through the stored-event normalizer + bidirectional live-Worker parity (Check C) | None (runs in CI on every commit) |
| **2** | Live local SDK recording against the real local `hapsu-ingest` Worker (or stub when no adapter exists yet) | Round-trip export of a closed seeded UTC day from the vendor `seeded` project through the stored-event normalizer (Check B) | `ingest`: none · `import`: vendor `seeded` read-only |
| **3** | Live vendor acceptance probes sent to the vendor `scratch` project and diffed against local `hapsu-ingest` across 7 dimensions with a value-pinned waiver table (Check A; `observe` mode before an adapter exists) | Full `hapsu import` into a temporary Cloudflare `hapsu-` instance with idempotency rerun and teardown (Check D, `e2e/src/run.ts --only import`) | `ingest`: vendor `scratch` (free) · `import`: **cost-incurring CF run (requires recorded human approval)** |

### Current Service Coverage

| Service | `ingest` L1 | `ingest` L2 | `ingest` L3 | `import` L1–L3 |
|---|---|---|---|---|
| `segment` | Full Worker replay | Automated (`python`, `web`); RN runs on the Mac agent | `diff` mode vs `segment/scratch` via standing H13 webhook receiver Worker (`harness/services/segment/receiver/README.md`) | `no tool` (planned) |
| `posthog` | Full Worker replay | Automated (`python`, `web`); RN runs on the Mac agent | `diff` mode vs `posthog/scratch` | L1 ready (`v1/2026-12-05` and `v2/2026-12-07` both recorded) · L2 PASS on both seed days: `2026-12-05` (`v1`, 10/10 events, 2/2 edges) and `2026-12-07` (`v2`, 9/9 events, 2/2 edges, [#84](https://github.com/kmsbernard/hapsu/issues/84)) · L3 first live PASS on `2026-12-08` against seed day `2026-12-05`; each run needs the cost approval in `approvals.json` |
| `mixpanel` | Full Worker replay | Automated (`python`, `web`); RN runs on the Mac agent | `diff` mode vs `mixpanel/scratch` (PASS on `2026-12-09`, [report](./services/mixpanel/i14-diff-report.md)) | L1 passes offline on a sanitized live recording from `mixpanel/scratch` (`fixtures/mixpanel/export/v2/2026-12-12.*`, seed v2, `origin: "recorded"`) with a profile snapshot check · L2 PASS on seed day `2026-12-12` (`v1`, 5/5 events, 2 edges, [evidence](../docs/evidence/mixpanel-import-proof.md)) · L3 PASS on `2026-12-15` against seed day `2026-12-12` (one disposable instance, 0.095 USD estimated, `leftovers: []`, [#246](https://github.com/kmsbernard/hapsu/issues/246)); each run needs the cost approval in `approvals.json` |
| `revenuecat` | Full Worker replay (3 recorded deliveries from 2026-12-10, replayed without a `signing_secret` because the vendor secret is not committed, and 10 constructed signed fixtures) | Local webhook recorder on a throwaway project. A Test Store purchase delivers `INITIAL_PURCHASE` with no person present ([report](https://github.com/kmsbernard/hapsu/blob/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/poc/5/rn-recorder/results/runs/20261210T022921Z-revenuecat-l2-129/report.md)); `TEST` and HMAC signing need a person in the dashboard ([signed run](https://github.com/kmsbernard/hapsu/blob/ebb2978a161ddcdffc8c6ef9bd03ddf075eb74d4/poc/5/rn-recorder/results/runs/20261210T031829Z-revenuecat-l2-129/report.md)). A designated approver approves the project and any tunnel within the project's cost ceiling. `BLOCKED_NEEDS_HUMAN` only for a step with no agent path | `n/a` (vendor is the sender) | `n/a` (non-goal) |

---

## Which Check Belongs to Which Change

| Task | Inner loop (seconds to minutes) | Before review | Needs a person |
|---|---|---|---|
| **Record a new protocol before its adapter exists** | Write the wire part of the manifest and a driver; `pnpm harness record <protocol> --mode payloads --upstream stub`; read unknown requests | `pnpm harness record <protocol> --mode faults` | Native senders: the dev Mac (simulator or emulator), not a person |
| **Implement an adapter from recordings** | `pnpm harness inventory <protocol>`; write brief mapping-table tests; `pnpm harness check` until layers 1–2 pass | First `pnpm harness rows update --first-gen --reason "..."`; record against real Worker; `verify <service> ingest --level 3` | Mapping questions the brief does not answer |
| **Change a mapping rule** | Edit; `pnpm harness check` prints grouped diff; confirm groups are intended; `pnpm harness rows update --expect <cols> --reason "..."` | `verify <service> ingest --level 3` if changing time, duplicates, or identity | — |
| **React to a new SDK version** | Bump pin in manifest `senders`; record `--mode payloads`; review normalized diff | Record `--mode faults`; commit new fixture dir | The Mac: native senders |
| **Change the import** (`packages/cli/src/import/`, `apps/jobs`) | Local suites (incl. stager → loader parity) and `verify <service> import --level 1` | `verify <service> import --level 2`, then `--level 3` | Recorded cost approval for level 3 |
| **Add a protocol** | First two rows in order; `pnpm harness check` also enforces §6.5 manifest conformance | — | Mapping decision |
| **Add a webhook source** | Manifest with vendor sender; `render` from published samples → constructed fixtures; mapping-table tests; `pnpm harness check` | First `rows update --first-gen --reason "..."` | Test-environment deliveries on a throwaway project |

### Analysis Quality (`pnpm harness quality`)

The grid above checks that the Worker stores what the spec says. A separate check asks whether the stored rows answer product questions correctly: it simulates an app, replays it through the real Worker for each protocol, and compares what the documented SQL answers with what the simulation knows happened. Run it when you add an adapter, add a route or SDK generation to one, change a mapping rule that touches identity, time or the promoted columns, or change a recipe in `docs/guides/sql-guide.md`. It is not a cell of the grid and uses nothing from `harness/core/` but two encoding helpers. See [quality/README.md](./quality/README.md).

### Adding a Service (Zero Shared-Code Edits)

- **New SDK protocol**: add `harness/protocols/<protocol>/` (`classify`, `decode`, `events`, `findKeys`, `extractUserAgents`, `render`, `stubResponses`, `senders`), register in `harness/protocols/index.ts`, add drivers + brief mapping-table tests. Do not edit `harness/core/`, replay tests, or other manifests.
- **New webhook source**: add `harness/protocols/<source>/` with a `kind: "vendor"` sender and `render` (signing with Web Crypto when signed), add throwaway credentials in `harness/credentials.json`, commit constructed Format 2 fixtures under `fixtures/<source>/webhook/<version>/constructed/`, and run `pnpm harness rows update --first-gen`.
- **New vendor on an existing protocol**: add senders to that protocol's manifest and add a service module under `harness/services/`.
- **New sender runtime**: add a runtime module in `harness/runtimes/`.
- **Oracle comparison / history import**: add `oracle` / `import` (`ImportSpec`) in `harness/services/` without naming any service inside `harness/core/` or `harness/import/`.

### What a Pull Request Must Show

- `pnpm check` passes (including generic Level 1 replay, Layer 3 golden rows, manifest conformance, and §12 self-test).
- Every check that could not run (missing credentials, tools, approval, or a device or dashboard step with no agent path) is reported honestly as not run / `BLOCKED_*`, never as passed.
- CI automatically posts the waiver delta and grouped golden-row changes (or first-generation column distribution) in the job summary; reviewers must inspect it whenever waivers or `.rows.json` files change.

---

## Exit Codes (Honest Reporting)

`pnpm harness verify` (and gated commands) never report an unrun check as passed:

- **`0`** — `PASS` or `OBSERVED`
- **`1`** — `FAIL` or invalid CLI arguments
- **`2`** — `BLOCKED_*` (`BLOCKED_ENV`, `BLOCKED_CREDENTIALS`, `BLOCKED_RATE_LIMIT`, `BLOCKED_STALE_SEED`, `BLOCKED_APPROVAL`, `BLOCKED_NEEDS_HUMAN`) or `UNAVAILABLE` (`no tool`, `n/a`, `unverified`, `planned`)

---

## State Directory Setup (Required Only for Live Vendor / L3 Checks)

Offline Level 1 checks (`check`, `verify ... --level 1`, `inventory`) need no state directory or vendor credentials. Live vendor probes (`ingest --level 3`), sample inventory refresh, seeding, and import Level 2/3 read configuration from outside the repository so worktrees share state and secrets never enter git.

**Resolution order:**
1. `HAPSU_HARNESS_STATE_DIR` (if set)
2. `$XDG_STATE_HOME/hapsu-harness` (if `XDG_STATE_HOME` is set)
3. `~/.local/state/hapsu-harness` (default)

Unit tests never see this directory: the `harness` and `e2e` Vitest setup points `HAPSU_HARNESS_STATE_DIR` at a fresh empty temp directory for every test file, so `pnpm test` cannot reach a vendor whatever is on the machine.

Print starter templates and initialize the directory:

```bash
pnpm harness preflight --templates
mkdir -p ~/.local/state/hapsu-harness
# Create projects.json and credentials.env from the printed templates, then lock permissions:
chmod 600 ~/.local/state/hapsu-harness/credentials.env
pnpm harness preflight
```

Files inside the state directory:
- `projects.json` — maps each service's `scratch`, `seeded`, and read-only `sample` projects. Placeholder values are rejected.
- `credentials.env` — vendor credentials (POSIX mode **must** be `0600` or narrower; wider permissions are refused). Matching environment variables override file values. Never store a write credential for a `sample` project.
- `approvals.json` — human cost approval record (with USD ceiling) required before `verify <service> import --level 3` touches Cloudflare.
- `ledger/` — hourly request-budget counters and seed idempotency records (`seed-posthog.json`, `seed-mixpanel.json`).
- In GitHub Actions, `import-verify.yml` reads `HARNESS_PROJECTS_JSON`, `HARNESS_APPROVALS_JSON`, and the selected service's seed ledger (`HARNESS_SEED_LEDGER_JSON` for PostHog, `HARNESS_SEED_LEDGER_MIXPANEL_JSON` for Mixpanel) from repository secrets, not variables. The nightly schedule runs PostHog only. Mixpanel Check D runs only on `workflow_dispatch` with `service=mixpanel`, using `HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_USER` / `_SERVICE_SECRET`.
- `samples/` — transient staging directory for bounded `sample` exports; deleted immediately after building the allowlisted shape inventory.

### Vendor Safety Rules

- Write probes **only** to `scratch`. Never send probes to `seeded` or `sample`.
- `seeded` is written exclusively by `pnpm harness seed <service>`.
- `sample` is read-only for data (`posthog/sample` may receive the batch-export runs of an import rehearsal; owner, 2026-12-16, see `AGENTS.md`). Raw exports never leave `samples/` and must never be committed or logged; only the audited allowlisted shape inventory (`harness/services/<service>/sample-inventory.json`) may be committed.
- Never copy vendor credentials or account IDs into the repo, logs, reports, or PR descriptions.

---

## Command Reference

### `pnpm harness preflight`

```bash
pnpm harness preflight [--json] [--templates]
```

Checks local tools (`node`, `uv`, `docker`, `git`, `pyiceberg_venv`, `playwright`), validates the state directory, and prints readiness (`RUNNABLE` / `BLOCKED_*` / `UNAVAILABLE`) for every cell of the 6-cell grid. Does not execute tests or network calls.

### `pnpm harness verify`

```bash
pnpm harness verify <service> ingest|import [--level 1|2|3] [--mode observe|diff] [--out-json PATH]
```

Uniform entry point for every registered service (`segment`, `posthog`, `mixpanel`, `revenuecat`):
- `ingest --level 1` — runs filtered Level 1 replay, manifest conformance, and §12 self-test (labels unadapted protocols explicitly as `wire-only`).
- `ingest --level 2` — runs the automated Python SDK contract recorder (`--mode payloads`, `--upstream worker` if adapted else `stub`) and reports which other senders (`web`, RN) were not run or need a person.
- `ingest --level 3` — runs Check A live against `<service>/scratch` (defaults to `diff` when an adapter exists, `observe` otherwise). Writes step progress to `stderr`, prints the JSON report followed by a one-line verdict summary to `stdout`, and writes pure JSON to `--out-json` when given.
- `import --level 1` — runs `apps/ingest/test/harness-import-replay.test.ts` (Check C export replay + live-Worker parity).
- `import --level 2` — runs Check B against the latest closed seeded day in `<stateDir>/ledger/seed-<service>.json`.
- `import --level 3` — runs Check D (`e2e/src/run.ts --only import --service <service>`) on a temporary Cloudflare instance after verifying `approvals.json`.

### `pnpm harness check`

```bash
pnpm harness check [--protocol P] [--sender S] [--fixture F]
```

Fast offline inner-loop wrapper around `@hapsu/ingest`'s Level 1 replay, conformance, and self-test suites.
- Passing `--fixture <substring>` prints a diagnostic JSON block for each matched fixture: decoded wire body, normalized `events` rows, `identityEdges`, `rejected`/`discarded` counters, and any failures.

### `pnpm harness inventory`

```bash
pnpm harness inventory <protocol|service> [--json] [--refresh-sample --from YYYY-MM-DD --to YYYY-MM-DD --limit N]
```

Inspects committed fixtures and golden rows for a protocol:
- Every observed wire JSON key path (walking all array elements) with value types and sample values.
- Normalized column fill rates and always-NULL columns per sender.
- Committed allowlisted real-world shape inventory when present (e.g., `mixpanel`).
- `--refresh-sample` performs one bounded read-only export from the `sample` project, builds the allowlisted inventory, and immediately deletes the raw export file.

### `pnpm harness record`

```bash
pnpm harness record <protocol> [sender] \
  [--mode payloads|faults] [--upstream stub|worker] \
  [--out DIR] [--port N] [--profiles desktop,iphone,android] \
  [--scenario NAME] [--tls|--no-tls] [--interactive|--unattended] [--timeout SEC] \
  [--confirm-live|--dry-run] [--max-deliveries N] [--until-types A,B] [--require-signature]
```

Unified manifest-driven recorder backed by `createRecorderProxy` (port 0, fail-closed fake-key check, Format 2 output):
- `python-uv` senders: supports `--mode payloads|faults`, `--upstream stub|worker`, `--tls`/`--no-tls`.
- `web-playwright` senders: drives Chromium/WebKit (`--profiles`, `--mode payloads|faults`) against the stub proxy (explicit `--upstream worker` fails closed with `BLOCKED_ENV`).
- `rn-expo` senders: returns `BLOCKED_NEEDS_HUMAN` (exit 2) by default. `--interactive` drives a simulator, emulator, or device with a person present (see [harness/recorders/rn/CHECKLIST.md](../harness/recorders/rn/CHECKLIST.md)). `--unattended` runs the macOS environment probe (`harness/recorders/rn/agent/env-check.sh`) first, spawns `harness/recorders/rn/recorder/recorder.ts` with `--unattended --fail-closed-keys` (auto-starting `--scenario <id>` or the protocol's default scenario for `--mode`, failing fast with exit `2` / `BLOCKED_ENV` if no compatible scenario exists in `scenarios.json`, and shutting down cleanly with exit `0` only after saving once the Expo in-app driver posts `driver-finished` / `h3-driver-finished`), and enforces a session timeout (`--timeout SEC`, default 600s, max `2147483`s). Launch the Expo dev build with `EXPO_PUBLIC_HAPSU_DRIVE=1` (or `EXPO_PUBLIC_HAPSU_DRIVE_H3=1` for H3 Mixpanel) so the app executes the active scenario against the running recorder. On non-macOS hosts, missing/mismatched required tools (named in the output), unsupported protocol/mode/scenario combinations, or session timeout, it terminates the child process group cleanly and exits `2` with `BLOCKED_ENV`. `--interactive` and `--unattended` cannot be combined. A simulator or emulator recording counts as a device recording (brief amendment 15).
- `vendor` webhook senders (e.g., `revenuecat`): without `--unattended`, starts a local Format 2 webhook receiver and prints the tunnel + throwaway-secret human checklist. `--unattended` is the live recorder for a sender with a live webhook profile in `harness/protocols/` (#129): it needs an explicit `--port`, a fresh `--out` outside the repo, and `--confirm-live` (otherwise `BLOCKED_APPROVAL`, exit 2, nothing bound; `--dry-run` prints the plan only). It checks the state directory (approval, private `credentials.env`, registered `scratch` project) before binding `127.0.0.1`, refuses bad bearer tokens, bad signatures and malformed bodies, never writes a delivery that carries a stored credential or a vendor secret-key pattern, and writes Format 2 `recorded` fixtures, draft `<scenario>.calls.json` files and a secret-free `provenance.json`. It ends on `--until-types A,B`, `--max-deliveries N` (default 50), `--timeout SEC` (default 600) or `SIGINT`/`SIGTERM`, printing `VERDICT: PASS` (0), `INCOMPLETE` (2) or `FAIL` (1). It opens no tunnel; the RevenueCat flow is [revenuecat-l2.md](../docs/runbooks/mac-recording/revenuecat-l2.md).

### `pnpm harness rows update`

```bash
pnpm harness rows update --reason "<why>" [--expect col1,col2] [--first-gen] [--protocol P]
```

Regenerates golden `*.rows.json` snapshots under per-fixture guards:
1. Refuses to write anything if Layer 1 or Layer 2 fails.
2. Existing `.rows.json` files **always** enforce `--expect <cols>` (any diff outside listed columns fails, even when `--first-gen` is passed).
3. Creating brand-new `.rows.json` files requires `--first-gen` and prints the first-generation column distribution.
4. Appends an entry to `fixtures/rows-changelog.json` and runs Biome formatting on written files.

### `pnpm harness seed`

```bash
pnpm harness seed <service> [--dry-run] [--allow-midnight] [--force] [--print-launchd]
```

Delivers one deterministic UTC day slice to `<service>/seeded` and records it in `<stateDir>/ledger/seed-<service>.json`. Refuses personal API keys (`phx_`), blocks within 10 minutes of UTC midnight unless `--allow-midnight` is passed, and is idempotent per UTC day unless `--force` is set.
- **Note (Decision B4, 2026-12-06):** Rather than running a daily cron job, import Checks B and D select the latest closed seeded day from `seed-<service>.json` (readable 48 hours after UTC day close; Check C replays committed export fixtures offline). Re-run `seed` manually when changing the generator version or adding a fresh day.

Refresh a PostHog seed day (manual; B4 is unchanged):

```bash
pnpm harness seed posthog
```

That writes the new day into `<stateDir>/ledger/seed-posthog.json`. For CI (Nightly Import Verification), copy the state-directory file into the repository secret `HARNESS_SEED_LEDGER_JSON`. Do not print the secret, and do not commit it.

The readable horizon is the oldest Check D age that has passed (`observedHorizonDays` in `harness/import/seed-age.ts`). The only measured read so far passed at age 3. `POSTHOG_SEED_HORIZON_ASSUMPTION` is 365 days with `measured: false`: that number is free-plan retention, not the readableDays window, and seed-age prints `horizon unverified` while it stays false. A measured horizon would still return `BLOCKED_STALE_SEED` at horizon − 1 day. The check also returns `BLOCKED_STALE_SEED` when the ledger is missing, unparseable, or for another service. If Check D fails in a stage that reads the seeded export (`import_run`, `verify_rows`, `import_verify`, `import_rerun`) while seed-age said fresh, the report verdict is `BLOCKED_STALE_SEED_SUSPECTED`, which Ops Alert names on the ci-failure issue. A failure in `cf_init`, `wait_tables` or teardown never read the seed and stays `FAIL`.

### `pnpm harness seed-age`

```bash
pnpm harness seed-age [--service posthog] [--json] [--out PATH]
pnpm harness seed-age observe [--service NAME] --seed-age-json PATH --report PATH --log PATH
```

Prints `seed-age: service=… day=… age_days=… days_remaining=… horizon_days=… verdict=…`. While the horizon assumption is unverified it also prints `horizon unverified: assumed_days=… measured=false source=…`. Exit `0` on `PASS` and `2` on `BLOCKED_STALE_SEED`. Preflight prints both lines and folds the seed-age line into import Level 2 for services that support import verification, and into Level 3 once Docker and the cost approval are present. Nightly Import Verification runs seed-age before Check D. After Check D it appends one observation, `seed-observation: day=… age_days=… verdict=PASS|FAIL observed_horizon_days=…`, to the job summary and uploads the service's own log (`seed-age-observations` for PostHog, `seed-age-observations-<service>` for any other; not committed). The effective horizon is the oldest `PASS` age in that service's log plus that service's measured reads: PostHog's age-3 read counts only for PostHog, and Mixpanel has none yet. Each service's horizon assumption and measured reads live in `harness/services/seed-age-profiles.ts`.

### `pnpm harness measure mixpanel-import`

```bash
pnpm harness measure mixpanel-import [--confirm-live] [--only STEPS] [--out PATH] [--markdown] \
  [--days N] [--profiles N] [--memory-profiles N] [--session-waits 60,300,900] [--empty-day YYYY-MM-DD]
```

The live Mixpanel measurements for the import design ([remote-mixpanel-import.md](../docs/designs/remote-mixpanel-import.md) §3.8). Without `--confirm-live` it prints the plan, sends nothing and exits `2`. With it, each step writes synthetic data to `mixpanel/scratch` only and reads it back. Steps: `send-events`, `export-scan`, `empty-gzip`, `profiles-seed`, `profiles-query`, `session-expiry`, `consumer-role`, `profiles-memory`. `profiles-query`, `session-expiry` and `consumer-role` read the profiles that `profiles-seed` writes under this invocation's run ID, so the command refuses them unless `profiles-seed` (and, for the last two, `profiles-query`) are in the same invocation. `profiles-query` first polls `/engage` (30, 60, 120, 240 and 480 s) until the seeded profiles are indexed; if they never are, it and the steps after it report `BLOCKED_ENV` without measuring. `profiles-memory` is local and uses no run ID. Any 429 stops the run, as does a 401 or 403 to the scratch account (the Consumer-role step records its own 401/403 as its answer). `/track` writes carry `ip=0`. Credentials come from the state directory (`HAPSU_HARNESS_MIXPANEL_SCRATCH_{TOKEN,SERVICE_USER,SERVICE_SECRET}`, plus optional `_CONSUMER_USER` / `_CONSUMER_SECRET` for the Consumer-role step). The report holds only sanitized facts: counts, key names, shape classes, status codes and timings. Each step's fields are allow-listed (`STEP_RESULT_FIELDS`), vendor numbers are narrowed, and every string is redacted (secrets in all their forms, including the Basic token, then emails, IPv4 and IPv6 addresses and long tokens) before it is cut to length. It never holds IDs, emails, tokens or property values. It ran on `mixpanel/scratch` on 2026-12-12; the results are in §3.8.1 of that design and the maintainer's decisions on them in §3.8.2. Live Check B and Check D on a seeded day are tracked in [#246](https://github.com/kmsbernard/hapsu/issues/246).

### `pnpm harness drift`

```bash
pnpm harness drift [--protocol P] [--sender S] [--candidate-dir DIR] [--baseline-dir DIR] \
  [--record-scratch] [--same-pin] [--mode payloads|faults] [--profiles LIST] \
  [--no-worker-replay] [--check-versions-only] [--json] [--markdown] [--out-json PATH]
```

Checks PyPI/npm for newer SDK versions against pinned manifest versions, and supports:
- `--check-versions-only`: registry version check only (used by the weekly CI schedule).
- `--record-scratch [--mode payloads|faults] [--same-pin] [--profiles LIST]`: installs unpinned latest (or same-pin) web (`web-playwright`) and Python (`python-uv`) SDK versions into a temporary scratch directory without mutating repo files, checks baseline vs candidate scenario-coverage alignment, replays candidate fixtures offline through the local Miniflare `hapsu-ingest` Worker for canonical row and fault comparison, and cleans up scratch artifacts.
- `--candidate-dir DIR [--baseline-dir DIR]`: compares a pre-recorded candidate directory (e.g. a React Native candidate from the Mac) with automatic offline Worker row replay (pass `--no-worker-replay` to skip Worker replay).
- Senders marked with `pinnedLegacyReason` (e.g., `segment/rn-legacy`) report `NOT_MONITORED` without querying registries.
- Never commits fixtures, bumps version pins, or opens PRs; CI (`.github/workflows/harness-drift.yml`) opens/updates an issue on `UPDATE_AVAILABLE`, `NATIVE_UPDATE_DUE`, `NEEDS_REVIEW`, or `BROKEN` (brief amendments 14 & 15). The weekly schedule stays strictly `--check-versions-only`, while manual `workflow_dispatch` supports `check_versions_only=false` for automated scratch re-recording. For a React Native sender, passing `--candidate-dir` runs the full normalized snapshot comparison (with offline Worker replay unless `--no-worker-replay` is set) against the committed baseline instead of stopping at `NATIVE_UPDATE_DUE`; without `--candidate-dir`, a newer RN SDK reports `NATIVE_UPDATE_DUE` and opens the `sdk-drift` issue.

### `pnpm harness ci-summary`

```bash
pnpm harness ci-summary [--base <ref>]
```

Prints a Markdown summary of waiver deltas (new/changed `uncovered`, `calls`, `expect`, comparison tables) and grouped golden-row changes relative to `--base` (default `origin/main`). Automatically appended to `$GITHUB_STEP_SUMMARY` in CI.

---

## Common Recipes

### Debug a single fixture while editing an adapter

```bash
HAPSU_NO_STORED_AUTH=1 pnpm harness check --protocol revenuecat --fixture initial-purchase
```

### Update golden rows after an intentional mapping change

```bash
# 1. Inspect grouped failures first
HAPSU_NO_STORED_AUTH=1 pnpm harness check

# 2. Regenerate only for the intended column(s)
HAPSU_NO_STORED_AUTH=1 pnpm harness rows update \
  --expect page_path,view_name \
  --reason "Align screen view_name fallback with brief 6.3"

# 3. Preview what reviewers will see in CI
HAPSU_NO_STORED_AUTH=1 pnpm harness ci-summary --base origin/main
```

### Record a new SDK version into scratch and check drift

```bash
# 1. Check which packages have newer versions
HAPSU_NO_STORED_AUTH=1 pnpm harness drift --check-versions-only

# 2. Record into an isolated scratch directory (leaves fixtures/ untouched)
HAPSU_NO_STORED_AUTH=1 pnpm harness record mixpanel python --mode payloads --upstream stub --out /tmp/mp-scratch
```

### Run live PostHog acceptance diff against PostHog Cloud (`scratch`)

```bash
HAPSU_NO_STORED_AUTH=1 pnpm harness verify posthog ingest --level 3 --out-json /tmp/posthog-l3.json
```

---

## Layout

```text
harness/
├── cli/            CLI entry points (preflight, verify, record, inventory, rows-update, drift, ci-summary, recorder-proxy)
├── core/           Web-Standard shared library (types, fixture loaders, Layer 1-3 checks, conformance, oracle runner, drift engine)
├── protocols/      Per-protocol manifests (segment, posthog, mixpanel, revenuecat)
├── services/       Per-vendor modules (oracle probes, comparison tables, import specs, sample inventories)
├── runtimes/       Sender runtime descriptors (python-uv, web-playwright, rn-expo, vendor-webhook)
├── import/         Protocol-agnostic seed & Check B / Check C runners
├── quality/        Simulated-app & documented-SQL analysis quality check (`quality/README.md`)
├── reporters/      Vitest Level 1 reporter
├── test/           Harness unit tests (`pnpm --filter @hapsu/harness test`)
└── credentials.json  Fake test write keys & throwaway webhook credentials shared across tests and recorders
```
