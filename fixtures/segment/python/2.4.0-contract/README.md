# segment-analytics-python 2.4.0: live contract recordings

Written by the live contract suite (`pnpm --filter @hapsu/ingest contract segment`,
`apps/ingest/contract/`), which drives the real SDK through a recording proxy in front of the
local Worker. Same file shape as `../2.4.0/` (`method`, `path`, `headers`, `receivedAt`, decoded
`body`, `sdk`), plus `note`. Keys are the fake fixture key `FAKE_WRITE_KEY_python`; the SDK was
given it directly, so nothing needed redacting. `host`, `content-length` and `connection` are
dropped.

Shapes the `2.4.0/` recordings do not cover:

- `batch-all-types-non-ascii-plain.json`: every call type in one uncompressed batch, with Korean
  and emoji event names and property keys/values, numeric `user_id` / `anonymous_id`, and an
  explicit `messageId` on every call.
- `batch-retry-after-503-plain.json`: the SDK's second attempt after a 503. Same batch as the
  first attempt, plus the `X-Retry-Count: 1` header, which only retries carry.

Not wired into the replay tests yet; that is a follow-up for the Worker tests' owner.
