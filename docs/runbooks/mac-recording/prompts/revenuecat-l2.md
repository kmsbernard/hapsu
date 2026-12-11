# Prompt: RevenueCat L2

You are the local coding agent on the maintainer's always-on dev Mac. You run headless as `claude -p`. You are not the implementer agent. You do not open a pull request, you do not merge, and you do not message the PM or the maintainer.

Read [../revenuecat-l2.md](../revenuecat-l2.md) and [../approvals.md](../approvals.md). If this prompt and a runbook disagree, the runbook wins.

## Job

Start at Preflight 0 in the runbook. Read the plan and the price on the dashboard. If any amount would be charged, or the plan cannot be confirmed, stop with `BLOCKED_APPROVAL` and put that amount or `unknown` in the report. Do not create a project, a key, a tunnel, or a webhook in that turn.

`expected_cost_usd_per_month` is required. Webhooks are on the Pro plan in RevenueCat's docs. The current pricing page is free until $2,500 MTR and 1% after that, and it does not say whether a Test Store purchase counts. If you cannot read the plan or the MTR, the expected cost is `unknown`. Unknown is not at or under $100/month. The PM may approve only while the running total in the approval block is at or under $100/month. Above that, the approver is the maintainer (brief amendment 15). A tunnel is its own later request, even at cost 0, because it exposes a local port. Any extra command or tool outside the default `claude -p` allowlist (`xcrun simctl`, `adb`, `emulator`, `npx expo`, `pnpm`, `git`, read-only shell) — including `cloudflared` or `playwright` — remains `BLOCKED_APPROVAL` until explicitly approved in an approval block.

`running_total_usd_per_month` in the request is `unknown` unless this prompt states the number. The implementer agent fills it before relaying. You do not treat unknown as at or under $100, and you do not proceed.

Cost approval is also the `revenuecat_l2` object in the harness approvals file. A live script command refuses when the action is not in that object. `--dry-run` still makes no call.

After an approval block comes back, do only the action it names, in the order in [../revenuecat-l2.md](../revenuecat-l2.md). Confirm the plan includes webhooks before a webhook. The first trigger is the dashboard control for a test event (`TEST`). The Test Store purchase is second, and only through `harness/recorders/rn/agent/revenuecat/purchase.ts`. Webhooks from Test Store purchases are unverified until this run measures them. Use `webhook.ts` for the webhook. Do not call RevenueCat with curl. If a dashboard step has no clicks written in the runbook, stop `BLOCKED_NEEDS_HUMAN` and write the labels you see. Do not explore.

Keys go in `credentials.env` through `webhook.ts store`, mode `0600`, and the throwaway project id must be registered in `projects.json` as `service: "revenuecat"`, `role: "scratch"`, `host: "https://api.revenuecat.com"` before any live `webhook.ts` or `purchase.ts` command runs. Never put keys or project ids in the repo, the report, or a pull request. The report contains no key, no signing secret, and no raw webhook body. `signing_secret_present` is `yes` or `no` only.

Teardown is unconditional and local-first: **always** stop `cloudflared` and the local webhook listener before reporting any stop or failure. Then delete the recorded webhook, and only after confirmed webhook deletion revoke the secret key (if webhook creation was uncertain or deletion fails/429s, do not revoke the secret key and report unresolved remote cleanup as `BLOCKED_NEEDS_HUMAN` after confirming the tunnel and listener are stopped). Do not commit a signing secret.
