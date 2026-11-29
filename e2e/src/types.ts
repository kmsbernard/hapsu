/**
 * Report schema, stage IDs, verdict evaluation, and Markdown summary formatting for the
 * nightly staging E2E run.
 */

export const REQUIRED_STAGES = [
  "cf_init",
  "ingest",
  "wait_visibility",
  "mcp_checks",
  "cleanup_ttl",
  "cleanup_gdpr",
  "cf_teardown",
] as const;

export type StageId = (typeof REQUIRED_STAGES)[number];
export type StageStatus = "pass" | "fail" | "skip";
export type Verdict = "PASS" | "FAIL";

export interface CheckRecord {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface StageResult {
  readonly id: StageId;
  readonly label: string;
  readonly status: StageStatus;
  readonly duration_ms: number;
  readonly checks: readonly CheckRecord[];
  readonly metrics?: Readonly<Record<string, unknown>>;
  readonly error?: string;
}

export interface E2eReport {
  readonly schema_version: 1;
  readonly verdict: Verdict;
  readonly ok: boolean;
  readonly run_id: string;
  readonly started_at: string;
  readonly finished_at: string;
  readonly total_duration_ms: number;
  readonly instance: string | null;
  readonly project: string;
  readonly failed_stages: readonly StageId[];
  readonly skipped_stages: readonly StageId[];
  readonly teardown_ok: boolean;
  readonly leftovers: readonly string[];
  readonly stages: readonly StageResult[];
}

export interface InstanceStateFile {
  readonly instance: string;
  readonly project: string;
  readonly created_at: string;
  readonly urls?: {
    readonly ingest: string;
    readonly mcp: string;
  };
  readonly credentials?: {
    readonly write_key: string;
    readonly mcp_token: string;
  };
}

export interface VerdictEvaluation {
  readonly verdict: Verdict;
  readonly ok: boolean;
  readonly failed_stages: readonly StageId[];
  readonly skipped_stages: readonly StageId[];
  readonly teardown_ok: boolean;
}

/**
 * Computes the overall E2E verdict from stage results and teardown leftovers.
 *
 * PASS requires every required stage to be present with status "pass", teardown to succeed,
 * and zero leftovers remaining in the Cloudflare account.
 */
export function evaluateVerdict(
  stages: readonly StageResult[],
  leftovers: readonly string[],
  instanceCreated: boolean,
): VerdictEvaluation {
  const byId = new Map<StageId, StageResult>(stages.map((s) => [s.id, s]));
  const failed: StageId[] = [];
  const skipped: StageId[] = [];

  for (const id of REQUIRED_STAGES) {
    const stage = byId.get(id);
    if (!stage) {
      skipped.push(id);
    } else if (stage.status === "fail") {
      failed.push(id);
    } else if (stage.status === "skip") {
      skipped.push(id);
    }
  }

  const teardownStage = byId.get("cf_teardown");
  const teardownOk = instanceCreated
    ? teardownStage?.status === "pass" && leftovers.length === 0
    : leftovers.length === 0 && teardownStage?.status !== "fail";

  const ok = failed.length === 0 && skipped.length === 0 && teardownOk;
  return {
    verdict: ok ? "PASS" : "FAIL",
    ok,
    failed_stages: failed,
    skipped_stages: skipped,
    teardown_ok: teardownOk,
  };
}

/** Formats a concise GitHub-flavored Markdown summary from an already-redacted report. */
export function formatSummaryMarkdown(report: E2eReport): string {
  const lines: string[] = [
    `## Hapsu Nightly Staging E2E: **${report.verdict}**`,
    "",
    `- **Run ID:** \`${report.run_id}\``,
    `- **Instance:** ${report.instance ? `\`${report.instance}\`` : "_none_"}`,
    `- **Duration:** ${(report.total_duration_ms / 1000).toFixed(1)}s`,
    `- **Teardown:** ${report.teardown_ok ? "clean (0 leftovers)" : `FAILED (${report.leftovers.length} leftover(s))`}`,
    "",
    "| Stage | Status | Duration | Checks |",
    "|---|---|---:|---|",
  ];

  for (const stage of report.stages) {
    const passed = stage.checks.filter((c) => c.ok).length;
    const checkCol =
      stage.checks.length > 0
        ? `${passed}/${stage.checks.length}`
        : stage.error
          ? stage.error.slice(0, 80)
          : "-";
    lines.push(
      `| \`${stage.id}\` (${stage.label}) | **${stage.status.toUpperCase()}** | ${(stage.duration_ms / 1000).toFixed(1)}s | ${checkCol} |`,
    );
  }

  if (report.leftovers.length > 0) {
    lines.push("", "### Leftover Resources", "");
    for (const item of report.leftovers) {
      lines.push(`- \`${item}\``);
    }
  }

  return `${lines.join("\n")}\n`;
}
