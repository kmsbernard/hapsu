# Mac Recording Run Report — RevenueCat L2 live webhook capture, second run (`#129`)

```text
status: PASS (INITIAL_PURCHASE recorded; other types not captured)
run_id: 20261210T022921Z
branch: feat/revenuecat-live-capture-129
action: test_store_purchase
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
evidence: see below
```

The first run (`20261209T185628Z`) stopped because the current offering had no package. The owner has since added a Test Store product and made its offering current.

## What ran (one unattended session, 2026-12-10T02:29:21Z–02:31:06Z UTC)

| Step | Result |
|---|---|
| Recorder `--unattended --confirm-live --port 8787 --timeout 300`, no `--until-types` (so it stays open for later types) | Bound `127.0.0.1:8787`; `signature_verification: none` |
| `cloudflared tunnel --url http://127.0.0.1:8787 --no-autoupdate` | Registered at `icn06` over QUIC; `--protocol http2` was not needed |
| Reachability through the public tunnel host, before creating the webhook | Unauthenticated `POST` → `401`. `GET` → `404`: the recorder serves only `POST` on this route, so a plain `curl` never shows `401`. The host was resolved through `1.1.1.1` and passed to `curl --resolve` |
| `webhook.ts create --dry-run`, then `create` | HTTP 201, `webhook_id_stored: yes`, `signing_secret_present: no` |
| `purchase.ts --dry-run`, then `purchase.ts` | `status: ok`, package `$rc_monthly`, button `Test valid purchase`, `entitlement_count: 0` |
| Delivery | `INITIAL_PURCHASE` received 1.4 s after its `event_timestamp_ms`, answered `200` |
| Waited 90 s more | No other type arrived |
| Teardown phase A | `cloudflared` and the recorder stopped, port 8787 free |
| Teardown phase B | `webhook.ts delete --dry-run`, then `delete`: HTTP 200, `remote_deleted: yes`, `local_cleanup_complete: yes` |

Recorder: `VERDICT: PASS`, `deliveries: 1`, `rejected: unknown_route=1, bad_authorization=1` (the two probes above). Nothing was written under `needs-review/`.

## Measured

- **Test Store purchases send webhooks.** `environment: null` on the webhook includes sandbox.
- **The delivery is unsigned.** HMAC is off on a webhook created through the API, so this run says nothing about the signature scheme on the live wire.
- The live `user-agent` is `RevenueCat`. The constructed fixtures use `RevenueCat-Webhook/1.0`.
- Fields the constructed purchase sample did not have: `metadata`, `renewal_number`, `discount_percentage`, `discount_amount`, `discount_identifier`. They stay in `properties`.
- The monthly product's period is 5 minutes (`expiration_at_ms - purchased_at_ms = 300000`).

## Not measured

- `RENEWAL` and `EXPIRATION`: the first renewal was due 5 minutes after the purchase, past this run's 4-minute limit.
- `TEST`: needs the dashboard control. The [API v2 integration page](https://www.revenuecat.com/docs/api-v2/integration) lists only create, get, list, update and delete for webhooks, with no test delivery (checked 2026-12-10).
- A signed delivery: needs HMAC turned on in the dashboard.

The secret API key was not revoked; the project is throwaway.
