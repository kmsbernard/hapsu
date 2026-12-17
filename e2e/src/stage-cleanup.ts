import {
  findWorkflowStepOutput,
  parseWorkflowOutput,
  triggerWorkflow,
  waitWorkflowInstance,
} from "./clients.ts";
import type { E2eContext, InstanceInfo } from "./context.ts";
import { parseJsonObject } from "./stage-utils.ts";

export async function stageTtl(ctx: E2eContext): Promise<void> {
  const { config, deps, runId, redactor, say, runStage } = ctx;
  const active = ctx.info as InstanceInfo;
  await runStage("cleanup_ttl", "Trigger and verify TTL workflow", async (checks) => {
    const ttlWorkflow = `${active.instance}-jobs-ttl`;
    const wfInstanceId = `e2e-ttl-${runId}`;
    const createdId = await triggerWorkflow(
      deps.fetch,
      config.accountId,
      config.apiToken,
      ttlWorkflow,
      wfInstanceId,
      {},
      deps.sleep,
      redactor,
    );
    const inst = await waitWorkflowInstance(
      deps.fetch,
      config.accountId,
      config.apiToken,
      ttlWorkflow,
      createdId,
      {
        timeoutMs: config.workflowTimeoutMs,
        pollMs: config.workflowPollMs,
        now: deps.now,
        sleep: deps.sleep,
        redactor,
        log: say,
      },
    );
    const output = parseWorkflowOutput(inst.output) ?? findWorkflowStepOutput(inst, "ttl");
    const report = output?.report as
      | { ok?: unknown; tables?: { table?: string; status?: string }[] }
      | undefined;
    const tables = Array.isArray(report?.tables) ? report.tables : [];
    const tableStatuses = Object.fromEntries(
      tables.map((t) => [String(t.table ?? "unknown"), String(t.status ?? "unknown")]),
    );

    checks.push({
      name: "ttl_workflow_complete",
      ok: inst.status === "complete",
      detail: `status=${String(inst.status ?? "unknown")}`,
    });
    checks.push({
      name: "ttl_job_ok",
      ok: output?.exitCode === 0 && report?.ok === true,
      detail: `exitCode=${String(output?.exitCode ?? "missing")}, report.ok=${String(report?.ok ?? false)}`,
    });
    checks.push({
      name: "ttl_tables_noop",
      ok:
        tableStatuses["hapsu.events"] === "noop" &&
        tableStatuses["hapsu.identity_edges"] === "noop",
      detail: JSON.stringify(tableStatuses),
    });

    return {
      workflow: ttlWorkflow,
      workflow_instance_id: createdId,
      status: inst.status ?? "unknown",
      tables: tableStatuses,
    };
  });
}

export async function stageGdpr(ctx: E2eContext): Promise<void> {
  const { config, deps, runId, redactor, say, cliEnv, fixture, runStage } = ctx;
  const active = ctx.info as InstanceInfo;
  await runStage("cleanup_gdpr", "Queue GDPR deletion and verify workflow", async (checks) => {
    const queueRes = await deps.cli(
      [
        "queue-delete-user",
        "add",
        fixture.segUserId,
        "--project",
        active.project,
        "--bucket",
        active.instance,
        "--account-id",
        config.accountId,
        "--yes",
        "--json",
      ],
      { cwd: config.repoRoot, env: cliEnv, timeoutMs: 120_000 },
    );
    const queueJson = parseJsonObject(queueRes.stdout);
    checks.push({
      name: "queue_delete_user_ok",
      ok: queueRes.code === 0 && queueJson?.ok === true && queueJson?.status === "queued",
      detail: `exit=${queueRes.code}, status=${String(queueJson?.status ?? "unknown")}`,
    });
    if (queueRes.code !== 0 || queueJson?.ok !== true) {
      return { queued: false };
    }

    const gdprWorkflow = `${active.instance}-jobs-gdpr`;
    const wfInstanceId = `e2e-gdpr-${runId}`;
    const createdId = await triggerWorkflow(
      deps.fetch,
      config.accountId,
      config.apiToken,
      gdprWorkflow,
      wfInstanceId,
      {},
      deps.sleep,
      redactor,
    );
    const inst = await waitWorkflowInstance(
      deps.fetch,
      config.accountId,
      config.apiToken,
      gdprWorkflow,
      createdId,
      {
        timeoutMs: config.workflowTimeoutMs,
        pollMs: config.workflowPollMs,
        now: deps.now,
        sleep: deps.sleep,
        redactor,
        log: say,
      },
    );
    const output = parseWorkflowOutput(inst.output);
    const planStep = findWorkflowStepOutput(inst, "plan");
    const planReport = planStep?.report as
      | { status?: string; requests?: number; unit_count?: number }
      | undefined;
    const finalizeReport = output?.finalize as
      | {
          ok?: unknown;
          status?: string;
          summary?: {
            requests?: number;
            units?: number;
            deferred_partitions?: number;
            carry_over?: boolean;
            compaction?: Record<string, { restored?: boolean }>;
          };
        }
      | undefined;
    const summary = finalizeReport?.summary;
    const compactionEntries = summary?.compaction ? Object.entries(summary.compaction) : [];
    const compactionRestored =
      compactionEntries.length > 0 && compactionEntries.every(([, rec]) => rec?.restored === true);

    const plannedRequests = planReport?.requests ?? summary?.requests;
    const plannedUnits = typeof output?.units === "number" ? output.units : planReport?.unit_count;

    checks.push({
      name: "gdpr_workflow_complete",
      ok: inst.status === "complete",
      detail: `status=${String(inst.status ?? "unknown")}`,
    });
    checks.push({
      name: "gdpr_plan_read_queue",
      ok: plannedRequests === 1 && (planReport ? planReport.status === "planned" : true),
      detail: `requests=${String(plannedRequests ?? "missing")}, plan_status=${String(planReport?.status ?? "n/a")}`,
    });
    checks.push({
      name: "gdpr_zero_closed_units_finalized",
      ok:
        output?.status === "finalized" &&
        plannedUnits === 0 &&
        finalizeReport?.ok === true &&
        finalizeReport?.status === "finalized",
      detail: `output.status=${String(output?.status ?? "missing")}, units=${String(plannedUnits ?? "missing")}`,
    });
    checks.push({
      name: "gdpr_compaction_restored",
      ok: compactionRestored,
      detail: `tables=${compactionEntries.length}`,
    });

    // Confirm queue was drained and no open batch remains.
    const listRes = await deps.cli(
      [
        "queue-delete-user",
        "list",
        "--bucket",
        active.instance,
        "--account-id",
        config.accountId,
        "--json",
      ],
      { cwd: config.repoRoot, env: cliEnv, timeoutMs: 120_000 },
    );
    const listJson = parseJsonObject(listRes.stdout);
    const remaining = Array.isArray(listJson?.requests) ? listJson.requests.length : -1;
    checks.push({
      name: "gdpr_queue_drained",
      ok: listRes.code === 0 && remaining === 0 && listJson?.open_batch === null,
      detail: `remaining=${remaining}, open_batch=${String(listJson?.open_batch ?? "null")}`,
    });

    return {
      workflow: gdprWorkflow,
      workflow_instance_id: createdId,
      status: inst.status ?? "unknown",
      batch_id: typeof output?.batchId === "string" ? output.batchId : undefined,
      requests_claimed: plannedRequests ?? null,
      units: plannedUnits ?? null,
      deferred_partitions: summary?.deferred_partitions ?? null,
      carry_over: summary?.carry_over ?? null,
    };
  });
}
