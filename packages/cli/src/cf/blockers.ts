/**
 * Structured obstacle catalog, Cloudflare/Wrangler error classifiers, and dashboard deep-link
 * builders for resilient `hapsu init` setup.
 *
 * Leaf module: imports nothing from `api.ts`, `context.ts`, or `init.ts` so every layer can
 * share `BlockerCode` and `Blocker` without circular dependencies.
 *
 * Redaction safety:
 *   - `displayUrl` ALWAYS uses `:account` (or `/profile/...`) so printing it or emitting it in
 *     `--json` `remediation` never leaks a raw account ID or gets mangled by `Redactor`.
 *   - `browserUrl` targets the specific `accountId` when known so multi-account operators are
 *     taken straight to the intended account when `openBrowser()` launches. It is never printed.
 */

export type BlockerCode =
  | "account_mismatch"
  | "deploy_token_invalid"
  | "email_unverified"
  | "workers_paid_required"
  | "r2_not_enabled"
  | "workers_dev_unregistered"
  | "env_token_missing_perm"
  | "wrangler_bootstrap_failed"
  | "docker_not_running"
  | "data_token_invalid"
  | "sql_token_invalid"
  | "deploy_paid_plan_required"
  | "deploy_write_perm_denied"
  | "data_token_write_denied"
  | "account_limit_reached"
  | "transient_or_verify_timeout"
  | "custom_domain_blocked"
  | "access_blocked"
  | "import_already_running"
  | "jobs_workflow_busy_for_secret"
  | "cf_token_missing_workers_edit"
  | "posthog_auth_failed"
  | "posthog_host_unreachable"
  | "mixpanel_auth_failed"
  | "mixpanel_check_failed"
  | "mixpanel_timezone_mismatch"
  | "mixpanel_profiles_incomplete"
  | "jobs_worker_outdated"
  | "verify_baseline_missing"
  | "unclassified";

export type ResolutionMode =
  | "cli_direct"
  | "browser_autopoll"
  | "browser_retry"
  | "token_fix"
  | "local_autopoll"
  | "retry"
  | "skip_or_resume";

export type TokenScope = "account" | "user";

/** Machine-readable remediation payload for `--json` output (never contains a raw account ID). */
export interface RemediationJson {
  readonly code: BlockerCode;
  readonly title: string;
  readonly fix: string;
  readonly url?: string;
}

export interface Blocker {
  readonly code: BlockerCode;
  readonly title: string;
  readonly explanation: string;
  readonly mode: ResolutionMode;
  readonly steps: readonly string[];
  /** Non-interactive fix copy for `--json` / CI (omits interactive prompts like "Return here"). */
  readonly nonInteractiveFix?: string;
  /** Unwrapped `:account` URL safe to print on screen and emit in `--json`. */
  readonly displayUrl?: string;
  /** Account-targeted URL passed only to `openBrowser()` (never printed). */
  readonly browserUrl?: string;
  /** True when a read-only background probe can auto-detect resolution. */
  readonly pollable: boolean;
  /** True for optional post-deploy steps (Custom Domains, Cloudflare Access). */
  readonly optional?: boolean;
  /** True when non-interactive mode treats this as a warning rather than hard exit 1. */
  readonly advisory?: boolean;
  /** True when Paid plan was upgraded in this session and entitlement propagation may lag. */
  readonly entitlementLag?: boolean;
  /** True when a 403 may come from either the deploy token or `HAPSU_DATA_TOKEN`. */
  readonly ambiguousToken?: boolean;
  readonly detail?: string;
}

export function toRemediationJson(blocker: Blocker, instanceName?: string): RemediationJson {
  const rawFix = blocker.nonInteractiveFix ?? blocker.steps.join(" ");
  const fix = instanceName ? rawFix.replaceAll("<instance>", instanceName) : rawFix;
  return {
    code: blocker.code,
    title: blocker.title,
    fix,
    ...(blocker.displayUrl ? { url: blocker.displayUrl } : {}),
  };
}

// --- Dashboard URL builders ------------------------------------------------------------------

/** Cloudflare Account API Token permission group IDs, verified live against `GET /accounts/{account_id}/tokens/permission_groups` (2026-12-04). */
export const PERMISSION_GROUP_IDS = {
  workersScriptsWrite: "e086da7e2179491d91ee5f35b3ca210a",
  workersR2StorageWrite: "bf7481a1826f439697cb59a20b22293e",
  workersR2StorageRead: "b4992e1108244f5d8bfbd5744320c2e1",
  workersR2DataCatalogWrite: "d229766a2f7f4d299f20eaa8c9b1fde9",
  workersR2DataCatalogRead: "45db74139a62490b9b60eb7c4f34994b",
  workersR2SqlRead: "f45430d92e2b4a6cb9f94f2594c141b8",
  pipelinesWrite: "e34111af393449539859485aa5ddd5bd",
  workersContainersWrite: "bdbcd690c763475a985e8641dddc09f7",
  zoneRead: "c8fed203ed3043cba015a93ad1616f1f",
  /** Account > Billing > Read (verified against live Account API token + Cloudflare permission catalog). */
  billingRead: "7cf72faf220841aabcfdfab81c43c4f6",
} as const;

export interface TemplatePermission {
  readonly key: string;
  readonly type: "read" | "edit";
}

/**
 * Builds a Cloudflare Account API Token template URL.
 * Account-token URLs accept both canonical 32-hex permission group IDs and documented short keys.
 */
export function accountTokenTemplateUrl(
  permissions: readonly TemplatePermission[],
  name: string,
): string {
  const encodedPermissions = encodeURIComponent(JSON.stringify(permissions));
  const encodedName = encodeURIComponent(name);
  return `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${encodedPermissions}&name=${encodedName}`;
}

