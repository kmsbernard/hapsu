import { parseArgs } from "node:util";
import { type AccessConfig, parseAccessAllowRules } from "../cf/access.ts";
import { CloudflareApi } from "../cf/api.ts";
import { resolveDeployAuth } from "../cf/auth-resolver.ts";
import { deps } from "../cf/context.ts";
import {
  DATA_TOKEN_ACTIONS,
  type DataTokenAction,
  runDataTokenRotate,
  SQL_CHECK_NOTE,
} from "../cf/data-token.ts";
import { type InstanceEligibility, resolveInstance } from "../cf/discovery.ts";
import { type CustomDomainConfig, checkHostnameFlag, targetsFromConfig } from "../cf/domains.ts";
import { runEdgeCommand } from "../cf/edge-command.ts";
import { runInit } from "../cf/init.ts";
import {
  ACCESS_COMMAND,
  ACCESS_ENABLE,
  DEFAULT_VERIFY_TIMEOUT_SECONDS,
  generateInstanceName,
  isNonInteractiveInit,
  PROJECT_RE,
  parseSize,
} from "../cf/init-args.ts";
import { runGuidedInit } from "../cf/init-wizard.ts";
import { runInstances } from "../cf/instances.ts";
import { KEYS_ACTIONS, type KeysAction, runKeys } from "../cf/keys.ts";
import { MCP_TOKEN_ACTIONS, type McpTokenAction, runMcpToken } from "../cf/mcp-token.ts";
import { DEFAULT_METRICS_HOURS, MAX_METRICS_HOURS } from "../cf/metrics.ts";
import {
  assertInstanceOperationAllowed,
  assertTeardownAllowed,
  checkDisposableTag,
  checkInstanceName,
  checkLabel,
  instanceNames,
  NAMING_RULE,
} from "../cf/naming.ts";
import { QUOTA_ACTIONS, type QuotaAction, runQuota } from "../cf/quota.ts";
import { runSnippets } from "../cf/snippets-command.ts";
import { type DeploySource, resolveSource } from "../cf/source.ts";
import { runStatus } from "../cf/status.ts";
import { runTeardown } from "../cf/teardown.ts";
import { CancelledError } from "../cf/ui.ts";
import { runUpgrade } from "../cf/upgrade.ts";
import {
  isWebhookSource,
  runWebhookAdd,
  WEBHOOK_SIGNING_SECRET_ENV,
  WEBHOOK_SOURCES,
  type WebhookSource,
} from "../cf/webhook.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io, UsageError } from "../io.ts";

export { parseSize };

const INSTANCE_NAMING_HELP = `Instance names:
  Every instance uses a single form:
    ${NAMING_RULE}
  init --label <label> creates hapsu-<label> (refusing if that instance already exists).
  init --disposable [--label <tag>] creates a disposable instance with a random label and
  writes "disposable": true into its _hapsu/instance.json bucket marker.
  Every Worker also carries HAPSU_INSTANCE=<instance>. Commands refuse to modify or delete
  any resource whose ownership marker is missing or belongs to another instance.
  init, upgrade and teardown also refuse an instance you protect: list full names in
  HAPSU_PROTECTED_INSTANCES (comma-separated) or in protected-instances.json in the Hapsu
  config directory, as {"protectedInstances": ["hapsu-prod"]}.`;

const TOKENS_HELP = `Tokens (environment variables, OS keychain via \`hapsu auth login\`, or guided paste; never flags):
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
      Token with Account Analytics Read for Pipelines drop metrics in \`hapsu status\`.
      Default: CLOUDFLARE_API_TOKEN. Never stored in a Worker.
  The ingest Worker never receives a token: only its write keys.`;

const EXIT_STATUS_HELP =
  "Exit status: 0 done (status: complete), 1 failed or incomplete, 2 usage or configuration error.";
const EDGE_EXIT_STATUS_HELP =
  "Exit status: 0 done (status: complete), 1 failed, incomplete or refused (a blocked operation),\n2 usage or configuration error (a protected instance is refused with 2).";

export const INIT_HELP = `Usage:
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
add and ${ACCESS_ENABLE}.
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

${INSTANCE_NAMING_HELP}

${TOKENS_HELP}

${EXIT_STATUS_HELP}
`;

export const UPGRADE_HELP = `Usage:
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

${TOKENS_HELP}

${EXIT_STATUS_HELP}
`;

