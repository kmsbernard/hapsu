# Hapsu Verification Harness

Protocol-agnostic verification harness for Hapsu's ingest adapters (SDK protocols and webhook sources) and history imports.

- **Design & guarantees:** [docs/designs/protocol-verification-harness.md](../docs/designs/protocol-verification-harness.md)
- **Agent rules & task matrix:** [AGENTS.md](../AGENTS.md)
- **Task status:** [docs/work-plan.md](../docs/work-plan.md) (Track H)

---

## Quickstart

Use Node 24 (`.nvmrc`) and set `HAPSU_NO_STORED_AUTH=1` in automated or agent sessions so personal `hapsu auth` credentials are never touched:

```bash
nvm use
export HAPSU_NO_STORED_AUTH=1

# 1. Inspect local tools, state directory, and which cells can run here
pnpm harness preflight

# 2. Run all offline Level 1 checks (replay, golden rows, conformance, self-test)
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
| `segment` | Full Worker replay | Automated (`python`, `web`); RN needs a person | `unverified` (Free plan has no Export API; H13 awaits read-back decision) | `no tool` (planned) |
| `posthog` | Full Worker replay | Automated (`python`, `web`); RN needs a person | `diff` mode vs `posthog/scratch` | L1 ready · L2/L3 wait for closed seeded day (`2026-12-08` UTC) & L3 cost approval |
| `mixpanel` | Wire-only (no adapter yet) | Automated (`python`, `web`, stub); RN needs a person | `observe` mode vs `mixpanel/scratch` | `no tool` (planned) |
| `revenuecat` | Full Worker replay (constructed fixtures) | Local webhook recorder (`BLOCKED_NEEDS_HUMAN` to trigger dashboard/sandbox deliveries) | `n/a` (vendor is the sender) | `n/a` (non-goal) |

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
- `ledger/` — hourly request-budget counters and seed idempotency records (`seed-posthog.json`).
- `samples/` — transient staging directory for bounded `sample` exports; deleted immediately after building the allowlisted shape inventory.

### Vendor Safety Rules

- Write probes **only** to `scratch`. Never send probes to `seeded` or `sample`.
- `seeded` is written exclusively by `pnpm harness seed <service>`.
- `sample` is strictly read-only. Raw exports never leave `samples/` and must never be committed or logged; only the audited allowlisted shape inventory (`harness/services/<service>/sample-inventory.json`) may be committed.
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
- `ingest --level 3` — runs Check A live against `<service>/scratch` (defaults to `diff` when an adapter exists, `observe` otherwise). Writes step progress to `stderr` and the full JSON report to `stdout` (and `--out-json` if given).
- `import --level 1` — runs `apps/ingest/test/harness-import-replay.test.ts` (Check C export replay + live-Worker parity).
- `import --level 2` — runs Check B against the latest closed seeded day in `ledger/seed-<service>.json`.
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
  [--scenario NAME] [--tls|--no-tls] [--interactive]
```

Unified manifest-driven recorder backed by `createRecorderProxy` (port 0, fail-closed fake-key check, Format 2 output):
- `python-uv` senders: supports `--mode payloads|faults`, `--upstream stub|worker`, `--tls`/`--no-tls`.
- `web-playwright` senders: drives Chromium/WebKit (`--profiles`, `--mode payloads|faults`) against the stub proxy (explicit `--upstream worker` fails closed with `BLOCKED_ENV`).
- `rn-expo` senders: returns `BLOCKED_NEEDS_HUMAN` by default; pass `--interactive` when driving a real device or emulator (see [poc/5/rn-recorder/CHECKLIST.md](../poc/5/rn-recorder/CHECKLIST.md)).
- `vendor` webhook senders (e.g., `revenuecat`): starts a local Format 2 webhook receiver and prints the tunnel + throwaway-secret human checklist.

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
- **Note (Decision B4, 2026-12-06):** Rather than running a daily cron job, import Checks B/C/D select the latest closed seeded day from `seed-posthog.json` (readable 48 hours after UTC day close). Re-run `seed` manually when changing the generator version or adding a fresh day.

### `pnpm harness drift`

```bash
pnpm harness drift [--protocol P] [--sender S] [--candidate-dir DIR] \
  [--check-versions-only] [--json] [--markdown] [--out-json PATH]
```

Checks PyPI/npm for newer SDK versions against pinned manifest versions and compares normalized recordings when `--candidate-dir` is supplied.
- Senders marked with `pinnedLegacyReason` (e.g., `segment/rn-legacy`) report `NOT_MONITORED` without querying registries.
- Never commits fixtures, bumps version pins, or opens PRs; CI (`.github/workflows/harness-drift.yml`) opens/updates an issue only on `NEEDS_REVIEW` or `BROKEN`.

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
├── reporters/      Vitest Level 1 reporter
├── test/           Harness unit tests (`pnpm --filter @hapsu/harness test`)
└── credentials.json  Fake test write keys & throwaway webhook credentials shared across tests and recorders
```
