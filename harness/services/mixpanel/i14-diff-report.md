# I14 Mixpanel Ingest Level 3 Diff & Auxiliary SDK Verification Report

- **Date (UTC)**: 2026-12-09 (`15:10:03Z`)
- **Command**: `HAPSU_NO_STORED_AUTH=1 pnpm harness verify mixpanel ingest --level 3 --mode diff`
- **Target**: `mixpanel/scratch` project (US endpoint `https://api.mixpanel.com/track`, raw export `https://data.mixpanel.com/api/2.0/export`) vs. local `hapsu-ingest` Worker (`apps/ingest`)
- **Run ID**: `l3-mxg9lghi`
- **Verdict**: `PASS` (12/12 probes compared across `[status_class, status, body_acceptance, kept_count, event_name, event_id, time]`; 6 exact table-waived differences; 0 unwaived differences; 0 unassigned vendor rows; 0 credentials, project IDs, or real user data recorded)

---

## 1. Level 3 Diff Results (`l3-mxg9lghi`)

| Probe ID | Vendor Status / Body | Vendor Kept | Hapsu Status / Body | Hapsu Kept (Edges) | Diff Verdict |
|---|---|---:|---|---:|---|
| `baseline-seconds` | `200` `{"error":null,"status":1}` | `1` | `200` `{"status":1,"error":null}` | `1` (`0`) | Exact match |
| `time-float-seconds` | `200` `{"error":null,"status":1}` | `1` | `200` `{"status":1,"error":null}` | `1` (`0`) | Exact match (fractional seconds verified locally in `mixpanel-auxiliary.test.ts`) |
| `time-milliseconds` | `200` `{"error":null,"status":1}` | `1` | `200` `{"status":1,"error":null}` | `1` (`0`) | Exact match |
| `time-iso-string` | `200` `{"error":null,"status":1}` | `1` | `200` `{"status":1,"error":null}` | `1` (`0`) | Exact match |
| `time-old-6-days` | `200` `{"error":"time, 6.0 days in the past (max 5.0)","status":0}` | `0` | `200` `{"status":1,"error":null}` | `1` (`0`) | Waived (`body_acceptance`: `rejected` vs `accepted`; `kept_count`: `0` vs `1`) |
| `time-future-1-hour` | `200` `{"error":null,"status":1}` | `1` | `200` `{"status":1,"error":null}` | `1` (`0`) | Exact match (both clamp +1 h to receive time) |
| `duplicate-insert-id` | `200` `{"error":null,"status":1}` | `1` | `200` `{"status":1,"error":null}` | `2` (`0`) | Waived (`kept_count`: `1` vs `2`) |
| `unknown-token-verbose` | `200` `{"error":null,"status":1}` | `0` | `200` `{"status":0,"error":"invalid token"}` | `0` (`0`) | Waived (`body_acceptance`: `accepted` vs `rejected`) |
| `unknown-token-quiet` | `200` `1` | `0` | `200` `{"status":0,"error":"invalid token"}` | `0` (`0`) | Waived (`body_acceptance`: `accepted` vs `rejected`) |
| `malformed-json-verbose` | `200` `{"error":"data, missing or empty","status":0}` | `0` | `200` `{"status":0,"error":"malformed_body"}` | `0` (`0`) | Exact match (both HTTP 200, body `rejected`, 0 kept) |
| `empty-distinct-id` | `200` `{"error":null,"status":1}` | `1` | `200` `{"status":1,"error":null}` | `1` (`0`) | Exact match (`$user_id` promoted to `distinct_id`) |
| `identify-event` | `200` `{"error":null,"status":1}` | `0` | `200` `{"status":1,"error":null}` | `1` (`1`) | Waived (`kept_count`: `0` vs `1`) |

All 6 waived differences correspond 1-to-1 to the six exact, value-pinned rows in `MIXPANEL_COMPARISON_TABLE` (`harness/services/mixpanel/probes.ts`, spec `docs/spec/6.2-adapter-layer.md` `6.2.mixpanel-responses`).

---

## 2. Live Python SDK Verification Against Local `hapsu-ingest` Worker (Loopback HTTPS)

Tested with real SDK clients over localhost HTTPS forwarding directly to the Wrangler `hapsu-ingest` Worker (zero live vendor traffic):

| SDK | Call / Method | Observed Request | Worker Response | Observed SDK Behavior |
|---|---|---|---|---|
| `mixpanel==5.6.0` | `mp.local_flags.start_polling_for_definitions()` + `are_flags_ready()` + `get_variant_value("checkout_flow", "control", ...)` + `is_enabled(...)` | `GET /flags/definitions?mp_lib=python&lib_version=5.6.0&token=<fake>` | `200` `{"flags":[],"group_type_mapping":{},"cohorts":{}}` | Accepted shared PostHog body without error (`are_flags_ready() == True`, variant `"control"`, enabled `False`); no `mp_lib` branching needed |
| `mixpanel==5.6.0` | `mp.remote_flags.get_variant_value("checkout_flow", "control", ...)` + `is_enabled(...)` | `GET /flags?mp_lib=python&lib_version=5.6.0&token=<fake>&context=...&flag_key=checkout_flow` | `200` `{"code":200,"flags":{}}` | Parsed cleanly; returned fallback `"control"` and `False` |
| `mixpanel==5.6.0` | `mp.import_data("legacy_api_key", "u1", "old_signup", 1700000000, ...)` | `POST /import` | `400` `{"status":0,"error":"import_not_supported"}` | Raised `MixpanelException: Mixpanel error: import_not_supported` in 1 attempt |
| `posthog==7.91.4` | `client.load_feature_flags()` + `get_feature_flag(..., only_evaluate_locally=True/False)` | `GET /flags/definitions?token=<fake>&send_cohorts`, `POST /flags/?v=4`, `POST /batch/` | `200` `FLAG_DEFINITIONS_RESPONSE`, `200` `FLAGS_RESPONSE`, `200` `{"status":1}` | `feature_flags_count == 0`, local `None`, remote `None` |
| `posthog==8.15.2` | `client.load_feature_flags()` + `get_feature_flag(..., only_evaluate_locally=True/False)` | `GET /flags/definitions?token=<fake>&send_cohorts&v=2`, `POST /flags/?v=4`, `POST /i/v1/analytics/events` | `200` `FLAG_DEFINITIONS_RESPONSE`, `200` `FLAGS_RESPONSE`, `200` `{"results":{}}` | `feature_flags_count == 0`, local `None`, remote `None` |
