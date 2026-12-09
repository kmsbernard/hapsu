# H14 · PostHog Capture v1 SDK recordings (Python & Node)

Recorded on December 9, 2026 against the local manifest-driven stub proxy (`upstream: "stub"`, synthetic fixture keys, zero live vendor calls). React Native (`posthog-react-native` 5.1.0) senders are registered in the PostHog manifest and the reproducible 5.1.0 sample-app build config is prepared under `poc/5/rn-recorder/app/variants/posthog-v1/`; iOS Simulator and Android Emulator recording artifacts are captured on Mac in `#128`.

| Sender | Package & Version | Environment | Fixtures | Results |
|---|---|---|---|---|
| `python-v1` | `posthog==8.15.2` | Python via `uv run --script` against local stub | [Fixtures](../../../fixtures/posthog/python-v1/8.15.2/recorded) (5 Format 2 + 1 `.calls.json`) | [Python 8.15.2 results](../../../apps/ingest/contract/results/posthog-8.15.2.md) |
| `node-v1` | `posthog-node@6.8.3` | Node 24 (`@posthog/core@1.72.0`) against local stub | [Fixtures](../../../fixtures/posthog/node-v1/6.8.3/recorded) (5 Format 2 + 1 `.calls.json`) | [Node 6.8.3 results](../../../apps/ingest/contract/results/posthog-node-6.8.3.md) |
| `rn-android-v1`, `rn-ios-v1` | `posthog-react-native@5.1.0` | Registered in manifest; build config verified (`tsc --noEmit`), Mac recording pending `#128` | Pending `#128` | [RN 5.1.0 build config](../../../poc/5/rn-recorder/app/variants/posthog-v1/README.md) |

Level 1 checks decode, `body_text` integrity, and fake-keys-only on Capture v1 routes and reports them as `unadapted` until `POST /i/v1/analytics/events` (and `/i/v1/ai/events`) land in task I15 (`#64`).

## Observed wire contract differences from legacy PostHog capture

1. **Endpoints**:
   - Analytics capture (`capture`, `identify`, `set`, `set_once`, `group_identify`, `alias`, `$screen`, `capture_exception`): `POST /i/v1/analytics/events`
   - AI capture (`capture_ai` / `captureAi`): `POST /i/v1/ai/events`
   - Feature flags and local evaluation are unchanged (`POST /flags/?v=4`, `GET /flags/definitions`).
2. **Authentication & headers**:
   - Project token is sent exclusively in `Authorization: Bearer <projectToken>` (no `api_key` in the JSON body).
   - Required Capture v1 headers sent by both SDKs: `PostHog-Sdk-Info`, `PostHog-Attempt` (1-based), `PostHog-Request-Id` (UUIDv7, stable across retries of a batch), `PostHog-Request-Timestamp` (RFC 3339, regenerated per attempt).
3. **Batch envelope & event shape**:
   - Envelope: `{"created_at": "<RFC3339>", "batch": [...]}` (no `api_key`, no `sent_at`; `historical_migration` omitted when false).
   - Event object: `{event, uuid, distinct_id, timestamp, session_id?, window_id?, options, properties}`.
   - `$session_id` and `$window_id` are promoted out of `properties` to top-level `session_id` and `window_id`.
   - Legacy option properties (`$ignore_sent_at`, `$process_person_profile`, `$cookieless_mode`, `$product_tour_id`) are removed from `properties` and lifted into `options` (`disable_skew_correction`, `process_person_profile`, etc.). Identify-style events (`$identify`, `$create_alias`, `$groupidentify`, `$set`, `$set_once`) default `options.process_person_profile = true`.
   - `$set` / `$set_once` are carried inside `properties` (never top-level).
   - `$create_alias` direction differs by SDK: Python `alias(previous_id=a, distinct_id=u)` emits `distinct_id = a`, `properties.alias = u`; `posthog-node` `alias({ distinctId: u, alias: a })` emits `distinct_id = u`, `properties.alias = a`.
4. **Compression defaults**:
   - `posthog==8.15.2` (Python) sends **uncompressed** JSON by default unless `capture_compression="gzip"` is configured.
   - `posthog-node@6.8.3` sends **`Content-Encoding: gzip`** by default unless `captureCompression: "none"` is configured.
5. **2xx response contract**:
   - Both SDKs require a JSON object with a `results` map (`{"results": {}}` or `{"results": {"<uuid>": {"result": "ok"}}}`). Absent UUIDs are treated as terminal success.
   - Answering legacy `{"status": 1}` (no `results` key) is treated as a malformed 2xx (terminal, 1 attempt, invokes `on_error`).
   - Per-event `"drop"` is terminal (1 attempt, invokes `on_error`); per-event `"retry"` resends only the tagged UUIDs with the same `PostHog-Request-Id` and incremented `PostHog-Attempt`.

## Fault & retry summary (default SDK config, `max_retries=3`)

| Fault | Python 8.15.2 persistent / transient | Node 6.8.3 persistent / transient | Notes |
|---|---|---|---|
| `400`, `401`, `403`, `413`, `415` | 1 / 1 (dropped) | 1 / 1 (dropped) | Terminal on first attempt; `on_error` invoked |
| `404`, `408`, `429`, `500`, `503` | 4 / 2 ✓ | 4 / 2 ✓ | Retried with jittered backoff (~0.1s, 0.2s, 0.4s); note `404` is retryable in Capture v1 |
| `429` + `Retry-After: 2` | 4 / 2 ✓ (~2.0s delays) | 4 / 2 ✓ (~2.0s delays) | Both SDKs honor `Retry-After` as minimum wait |
| Socket drop | 4 / 2 ✓ | 12 / 2 ✓ | `posthog-node` re-queues unsent transport failures across `flush()` / `shutdown()` cycles (3 × 4 attempts) |

## Reproduction

```bash
# Python 8.15.2 (payloads + faults against local stub)
HAPSU_NO_STORED_AUTH=1 pnpm --filter @hapsu/ingest contract posthog \
  --sender python-v1 --mode faults --upstream stub --out /tmp/ph-py-v1

# Node 6.8.3 (payloads + faults against local stub)
(cd apps/ingest/contract/node && npm ci)
HAPSU_NO_STORED_AUTH=1 node --experimental-strip-types \
  apps/ingest/contract/node/posthog_node_v1_contract.mjs \
  --mode faults --out /tmp/ph-node-v1
```
