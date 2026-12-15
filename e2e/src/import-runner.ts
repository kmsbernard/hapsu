/**
 * Protocol-agnostic Check D runner: seeded history import verification on a disposable
 * Cloudflare instance (`hapsu-import<6chars>`) (work plan H9, design §9.4).
 *
 * Lifecycle (driven exclusively by `CheckableImportSpec`; names zero services/protocols):
 *   0. Preflight gates BEFORE touching Cloudflare:
 *      - Recorded human cost approval (`approvals.json` -> `import_level_3`) else `BLOCKED_APPROVAL`
 *      - `spec.preflightCheckB(now)` & `spec.readableDays(now)` else `BLOCKED_STALE_SEED` / `BLOCKED_*`
 *      - `spec.resolveSeededCliTarget(env)` (read-only seeded credentials) else `BLOCKED_*`
 *   1. `cf_init`       — `hapsu init --disposable --label import --single-token --json`
 *   2. `wait_tables`   — Poll Basin SQL until both `events` and `identity_edges` answer
 *   3. `import_run`    — `hapsu` with `spec.cli.run(range)` over closed readable seeded days
 *   4. `verify_rows`   — Compare imported `events` & `identity_edges` (the service's
 *                        `source_protocol` in the seeded window; `hapsu init` rows excluded) against
 *                        the expected slice + `checkTimes`, its `distinct_id_kind` forms and its
 *                        stored edges after deduplication
 *   5. `import_verify` — `hapsu` with `spec.cli.verify()` reports OK
 *   6. `import_rerun`  — `hapsu` with `spec.cli.rerun(range)` adds 0 imported physical rows to both tables
 *                        and leaves 0 objects under `spec.stagingPrefix`
 *   7. `cf_teardown`   — Always runs in `finally` whenever an instance was created; 0 leftovers
 */

