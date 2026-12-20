---
title: "CLI"
description: "Every hapsu command and option, exactly as `hapsu help <command>` prints it."
editUrl: false
---

<!-- Generated from packages/cli/src by website/scripts/generate-reference.ts. Do not edit; run `pnpm --filter @hapsu/website generate`. -->

| Command | Purpose |
|---|---|
| [`hapsu auth`](#hapsu-auth) | Manage local Cloudflare deploy-token authentication (login, status, logout) |
| [`hapsu init`](#hapsu-init) | Create or resume a Hapsu deployment in your Cloudflare account |
| [`hapsu upgrade`](#hapsu-upgrade) | Redeploy Workers of an existing Hapsu deployment |
| [`hapsu status`](#hapsu-status) | Inspect health, domains, Access, webhooks, and drop metrics |
| [`hapsu webhook`](#hapsu-webhook) | Connect a third-party webhook source (e.g. webhook add revenuecat) |
| [`hapsu keys`](#hapsu-keys) | Manage the ingest Worker's write keys (list, add, remove, migrate) |
| [`hapsu mcp-token`](#hapsu-mcp-token) | Replace the MCP token with a new one and print it once (mcp-token rotate) |
| [`hapsu data-token`](#hapsu-data-token) | Write a new data token into the sinks, catalog and Workers (data-token rotate) |
| [`hapsu snippets`](#hapsu-snippets) | Print the SDK and MCP connection snippets of an instance again |
| [`hapsu quota`](#hapsu-quota) | Show or change the ingest Worker's per-write-key ingest cap (show, set) |
| [`hapsu domains`](#hapsu-domains) | Attach Custom Domains to a complete instance (domains add) |
| [`hapsu cf-access`](#hapsu-cf-access) | Protect the MCP Custom Domain with Cloudflare Access (cf-access enable) |
| [`hapsu instances`](#hapsu-instances) | List the Hapsu instances in your Cloudflare account |
| [`hapsu teardown`](#hapsu-teardown) | Permanently remove all Cloudflare resources for an instance |
| [`hapsu import`](#hapsu-import) | Import stored history from PostHog or Mixpanel into an existing Hapsu instance |
| [`hapsu queue-delete-user`](#hapsu-queue-delete-user) | GDPR user deletion: add, list, cancel, or view the history of the weekly cleanup |
| [`hapsu tool`](#hapsu-tool) | List or call the MCP tools against your data (same registry as hapsu-mcp) |

```text
hapsu: command-line tool for self-hosted Hapsu on Cloudflare

Usage:
  hapsu <command> [options]
  hapsu help <command>

Commands:
  auth               Manage local Cloudflare deploy-token authentication (login, status, logout)
  init               Create or resume a Hapsu deployment in your Cloudflare account
  upgrade            Redeploy Workers of an existing Hapsu deployment
  status             Inspect health, domains, Access, webhooks, and drop metrics
  webhook            Connect a third-party webhook source (e.g. webhook add revenuecat)
  keys               Manage the ingest Worker's write keys (list, add, remove, migrate)
  mcp-token          Replace the MCP token with a new one and print it once (mcp-token rotate)
  data-token         Write a new data token into the sinks, catalog and Workers (data-token rotate)
  snippets           Print the SDK and MCP connection snippets of an instance again
  quota              Show or change the ingest Worker's per-write-key ingest cap (show, set)
  domains            Attach Custom Domains to a complete instance (domains add)
  cf-access          Protect the MCP Custom Domain with Cloudflare Access (cf-access enable)
  instances          List the Hapsu instances in your Cloudflare account
  teardown           Permanently remove all Cloudflare resources for an instance
  import             Import stored history from PostHog or Mixpanel into an existing Hapsu instance
  queue-delete-user  GDPR user deletion: add, list, cancel, or view the history of the weekly cleanup
  tool               List or call the MCP tools against your data (same registry as hapsu-mcp)

Options:
  -h, --help     Show help (also after a command).
  -v, --version  Print the version.
```

## hapsu auth

```text
Usage:
  hapsu auth login [--account-id <id>] [--with-token] [--insecure-storage]
  hapsu auth status [--json]
  hapsu auth logout [--account-id <id> | --all] [--yes]

Manage the local Cloudflare Deploy token used by hapsu CLI commands.

By default, `hapsu auth login` verifies the full Deploy token permissions and stores it in your
OS keychain (macOS Keychain, Windows Credential Manager, or Linux Secret Service). Non-secret
account metadata is stored separately in ~/.config/hapsu/config.json.

Environment variables (CLOUDFLARE_API_TOKEN / CF_API_TOKEN) ALWAYS take precedence over stored
credentials. Irreversible commands (`hapsu teardown` without --dry-run) never execute
non-interactively from stored credentials.

Subcommands:
  login    Verify and save a Cloudflare Deploy token to your OS keychain.
  status   Show active authentication source, account, token validity, and storage health.
           Exits 0 when an active token is available, 1 when missing or invalid.
  logout   Remove stored deploy token(s) from your OS keychain and plaintext store.
           Does NOT revoke the token at Cloudflare.

Options:
  --account-id <id>      Target Cloudflare account ID.
  --with-token           Read the Cloudflare Deploy token from stdin (for scripts/pipes).
  --insecure-storage     (POSIX only) Store token in plaintext at
                         $XDG_STATE_HOME/hapsu/credentials.json (mode 0600) instead of OS keychain.
  --all                  (logout) Remove all stored accounts and sweep orphaned keychain entries.
  -y, --yes              (logout) Do not prompt for confirmation.
  --json                 (status) Print machine-readable JSON on stdout (no raw tokens or full IDs).
  -h, --help             Show this help.

Environment controls:
  HAPSU_NO_STORED_AUTH=1   Disable reading and writing stored credentials completely.
  HAPSU_USE_STORED_AUTH=1  Allow reading stored credentials when CI=true.
  HAPSU_CONFIG_DIR         Override both config and state directory paths.
```

## hapsu init

```text
Usage:
  hapsu init [--name <instance> | --label <label> | --disposable] [options]

Creates or resumes one complete Hapsu deployment in your Cloudflare account:
an R2 bucket with an ownership marker (_hapsu/instance.json) and Basin Catalog (compaction
on, snapshot expiration 1 day), two streams, sinks and pipelines (events, identity_edges),
and the Workers <instance>-ingest (with its per-write-key ingest cap Durable Object),
<instance>-mcp and <instance>-jobs (with its Workflows and containers), each
carrying HAPSU_INSTANCE=<instance>.

In an interactive terminal (stdin and stderr TTY, without --yes, --json, or CI), guides
missing token creation via pre-filled Cloudflare dashboard links (hidden paste, verified
immediately), runs read-only preflight first, asks for any unspecified options (label,
project, ingest cap), confirms before creating anything, and after verification of a first
setup optionally attaches Custom Domains and disables workers.dev, then Cloudflare Access. Without a terminal on stdin
and stderr, with --json, with --yes, or when CI / HAPSU_NON_INTERACTIVE is set, it never
prompts and requires --label, --name, or --disposable (there is no default label).

Creates what is missing, deploys the three Workers with the real stream IDs and their
secrets, and verifies them (health, one event through ingest with the new write key, an
authenticated MCP tools/list). It prints the ingest and MCP URLs with the new write key
(not a secret; shown again any time by hapsu keys list), what to do next (hapsu snippets for
SDK and agent setup, hapsu status), and last, once only, the one secret: the MCP token.
Re-running with --name resumes a marked instance after a failure; on a complete instance it
asks nothing and changes nothing except what explicit --ingest-domain, --mcp-domain or
--access flags ask for. To add Custom Domains or Cloudflare Access later, use hapsu domains
add and hapsu cf-access enable.
One track event (hapsu_init_check) and one $identify event (initializing identity_edges) are
written by verification.

Options:
  --name <instance>        Instance to create or resume (hapsu-<label>).
  --label <label>          Create hapsu-<label> (1-18 lowercase letters or digits; no default;
                           refuses if the instance already exists). With --disposable, a 1-12
                           char tag generating hapsu-<tag><6 random chars>.
  --disposable             Generate a disposable instance with a random label and mark
                           _hapsu/instance.json disposable: true (for CI / automated runs).
  --project <id>           project_id the first write key maps to (default: default).
  --single-token           Reuse the deploy token as data token (stored in the sinks,
                           catalog maintenance and jobs Worker) and, unless HAPSU_SQL_TOKEN
                           is set, as SQL token (MCP Worker). Without it HAPSU_DATA_TOKEN is
                           required (or created interactively in a terminal). To replace
                           it later, run hapsu data-token rotate.
  --ingest-domain <host>   Attach a Worker Custom Domain to <instance>-ingest (e.g.
                           events.example.com). Verifies /healthz then disables workers.dev
                           unless --keep-workers-dev is set.
  --mcp-domain <host>      Attach a Worker Custom Domain to <instance>-mcp (e.g.
                           mcp.example.com). Must differ from --ingest-domain.
  --keep-workers-dev       Keep workers.dev enabled after Custom Domains verify.
  --access                 Protect the MCP Custom Domain with a Self-hosted Cloudflare Access
                           application (Service Token policy) and set ACCESS_AUD on the MCP
                           Worker. Requires Zero Trust enabled and an MCP Custom Domain, and
                           disables workers.dev on the MCP Worker.
  --access-allow <rules>   Comma-separated emails or email domains for the Access Allow policy
                           (e.g. @example.com,alice@example.com). Implies --access.
  --teardown-on-failure    If a step fails, delete the whole instance (for CI).
  --verify-timeout <s>     Seconds to wait for new URLs to answer (default 120).
  --quota-daily <size>     Per-write-key ingest cap per UTC day, decompressed (default
                           100GB, at most ~$10/day per key at the Pipelines sink plus
                           transform price).
  --quota-hourly <size>    Per-write-key ingest cap per UTC hour (default 12GB). Sizes are
                           bytes or decimal KB/MB/GB/TB, e.g. 50MB. Over the cap, ingest
                           answers 429 quota_exceeded.
  -y, --yes                Do not prompt; use defaults for omitted options and proceed
                           immediately (for scripts and AI agents in a TTY).
  --dry-run                Print the plan (what exists, what would be created); change nothing.
  --json                   Print one JSON object on stdout (progress stays on stderr); never prompts.
  --repo <path>            Hapsu checkout to deploy from (or HAPSU_REPO).
  --source package|repo    Select deployment assets. Default: checkout when found, else
                           Worker bundles shipped in the npm package. HAPSU_JOBS_IMAGE
                           overrides the packaged jobs image (registry URL with tag/digest).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID;
                           default: the only account the token sees; interactive picker when
                           multiple accounts are visible in a terminal).

Instance names:
  Every instance uses a single form:
    hapsu-<label>: <label> is 1-18 lowercase letters or digits (no hyphen or underscore, not ingest, mcp, or jobs; for example hapsu-prod)
  init --label <label> creates hapsu-<label> (refusing if that instance already exists).
  init --disposable [--label <tag>] creates a disposable instance with a random label and
  writes "disposable": true into its _hapsu/instance.json bucket marker.
  Every Worker also carries HAPSU_INSTANCE=<instance>. Commands refuse to modify or delete
  any resource whose ownership marker is missing or belongs to another instance.
  init, upgrade and teardown also refuse an instance you protect: list full names in
  HAPSU_PROTECTED_INSTANCES (comma-separated) or in protected-instances.json in the Hapsu
  config directory, as {"protectedInstances": ["hapsu-prod"]}.

Tokens (environment variables, OS keychain via `hapsu auth login`, or guided paste; never flags):
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN
      Deploy token, used only by this command and Wrangler, never stored in a Worker. Account
      permissions: Workers Scripts Edit, Workers R2 Storage Edit, Workers R2 Data Catalog
      (Basin Catalog) Edit, Pipelines Edit, Containers Edit (plus optional Zone Read for
      interactive Custom Domain zone listing, optional Access: Apps and Policies Edit for
      Cloudflare Access, and optional Account Analytics Read).
      Environment variables always override stored credentials; set HAPSU_NO_STORED_AUTH=1
      to disable stored credentials completely.
  HAPSU_DATA_TOKEN
      Account API token with Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers
      R2 SQL Read (the wizard opens a pre-filled page). An R2 Admin Read & Write token also works.
      Stored in the sinks, the catalog maintenance settings and the jobs Worker. Never stored locally.
  HAPSU_SQL_TOKEN (optional, recommended)
      Token with Basin SQL Read, Basin Catalog Read and R2 storage access, for the MCP Worker.
      Default: HAPSU_DATA_TOKEN. Never stored locally.
  HAPSU_ANALYTICS_TOKEN (optional)
      Token with Account Analytics Read for Pipelines drop metrics in `hapsu status`.
      Default: CLOUDFLARE_API_TOKEN. Never stored in a Worker.
  The ingest Worker never receives a token: only its write keys.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu upgrade

```text
Usage:
  hapsu upgrade [--name <instance>] [--only ingest|mcp|jobs] [options]

Redeploys all three existing Workers, or just --only <app>. Requires the deploy token.
When --name is omitted in a terminal, auto-discovers eligible instances in your account
(non-interactive mutations require --name).
Preserves existing secrets, plain variables (including quotas, namespace and Access config),
and each Worker's remote workers.dev setting (fails closed if unreadable).
Before any deploy, both stream schemas must match the selected repo/package assets.
Schema lookup failures or differences also block --dry-run, --only and --skip-verify.
Each Worker gets its HAPSU_INSTANCE marker and MCP the release HAPSU_VERSION. A release
variable missing from the Worker is restored with its release value unless a binding or
Secret holds the name, so a default removed on purpose comes back. A new default for a
variable the Worker already has must be applied explicitly.
Checks the active deployment and probes /healthz on each public Worker's Custom Domain or workers.dev URL.

Options:
  --name <instance>        Instance to upgrade (hapsu-<label>; optional in TTY).
  --only <app>             Redeploy only one Worker: ingest, mcp, or jobs.
  --verify-timeout <s>     Seconds to wait per check (default 120).
  --skip-verify            Skip post-deploy checks (e.g. Cloudflare Access or private ingress).
  --dry-run                Inspect the instance and print the plan.
  --json                   Print one JSON object on stdout (progress stays on stderr).
  --source package|repo    Select deployment assets (default: checkout when found, else package).
  --repo <path>            Hapsu checkout to deploy from (or HAPSU_REPO).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Tokens (environment variables, OS keychain via `hapsu auth login`, or guided paste; never flags):
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN
      Deploy token, used only by this command and Wrangler, never stored in a Worker. Account
      permissions: Workers Scripts Edit, Workers R2 Storage Edit, Workers R2 Data Catalog
      (Basin Catalog) Edit, Pipelines Edit, Containers Edit (plus optional Zone Read for
      interactive Custom Domain zone listing, optional Access: Apps and Policies Edit for
      Cloudflare Access, and optional Account Analytics Read).
      Environment variables always override stored credentials; set HAPSU_NO_STORED_AUTH=1
      to disable stored credentials completely.
  HAPSU_DATA_TOKEN
      Account API token with Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers
      R2 SQL Read (the wizard opens a pre-filled page). An R2 Admin Read & Write token also works.
      Stored in the sinks, the catalog maintenance settings and the jobs Worker. Never stored locally.
  HAPSU_SQL_TOKEN (optional, recommended)
      Token with Basin SQL Read, Basin Catalog Read and R2 storage access, for the MCP Worker.
      Default: HAPSU_DATA_TOKEN. Never stored locally.
  HAPSU_ANALYTICS_TOKEN (optional)
      Token with Account Analytics Read for Pipelines drop metrics in `hapsu status`.
      Default: CLOUDFLARE_API_TOKEN. Never stored in a Worker.
  The ingest Worker never receives a token: only its write keys.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu status

```text
Usage:
  hapsu status [--name <instance>] [--hours <n>] [--json] [--account-id <id>]

Inspects an existing Hapsu deployment: bucket, catalog, streams/sinks/pipelines, Workers,
Custom Domains, Cloudflare Access, configured webhook sources, and Pipelines drop metrics.
Shows the deployed Hapsu version beside this CLI's (unknown for an instance deployed before
the version was recorded; hapsu upgrade records it).
When --name is omitted, auto-discovers Hapsu instances in your account.

Options:
  --name <instance>        Instance to inspect (hapsu-<label>; optional when unambiguous).
  --hours <n>              Lookback window in hours for Pipelines drop metrics
                           (1-720, default 24).
  --json                   Print one JSON object on stdout.
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Tokens (environment variables, OS keychain via `hapsu auth login`, or guided paste; never flags):
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN
      Deploy token, used only by this command and Wrangler, never stored in a Worker. Account
      permissions: Workers Scripts Edit, Workers R2 Storage Edit, Workers R2 Data Catalog
      (Basin Catalog) Edit, Pipelines Edit, Containers Edit (plus optional Zone Read for
      interactive Custom Domain zone listing, optional Access: Apps and Policies Edit for
      Cloudflare Access, and optional Account Analytics Read).
      Environment variables always override stored credentials; set HAPSU_NO_STORED_AUTH=1
      to disable stored credentials completely.
  HAPSU_DATA_TOKEN
      Account API token with Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers
      R2 SQL Read (the wizard opens a pre-filled page). An R2 Admin Read & Write token also works.
      Stored in the sinks, the catalog maintenance settings and the jobs Worker. Never stored locally.
  HAPSU_SQL_TOKEN (optional, recommended)
      Token with Basin SQL Read, Basin Catalog Read and R2 storage access, for the MCP Worker.
      Default: HAPSU_DATA_TOKEN. Never stored locally.
  HAPSU_ANALYTICS_TOKEN (optional)
      Token with Account Analytics Read for Pipelines drop metrics in `hapsu status`.
      Default: CLOUDFLARE_API_TOKEN. Never stored in a Worker.
  The ingest Worker never receives a token: only its write keys.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu webhook

```text
Usage:
  hapsu webhook add <source> [--name <instance>] [--project <id>] [--yes] [--dry-run] [--json]

Connects a webhook source (revenuecat) to <instance>-ingest.
Generates a fresh webhook token, prints the endpoint URL and Authorization header to paste
into the service dashboard, optionally asks for the HMAC signing secret (hidden prompt or
HAPSU_WEBHOOK_SIGNING_SECRET, never a flag), and writes INGEST_WEBHOOK_<SOURCE> in one step.
Worker secrets cannot be read back, so running this command again replaces the whole secret.

Options:
  --name <instance>        Instance to configure (hapsu-<label>; optional in TTY).
  --project <id>           project_id events from this webhook map to (default: default).
  -y, --yes                Do not prompt (uses HAPSU_WEBHOOK_SIGNING_SECRET if set, else skips HMAC);
                           required in non-interactive runs to replace an existing secret.
  --dry-run                Inspect the instance and print the plan without writing or generating a token.
  --json                   Print one JSON object on stdout; never prompts.
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or `hapsu auth login`); see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu keys

```text
Usage:
  hapsu keys list [--name <instance>] [--json] [--account-id <id>]
  hapsu keys add <project> [--name <instance>] [--key <write key>] [--dry-run] [--json]
  hapsu keys remove <key | key_id> [--name <instance>] [--yes] [--dry-run] [--json]
  hapsu keys migrate [--name <instance>] [--yes] [--dry-run] [--json] [--account-id <id>]

Manages the write keys of <instance>-ingest: the plain-text Worker variable INGEST_WRITE_KEYS,
a JSON map {"<write key>": "<project id>"}. A write key ships inside client apps, so it is not
a secret: anyone with Workers read access on the account can see it, and a backend-only key is
not private either. Every change is one Workers settings call that keeps every other key and
binding; nothing is redeployed, and new isolates use the new map within seconds.

  list     Print every key in full, with its project and key_id.
  add      Issue a new key for <project> (or register --key, e.g. an SDK's existing key) and
           print it with the SDK snippets. The other keys are unchanged.
  remove   Remove one key, given exactly, in full or by its key_id; a value that matches
           more than one key is refused. Apps still sending it are refused (401 for Segment
           and PostHog; Mixpanel answers 200 with status 0, "invalid token"). The last key is
           never removed. Asks first (--yes without a terminal).
  migrate  One-time move for instances made before 0.1.0-rc.6, whose map is a Worker secret
           that cannot be read back. Build the map {"<write key>":"<project>"} from what
           hapsu init printed (the write key and project; credentials.write_key and project
           with --json) and add every other key the secret holds, then paste it (hidden
           prompt, or stdin without a terminal; never a flag). Each pasted key is checked
           against the live Worker (refused when it has no public URL), then exactly the
           pasted map replaces the secret: any key left out of the paste stops working, and
           passing checks do not prove the paste is complete. You confirm (--yes without a
           terminal).
           On an instance that already has the variable, migrate only adds the pasted keys.

Run one hapsu keys or hapsu init command at a time against one instance. Before writing,
hapsu keys checks the setting again; if its kind or its readable map changed since the command
first read it (another run's change), it writes nothing and fails: run it again. Two changes
sent within moments of each other can still overwrite one another, and both commands may
report success. If two runs may have overlapped, check the result with hapsu keys list.

Rotate a key: hapsu keys add <project>, ship the new key in your apps, then hapsu keys remove
<old key> once the old app versions are gone.

Options:
  --name <instance>        Instance to change (hapsu-<label>; optional in TTY).
  --key <write key>        add: register this key instead of generating one: 8 to 128
                           characters of A-Z a-z 0-9 . _ ~ + / = - (use --key=-abc for a
                           key that starts with a dash).
  -y, --yes                Do not prompt (required without a terminal for remove and migrate).
  --dry-run                Show what would change; write nothing.
  --json                   Print one JSON object on stdout; never prompts.
  --repo <path>            Hapsu checkout whose ingest config to use (or HAPSU_REPO).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or `hapsu auth login`); see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu mcp-token

```text
Usage:
  hapsu mcp-token rotate [--name <instance>] [--yes] [--dry-run] [--json] [--account-id <id>]

Replaces the MCP_AUTH_TOKENS secret on <instance>-mcp with one new token (the same generator as
hapsu init), checks it with an authenticated MCP tools/list, and prints it once. Hapsu stores no
copy: keep it in a secret manager. The secret cannot be read back, so every previous MCP token
stops working at once (401) until each client gets the new one. Use it also when the token is
lost. On an MCP Worker behind Cloudflare Access, or without a public URL, the token is replaced
but not checked, and a note says so.

Zero-downtime rotation (old and new token accepted together for a while) stays a Wrangler step:
see docs/guides/operations.md, section 3.2.

Asks first: "Every MCP client using the current token gets 401 until you give it the new one.
Replace MCP_AUTH_TOKENS on <instance>-mcp?" (--yes without a terminal).

If the answer to the write is lost, the new token is checked with tools/list: accepted, the run
succeeds as usual; otherwise it fails without printing the token and says the outcome is
unknown. Running the command again is always safe: it issues another new token.

Results for automation (--json):
  exit 0, ok true                  replaced; verified false when it could not be checked.
  exit 1, ok false, mcp_token set  replaced, but the new token was not accepted in time:
                                   keep this token, old tokens no longer work.
  exit 1, ok false, error only     nothing written, or the outcome is unknown: run it again.

Options:
  --name <instance>        Instance to change (hapsu-<label>; required without a terminal,
                           also with --dry-run).
  -y, --yes                Do not prompt (required without a terminal).
  --dry-run                Show what would change; write nothing and issue no token.
  --json                   Print one JSON object on stdout ({ok, instance, mcp_token, mcp_url,
                           verified, replaced}) at the end; never prompts.
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or `hapsu auth login`); see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu data-token

```text
Usage:
  hapsu data-token rotate --name <instance> [--json] [--account-id <id>]

Writes a new data token into every place hapsu init stored it, then checks them. Use it to
replace the token before you revoke it, or to recover after it expired or was revoked.

The new token is HAPSU_DATA_TOKEN, or the deploy token itself when HAPSU_DATA_TOKEN is unset (a
--single-token instance). It goes into both Pipelines sinks (Update Sink, then Update Pipeline
Tables), HAPSU_CATALOG_TOKEN on <instance>-jobs, BASIN_SQL_TOKEN on <instance>-mcp, and the
catalog maintenance credential (compaction 128 MB and snapshot expiration 1d, keep 5, stay on).
BASIN_SQL_TOKEN rule: HAPSU_SQL_TOKEN if it is set, otherwise the data token (as hapsu init).
So that token needs Workers R2 SQL Read too. If HAPSU_DATA_TOKEN is unset, the deploy token
becomes the data token. If HAPSU_SQL_TOKEN is unset, the resolved data token overwrites
BASIN_SQL_TOKEN, including a previously separate SQL secret. If both are unset, the deploy token
is written everywhere. The manual steps in the operations guide leave a separate BASIN_SQL_TOKEN
alone; this command always writes it.

First it checks the token (active, can list R2 buckets and the catalog; the same for a separate
HAPSU_SQL_TOKEN). If those initial checks fail, nothing is written. They do not prove every
write permission. A write counts only when Cloudflare confirms it. A refusal (for example HTTP
422, code 1012, for a sink token the catalog does not accept; that sink stays unchanged) or an
unconfirmed answer stops the run and lists what was acknowledged and what is not done yet. Fix
the credentials before you run it again. A re-run is not a no-op: it writes every place again
(a safe re-sync).

Then it verifies: the catalog credential status is valid, the maintenance settings read back as
above, both pipelines report running and not outdated (waiting up to 180 s), and one uncached
R2 SQL query succeeds with the BASIN_SQL_TOKEN value.
The SQL check ran directly against R2 SQL with the token written to BASIN_SQL_TOKEN, not through the MCP Worker.
To confirm the MCP Worker, ask a connected agent to run a fresh run_sql query bounded to the last hour (get_status answers from a 5-minute cache).
Only then does it print: Revoke the old token now.

In one measured outage (old token revoked for 5 min 38 s, issue #340), Pipelines held the
records the sinks could not write and delivered them after this kind of update. How long it
holds them was not measured.

Options:
  --name <instance>        Instance to change (hapsu-<label>; required without a terminal).
  --json                   Print one JSON object on stdout ({ok, instance, updated, verified}).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or `hapsu auth login`); see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu snippets

```text
Usage:
  hapsu snippets [--name <instance>] [--key <key | key_id>] [--json] [--account-id <id>]

Prints the SDK and MCP connection snippets of an existing instance again, for one write key,
with its ingest and MCP URLs. Read-only. The write key is not a secret and is shown in full.
The MCP token is a secret that cannot be read back: the snippets always show the placeholder
<MCP_TOKEN> (lost it? hapsu mcp-token rotate --name <instance>). When the ingest Worker has no
public URL, only the MCP part is printed.

Options:
  --name <instance>        Instance to read (hapsu-<label>; optional when unambiguous).
  --key <key | key_id>     The write key to use, matched exactly, in full or by its key_id
                           (hapsu keys list shows them). Required when the instance has more
                           than one key.
  --json                   Print one JSON object on stdout ({ok, instance, ingest_url, mcp_url,
                           write_key, key_id, project, access_protected, snippets}).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or `hapsu auth login`); see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu quota

```text
Usage:
  hapsu quota show [--name <instance>] [--json] [--account-id <id>]
  hapsu quota set [--daily <size>] [--hourly <size>] [--name <instance>]
                  [--dry-run] [--json] [--account-id <id>]

Shows or changes the ingest cap of <instance>-ingest: the plain-text Worker variables
QUOTA_DAILY_BYTES and QUOTA_HOURLY_BYTES, the bytes each write key may send per UTC day and per
UTC hour (decompressed). Over the cap, ingest answers 429 quota_exceeded.

  show     Print the two caps and where per-key overrides and usage live (the quota
           Durable Object's tables budget and usage, in the dashboard's Data Studio).
  set      Change one or both caps (at least one flag). One Workers settings call that
           keeps every other binding (the write keys, secrets and HAPSU_INSTANCE marker
           included), then reads the values back; nothing is redeployed, and new isolates use
           them within seconds. Lowering asks no confirmation: the change is undone by setting
           a higher value. Per-key overrides in the quota Durable Object are kept. Refused
           when the settings read shows no write keys, or a quota name is a secret or any
           binding but plain text.

Do not run hapsu quota set, hapsu keys or hapsu init against one instance from two places at
once.

Options:
  --name <instance>        Instance to inspect or change (hapsu-<label>; optional in TTY, and
                           for show when only one instance is found).
  --daily <size>           set: per-write-key ingest cap per UTC day (hapsu init's
                           --quota-daily, same sizes).
  --hourly <size>          set: per-write-key ingest cap per UTC hour (hapsu init's
                           --quota-hourly). Sizes are bytes or decimal KB/MB/GB/TB, e.g. 50MB.
  --dry-run                set: show what would change; write nothing.
  --json                   Print one JSON object on stdout; never prompts.
  --repo <path>            set: Hapsu checkout whose ingest config to use (or HAPSU_REPO).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or `hapsu auth login`); see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu domains

```text
Usage:
  hapsu domains add [--name <instance>] [--ingest <host>] [--mcp <host>] [--keep-workers-dev]
                    [--yes] [--json] [--verify-timeout <s>] [--account-id <id>]

Attaches Worker Custom Domains to <instance>-ingest and <instance>-mcp of a complete instance
(the optional Custom Domain step of hapsu init), checks https://<host>/healthz, then turns
workers.dev off on each Worker whose Custom Domain answers, unless --keep-workers-dev is set.
Clients that still use a workers.dev URL then stop working: give them the new URLs (hapsu
snippets --name <instance>). Nothing is ever detached: to undo, detach the domain or turn
workers.dev back on in the Cloudflare dashboard.

In a terminal without host flags, asks init's questions: the zone, the hostnames, and whether
to turn workers.dev off. With host flags in a terminal, it lists the hosts to attach and whether
workers.dev is turned off, and asks before changing anything. Without a terminal it needs
--name, --yes, and --ingest or --mcp.

Refused before any change: a protected instance, an instance that is not complete (finish it
with hapsu init --name <instance>), a Worker without this instance's HAPSU_INSTANCE marker, and
a hostname outside the account's active zones or attached to another Worker. Without Zone Read
on the deploy token it refuses, with or without host flags, since the zones cannot be checked. When one host
answers and another fails, the first stays and the retry names only the other.

Options:
  --name <instance>        Instance to change (hapsu-<label>; required without a terminal).
  --ingest <host>          Custom Domain for <instance>-ingest (e.g. events.example.com).
  --mcp <host>             Custom Domain for <instance>-mcp (e.g. mcp.example.com). Must differ
                           from --ingest.
  --keep-workers-dev       Keep workers.dev on after the Custom Domains answer.
  -y, --yes                Do not prompt (required without a terminal).
  --json                   Print one JSON object on stdout: {ok, instance, custom_domains, urls}, or
                           on failure {ok: false, instance, error, retry_command?,
                           custom_domains?}; never prompts.
  --verify-timeout <s>     Seconds to wait for each new URL to answer (default 120).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires only the deploy token (Zone Read lists the zones in a terminal); see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed, incomplete or refused (a blocked operation),
2 usage or configuration error (a protected instance is refused with 2).
```

## hapsu cf-access

```text
Usage:
  hapsu cf-access enable [--name <instance>] [--allow <rules>] [--yes] [--json]
                         [--verify-timeout <s>] [--account-id <id>]

Protects the MCP Custom Domain of a complete instance with a Self-hosted Cloudflare Access
application (the optional Access step of hapsu init): creates the application with a Service
Token policy (and an Allow policy for --allow), sets ACCESS_AUD on <instance>-mcp, turns its
workers.dev URL off, and checks that the MCP URL answers with an Access challenge. MCP clients
then need Service Token headers. An application this instance already has is kept with its
policies, and ACCESS_AUD is still set. The only deletion is of a new application this run
created when configuring it then fails; to undo a finished run, delete the application in Zero
Trust.

In a terminal without --allow, asks init's question (and waits while you turn Zero Trust on or
grant Access Edit). With --allow in a terminal, it lists the changes and asks first. Without a
terminal it needs --name and --yes; without --allow the application gets only the Service Token
policy.

Refused before any change: a protected instance, an instance that is not complete, a Worker
without this instance's HAPSU_INSTANCE marker, no MCP Custom Domain (add one with hapsu domains
add --mcp <host>), Zero Trust off or a token that cannot list Access applications (the check
reads; a token without Access Edit fails at the first write), another Access application on the
hostname, and --allow when the application exists (change its
policies in Zero Trust, or run again without --allow).

Options:
  --name <instance>        Instance to change (hapsu-<label>; required without a terminal).
  --allow <rules>          Comma-separated emails or email domains for the Allow policy
                           (e.g. @example.com,alice@example.com).
  -y, --yes                Do not prompt (required without a terminal).
  --json                   Print one JSON object on stdout: {ok, instance, access, urls}, or on
                           failure {ok: false, instance, error, retry_command?, access?};
                           never prompts.
  --verify-timeout <s>     Seconds to wait for the Access challenge (default 120).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires only the deploy token, with Access: Apps and Policies Edit; see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed, incomplete or refused (a blocked operation),
2 usage or configuration error (a protected instance is refused with 2).
```

## hapsu instances

```text
Usage:
  hapsu instances [--json] [--account-id <id>]

Lists the Hapsu instances in one Cloudflare account, read-only: every name with a Worker
carrying its HAPSU_INSTANCE marker, or a hapsu-<label> R2 bucket. STATE is complete (all three
Workers and the bucket exist; this is not a health check), partial (with what is missing), or
bucket only, unverified (no marked Worker yet), plus default for the stored default instance.
Nothing is kept locally: Cloudflare is the source of truth. If the token may not list the R2
buckets or read a Worker's settings, the command fails instead of reporting that part missing.

Options:
  --json                   Print one JSON object on stdout.
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Inspect one: hapsu status --name <instance>.

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or `hapsu auth login`); see `hapsu init --help`.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu teardown

```text
Usage:
  hapsu teardown [--name <instance>] [--yes] [--allow-non-disposable] [--dry-run] [--json] [--account-id <id>]

Lists everything of the instance, verifies its ownership markers (_hapsu/instance.json and
HAPSU_INSTANCE), asks you to confirm (typing the instance name for non-disposable instances),
then deletes container applications, Cloudflare Access applications, Custom Domains, Workers
(with their Durable Object namespaces), the Workflow, registry images, pipelines, sinks,
streams, the tables, the bucket's R2 Data Catalog record, every object in the bucket
(deleting _hapsu/instance.json last), and the bucket, and lists the account again to show nothing is left. (Cloudflare does not
auto-delete Advanced Certificates on your zone.) This deletes all collected events and
cannot be undone.

Safety: names outside hapsu-<label>, protected instances (HAPSU_PROTECTED_INSTANCES or
protected-instances.json in the Hapsu config directory), and resources without valid Hapsu
ownership markers are always refused. Non-interactive teardown (--yes / non-TTY, without
--dry-run) requires an explicit --name <instance>, CLOUDFLARE_API_TOKEN in the environment
(stored credentials cannot be used), and --allow-non-disposable when the instance is not
marked disposable.

Options:
  --name <instance>        Instance to remove (hapsu-<label>; required with --yes).
  -y, --yes                Do not ask (required without a terminal).
  --allow-non-disposable   Allow non-interactive teardown of an instance not marked disposable.
  --dry-run                List what would be removed; delete nothing.
  --json                   Print one JSON object on stdout.
  --repo <path>            Hapsu checkout to use for Wrangler (or HAPSU_REPO).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or interactive `hapsu auth login`); see `hapsu init --help`.

Instance names:
  Every instance uses a single form:
    hapsu-<label>: <label> is 1-18 lowercase letters or digits (no hyphen or underscore, not ingest, mcp, or jobs; for example hapsu-prod)
  init --label <label> creates hapsu-<label> (refusing if that instance already exists).
  init --disposable [--label <tag>] creates a disposable instance with a random label and
  writes "disposable": true into its _hapsu/instance.json bucket marker.
  Every Worker also carries HAPSU_INSTANCE=<instance>. Commands refuse to modify or delete
  any resource whose ownership marker is missing or belongs to another instance.
  init, upgrade and teardown also refuse an instance you protect: list full names in
  HAPSU_PROTECTED_INSTANCES (comma-separated) or in protected-instances.json in the Hapsu
  config directory, as {"protectedInstances": ["hapsu-prod"]}.

Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.
```

## hapsu import

```text
Usage:
  hapsu import posthog [options]
  hapsu import posthog --name <instance> --attach [instance-id]
  hapsu import posthog --name <instance> --verify [options]
  hapsu import posthog --name <instance> --cancel [instance-id]
  hapsu import posthog --name <instance> --cleanup-secret
  hapsu import mixpanel [options]   (same modes as posthog)

Copies stored PostHog events, or Mixpanel events and user profiles, into an existing Hapsu
instance remotely on Cloudflare (hapsu-jobs ImportWorkflow + ImportContainer, brief 6.9). Safe to
detach or close your terminal after starting — Cloudflare continues running and advancing the
watermark per batch.

Only closed UTC day partitions within [today(UTC) - retention, eligible_through(now)]
(UTC days that ended at least 48 hours ago) are imported; newer days wait for the next run.

Target & Discovery:
      --name <instance>        Hapsu instance name (or HAPSU_INSTANCE; auto-selected if only one
                               exists in your Cloudflare account; --instance is an alias).
      --account-id <id>        Cloudflare account ID (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).
  -p, --project <id>           Hapsu project_id for imported rows (default: saved profile or
                               "default").

PostHog Source:
      --posthog-project <id>   PostHog project ID (or paste a PostHog project URL interactively;
                               optional on repeat runs once a profile exists).
      --posthog-host <url>     Public HTTPS PostHog host (or POSTHOG_HOST; default
                               https://us.posthog.com).
      --update-posthog-key     Prompt/read a new POSTHOG_API_KEY and update it on <instance>-jobs.
      --export-lookback-days <n>
                               Extra days before each batch included in PostHog exports for
                               late-delivered events, 0-30 (default 1).

Mixpanel Source:
      --mixpanel-project <id>  Mixpanel project ID (Project Settings; optional on repeat runs).
      --mixpanel-region <us|eu|in>
                               Where Mixpanel stores the project's data (default us).
      --mixpanel-timezone <name>
                               Project timezone as an IANA name such as Asia/Seoul (default UTC).
                               Needed for projects created before 2023, which store event times in
                               local time. The import refuses to start when recent events do not
                               match it.
      --no-profiles            Import events only. By default user profiles are imported too; they
                               usually contain names and email addresses.
      --update-mixpanel-credentials
                               Prompt/read a new service account and update it on <instance>-jobs.

Modes:
      --attach [id]            Watch an active or latest ImportWorkflow (ID optional).
      --verify                 Run remote count verification inside hapsu-jobs. PostHog: HogQL vs
                               Basin SQL with the stored key. Mixpanel: counts recorded while
                               importing vs Basin SQL, without contacting Mixpanel.
      --cancel [id]            Terminate an active ImportWorkflow with rollback (releases locks
                               and cleans up staging).
      --dry-run                Validate settings & display the import plan without writing
                               secrets or triggering a Workflow.
      --cleanup-secret         Delete the temporary POSTHOG_API_KEY or MIXPANEL_SERVICE_ACCOUNT from
                               <instance>-jobs after cutover.

Window, Batching & Execution:
      --from <YYYY-MM-DD>      Inclusive UTC start day (default: day after watermark, else
                               retention cutoff — resolved on Cloudflare).
      --to <YYYY-MM-DD>        Inclusive UTC end day (default: latest closed UTC day).
      --batch-days <n>         Target UTC days per remote batch, 1-30 (default 5).
      --retention-days <n>     Retention window in days (default 365; forwarded
                               to ImportWorkflow only when explicitly passed).
      --no-watermark           Ignore and do not advance the R2 import watermark.
      --run-id <id>            Explicit run ID for staging & Workflow instance ID.
      --now <iso>              Fix the reference clock (UTC ISO 8601; cannot be in the future).
      --wait                   Block until ImportWorkflow finishes (default in interactive TTY;
                               non-TTY detaches unless --wait is passed).
      --detach                 Return immediately after triggering ImportWorkflow (exit 0).
      --workflow-timeout-minutes <n>
                               Max minutes to wait when tailing (0 = unlimited; default 1440).

Privacy Overrides (auto-read from <instance>-ingest by default):
      --collect-ip             Keep client SDK $ip in context.ip (PRIVACY_COLLECT_IP=true).
      --no-user-agent          Drop User-Agent headers (PRIVACY_COLLECT_USER_AGENT=false).
      --strip-query-string     Strip URL query strings (PRIVACY_STRIP_URL_QUERY=true).

Output & Prompts:
  -y, --yes                    Skip interactive prompts and confirmation (for scripts/CI).
      --json                   Print one JSON report to stdout.
  -h, --help                   Show this help.

Credentials (environment or guided TTY prompt — never pass tokens as flags):
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN
                               Cloudflare token with Account > Workers Scripts > Edit.
  POSTHOG_API_KEY              PostHog Personal API Key (scopes: batch_export:read, batch_export:write, query:read;
                               only needed once — stored as a Worker secret on <instance>-jobs).
  MIXPANEL_SERVICE_ACCOUNT_USERNAME / MIXPANEL_SERVICE_ACCOUNT_SECRET
                               Mixpanel service account with the Consumer role in the project
                               (stored together once as MIXPANEL_SERVICE_ACCOUNT).
  HAPSU_SQL_TOKEN / BASIN_SQL_TOKEN
                               Optional. Lets the Mixpanel import warn about live rows that are
                               older than the profiles can be ordered against.

Exit status: 0 done or detached, 1 failed or verification mismatch, 2 usage error.
```

## hapsu queue-delete-user

```text
Usage:
  hapsu queue-delete-user add <user-id> --project <project-id> [--yes] [--dry-run]
  hapsu queue-delete-user list [--project <project-id>]
  hapsu queue-delete-user cancel <request-id> [--dry-run]
  hapsu queue-delete-user history [--json]

Queues a GDPR deletion of one user's events and identity edges. The weekly hapsu-jobs run
deletes every queued user in one batch. Deletion cannot be undone.

The request goes to hapsu-jobs/gdpr/queue.json in your data bucket (the queue the job
reads), written with conditional PUTs so concurrent writers never lose a request. A bucket
whose _hapsu/instance.json marker names another instance is refused.

Subcommands:
  add <user-id>          Queue the deletion of one user in one project.
  list                   Show queued requests and the batch the job is running.
  cancel <request-id>    Remove a queued request that the job has not claimed yet.
  history                Show the latest 20 batches the job ran, with their deletion
                         counts (from each batch's report.json).

Arguments:
  <user-id>              The user ID exactly as your app sent it (events.user_id). Case,
                         leading zeros and characters matter. Put -- before an ID that
                         starts with "-", after the options:
                         add --project <id> --yes -- -legacy-id

Options:
  -p, --project <id>     Project the user's events carry (required for add; filters list).
  -y, --yes              Do not ask for confirmation (for scripts).
      --dry-run          Show the queue file that would be written; write nothing.
      --json             Print one JSON object instead of text.
      --account-id <id>  Cloudflare account ID (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).
      --name <instance>  Hapsu instance whose bucket holds the queue (or --bucket / HAPSU_BUCKET;
                         or HAPSU_INSTANCE).
      --bucket <name>    R2 data bucket (or HAPSU_BUCKET).
      --prefix <prefix>  Queue location in the bucket (or HAPSU_GDPR_PREFIX;
                         default hapsu-jobs/gdpr/).
  -h, --help             Show this help.

Credentials (environment only):
  CLOUDFLARE_API_TOKEN / CF_API_TOKEN       API token with R2 read and write on the bucket;
                                            S3 credentials are derived from it.
  HAPSU_R2_ACCESS_KEY_ID + HAPSU_R2_SECRET_ACCESS_KEY
                                            R2 S3 keys, used instead of the token if set.

Exit status: 0 done, 1 refused or failed (duplicate, claimed, invalid queue), 2 usage or
configuration error.
```

## hapsu tool

```text
Usage:
  hapsu tool list [--pretty]
  hapsu tool call <tool> [<json-args> | -] [options]

Runs the hapsu-mcp tools (get_schema, run_sql, list_events, list_property_keys,
resolve_identity, get_user_timeline, get_status, list_projects, render_chart,
metric_timeseries, funnel)
against your data with the Worker's registry, SQL guard and scan-byte limit. Prints the
tool's result envelope as JSON; --pretty prints it as text.

Arguments:
  <tool>                 Tool name (see: hapsu tool list).
  <json-args>            Tool input as a JSON object, e.g. '{"days": 7}'. "-" reads it from
                         stdin. Default {}.

Options:
      --pretty           Readable text instead of JSON.
      --project <id>     Default project_id for convenience tools (Worker: defaultProjectId).
      --namespace <ns>   Catalog namespace (or HAPSU_NAMESPACE; default hapsu).
      --max-scan-bytes <n>
                         EXPLAIN scan-byte ceiling (or MAX_SCAN_BYTES; default 200 GB, as the
                         Worker).
      --now <iso>        Fix the clock for time windows (reproducible output).
      --account-id <id>  Cloudflare account ID (or BASIN_ACCOUNT_ID / CLOUDFLARE_ACCOUNT_ID /
                         CF_ACCOUNT_ID).
      --name <instance>  Hapsu instance (its bucket; or --bucket / BASIN_BUCKET / HAPSU_BUCKET;
                         or HAPSU_INSTANCE).
      --bucket <name>    R2 bucket with the catalog (or BASIN_BUCKET / HAPSU_BUCKET).
  -h, --help             Show this help.

Credentials (environment only): BASIN_SQL_TOKEN / CLOUDFLARE_API_TOKEN / CF_API_TOKEN, a
token with R2 SQL read access. get_schema and tool list need none.

Exit status: 0 the tool succeeded, 1 the tool returned an error envelope, 2 usage or
configuration error.
```
