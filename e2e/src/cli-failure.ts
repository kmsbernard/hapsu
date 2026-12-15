/**
 * Safe summary of a failed `hapsu import --json` run, for the public Actions log and report.
 *
 * With `--json` the CLI writes its failure reason to stdout and only progress to stderr. Both can
 * carry free-form text from a vendor response (a Mixpanel error body inside a notice or a detail),
 * which may hold identifiers that no redaction rule knows: a distinct_id, a short project ID.
 * So nothing free-form is copied. Every kept value is a fixed word, a recognized code, or a value
 * of a fixed shape; anything else becomes `unrecognized` or is dropped.
 */

import { stripTerminalControls } from "./redact.ts";

/** Every `BlockerCode` in `packages/cli/src/cf/blockers.ts` (kept in sync by a test). */
export const KNOWN_REMEDIATION_CODES: ReadonlySet<string> = new Set([
  "account_mismatch",
  "deploy_token_invalid",
  "email_unverified",
  "workers_paid_required",
  "r2_not_enabled",
  "workers_dev_unregistered",
  "env_token_missing_perm",
  "wrangler_bootstrap_failed",
  "docker_not_running",
  "data_token_invalid",
  "sql_token_invalid",
  "deploy_paid_plan_required",
  "deploy_write_perm_denied",
  "data_token_write_denied",
  "account_limit_reached",
  "transient_or_verify_timeout",
  "custom_domain_blocked",
  "access_blocked",
  "import_already_running",
  "jobs_workflow_busy_for_secret",
  "cf_token_missing_workers_edit",
  "posthog_auth_failed",
  "posthog_host_unreachable",
  "mixpanel_auth_failed",
  "mixpanel_check_failed",
  "mixpanel_timezone_mismatch",
  "mixpanel_profiles_incomplete",
  "jobs_worker_outdated",
  "verify_baseline_missing",
  "unclassified",
]);

/** `[code]` tags the jobs Worker and the import container put in a Workflow error. */
export const KNOWN_WORKFLOW_ERROR_CODES: ReadonlySet<string> = new Set([
  "commit_unknown",
  "config_error",
  "export_failed",
  "export_restart_required",
  "export_timeout",
  "gdpr_batch_open",
  "lease_busy",
  "lease_lost",
  "mixpanel_auth",
  "mixpanel_host_unreachable",
  "nothing_imported",
  "posthog_auth",
  "posthog_host_unreachable",
  "profiles_incomplete",
  "profiles_restart",
  "rate_limited",
  "run_lock_lost",
  "run_locked",
  "stale_prepare",
  "step_budget_exceeded",
  "step_timeout",
  "store_error",
  "terminal",
  "timezone_mismatch",
  "transient",
  "verify_baseline_missing",
  "verify_failed",
]);

/** Workflow instance and CLI report statuses. */
const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "paused",
  "waiting",
  "waitingForPause",
  "errored",
  "failed",
  "terminated",
  "complete",
  "unknown",
  "detached",
  "dry_run",
]);

/** Path segments of the Cloudflare API routes the import CLI calls; others become `<id>`. */
const KNOWN_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "accounts",
  "workers",
  "scripts",
  "secrets",
  "settings",
  "versions",
  "deployments",
  "workflows",
  "instances",
  "status",
  "subdomain",
  "pipelines",
  "streams",
  "sinks",
  "r2",
  "buckets",
  "tokens",
  "verify",
  "user",
]);

/** `<source>-<UTC stamp>-<8 hex>-w<8 hex>`: `newWorkflowInstanceId(newImportRunId(...))`. */
const INSTANCE_ID_RE = /^(?:mixpanel|posthog)-\d{8}T\d{6}Z-[0-9a-f]{8}-w[0-9a-f]{8}$/;
/** `apiError()` messages: `PUT /workers/scripts/<w>/secrets: HTTP 500 (...)`. */
const HTTP_ERROR_RE = /^(GET|PUT|POST|PATCH|DELETE) (\/[^\s:?]*)(?:\?\S*)?: HTTP (\d{3})\b/;
const UNRECOGNIZED = "unrecognized";

export interface CliHttpFailure {
  readonly method: string;
  readonly path: string;
  readonly status: number;
}