import { createHash, createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { instanceNames } from "@hapsu/cli/src/cf/naming.ts";
import type { CheckableImportSpec, SeededCliTarget } from "@hapsu/harness/import";
import {
  BLOCKED_STALE_SEED_SUSPECTED,
  findSeedMarker,
  runProfileSnapshotCheck,
  verdictWhenCheckDFails,
  verifyImportedRowsAgainstSlice,
} from "@hapsu/harness/import";
import { inspectStateDir } from "@hapsu/harness/state-dir";
import { type EventsRow, type IdentityEdgesRow, TABLES } from "@hapsu/schema";
import { summarizeCliFailureJson, summarizeCliStderr } from "./cli-failure.ts";
import {
  CF_API,
  type CliRunner,
  callMcpTool,
  createNodeCliRunner,
  listInstanceResources,
  listRegistryImages,
} from "./clients.ts";
import type { StateStore } from "./context.ts";
import { Redactor, scrubCliTail } from "./redact.ts";
import { parseJsonObject, sqlString, toNumber } from "./stage-utils.ts";
import type { CheckRecord, InstanceStateFile, StageStatus } from "./types.ts";

export const IMPORT_INSTANCE_RE = /^hapsu-import[a-z0-9]{6}$/;
const INIT_IMPORT_INSTANCE_LINE_RE = /hapsu init (hapsu-import[a-z0-9]{6})\b/;

export const IMPORT_REQUIRED_STAGES = [
  "cf_init",
  "wait_tables",
  "import_run",
  "verify_rows",
  "import_verify",
  "import_rerun",
  "cf_teardown",
] as const;

export type ImportStageId = (typeof IMPORT_REQUIRED_STAGES)[number];

/**
 * Stages that read the seeded vendor project (the export) or compare against it. Only a failure
 * in one of these can be a stale seed. `cf_init`, `wait_tables`, and `cf_teardown` never touch the
 * vendor, so their failures stay `FAIL` (issue #114: a `cf_init` failure was labeled SUSPECTED).
 */
export const IMPORT_SEED_READ_STAGES: readonly ImportStageId[] = [
  "import_run",
  "verify_rows",
  "import_verify",
  "import_rerun",
];

/**
 * Approximate modeled linear usage cost of one Check D run, from Cloudflare list prices (Workers
 * Paid, https://developers.cloudflare.com/containers/platform/pricing/, checked 2026-12-10).
 * It is a model, not a measurement and not an invoice upper bound: Cloudflare exposes no
 * per-run bill.
 *
 * - Container: `ImportContainer` is `standard-2` (1 vCPU, 6 GiB, 12 GB disk) with
 *   `max_instances: 2` (apps/jobs/wrangler.jsonc). Both instances are counted for the whole run
 *   time, CPU as if 100% busy, although the container only runs during the import stages.
 * - Fixed allowance for usage that does not scale with runtime, at generous counts:
 *   10k Workers/DO/Workflows requests ($0.003), 10k R2 Class A ($0.045) and Class B ($0.0036)
 *   ops, 1k Data Catalog ops ($0.009), 20 Basin SQL queries at the 10 MB minimum ($0.0005), and
 *   Pipelines sink bytes and R2 storage for a few KB held minutes (~$0). Sum rounded up: $0.07.
 *
 * Limitations (why this is not a guaranteed maximum):
 * - Prices usage linearly. R2 and Durable Objects bill whole units: a run that crosses a 1M R2
 *   Class A boundary adds a full $4.50 unit by itself.
 * - Omits Durable Object active duration.
 * - Ignores the shared monthly account allowances. Whether a run bills $0 depends on the rest of
 *   the account's usage that month; PoC 5 observed $0 incremental for one week, which is
 *   historical context, not a guarantee.
 * - Covers only a run whose teardown left nothing behind. With leftovers, resources keep
 *   billing after the job ends (a job timeout does not stop them), so the cost is unknown.
 */
export const CHECK_D_COST_MODEL = {
  containerInstances: 2,
  vcpu: 1,
  memoryGiB: 6,
  diskGB: 12,
  usdPerVcpuSecond: 0.00002,
  usdPerGiBSecond: 0.0000025,
  usdPerGBSecond: 0.00000007,
  fixedUsd: 0.07,
} as const;

const COST_LIMITS =
  "not an invoice bound: linear list-price usage only, ignores R2/DO whole-unit billing rounding and shared monthly account allowances, omits DO active duration";

export const CHECK_D_COST_BASIS = `approximate modeled linear usage cost at Cloudflare list prices: 2x standard-2 container for the whole runtime + $0.07 fixed (requests, R2 ops, catalog ops, Basin SQL); ${COST_LIMITS}`;
export const CHECK_D_COST_BASIS_NO_INSTANCE =
  "no Cloudflare instance was created; modeled usage cost $0";
export const CHECK_D_COST_BASIS_TEARDOWN_INCOMPLETE =
  "unknown: teardown was incomplete, so resources may still be running and their ongoing cost is unbounded";
export const CHECK_D_COST_BASIS_INVALID_RUNTIME =
  "unknown: runtime was not a finite, non-negative number";

export interface CheckDCostEstimate {
  readonly usd: number | null;
  readonly basis: string;
}

/**
 * Approximate modeled usage cost of one Check D run (see `CHECK_D_COST_MODEL` and its
 * limitations). `null` means unknown: an invalid runtime (NaN, ±Infinity, negative) or an
 * incomplete teardown. $0 when no instance was created. Rounded up at 4 decimals.
 */
export function estimateCheckDCost(
  runtimeSeconds: number,
  instanceCreated: boolean,
  teardownOk = true,
): CheckDCostEstimate {
  if (!Number.isFinite(runtimeSeconds) || runtimeSeconds < 0) {
    return { usd: null, basis: CHECK_D_COST_BASIS_INVALID_RUNTIME };
  }
  if (!instanceCreated) return { usd: 0, basis: CHECK_D_COST_BASIS_NO_INSTANCE };
  if (!teardownOk) return { usd: null, basis: CHECK_D_COST_BASIS_TEARDOWN_INCOMPLETE };
  const m = CHECK_D_COST_MODEL;
  const perInstanceSecond =
    m.vcpu * m.usdPerVcpuSecond + m.memoryGiB * m.usdPerGiBSecond + m.diskGB * m.usdPerGBSecond;
  const usd = m.containerInstances * perInstanceSecond * runtimeSeconds + m.fixedUsd;
  return { usd: Math.ceil(usd * 10_000 - 1e-9) / 10_000, basis: CHECK_D_COST_BASIS };
}

/** `estimateCheckDCost(...).usd`. */
export function estimateCheckDCostUsd(
  runtimeSeconds: number,
  instanceCreated: boolean,
  teardownOk = true,
): number | null {
  return estimateCheckDCost(runtimeSeconds, instanceCreated, teardownOk).usd;
}

/**
 * The Check D verdict from the failed stages and the seed-age preflight. The only place the
 * runner decides PASS / FAIL / `BLOCKED_STALE_SEED_SUSPECTED`; the rule itself is
 * `verdictWhenCheckDFails` (harness/import/seed-age.ts).
 */
export function classifyCheckDVerdict(input: {
  readonly ok: boolean;
  readonly failedStages: readonly ImportStageId[];
  readonly seedAgeOk: boolean;
  readonly seedAgeDetail: string;
}): ImportE2eVerdict {
  return verdictWhenCheckDFails({
    seedAgeOk: input.seedAgeOk,
    seedAgeDetail: input.seedAgeDetail,
    checkVerdict: input.ok ? "PASS" : "FAIL",
    seedReadFailed: input.failedStages.some((id) => IMPORT_SEED_READ_STAGES.includes(id)),
  }) as ImportE2eVerdict;
}

export type ImportE2eVerdict =
  | "PASS"
  | "FAIL"
  | "BLOCKED_APPROVAL"
  | "BLOCKED_STALE_SEED"
  | "BLOCKED_STALE_SEED_SUSPECTED"
  | "BLOCKED_CREDENTIALS"
  | "BLOCKED_RATE_LIMIT"
  | "BLOCKED_ENV";

export interface ImportStageResult {
  readonly id: ImportStageId;
  readonly label: string;
  readonly status: StageStatus;
  readonly duration_ms: number;
  readonly checks: readonly CheckRecord[];
  readonly metrics?: Readonly<Record<string, unknown>>;
  readonly error?: string;
}

export interface ApprovalCheckResult {
  readonly ok: boolean;
  readonly detail: string;
  readonly approvedBy?: string;
  readonly approvedAt?: string;
  readonly maxCostUsdPerRun?: number;
}

export interface ImportE2eConfig {
  readonly accountId: string;
  readonly apiToken: string;
  readonly project: string;
  readonly repoRoot: string;
  readonly reportPath: string | null;
  readonly statePath: string | null;
  readonly tableTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly importTimeoutMs: number;
  readonly runId?: string;
}

export interface ImportE2eDeps {
  readonly cli: CliRunner;
  readonly wrangler?: CliRunner;
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  readonly stateStore: StateStore;
  readonly writeReport: (path: string, report: ImportE2eReport) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Overrideable approval reader for offline unit tests (defaults to `inspectStateDir`). */
  readonly checkApproval?: () => ApprovalCheckResult;
  /** Overrideable R2 staging object lister for offline tests (defaults to SigV4 ListObjectsV2 on R2). */
  readonly listStagingObjects?: (bucket: string, prefix: string) => Promise<readonly string[]>;
}

export interface ImportE2eReport {
  readonly schema_version: 1;
  readonly check: "check_d";
  readonly service: string;
  readonly verdict: ImportE2eVerdict;
  readonly ok: boolean;
  readonly detail: string;
  readonly run_id: string;
  readonly day_range: { readonly from: string; readonly to: string } | null;
  readonly started_at: string;
  readonly finished_at: string;
  readonly total_duration_ms: number;
  readonly measured_runtime_seconds: number;
  readonly approval_ceiling_usd: number | null;
  readonly estimated_cost_usd: number | null;
  readonly estimated_cost_basis: string;
  readonly instance: string | null;
  readonly project: string;
  readonly failed_stages: readonly ImportStageId[];
  readonly skipped_stages: readonly ImportStageId[];
  readonly teardown_ok: boolean;
  readonly leftovers: readonly string[];
  readonly stages: readonly ImportStageResult[];
}

export function extractImportInitInstanceName(text: string): string | null {
  const m = INIT_IMPORT_INSTANCE_LINE_RE.exec(text);
  return m?.[1] ?? null;
}

export function defaultCheckApproval(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ApprovalCheckResult {
  const { state } = inspectStateDir(env as NodeJS.ProcessEnv);
  if (!state.exists) {
    return {
      ok: false,
      detail: `Harness state directory missing (${state.stateDir}); cannot verify Check D cost approval`,
    };
  }
  if (state.approvalsErrors.length > 0) {
    return {
      ok: false,
      detail: `Invalid approvals.json (${state.approvalsPath}): ${state.approvalsErrors.join("; ")}`,
    };
  }
  const imp = state.approvals?.import_level_3;
  if (!imp || typeof imp.max_cost_usd_per_run !== "number" || imp.max_cost_usd_per_run <= 0) {
    return {
      ok: false,
      detail: `No human cost approval for import_level_3 recorded in ${state.approvalsPath}`,
    };
  }
  return {
    ok: true,
    detail: `Approved by ${imp.approved_by} on ${imp.approved_at} (ceiling $${imp.max_cost_usd_per_run}/run)`,
    approvedBy: imp.approved_by,
    approvedAt: imp.approved_at,
    maxCostUsdPerRun: imp.max_cost_usd_per_run,
  };
}

function defaultRunId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "z")
    .toLowerCase();
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

function addDaysUtc(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** Normalizes Basin SQL / DataFusion timestamp values to ISO-8601 UTC (`...Z`). */
function normalizeSqlTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = Math.abs(value) > 1e14 ? Math.round(value / 1000) : value;
    return new Date(ms).toISOString();
  }
  const raw = String(value).trim();
  if (!raw) return null;
  // DataFusion often emits "2026-12-05 12:00:00.000000" or "2026-12-05T12:00:00Z".
  const isoCandidate = raw.includes("T") ? raw : raw.replace(" ", "T");
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(isoCandidate)
    ? isoCandidate
    : `${isoCandidate}Z`;
  const parsed = Date.parse(withZone);
  if (Number.isNaN(parsed)) return raw;
  return new Date(parsed).toISOString();
}

function parseSqlJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
  }
  return {};
}

