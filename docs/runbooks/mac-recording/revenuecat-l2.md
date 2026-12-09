# RevenueCat L2

Live delivery is in scope on a throwaway RevenueCat project. Nothing in this session runs until the approvals in [approvals.md](./approvals.md) are in the prompt. The agent does not contact the PM or Minsik. It writes `BLOCKED_APPROVAL` and stops.

This page does not create the project, mint a key, or open a tunnel. A later change adds the purchase script and the webhook API script. Until those exist, do not write a client and do not call RevenueCat's API from an ad-hoc command.

## What needs approval first

Each of these is its own request, with `expected_cost_usd_per_month` filled in. The PM may approve while the hapsu total stays at or under $100/month. Above that, Minsik Kim approves first (brief amendment 15). A tunnel is on this list even when the expected cost is 0.

| Action | Expected cost to state |
|---|---|
| Create the throwaway project | The plan's monthly price, or `unknown` if the dashboard has not shown one. Unknown is not at or under $100. |
| Confirm or buy Pro, because webhooks require Pro | The upgrade's monthly price. If the account is already on Pro, the expected cost is 0 and the report says how that was read. |
| Create a Test Store API key and a secret API key limited to the webhook-integration scope | 0, unless the dashboard shows a charge. |
| Open a tunnel for this session | 0 for a quick tunnel, plus the fact that it exposes a local port. |
| Any other vendor charge | The price the dashboard or the docs show. |

Do not guess a project id from another vendor's state file. If the harness state directory is missing, stop `BLOCKED_ENV` and say so. Do not create a project to "have somewhere to write".

`sample` data is read-only and is not this project. Do not send traffic to a `seeded` project. Synthetic data only.

## Order, after each approval comes back

1. Create the throwaway project. Do not use an Apple Developer or Google Play account.
2. Read the plan. Webhooks need Pro. If the account is not on Pro, stop `BLOCKED_APPROVAL` for the upgrade before creating a webhook. Do not assume the upgrade.
3. Enable Test Store. It is provisioned with a project and needs no store account. Test Store webhook delivery is unverified (a community report says purchases may not fire webhooks). This session does not start there.
4. Create the two keys. Store them in `credentials.env` in the harness state directory, mode `0600`. Never in the repo, the worktree, the report, or a pull request. Never a write credential for a `sample` project.
5. Open the tunnel only after its own approval. Close it when the session ends, including on failure.
6. Point a webhook at that tunnel for this session only. Creating or deleting it through RevenueCat's API waits for the script added in a later change. Until that script is in the repo, stop `BLOCKED_ENV` at this step and name it. Do not invent a curl client.
7. Trigger. The first trigger is the dashboard control "send test event" (`TEST`), and only once the webhook already points at the tunnel. If that control is not a click path this runbook already writes, stop `BLOCKED_NEEDS_HUMAN` and write the clicks. Do not explore the dashboard. Do not start with a Test Store purchase.
8. Delete the webhook and revoke the key before the session is done, using that same later script. A signing secret that gets committed must belong to this throwaway project, and the webhook is deleted or rotated immediately after the recording. Prefer not to commit a secret at all.

Events Test Store cannot produce stay constructed. Do not invent `TRANSFER`, a redeemed purchase, an invoice, or a refund cancellation. Narrowing `recorded-deliveries` is a later change. This agent does not edit that manifest.

## Dashboard "send test event"

Start here. Do not start with a Test Store purchase. The purchase path waits for the scripted client in a later change, and for a separate measurement of whether Test Store fires webhooks (Q9).

The agent does not type a card, does not use a personal Apple ID, and does not attach a store app.

## Secrets in the report

The report names which step stopped and the approval it needs. It does not contain the API key, the signing secret, the tunnel URL's credentials, or a raw webhook body. Status for a missing approval is `BLOCKED_APPROVAL`. Status for a dashboard step with no written clicks is `BLOCKED_NEEDS_HUMAN`.