export interface CliFailureSummary {
  readonly ok?: boolean;
  readonly status?: string;
  readonly error_code?: string;
  readonly remediation_code?: string;
  readonly instance_id?: string;
  readonly last_status?: string;
  readonly http?: CliHttpFailure;
}

function pick(value: unknown, known: ReadonlySet<string>): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" && known.has(value) ? value : UNRECOGNIZED;
}

function templatePath(path: string): string {
  return path
    .split("/")
    .map((seg) => (seg === "" || KNOWN_PATH_SEGMENTS.has(seg) ? seg : "<id>"))
    .join("/");
}

function parseHttp(text: unknown): CliHttpFailure | undefined {
  if (typeof text !== "string") return undefined;
  const m = HTTP_ERROR_RE.exec(text.trim());
  if (!m) return undefined;
  return { method: m[1] as string, path: templatePath(m[2] as string), status: Number(m[3]) };
}

function lastJsonObject(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim();
  const candidates = [trimmed, trimmed.slice(Math.max(0, trimmed.lastIndexOf("\n{")))];
  for (const text of candidates) {
    try {
      const v: unknown = JSON.parse(text.trim());
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/** Recognized fields of the CLI's final `--json` object; free-form `error`/`detail` are dropped. */
export function summarizeCliFailureJson(stdout: string): CliFailureSummary | undefined {
  const obj = lastJsonObject(stdout);
  if (!obj) return undefined;
  const remediation =
    obj.remediation && typeof obj.remediation === "object"
      ? (obj.remediation as Record<string, unknown>).code
      : undefined;
  const instanceId =
    obj.instance_id === undefined
      ? undefined
      : typeof obj.instance_id === "string" && INSTANCE_ID_RE.test(obj.instance_id)
        ? obj.instance_id
        : UNRECOGNIZED;
  const status = pick(obj.status, KNOWN_STATUSES);
  const errorCode = pick(obj.error_code, KNOWN_WORKFLOW_ERROR_CODES);
  const remediationCode = pick(remediation, KNOWN_REMEDIATION_CODES);
  const lastStatus = pick(obj.last_status, KNOWN_STATUSES);
  const http = parseHttp(obj.error);
  return {
    ...(typeof obj.ok === "boolean" ? { ok: obj.ok } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    ...(remediationCode !== undefined ? { remediation_code: remediationCode } : {}),
    ...(instanceId !== undefined ? { instance_id: instanceId } : {}),
    ...(lastStatus !== undefined ? { last_status: lastStatus } : {}),
    ...(http ? { http } : {}),
  };
}

/** Lines of the import CLI's non-interactive stderr, as fixed step markers. */
function stderrMarker(line: string): string | undefined {
  const text = line.trim();
  if (text === "") return undefined;
  if (/^\[import\] Mixpanel project timezone: /.test(text)) return "mixpanel_timezone";
  if (/^Checking the service account against Mixpanel\b/.test(text)) return "mixpanel_probe";
  if (/^\[import\] Waiting \d+s for \S+ to reach \S+\.\.\.$/.test(text)) {
    return "secret_propagation_wait";
  }
  if (text.startsWith("[import] ")) return "notice";
  if (text.startsWith("warning: ")) return "warning";
  if (text.startsWith("Auth: ")) return "auth";
  if (text.startsWith("error: ")) {
    const http = parseHttp(text.slice("error: ".length));
    return http ? `error ${http.method} ${http.path} HTTP ${http.status}` : "error";
  }
  return "other";
}

/** At most this many markers are kept, the last ones. */
export const STDERR_CONTEXT_MAX = 30;

/** Step markers of the CLI's stderr, in order, with runs of the same marker collapsed. */
export function summarizeCliStderr(stderr: string): string[] {
  const out: string[] = [];
  let last: string | undefined;
  let count = 0;
  const flush = () => {
    if (last !== undefined) out.push(count > 1 ? `${last} x${count}` : last);
  };
  for (const line of stripTerminalControls(stderr).split("\n")) {
    const marker = stderrMarker(line);
    if (marker === undefined) continue;
    if (marker === last) {
      count++;
      continue;
    }
    flush();
    last = marker;
    count = 1;
  }
  flush();
  return out.slice(-STDERR_CONTEXT_MAX);
}