/**
 * Pre-filled Account API Token template URL for `HAPSU_DATA_TOKEN`. Hapsu derives S3 credentials
 * from any account token (id + sha256(value)), so this replaces the R2 page's Admin Read & Write
 * preset. SQL Read keeps the default "reuse the data token as HAPSU_SQL_TOKEN" working.
 */
export function dataTokenTemplateUrl(name = "Hapsu Data Token"): string {
  return accountTokenTemplateUrl(
    [
      { key: PERMISSION_GROUP_IDS.workersR2StorageWrite, type: "edit" },
      { key: PERMISSION_GROUP_IDS.workersR2DataCatalogWrite, type: "edit" },
      { key: PERMISSION_GROUP_IDS.workersR2SqlRead, type: "read" },
    ],
    name,
  );
}

/**
 * Clack wraps note bodies at the terminal width and would split the long pre-filled URL across box
 * borders. Note renderers replace it with words and print the returned link below the box.
 */
export function moveDataTokenLinkOut(text: string): {
  readonly text: string;
  readonly link?: string;
} {
  const url = dataTokenTemplateUrl();
  return text.includes(url)
    ? { text: text.replaceAll(url, "the pre-filled link below"), link: url }
    : { text };
}

export const DATA_TOKEN_PERMISSIONS =
  "Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers R2 SQL Read";

export interface DashboardLinks {
  readonly displayUrl: string;
  readonly browserUrl: string;
}

/**
 * Builds a pair of Cloudflare dashboard URLs for an account-scoped path (e.g. `"workers/plans"`):
 * - `displayUrl`: `https://dash.cloudflare.com/?to=/:account/<path>` (safe to print & log)
 * - `browserUrl`: `https://dash.cloudflare.com/<accountId>/<path>` when `accountId` is known,
 *   else `displayUrl`.
 */
export function accountDashboardLinks(path: string, accountId?: string): DashboardLinks {
  const clean = path.replace(/^\/+/, "");
  const displayUrl = `https://dash.cloudflare.com/?to=/:account/${clean}`;
  const browserUrl = accountId
    ? `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/${clean}`
    : displayUrl;
  return { displayUrl, browserUrl };
}

export function tokenEditLinks(scope: TokenScope = "account", accountId?: string): DashboardLinks {
  if (scope === "user") {
    const url = "https://dash.cloudflare.com/profile/api-tokens";
    return { displayUrl: url, browserUrl: url };
  }
  return accountDashboardLinks("api-tokens", accountId);
}

export function workersPlansLinks(accountId?: string): DashboardLinks {
  return accountDashboardLinks("workers/plans", accountId);
}

export function r2OverviewLinks(accountId?: string): DashboardLinks {
  return accountDashboardLinks("r2/overview", accountId);
}

export function r2ApiTokensLinks(accountId?: string): DashboardLinks {
  return accountDashboardLinks("r2/api-tokens", accountId);
}

export function workersOverviewLinks(accountId?: string): DashboardLinks {
  return accountDashboardLinks("workers-and-pages", accountId);
}

/** Unified Cloudflare Zero Trust dashboard URL (moved under `dash.cloudflare.com` Oct 2026). */
export function zeroTrustLinks(accountId?: string): DashboardLinks {
  return accountDashboardLinks("one", accountId);
}

export function dnsRecordsLinks(zoneName: string, accountId?: string): DashboardLinks {
  return accountDashboardLinks(`${encodeURIComponent(zoneName)}/dns/records`, accountId);
}

export function addSiteLinks(accountId?: string): DashboardLinks {
  return accountDashboardLinks("add-site", accountId);
}

export function profileLinks(): DashboardLinks {
  const url = "https://dash.cloudflare.com/profile";
  return { displayUrl: url, browserUrl: url };
}

// --- Error code & text helpers ---------------------------------------------------------------

/** Extracts numeric Cloudflare `[code: N]` markers from Wrangler or API text. */
export function extractCodesFromText(text: string): number[] {
  const codes = new Set<number>();
  for (const m of text.matchAll(/\[code:\s*(\d+)\]/gi)) {
    const n = Number(m[1]);
    if (Number.isInteger(n)) codes.add(n);
  }
  return [...codes];
}

function combinedCodes(explicit: readonly number[] | undefined, text: string): Set<number> {
  const set = new Set<number>(explicit ?? []);
  for (const c of extractCodesFromText(text)) set.add(c);
  return set;
}

const R2_NOT_ENABLED_RE =
  /please\s+enable\s+r2\s+through\s+the\s+cloudflare\s+dashboard|r2\s+is\s+not\s+enabled|not\s+entitled.*r2/i;
const R2_MENTION_RE = /\br2\b|r2-catalog|bucket/i;
const EMAIL_UNVERIFIED_RE = /verify\s+your\s+email|email\s+address.*verif|unverified\s+email/i;
const SUBDOMAIN_REQUIRED_RE =
  /need\s+a\s+workers\.dev\s+subdomain|workers\.api\.error\.subdomain_required/i;
const PAID_PLAN_RE =
  /workers\s+paid|requires?\s+a\s+paid\s+plan|upgrade\s+to\s+(?:a\s+)?(?:workers\s+)?paid|paid\s+plan\s+is\s+required/i;
const RESOURCE_LIMIT_RE =
  /(?:maximum\s+number\s+of|too\s+many)\s+(?:r2\s+)?(?:buckets|workers|scripts|streams|sinks|pipelines|containers|namespaces|durable\s+objects|workflows)|(?:buckets|workers|scripts|streams|sinks|pipelines|containers|namespaces|workflows)\s+limit\s+(?:has\s+been\s+)?(?:exceeded|reached)/i;
