# H5 Mixpanel Acceptance Probes — Observed Vendor Behavior (Decision 1)

- **Date (UTC)**: 2026-12-05 (`16:37:23Z`)
- **Command**: `HAPSU_NO_STORED_AUTH=1 pnpm harness verify mixpanel ingest --level 3 --mode observe`
- **Target**: `mixpanel/scratch` project (US endpoint `https://api.mixpanel.com/track`, raw export `https://data.mixpanel.com/api/2.0/export`)
- **Run ID**: `l3-mxamycy3`
- **Verdict**: `OBSERVED` (12/12 probes sent and read back; 0 credentials, project IDs, or user data recorded)

> This report captures directly measured Mixpanel `/track` responses and `/api/2.0/export` storage outcomes to inform **Mixpanel Plan Decision 1** (`docs/designs/mixpanel-adapter-work-plan.md`) before the Mixpanel adapter (I13) is written.

---

## 1. Measured Probe Results

| Probe ID | Request / Edge Case | HTTP Status | Response Body | Exported Rows | Observed Stored Behavior |
|---|---|---:|---|---:|---|
| `baseline-seconds` | Valid event, integer Unix seconds (`now - 10s`) | `200` | `{"error":null,"status":1}` | `1` | Stored with integer Unix seconds `time` |
| `time-float-seconds` | Float Unix seconds (`now - 9.456s`, Web/Python SDK shape) | `200` | `{"error":null,"status":1}` | `1` | Accepted; exported `time` is integer Unix seconds (fractional seconds dropped/rounded) |
| `time-milliseconds` | Integer Unix milliseconds (`now*1000 - 8000`, RN SDK shape) | `200` | `{"error":null,"status":1}` | `1` | Accepted; auto-converted from ms to integer Unix seconds |
| `time-iso-string` | ISO-8601 string (`2026-12-05T...Z`) | `200` | `{"error":null,"status":1}` | `1` | Accepted; parsed and stored as integer Unix seconds |
| `time-old-6-days` | Timestamp 6 days in the past (outside `/track` 5-day window) | `200` | `{"error":"time, 6.0 days in the past (max 5.0)","status":0}` | `0` | Rejected in body (`status: 0`), **not** HTTP 400; 0 rows stored |
| `time-future-1-hour` | Timestamp 1 hour in the future (`now + 3600s`) | `200` | `{"error":null,"status":1}` | `1` | Accepted and **clamped to server receive time** (`time ≈ nowSec`, not `nowSec + 3600`) |
| `duplicate-insert-id` | Batch of 2 events with identical `$insert_id` (`seq: 1`, `seq: 2`) | `200` | `{"error":null,"status":1}` | `1` | Deduplicated to 1 exported row (`seq: 2` retained in this run) |
| `unknown-token-verbose` | `POST /track?verbose=1` with unknown 32-hex token | `200` | `{"error":null,"status":1}` | `0` | **HTTP 200 `{error: null, status: 1}`**; silently dropped (0 rows stored) |
| `unknown-token-quiet` | `POST /track` (no `verbose=1`) with unknown 32-hex token | `200` | `1` | `0` | **HTTP 200 `1`**; silently dropped (0 rows stored) |
| `malformed-json-verbose` | `POST /track?verbose=1` with `{not-valid-json` | `200` | `{"error":"data, missing or empty","status":0}` | `0` | **HTTP 200 `{error: "data, missing or empty", status: 0}`** (not HTTP 400) |
| `empty-distinct-id` | `distinct_id: ""` with `$user_id` set | `200` | `{"error":null,"status":1}` | `1` | Accepted; `$user_id` promoted into exported `distinct_id` |
| `identify-event` | `$identify` with `$identified_id` + `$anon_id` | `200` | `{"error":null,"status":1}` | `0` | Accepted (`status: 1`), **not** emitted as a raw event in `/api/2.0/export` |

---

## 2. Key Takeaways for Mixpanel Plan Decision 1 & I13 Adapter

1. **HTTP 200 + `status: 0` vs HTTP 4xx**:
   - Mixpanel `/track` returns **HTTP 200** for unknown tokens (`status: 1` / `1`), malformed JSON (`status: 0`), and timestamps > 5 days old (`status: 0`).
   - Hapsu brief §6.2 common rules specify **fail-closed 401** on unknown write keys and **400** on malformed bodies. Once H3 `--mode faults` measures how `mixpanel-python` and `mixpanel-browser` react to `400` / `401` vs `200 { status: 0 }`, Decision 1 can lock the exact Mixpanel response contract and add the resulting differences to `MIXPANEL_COMPARISON_TABLE`.
2. **Timestamp parsing & window**:
   - Mixpanel `/track` accepts integer Unix seconds, float Unix seconds, integer Unix milliseconds, AND ISO-8601 strings, normalizing all to integer Unix seconds.
   - Events older than 5 days are rejected on `/track`, whereas Hapsu keeps events within 30 days (brief §6.3) — already tracked in `MIXPANEL_COMPARISON_TABLE`.
   - Future timestamps (+1h) are clamped to server receive time by Mixpanel.
3. **Deduplication & identity**:
   - Duplicate `$insert_id` collapses to 1 row in Mixpanel export; Hapsu streams both rows with identical `event_id` for query-time dedup (brief §6.2).
   - Empty `distinct_id` with `$user_id` succeeds and promotes `$user_id` to `distinct_id` (matches Mixpanel Plan §2.3 fallback order).
   - `$identify` returns `200 { status: 1 }` without appearing in raw event export (handled inside Mixpanel's identity graph).
