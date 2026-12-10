# Mac Recording Run Report — RevenueCat L2 live webhook capture (`#129`)

```text
status: BLOCKED_NEEDS_HUMAN
run_id: 20261209T185628Z
branch: feat/revenuecat-live-capture-129
action: test_store_purchase
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
command_not_run: none (every approved command ran; the purchase stopped inside the SDK)
evidence: see below
```

Approvals: the five `revenuecat_l2` actions recorded in [approvals.md](../../../../../../docs/runbooks/mac-recording/approvals.md) on 2026-12-10 (PM, $0, Pro plan confirmed by the owner).

## What ran (unattended, one session, 2026-12-09T18:56Z–19:01Z UTC)

| Step | Result |
|---|---|
| `webhook.ts check-approval --action tunnel` | `status: ok` |
| Recorder `--unattended --confirm-live --port 8787 --timeout 420 --until-types INITIAL_PURCHASE,EXPIRATION` | Bound `127.0.0.1:8787`; `signature_verification: none` |
| `cloudflared tunnel --url http://127.0.0.1:8787 --no-autoupdate` | One quick-tunnel connection registered (`icn05`). A local `curl` probe of the tunnel host returned no HTTP status during the 60 s probe window (recorder `rejected: 0`), so reachability from this Mac was not confirmed; RevenueCat never had a delivery to send. |
| `webhook.ts create --dry-run`, then `create` | HTTP 201, `webhook_id_stored: yes`, `signing_secret_present: no` |
| `purchase.ts --dry-run`, then `purchase.ts` | Chromium launched (Playwright resolved from `$STATE_DIR/revenuecat-purchase/`), purchases-js 1.81.0 loaded, `getOfferings()` returned no package in `offerings.current` → `BLOCKED_ENV`, `detail: no_package`. No purchase modal opened. |
| Waited 181 s | Recorder `VERDICT: INCOMPLETE`, `end_reason: signal`, `deliveries: 0`, `rejected: 0` |
| Teardown phase A | `cloudflared` stopped, recorder stopped (SIGTERM), port 8787 free |
| Teardown phase B | `webhook.ts delete --dry-run`, then `delete`: HTTP 200, `remote_deleted: yes`, `local_cleanup_complete: yes`; no ownership marker left |

The secret API key was not revoked: the project is throwaway and the next run needs it again.

## Measured

- `TEST`: not sent. The dashboard `Send test event` control has no agent path in an unattended run.
- Test Store webhooks: not measured. The purchase never happened because the project's current offering has no package.
- `signing_secret_present: no` on create. HMAC signing is not on for webhooks created through the API.

## Needed from a person (about a minute in the dashboard)

1. Product catalog → Products: create one Test Store product (any subscription; the runbook's "Enable Test Store" section). Product catalog → Offerings: attach it as a package to an offering and make that offering **current**.
2. Optional: on the next run's webhook, click `Send test event` while the tunnel is up to record `TEST`.

Then the same unattended session can be re-run.