const DATA_TOKEN_REJECTED_RE =
  /(?:catalog|r2)[\s_-]*token.*(?:invalid|unauthorized|forbidden|expired|denied)|(?:invalid|unauthorized|forbidden|expired|denied)\s+(?:catalog|r2)[\s_-]*(?:token|credential)|s3\s+credential/i;
const LOCAL_PERMISSION_RE =
  /\b(?:EACCES|EPERM)\b|docker\s+daemon\s+socket|got\s+permission\s+denied\s+while\s+trying\s+to\s+connect|cannot\s+connect\s+to\s+the\s+docker\s+daemon|is\s+the\s+docker\s+daemon\s+running|docker\s+daemon\s+is\s+not\s+running/i;
const CF_AUTH_DENIED_RE =
  /\b(?:HTTP|status(?:\s+code)?)\s*:?\s*(?:401|403)\b|\b(?:Authentication error|Invalid access token)\b/i;
const TRANSIENT_RE =
  /\bfetch failed\b|\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)\b|\b(?:network error|socket hang up|TLS handshake timeout|Too Many Requests|Rate\s+limit(?:\s+(?:exceeded|reached))?|Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error)\b|\b(?:HTTP|status(?:\s+code)?)\s*:?\s*(?:408|429|500|502|503|504|52[0-4])\b/i;

const R2_STEPS = new Set([
  "bucket",
  "catalog",
  "compaction",
  "snapshot_expiration",
  "sink_events",
  "sink_identity_edges",
]);

const TOKEN_ARGUMENT_STEPS = new Set([
  "compaction",
  "snapshot_expiration",
  "sink_events",
  "sink_identity_edges",
]);

/** True when a probe failure specifically indicates R2 has not been enabled on the account. */
export function isR2NotEnabledError(
  status: number,
  codes: readonly number[],
  message: string,
): boolean {
  if (status !== 403 && status !== 400 && status !== 0) return false;
  return codes.includes(10042) || R2_NOT_ENABLED_RE.test(message);
}

/** True when an error indicates the account owner's email address has not been verified. */
export function isEmailUnverifiedError(codes: readonly number[], message: string): boolean {
  return codes.includes(10034) || EMAIL_UNVERIFIED_RE.test(message);
}

/**
 * True for a failed token probe caused by account state (R2 off, email unverified, no Workers
 * Paid) rather than a missing token permission: the token is fine, the account needs a step.
 */
export function isAccountStateBlocker(blocker: BlockerCode | undefined): boolean {
  return (
    blocker === "r2_not_enabled" ||
    blocker === "email_unverified" ||
    blocker === "workers_paid_required"
  );
}

export interface ProbeErrorInput {
  readonly probePath: string;
  readonly status: number;
  readonly codes: readonly number[];
  readonly message: string;
  /** Blocker code to assign on HTTP 401/403 when no account-state error matched. */
  readonly authBlocker?: BlockerCode;
}

/**
 * Classifies a read-only preflight probe failure into a specific `BlockerCode` when the
 * Cloudflare response distinguishes account state from missing token permissions.
 * Returns `undefined` for transient 5xx / 429 / network errors so callers never misroute them.
 */
export function classifyProbeError(input: ProbeErrorInput): BlockerCode | undefined {
  const { probePath, status, codes, message } = input;
  if (status === 200) return undefined;
  if (isEmailUnverifiedError(codes, message)) return "email_unverified";
  if (probePath.startsWith("/r2") && isR2NotEnabledError(status, codes, message)) {
    return "r2_not_enabled";
  }
  // A Free account gets 401 code 1000 "... requires the Workers Paid plan" from Containers.
  if (
    probePath.startsWith("/containers") &&
    status === 401 &&
    codes.includes(1000) &&
    PAID_PLAN_RE.test(message)
  ) {
    return "workers_paid_required";
  }
  if (status === 401 || status === 403) {
    return input.authBlocker ?? "deploy_token_invalid";
  }
  return undefined;
}

export interface StepFailureInput {
  readonly stepId: string;
  readonly stepLabel: string;
  readonly output: string;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly status?: number;
  readonly codes?: readonly number[];
  readonly accountId?: string;
  readonly tokenScope?: TokenScope;
  readonly upgradedPaidInSession?: boolean;
}

/**
 * Classifies a Phase 3 (`applyInit`) step failure using the FULL unredacted output and any
 * parsed Cloudflare error codes (never `tail()`-truncated text).
 *
 * Precedence prevents common misclassifications:
 *   1. `verify` step is handled first (it never authenticates with the deploy token).
 *   2. Explicit transient / rate-limit / network timeouts are handled before quota/plan checks.
 *   3. Product-scoped account errors (email 10034, R2 10042, subdomain 10063, Paid plan,
 *      account resource limits) are matched before generic auth errors.
 *   4. Auth errors require Cloudflare API signals (codes or HTTP 401/403), never local OS/Docker
 *      `EACCES` / `permission denied`.
 */
