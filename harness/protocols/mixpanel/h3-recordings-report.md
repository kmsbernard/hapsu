# H3 (I12) Mixpanel Stub Recordings & Measured Retry Tables

- **Date (UTC)**: 2026-12-05
- **Upstream**: `stub` (no Mixpanel adapter yet; Layer 1 runs decode, `body_text` integrity, fake-keys-only, and reports `unadapted` cleanly per design §7.3)
- **Automated senders recorded**:
  - **Python** (`mixpanel==5.6.0` via `uv`, `transport: "https-required"` over per-run localhost TLS): 10 Format 2 fixtures + 2 `.calls.json` in `fixtures/mixpanel/python/5.6.0/recorded/`, plus `apps/ingest/contract/results/mixpanel-5.6.0.{json,md}`.
  - **Web** (`mixpanel-browser==2.87.0` via Playwright Chromium + WebKit + Pixel 7): 87 Format 2 fixtures + 6 `.calls.json` (`mixpanel` unbatched + `mixpanel-batching` across Desktop Chrome, iPhone 15, Pixel 7) in `fixtures/mixpanel/web/2.87.0/recorded/`.
- **RN app actions & bundle build check**:
  - Wired `mixpanel-react-native@4.1.0` into `poc/5/rn-recorder/app/` (`package.json`, `src/config.ts`, `src/sdks.ts`, `src/actions.ts`, `App.tsx`, `scenarios/scenarios.json`, `CHECKLIST.md`) supporting both native mode and `EXPO_PUBLIC_MIXPANEL_JS_MODE=1` JS mode.
  - Verified `npm run typecheck` (`tsc --noEmit`: 0 errors), `expo export --platform ios` (886 modules, 2.7 MB `.hbc`), `expo export --platform android` (884 modules, 2.7 MB `.hbc`), and `poc/5/rn-recorder/selftest/selftest.ts` (56/56 PASS).
- **Still open / `BLOCKED_NEEDS_HUMAN`**:
  - `web:sendBeacon` — not yet recorded (declared in `mixpanelManifest.uncovered`).
  - Native Xcode/Gradle compilation + device/emulator sessions for `rn-ios`, `rn-android` (`10.0.2.2` / LAN), and `rn-js` (`BLOCKED_NEEDS_HUMAN`).

---

## 1. Python (`mixpanel==5.6.0`, HTTPS TLS, `retry_limit=4`, `backoff=0.1`)

| Case | Attempts | Delivered | Exception | Elapsed (ms) | Decision 1 Implication |
|---|---:|---|---|---:|---|
| `200 {status: 1, error: null}` | 1 | yes | `none` | 2 | Healthy baseline |
| `200 {status: 0, error: "invalid token"}` | 1 | no | `MixpanelException` | 1 | **Confirms Decision 1**: clean `MixpanelException`, 0 retries |
| `200 {error: "unknown_write_key"}` (no `status` key) | 1 | no | `KeyError` | 1 | **Confirms Decision 1**: omitting `"status"` crashes Python with `KeyError` |
| `400 {error: "malformed_body"}` | 1 | no | `KeyError` | 2 | Omitting `"status"` crashes Python with `KeyError` |
| `400 {status: 0, error: "malformed_body"}` | 1 | no | `MixpanelException` | 1 | Including `"status": 0` raises clean `MixpanelException` |
| `401 {error: "unknown_write_key"}` | 1 | no | `KeyError` | 2 | Omitting `"status"` crashes Python with `KeyError` |
| `401 {status: 0, error: "unknown_write_key"}` | 1 | no | `MixpanelException` | 2 | Including `"status": 0` raises clean `MixpanelException` |
| `413 {error: "too_many_events"}` | 1 | no | `KeyError` | 1 | Omitting `"status"` crashes Python with `KeyError` |
| `429` without `Retry-After` | 1 | no | `MixpanelException` | 1 | No retry without `Retry-After` |
| `429` with `Retry-After: 1` (1x → 200) | 2 | yes | `none` | 1014 | **Honours `Retry-After`** and recovers |
| `503` transient (1x → 200) | 2 | yes | `none` | 6 | Retries and recovers |
| `503` persistent | 5 | no | `MixpanelException` | 1431 | Retries `retry_limit=4` times (5 total attempts) |
| `drop` transient (1x → 200) | 2 | yes | `none` | 11 | Retries dropped connection and recovers |
| `drop` persistent | 5 | no | `MixpanelException` | 1450 | Retries `retry_limit=4` times (5 total attempts) |

---

## 2. Web (`mixpanel-browser==2.87.0`, Desktop Chrome fault matrix)

| Variant | `400` | `401` | `413` | `429` | `429 + Retry-After: 2` | `503` | `drop` |
|---|---|---|---|---|---|---|---|
| `mixpanel` (`batch_requests: false`) | 1 (drop) | 1 (drop) | 1 (drop) | 1 (drop) | 1 (drop) | 1 (drop) | 1 (drop) |
| `mixpanel-batching` (`batch_requests: true`) | 1 (drop) | 1 (drop) | 1 (drop) | 4 (`0.51s, 1.01s, 2.01s`) | 4 (`0.51s, 1.01s, 2.00s`) | 4 (`0.51s, 1.01s, 2.00s`) | 1 (drop) |

- Routes observed: `POST /track/`, `POST /engage/`, `POST /groups/`.
- Unknown requests: `0` across all 6 payload recordings (Desktop Chrome, iPhone 15, Pixel 7 × unbatched + batching).
- Note: `mixpanel-browser` in batching mode retries `429` and `503` with exponential backoff (`0.5s, 1s, 2s`) and does **not** lengthen backoff to match `Retry-After: 2`.