function mapSqlRowToTableRow<T extends object>(
  columns: readonly string[],
  row: readonly unknown[],
  tableDef: {
    readonly fields: readonly {
      readonly name: string;
      readonly type: string;
      readonly required: boolean;
    }[];
  },
): T & { __ingest_ts?: string } {
  const colIndex = new Map<string, number>();
  for (let i = 0; i < columns.length; i++) {
    colIndex.set(columns[i] as string, i);
  }

  const out: Record<string, unknown> = {};
  for (const field of tableDef.fields) {
    const idx = colIndex.get(field.name);
    const raw = idx === undefined ? null : row[idx];
    if (field.type === "json") {
      out[field.name] = parseSqlJsonObject(raw);
    } else if (field.type === "timestamp") {
      out[field.name] = normalizeSqlTimestamp(raw);
    } else if (field.type === "int32") {
      out[field.name] = raw === null || raw === undefined ? null : toNumber(raw);
    } else {
      out[field.name] = raw === null || raw === undefined ? null : String(raw);
    }
  }
  const ingestIdx = colIndex.get("__ingest_ts");
  if (ingestIdx !== undefined) {
    const ts = normalizeSqlTimestamp(row[ingestIdx]);
    if (ts !== null) out.__ingest_ts = ts;
  }
  return out as T & { __ingest_ts?: string };
}

function skippedImportStage(id: ImportStageId, label: string, reason: string): ImportStageResult {
  return { id, label, status: "skip", duration_ms: 0, checks: [], error: reason };
}

const IMPORT_STAGE_LABELS: Readonly<Record<ImportStageId, string>> = {
  cf_init: "Provision disposable import instance",
  wait_tables: "Wait for events & identity_edges tables in Basin SQL",
  import_run: "Run remote history import over closed seeded days",
  verify_rows: "Verify imported events, identity edges & time columns",
  import_verify: "Run CLI import verification",
  import_rerun: "Re-run import idempotency & staging cleanup check",
  cf_teardown: "Tear down disposable import instance",
};

function blockedVerdictFromPreflight(verdict: string): ImportE2eVerdict {
  if (
    verdict === "BLOCKED_APPROVAL" ||
    verdict === "BLOCKED_STALE_SEED" ||
    verdict === "BLOCKED_CREDENTIALS" ||
    verdict === "BLOCKED_RATE_LIMIT" ||
    verdict === "BLOCKED_ENV"
  ) {
    return verdict;
  }
  return "BLOCKED_ENV";
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function decodeXmlEntities(s: string): string {
  return s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

async function resolveR2S3Creds(
  fetchImpl: typeof fetch,
  accountId: string,
  apiToken: string,
): Promise<{ accessKeyId: string; secretAccessKey: string }> {
  for (const url of [
    `${CF_API}/user/tokens/verify`,
    `${CF_API}/accounts/${encodeURIComponent(accountId)}/tokens/verify`,
  ]) {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${apiToken}` } });
    if (res.status === 200) {
      const body = (await res.json().catch(() => null)) as { result?: { id?: unknown } } | null;
      if (typeof body?.result?.id === "string" && body.result.id) {
        return { accessKeyId: body.result.id, secretAccessKey: sha256Hex(apiToken) };
      }
    }
  }
  throw new Error("Could not derive R2 S3 credentials from Cloudflare API token");
}

async function defaultListStagingObjects(
  fetchImpl: typeof fetch,
  accountId: string,
  apiToken: string,
  bucket: string,
  stagingPrefix: string,
): Promise<readonly string[]> {
  const { accessKeyId, secretAccessKey } = await resolveR2S3Creds(fetchImpl, accountId, apiToken);
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const emptyHash = sha256Hex("");
  const keys: string[] = [];
  let continuationToken: string | undefined;

  for (let page = 0; page < 100; page++) {
    const now = new Date();
    const amzDate = now
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}Z$/, "Z");
    const dateStamp = amzDate.slice(0, 8);
    const params: [string, string][] = [
      ["list-type", "2"],
      ["prefix", stagingPrefix],
    ];
    if (continuationToken) params.push(["continuation-token", continuationToken]);
    params.sort(([a], [b]) => a.localeCompare(b));
    const canonicalQuery = params
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    const canonicalUri = `/${encodeURIComponent(bucket)}`;
    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${emptyHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalRequest = [
      "GET",
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      emptyHash,
    ].join("\n");
    const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, "auto");
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetchImpl(`https://${host}${canonicalUri}?${canonicalQuery}`, {
      method: "GET",
      headers: {
        host,
        "x-amz-content-sha256": emptyHash,
        "x-amz-date": amzDate,
        authorization,
      },
    });
    const xml = await res.text();
    if (res.status !== 200) {
      throw new Error(`R2 ListObjectsV2 on ${bucket}/${stagingPrefix} failed: HTTP ${res.status}`);
    }
    for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
      const rawKey = decodeXmlEntities(m[1] ?? "");
      keys.push(rawKey.startsWith(stagingPrefix) ? rawKey.slice(stagingPrefix.length) : rawKey);
    }
    const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
    const nextMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
    if (!truncated || !nextMatch?.[1]) break;
    continuationToken = decodeXmlEntities(nextMatch[1]);
  }
  return keys;
}

/**
 * Runs Check D (Import Level 3) for any service that provides a `CheckableImportSpec` (§9.4).
 * Never touches Cloudflare until cost approval, seeded-day preflight, and read-only credentials pass.
 */