export const STATUS_HELP = `Usage:
  hapsu status [--name <instance>] [--hours <n>] [--json] [--account-id <id>]

Inspects an existing Hapsu deployment: bucket, catalog, streams/sinks/pipelines, Workers,
Custom Domains, Cloudflare Access, configured webhook sources, and Pipelines drop metrics.
Shows the deployed Hapsu version beside this CLI's (unknown for an instance deployed before
the version was recorded; hapsu upgrade records it).
When --name is omitted, auto-discovers Hapsu instances in your account.

Options:
  --name <instance>        Instance to inspect (hapsu-<label>; optional when unambiguous).
  --hours <n>              Lookback window in hours for Pipelines drop metrics
                           (1-${MAX_METRICS_HOURS}, default ${DEFAULT_METRICS_HOURS}).
  --json                   Print one JSON object on stdout.
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

${TOKENS_HELP}

${EXIT_STATUS_HELP}
`;

export const WEBHOOK_HELP = `Usage:
  hapsu webhook add <source> [--name <instance>] [--project <id>] [--yes] [--dry-run] [--json]

Connects a webhook source (${WEBHOOK_SOURCES.join(", ")}) to <instance>-ingest.
Generates a fresh webhook token, prints the endpoint URL and Authorization header to paste
into the service dashboard, optionally asks for the HMAC signing secret (hidden prompt or
${WEBHOOK_SIGNING_SECRET_ENV}, never a flag), and writes INGEST_WEBHOOK_<SOURCE> in one step.
Worker secrets cannot be read back, so running this command again replaces the whole secret.

Options:
  --name <instance>        Instance to configure (hapsu-<label>; optional in TTY).
  --project <id>           project_id events from this webhook map to (default: default).
  -y, --yes                Do not prompt (uses ${WEBHOOK_SIGNING_SECRET_ENV} if set, else skips HMAC);
                           required in non-interactive runs to replace an existing secret.
  --dry-run                Inspect the instance and print the plan without writing or generating a token.
  --json                   Print one JSON object on stdout; never prompts.
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or \`hapsu auth login\`); see \`hapsu init --help\`.

${EXIT_STATUS_HELP}
`;

export const KEYS_HELP = `Usage:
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

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or \`hapsu auth login\`); see \`hapsu init --help\`.

${EXIT_STATUS_HELP}
`;

export const DATA_TOKEN_HELP = `Usage:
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
${SQL_CHECK_NOTE.trimEnd()}
Only then does it print: Revoke the old token now.

In one measured outage (old token revoked for 5 min 38 s, issue #340), Pipelines held the
records the sinks could not write and delivered them after this kind of update. How long it
holds them was not measured.

Options:
  --name <instance>        Instance to change (hapsu-<label>; required without a terminal).
  --json                   Print one JSON object on stdout ({ok, instance, updated, verified}).
  --account-id <id>        Cloudflare account (or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID).

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or \`hapsu auth login\`); see \`hapsu init --help\`.

${EXIT_STATUS_HELP}
`;

export const MCP_TOKEN_HELP = `Usage:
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

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or \`hapsu auth login\`); see \`hapsu init --help\`.

${EXIT_STATUS_HELP}
`;

export const QUOTA_HELP = `Usage:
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

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or \`hapsu auth login\`); see \`hapsu init --help\`.

${EXIT_STATUS_HELP}
`;

export const DOMAINS_HELP = `Usage:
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

Requires only the deploy token (Zone Read lists the zones in a terminal); see \`hapsu init --help\`.

${EDGE_EXIT_STATUS_HELP}
`;

export const ACCESS_HELP = `Usage:
  ${ACCESS_ENABLE} [--name <instance>] [--allow <rules>] [--yes] [--json]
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

Requires only the deploy token, with Access: Apps and Policies Edit; see \`hapsu init --help\`.

${EDGE_EXIT_STATUS_HELP}
`;

export const SNIPPETS_HELP = `Usage:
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

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or \`hapsu auth login\`); see \`hapsu init --help\`.

${EXIT_STATUS_HELP}
`;

export const INSTANCES_HELP = `Usage:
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

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or \`hapsu auth login\`); see \`hapsu init --help\`.

${EXIT_STATUS_HELP}
`;

export const TEARDOWN_HELP = `Usage:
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

Requires the deploy token (CLOUDFLARE_API_TOKEN / CF_API_TOKEN or interactive \`hapsu auth login\`); see \`hapsu init --help\`.

${INSTANCE_NAMING_HELP}

${EXIT_STATUS_HELP}
`;

