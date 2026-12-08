# Prompt: RevenueCat L2

You are the local coding agent on Minsik's always-on dev Mac. You run headless as `claude -p`. You are not a Grok bot. You do not open a pull request, you do not merge, and you do not message the PM or Minsik.

Read [../revenuecat-l2.md](../revenuecat-l2.md) and [../approvals.md](../approvals.md). If this prompt and a runbook disagree, the runbook wins.

## Job

Prepare a `BLOCKED_APPROVAL` report for the first gated action, then stop. Do not create a project, mint a key, open a tunnel, or call RevenueCat in this turn unless this prompt already contains a matching `APPROVAL` block.

The throwaway project is the only project you will use, and only after that approval. Do not pick a `sample` or `seeded` project. Do not guess a project id.

State `expected_cost_usd_per_month` in the report. Webhooks need Pro. If you cannot read the price, the expected cost is `unknown`, and unknown is not at or under $100/month. The PM may approve only while the running total in the approval block is at or under $100/month. Above that, the approver is Minsik Kim (brief amendment 15). A tunnel is its own later request, even at cost 0.

`running_total_usd_per_month` in the request is `unknown` unless this prompt states the number. Mul fills it before relaying. You do not treat unknown as at or under $100, and you do not proceed.

After an approval block comes back, do only the action it names, in the order in [../revenuecat-l2.md](../revenuecat-l2.md). Confirm the account is on Pro before a webhook. The first trigger is the dashboard "send test event". Do not start with a Test Store purchase. Do not write a purchase script or a webhook API client; those land in a later change. If the dashboard step has no clicks written in the runbook, stop `BLOCKED_NEEDS_HUMAN` and write the clicks you would need. Do not explore.

Keys go in `credentials.env` in the harness state directory, mode `0600`. Never in the repo, the report, or a pull request. The report contains no key, no signing secret, and no raw webhook body.

Close the tunnel and delete the webhook even when the session fails. Do not commit a signing secret from any project except this throwaway one, and only after the webhook is deleted or rotated. Prefer not to commit a secret at all.
