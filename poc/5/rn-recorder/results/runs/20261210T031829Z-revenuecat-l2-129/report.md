# Mac Recording Run Report — RevenueCat L2 signed `TEST` and purchase, third run (`#129`)

```text
status: PASS
run_id: 20261210T031829Z
action: webhook, test_store_purchase
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
evidence: see below
```

The owner did the two dashboard steps the API cannot do: turned on "HMAC webhook signing" for the throwaway webhook and clicked "Send test event". They stored the signing secret through `webhook.ts store`.

## What ran (2026-12-10T03:18:29Z–03:25:07Z UTC)

| Step | Result |
|---|---|
| Recorder `--unattended --confirm-live --port 8787 --timeout 1200` | Started before a signing secret existed, so it recorded the signature headers without checking them (`signature: unverified` in `provenance.json`). Signatures were checked afterwards, see below |
| Quick tunnel, probed before creating the webhook | Unauthenticated `POST` → `401` |
| `webhook.ts create` | HTTP 201, `signing_secret_present: no` |
| Owner's dashboard steps | HMAC on, secret stored (mode `0600`), test event sent |
| `purchase.ts` | `status: ok`, package `$rc_monthly` |
| Deliveries | Signed `INITIAL_PURCHASE` at 03:24:41Z, signed `TEST` at 03:24:46Z |
| Teardown | `cloudflared` and recorder stopped, port 8787 free; `webhook.ts delete` HTTP 200; `webhook.ts list` count 0 |

Recorder: `VERDICT: PASS`, `deliveries: 2`, `needs_review: 1`, `rejected: unknown_route=1, bad_authorization=1` (the two probes).

## Signature check against the real signing secret (local, once)

| Check | `INITIAL_PURCHASE` | `TEST` |
|---|---|---|
| Header shape `t=<10 digits>,v1=<64 lowercase hex>` | yes | yes |
| Independent `node:crypto` HMAC-SHA256 over `"<t>." + raw body` equals `v1` | yes | yes |
| `apps/ingest` adapter `verifyRevenueCatSignature` | ok | ok |
| Harness `verifyRevenueCatSignature` (`live.ts`) | valid | valid |
| Adapter with a wrong secret, and with one body bit flipped | signature mismatch | signature mismatch |
| `received_at - t` | 1 s | 1 s |

The adapter ran under Node with a shim for `crypto.subtle.timingSafeEqual`, which only the Workers runtime has. No mismatch was found between RevenueCat's wire format and the adapter.

**Not repeatable in CI**: the signing secret is not committed, so CI cannot verify these two signatures. It replays the deliveries by token only, and checks that their header parses and that the same raw bytes verify when signed with a test secret.

## Review of the quarantined `TEST` delivery

The recorder put `TEST` under `needs-review/` because of `$email`, `$displayName` and `$phoneNumber`. The values are RevenueCat's canned sample (a cat persona at `revenuecat.com` and a 555 number), not data from this project. The body is committed unchanged because any edit would break the signature.

The signed purchase is committed under the scenario name `initial-purchase-signed`, because the unsigned one from the second run is already `initial-purchase`. Beyond that, `test-event-01.json` gained an `expect.discarded` field, because Hapsu discards `TEST` on purpose. The recorded requests are unchanged.

## Not measured

`RENEWAL`, `EXPIRATION`, trials, refunds and the other constructed types.