const OPTIONS = {
  name: { type: "string" },
  label: { type: "string" },
  disposable: { type: "boolean" },
  "allow-non-disposable": { type: "boolean" },
  project: { type: "string" },
  key: { type: "string" },
  "single-token": { type: "boolean" },
  "teardown-on-failure": { type: "boolean" },
  "verify-timeout": { type: "string" },
  "quota-daily": { type: "string" },
  "quota-hourly": { type: "string" },
  daily: { type: "string" },
  hourly: { type: "string" },
  "ingest-domain": { type: "string" },
  ingest: { type: "string" },
  mcp: { type: "string" },
  allow: { type: "string" },
  "mcp-domain": { type: "string" },
  "keep-workers-dev": { type: "boolean" },
  access: { type: "boolean" },
  "access-allow": { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  repo: { type: "string" },
  source: { type: "string" },
  only: { type: "string" },
  "skip-verify": { type: "boolean" },
  "account-id": { type: "string" },
  hours: { type: "string" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
} as const;

type DeployCommand =
  | "init"
  | "upgrade"
  | "status"
  | "webhook"
  | "keys"
  | "mcp-token"
  | "data-token"
  | "snippets"
  | "quota"
  | "domains"
  | "access"
  | "instances"
  | "teardown";

const ALLOWED: Readonly<Record<DeployCommand, readonly string[]>> = {
  init: [
    "name",
    "label",
    "disposable",
    "project",
    "single-token",
    "teardown-on-failure",
    "verify-timeout",
    "quota-daily",
    "quota-hourly",
    "ingest-domain",
    "mcp-domain",
    "keep-workers-dev",
    "access",
    "access-allow",
    "dry-run",
    "json",
    "yes",
    "repo",
    "source",
    "account-id",
  ],
  upgrade: [
    "name",
    "only",
    "skip-verify",
    "verify-timeout",
    "dry-run",
    "json",
    "source",
    "repo",
    "account-id",
  ],
  status: ["name", "hours", "json", "account-id"],
  webhook: ["name", "project", "yes", "dry-run", "json", "account-id"],
  keys: ["name", "key", "yes", "dry-run", "json", "repo", "source", "account-id"],
  "mcp-token": ["name", "yes", "dry-run", "json", "account-id"],
  "data-token": ["name", "json", "account-id"],
  snippets: ["name", "key", "json", "account-id"],
  quota: ["name", "daily", "hourly", "dry-run", "json", "repo", "source", "account-id"],
  domains: [
    "name",
    "ingest",
    "mcp",
    "keep-workers-dev",
    "yes",
    "json",
    "verify-timeout",
    "account-id",
  ],
  access: ["name", "allow", "yes", "json", "verify-timeout", "account-id"],
  instances: ["json", "account-id"],
  teardown: ["name", "yes", "allow-non-disposable", "dry-run", "json", "repo", "account-id"],
};

const ROTATE_DATA_TOKEN = "rotate the data token of";

const EDGE_OPERATION = {
  domains: "attach Custom Domains to",
  access: "enable Cloudflare Access on",
} as const;

/** init's flag names and their names under hapsu domains add / cf-access enable. */
const EDGE_RENAMED = {
  domains: [
    ["ingest-domain", "ingest <host>"],
    ["mcp-domain", "mcp <host>"],
  ],
  access: [["access-allow", "allow <rules>"]],
} as const;

const COMMAND_HELP: Readonly<Record<DeployCommand, string>> = {
  init: INIT_HELP,
  upgrade: UPGRADE_HELP,
  status: STATUS_HELP,
  webhook: WEBHOOK_HELP,
  keys: KEYS_HELP,
  "mcp-token": MCP_TOKEN_HELP,
  "data-token": DATA_TOKEN_HELP,
  snippets: SNIPPETS_HELP,
  quota: QUOTA_HELP,
  domains: DOMAINS_HELP,
  access: ACCESS_HELP,
  instances: INSTANCES_HELP,
  teardown: TEARDOWN_HELP,
};

export const initCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("init", args, io);
export const upgradeCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("upgrade", args, io);
export const statusCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("status", args, io);
export const webhookCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("webhook", args, io);
const KEYS_IMPORT_RENAMED =
  'unknown hapsu keys action "import" (renamed; use hapsu keys migrate. hapsu import is the history import)';

export const keysCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("keys", args, io);
export const mcpTokenCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("mcp-token", args, io);
export const dataTokenCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("data-token", args, io);
export const snippetsCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("snippets", args, io);
export const quotaCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("quota", args, io);
export const domainsCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("domains", args, io);
export const accessCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("access", args, io);
export const instancesCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("instances", args, io);
export const teardownCommand = (args: readonly string[], io: Io): Promise<number> =>
  runDeployCommand("teardown", args, io);

async function runDeployCommand(
  sub: DeployCommand,
  args: readonly string[],
  io: Io,
): Promise<number> {
  // The renamed action is refused before argument parsing and help, so `hapsu keys import`
  // exits 2 naming `hapsu keys migrate` whatever flags follow it (#347).
  if (sub === "keys" && args[0] === "import") throw new UsageError(KEYS_IMPORT_RENAMED);
  let parsed: ReturnType<
    typeof parseArgs<{ args: string[]; options: typeof OPTIONS; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { values: flags, positionals } = parsed;
  const helpText = COMMAND_HELP[sub];
  if (sub === "keys" && positionals[0] === "import") throw new UsageError(KEYS_IMPORT_RENAMED);
  if (flags.help || (positionals.length === 1 && positionals[0] === "help")) {
    io.stdout(helpText);
    return EXIT_OK;
  }
  const allowed = ALLOWED[sub];
  const shownName = sub === "access" ? ACCESS_COMMAND : sub;
  const edgeAction = sub === "domains" ? "add" : sub === "access" ? "enable" : undefined;
  let webhookSource: WebhookSource | undefined;
  let keysAction: KeysAction | undefined;
  let keysTarget: string | undefined;
  let mcpTokenAction: McpTokenAction | undefined;
  let dataTokenAction: DataTokenAction | undefined;
  let quotaAction: QuotaAction | undefined;
  if (sub === "webhook") {
    if (positionals.length === 0) {
      io.stderr(helpText);
      return EXIT_USAGE;
    }
    const action = positionals[0];
    const sourceArg = positionals[1];
    if (action !== "add" || sourceArg === undefined) {
      throw new UsageError(
        `usage: hapsu webhook add <source> --name <instance> (sources: ${WEBHOOK_SOURCES.join(", ")})`,
      );
    }
    if (positionals.length > 2) throw new UsageError(`unexpected argument "${positionals[2]}"`);
    if (!isWebhookSource(sourceArg)) {
      throw new UsageError(
        `unknown webhook source "${sourceArg}": supported sources are ${WEBHOOK_SOURCES.join(", ")}`,
      );
    }
    webhookSource = sourceArg;
  } else if (sub === "keys") {
    const action = positionals[0];
    if (action === undefined) {
      io.stderr(helpText);
      return EXIT_USAGE;
    }
    if (!(KEYS_ACTIONS as readonly string[]).includes(action))
      throw new UsageError(`unknown hapsu keys action "${action}" (${KEYS_ACTIONS.join(", ")})`);
    keysAction = action as KeysAction;
    const takesTarget = keysAction === "add" || keysAction === "remove";
    if (takesTarget) {
      keysTarget = positionals[1];
      if (keysTarget === undefined)
        throw new UsageError(
          keysAction === "add"
            ? "usage: hapsu keys add <project> --name <instance>"
            : "usage: hapsu keys remove <key | key_id> --name <instance>",
        );
    }
    const extra = positionals[takesTarget ? 2 : 1];
    if (extra !== undefined) throw new UsageError(`unexpected argument "${extra}"`);
    if (flags.key !== undefined && keysAction !== "add")
      throw new UsageError(`--key does not apply to hapsu keys ${keysAction}`);
  } else if (sub === "mcp-token" || sub === "data-token") {
    const action = positionals[0];
    if (action === undefined) {
      io.stderr(helpText);
      return EXIT_USAGE;
    }
    const actions: readonly string[] = sub === "mcp-token" ? MCP_TOKEN_ACTIONS : DATA_TOKEN_ACTIONS;
    if (!actions.includes(action))
      throw new UsageError(`unknown hapsu ${sub} action "${action}" (${actions.join(", ")})`);
    if (sub === "mcp-token") mcpTokenAction = action as McpTokenAction;
    else dataTokenAction = action as DataTokenAction;
    if (positionals[1] !== undefined)
      throw new UsageError(`unexpected argument "${positionals[1]}"`);
  } else if (sub === "quota") {
    const action = positionals[0];
    if (action === undefined) {
      io.stderr(helpText);
      return EXIT_USAGE;
    }
    if (!(QUOTA_ACTIONS as readonly string[]).includes(action))
      throw new UsageError(`unknown hapsu quota action "${action}" (${QUOTA_ACTIONS.join(", ")})`);
    quotaAction = action as QuotaAction;
    if (positionals[1] !== undefined)
      throw new UsageError(`unexpected argument "${positionals[1]}"`);
    // hapsu init's names; under quota they are --daily and --hourly (#348).
    for (const f of ["daily", "hourly"] as const)
      if (flags[`quota-${f}`] !== undefined)
        throw new UsageError(`--quota-${f} does not apply to hapsu quota; use --${f} <size>`);
    if (quotaAction === "show") {
      for (const f of ["daily", "hourly", "dry-run", "repo", "source"] as const)
        if (flags[f] !== undefined)
          throw new UsageError(`--${f} does not apply to hapsu quota show`);
    } else if (flags.daily === undefined && flags.hourly === undefined) {
      throw new UsageError("hapsu quota set needs --daily <size> or --hourly <size>");
    }
  } else if (sub === "domains" || sub === "access") {
    const action = positionals[0];
    const expected = edgeAction;
    if (action === undefined) {
      io.stderr(helpText);
      return EXIT_USAGE;
    }
    if (action !== expected)
      throw new UsageError(`unknown hapsu ${shownName} action "${action}" (${expected})`);
    if (positionals[1] !== undefined)
      throw new UsageError(`unexpected argument "${positionals[1]}"`);
    // hapsu init's names; here they are shorter, as under hapsu quota.
    for (const [old, now] of EDGE_RENAMED[sub])
      if (flags[old] !== undefined)
        throw new UsageError(
          `--${old} does not apply to hapsu ${shownName} ${expected}; use --${now}`,
        );
  } else if (positionals.length > 0) {
    throw new UsageError(`unexpected argument "${positionals[0]}"`);
  }
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key))
      throw new UsageError(
        `--${key} does not apply to hapsu ${shownName}${edgeAction ? ` ${edgeAction}` : ""}`,
      );
  }

  const sourceKind = flags.source;
  if (sourceKind !== undefined && sourceKind !== "package" && sourceKind !== "repo")
    throw new UsageError("--source must be package or repo");
  const only = flags.only;
  if (only !== undefined && only !== "ingest" && only !== "mcp" && only !== "jobs")
    throw new UsageError("--only must be ingest, mcp or jobs");

  let explicitName: string | undefined;
  let explicitLabel: string | undefined;
  const disposable = flags.disposable === true;
  if (flags.name !== undefined) {
    if (flags.label !== undefined) throw new UsageError("use --name or --label, not both");
    if (sub === "teardown") explicitName = assertTeardownAllowed(flags.name, io);
    else if (sub === "init") explicitName = assertInstanceOperationAllowed(flags.name, "init", io);
    else if (sub === "upgrade")
      explicitName = assertInstanceOperationAllowed(flags.name, "upgrade", io);
    else if (sub === "data-token")
      explicitName = assertInstanceOperationAllowed(flags.name, ROTATE_DATA_TOKEN, io);
    else if (sub === "domains" || sub === "access")
      explicitName = assertInstanceOperationAllowed(flags.name, EDGE_OPERATION[sub], io);
    else explicitName = checkInstanceName(flags.name);
  } else if (sub === "init") {
    if (flags.label !== undefined) {
      explicitLabel = disposable ? checkDisposableTag(flags.label) : checkLabel(flags.label);
    }
  }

  let verifyTimeoutSeconds = DEFAULT_VERIFY_TIMEOUT_SECONDS;
  if (flags["verify-timeout"] !== undefined) {
    verifyTimeoutSeconds = Number(flags["verify-timeout"]);
    if (
      !Number.isInteger(verifyTimeoutSeconds) ||
      verifyTimeoutSeconds < 0 ||
      verifyTimeoutSeconds > 3600
    ) {
      throw new UsageError("--verify-timeout: whole seconds from 0 to 3600");
    }
  }
  let explicitProject: string | undefined;
  if (flags.project !== undefined) {
    const trimmed = flags.project.trim();
    if (!PROJECT_RE.test(trimmed)) {
      throw new UsageError("--project: 1-64 letters, digits, '.', '_' or '-'");
    }
    explicitProject = trimmed;
  }

  const quotaDailyBytes =
    flags["quota-daily"] !== undefined
      ? parseSize("quota-daily", flags["quota-daily"])
      : flags.daily !== undefined
        ? parseSize("daily", flags.daily)
        : undefined;
  const quotaHourlyBytes =
    flags["quota-hourly"] !== undefined
      ? parseSize("quota-hourly", flags["quota-hourly"])
      : flags.hourly !== undefined
        ? parseSize("hourly", flags.hourly)
        : undefined;

  const ingestDomain =
    flags["ingest-domain"] !== undefined
      ? checkHostnameFlag("ingest-domain", flags["ingest-domain"])
      : flags.ingest !== undefined
        ? checkHostnameFlag("ingest", flags.ingest)
        : undefined;
  const mcpDomain =
    flags["mcp-domain"] !== undefined
      ? checkHostnameFlag("mcp-domain", flags["mcp-domain"])
      : flags.mcp !== undefined
        ? checkHostnameFlag("mcp", flags.mcp)
        : undefined;
  const domains: CustomDomainConfig | undefined =
    ingestDomain || mcpDomain || flags["keep-workers-dev"]
      ? {
          ...(ingestDomain ? { ingest: ingestDomain } : {}),
          ...(mcpDomain ? { mcp: mcpDomain } : {}),
          ...(flags["keep-workers-dev"] ? { keepWorkersDev: true } : {}),
        }
      : undefined;
  // Validates distinct ingest/mcp hostnames in one place (domains.ts).
  targetsFromConfig(domains, sub === "domains" ? ["ingest", "mcp"] : undefined);

  const accessAllowRules =
    flags["access-allow"] !== undefined ? parseAccessAllowRules(flags["access-allow"]) : [];
  const access: AccessConfig | undefined =
    flags.access === true || accessAllowRules.length > 0
      ? { enabled: true, allowRules: accessAllowRules }
      : undefined;
  if (access && flags["keep-workers-dev"]) {
    throw new UsageError(
      "--access / --access-allow cannot be combined with --keep-workers-dev: leaving workers.dev enabled bypasses hostname Access",
    );
  }

  let hours: number | undefined;
  if (flags.hours !== undefined) {
    hours = Number(flags.hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > MAX_METRICS_HOURS) {
      throw new UsageError(`--hours: whole hours from 1 to ${MAX_METRICS_HOURS}`);
    }
  }

  const cwd = deps(io).cwd;
  const nonInteractive = isNonInteractiveInit(io, {
    json: flags.json === true,
    yes: flags.yes === true,
  });
  if (sub === "domains" && nonInteractive && !ingestDomain && !mcpDomain) {
    throw new UsageError(
      "hapsu domains add needs --ingest <host> or --mcp <host> without a terminal",
    );
  }
  if ((sub === "domains" || sub === "access") && nonInteractive && !flags.yes) {
    throw new UsageError(
      sub === "domains"
        ? "hapsu domains add needs --yes without a terminal: turning workers.dev off breaks clients that still use that URL (or pass --keep-workers-dev)"
        : `${ACCESS_ENABLE} needs --yes without a terminal: MCP clients then need Service Token headers`,
    );
  }
  if (
    sub === "init" &&
    nonInteractive &&
    flags["keep-workers-dev"] &&
    !ingestDomain &&
    !mcpDomain
  ) {
    throw new UsageError(
      "--keep-workers-dev requires --ingest-domain or --mcp-domain in non-interactive mode",
    );
  }
  if (sub === "init" && access && !mcpDomain && explicitName === undefined) {
    throw new UsageError(
      "--access / --access-allow requires --mcp-domain <host> (or --name <instance> with an existing MCP Custom Domain)",
    );
  }

  // Determine the init instance name before auth or the wizard. No default label (§3.1):
  // non-interactive init requires --label, --name, or --disposable.
  let generatedInitName: string | undefined;
  if (sub === "init" && explicitName === undefined) {
    if (disposable || explicitLabel !== undefined) {
      const generated = disposable
        ? generateInstanceName(explicitLabel, deps(io).randomBytes)
        : `hapsu-${explicitLabel}`;
      generatedInitName = assertInstanceOperationAllowed(generated, "init", io);
    } else if (nonInteractive) {
      throw new UsageError(
        `hapsu init requires --label <label>, --name <instance>, or --disposable in non-interactive mode (no default label; ${NAMING_RULE}).`,
      );
    }
  }

  if (sub === "init" && !nonInteractive) {
    const source = resolveSource(flags.repo, io.env, cwd, sourceKind);
    return runGuidedInit(
      {
        ...(flags["account-id"] !== undefined ? { accountIdFlag: flags["account-id"] } : {}),
        source,
        ...(sourceKind !== undefined ? { sourceKind } : {}),
        ...(flags.repo !== undefined ? { repoFlag: flags.repo } : {}),
        ...(explicitName !== undefined ? { nameFlag: explicitName } : {}),
        ...(generatedInitName !== undefined ? { preparedName: generatedInitName } : {}),
        ...(explicitLabel !== undefined ? { labelFlag: explicitLabel } : {}),
        ...(disposable ? { disposable: true } : {}),
        ...(explicitProject !== undefined ? { projectFlag: explicitProject } : {}),
        ...(quotaDailyBytes !== undefined ? { quotaDailyFlag: quotaDailyBytes } : {}),
        ...(quotaHourlyBytes !== undefined ? { quotaHourlyFlag: quotaHourlyBytes } : {}),
        ...(domains ? { domains } : {}),
        ...(access ? { access } : {}),
        singleToken: flags["single-token"] === true,
        dryRun: flags["dry-run"] === true,
        teardownOnFailure: flags["teardown-on-failure"] === true,
        verifyTimeoutSeconds,
      },
      io,
    );
  }

  const commandLabel =
    sub === "webhook"
      ? "hapsu webhook add"
      : sub === "keys"
        ? `hapsu keys ${keysAction}`
        : sub === "mcp-token"
          ? `hapsu mcp-token ${mcpTokenAction}`
          : sub === "data-token"
            ? `hapsu data-token ${dataTokenAction}`
            : sub === "quota"
              ? `hapsu quota ${quotaAction}`
              : sub === "domains"
                ? "hapsu domains add"
                : sub === "access"
                  ? ACCESS_ENABLE
                  : `hapsu ${sub}`;
  const isDryRun = flags["dry-run"] === true;
  const ui = !nonInteractive
    ? deps(io).ui(io, { scrub: (t) => io.redactor?.scrub(t) ?? t })
    : undefined;

  // Non-interactive mutating commands always require an explicit --name before touching the API.
  // mcp-token rotate needs it even with --dry-run (the approved rule).
  if (
    (sub === "mcp-token" ||
      sub === "data-token" ||
      ((sub === "teardown" ||
        sub === "upgrade" ||
        sub === "webhook" ||
        sub === "domains" ||
        sub === "access" ||
        (sub === "keys" && keysAction !== "list") ||
        (sub === "quota" && quotaAction === "set")) &&
        !isDryRun)) &&
    nonInteractive &&
    explicitName === undefined
  ) {
    throw new UsageError(
      `${commandLabel} requires an explicit --name <instance> in non-interactive mode (${NAMING_RULE}).`,
    );
  }

  let auth: Awaited<ReturnType<typeof resolveDeployAuth>>;
  try {
    auth = await resolveDeployAuth({
      io,
      ...(flags["account-id"] !== undefined ? { accountIdFlag: flags["account-id"] } : {}),
      singleToken: flags["single-token"] === true,
      needData: sub === "init",
      irreversible: sub === "teardown" && !isDryRun,
      nonInteractive,
      command: commandLabel,
      ...(ui ? { ui } : {}),
    });
  } catch (err) {
    if (err instanceof CancelledError) {
      io.stderr("Cancelled.\n");
      return EXIT_FAILED;
    }
    throw err;
  }

  const { tokens, accountId, authSource } = auth;

  // Lists every instance of the account, so it needs no --name and resolves none.
  if (sub === "instances")
    return runInstances(
      {
        tokens,
        accountId,
        ...(auth.accountName ? { accountName: auth.accountName } : {}),
        ...(auth.defaultInstance ? { defaultInstance: auth.defaultInstance } : {}),
        json: flags.json === true,
      },
      io,
    );

  let name: string;
  if (sub === "init") {
    const chosen = explicitName ?? generatedInitName;
    if (chosen === undefined) throw new UsageError("internal: init had no instance name");
    name = chosen;
  } else if (explicitName !== undefined) {
    name = explicitName;
  } else {
    const api = new CloudflareApi(tokens.deploy, accountId, io.fetch, {
      sleep: io.sleep,
      now: () => io.now().getTime(),
    });
    const eligibility: InstanceEligibility =
      sub === "upgrade"
        ? { kind: "workers", required: only ? [only] : ["ingest", "mcp", "jobs"] }
        : sub === "webhook" || sub === "keys" || sub === "quota"
          ? { kind: "workers", required: ["ingest"] }
          : sub === "mcp-token"
            ? { kind: "workers", required: ["mcp"] }
            : sub === "data-token"
              ? { kind: "workers", required: ["mcp", "jobs"] }
              : sub === "snippets" || sub === "domains" || sub === "access"
                ? { kind: "workers", required: ["ingest", "mcp"] }
                : { kind: "any" };
    const allowNonInteractiveAutoSelect =
      sub === "status" ||
      sub === "snippets" ||
      (sub === "keys" && keysAction === "list") ||
      (sub === "quota" && quotaAction === "show") ||
      isDryRun;
    const allowDefaultPreselect = sub !== "teardown";
    try {
      const resolvedInst = await resolveInstance({
        command: commandLabel,
        api,
        eligibility,
        allowNonInteractiveAutoSelect,
        allowDefaultPreselect,
        ...(auth.defaultInstance ? { defaultInstance: auth.defaultInstance } : {}),
        ...(sub === "upgrade"
          ? {
              acceptName: (candidate: string) =>
                assertInstanceOperationAllowed(candidate, "upgrade", io),
            }
          : sub === "domains" || sub === "access"
            ? {
                acceptName: (candidate: string) =>
                  assertInstanceOperationAllowed(candidate, EDGE_OPERATION[sub], io),
              }
            : sub === "data-token"
              ? {
                  acceptName: (candidate: string) =>
                    assertInstanceOperationAllowed(candidate, ROTATE_DATA_TOKEN, io),
                }
              : {}),
        otherStoredAccountCount: auth.otherStoredAccountCount,
        nonInteractive,
        ...(ui ? { ui } : {}),
        io,
      });
      name = resolvedInst.name;
    } catch (err) {
      if (err instanceof CancelledError) {
        io.stderr("Cancelled.\n");
        return EXIT_FAILED;
      }
      throw err;
    }
  }
  const names = instanceNames(name);

  if (sub === "status")
    return runStatus(
      {
        names,
        tokens,
        accountId,
        json: flags.json === true,
        ...(hours !== undefined ? { hours } : {}),
        authSource,
      },
      io,
    );
  if (sub === "webhook" && webhookSource !== undefined)
    return runWebhookAdd(
      {
        source: webhookSource,
        names,
        tokens,
        accountId,
        project: explicitProject ?? "default",
        dryRun: isDryRun,
        json: flags.json === true,
        yes: flags.yes === true,
        nonInteractive,
        authSource,
      },
      io,
    );
  if (sub === "keys" && keysAction !== undefined)
    return runKeys(
      {
        action: keysAction,
        ...(keysTarget !== undefined ? { target: keysTarget } : {}),
        ...(flags.key !== undefined ? { key: flags.key } : {}),
        names,
        tokens,
        accountId,
        source: resolveSource(flags.repo, io.env, cwd, sourceKind),
        json: flags.json === true,
        yes: flags.yes === true,
        dryRun: isDryRun,
        nonInteractive,
        authSource,
      },
      io,
    );
  if (sub === "mcp-token")
    return runMcpToken(
      {
        names,
        tokens,
        accountId,
        json: flags.json === true,
        yes: flags.yes === true,
        dryRun: isDryRun,
        nonInteractive,
      },
      io,
    );
  if (sub === "data-token")
    return runDataTokenRotate({ names, tokens, accountId, json: flags.json === true }, io);
  if (sub === "domains" || sub === "access")
    return runEdgeCommand(
      {
        kind: sub,
        names,
        tokens,
        accountId,
        ...(auth.accountName ? { accountName: auth.accountName } : {}),
        ...(auth.tokenScope ? { deployTokenScope: auth.tokenScope } : {}),
        ...(domains ? { domains } : {}),
        ...(flags.allow !== undefined
          ? { allowRules: parseAccessAllowRules(flags.allow, "allow"), allowGiven: true }
          : {}),
        verifyTimeoutSeconds,
        json: flags.json === true,
        nonInteractive,
      },
      io,
    );
  if (sub === "snippets")
    return runSnippets(
      {
        names,
        tokens,
        accountId,
        ...(flags.key !== undefined ? { key: flags.key } : {}),
        json: flags.json === true,
      },
      io,
    );
  if (sub === "quota" && quotaAction !== undefined)
    return runQuota(
      {
        action: quotaAction,
        names,
        tokens,
        accountId,
        ...(quotaAction === "set"
          ? { source: resolveSource(flags.repo, io.env, cwd, sourceKind) }
          : {}),
        ...(quotaDailyBytes !== undefined ? { dailyBytes: quotaDailyBytes } : {}),
        ...(quotaHourlyBytes !== undefined ? { hourlyBytes: quotaHourlyBytes } : {}),
        json: flags.json === true,
        dryRun: isDryRun,
      },
      io,
    );
  if (sub === "teardown") {
    let source: DeploySource | undefined;
    try {
      source = resolveSource(flags.repo, io.env, cwd);
    } catch {
      source = undefined;
    }
    return runTeardown(
      { names, tokens, accountId, source, json: flags.json === true, authSource },
      io,
      false,
      {
        yes: flags.yes === true,
        dryRun: isDryRun,
        allowNonDisposable: flags["allow-non-disposable"] === true,
      },
    );
  }
  const source = resolveSource(flags.repo, io.env, cwd, sourceKind);
  if (sub === "upgrade")
    return runUpgrade(
      {
        names,
        tokens,
        accountId,
        source,
        verifyTimeoutSeconds,
        ...(only !== undefined ? { only } : {}),
        skipVerify: flags["skip-verify"] === true,
        dryRun: isDryRun,
        json: flags.json === true,
        authSource,
      },
      io,
    );
  const quota = {
    ...(quotaDailyBytes !== undefined ? { dailyBytes: quotaDailyBytes } : {}),
    ...(quotaHourlyBytes !== undefined ? { hourlyBytes: quotaHourlyBytes } : {}),
  };
  return runInit(
    {
      names,
      tokens,
      accountId,
      ...(auth.accountName ? { accountName: auth.accountName } : {}),
      ...(auth.tokenScope ? { deployTokenScope: auth.tokenScope } : {}),
      source,
      project: explicitProject ?? "default",
      dryRun: isDryRun,
      json: flags.json === true,
      nonInteractive,
      teardownOnFailure: flags["teardown-on-failure"] === true,
      verifyTimeoutSeconds,
      quota,
      ...(domains ? { domains } : {}),
      ...(access ? { access } : {}),
      ...(sourceKind !== undefined ? { sourceKind } : {}),
      ...(flags.repo !== undefined ? { repoFlag: flags.repo } : {}),
      ...(disposable ? { disposable: true } : {}),
      requireFresh: explicitName === undefined,
    },
    io,
  );
}
