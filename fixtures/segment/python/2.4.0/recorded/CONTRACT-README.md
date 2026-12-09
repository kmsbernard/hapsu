# segment-analytics-python 2.4.0: contract recordings

Recorded by the Python contract suite (`pnpm harness record segment python --mode payloads --upstream stub`,
`apps/ingest/contract/sdk/segment_contract.py`) driving the real SDK through the manifest stub proxy
in Format 2 (`format: 2`, `sender`, `received_at`, `request`, `response`) with original wire bytes.
Keys are the fake fixture key `FAKE_WRITE_KEY_python`; only allowlisted request headers are kept.

Scenarios:

- `all-call-types-01.json` + `all-call-types.calls.json`: all-call-types Format 2 journey with
  `hapsu_step` markers (`identify`, `track`, `page`, `screen`, `group`, `alias`).
- `batch-all-types-gzip-01.json`: every call type in one gzip-compressed batch, with `context.ip`,
  anonymous-only track, Korean and emoji event names and property keys/values, numeric
  `user_id` / `anonymous_id`, unnamed page, and an explicit `messageId` on every call.
- `batch-all-types-non-ascii-plain-01.json`: the same 10-call batch uncompressed.

Replayed on every commit by `apps/ingest/test/harness-replay.test.ts` (Layer 1 invariants,
Layer 2 call facts, and Layer 3 golden rows).
