# segment-analytics-python 2.4.0: live contract recordings

Originally recorded by the live contract suite (`pnpm harness record segment python`,
`apps/ingest/contract/`) driving the real SDK through a recording proxy in front of the local
Worker, and now stored in Format 2 (`format: 2`, `sender`, `received_at`, `request`, `response`)
alongside the archived 2.4.0 captures in this directory. Keys are the fake fixture key
`FAKE_WRITE_KEY_python`; `host`, `content-length`, and `connection` are dropped.

Shapes beyond the archived `batch-all-types-gzip.json` / `batch-numeric-ids-plain.json` files:

- `batch-all-types-non-ascii-plain.json`: every call type in one uncompressed batch, with Korean
  and emoji event names and property keys/values, numeric `user_id` / `anonymous_id`, and an
  explicit `messageId` on every call.
- `batch-retry-after-503-plain.json`: the SDK's second attempt after a 503 (regenerable with
  `pnpm harness record segment python --mode faults`). Same batch as the first attempt, plus the
  `X-Retry-Count: 1` header, which only retries carry.

Replayed on every commit by `apps/ingest/test/harness-replay.test.ts` (Layer 1 invariants and
Layer 3 golden rows).
