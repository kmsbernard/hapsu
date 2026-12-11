# Approvals

The Mac agent never contacts the PM or Minsik. It stops, writes a run report, and waits. The implementer agent relays the report to the approver and passes the answer back in a later prompt. Silence, a previous session, or a sentence that is not the approval block below is not approval. Who approves follows brief amendment 15.

## Who approves

| Action | Approver | Money |
|---|---|---|
| Installing a tool, an Xcode runtime, an Android system image, Maestro, cloudflared, CocoaPods, or a JDK | The PM (brief amendment 15) | Expected cost 0 unless a purchase is required. State the number. |
| First real run of [bootstrap.sh](../../../harness/recorders/rn/agent/bootstrap.sh) (`--apply`) | The PM (brief amendment 15) | 0. Downloads the pinned Node and pnpm only. |
| Changing the `claude -p` tool allowlist | The PM (brief amendment 15) | 0 |
| RevenueCat throwaway project, plan or Pro upgrade, API keys, tunnel, any other vendor cost | The PM while the hapsu total stays at or under $100/month. Minsik Kim when the total would be above $100/month (brief amendment 15). | State the expected USD per month. |
| Golden-row `--reason` text | A maintainer | The agent still does not pass `--reason`. |
| A waiver for a constructed scenario, session replay, or Segment 2.20.5 | A maintainer | The agent does not write the waiver into `harness/recording-waivers.json`. |
| A change under harness/core | The PM reviews and merges it (brief amendment 15). The agent does not make the change. | |
| Merge | The PM, when CI is green and the diff stays inside the commit scope in [README.md](./README.md) (brief amendment 15) | The agent does not merge. |

"At or under $100/month" means 100 or less. Above $100/month, the approver is Minsik Kim (brief amendment 15). The running total is this request plus cost-bearing approvals already recorded for this Mac recording effort in the current calendar month. The agent does not invent that sum.

A tunnel is approval-gated even when its expected cost is 0. It exposes a local port.

## How the agent stops

Stop before the command. Do not run it "just to see". Do not install, create a project, open a tunnel, or widen the allowlist in the same turn as the request.

Write `harness/recorders/rn/results/runs/<run-id>/report.md` in the worktree. Commit and push only that report, after the secret scan in [rn-ios-android.md](./rn-ios-android.md). Do not commit fixtures for a blocked run. If the report itself would have to contain a secret value, do not write the value and do not push.

Use one of these statuses:

| Status | When |
|---|---|
| `BLOCKED_APPROVAL` | The next action needs the PM or Minsik Kim before it can run. Tool install, bootstrap `--apply`, allowlist, RevenueCat project, keys, tunnel, any cost. |
| `BLOCKED_ENV` | The environment failed and the next action is not an install. Host is not macOS, `--unattended` is rejected, the simulator is still hung after two repairs, the backgrounding check failed, a required script is not in the repo yet. |
| `BLOCKED_NEEDS_HUMAN` | A person must do something the agent must not do: write a golden-row reason, write a waiver, click a dashboard control that has no written agent path, or answer a signing prompt. |
| `BLOCKED_CREDENTIALS` | The diff has a secret or a non-synthetic identifier. Do not push the offending files. |

`FAIL` is a verify or test failure. Do not edit fixtures, do not pass `--reason`, do not push. `PASS` is a finished session that was pushed.

## Report

```text
status: BLOCKED_APPROVAL
approver: the PM if the running total stays at or under 100 USD/month, otherwise Minsik Kim
relay: The implementer agent carries this report to the approver and brings the answer back. This agent does not message them.
run_id:
branch:
action:
expected_cost_usd_per_month:
running_total_usd_per_month: unknown
command_not_run:
evidence:
```

`expected_cost_usd_per_month` is required on every blocked request. Use `0` when the action is a download or an allowlist change and say so. Use `unknown` only when a price cannot be read; the implementer agent must not treat unknown as at or under 100.

`action` is one concrete command or dashboard step, not a bundle of unrelated installs.

`evidence` is counts, paths, statuses, and the env-check summary. No raw SDK body, no token, no webhook signing secret.

## What counts as approval coming back

A later prompt contains a block in this shape, and nothing else counts:

```text
APPROVAL
approver: PM
action: bootstrap --apply
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
date: 2026-12-09
```

Before running the action, check all of these:

- `action` is the action in the report, not a broader one.
- `running_total_usd_per_month` is a number.
- If that number is at or under 100, the approver may be the PM.
- If that number is above 100, the approver must be Minsik Kim. A PM block does not cover it. Stop `BLOCKED_APPROVAL` again and say why. (brief amendment 15)
- The date is present.

Then do only that action. A bootstrap approval is not a RevenueCat approval. A RevenueCat project approval is not a tunnel approval and is not an API-key approval. Ask again for the next gated action, with its own expected cost.

## Golden rows and waivers

The agent never runs `pnpm harness rows update` and never passes `--reason`. If verify fails because rows differ, status `FAIL`, and the report says a maintainer owns the reason text. The implementer agent runs the update after a maintainer writes it.

The agent never writes a waiver. Q3 (session replay) is already waived: do not record it, and do not ask again. Q2 fields and Q4 (Segment 2.20.5 if it will not build) stop `BLOCKED_NEEDS_HUMAN` with the scenario named, and a maintainer writes the reason. Do not delete fixtures and do not drop a pin.

## Recorded approvals

### RevenueCat L2 live capture (#129), 2026-12-10

The owner confirmed the RevenueCat account is on the Pro plan (webhooks included), created the throwaway project, and stored its project id, the V2 secret key (`project_configuration:integrations:read_write` only), and the Test Store public key in `credentials.env`. The owner pre-authorized the installs of `cloudflared` 2026.12.0, `@revenuecat/purchases-js` 1.81.0, and `playwright` 1.65.1 under the state directory. The PM approved the actions below within the $100/month cap. The harness `approvals.json` `revenuecat_l2` record lists the same five actions. Expected cost is 0: Pro plan, throwaway project, Test Store traffic only.

```text
APPROVAL
approver: PM
action: create_project
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
date: 2026-12-10
```

```text
APPROVAL
approver: PM
action: keys
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
date: 2026-12-10
```

```text
APPROVAL
approver: PM
action: tunnel
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
date: 2026-12-10
```

```text
APPROVAL
approver: PM
action: webhook
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
date: 2026-12-10
```

```text
APPROVAL
approver: PM
action: test_store_purchase
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
date: 2026-12-10
```
