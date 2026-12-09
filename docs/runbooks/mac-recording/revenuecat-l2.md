# RevenueCat L2

Live delivery is in scope on a throwaway RevenueCat project. The local coding agent on the maintainer's always-on Mac runs this page. It does not open a pull request, it does not merge, and it does not message the PM or the maintainer. When it needs an approval it writes `BLOCKED_APPROVAL` and stops. [approvals.md](./approvals.md) is how an approval comes back. If this page and the prompt disagree, this page wins.

The scripts are in [poc/5/rn-recorder/agent/revenuecat](../../../poc/5/rn-recorder/agent/revenuecat/README.md). They are the only RevenueCat client. Do not call the API with curl, and do not write another client. `--dry-run` is supported on `webhook.ts create`, `webhook.ts list`, `webhook.ts delete`, and `purchase.ts`; it prints the planned request with secrets redacted and makes no call. Run `--dry-run` before every live network command. `webhook.ts store` and `webhook.ts check-approval` reject `--dry-run` without reading stdin or touching files.

Nothing in this session is created until Preflight 0 has a confirmed plan and the matching action is in the harness approvals file. The harness state directory is `$HAPSU_HARNESS_STATE_DIR`, or `$XDG_STATE_HOME/hapsu-harness`, or `~/.local/state/hapsu-harness`. If that directory or `projects.json` is missing, stop `BLOCKED_ENV`. Do not create the directory to have somewhere to write, and never guess a project id. Every live `webhook.ts` (`create`, `list`, `delete`) and `purchase.ts` command fails closed unless `projects.json` is valid and explicitly authorizes `HAPSU_HARNESS_REVENUECAT_PROJECT_ID` under `service: "revenuecat"`, `role: "scratch"`, `host: "https://api.revenuecat.com"`. `sample` is read-only and refused; `seeded` is refused; unlisted project ids are refused. Synthetic data only.

`pnpm harness preflight` checks the shared vendor state directory. It is not this session's plan check, and a PostHog or Mixpanel cell in that report does not gate this page. The scripts check `credentials.env` and `revenuecat_l2` themselves.