export function classifyStepFailure(input: StepFailureInput): Blocker {
  const codes = combinedCodes(input.codes, input.output);
  const text = input.output;
  const scope = input.tokenScope ?? "account";

  // 1. Verify step never uses the deploy token (HTTP 401/403 here means key/edge propagation,
  //    while auth-bypass is a Worker configuration failure, not a deploy token issue).
  if (input.stepId === "verify") {
    if (/without a token \(expected 401\)/i.test(text)) {
      return {
        code: "unclassified",
        title: "MCP authentication check failed",
        explanation:
          "The MCP Worker answered unexpectedly without an auth token. Inspect the Worker deployment and secrets before sending traffic.",
        mode: "retry",
        steps: [
          "Inspect the MCP Worker deployment and secrets, then retry verification or tear down and redeploy.",
        ],
        nonInteractiveFix:
          "Inspect the MCP Worker deployment and MCP_AUTH_TOKENS secret, then re-run `hapsu init --name <instance>`.",
        pollable: false,
        detail: input.stepLabel,
      };
    }
    return {
      code: "transient_or_verify_timeout",
      title: "Post-deploy verification did not pass yet",
      explanation:
        "Newly deployed Workers or freshly registered workers.dev subdomains can take a few minutes to propagate across Cloudflare's edge.",
      mode: "retry",
      steps: ["Retry verification now (your Workers are already deployed)."],
      nonInteractiveFix:
        "Wait for Cloudflare edge/DNS propagation and re-run `hapsu init --name <instance>`.",
      pollable: false,
      detail: input.stepLabel,
    };
  }

  // 2. Definite transient network / timeout / rate-limit errors before account/plan rules
  if (input.timedOut || input.status === 429 || TRANSIENT_RE.test(text)) {
    return {
      code: "transient_or_verify_timeout",
      title: `Transient or timeout error during "${input.stepLabel}"`,
      explanation:
        "A network error, rate limit, upstream 5xx, or subprocess timeout interrupted this step.",
      mode: "retry",
      steps: ["Retry this step now (existing resources will be skipped automatically)."],
      nonInteractiveFix: "Re-run `hapsu init --name <instance>` to resume from this step.",
      pollable: false,
      detail: input.stepLabel,
    };
  }

  // 3. Local Docker daemon / OS filesystem permission errors (never a Cloudflare token error)
  if (LOCAL_PERMISSION_RE.test(text)) {
    const isDocker = /docker/i.test(text);
    return {
      code: isDocker ? "docker_not_running" : "unclassified",
      title: isDocker
        ? "Cannot access local Docker daemon"
        : `Local permission error during "${input.stepLabel}"`,
      explanation: isDocker
        ? "Wrangler could not access the Docker daemon socket to build the jobs container image."
        : "A local filesystem or process permission error interrupted this step.",
      mode: isDocker ? "local_autopoll" : "retry",
      steps: isDocker
        ? [
            "Ensure Docker is running and your user has permission to access the Docker socket, then retry.",
          ]
        : ["Fix the local permission error shown above and retry."],
      nonInteractiveFix: isDocker
        ? "Start Docker and ensure your user can run `docker info`, then re-run `hapsu init --name <instance>`."
        : "Fix the local permission error and re-run `hapsu init --name <instance>`.",
      pollable: isDocker,
      detail: input.stepLabel,
    };
  }

  // 4. Unverified email (code 10034)
  if (isEmailUnverifiedError([...codes], text)) {
    const links = profileLinks();
    return {
      code: "email_unverified",
      title: "Cloudflare account email is not verified",
      explanation: "Cloudflare requires a verified email address before deploying Workers.",
      mode: "browser_retry",
      steps: [
        "Open your email inbox and click the Cloudflare verification link (or resend it from your Cloudflare Profile).",
        "Return here and retry this step.",
      ],
      nonInteractiveFix:
        "Verify your Cloudflare account email address and re-run `hapsu init --name <instance>`.",
      ...links,
      pollable: false,
      detail: input.stepLabel,
    };
  }

  // 5. R2 not enabled (code 10042 — scoped to R2 steps or explicit R2 message text)
  const isR2Context = R2_STEPS.has(input.stepId) || R2_MENTION_RE.test(text);
  if (
    isR2Context &&
    (R2_NOT_ENABLED_RE.test(text) ||
      (codes.has(10042) &&
        (input.status === undefined || input.status === 403 || input.status === 400)))
  ) {
    const links = r2OverviewLinks(input.accountId);
    return {
      code: "r2_not_enabled",
      title: "R2 Object Storage is not enabled on this account",
      explanation: "Cloudflare requires enabling R2 once in the dashboard before creating buckets.",
      mode: "browser_autopoll",
      steps: [
        "Open R2 Overview in the Cloudflare Dashboard and click 'Enable R2' (requires Super Admin or Billing role).",
        "Return here — setup will detect activation and continue.",
      ],
      nonInteractiveFix:
        "Enable R2 Object Storage in Cloudflare Dashboard > R2 > Overview and re-run `hapsu init --name <instance>`.",
      ...links,
      pollable: true,
      detail: input.stepLabel,
    };
  }

  // 6. workers.dev subdomain missing (code 10063)
  if (codes.has(10063) || SUBDOMAIN_REQUIRED_RE.test(text)) {
    const links = workersOverviewLinks(input.accountId);
    return {
      code: "workers_dev_unregistered",
      title: "workers.dev subdomain is not registered",
      explanation:
        "Cloudflare requires registering a workers.dev subdomain before deploying Workers.",
      mode: "cli_direct",
      steps: [
        "Register a workers.dev subdomain right here, or open Workers & Pages in the dashboard.",
      ],
      nonInteractiveFix:
        "Register a workers.dev subdomain in Cloudflare Dashboard > Workers & Pages and re-run `hapsu init --name <instance>`.",
      ...links,
      pollable: true,
      detail: input.stepLabel,
    };
  }

  // 7. Workers Paid plan required
  if (PAID_PLAN_RE.test(text)) {
    const links = workersPlansLinks(input.accountId);
    if (input.upgradedPaidInSession) {
      return {
        code: "deploy_paid_plan_required",
        title: "Workers Paid entitlement is still propagating",
        explanation:
          "You just upgraded to Workers Paid; Cloudflare can take a few seconds to propagate plan entitlements to Pipelines and Containers.",
        mode: "retry",
        steps: ["Wait a few seconds and retry this step."],
        nonInteractiveFix:
          "Wait a moment for Workers Paid entitlements to propagate and re-run `hapsu init --name <instance>`.",
        ...links,
        pollable: false,
        entitlementLag: true,
        detail: input.stepLabel,
      };
    }
    return {
      code: "deploy_paid_plan_required",
      title: "Cloudflare Workers Paid plan ($5/mo) is required",
      explanation:
        "Hapsu uses Durable Objects, Pipelines, and Containers, which require the Workers Paid plan.",
      mode: "browser_retry",
      steps: [
        "Upgrade to Workers Paid in the Cloudflare Dashboard (requires Super Admin or Billing role).",
        "Return here and retry this step.",
      ],
      nonInteractiveFix:
        "Upgrade the account to Cloudflare Workers Paid ($5/mo) in Dashboard > Workers & Pages > Plans and re-run `hapsu init --name <instance>`.",
      ...links,
      pollable: false,
      detail: input.stepLabel,
    };
  }

  // 8. Account resource limits / quotas (requires an explicit Cloudflare resource noun)
  if (RESOURCE_LIMIT_RE.test(text)) {
    const links = workersOverviewLinks(input.accountId);
    return {
      code: "account_limit_reached",
      title: "Cloudflare account resource limit reached",
      explanation:
        "This account has reached a quota limit (Workers, R2 buckets, Pipelines, or Containers).",
      mode: "browser_retry",
      steps: [
        "Remove unused resources (or run `hapsu teardown --name <old-instance>` on old test instances).",
        "Return here and retry this step.",
      ],
      nonInteractiveFix:
        "Remove unused Cloudflare resources (or run `hapsu teardown --name <old-instance>`) and re-run `hapsu init --name <instance>`.",
      ...links,
      pollable: false,
      detail: input.stepLabel,
    };
  }

  // 9. Data / catalog token explicitly rejected by error content
  if (DATA_TOKEN_REJECTED_RE.test(text)) {
    const links = r2ApiTokensLinks(input.accountId);
    return {
      code: "data_token_write_denied",
      title: "R2 / Basin Catalog token (HAPSU_DATA_TOKEN) was rejected",
      explanation:
        "The catalog or sink rejected HAPSU_DATA_TOKEN. It must be an account API token from the same Cloudflare account with Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers R2 SQL Read. An existing R2 Admin Read & Write token also works.",
      mode: "token_fix",
      steps: [
        `Verify HAPSU_DATA_TOKEN is an active token value (not an Access Key ID) in this account, with ${DATA_TOKEN_PERMISSIONS}. To create one, open ${dataTokenTemplateUrl()}.`,
        "Or use an existing R2 Admin Read & Write token. The dashboard link shown with this fix (R2 > Manage R2 API Tokens) is for that option.",
      ],
      nonInteractiveFix:
        "Set HAPSU_DATA_TOKEN to an active token in this account with Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers R2 SQL Read (or R2 Admin Read & Write), and re-run `hapsu init --name <instance>`.",
      ...links,
      pollable: false,
      detail: input.stepLabel,
    };
  }

  // 10. Cloudflare API authentication / write permission denied
  if (
    codes.has(9106) ||
    codes.has(9109) ||
    codes.has(10000) ||
    input.status === 401 ||
    input.status === 403 ||
    CF_AUTH_DENIED_RE.test(text)
  ) {
    const links = tokenEditLinks(scope, input.accountId);
    const ambiguous = TOKEN_ARGUMENT_STEPS.has(input.stepId);
    return {
      code: "deploy_write_perm_denied",
      title: ambiguous
        ? `Permission denied during "${input.stepLabel}" (deploy token or HAPSU_DATA_TOKEN)`
        : `Deploy token lacks write permission for "${input.stepLabel}"`,
      explanation: ambiguous
        ? "This command authenticates with your deploy token and passes HAPSU_DATA_TOKEN as an argument, so either token may be missing Edit/Write permissions."
        : "Read-only tokens pass preflight because Cloudflare only verifies Write permissions on create/deploy. Editing permissions on your existing token keeps its value (do not click Roll).",
      mode: "token_fix",
      steps: [
        "Edit your deploy token in Cloudflare Dashboard to add the missing Edit permission (do not click Roll — Edit keeps the same token value), or paste a replacement token.",
        ...(ambiguous
          ? [
              "If your deploy token already has Catalog/Pipelines Edit, check that HAPSU_DATA_TOKEN has Workers R2 Storage Write and Workers R2 Data Catalog Write (an R2 Admin Read & Write token also works).",
            ]
          : []),
      ],
      nonInteractiveFix: ambiguous
        ? "Grant Edit permissions on CLOUDFLARE_API_TOKEN (R2 Data Catalog / Pipelines) and verify HAPSU_DATA_TOKEN has Workers R2 Storage Write and Workers R2 Data Catalog Write (or R2 Admin Read & Write), then re-run `hapsu init --name <instance>`."
        : "Grant the required Edit permission on CLOUDFLARE_API_TOKEN (see `hapsu init --help`) and re-run `hapsu init --name <instance>`.",
      ...links,
      pollable: false,
      ...(ambiguous ? { ambiguousToken: true } : {}),
      detail: input.stepLabel,
    };
  }

  // 11. Unclassified fallback (default action in interactive menu: stop & keep)
  return {
    code: "unclassified",
    title: `Step "${input.stepLabel}" failed`,
    explanation: "This error did not match a known Cloudflare setup blocker.",
    mode: "retry",
    steps: [
      "Inspect the error details above, fix any account/environment issue, and retry — or stop here to keep created resources for a later resume.",
    ],
    nonInteractiveFix:
      "Inspect the step error output, resolve the underlying issue, and re-run `hapsu init --name <instance>`.",
    pollable: false,
    detail: input.stepLabel,
  };
}