export async function runImportE2e(
  spec: CheckableImportSpec,
  config: ImportE2eConfig,
  deps: ImportE2eDeps,
): Promise<ImportE2eReport> {
  const startedAt = deps.now();
  const runId = config.runId ?? defaultRunId(startedAt);
  const redactor = new Redactor({
    "cf-api-token": config.apiToken,
    "cf-account-id": config.accountId,
    "hapsu-data-token": deps.env.HAPSU_DATA_TOKEN,
    "hapsu-sql-token": deps.env.HAPSU_SQL_TOKEN,
    "r2-secret": deps.env.HAPSU_R2_SECRET_ACCESS_KEY,
  });

  const finalizeReport = (partial: {
    readonly verdict: ImportE2eVerdict;
    readonly ok: boolean;
    readonly detail: string;
    readonly dayRange: { readonly from: string; readonly to: string } | null;
    readonly approvalCeilingUsd: number | null;
    readonly instance: string | null;
    readonly failedStages: readonly ImportStageId[];
    readonly skippedStages: readonly ImportStageId[];
    readonly teardownOk: boolean;
    readonly leftovers: readonly string[];
    readonly stages: readonly ImportStageResult[];
  }): ImportE2eReport => {
    const finishedAt = deps.now();
    const totalDurationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
    const cost = estimateCheckDCost(
      totalDurationMs / 1000,
      partial.instance !== null,
      partial.teardownOk,
    );
    const rawReport: ImportE2eReport = {
      schema_version: 1,
      check: "check_d",
      service: spec.service,
      verdict: partial.verdict,
      ok: partial.ok,
      detail: partial.detail,
      run_id: runId,
      day_range: partial.dayRange,
      started_at: startedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
      total_duration_ms: totalDurationMs,
      measured_runtime_seconds: Number((totalDurationMs / 1000).toFixed(1)),
      approval_ceiling_usd: partial.approvalCeilingUsd,
      estimated_cost_usd: cost.usd,
      estimated_cost_basis: cost.basis,
      instance: partial.instance,
      project: config.project,
      failed_stages: partial.failedStages,
      skipped_stages: partial.skippedStages,
      teardown_ok: partial.teardownOk,
      leftovers: partial.leftovers,
      stages: partial.stages,
    };
    const scrubbed = redactor.scrubValue(rawReport);
    if (config.reportPath) {
      deps.writeReport(config.reportPath, scrubbed);
    }
    return scrubbed;
  };

  // --- Gate 0a: Human cost approval BEFORE any Cloudflare call (§9.4, Decision 3) ---
  const approval = (deps.checkApproval ?? (() => defaultCheckApproval(deps.env)))();
  if (!approval.ok) {
    return finalizeReport({
      verdict: "BLOCKED_APPROVAL",
      ok: false,
      detail: approval.detail,
      dayRange: null,
      approvalCeilingUsd: null,
      instance: null,
      failedStages: [],
      skippedStages: [...IMPORT_REQUIRED_STAGES],
      teardownOk: true,
      leftovers: [],
      stages: [],
    });
  }
  const approvalCeilingUsd = approval.maxCostUsdPerRun ?? null;

  // --- Gate 0b: Seeded project & closed day preflight BEFORE any Cloudflare call ---
  const pre = await spec.preflightCheckB(startedAt);
  deps.log(pre.detail);
  if (!pre.ok) {
    return finalizeReport({
      verdict: blockedVerdictFromPreflight(pre.verdict),
      ok: false,
      detail: pre.detail,
      dayRange: null,
      approvalCeilingUsd,
      instance: null,
      failedStages: [],
      skippedStages: [...IMPORT_REQUIRED_STAGES],
      teardownOk: true,
      leftovers: [],
      stages: [],
    });
  }

  const range = spec.readableDays(startedAt);
  if (!range.from) {
    return finalizeReport({
      verdict: "BLOCKED_STALE_SEED",
      ok: false,
      detail: `No closed readable seeded day available for ${spec.service}`,
      dayRange: null,
      approvalCeilingUsd,
      instance: null,
      failedStages: [],
      skippedStages: [...IMPORT_REQUIRED_STAGES],
      teardownOk: true,
      leftovers: [],
      stages: [],
    });
  }
  const normalizedRange = { from: range.from, to: range.to || range.from };

  // --- Gate 0c: Read-only seeded CLI target & credentials BEFORE any Cloudflare call ---
  let cliTarget: SeededCliTarget = { extraArgs: [], extraEnv: {}, redactValues: [] };
  if (spec.resolveSeededCliTarget) {
    try {
      cliTarget = spec.resolveSeededCliTarget(deps.env as NodeJS.ProcessEnv);
      for (const [idx, v] of cliTarget.redactValues.entries()) {
        redactor.add(`vendor-secret-${idx}`, v);
      }
    } catch (err) {
      const verdict =
        err && typeof err === "object" && "verdict" in err && typeof err.verdict === "string"
          ? blockedVerdictFromPreflight(err.verdict)
          : "BLOCKED_CREDENTIALS";
      return finalizeReport({
        verdict,
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        dayRange: normalizedRange,
        approvalCeilingUsd,
        instance: null,
        failedStages: [],
        skippedStages: [...IMPORT_REQUIRED_STAGES],
        teardownOk: true,
        leftovers: [],
        stages: [],
      });
    }
  }

  // --- Gate 0d: Cloudflare credentials required before provisioning ---
  if (!config.apiToken.trim() || !config.accountId.trim()) {
    return finalizeReport({
      verdict: "BLOCKED_ENV",
      ok: false,
      detail: "Missing CF_API_TOKEN (or CLOUDFLARE_API_TOKEN) and/or CF_ACCOUNT_ID",
      dayRange: normalizedRange,
      approvalCeilingUsd,
      instance: null,
      failedStages: [],
      skippedStages: [...IMPORT_REQUIRED_STAGES],
      teardownOk: true,
      leftovers: [],
      stages: [],
    });
  }

  const say = (msg: string) => {
    const secs = ((deps.now().getTime() - startedAt.getTime()) / 1000).toFixed(1).padStart(6);
    deps.log(`[${secs}s] ${redactor.scrubText(msg)}`);
  };

  const cliEnv: Record<string, string | undefined> = {
    ...deps.env,
    HAPSU_NO_STORED_AUTH: "1",
    CF_API_TOKEN: config.apiToken,
    CLOUDFLARE_API_TOKEN: config.apiToken,
    CF_ACCOUNT_ID: config.accountId,
    CLOUDFLARE_ACCOUNT_ID: config.accountId,
  };

  const importCliEnv: Record<string, string | undefined> = {
    ...cliEnv,
    ...cliTarget.extraEnv,
  };

  const stages: ImportStageResult[] = [];
  let instanceName: string | null = null;
  let mcpUrl: string | null = null;
  let mcpToken: string | null = null;
  let leftovers: string[] = [];

  const persistState = (state: InstanceStateFile) => {
    if (!config.statePath) return;
    try {
      deps.stateStore.write(config.statePath, state);
    } catch (err) {
      say(
        `warning: could not write state file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const runStage = async (
    id: ImportStageId,
    fn: (checks: CheckRecord[]) => Promise<Record<string, unknown> | undefined>,
  ): Promise<boolean> => {
    const label = IMPORT_STAGE_LABELS[id];
    const t0 = deps.now().getTime();
    const checks: CheckRecord[] = [];
    say(`stage ${id}: start`);
    try {
      const metrics = await fn(checks);
      const durationMs = Math.max(0, deps.now().getTime() - t0);
      const ok = checks.length > 0 && checks.every((c) => c.ok);
      const failedChecks = checks.filter((c) => !c.ok).map((c) => c.name);
      stages.push({
        id,
        label,
        status: ok ? "pass" : "fail",
        duration_ms: durationMs,
        checks,
        ...(metrics ? { metrics } : {}),
        ...(ok ? {} : { error: `failed checks: ${failedChecks.join(", ")}` }),
      });
      say(`stage ${id}: ${ok ? "PASS" : "FAIL"} (${(durationMs / 1000).toFixed(1)}s)`);
      return ok;
    } catch (err) {
      const durationMs = Math.max(0, deps.now().getTime() - t0);
      const message = redactor.scrubText(err instanceof Error ? err.message : String(err));
      stages.push({ id, label, status: "fail", duration_ms: durationMs, checks, error: message });
      say(`stage ${id}: FAIL (${(durationMs / 1000).toFixed(1)}s) — ${message}`);
      return false;
    }
  };

  const skipRemaining = (fromStage: Exclude<ImportStageId, "cf_teardown">, reason: string) => {
    const nonTeardown = IMPORT_REQUIRED_STAGES.filter(
      (id): id is Exclude<ImportStageId, "cf_teardown"> => id !== "cf_teardown",
    );
    const idx = nonTeardown.indexOf(fromStage);
    if (idx === -1) return;
    for (const id of nonTeardown.slice(idx)) {
      stages.push(skippedImportStage(id, IMPORT_STAGE_LABELS[id], reason));
    }
  };

  try {
    // --- Stage 1: cf_init ---
    const initOk = await runStage("cf_init", async (checks) => {
      let stderrBuf = "";
      const res = await deps.cli(
        [
          "init",
          "--disposable",
          "--label",
          "import",
          "--single-token",
          "--project",
          config.project,
          "--account-id",
          config.accountId,
          "--json",
        ],
        {
          cwd: config.repoRoot,
          env: cliEnv,
          timeoutMs: 900_000,
          onStderrChunk(chunk) {
            stderrBuf += chunk;
            if (!instanceName) {
              const found = extractImportInitInstanceName(stderrBuf);
              if (found) {
                instanceName = found;
                say(`captured disposable import instance: ${found}`);
                persistState({
                  instance: found,
                  run_id: runId,
                  created_at: deps.now().toISOString(),
                });
              }
            }
          },
        },
      );

      const parsed = parseJsonObject(res.stdout);
      const parsedInstance = typeof parsed?.instance === "string" ? parsed.instance : null;
      if (parsedInstance && IMPORT_INSTANCE_RE.test(parsedInstance) && !instanceName) {
        instanceName = parsedInstance;
        persistState({
          instance: parsedInstance,
          run_id: runId,
          created_at: deps.now().toISOString(),
        });
      }

      const creds = parsed?.credentials as { write_key?: unknown; mcp_token?: unknown } | undefined;
      const urls = parsed?.urls as { mcp?: unknown } | undefined;
      if (typeof creds?.write_key === "string") redactor.addWriteKey(creds.write_key);
      if (typeof creds?.mcp_token === "string") redactor.add("mcp-token", creds.mcp_token);

      const resolvedInstance = parsedInstance ?? instanceName;
      checks.push({
        name: "cf_init_exit_zero",
        ok: res.code === 0 && parsed?.ok === true,
        detail: `exit=${res.code}, ok=${String(parsed?.ok ?? false)}`,
      });
      checks.push({
        name: "disposable_instance_name",
        ok: resolvedInstance !== null && IMPORT_INSTANCE_RE.test(resolvedInstance),
        detail: resolvedInstance ?? "missing",
      });
      const hasMcp =
        typeof urls?.mcp === "string" &&
        urls.mcp.startsWith("https://") &&
        typeof creds?.mcp_token === "string" &&
        creds.mcp_token.length > 0;
      checks.push({ name: "mcp_endpoint_returned", ok: hasMcp });

      if (res.code === 0 && parsed?.ok === true && resolvedInstance && hasMcp) {
        mcpUrl = urls.mcp as string;
        mcpToken = creds.mcp_token as string;
        return { instance: resolvedInstance };
      }
      // Keep a bounded, redacted stderr tail so a provisioning failure is diagnosable (#114).
      const stderrTail = scrubCliTail(res.stderr || stderrBuf, redactor);
      if (stderrTail) say(`cf_init stderr tail:\n${stderrTail}`);
      return { instance: resolvedInstance, stderr_tail: stderrTail };
    });

    if (!initOk || !instanceName || !mcpUrl || !mcpToken) {
      skipRemaining("wait_tables", "skipped because cf_init failed");
    } else {
      const activeInstance = instanceName;
      const activeMcpUrl = mcpUrl;
      const activeMcpToken = mcpToken;

      // --- Stage 2: wait_tables ---
      const tablesOk = await runStage("wait_tables", async (checks) => {
        const pollStart = deps.now().getTime();
        let eventsReady = false;
        let edgesReady = false;
        let polls = 0;
        let lastErr: string | undefined;

        for (;;) {
          polls++;
          if (!eventsReady) {
            const evRes = await callMcpTool(deps.fetch, activeMcpUrl, activeMcpToken, "run_sql", {
              sql: "SELECT COUNT(*) AS n FROM hapsu.events WHERE __ingest_ts >= now() - INTERVAL '1 hour'",
            });
            if (evRes.status === 200 && evRes.envelope?.ok) {
              eventsReady = true;
            } else {
              lastErr = evRes.envelope?.error?.code ?? `HTTP ${evRes.status}`;
            }
          }
          if (!edgesReady) {
            const edRes = await callMcpTool(deps.fetch, activeMcpUrl, activeMcpToken, "run_sql", {
              sql: "SELECT COUNT(*) AS n FROM hapsu.identity_edges",
            });
            if (edRes.status === 200 && edRes.envelope?.ok) {
              edgesReady = true;
            } else {
              lastErr = edRes.envelope?.error?.code ?? `HTTP ${edRes.status}`;
            }
          }
          if (eventsReady && edgesReady) break;
          if (deps.now().getTime() - pollStart >= config.tableTimeoutMs) break;
          await deps.sleep(config.pollIntervalMs);
        }

        checks.push({
          name: "events_table_ready",
          ok: eventsReady,
          detail: eventsReady ? "ok" : (lastErr ?? "timeout"),
        });
        checks.push({
          name: "identity_edges_table_ready",
          ok: edgesReady,
          detail: edgesReady ? "ok" : (lastErr ?? "timeout"),
        });
        return { polls };
      });

      if (!tablesOk) {
        skipRemaining("import_run", "skipped because tables did not answer Basin SQL");
      } else {
        // --- Stage 3: import_run ---
        const importOk = await runStage("import_run", async (checks) => {
          const args = [
            ...spec.cli.run(normalizedRange),
            "--name",
            activeInstance,
            "--account-id",
            config.accountId,
            "--project",
            config.project,
            "--wait",
            "--yes",
            "--json",
            ...cliTarget.extraArgs,
          ];
          const res = await deps.cli(args, {
            cwd: config.repoRoot,
            env: importCliEnv,
            timeoutMs: config.importTimeoutMs,
          });
          const parsed = parseJsonObject(res.stdout);
          const importOk = res.code === 0 && parsed?.ok !== false;
          checks.push({
            name: "import_cli_exit_zero",
            ok: importOk,
            detail: `exit=${res.code}, ok=${String(parsed?.ok ?? res.code === 0)}`,
          });
          if (importOk) {
            return { range_from: normalizedRange.from, range_to: normalizedRange.to };
          }
          // Public output: only recognized failure fields and stderr step markers. The CLI's own
          // text can carry vendor response detail, so none of it is copied.
          const cliFailure = summarizeCliFailureJson(res.stdout) ?? null;
          const stderrContext = summarizeCliStderr(res.stderr);
          say(
            `import_run failure: ${JSON.stringify(cliFailure)}; stderr steps: ${stderrContext.join(" > ") || "none"}`,
          );
          return {
            range_from: normalizedRange.from,
            range_to: normalizedRange.to,
            cli_failure: cliFailure,
            stderr_context: stderrContext,
          };
        });

        if (!importOk) {
          skipRemaining("verify_rows", "skipped because import_run failed");
        } else {
          // --- Stage 4: verify_rows ---
          const ROW_QUERY_LIMIT = 10_000;
          const eventCols = [...TABLES.events.fields.map((f) => f.name), "__ingest_ts"];
          const edgeCols = [...TABLES.identity_edges.fields.map((f) => f.name), "__ingest_ts"];
          const windowStart = `${addDaysUtc(normalizedRange.from, -1)}T00:00:00Z`;
          const windowEnd = `${addDaysUtc(normalizedRange.to, 2)}T00:00:00Z`;

          // Imported rows only (#282): `hapsu init` also writes one event over another protocol and
          // one PostHog `$identify` with its edge to this project, on the run day.
          // Profiles the seed slice expects, set by verify_rows; the rerun must fetch at least these.
          let expectedProfileCount: number | null = null;
          const importedRowsWhere =
            `WHERE __ingest_ts >= TIMESTAMP ${sqlString(windowStart)} ` +
            `AND __ingest_ts < TIMESTAMP ${sqlString(windowEnd)} ` +
            `AND project_id = ${sqlString(config.project)} ` +
            `AND source_protocol = ${sqlString(spec.protocol)}`;

          await runStage("verify_rows", async (checks) => {
            const evRes = await callMcpTool(deps.fetch, activeMcpUrl, activeMcpToken, "run_sql", {
              sql:
                `SELECT ${eventCols.join(", ")} FROM hapsu.events ${importedRowsWhere} ` +
                `ORDER BY event_id LIMIT ${ROW_QUERY_LIMIT}`,
            });
            const edRes = await callMcpTool(deps.fetch, activeMcpUrl, activeMcpToken, "run_sql", {
              sql:
                `SELECT ${edgeCols.join(", ")} FROM hapsu.identity_edges ${importedRowsWhere} ` +
                `LIMIT ${ROW_QUERY_LIMIT}`,
            });

            const queryOk =
              evRes.status === 200 &&
              evRes.envelope?.ok === true &&
              edRes.status === 200 &&
              edRes.envelope?.ok === true;
            checks.push({
              name: "basin_sql_queries_ok",
              ok: queryOk,
              detail: `events_http=${evRes.status}, edges_http=${edRes.status}`,
            });
            if (!queryOk) return undefined;

            const rawEvRows = evRes.envelope?.rows ?? [];
            const rawEdRows = edRes.envelope?.rows ?? [];
            checks.push({
              name: "rows_not_truncated",
              ok: rawEvRows.length < ROW_QUERY_LIMIT && rawEdRows.length < ROW_QUERY_LIMIT,
              detail: `events=${rawEvRows.length}/${ROW_QUERY_LIMIT}, edges=${rawEdRows.length}/${ROW_QUERY_LIMIT}`,
            });

            const events = rawEvRows.map((row) =>
              mapSqlRowToTableRow<EventsRow>(
                evRes.envelope?.columns ?? eventCols,
                row,
                TABLES.events,
              ),
            );
            const identityEdges = (edRes.envelope?.rows ?? []).map((row) =>
              mapSqlRowToTableRow<IdentityEdgesRow>(
                edRes.envelope?.columns ?? edgeCols,
                row,
                TABLES.identity_edges,
              ),
            );

            // Require __ingest_ts present on every queried row (brief §6.9).
            const missingIngestTs = events.filter((e) => typeof e.__ingest_ts !== "string");
            checks.push({
              name: "all_rows_have_ingest_ts",
              ok: missingIngestTs.length === 0,
              detail:
                missingIngestTs.length === 0
                  ? `${events.length} rows`
                  : `${missingIngestTs.length} row(s) missing __ingest_ts`,
            });

            // A profile snapshot lands on the run's last day as `identify` rows; check it apart
            // from the event slice, which must still match exactly.
            const snapshotDay = normalizedRange.to;
            const profileSpec = spec.profiles;
            const snapshotRows = profileSpec
              ? events.filter((e) => profileSpec.isSnapshotRow(e, snapshotDay))
              : [];
            const eventRows = profileSpec
              ? events.filter((e) => !profileSpec.isSnapshotRow(e, snapshotDay))
              : events;

            const marker = findSeedMarker(eventRows);
            checks.push({
              name: "seed_marker_present",
              ok:
                marker !== null &&
                spec.supportedGeneratorVersions.includes(marker.generatorVersion),
              detail: marker
                ? `${marker.generatorVersion}/${marker.day}`
                : `missing (${events.length} event(s) queried)`,
            });
            if (!marker || !spec.supportedGeneratorVersions.includes(marker.generatorVersion)) {
              return { events_queried: events.length, edges_queried: identityEdges.length };
            }

            const expected = spec.computeExpectedSlice({
              generatorVersion: marker.generatorVersion,
              seed: marker.seed,
              day: marker.day,
            });
            const verification = verifyImportedRowsAgainstSlice({
              spec,
              expected,
              events: eventRows,
              identityEdges,
              rejectedCount: 0,
              check: "check_b",
            });

            let profileMetrics: Record<string, unknown> = {};
            if (profileSpec) {
              const expectedProfiles = profileSpec.computeExpectedProfiles({
                generatorVersion: marker.generatorVersion,
                seed: marker.seed,
                day: marker.day,
              });
              const profileReport = await runProfileSnapshotCheck({
                spec,
                rows: snapshotRows,
                snapshotDay,
                expected: expectedProfiles.profiles,
              });
              checks.push({
                name: "profile_snapshot_valid",
                ok: profileReport.verdict === "PASS",
                detail:
                  profileReport.verdict === "PASS"
                    ? `expected=${profileReport.expectedProfileCount}, snapshot_rows=${profileReport.snapshotRowCount}, other_profiles=${profileReport.extraProfileCount}`
                    : profileReport.failures
                        .map((f) => `${f.check}: ${f.detail}`)
                        .slice(0, 3)
                        .join(" | "),
              });
              expectedProfileCount = profileReport.expectedProfileCount;
              profileMetrics = {
                snapshot_day: snapshotDay,
                expected_profiles: profileReport.expectedProfileCount,
                snapshot_rows: profileReport.snapshotRowCount,
                missing_profiles: profileReport.missingDistinctIds.length,
                other_profiles: profileReport.extraProfileCount,
              };
            }

            checks.push({
              name: "exact_event_id_set",
              ok:
                verification.missingEventIds.length === 0 &&
                verification.extraEventIds.length === 0 &&
                !verification.failures.some((f) => f.check === "duplicate_event_ids"),
              detail: `expected=${verification.expectedEventCount}, imported=${verification.importedEventCount}, missing=${verification.missingEventIds.length}, extra=${verification.extraEventIds.length}`,
            });

            const timeFailures = verification.failures.filter((f) => f.check === "check_times");
            checks.push({
              name: "time_columns_valid",
              ok: timeFailures.length === 0,
              detail:
                timeFailures.length === 0
                  ? "0 violations"
                  : timeFailures
                      .map((f) => f.detail)
                      .slice(0, 3)
                      .join(" | "),
            });

            const kindFailures = verification.failures.filter(
              (f) => f.check === "distinct_id_kind",
            );
            if (expected.expectedIdentities) {
              checks.push({
                name: "distinct_id_kind_valid",
                ok: kindFailures.length === 0,
                detail:
                  kindFailures.length === 0
                    ? Object.entries(verification.distinctIdKinds ?? {})
                        .map(([label, kind]) => `${label}=${kind}`)
                        .join(", ")
                    : kindFailures
                        .map((f) => f.detail)
                        .slice(0, 3)
                        .join(" | "),
              });
            }

            // Stored edges after the stager's per-day deduplication, as an exact multiset (#282).
            let storedEdgeMetrics: Record<string, unknown> = {};
            if (expected.expectedStoredEdges) {
              const edgeKey = (from: unknown, to: unknown, type: unknown) =>
                JSON.stringify([from, to, type]);
              const want = expected.expectedStoredEdges
                .map((e) => edgeKey(e.fromId, e.toId, e.edgeType))
                .sort();
              const got = identityEdges.map((e) => edgeKey(e.from_id, e.to_id, e.edge_type)).sort();
              const exact = want.length === got.length && want.every((k, i) => k === got[i]);
              const duplicatePairs = got.length - new Set(got).size;
              checks.push({
                name: "stored_identity_edges_exact",
                ok: exact,
                detail: `expected=${want.length}, stored=${got.length}, duplicate_pairs=${duplicatePairs}`,
              });
              storedEdgeMetrics = { expected_stored_edges: want.length };
            }

            const otherFailures = verification.failures.filter(
              (f) =>
                f.check !== "missing_event_ids" &&
                f.check !== "extra_event_ids" &&
                f.check !== "duplicate_event_ids" &&
                f.check !== "check_times" &&
                f.check !== "distinct_id_kind",
            );
            checks.push({
              name: "edges_and_call_facts_valid",
              ok: otherFailures.length === 0,
              detail:
                otherFailures.length === 0
                  ? `edges=${identityEdges.length}`
                  : otherFailures
                      .map((f) => `${f.check}: ${f.detail}`)
                      .slice(0, 3)
                      .join(" | "),
            });

            return {
              expected_events: verification.expectedEventCount,
              imported_events: verification.importedEventCount,
              imported_edges: verification.importedEdgeCount,
              missing_event_ids: verification.missingEventIds.length,
              extra_event_ids: verification.extraEventIds.length,
              ...storedEdgeMetrics,
              ...(verification.distinctIdKinds
                ? { distinct_id_kinds: verification.distinctIdKinds }
                : {}),
              ...profileMetrics,
            };
          });

          // --- Stage 5: import_verify ---
          await runStage("import_verify", async (checks) => {
            const args = [
              ...spec.cli.verify(),
              "--name",
              activeInstance,
              "--account-id",
              config.accountId,
              "--project",
              config.project,
              "--wait",
              "--yes",
              "--json",
              ...cliTarget.extraArgs,
            ];
            const res = await deps.cli(args, {
              cwd: config.repoRoot,
              env: importCliEnv,
              timeoutMs: config.importTimeoutMs,
            });
            const parsed = parseJsonObject(res.stdout);
            const verifyObj =
              parsed?.verify && typeof parsed.verify === "object"
                ? (parsed.verify as Record<string, unknown>)
                : null;
            const verifyOk = res.code === 0 && parsed?.ok !== false && verifyObj?.ok !== false;
            checks.push({
              name: "import_verify_ok",
              ok: verifyOk,
              detail: `exit=${res.code}, ok=${String(parsed?.ok ?? res.code === 0)}`,
            });
            return undefined;
          });

          // --- Stage 6: import_rerun ---
          await runStage("import_rerun", async (checks) => {
            // Imported rows only, as in verify_rows (#282).
            const countEventsSql = `SELECT COUNT(*) AS n FROM hapsu.events ${importedRowsWhere}`;
            const countEdgesSql = `SELECT COUNT(*) AS n FROM hapsu.identity_edges ${importedRowsWhere}`;

            const readCounts = async () => {
              const [ev, ed] = await Promise.all([
                callMcpTool(deps.fetch, activeMcpUrl, activeMcpToken, "run_sql", {
                  sql: countEventsSql,
                }),
                callMcpTool(deps.fetch, activeMcpUrl, activeMcpToken, "run_sql", {
                  sql: countEdgesSql,
                }),
              ]);
              const evCount =
                ev.status === 200 && ev.envelope?.ok ? toNumber(ev.envelope.rows?.[0]?.[0]) : null;
              const edCount =
                ed.status === 200 && ed.envelope?.ok ? toNumber(ed.envelope.rows?.[0]?.[0]) : null;
              return { evCount, edCount, profileCount: await readProfileRows() };
            };

            // Profile snapshot rows on the run's snapshot day, picked by the spec as in verify_rows.
            const profileSpec = spec.profiles;
            const snapshotDay = normalizedRange.to;
            const profileCols = ["source_protocol", "event_name", "received_at", "__ingest_ts"];
            const readProfileRows = async (): Promise<number | null> => {
              if (!profileSpec) return null;
              const res = await callMcpTool(deps.fetch, activeMcpUrl, activeMcpToken, "run_sql", {
                sql:
                  `SELECT ${profileCols.join(", ")} FROM hapsu.events ${importedRowsWhere} ` +
                  `LIMIT ${ROW_QUERY_LIMIT}`,
              });
              if (res.status !== 200 || res.envelope?.ok !== true) return null;
              const rows = res.envelope.rows ?? [];
              if (rows.length >= ROW_QUERY_LIMIT) return null;
              return rows
                .map((row) =>
                  mapSqlRowToTableRow<EventsRow>(
                    res.envelope?.columns ?? profileCols,
                    row,
                    TABLES.events,
                  ),
                )
                .filter((row) => profileSpec.isSnapshotRow(row, snapshotDay)).length;
            };

            const before = await readCounts();
            checks.push({
              name: "pre_rerun_counts_queried",
              ok:
                before.evCount !== null &&
                before.edCount !== null &&
                (!profileSpec || before.profileCount !== null),
              detail: `events=${String(before.evCount)}, edges=${String(before.edCount)}${profileSpec ? `, profile_rows=${String(before.profileCount)}` : ""}`,
            });

            const args = [
              ...spec.cli.rerun(normalizedRange),
              "--name",
              activeInstance,
              "--account-id",
              config.accountId,
              "--project",
              config.project,
              "--wait",
              "--yes",
              "--json",
              ...cliTarget.extraArgs,
            ];
            const res = await deps.cli(args, {
              cwd: config.repoRoot,
              env: importCliEnv,
              timeoutMs: config.importTimeoutMs,
            });
            const parsed = parseJsonObject(res.stdout);
            checks.push({
              name: "import_rerun_exit_zero",
              ok: res.code === 0 && parsed?.ok !== false,
              detail: `exit=${res.code}, ok=${String(parsed?.ok ?? res.code === 0)}`,
            });

            const after = await readCounts();
            const addedEvents =
              before.evCount !== null && after.evCount !== null
                ? after.evCount - before.evCount
                : null;
            const addedEdges =
              before.edCount !== null && after.edCount !== null
                ? after.edCount - before.edCount
                : null;
            checks.push({
              name: "zero_physical_rows_added_events",
              ok: addedEvents === 0,
              detail: `before=${String(before.evCount)}, after=${String(after.evCount)}`,
            });
            checks.push({
              name: "zero_physical_rows_added_edges",
              ok: addedEdges === 0,
              detail: `before=${String(before.edCount)}, after=${String(after.edCount)}`,
            });

            // What the rerun's profile pass fetched and loaded; absent when it imported none.
            let profileMetrics: Record<string, unknown> = {};
            if (profileSpec) {
              const output =
                parsed?.output && typeof parsed.output === "object"
                  ? (parsed.output as Record<string, unknown>)
                  : null;
              const summary =
                output?.profiles && typeof output.profiles === "object"
                  ? (output.profiles as Record<string, unknown>)
                  : null;
              // `--no-watermark` with `--from` fetches every profile again (spec 6.9), so a missing
              // or zero fetch count means the profile pass did not run and the check would be vacuous.
              const fetched = summary ? toNumber(summary.fetched) : null;
              const loaded = summary ? toNumber(summary.rowsLoaded) : null;
              const minFetched = Math.max(1, expectedProfileCount ?? 1);
              const addedProfiles =
                before.profileCount !== null && after.profileCount !== null
                  ? after.profileCount - before.profileCount
                  : null;
              checks.push({
                name: "zero_physical_rows_added_profiles",
                ok: addedProfiles === 0 && fetched !== null && fetched >= minFetched,
                detail: `before=${String(before.profileCount)}, after=${String(after.profileCount)}, fetched=${String(fetched)} (expected >= ${minFetched}), rows_loaded=${String(loaded)}`,
              });
              profileMetrics = {
                profiles_fetched: fetched,
                profile_rows_loaded: loaded,
                profile_rows_before: before.profileCount,
                profile_rows_after: after.profileCount,
              };
            }

            const bucket = instanceNames(activeInstance).bucket;
            const listFn =
              deps.listStagingObjects ??
              ((b, prefix) =>
                defaultListStagingObjects(
                  deps.fetch,
                  config.accountId,
                  config.apiToken,
                  b,
                  prefix,
                ));
            const stagingObjects = await listFn(bucket, spec.stagingPrefix);
            checks.push({
              name: "zero_staging_objects_left",
              ok: stagingObjects.length === 0,
              detail:
                stagingObjects.length === 0
                  ? `0 objects under ${spec.stagingPrefix}`
                  : `${stagingObjects.length} object(s) left under ${spec.stagingPrefix}: ${stagingObjects.slice(0, 5).join(", ")}`,
            });

            return {
              events_before: before.evCount,
              events_after: after.evCount,
              edges_before: before.edCount,
              edges_after: after.edCount,
              ...profileMetrics,
              staging_objects_left: stagingObjects.length,
            };
          });
        }
      }
    }
  } finally {
    // --- Stage 7: cf_teardown (ALWAYS runs whenever an instance exists) ---
    if (instanceName) {
      const targetInstance = instanceName;
      await runStage("cf_teardown", async (checks) => {
        const teardownArgs = [
          "teardown",
          "--name",
          targetInstance,
          "--account-id",
          config.accountId,
          "--yes",
          "--json",
        ];
        let res = await deps.cli(teardownArgs, {
          cwd: config.repoRoot,
          env: cliEnv,
          timeoutMs: 300_000,
        });
        let parsed = parseJsonObject(res.stdout);
        if (res.code !== 0 && parsed === null) {
          await deps.sleep(3_000);
          res = await deps.cli(teardownArgs, {
            cwd: config.repoRoot,
            env: cliEnv,
            timeoutMs: 300_000,
          });
          parsed = parseJsonObject(res.stdout);
        }

        const reportedLeftovers = Array.isArray(parsed?.leftovers)
          ? parsed.leftovers.map((item) => redactor.scrubText(String(item)))
          : null;
        const cliClean =
          res.code === 0 &&
          parsed?.ok === true &&
          (!Array.isArray(parsed?.verificationErrors) || parsed.verificationErrors.length === 0) &&
          reportedLeftovers !== null &&
          reportedLeftovers.length === 0;

        let finalLeftovers: string[] = reportedLeftovers ?? [];
        let verifiedClean = cliClean;

        if (!cliClean && (reportedLeftovers === null || reportedLeftovers.length === 0)) {
          try {
            const listed = await listInstanceResources(
              deps.fetch,
              config.accountId,
              config.apiToken,
              targetInstance,
              deps.sleep,
              redactor,
            );
            const images = await listRegistryImages(
              deps.wrangler ??
                createNodeCliRunner(join(config.repoRoot, "node_modules/wrangler/bin/wrangler.js")),
              targetInstance,
              { cwd: config.repoRoot, env: cliEnv, timeoutMs: 120_000 },
            );
            finalLeftovers = [...listed, ...images].map((item) => redactor.scrubText(item));
            verifiedClean = finalLeftovers.length === 0;
          } catch {
            verifiedClean = false;
          }
        }

        leftovers = finalLeftovers;
        checks.push({
          name: "cf_teardown_clean",
          ok: verifiedClean,
          detail: verifiedClean
            ? "leftovers=0"
            : `exit=${res.code}, leftovers=${finalLeftovers.length}`,
        });

        if (config.statePath) {
          if (verifiedClean) {
            deps.stateStore.remove(config.statePath);
          } else {
            persistState({
              instance: targetInstance,
              run_id: runId,
              created_at: startedAt.toISOString(),
            });
          }
        }
        return { instance: targetInstance, leftovers_count: finalLeftovers.length };
      });
    } else {
      stages.push(
        skippedImportStage("cf_teardown", IMPORT_STAGE_LABELS.cf_teardown, "no instance created"),
      );
    }
  }

  const byId = new Map<ImportStageId, ImportStageResult>(stages.map((s) => [s.id, s]));
  const failedStages: ImportStageId[] = [];
  const skippedStages: ImportStageId[] = [];
  for (const id of IMPORT_REQUIRED_STAGES) {
    const s = byId.get(id);
    if (!s || s.status === "skip") skippedStages.push(id);
    else if (s.status === "fail") failedStages.push(id);
  }
  const teardownStage = byId.get("cf_teardown");
  const teardownOk = instanceName
    ? teardownStage?.status === "pass" && leftovers.length === 0
    : leftovers.length === 0 && teardownStage?.status !== "fail";
  const ok = failedStages.length === 0 && skippedStages.length === 0 && teardownOk;
  const verdict = classifyCheckDVerdict({
    ok,
    failedStages,
    seedAgeOk: pre.ok,
    seedAgeDetail: pre.detail,
  });
  const suspected = verdict === BLOCKED_STALE_SEED_SUSPECTED;

  return finalizeReport({
    verdict,
    ok,
    detail: ok
      ? `PASS: Check D (${spec.service}, ${normalizedRange.from}..${normalizedRange.to}) completed with 0 leftovers. ${pre.detail}`
      : suspected
        ? `BLOCKED_STALE_SEED_SUSPECTED: Check D failed on seed day ${normalizedRange.from} while seed-age said fresh. ${pre.detail}`
        : `FAIL: Check D failed stages=[${failedStages.join(", ")}] skipped=[${skippedStages.join(", ")}] leftovers=${leftovers.length}`,
    dayRange: normalizedRange,
    approvalCeilingUsd,
    instance: instanceName,
    failedStages,
    skippedStages,
    teardownOk,
    leftovers,
    stages,
  });
}

export function formatImportSummaryMarkdown(report: ImportE2eReport): string {
  const lines: string[] = [
    `## Hapsu Import Verification (Check D — \`${report.service}\`): **${report.verdict}**`,
    "",
    `- **Run ID:** \`${report.run_id}\``,
    `- **Day Range:** ${report.day_range ? `\`${report.day_range.from}..${report.day_range.to}\`` : "_none_"}`,
    `- **Instance:** ${report.instance ? `\`${report.instance}\`` : "_none_"}`,
    `- **Runtime:** ${report.measured_runtime_seconds.toFixed(1)}s`,
    `- **Approval Ceiling:** ${report.approval_ceiling_usd !== null ? `$${report.approval_ceiling_usd}/run` : "_unapproved_"}`,
    `- **Modeled Usage Cost (approximate, not an invoice bound):** ${report.estimated_cost_usd !== null ? `$${report.estimated_cost_usd.toFixed(4)}` : "_unknown_"} — ${report.estimated_cost_basis}`,
    `- **Detail:** ${report.detail}`,
    "",
  ];
  if (report.stages.length > 0) {
    lines.push("| Stage | Status | Duration | Checks |", "|---|---|---:|---|");
    for (const s of report.stages) {
      const passed = s.checks.filter((c) => c.ok).length;
      const col =
        s.checks.length > 0 ? `${passed}/${s.checks.length}` : (s.error?.slice(0, 80) ?? "-");
      lines.push(
        `| \`${s.id}\` (${s.label}) | **${s.status.toUpperCase()}** | ${(s.duration_ms / 1000).toFixed(1)}s | ${col} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
