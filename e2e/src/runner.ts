/**
 * End-to-end staging runner for Hapsu (work plan D4, brief 6.6).
 *
 * Lifecycle:
 *   1. cf_init         — `hapsu init --label e2e --single-token --json`
 *   1b. mcp_token_rotate — `hapsu mcp-token rotate --name <instance> --yes`; the new token
 *                        gets 200 on tools/list, the old one 401, and every later stage uses
 *                        the new token
 *   2. ingest          — Segment `/v1/batch` + PostHog `/batch/` (tracks + identify)
 *   3. wait_visibility — Poll `run_sql` via deployed MCP Worker until rows land (~2 min)
 *   4. mcp_checks      — `get_schema`, `get_status`, `list_projects`, `run_sql` data check, `resolve_identity`,
 *                        and SQL guard rejection when `__ingest_ts` is omitted
 *   5. quota_keys      — `hapsu quota set --hourly <current + 1 GB>` on this run's own
 *                        instance, then `hapsu keys list` still has the key and one event is
 *                        still accepted (#332)
 *   6. cf_upgrade      — `hapsu upgrade --name <instance> --json` on this run's own instance
 *                        redeploys and verifies all three Workers; the MCP token and write key
 *                        still work afterwards (#372)
 *   7. cleanup_ttl     — Trigger `${instance}-jobs-ttl` and verify clean `noop` completion
 *   8. cleanup_gdpr    — `queue-delete-user` -> trigger `${instance}-jobs-gdpr` -> verify
 *                        plan read queue, 0 closed partitions, compaction restored, queue drained
 *   9. cf_teardown     — Always runs in `finally` whenever an instance name exists; confirms
 *                        0 leftovers
 */

import { createContext, type E2eConfig, type E2eDeps } from "./context.ts";
import { stageGdpr, stageTtl } from "./stage-cleanup.ts";
import { stageIngest } from "./stage-ingest.ts";
import { stageInit } from "./stage-init.ts";
import { stageMcp } from "./stage-mcp.ts";
import { stageMcpTokenRotate } from "./stage-mcp-token.ts";
import { stageQuota } from "./stage-quota.ts";
import { stageTeardown } from "./stage-teardown.ts";
import { stageUpgrade } from "./stage-upgrade.ts";
import { type E2eReport, evaluateVerdict } from "./types.ts";

export {
  defaultStateStore,
  defaultWriteReport,
  type E2eConfig,
  type E2eDeps,
  type StateStore,
} from "./context.ts";

export async function runE2e(config: E2eConfig, deps: E2eDeps): Promise<E2eReport> {
  const ctx = createContext(config, deps);
  try {
    if (
      (await stageInit(ctx)) &&
      (await stageMcpTokenRotate(ctx)) &&
      (await stageIngest(ctx)) &&
      (await stageMcp(ctx))
    ) {
      await stageQuota(ctx);
      await stageUpgrade(ctx);
      await stageTtl(ctx);
      await stageGdpr(ctx);
    }
  } finally {
    await stageTeardown(ctx);
  }

  const { startedAt, runId, redactor, stages, instanceName, leftovers } = ctx;
  const finishedAt = deps.now();
  const evaluation = evaluateVerdict(stages, leftovers, instanceName !== null);
  const rawReport: E2eReport = {
    schema_version: 1,
    verdict: evaluation.verdict,
    ok: evaluation.ok,
    run_id: runId,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    total_duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    instance: instanceName,
    project: config.project,
    failed_stages: evaluation.failed_stages,
    skipped_stages: evaluation.skipped_stages,
    teardown_ok: evaluation.teardown_ok,
    leftovers,
    stages,
  };

  const scrubbed = redactor.scrubValue(rawReport);
  if (config.reportPath) {
    deps.writeReport(config.reportPath, scrubbed);
  }
  return scrubbed;
}