/** Words of the import blockers both sources share. Not from `commands/`: this is a leaf module. */
const IMPORT_SOURCE_TEXT = {
  posthog: { label: "PostHog", secret: "POSTHOG_API_KEY", support: "remote PostHog import" },
  mixpanel: {
    label: "Mixpanel",
    secret: "MIXPANEL_SERVICE_ACCOUNT",
    support: "Mixpanel history import",
  },
} as const;

/** Builds a Blocker description for a preflight `BlockerCode`. */
export function buildPreflightBlocker(
  code: BlockerCode,
  options: {
    readonly accountId?: string;
    readonly accountName?: string;
    readonly instanceName?: string;
    readonly tokenScope?: TokenScope;
    readonly detail?: string;
    readonly fixOverride?: string;
    readonly missingPermissions?: readonly string[];
    readonly tokenInactive?: boolean;
    /** Source of the import the blocker is about. Default: PostHog. */
    readonly importSource?: keyof typeof IMPORT_SOURCE_TEXT;
  } = {},
): Blocker {
  const acctLabel = options.accountName ? ` on "${options.accountName}"` : "";
  const inst = options.instanceName ?? "<instance>";
  const fix = (fallback: string) => options.fixOverride ?? fallback;
  const source = IMPORT_SOURCE_TEXT[options.importSource ?? "posthog"];
  const importCmd = `npx @hapsu/cli import ${options.importSource ?? "posthog"} --name ${inst}`;
  switch (code) {
    case "account_mismatch":
      return {
        code,
        title: "Cloudflare account ID does not match this token",
        explanation:
          "The configured CLOUDFLARE_ACCOUNT_ID / --account-id was rejected for this token, but the token can access other Cloudflare accounts.",
        mode: "cli_direct",
        steps: [
          "Choose one of the accounts accessible to your token, or paste a token for the target account.",
        ],
        nonInteractiveFix:
          "Pass --account-id (or set CLOUDFLARE_ACCOUNT_ID) to an account accessible to your deploy token.",
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "workers_paid_required": {
      const links = workersPlansLinks(options.accountId);
      return {
        code,
        title: `Upgrade to Cloudflare Workers Paid ($5/mo)${acctLabel}`,
        explanation:
          "Hapsu uses Durable Objects, Pipelines, and Containers, which require the Workers Paid plan (requires Super Admin or Billing role).",
        mode: "browser_autopoll",
        steps: [
          `Open Workers Plans${acctLabel} in the Cloudflare Dashboard and upgrade to Workers Paid ($5/mo).`,
          "Return here — setup will detect the subscription automatically, or select 'I already have Workers Paid — continue' if billed by contract/Enterprise.",
        ],
        nonInteractiveFix:
          "Ensure the Cloudflare account is on Workers Paid ($5/mo) in Dashboard > Workers & Pages > Plans.",
        ...links,
        pollable: true,
        advisory: true,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "r2_not_enabled": {
      const links = r2OverviewLinks(options.accountId);
      return {
        code,
        title: `Enable R2 Object Storage${acctLabel}`,
        explanation:
          "Cloudflare requires enabling R2 once in the dashboard before creating buckets or R2 API tokens (no upfront charge; requires a payment method and Super Admin or Billing role).",
        mode: "browser_autopoll",
        steps: [
          `Open R2 Overview${acctLabel} in the Cloudflare Dashboard and click 'Enable R2'.`,
          "Return here — setup will detect activation automatically.",
        ],
        nonInteractiveFix:
          "Enable R2 Object Storage in Cloudflare Dashboard > Storage & databases > R2 > Overview.",
        ...links,
        pollable: true,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "workers_dev_unregistered": {
      const links = workersOverviewLinks(options.accountId);
      return {
        code,
        title: `Register a workers.dev subdomain${acctLabel}`,
        explanation:
          "Cloudflare requires a workers.dev subdomain before deploying Workers. This subdomain is account-wide, public in Worker URLs, and is NOT removed by `hapsu teardown`.",
        mode: "cli_direct",
        steps: [
          "Choose a subdomain right here in the CLI (registered via Cloudflare API), or open Workers & Pages in the dashboard.",
        ],
        nonInteractiveFix:
          "Register the account's workers.dev subdomain in Cloudflare Dashboard > Workers & Pages.",
        ...links,
        pollable: true,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "email_unverified": {
      const links = profileLinks();
      return {
        code,
        title: "Verify your Cloudflare email address",
        explanation: "Cloudflare blocks Worker deployments until your account email is verified.",
        mode: "browser_retry",
        steps: [
          "Click the verification link in your inbox (or resend it from your Cloudflare Profile).",
          "Return here to re-check.",
        ],
        nonInteractiveFix: "Verify your Cloudflare account email address and re-run `hapsu init`.",
        ...links,
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "docker_not_running":
      return {
        code,
        title: "Start Docker (builds the jobs container image)",
        explanation:
          "Deploying from a local repository checkout requires a running Docker engine (`docker info` must succeed).",
        mode: "local_autopoll",
        steps: [
          "Start Docker Desktop, OrbStack, or Colima.",
          "Return here — setup will detect Docker automatically.",
        ],
        nonInteractiveFix:
          "Start Docker (or a Docker-compatible engine) so `docker info` succeeds.",
        pollable: true,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "wrangler_bootstrap_failed":
      return {
        code,
        title: "Wrangler CLI failed to start",
        explanation:
          "Hapsu runs Cloudflare Wrangler to create resources and deploy Workers. Check your network, npm proxy/cache, or Node.js installation.",
        mode: "retry",
        steps: ["Fix the local environment/network issue and retry Wrangler startup."],
        nonInteractiveFix:
          "Verify network access and Node.js >= 22.12 so Wrangler can start, then re-run `hapsu init`.",
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "data_token_invalid": {
      const links = r2ApiTokensLinks(options.accountId);
      return {
        code,
        title: `HAPSU_DATA_TOKEN is invalid or missing R2 permissions${acctLabel}`,
        explanation:
          "HAPSU_DATA_TOKEN must be an active token value (not an Access Key ID) created in this Cloudflare account, with Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers R2 SQL Read. An existing R2 Admin Read & Write token also works.",
        mode: "token_fix",
        steps: [
          `Create an account API token with ${DATA_TOKEN_PERMISSIONS} at ${dataTokenTemplateUrl()} and paste its token value.`,
          "Or use an existing R2 Admin Read & Write token. The dashboard link shown with this fix (R2 > Manage R2 API Tokens) is for that option.",
        ],
        nonInteractiveFix:
          "Set HAPSU_DATA_TOKEN to an active token for this account with Workers R2 Storage Write, Workers R2 Data Catalog Write and Workers R2 SQL Read (or R2 Admin Read & Write).",
        ...links,
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "sql_token_invalid": {
      const links = tokenEditLinks(options.tokenScope ?? "account", options.accountId);
      return {
        code,
        title: `HAPSU_SQL_TOKEN is invalid or missing read permissions${acctLabel}`,
        explanation:
          "HAPSU_SQL_TOKEN must be an active token with Basin SQL Read, Basin Catalog Read, and R2 Storage Read in this account.",
        mode: "token_fix",
        steps: [
          "Edit HAPSU_SQL_TOKEN permissions or paste a valid read-only SQL token (or reuse HAPSU_DATA_TOKEN).",
        ],
        nonInteractiveFix:
          "Set HAPSU_SQL_TOKEN to an active token with Basin SQL Read, Basin Catalog Read, and R2 Storage Read (or unset it to reuse HAPSU_DATA_TOKEN).",
        ...links,
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "env_token_missing_perm":
    case "deploy_token_invalid": {
      const links = tokenEditLinks(options.tokenScope ?? "account", options.accountId);
      const missing =
        options.missingPermissions && options.missingPermissions.length > 0
          ? ` Missing: ${options.missingPermissions.join(", ")}.`
          : "";
      const title = options.tokenInactive
        ? `Deploy token is invalid or inactive${acctLabel}`
        : `Deploy token is missing required permissions${acctLabel}`;
      return {
        code,
        title,
        explanation: options.tokenInactive
          ? "Cloudflare rejected this deploy token. Check that you copied the full active API token for this account."
          : `Your deploy token failed read-only permission checks.${missing} Editing permissions on an existing token keeps its value (do not click Roll).`,
        mode: "token_fix",
        steps: [
          options.tokenInactive
            ? "Create or paste an active Cloudflare deploy API token for this account."
            : "Edit the token's permissions in Cloudflare Dashboard (keeping the same token value) and let setup re-check automatically, or paste a replacement token.",
        ],
        nonInteractiveFix:
          "Set CLOUDFLARE_API_TOKEN to an active token with the required permissions (see `hapsu init --help`).",
        ...links,
        pollable: !options.tokenInactive,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "import_already_running":
      return {
        code,
        title: `A ${source.label} import is already running`,
        explanation:
          "Another ImportWorkflow instance is still active on Cloudflare. Attach to watch it or cancel it before starting a new import.",
        mode: "cli_direct",
        steps: [
          `Run \`${importCmd} --attach\` to watch progress, or \`--cancel\` to terminate it cleanly.`,
        ],
        nonInteractiveFix: fix(
          `Attach with \`${importCmd} --attach\` or cancel with \`--cancel\`.`,
        ),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "jobs_workflow_busy_for_secret":
      return {
        code,
        title: "A hapsu-jobs Workflow is currently running",
        explanation: `Updating or deleting ${source.secret} deploys a new Worker version immediately, which can interrupt an in-flight container job. Waiting for active Workflows to finish keeps the run safe.`,
        mode: "local_autopoll",
        steps: ["Wait for the active Workflow (TTL, GDPR, or import) to complete, then retry."],
        nonInteractiveFix: fix(
          "Wait until all hapsu-jobs Workflows (TTL, GDPR, import) finish, then re-run this command.",
        ),
        pollable: true,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "cf_token_missing_workers_edit": {
      const links = tokenEditLinks(options.tokenScope ?? "account", options.accountId);
      return {
        code,
        title: `Cloudflare token lacks Workers Scripts Edit${acctLabel}`,
        explanation: `Storing or deleting ${source.secret} and triggering ImportWorkflow require Account > Workers Scripts > Edit on CLOUDFLARE_API_TOKEN.`,
        mode: "token_fix",
        steps: [
          `Grant Account > Workers Scripts > Edit on your Cloudflare API token (or store the key manually with \`npx wrangler secret put ${source.secret} --name ${inst}-jobs\`).`,
        ],
        nonInteractiveFix: fix(
          `Grant Account > Workers Scripts > Edit on CLOUDFLARE_API_TOKEN, or run \`npx wrangler secret put ${source.secret} --name ${inst}-jobs\`.`,
        ),
        ...links,
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "posthog_auth_failed":
      return {
        code,
        title: "PostHog API key rejected or missing required scopes",
        explanation:
          "PostHog rejected the Personal API Key (wrong US/EU Cloud region, revoked key, wrong project ID, or missing `batch_export:read`, `batch_export:write`, or `query:read` scope).",
        mode: "token_fix",
        steps: [
          `Check your PostHog region (US vs EU), project ID, and Personal API Key scopes (\`batch_export:read\`, \`batch_export:write\`, \`query:read\`), then re-run \`npx @hapsu/cli import posthog --name ${inst} --update-posthog-key\`.`,
        ],
        nonInteractiveFix: fix(
          `Verify your PostHog host/project ID and update the key with \`npx @hapsu/cli import posthog --name ${inst} --update-posthog-key\` (scopes: batch_export:read, batch_export:write, query:read).`,
        ),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "posthog_host_unreachable":
      return {
        code,
        title: "PostHog host is not reachable from Cloudflare Containers",
        explanation:
          "Remote PostHog imports run inside a Cloudflare Container, which can only connect to publicly reachable https:// PostHog hosts (localhost, RFC 1918, and .local/.internal addresses are not supported).",
        mode: "retry",
        steps: [
          "Expose your self-hosted PostHog instance over public HTTPS (or use US/EU PostHog Cloud) and pass `--posthog-host https://...`.",
        ],
        nonInteractiveFix: fix(
          "Pass a publicly reachable https:// PostHog URL via `--posthog-host` (Cloudflare Containers cannot reach localhost or private networks).",
        ),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "jobs_worker_outdated":
      return {
        code,
        title: "hapsu-jobs Worker must be upgraded before remote import",
        explanation: `The deployed ${inst}-jobs Worker predates ${source.support} support. Upgrade it before storing ${source.secret} or triggering ImportWorkflow.`,
        mode: "cli_direct",
        steps: [`Run \`npx @hapsu/cli upgrade --name ${inst} --only jobs\` and then retry.`],
        nonInteractiveFix: fix(`Run: npx @hapsu/cli upgrade --name ${inst} --only jobs`),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "mixpanel_auth_failed":
      return {
        code,
        title: "Mixpanel rejected the service account",
        explanation:
          "Mixpanel rejected the service account (wrong region or project ID, deleted account, or a role without access to this project).",
        mode: "token_fix",
        steps: [
          `Check the region (us, eu or in), the project ID and that the service account has at least the Consumer role in the project, then re-run \`${importCmd} --update-mixpanel-credentials\`.`,
        ],
        nonInteractiveFix: fix(
          `Check --mixpanel-region, --mixpanel-project and the service account's role, set MIXPANEL_SERVICE_ACCOUNT_USERNAME and MIXPANEL_SERVICE_ACCOUNT_SECRET, then re-run \`${importCmd} --update-mixpanel-credentials\`.`,
        ),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "mixpanel_check_failed":
      return {
        code,
        title: "Mixpanel could not be reached or did not complete the check",
        explanation:
          "Mixpanel did not give a usable answer, so the service account and the project timezone could not be checked.",
        mode: "retry",
        steps: [
          "Wait and run the command again. Mixpanel allows 60 exports per hour and project, so a rate limit can take up to an hour to clear.",
        ],
        nonInteractiveFix: fix(
          "Wait and run the command again (Mixpanel allows 60 exports per hour and project).",
        ),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "mixpanel_timezone_mismatch":
      return {
        code,
        title: "The project timezone does not match the Mixpanel events",
        explanation:
          "Mixpanel projects created before 2023 store event times in the project's local time. Importing them with the wrong timezone would shift every event.",
        mode: "cli_direct",
        steps: [
          "Look up the timezone under Project Settings in Mixpanel and pass it as `--mixpanel-timezone <IANA name>`, for example `Asia/Seoul`.",
        ],
        nonInteractiveFix: fix(
          "Pass the timezone from Mixpanel's Project Settings as --mixpanel-timezone <IANA name>, for example Asia/Seoul.",
        ),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    case "mixpanel_profiles_incomplete": {
      // `hapsu-jobs` gives up on the profiles after too many rate-limit waits on one page, or
      // after too many lost Mixpanel sessions. Only the first is helped by waiting.
      const rateLimited = /\bgave up after \d+ waits\b/.test(options.detail ?? "");
      const why = rateLimited
        ? "Mixpanel's rate limit for user profiles did not lift while the import waited, so the profiles were not all fetched."
        : "Mixpanel did not return a complete set of user profiles, or its rate limit did not lift while the import waited.";
      const when = rateLimited ? "in an hour or later" : "again";
      // The fix is what `--json` and plain text show, so it carries the reason when it is known.
      const reason = rateLimited ? "Mixpanel's rate limit for user profiles did not lift. " : "";
      return {
        code,
        title: "Events were imported, but user profiles were not",
        explanation: `${why} The imported events and the watermark are saved, and no partial profile snapshot was loaded.`,
        mode: "cli_direct",
        steps: [
          `${reason}Run \`${importCmd}\` ${when}: it skips the events already imported and fetches the profiles. Add \`--no-profiles\` to leave them out.`,
        ],
        nonInteractiveFix: fix(
          `${reason}Run \`${importCmd} --yes\` ${when}: it skips the events already imported and fetches the profiles. Add --no-profiles to leave them out.`,
        ),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    }
    case "verify_baseline_missing":
      return {
        code,
        title: "Verification baselines missing for one or more days",
        explanation:
          "Remote `--verify` requires per-day verification baseline files written during remote staging. Days imported before remote staging or never imported have no baseline file.",
        mode: "cli_direct",
        steps: [
          `Re-import the missing day range with \`${importCmd} --from <YYYY-MM-DD> --to <YYYY-MM-DD>\` (safe & idempotent), then re-run \`--verify\`.`,
        ],
        nonInteractiveFix: fix(
          `Re-import the missing day range with \`${importCmd} --from <YYYY-MM-DD> --to <YYYY-MM-DD>\` and re-run \`--verify\`.`,
        ),
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
    default:
      return {
        code,
        title: `Preflight check failed (${code})`,
        explanation: options.detail ?? "Resolve the issue and re-check.",
        mode: "retry",
        steps: ["Resolve the issue and retry."],
        nonInteractiveFix:
          options.detail ?? "Resolve the preflight failure and re-run `hapsu init`.",
        pollable: false,
        ...(options.detail ? { detail: options.detail } : {}),
      };
  }
}
