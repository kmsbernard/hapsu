# Approvals

The Mac agent never contacts Minsik or Hangang. It stops, writes a run report, and waits. Mul relays the report to the approver and passes the answer back in a later prompt. Silence, a previous session, or a sentence that is not the approval block below is not approval.

## Who approves

| Action | Approver | Money |
|---|---|---|
| Installing a tool, an Xcode runtime, an Android system image, Maestro, cloudflared, CocoaPods, or a JDK | Hangang | Expected cost 0 unless a purchase is required. State the number. |
| First real run of [bootstrap.sh](../../../poc/5/rn-recorder/agent/bootstrap.sh) (`--apply`) | Hangang | 0. Downloads the pinned Node and pnpm only. |
| Changing the `claude -p` tool allowlist | Hangang | 0 |
| RevenueCat throwaway project, plan or Pro upgrade, API keys, tunnel, any other vendor cost | Hangang while the running total stays under 100 USD/month. Minsik when the total would be 100 USD/month or more. | State the expected USD per month. |
| Golden-row `--reason` text | Minsik | The agent still does not pass `--reason`. |
| A waiver for a constructed scenario, session replay, or Segment 2.20.5 | Minsik | The agent does not write the waiver into a manifest. |
| A change under harness/core | Minsik reviews it. The agent does not make the change. | |
| Merge | Hangang, when CI is green and the diff stays inside the commit scope in [README.md](./README.md) | The agent does not merge. |

"Under 100 USD/month" means strictly below 100. At 100 or above, the approver is Minsik. The running total is this request plus cost-bearing approvals already recorded for this Mac recording effort in the current calendar month. The agent does not invent that sum.

A tunnel is approval-gated even when its expected cost is 0. It exposes a local port.

## How the agent stops

Stop before the command. Do not run it "just to see". Do not install, create a project, open a tunnel, or widen the allowlist in the same turn as the request.

Write `poc/5/rn-recorder/results/runs/<run-id>/report.md` in the worktree. Commit and push only that report, after the secret scan in [rn-ios-android.md](./rn-ios-android.md). Do not commit fixtures for a blocked run. If the report itself would have to contain a secret value, do not write the value and do not push.

Use one of these statuses:

| Status | When |
|---|---|
| `BLOCKED_APPROVAL` | The next action needs Hangang or Minsik before it can run. Tool install, bootstrap `--apply`, allowlist, RevenueCat project, keys, tunnel, any cost. |
| `BLOCKED_ENV` | The environment failed and the next action is not an install. Host is not macOS, `--unattended` is rejected, the simulator is still hung after two repairs, the backgrounding check failed, a required script is not in the repo yet. |
| `BLOCKED_NEEDS_HUMAN` | A person must do something the agent must not do: write a golden-row reason, write a waiver, click a dashboard control that has no written agent path, or answer a signing prompt. |
| `BLOCKED_CREDENTIALS` | The diff has a secret or a non-synthetic identifier. Do not push the offending files. |

`FAIL` is a verify or test failure. Do not edit fixtures, do not pass `--reason`, do not push. `PASS` is a finished session that was pushed.

## Report

```text
status: BLOCKED_APPROVAL
approver: Hangang if the running total stays under 100 USD/month, otherwise Minsik
relay: Mul carries this report to the approver and brings the answer back. This agent does not message them.
run_id:
branch:
action:
expected_cost_usd_per_month:
running_total_usd_per_month: unknown
command_not_run:
evidence:
```

`expected_cost_usd_per_month` is required on every blocked request. Use `0` when the action is a download or an allowlist change and say so. Use `unknown` only when a price cannot be read; Mul must not treat unknown as under 100.

`action` is one concrete command or dashboard step, not a bundle of unrelated installs.

`evidence` is counts, paths, statuses, and the env-check summary. No raw SDK body, no token, no webhook signing secret.

## What counts as approval coming back

A later prompt contains a block in this shape, and nothing else counts:

```text
APPROVAL
approver: Hangang
action: bootstrap --apply
expected_cost_usd_per_month: 0
running_total_usd_per_month: 0
date: 2026-12-09
```

Before running the action, check all of these:

- `action` is the action in the report, not a broader one.
- `running_total_usd_per_month` is a number.
- If that number is below 100, the approver may be Hangang.
- If that number is 100 or more, the approver must be Minsik. A Hangang block does not cover it. Stop `BLOCKED_APPROVAL` again and say why.
- The date is present.

Then do only that action. A bootstrap approval is not a RevenueCat approval. A RevenueCat project approval is not a tunnel approval and is not an API-key approval. Ask again for the next gated action, with its own expected cost.

## Golden rows and waivers

The agent never runs `pnpm harness rows update` and never passes `--reason`. If verify fails because rows differ, status `FAIL`, and the report says Minsik owns the reason text. Mul runs the update after Minsik writes it.

The agent never writes a waiver. Q3 (session replay) is already waived: do not record it, and do not ask again. Q2 fields and Q4 (Segment 2.20.5 if it will not build) stop `BLOCKED_NEEDS_HUMAN` with the scenario named, and Minsik writes the reason. Do not delete fixtures and do not drop a pin.
