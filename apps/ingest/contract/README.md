# Live SDK contract suite

> **Contributor guide:** Runs the real Python SDKs unmodified against a local `hapsu-ingest` Worker. Self-hosters do not need this directory.

The second tier of brief 6.2 common rule 6: the **real** Python SDKs, unmodified, against
`hapsu-ingest` running locally (discovers every protocol manifest in `@hapsu/harness/protocols`
with a `python-uv` sender: Segment, PostHog legacy & Capture v1, and Mixpanel). Run it whenever a
pinned SDK version changes; it is not part of `pnpm check` or CI (it downloads packages and takes
several minutes).

```bash
pnpm --filter @hapsu/ingest contract            # all Python SDKs (~5 minutes)
pnpm --filter @hapsu/ingest contract segment    # segment-analytics-python only
pnpm --filter @hapsu/ingest contract posthog    # posthog (Python) only
pnpm --filter @hapsu/ingest contract mixpanel   # mixpanel (Python) only
```

Needs Node 22.12+ (the script runs as TypeScript through Node's type stripping), `uv` on
`PATH`, and network access to PyPI on the first run (uv caches the environments afterwards).
The command stops with a message naming what is missing. No Cloudflare account is used.

Exit code 0 means every check passed. Results land in `results/<sdk>-<version>.json` (every
measurement and check) and `results/<sdk>-<version>.md` (the retry table and the differences
from `src/shell/responses.ts`). Format 2 fixtures and `*.calls.json` are written into the run's
scratch output directory (`<out>/fixtures/<protocol>/python/<version>/recorded/`) for review and
promotion into `fixtures/` (pass `--out <dir>` to pick a destination).

To bump an SDK: change the version pin in the `# /// script` header of `sdk/<sdk>_contract.py`,
run the suite, review the diff of `results/` and the new fixture folder, and update the retry
table in `src/shell/responses.ts` if the SDK changed.

## How it works

```
Python SDK ──▶ scenario proxy (run.ts) ──▶ hapsu-ingest (createTestHarness, workerd)
                 │ records every request       │ EVENTS_STREAM / IDENTITY_EDGES_STREAM
                 │ or answers a planned status ▼   overridden by service bindings
                 │                           capture/worker.ts ── logs each record
                 └──── control API ◀──────── harness.getLogs(): rows + ingest.* lines
```

- **Worker.** `run.ts` starts the Worker from `wrangler.jsonc` with wrangler's
  `createTestHarness()`, Cloudflare's current integration-testing API (the Vitest pool stays the
  tool for unit tests). Two copies run: `main` with the configured limits, and `limits` with
  `MAX_BATCH_EVENTS=5` so the real Worker produces a 413. The test `INGEST_WRITE_KEYS` secret
  holds fake keys only.
- **Rows are observable.** Locally a Pipelines binding accepts `send()` and discards the records.
  The harness's `bindingOverrides` replaces both stream bindings with service bindings to
  `capture/worker.ts`, whose `send()` (JS RPC) logs the records. No Worker source changes.
  The same stand-in fails `send()` for two fault projects, so the real Worker answers 503.
- **Proxy.** Each scenario gets its own local proxy port. It forwards to the Worker, or answers
  the first N ingest requests with a planned status and `Retry-After`, in the Worker's own
  error body shape (`{"error": "<code>"}`). It records the time, headers and body of every
  attempt, which gives attempt counts, delays and whether the same batch was resent.
- **SDK scripts.** `sdk/*_contract.py` are uv scripts pinned to one SDK version. They configure
  the SDK only through documented options (`host`, write key or project key, `gzip`,
  `sync_mode`, `on_error`, `secret_key`), make every call type, and assert.

## What is checked

Per SDK:

1. Every call type, gzip on and off, numeric and string IDs, non-ASCII text, and a 250-event
   batch the SDK splits: the SDK reports no error and logs no warning, every request gets 200,
   the Worker sent one row per call with nothing rejected, discarded or quarantined, and the key
   columns match (`event_kind`, `event_name`, `distinct_id`, `platform = 'server'`, device
   columns and `country_code` NULL, `sdk_name`, `sdk_version`), plus the identity edges.
2. A geo control: a raw request that names a client library does get `country_code` locally,
   so the NULL on server SDK rows is a real check, not an absent `request.cf`.
3. Side calls the SDK makes on its own (PostHog `/flags`, local evaluation definitions, remote
   config; Segment Python makes none) answer 200 and leave the SDK quiet.
4. Error statuses 400, 401, 413, 415, 429 with and without `Retry-After`, 500 and 503, each
   persistent (every attempt) and transient (first attempt only), plus the real Worker's 401
   (unknown key), 413 (batch cap) and 503 (`send()` failed), plus `sync_mode`. Recorded:
   attempts, delays, whether the batch was delivered or dropped, duplicates, `on_error` calls,
   exceptions raised to the caller, and SDK log lines (attributed per scenario by thread).

SDK defaults are used except where waiting one out would take very long; every override is
recorded next to its scenario (`config_overrides`, `overrides_reason`). Today that is one:
segment-analytics-python `max_rate_limit_duration` 1800 s → 60 s for the persistent 429 with
`Retry-After` (the default would hold the batch for 30 minutes).

For debugging, `HAPSU_CONTRACT_CASES=<regex>` limits the error-status scenarios to matching IDs;
results from such a run carry `partial_run` and must not be committed.
