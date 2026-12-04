import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  type ImportParams,
  importFinalizeCommand,
  importLoadCommand,
  importPlanCommand,
  parseImportPlan,
  validateImportParams,
} from "../src/import-workflow.ts";
import { attachFake, FakeContainer } from "./helpers.ts";

function impReport(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ job: "import", ...fields })}\n`;
}

let logs: MockInstance<typeof console.log>;
beforeEach(() => {
  logs = vi.spyOn(console, "log");
});
afterEach(() => {
  logs.mockRestore();
});
const logged = () => logs.mock.calls.map((call) => call.join(" ")).join("\n");

async function startImport(id: string, fake: FakeContainer, params: ImportParams) {
  await attachFake(id, fake, env.IMPORT_CONTAINER);
  const instance = await introspectWorkflowInstance(env.IMPORT_WORKFLOW, id);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
  });
  await env.IMPORT_WORKFLOW.create({ id, params });
  return instance;
}

describe("ImportWorkflow param & command builders", () => {
  it("validates params and rejects invalid runId, unknown keys, or bad retentionDays", () => {
    const ts = new Date("2026-06-15T12:00:00Z");
    const ok = validateImportParams({ runId: "run_2026-06-15.1", retentionDays: 90 }, ts);
    expect(ok).toEqual({
      runId: "run_2026-06-15.1",
      retentionDays: 90,
      now: "2026-06-15T12:00:00.000Z",
      keepChunks: false,
      dryRun: false,
    });
    expect(importPlanCommand(ok, "wf-1")).toEqual({
      job: "import",
      args: [
        "plan",
        "--run-id",
        "run_2026-06-15.1",
        "--owner",
        "wf-1",
        "--now",
        "2026-06-15T12:00:00.000Z",
        "--retention-days",
        "90",
        "--keep-lease-on-noop",
      ],
    });
    expect(importPlanCommand({ ...ok, keepChunks: true }, "wf-1").args).not.toContain(
      "--keep-lease-on-noop",
    );
    expect(importPlanCommand({ ...ok, dryRun: true }, "wf-1").args).not.toContain(
      "--keep-lease-on-noop",
    );
    expect(importLoadCommand({ ...ok, keepChunks: true }, "2026-06-10", "wf-1").args).toContain(
      "--keep-chunks",
    );
    expect(importFinalizeCommand({ ...ok, keepChunks: true }, "wf-1").args).toContain(
      "--keep-manifest",
    );

    for (const bad of [
      null,
      {},
      { runId: "../escape" },
      { runId: "ok", extra: 1 },
      { runId: "ok", retentionDays: 0 },
      { runId: "ok", now: "not-a-date" },
      { runId: "ok", keepChunks: "yes" },
      { runId: "ok", dryRun: 1 },
    ]) {
      expect(() => validateImportParams(bad, ts)).toThrow();
    }
  });

  it("validates parsed plan days", () => {
    expect(
      parseImportPlan({
        ok: true,
        status: "planned",
        run_id: "r1",
        days: ["2026-06-10", "2026-06-11"],
        pending_chunks: 3,
        skipped_chunks: 1,
      }),
    ).toEqual({
      status: "planned",
      runId: "r1",
      days: ["2026-06-10", "2026-06-11"],
      pendingChunks: 3,
      skippedChunks: 1,
    });
    expect(() =>
      parseImportPlan({ ok: true, status: "planned", run_id: "r1", days: ["not-a-day"] }),
    ).toThrow();
  });
});

describe("ImportWorkflow execution", () => {
  it("runs plan → 1 step per closed day → finalize → stop on IMPORT_CONTAINER", async () => {
    const fake = new FakeContainer([
      {
        exitCode: 0,
        stdout: impReport({
          action: "plan",
          ok: true,
          status: "planned",
          run_id: "run-1",
          days: ["2026-06-10", "2026-06-11"],
          pending_chunks: 3,
          skipped_chunks: 1,
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "load",
          ok: true,
          status: "loaded",
          day: "2026-06-10",
          rows: 100,
          skipped_chunks: 0,
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "load",
          ok: true,
          status: "loaded",
          day: "2026-06-11",
          rows: 250,
          skipped_chunks: 1,
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "finalize",
          ok: true,
          status: "finalized",
          deleted_manifest: true,
          lease_released: true,
        }),
      },
    ]);

    const instance = await startImport("imp-ok-1", fake, {
      runId: "run-1",
      now: "2026-06-15T12:00:00Z",
    });
    await expect(instance.waitForStatus("complete")).resolves.not.toThrow();
    const output = await instance.getOutput();
    expect(output).toMatchObject({
      status: "loaded",
      runId: "run-1",
      daysLoaded: 2,
      rowsLoaded: 350,
      skippedChunks: 2,
    });
    expect(fake.jobs.map((j) => j.cmd.slice(1, 3))).toEqual([
      ["import", "plan"],
      ["import", "load"],
      ["import", "load"],
      ["import", "finalize"],
    ]);
    expect(fake.running).toBe(false);
  });

  it("finishes as noop and runs finalize to clean staged chunks unless keepChunks is set", async () => {
    const fake = new FakeContainer([
      {
        exitCode: 0,
        stdout: impReport({
          action: "plan",
          ok: true,
          status: "noop",
          run_id: "run-noop",
          days: [],
          pending_chunks: 0,
          skipped_chunks: 5,
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "finalize",
          ok: true,
          status: "finalized",
          deleted_staging_chunks: 5,
          deleted_manifest: true,
          lease_released: true,
        }),
      },
    ]);
    const instance = await startImport("imp-noop-1", fake, {
      runId: "run-noop",
      now: "2026-06-15T12:00:00Z",
    });
    await expect(instance.waitForStatus("complete")).resolves.not.toThrow();
    expect(await instance.getOutput()).toMatchObject({
      status: "noop",
      daysLoaded: 0,
      rowsLoaded: 0,
      skippedChunks: 5,
      finalize: { status: "finalized", deleted_manifest: true },
    });
    expect(fake.jobs.map((j) => j.cmd.slice(1, 3))).toEqual([
      ["import", "plan"],
      ["import", "finalize"],
    ]);
    expect(fake.running).toBe(false);

    // With keepChunks: true, skips finalize and finishes in 1 step.
    const fakeKeep = new FakeContainer([
      {
        exitCode: 0,
        stdout: impReport({
          action: "plan",
          ok: true,
          status: "noop",
          run_id: "run-noop-keep",
          days: [],
          pending_chunks: 0,
          skipped_chunks: 5,
        }),
      },
    ]);
    const instKeep = await startImport("imp-noop-keep", fakeKeep, {
      runId: "run-noop-keep",
      now: "2026-06-15T12:00:00Z",
      keepChunks: true,
    });
    await expect(instKeep.waitForStatus("complete")).resolves.not.toThrow();
    expect(fakeKeep.jobs).toHaveLength(1);
    expect(fakeKeep.running).toBe(false);
  });

  it("releases the shared lease via rollback when a day step fails terminally", async () => {
    const fake = new FakeContainer([
      {
        exitCode: 0,
        stdout: impReport({
          action: "plan",
          ok: true,
          status: "planned",
          run_id: "run-fail",
          days: ["2026-06-10"],
          pending_chunks: 1,
          skipped_chunks: 0,
        }),
      },
      {
        exitCode: 1,
        stdout: impReport({
          action: "load",
          ok: false,
          error: "ImportLoadError: corrupt chunk",
          error_code: "terminal",
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "release",
          ok: true,
          status: "released",
        }),
      },
    ]);
    const instance = await startImport("imp-fail-1", fake, {
      runId: "run-fail",
      now: "2026-06-15T12:00:00Z",
    });
    await expect(instance.waitForStatus("errored")).resolves.not.toThrow();
    expect(fake.jobs.map((j) => j.cmd.slice(1, 3))).toEqual([
      ["import", "plan"],
      ["import", "load"],
      ["import", "release"],
    ]);
    expect(logged()).toContain("jobs.import.lease_released");
    expect(fake.running).toBe(false);
  });

  it("retries a transient day failure with a fresh container and succeeds", async () => {
    const fake = new FakeContainer([
      {
        exitCode: 0,
        stdout: impReport({
          action: "plan",
          ok: true,
          status: "planned",
          run_id: "run-retry",
          days: ["2026-06-10"],
          pending_chunks: 1,
          skipped_chunks: 0,
        }),
      },
      {
        exitCode: 1,
        stdout: impReport({
          action: "load",
          ok: false,
          error: "503 transient",
          error_code: "transient",
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "load",
          ok: true,
          status: "loaded",
          day: "2026-06-10",
          rows: 50,
          skipped_chunks: 0,
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "finalize",
          ok: true,
          status: "finalized",
          deleted_manifest: true,
          lease_released: true,
        }),
      },
    ]);
    const instance = await startImport("imp-retry-1", fake, {
      runId: "run-retry",
      now: "2026-06-15T12:00:00Z",
    });
    await expect(instance.waitForStatus("complete")).resolves.not.toThrow();
    expect(await instance.getOutput()).toMatchObject({ status: "loaded", rowsLoaded: 50 });
    expect(fake.events.filter((e) => e === "start")).toHaveLength(2);
    expect(fake.running).toBe(false);
  });

  it("retries rollback lease release on a transient failure and stops the container", async () => {
    const fake = new FakeContainer([
      {
        exitCode: 0,
        stdout: impReport({
          action: "plan",
          ok: true,
          status: "planned",
          run_id: "run-rb-retry",
          days: ["2026-06-10"],
          pending_chunks: 1,
          skipped_chunks: 0,
        }),
      },
      {
        exitCode: 1,
        stdout: impReport({
          action: "load",
          ok: false,
          error: "ImportLoadError: corrupt chunk",
          error_code: "terminal",
        }),
      },
      {
        exitCode: 1,
        stdout: impReport({
          action: "release",
          ok: false,
          error: "503 R2 transient",
          error_code: "transient",
        }),
      },
      {
        exitCode: 0,
        stdout: impReport({
          action: "release",
          ok: true,
          status: "released",
        }),
      },
    ]);
    const instance = await startImport("imp-rb-retry-1", fake, {
      runId: "run-rb-retry",
      now: "2026-06-15T12:00:00Z",
    });
    await expect(instance.waitForStatus("errored")).resolves.not.toThrow();
    expect(fake.jobs.map((j) => j.cmd.slice(1, 3))).toEqual([
      ["import", "plan"],
      ["import", "load"],
      ["import", "release"],
      ["import", "release"],
    ]);
    expect(logged()).toContain("jobs.import.lease_released");
    expect(fake.running).toBe(false);
  });
});
