# PostHog SDK request fixtures

One Format 2 JSON file per HTTP request an SDK makes (`format: 2`, `sender`, `received_at`,
`client_ip`, `request`, `response`; see
[docs/designs/protocol-verification-harness.md](../../docs/designs/protocol-verification-harness.md#71-format-2))
under `fixtures/posthog/<sender>/<version>/<origin>/`. Replayed by
`apps/ingest/test/harness-replay.test.ts`, `apps/ingest/test/adapters/posthog/`, and
`apps/ingest/test/shell/`.

Every key is fake: `phc_FAKE…` for project keys, `phx_FAKE…` for the personal key.

## `python/7.91.4/recorded/`: recorded

Recorded from the real `posthog` Python package, version 7.91.4 (the latest 7.x; V0 capture
mode, the default), on CPython 3.12.
The server answered `/batch/` with `{"status": 1}` and `/flags` with an empty flag set, the same
fixed answers the adapter gives. Absolute paths in `$exception` stack frames are rewritten to
`/repo/...`. Host values (`$os`, `$os_version`, `$python_version`) are those of the machine that
recorded them.

- **Regenerable via `pnpm harness record posthog python`** (`apps/ingest/contract/sdk/posthog_contract.py`, emits Format 2 into scratch):
  `all-call-types` (with `*.calls.json`), `batch-all-call-types-plain`, `ai-batch-all-call-types-plain`,
  and `remote-config`.
- **Archived 7.91.4 captures** (migrated to Format 2 on disk; frozen for existing adapter unit tests
  in `apps/ingest/test/adapters/posthog/fixtures.test.ts` until replaced on a future SDK version bump):
  `alias-1.json`, `capture-1.json`, `capture_exception-1.json`, `capture_groups_session-1.json`,
  `capture_gzip-1.json`, `capture_personless-1.json`, `capture_send_feature_flags-*.json`,
  `feature_enabled-*.json`, `group_identify-1.json`, `identify_manual-1.json`,
  `local_evaluation-*.json`, `set-1.json`, `set_once-1.json`.

What the recording shows:

- Events go to `POST /batch/` only, with `Content-Type: application/json`. Compression is the
  `Content-Encoding: gzip` header; no query parameter.
- The batch `sent_at` key is `sent_at`, at the top level of the body next to `api_key` and
  `historical_migration`. There is no per-event `sent_at` and no `offset`.
- `set()` / `set_once()` put `$set` / `$set_once` at the top level of the event, not in
  `properties`.
- Every event carries `$lib: "posthog-python"`, `$is_server: true` and `$geoip_disable: true`;
  `capture()` adds the host's `$os`, `$os_version`, `$python_runtime`, `$python_version`.
- 7.x has no `identify()`. `identify_manual` sends `$identify` through `capture()`.
- Side calls: `POST /flags/?v=4` for flag reads and `send_feature_flags=True`;
  `GET /flags/definitions?token=…&send_cohorts` with a Bearer personal key for local
  evaluation. Nothing is called at start-up.

## React Native 4.87.3 recordings

| Directory | Device | Requests |
|---|---|---:|
| [rn-android/4.87.3/recorded-android/](rn-android/4.87.3/recorded-android/) | Android 16 emulator | 24 |
| [rn-ios/4.87.3/recorded-ios/](rn-ios/4.87.3/recorded-ios/) | iPhone 17 simulator, iOS 27.2 | 25 |

These first-attempt successes cover startup, baseline, identity and lifecycle requests,
including `GET /array/<token>/config` and `POST /flags/?v=2`. The Android recorder finished
13/13 scenarios. iOS finished 5/12 required scenarios across the two SDKs, with seven retry
scenarios pending after G1. The [recording reports](../../poc/5/rn-recorder/results/README.md)
contain the error and retry measurements.

On both platforms, `identify(B)` after `identify(A)` without `reset()` sent the anonymous UUID
already used for the journey's anonymous event and first identify. The second edge also
starts at that UUID and ends at B. The original claim that `$anon_distinct_id = A` received
the verdict `CONTRADICTED` (`is_previous_user: false`).
[Android identity journey](../../poc/5/rn-recorder/results/posthog-react-native-4.87.3-android.md#identity-journey) · [iOS identity journey](../../poc/5/rn-recorder/results/posthog-react-native-4.87.3-ios.md#identity-journey)

## Constructed samples in `rn-ios/4.87.3/constructed/` and `rn-android/4.87.3/constructed/`

`posthog-react-native` 4.87.3 (the latest 4.x) with `@posthog/core` 1.69.2 was read from the
npm tarballs (TypeScript sources recovered from the published source maps).

These hand-built payloads use illustrative native values. They also exercise inputs absent
from the recordings, including a `$snapshot` in `misc-1.json` and a user-valued
`$anon_distinct_id` in `reidentify-1.json`.

- Events go to `POST /batch/` with `{"api_key", "batch", "sent_at"}`. The body is gzipped with
  `Content-Encoding: gzip` only when the runtime has `CompressionStream` and the remote config
  lists `gzip-js` in `supportedCompression`; Hermes normally has no `CompressionStream`.
- At start-up the SDK calls `GET /array/<token>/config` (remote config). It calls
  `POST /flags/?v=2&config=true` only when that config does not say `hasFeatureFlags: false`, or
  when the app reloads flags. Surveys come from the remote config.
- OS keys are `$os_name` / `$os_version` (not `$os`). Other device keys: `$device_type`,
  `$device_manufacturer`, `$device_name`, `$is_emulator`, `$app_*`, `$locale`, `$timezone`,
  `$screen_height`, `$screen_width`, optionally `$app_language`.
- `capture()` (and so `screen()`, `$set`, `$snapshot`) always adds `$is_identified` (boolean).
  `$identify`, `$create_alias` and `$groupidentify` do not carry it.
- `screen(name)` registers `$screen_name` as a session property, so every later event of the
  session, including `$identify`, carries the last screen name.
- Session replay `$snapshot` events go through the same `/batch/` queue.