The listener this page starts is the unattended webhook recorder, `pnpm harness record revenuecat webhook --unattended --confirm-live` (#129). Do not pass `--interactive`. Do not edit the manifest, fixtures, or `recorded-deliveries`; the implementer integrates the recorded deliveries in a later pull request.

## Preflight 0 — plan and cost

Do this before creating a project, a key, a tunnel, or a webhook. Read the dashboard. Do not create anything in this step.

Public docs, read 2026-12-09:

| Source | What it says |
|---|---|
| [Webhooks](https://www.revenuecat.com/docs/integrations/webhooks) | "Webhooks are available on our Pro plan." A legacy plan without webhooks has to move to Pro. |
| [Pricing](https://www.revenuecat.com/pricing) | One self-serve plan. Free until $2,500 of monthly tracked revenue (MTR) in a billing period, then 1% of MTR. A credit card is optional. No per-project fee is listed. |
| [Account management](https://www.revenuecat.com/docs/welcome/set-up-revenuecat/account-management) | MTR is revenue tracked before store commission and taxes, including purchases and renewals. Invoices live under the billing category of the project owner's account settings. The docs do not say whether Test Store or sandbox revenue counts as MTR. |

The maintainer's plan is not verified by those pages. Read it on the dashboard:

1. Open the RevenueCat dashboard and the project owner's account settings.
2. Open the billing category, then the Invoices page named in the account-management doc.
3. Read the plan name on that billing surface. The docs do not name the control that displays it. If the plan name is not on that surface, stop `BLOCKED_NEEDS_HUMAN` and write the headings you can see. Do not open other menus to hunt for it.
4. Read MTR if it is on that same surface. If it is not shown, the expected cost is `unknown`.
5. Stop before the create-project dialog if the plan name is missing, if webhooks are not included, or if MTR is missing or is $2,500 or more. The report's `expected_cost_usd_per_month` is the amount the dashboard shows, or `unknown`.
6. Only if the plan includes webhooks and MTR is shown and is under $2,500, open the create-project control in the next section far enough to see whether the dialog itself shows a charge. If it shows any amount, close it without saving and stop with that amount. If it shows no amount, the published price for an empty project is 0 while MTR stays under $2,500. Sandbox inclusion is still unstated, so say that in `evidence`. A throwaway project with only Test Store traffic is expected cost 0 only when current MTR plus any Test Store prices you can see cannot reach $2,500. If you cannot see those prices, the expected cost stays `unknown`.

A legacy plan that does not list webhooks is not Pro for this page. If the dashboard shows an upgrade price, that price is the expected cost. If it offers a move to the current plan and shows no price, the published price is 0 under $2,500 MTR, and the report says the dashboard showed no price. Unknown is not 0.

Then stop `BLOCKED_APPROVAL` with the amount you read, including 0. Do not create the project in the same turn. Cost approval is the `revenuecat_l2` object in the harness approvals file, written by the approver before the next prompt, plus the approval block in [approvals.md](./approvals.md). The script checks the file. The agent checks the block. Both have to name the same action.

```json
{
  "version": 1,
  "revenuecat_l2": {
    "approved_by": "PM",
    "approved_at": "2026-12-09T00:00:00Z",
    "max_cost_usd_per_month": 0,
    "running_total_usd_per_month": 0,
    "actions": ["create_project"]
  }
}
```

`approved_by` is `PM` when the running total is at or under 100 USD/month, and `maintainer` when it is above. The PM approves at or under 100. Above 100, the approver is the maintainer (brief amendment 15). Add an action to `actions` only after that action's own approval. A project approval is not a key approval, a tunnel approval, or a webhook approval.

Check the file with no network:

```bash
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts check-approval --action create_project
```

Exit 2 is `BLOCKED_APPROVAL`. Do not continue.

## What needs its own approval

| Action | `actions` value | Expected cost to state |
|---|---|---|
| Create the throwaway project | `create_project` | The amount from Preflight 0. `unknown` if the plan or MTR was not on screen. |
| Create the Test Store public key and the secret API key | `keys` | 0, unless the dashboard shows a charge. |
| Open a quick tunnel | `tunnel` | 0. The first run still needs approval, because it exposes a local port. |
| Create the webhook | `webhook` | 0, unless the dashboard or the API shows a charge. |
| Test Store purchase | `test_store_purchase` | 0 only when Preflight 0 already showed that this traffic cannot reach $2,500 MTR. Otherwise `unknown`. |
| Install cloudflared, Playwright, or `@revenuecat/purchases-js` | tool install in [approvals.md](./approvals.md) | 0. The scripts do not install them. |
| Widen the `claude -p` command allowlist beyond the default (`xcrun simctl`, `adb`, `emulator`, `npx expo`, `pnpm`, `git`, read-only shell) — e.g. to invoke `cloudflared`, `playwright`, or write-capable `node` scripts | allowlist change in [approvals.md](./approvals.md) | 0. Every extra command stays `BLOCKED_APPROVAL` until approved. |

## Order

Do one approved action, then stop for the next approval. On any failure, run teardown before the session ends.

1. Preflight 0. Stop with the amount or `unknown`.
2. Create the throwaway project after `create_project` is approved.
3. Read the plan again on that project if the billing page is per owner and you have not already recorded webhooks as included. If webhooks are not included, stop `BLOCKED_APPROVAL` before creating a webhook.
4. Enable Test Store if the new project does not already have one. Copy the public key.
5. Create the secret API key. Store both keys.
6. Open the tunnel only after `tunnel` is approved. Close it when the session ends, including on failure.
7. Point one webhook at that tunnel with `webhook.ts create`.
8. Trigger `TEST` from the dashboard, then the Test Store purchase. Purchase webhooks are unverified until this run measures them.
9. Teardown (`finally`-style): **first and unconditionally**, stop `cloudflared` and stop the local listener; **then** delete the webhook, and only after confirmed deletion revoke the secret key.

## Create the throwaway project

REST API v2 has `POST /v2/projects`, which requires `project_configuration:projects:read_write` ([project endpoints](https://www.revenuecat.com/docs/api-v2/project)). This session's secret key is scoped only to `project_configuration:integrations:read_write`, so it cannot create the project. Do not mint a wider key to call that endpoint. Do not use the Stripe Projects command-line path named on the projects page. This session does not connect Stripe. The create path is the dashboard.

Documented click, from [Projects](https://www.revenuecat.com/docs/projects/overview): click `+ Create new project` in the Projects dropdown at the top of the dashboard.

Then:

1. Set the name to `hapsu-l2-throwaway-` plus the UTC date, for example `hapsu-l2-throwaway-2026-12-09`.
2. If the dialog asks for an Apple, Google, or Stripe account, do not connect one. There is no store account in this session.
3. Save with the control that creates the project.
4. If a control's label is not the name field, a skip or cancel for a store connection, or the create button, stop `BLOCKED_NEEDS_HUMAN` and write the label. Do not click it.
5. Copy the project id from Project Settings → General Settings → Project ID. Store it with the `store` command below and register it in `$STATE_DIR/projects.json` as the throwaway `revenuecat` `scratch` project (per `AGENTS.md` Vendor Account Safety):

   ```json
   {
     "service": "revenuecat",
     "role": "scratch",
     "host": "https://api.revenuecat.com",
     "project_id": "<throwaway-project-id>",
     "note": "RevenueCat L2 throwaway project"
   }
   ```

   Live `webhook.ts` (`create`, `list`, `delete`) and `purchase.ts` refuse to run until `projects.json` is valid and lists that exact `project_id` with `service: "revenuecat"` and `role: "scratch"`. Do not put the project id in the report, the repo, or a pull request.

The same overview page says each created project comes with a Test Store.

## Enable Test Store

Confirm the new project has a Test Store. [Test Store](https://www.revenuecat.com/docs/test-and-launch/sandbox/test-store) says a new project's setup creates one, with products. If it is missing, the same page's click path is: Apps and providers in the sidebar, Test configuration, create a new Test Store. The page says you are then shown an API key.

If the key is not shown there, Project Settings → API keys, or the app settings reached by selecting the Test Store app. The public key cannot be edited. Copy it once into the store command.

Products and an offering are required before the purchase script can buy anything. Documented path: Product catalog in the sidebar, Products, create a Test Store product, then Offerings, attach it. The Test Store page does not name the price or duration controls. If the form requires one and its label is not written on that page, stop `BLOCKED_NEEDS_HUMAN` and write the label. Do not choose a price or a duration the page does not name. Do not attach a real store product. A saved Test Store product's identifier, duration, and price cannot be edited. The page says to create a new product instead.

Purchases through Test Store are reported as sandbox data. The doc says a test subscription renews on a compressed clock, at most five times, and then ends. Which of those steps send webhooks is not stated. This run measures that. It does not assume it.

## Keys

The secret key is a project secret API key for REST API v2, prefixed `sk_` ([Authentication](https://www.revenuecat.com/docs/projects/authentication)). Do not create a developer API key (`dk_`). A developer key inherits the collaborator's role and can create projects. This session does not use one. [API v2](https://www.revenuecat.com/docs/api-v2) says: project settings, API keys, `+ New`, name the key, select version `V2`, set permissions, Generate at the top right. The authentication page says the same page's control is `+ New secret API key`. The authentication overview also says a secret key can make restricted requests. The v2 create flow still has a permission list. Use that list. If it is absent, stop. Do not store an unscoped key.

1. Open API keys for this project.
2. Use `+ New` or `+ New secret API key`, whichever is on the page. If neither label is there, stop `BLOCKED_NEEDS_HUMAN` and write the labels you see.
3. Name it `hapsu-l2-webhook`.
4. Version `V2`. A v1 key does not work on API v2.
5. Select only `project_configuration:integrations:read_write`. If that string is not a choice, stop `BLOCKED_NEEDS_HUMAN`. Do not select a preset that includes anything else.
6. Generate. Copy the key once. The dashboard shows the full secret once. If the value does not start with `sk_`, stop `BLOCKED_NEEDS_HUMAN` and do not store it. Do not write the value into the report.

Store each value from stdin so it is not a shell argument:

```bash
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts store \
  --name HAPSU_HARNESS_REVENUECAT_PROJECT_ID
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts store \
  --name HAPSU_HARNESS_REVENUECAT_TEST_STORE_API_KEY
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts store \
  --name HAPSU_HARNESS_REVENUECAT_SECRET_API_KEY
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts store \
  --name HAPSU_HARNESS_REVENUECAT_WEBHOOK_AUTHORIZATION
```

`store` refuses until `keys` is in the approvals record. `store` does not accept `--dry-run` (passing `--dry-run` exits 2 without reading stdin or writing files). The webhook authorization value is `Bearer FAKE_WEBHOOK_TOKEN_revenuecat`. That is the committed recorder fake in `harness/credentials.json`, not a vendor secret. The listener accepts that bearer. If the listener prints a different token, stop `BLOCKED_ENV` and do not create the webhook. Do not copy the printed token into the report.

The command prints `stored`, the name, the byte count, and `mode: 600`. If the mode is anything else, stop `BLOCKED_CREDENTIALS` and do not continue. Never print the value, never commit the file, never put a value in a log, a report, or a pull request.

## Tunnel

`cloudflared` on `PATH` is required. It is not part of the default `claude -p` command allowlist (`xcrun simctl`, `adb`, `emulator`, `npx expo`, `pnpm`, `git`, read-only shell). If `cloudflared` is missing, stop `BLOCKED_APPROVAL` for the tool install. Do not download it in the same turn. Do not use `npx`. Invoking `cloudflared` also requires an allowlist approval and a `tunnel` approval per [approvals.md](./approvals.md).

After `tunnel` is approved, print the recorder plan, then start the listener in the background with a fixed port and a fresh output directory inside the state directory, not the repo:

```bash
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts check-approval --action tunnel
pnpm harness record revenuecat webhook --unattended --dry-run \
  --port 8787 --out "$STATE_DIR/revenuecat-l2/$RUN_ID"
pnpm harness record revenuecat webhook --unattended --confirm-live \
  --port 8787 --out "$STATE_DIR/revenuecat-l2/$RUN_ID" \
  --timeout 1800 --until-types TEST,INITIAL_PURCHASE
```

The recorder binds `127.0.0.1` only and opens no tunnel. Without `--confirm-live` it binds nothing and exits `BLOCKED_APPROVAL`; `--dry-run` prints the plan and reads nothing. A live run refuses with exit 2 before binding when the state directory is missing, `tunnel` is not in the approvals record, `credentials.env` is missing or wider than `0600`, the project is not the registered `scratch` project, or `HAPSU_HARNESS_REVENUECAT_WEBHOOK_AUTHORIZATION` is not the recorder fake. It also refuses an `--out` inside the repo or one that is not empty (any file or subdirectory, including an earlier `needs-review/`), and it never overwrites a fixture file.

While it runs, the recorder answers `401` to a delivery without the fake bearer, `403` to a different bearer, and `401` to a missing or wrong signature when `HAPSU_HARNESS_REVENUECAT_SIGNING_SECRET` is stored (add `--require-signature` to refuse to start without it). A body over 1 MiB, on the wire or after gzip decompression, gets `413` before it is buffered or decoded, on every route and before authentication. A body that is not the JSON envelope gets `400`; a retried event id gets `200` and is not written twice. Each accepted delivery becomes a Format 2 `origin: "recorded"` file named after its scenario (`test-event-01.json`, `initial-purchase-01.json`, `trial-01.json`, …), a draft `<scenario>.calls.json`, and a line in `provenance.json` (event type, event id, body SHA-256, signature `valid` or `unverified`; no secret, no URL). A delivery that carries any stored credential value or an `sk_`/`dk_` key (also when hidden behind JSON `\uXXXX` escapes or gzip) is not written, and the session ends `FAIL`. A delivery whose `$email`, `$ip`, `$phoneNumber`, `$displayName`, push token, or app user id looks real is written under `needs-review/`, with its own `needs-review/<scenario>.calls.json`, and named by path in `provenance.json`; root call drafts only hold clean deliveries.

The session ends when every `--until-types` type has arrived, at `--max-deliveries` (default 50), at `--timeout` (default 600 s), or on `SIGINT`/`SIGTERM`. It prints `VERDICT: PASS` (exit 0), `INCOMPLETE` (exit 2: nothing arrived, or a listed type did not), or `FAIL` (exit 1). Without `--until-types`, stop it with `SIGTERM` in teardown Phase A; that is a normal end.

Then the quick tunnel, for this process only:

```bash
cloudflared tunnel --url http://127.0.0.1:8787 --no-autoupdate
```

A quick tunnel needs no Cloudflare login and no named tunnel. It exposes local port 8787 until the process exits. Copy the `https://*.trycloudflare.com` host from its output. The webhook URL is `https://<that-host>/webhooks/revenuecat`. Do not put the URL's query or any credential in the report. If `--no-autoupdate` is rejected, stop and write the error. Do not switch to another tunnel product.

## Webhook

After `webhook` is approved:

```bash
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts create --dry-run \
  --url "https://<tunnel-host>/webhooks/revenuecat"
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts create \
  --url "https://<tunnel-host>/webhooks/revenuecat"
```

The dry run must show method `POST`, path `/v2/projects/<redacted>/integrations/webhooks`, `environment` null, no `event_types`, and `<redacted>` where the secret key and the authorization value were. It must not print those values. The live command sends one request. A 429 is `BLOCKED_RATE_LIMIT`. Do not retry.

The create body leaves `environment` null because the API allows null and the docs say only the selected environment is sent. Whether null means both production and sandbox is not stated. The first run records whether the dashboard `TEST` event and the Test Store purchase both arrive. Do not create a second webhook to experiment.

`create` tracks webhook ownership durably via `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` in `credentials.env` and `revenuecat-l2-state.json` (mode `0600`, no secrets) in the state directory:

- `create` refuses with zero network calls if `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` is already stored or if any ownership marker (`active`, `uncertain_create`, or corrupt) exists in `revenuecat-l2-state.json`. An `active` marker without a matching stored webhook id is preserved untouched and returns `BLOCKED_NEEDS_HUMAN` with `cleanup_required: yes` and `do_not_revoke_secret_key: yes` until the remote webhook is verified/deleted or its id is restored.
- Before sending `POST`, `create` writes an `uncertain_create` marker. If the network call or response body read fails after dispatch, if RevenueCat returns a 5xx or a 201 without a usable `id`, or if persisting the webhook id to `credentials.env` fails, `create` keeps the `uncertain_create` marker, refuses to store an orphaned signing secret, and stops `BLOCKED_NEEDS_HUMAN` with `cleanup_required: yes` and `do_not_revoke_secret_key: yes`. Do **not** retry `POST` blindly and do **not** revoke the secret key until remote cleanup is confirmed via `list` or the dashboard.

`list` and `delete` are the same script. `delete` requires a stored `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` in `credentials.env` and removes only that stored id (`--id` is an optional equality assertion against the stored id and cannot target an unrecorded id). On confirmed remote deletion (HTTP 200 or 204, even if the optional response body cannot be read), `delete` removes `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` and clears `revenuecat-l2-state.json`, while preserving `HAPSU_HARNESS_REVENUECAT_SIGNING_SECRET` so recorded deliveries can still be verified locally. If either local cleanup step fails after a confirmed remote `DELETE`, `delete` exits 2 with `remote_deleted: yes` and `local_cleanup_complete: no` (identifying which local file failed) so you repair local state without repeating remote `DELETE`:

```bash
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts list --dry-run
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts list
```

### signing_secret and the harness HMAC

Checked 2026-12-09 against the webhooks page and the [webhook integration schema](https://www.revenuecat.com/docs/api-v2/integration). The harness signer is `signRevenueCatPayload` in `harness/protocols/revenuecat/render.ts`, wired as `wire.render` from `harness/protocols/revenuecat/index.ts`.

The public scheme and the harness signer match:

- Header `X-RevenueCat-Webhook-Signature`. The harness writes `x-revenuecat-webhook-signature`. Header names are case-insensitive.
- Value `t=<unix seconds>,v1=<lowercase hex>`.
- HMAC-SHA256 over the UTF-8 bytes of `"<t>."` followed by the raw body bytes. The Node example on the webhooks page is `createHmac("sha256", secret).update(`${timestamp}.${payload}`)`.
- The key is the signing secret as a UTF-8 string.
- The doc's example tolerance is 300 seconds. The signer does not check the clock. Spec 6.2 checks 300 seconds in the ingest adapter, which this page does not change.

What is not established:

- The schema text says `signing_secret` is "the plaintext HMAC signing secret" and "only returned in the response to a rotate request."
- The same page's samples for create, get, list, and update all include `signing_secret`.
- The create body has no field that turns HMAC on. The webhooks guide says HMAC is a dashboard toggle, and the secret is shown once at creation or rotation. The five integration endpoints do not include a rotate operation. Rotate is a dashboard button.
- So a `signing_secret` on the create response is not confirmed to be the HMAC key the harness uses. `create` stores the field when it is present, prints only `signing_secret_present: yes` or `no`, and never prints the value. The report records that boolean and nothing else. Whether a later delivery's header verifies with the stored value is measured when a delivery arrives. This page does not edit the signer.

If `signing_secret_present` is `no`, HMAC may be off. Do not toggle it in the dashboard unless the toggle is the control named "HMAC webhook signing" on that webhook's page. If the label is different, stop `BLOCKED_NEEDS_HUMAN`. Turning it on shows a secret once. Store it with `store --name HAPSU_HARNESS_REVENUECAT_SIGNING_SECRET` and do not print it. Prefer the value from `create` when that value was present. Do not rotate the secret in this session. Rotation invalidates the previous one immediately.

## Triggers

### Dashboard test event, first

Do this only after the webhook exists and the tunnel is up. [Webhooks](https://www.revenuecat.com/docs/integrations/webhooks) says you can issue a test event from the dashboard. It does not name the button. On the webhook you just created, click the control labeled `Send test event`, `Send test webhook`, or `Send test`. If none of those labels is on that page, stop `BLOCKED_NEEDS_HUMAN` and write the labels. Do not open other integrations. Do not start with a Test Store purchase.

The event type is `TEST`. The listener should record one delivery. If nothing arrives, say so in the report. Do not send a second test to "see if it works." One send.

### Test Store purchase, second

Only after the test event has been sent, and only after `test_store_purchase` is approved. Webhooks firing from Test Store purchases are unverified. This run measures them.

`@revenuecat/purchases-js` 1.15.0 or newer is required ([Test Store](https://www.revenuecat.com/docs/test-and-launch/sandbox/test-store)). Install it under the state directory, not the repo, and only after the tool-install approval:

`$STATE_DIR/revenuecat-purchase/`

Playwright is the same kind of install. The script does not install either. If the package or the browser is missing it exits `BLOCKED_APPROVAL`.

```bash
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/purchase.ts --dry-run
node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/purchase.ts
```

The script configures the Web SDK with the Test Store public key, calls `getOfferings`, then `purchase` on the first package of the current offering (or `--package`). The Test Store doc says the modal has a success control, a failure control, and a cancel control, and it does not name them. The script clicks `Test valid purchase`, then `Test Valid Purchase`, then `Successful purchase`. `Test valid purchase` is the native SDK label. The purchases-js label is unverified. If none of those buttons is present, the script exits `BLOCKED_NEEDS_HUMAN` and prints the button labels it saw. Do not click a different button. If a card checkout frame loads (Stripe or Paddle), the script stops. Do not type a card. Do not use an Apple ID. Do not set `DEBUG=pw:api`. That log includes the key passed into the page. The script removes `pw:` entries from `DEBUG` before it launches the browser.

The app user id is synthetic (`hapsu_l2_` plus random hex, or `--app-user-id` with no `@`).

The Test Store doc says a subscription renews up to five times on a short clock and then ends. Record which webhook types actually arrive after the purchase, including a renewal or an expiration if one arrives before teardown. Do not wait past the session for a later renewal. A type that did not arrive stays unmeasured.

## Events that stay constructed

Test Store is not a source for these, and this session does not construct them either:

| Type | Why it stays constructed |
|---|---|
| `TRANSFER` | A transfer between app user ids. The purchase script does not transfer. |
| `PURCHASE_REDEEMED` | A Paddle, RevenueCat Billing, or Stripe redemption. Test Store is none of those. |
| `INVOICE_ISSUANCE` | An unpaid invoice. The event-types table marks it for RevenueCat Billing, not for a Test Store purchase. |
| Refund `CANCELLATION` | A `CANCELLATION` whose `cancel_reason` is a refund (`CUSTOMER_SUPPORT` in the docs). Test Store has no refund control in this session. A Test Store subscription ending after its renewals is not this row. |

`recorded-deliveries` stays unverified for those types. It also stays unverified as a manifest entry until a later change records deliveries. This agent does not edit the manifest.

## Teardown

Run teardown as a `finally`-style two-phase procedure whenever the session finishes, fails, hits a rate limit, hits an uncertain create, or stops `BLOCKED_*`.

### Phase A — Local port shutdown (UNCONDITIONAL, always first)

Always execute Phase A before reporting any error or `BLOCKED_*` status, even when webhook deletion fails/429s or key revocation needs a person:

1. Stop the `cloudflared` process immediately so the public quick tunnel is closed and local port 8787 is no longer exposed. Confirm the process has exited.
2. Stop the local webhook listener (`pnpm harness record revenuecat webhook --unattended`) with `SIGTERM` if it has not already ended. Leave its output in the state directory. Do not copy it into the repo.

### Phase B — Remote cleanup (only after Phase A confirms local processes are stopped)

1. Delete the recorded webhook (`DELETE /v2/projects/{project_id}/integrations/webhooks/{id}` for the id stored in `credentials.env`):

   ```bash
   node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts delete --dry-run
   node --experimental-strip-types poc/5/rn-recorder/agent/revenuecat/webhook.ts delete
   ```

   - Confirmed deletion (HTTP 200 or 204) clears `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` and removes `revenuecat-l2-state.json` while keeping `HAPSU_HARNESS_REVENUECAT_SIGNING_SECRET` for local delivery verification.
   - If `create` left an `uncertain_create` marker, or if `delete` fails or returns 429 (`BLOCKED_RATE_LIMIT`), **do NOT revoke the secret API key** (it is the management key needed to inspect or delete the remote webhook) and **do NOT report teardown complete**. Report the unresolved remote cleanup as `BLOCKED_NEEDS_HUMAN` (or `BLOCKED_RATE_LIMIT`) *after* confirming Phase A stopped `cloudflared` and the listener.

2. Only after webhook deletion is confirmed, revoke the secret key. On the API keys page, open the menu on `hapsu-l2-webhook` and choose `Revoke`. The authentication doc says a revoked key stops working immediately. If the label is not `Revoke`, record `BLOCKED_NEEDS_HUMAN` with the visible labels (Phase A has already closed the tunnel and listener). There is no revoke endpoint on the IAM page. The Test Store public key cannot be revoked. Leave it in `credentials.env`.

Do not delete the RevenueCat project in this session. The docs describe project transfer, not a delete click, and this page was not asked to delete the project.

A signing secret that gets committed has to belong to this throwaway project, and the webhook has to be deleted or rotated first. Prefer not to commit a secret at all. This session does not commit one.

## Report

Write `poc/5/rn-recorder/results/runs/<run-id>/report.md` as in [approvals.md](./approvals.md). Status is `BLOCKED_APPROVAL`, `BLOCKED_ENV`, `BLOCKED_NEEDS_HUMAN`, `BLOCKED_CREDENTIALS`, `BLOCKED_RATE_LIMIT`, `FAIL`, or `PASS`.

The report may include the plan name you read, the MTR figure, `expected_cost_usd_per_month`, `signing_secret_present` (`yes` or `no`), which trigger was sent, the recorder's `VERDICT` and `end_reason`, the `rejected` counts, and which event types arrived. It must not include an API key, a signing secret, the webhook authorization value, a raw webhook body, or a tunnel credential. `TEST` arrived or did not. Test Store webhooks arrived or did not, by type. That measurement is the point of the first run.
