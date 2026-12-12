# RevenueCat L2 scripts

Offline-tested clients for the [RevenueCat L2 runbook](../../../../../docs/runbooks/mac-recording/revenuecat-l2.md). They do not create a RevenueCat project. They do not install packages. They do not open a tunnel.

| File | Role |
|---|---|
| `webhook.ts` | Create, list, and delete one webhook integration through REST API v2. `store` writes one credential from stdin. `check-approval` reads the harness approvals file. |
| `purchase.ts` | One Test Store purchase through `@revenuecat/purchases-js` (Web SDK 1.15.0+) in a local Playwright page. |
| `lib.ts` | Request building, redaction, the approvals check, and `credentials.env` writes. Importing it does not touch the network. |
| `selftest.ts` | Offline checks. No RevenueCat call, no browser, no tunnel. |

## Credentials & Project Authorization

Both scripts read secrets only from `credentials.env` in the harness state directory. They do not read those values from the environment. The directory is `$HAPSU_HARNESS_STATE_DIR`, or `$XDG_STATE_HOME/hapsu-harness`, or `~/.local/state/hapsu-harness`. `--state-dir` overrides it for a test. The directory must sit outside the repo.

The file mode must be `0600` or narrower before a live command reads it. `store` creates or updates it at mode `0600` and prints the name, the byte count, and the mode. It does not print the value.

Every live `webhook.ts` (`create`, `list`, `delete`) and `purchase.ts` command fails closed unless `$STATE_DIR/projects.json` exists, is valid (`version: 1`, valid `projects` array), and explicitly authorizes `HAPSU_HARNESS_REVENUECAT_PROJECT_ID` as `service: "revenuecat"`, `role: "scratch"`, `host: "https://api.revenuecat.com"`. Missing/malformed `projects.json`, missing `HAPSU_HARNESS_REVENUECAT_PROJECT_ID`, unlisted project IDs, `sample`, and `seeded` entries are refused with zero network or browser activity.

Names:

| Name | Value |
|---|---|
| `HAPSU_HARNESS_REVENUECAT_PROJECT_ID` | Project id from the dashboard |
| `HAPSU_HARNESS_REVENUECAT_SECRET_API_KEY` | v2 secret key, scope `project_configuration:integrations:read_write` only |
| `HAPSU_HARNESS_REVENUECAT_TEST_STORE_API_KEY` | Test Store public key |
| `HAPSU_HARNESS_REVENUECAT_WEBHOOK_AUTHORIZATION` | `Bearer` plus the committed recorder fake token |
| `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` | Written by `create`. Not printed. |
| `HAPSU_HARNESS_REVENUECAT_SIGNING_SECRET` | Written by `create` when the response has `signing_secret`. Not printed. |

## Approval file

Live commands refuse when `approvals.json` has no usable `revenuecat_l2` record. `--dry-run` still prints the planned request, still makes no call, and exits 2 when that record is missing.

```json
{
  "version": 1,
  "revenuecat_l2": {
    "approved_by": "maintainer",
    "approved_at": "2026-12-09T00:00:00Z",
    "max_cost_usd_per_month": 0,
    "running_total_usd_per_month": 0,
    "actions": ["create_project", "keys", "tunnel", "webhook", "test_store_purchase"]
  }
}
```

`approved_by` should be `maintainer` (legacy `PM` records are also accepted while the running total stays within the project's cost ceiling; above that ceiling, `maintainer` is required). Each command checks its own action: `store` checks `keys`, the webhook commands check `webhook`, the purchase script checks `test_store_purchase`, and `check-approval --action tunnel` checks `tunnel`. An `import_level_3` block is not required and is not validated here.

## Commands

```bash
node --experimental-strip-types harness/recorders/rn/agent/revenuecat/webhook.ts --help
node --experimental-strip-types harness/recorders/rn/agent/revenuecat/purchase.ts --help
```

`--dry-run` is supported on `webhook.ts create`, `webhook.ts list`, `webhook.ts delete`, and `purchase.ts`: it prints the planned request with secrets replaced by `<redacted>` and does not call `fetch` or launch a browser. `webhook.ts store` and `webhook.ts check-approval` reject `--dry-run` (exit 2) before reading stdin or touching the filesystem.

`create` sends `POST /v2/projects/{project_id}/integrations/webhooks` with `environment` set to `null` and no `event_types` filter. The webhook URL has to be `https` and its path has to be `/webhooks/revenuecat`. `create` refuses when `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` is already stored or any ownership marker (`active`, `uncertain_create`, or corrupt) exists in `revenuecat-l2-state.json`. Before `POST`, `create` writes an `uncertain_create` marker; if the network or response body read fails after dispatch, if HTTP 201 omits a valid `id`, or if persisting to `credentials.env` fails, it keeps that marker and exits `BLOCKED_NEEDS_HUMAN` with `cleanup_required: yes` and `do_not_revoke_secret_key: yes`.

`list` and `delete` use the same collection. `delete` requires a stored `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` in `credentials.env` and removes only that stored id (`--id` is only an optional equality check against the stored id and cannot target an unrecorded id). On confirmed remote deletion (HTTP 200 or 204, even if the optional response body fails to read), `delete` clears `HAPSU_HARNESS_REVENUECAT_WEBHOOK_ID` and `revenuecat-l2-state.json` while preserving `HAPSU_HARNESS_REVENUECAT_SIGNING_SECRET` for local delivery verification; if local cleanup fails, `delete` exits 2 with `remote_deleted: yes` and `local_cleanup_complete: no` without falsely reporting success. A 429 stops the command without retrying.

`purchase.ts` serves a local page on `127.0.0.1`, loads `@revenuecat/purchases-js` from `--sdk-dir` (default `$STATE_DIR/revenuecat-purchase/node_modules/@revenuecat/purchases-js`), and clicks a documented Test Store success label. It does not run `npm install` or `playwright install`. A missing package or browser exits `BLOCKED_APPROVAL`.

## Tests

`pnpm typecheck` includes this directory through `harness/recorders/rn/tsconfig.json`. Offline Vitest unit tests covering approval gating, secret redaction, webhook create/list/delete, and the Test Store purchase script live in `harness/test/revenuecat-l2-scripts.test.ts` and run under `pnpm test`, `pnpm check`, and CI.

The standalone self-test can also be run directly without Vitest:

```bash
node --experimental-strip-types harness/recorders/rn/agent/revenuecat/selftest.ts
```

The self-test also runs `tsc -p harness/recorders/rn/agent/revenuecat`. Exit 0 means the assertions passed. It does not mean a Mac is ready to record.
