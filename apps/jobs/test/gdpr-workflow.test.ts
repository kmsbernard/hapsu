// spec: 6.7.requirements
import { introspectWorkflowInstance } from "cloudflare:test";
import { env, type WorkflowStep } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  GdprWorkflow,
  gdprParams,
  IMPORT_LEASE_WAIT_DELAY,
  isImportLeaseBusy,
  isStalePrepare,
  leaseOwner,
  MAX_IMPORT_LEASE_WAITS,
  MAX_STALE_ROUNDS,
  MAX_UNITS,
  readPlan,
  staleUnits,
  summarizeCommitForLog,
  summarizeFinalize,
  summarizePlan,
  summarizePlanForLog,
} from "../src/gdpr-workflow.ts";
import { ACCOUNT, attachFake, FakeContainer, type FakeExec, TOKEN } from "./helpers.ts";

const BATCH = "20261129T183700Z-a1b2c3";
const UNITS = ["events/2026-01-01", "events/2026-01-02", "identity_edges/2026-01-01"];
const TOMBSTONE = "hapsu:erased:0123456789abcdef";

/** A one-line JSON report as `hapsu-jobs gdpr <action>` prints it. */
function out(action: string, fields: Record<string, unknown>, exitCode = 0): FakeExec {
  const body = { job: "gdpr", action, ok: exitCode === 0, ...fields };
  return { exitCode, stdout: `${JSON.stringify(body)}\n` };
}
const failed = (action: string, error = "GdprError: boom") => out(action, { error }, 1);
/** A commit's StalePrepare as the job prints it: structured units, plus the message. */
const staleReport = (units: string[]) =>
  out(
    "commit",
    {
      status: "stale",
      stale_units: units,
      error: `StalePrepare: partitions changed since they were rewritten, run rewrite again: ${JSON.stringify(units)}`,
    },
    1,
  );

const COMPACTION_PAUSED = {
  events: {
    before: { state: "enabled", target_size_mb: "128", next_eligible_reason: null },
    paused: { state: "disabled", target_size_mb: null, next_eligible_reason: "disabled" },
    restored: false,
  },
};
const COMPACTION_RESTORED = {
  events: { ...COMPACTION_PAUSED.events, after: { state: "enabled" }, restored: true },
};

function finalReport(units: string[]) {
  const partitions = units
    .filter((u) => u.startsWith("events/"))
    .map((u) => ({ day: u.slice(7), rows_deleted: 3, files_rewritten: 1, bytes_read: 1000 }));
  return {
    batch_id: BATCH,
    requests: [
      { request_id: "req_01", anonymous_ids_deleted: 2, conflicts: [TOMBSTONE] },
      { request_id: "req_02", anonymous_ids_deleted: 0, conflicts: [] },
    ],
    conflicts: 1,
    tables: {
      events: {
        partitions_scanned: partitions.length,
        rows_deleted: 3 * partitions.length,
        rows_tombstoned: 0,
        files_rewritten: partitions.length,
        files_removed: partitions.length,
        bytes_read: 1000 * partitions.length,
        bytes_rewritten: 900 * partitions.length,
        partitions,
        commit: {
          snapshot_id: 42,
          commit_ms: 6670,
          attempts: 1,
          conflicts: [],
          snap_changed: true,
          commit_phase_ms: {
            data_file_ms: 5000,
            stage_ms: 70,
            producer_commit_ms: 900,
            transaction_commit_ms: 700,
          },
        },
      },
    },
    deferred: [{ table: "events", day: "2026-11-28", matched_rows: 4 }],
    carry_over: true,
    reingested_after_deletion: [],
    compaction: COMPACTION_RESTORED,
    peak_memory_mb: 812.5,
    units: units.length,
    duration_ms: 1234,
  };
}

interface Job {
  units?: string[];
  tables?: string[];
  status?: "planned" | "resumed" | "empty";
  /** Outputs for one command key ("plan", "rewrite events/2026-01-02", "commit events"), in order. */
  overrides?: Record<string, FakeExec[]>;
}

/** The command key of `gdpr <action> ...` arguments. */
function keyOf(args: string[]): string {
  const [, action = "", ...rest] = args;
  const flag = (name: string) => rest[rest.indexOf(name) + 1];
  if (action === "rewrite") return `rewrite ${flag("--unit")}`;
  if (action === "commit") return `commit ${flag("--table")}`;
  if (action === "plan" && rest.includes("--dry-run")) return "preview";
  return action;
}

/** The `--owner` a command carried, if any. */
function ownerOf(args: string[]): string | undefined {
  const at = args.indexOf("--owner");
  return at < 0 ? undefined : args[at + 1];
}

/** What the job says when another instance holds a live lease (`LeaseHeld`). */
const leaseBusy = (
  action: string,
  kind: "import" | "gdpr",
  owner = kind === "import" ? "imp-other" : "gdpr-other",
) =>
  out(
    action,
    {
      error_code: "lease_busy",
      status: "lease_refused",
      error: `LeaseHeld: another ${kind} run (${owner}) holds the lease; refusing to run beside it`,
      lease: {
        state: "held",
        kind,
        owner,
        generation: 3,
        batch_id: kind === "gdpr" ? BATCH : null,
        ttl_s: 900,
      },
    },
    1,
  );

/** What the job says when another instance holds or has taken the lease. */
const leaseLost = (action: string) =>
  out(
    action,
    {
      status: "lease_lost",
      error: "LeaseLost: run gdpr-x no longer holds the GDPR lease: gdpr-other took it",
      lease: { state: "held", owner: "gdpr-other", generation: 7, batch_id: BATCH },
    },
    1,
  );

/** Answers every gdpr command like the job would, unless `overrides` says otherwise. */
function gdprJob(job: Job = {}): FakeContainer {
  const units = job.units ?? UNITS;
  const tables = job.tables ?? ["events", "identity_edges"];
  return new FakeContainer([], (args) => {
    const key = keyOf(args);
    const scripted = job.overrides?.[key]?.shift();
    if (scripted) return scripted;
    const action = key === "preview" ? "preview" : (args[1] ?? "");
    switch (action) {
      case "preview":
        return out("plan", {
          dry_run: true,
          status: "would_plan",
          refused_by_lease: false,
          lease: { state: "none" },
          eligible_through_day: "2026-11-26",
          requests_to_claim: ["req_01", "req_02"],
          requests: 2,
          targets: 2,
          conflicts: 1,
          units,
          unit_count: units.length,
          tables,
          bytes_to_read: 5000,
          bytes_to_rewrite_at_most: 3000,
          deferred_partitions: [{ table: "events", day: "2026-11-28", candidate_files: 1 }],
        });
      case "plan":
        if (job.status === "empty") {
          return out("plan", { status: "empty", stale_requests_removed: 0, carry_over_waiting: 0 });
        }
        return out("plan", {
          status: job.status ?? "planned",
          batch_id: BATCH,
          phase: "planned",
          eligible_through_day: "2026-11-26",
          requests: 2,
          targets: 2,
          conflicts: 1,
          units,
          unit_count: units.length,
          tables,
        });
      case "pause":
        return out("pause", { status: "paused", batch_id: BATCH, compaction: COMPACTION_PAUSED });
      case "rewrite":
        return out("rewrite", {
          status: "prepared",
          batch_id: BATCH,
          unit: key.slice(8),
          rows_deleted: 3,
          rows_tombstoned: 0,
          bytes_read: 1000,
          bytes_written: 900,
        });
      case "commit":
        return out("commit", {
          status: "committed",
          batch_id: BATCH,
          snapshot_id: 42,
          attempts: 1,
        });
      case "finalize":
        return out("finalize", {
          status: "finalized",
          batch_id: BATCH,
          report: finalReport(units),
        });
      case "abort":
        return out("abort", {
          status: "aborted",
          batch_id: BATCH,
          orphans_removed: { events: 1 },
          compaction: COMPACTION_RESTORED,
        });
      case "release":
        return out("release", { status: "released" });
      case "status":
        return out("status", {
          open_batch: { batch_id: BATCH, phase: "paused", units: 3 },
          lease: { state: "held", owner: "gdpr-other", ttl_s: 900 },
          compaction: { events: { now: "disabled", assessment: "paused_by_running_batch" } },
          queue: { requests: 1, pending: 1 },
          carry_over: { ready: 0, waiting: 0 },
          batches_done: 4,
        });
      case "restore-compaction":
        return out("restore-compaction", {
          status: "restored",
          batch_id: BATCH,
          compaction: { events: { before: "enabled", after: "enabled", action: "restored" } },
        });
      default:
        return out(action, { error: `unknown action ${action}` }, 2);
    }
  });
}

/** Container lifecycle and job commands as keys: start, plan, pause, rewrite <unit>, ..., destroy. */
const trace = (fake: FakeContainer) =>
  fake.events.map((e) => (e.startsWith("exec ") ? keyOf(e.slice(5).split(" ")) : e));

const happyTrace = (units = UNITS) => [
  "start",
  "plan",
  "pause",
  ...units.map((u) => `rewrite ${u}`),
  "commit events",
  "commit identity_edges",
  "finalize",
  "destroy",
];

type IntrospectedInstance = Awaited<ReturnType<typeof introspectWorkflowInstance>>;
const activeInstances: IntrospectedInstance[] = [];

let logs: MockInstance<typeof console.log>;
beforeEach(() => {
  logs = vi.spyOn(console, "log");
});
afterEach(async () => {
  // Always abort/dispose any started instances here as well as via `await using`:
  // if a test times out mid-flight, its `await using` block never unwinds and the
  // Miniflare Workflow DO would otherwise keep emitting logs into the next test.
  try {
    await Promise.allSettled(activeInstances.splice(0).map((instance) => instance.dispose()));
  } finally {
    logs.mockRestore();
  }
});
const loggedLines = () => logs.mock.calls.map((call) => call.join(" "));
const logged = () => loggedLines().join("\n");
const loggedFor = (instanceId: string) =>
  loggedLines()
    .filter((line) => {
      try {
        const parsed = JSON.parse(line) as { instanceId?: unknown; args?: unknown };
        if (parsed.instanceId === instanceId) return true;
        if (Array.isArray(parsed.args)) {
          const ownerIdx = parsed.args.indexOf("--owner");
          if (ownerIdx >= 0 && parsed.args[ownerIdx + 1] === instanceId) return true;
        }
        return false;
      } catch {
        return false;
      }
    })
    .join("\n");

async function start(id: string, fake: FakeContainer, params: Record<string, unknown> = {}) {
  await attachFake(id, fake, env.GDPR_CONTAINER);
  const instance = await introspectWorkflowInstance(env.GDPR_WORKFLOW, id);
  activeInstances.push(instance);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    await m.disableSleeps();
  });
  await env.GDPR_WORKFLOW.create({ id, params });
  return instance;
}

describe("GdprWorkflow", () => {
  it("runs every unit in the job's order, finalizes, and stops the container", async () => {
    const fake = gdprJob();
    await using instance = await start("gdpr-ok", fake);
    await instance.waitForStatus("complete");

    expect(trace(fake)).toEqual(happyTrace());
    expect(fake.jobs.map((j) => j.cmd.slice(1))).toContainEqual([
      "gdpr",
      "rewrite",
      "--batch",
      BATCH,
      "--unit",
      "events/2026-01-02",
      "--owner",
      "gdpr-ok",
    ]);
    expect(fake.jobs.map((j) => j.cmd.slice(1))).toContainEqual([
      "gdpr",
      "commit",
      "--batch",
      BATCH,
      "--table",
      "identity_edges",
      "--owner",
      "gdpr-ok",
    ]);
    // Every unit runs under this instance's lease.
    expect(fake.jobs.map((j) => ownerOf(j.cmd))).toEqual(fake.jobs.map(() => "gdpr-ok"));
    expect(fake.running).toBe(false);
    // One container for the whole run: only the first command started it.
    expect(fake.starts).toHaveLength(1);

    for (const name of ["plan", "pause", ...UNITS.map((u) => `rewrite ${u}`), "finalize"]) {
      expect(await instance.waitForStepResult({ name })).toMatchObject({ exitCode: 0 });
    }
    const output = await instance.getOutput();
    expect(output).toMatchObject({
      action: "run",
      status: "finalized",
      batchId: BATCH,
      units: 3,
      finalize: {
        ok: true,
        status: "finalized",
        summary: {
          requests: 2,
          conflicts: 1,
          deferred_partitions: 1,
          carry_over: true,
          tables: { events: { rows_deleted: 6, commit: { snapshot_id: 42 } } },
          compaction: { events: { before: "enabled", after: "enabled", restored: true } },
        },
      },
    });
    expect(JSON.stringify(output)).not.toContain('partitions":[');
    expect(logged()).not.toContain("jobs.gdpr.aborted");
  });

  it("ends after the plan step when the queue is empty and nothing is carried over", async () => {
    const fake = gdprJob({ status: "empty" });
    await using instance = await start("gdpr-empty", fake);
    await instance.waitForStatus("complete");
    expect(trace(fake)).toEqual(["start", "plan", "destroy"]);
    expect(await instance.getOutput()).toEqual({ action: "run", status: "empty" });
  });

  it("resumes an open batch with the units plan still lists", async () => {
    const fake = gdprJob({ status: "resumed", units: ["identity_edges/2026-01-01"] });
    await using instance = await start("gdpr-resumed", fake);
    await instance.waitForStatus("complete");
    expect(trace(fake)).toEqual(happyTrace(["identity_edges/2026-01-01"]));
  });

  it("skips the commit of a table the batch does not have", async () => {
    const fake = gdprJob({ units: ["events/2026-01-01"], tables: ["events"] });
    await using instance = await start("gdpr-one-table", fake);
    await instance.waitForStatus("complete");
    expect(trace(fake)).toEqual([
      "start",
      "plan",
      "pause",
      "rewrite events/2026-01-01",
      "commit events",
      "finalize",
      "destroy",
    ]);
  });

  describe("compaction is restored on every failure after pause", () => {
    // [failing command, the commands that ran before it after plan]
    const points: [string, string[]][] = [
      ["pause", []],
      ["rewrite events/2026-01-02", ["pause", "rewrite events/2026-01-01"]],
      ["commit events", ["pause", ...UNITS.map((u) => `rewrite ${u}`)]],
      ["commit identity_edges", ["pause", ...UNITS.map((u) => `rewrite ${u}`), "commit events"]],
      [
        "finalize",
        ["pause", ...UNITS.map((u) => `rewrite ${u}`), "commit events", "commit identity_edges"],
      ],
    ];
    it.each(points)("%s fails: abort runs, then the container stops", async (point, before) => {
      const fake = gdprJob({ overrides: { [point]: [failed(point.split(" ")[0] ?? point)] } });
      const id = `gdpr-fail-${point.replace(/[^a-z0-9]+/g, "-")}`;
      await using instance = await start(id, fake);
      await instance.waitForStatus("errored");

      expect(trace(fake)).toEqual([
        "start",
        "plan",
        ...before,
        point, // once: the job's own failure is not retried
        "destroy", // the run's stop step
        "start", // the pause step's rollback, in a fresh container
        "abort",
        "destroy",
      ]);
      expect(fake.jobs.at(-1)?.cmd.slice(1)).toEqual([
        "gdpr",
        "abort",
        "--batch",
        BATCH,
        "--owner",
        id,
        "--rollback",
      ]);
      expect(fake.running).toBe(false);
      expect(loggedFor(id)).toContain('"event":"jobs.gdpr.aborted"');
      expect(logged()).toContain("GdprError: boom");
    });

    it("rewrite retries exhausted: abort runs too", async () => {
      const killed = { exitCode: 137, stderr: "Killed" };
      const fake = gdprJob({
        overrides: { "rewrite events/2026-01-01": [killed, killed, killed] },
      });
      await using instance = await start("gdpr-fail-retries", fake);
      await instance.waitForStatus("errored");
      const t = trace(fake);
      expect(t.filter((e) => e === "rewrite events/2026-01-01")).toHaveLength(3);
      expect(t.slice(-4)).toEqual(["destroy", "start", "abort", "destroy"]);
      expect(t).not.toContain("rewrite events/2026-01-02");
    });

    it("retries the abort until it restores compaction", async () => {
      const notRestored = out(
        "abort",
        { error: "GdprError: compaction was not restored: events: HTTP 503" },
        1,
      );
      const fake = gdprJob({
        overrides: { "rewrite events/2026-01-01": [failed("rewrite")], abort: [notRestored] },
      });
      await using instance = await start("gdpr-abort-retry", fake);
      await instance.waitForStatus("errored");
      const t = trace(fake);
      expect(t.filter((e) => e === "abort")).toHaveLength(2);
      expect(t.at(-1)).toBe("destroy");
      expect(fake.running).toBe(false);
      expect(logged()).toContain("jobs.gdpr.abort_failed");
      expect(logged()).toContain('"event":"jobs.gdpr.aborted"');
    });

    it("terminate --rollback restores compaction too", async () => {
      // The rewrite hangs; the operator terminates the instance with rollback.
      const fake = gdprJob({ overrides: { "rewrite events/2026-01-01": ["hang"] } });
      await using instance = await start("gdpr-terminate", fake);
      await vi.waitUntil(() => trace(fake).includes("rewrite events/2026-01-01"), {
        timeout: 5_000,
      });
      await (await env.GDPR_WORKFLOW.get("gdpr-terminate")).terminate({ rollback: true });
      await instance.waitForStatus("terminated");
      const t = trace(fake);
      expect(t.slice(-3)).toEqual(["start", "abort", "destroy"]);
      expect(fake.running).toBe(false);
    });
  });

  it("does not abort when plan fails (nothing was paused)", async () => {
    const fake = gdprJob({ overrides: { plan: [failed("plan", "QueueFormatError: bad")] } });
    await using instance = await start("gdpr-fail-plan", fake);
    await instance.waitForStatus("errored");
    expect(trace(fake)).toEqual(["start", "plan", "destroy"]);
  });

  it("does not retry a configuration error", async () => {
    const config = out("plan", { error: "config: HAPSU_CATALOG_URI is not set" }, 2);
    const fake = gdprJob({ overrides: { plan: [config] } });
    await using instance = await start("gdpr-config", fake);
    await instance.waitForStatus("errored");
    expect(trace(fake)).toEqual(["start", "plan", "destroy"]);
    expect(logged()).toContain("HAPSU_CATALOG_URI is not set");
  });

  it.each(["transient", "commit_unknown"])(
    "retries %s commit errors without rollback",
    async (errorCode) => {
      const fake = gdprJob({
        overrides: {
          "commit events": [out("commit", { error_code: errorCode, error: "retry later" }, 1)],
        },
      });
      await using instance = await start(`gdpr-structured-${errorCode.replaceAll("_", "-")}`, fake);
      await instance.waitForStatus("complete");
      expect(trace(fake).filter((s) => s === "commit events")).toHaveLength(2);
      expect(trace(fake)).not.toContain("abort");
    },
  );

  it("exhausted unknown commits accept the quarantined rollback without reporting aborted", async () => {
    const unknown = out("commit", { error_code: "commit_unknown", error: "catalog pending" }, 1);
    const fake = gdprJob({
      overrides: {
        "commit events": [unknown, unknown, unknown],
        abort: [out("abort", { status: "quarantined", error_code: "commit_unknown" })],
      },
    });
    await using instance = await start("gdpr-unknown-quarantined", fake);
    await instance.waitForStatus("errored");
    expect(trace(fake).filter((s) => s === "commit events")).toHaveLength(3);
    expect(trace(fake).filter((s) => s === "abort")).toHaveLength(1);
    expect(logged()).toContain("jobs.gdpr.commit_quarantined");
    expect(logged()).not.toContain("jobs.gdpr.aborted");
  });

  it("reserves the full stale-rewrite and import-lease-wait step budget", () => {
    expect(
      MAX_UNITS * (1 + MAX_STALE_ROUNDS) + 16 + 2 * MAX_IMPORT_LEASE_WAITS,
    ).toBeLessThanOrEqual(10_000);
    expect(MAX_UNITS).toBeGreaterThan(732);
  });

  it("retries a unit with no report in a fresh container and goes on", async () => {
    const fake = gdprJob({
      overrides: { "rewrite events/2026-01-02": [{ exitCode: 137, stderr: "Killed" }] },
    });
    await using instance = await start("gdpr-retry-unit", fake);
    await instance.waitForStatus("complete");
    const t = trace(fake);
    expect(t.slice(0, 7)).toEqual([
      "start",
      "plan",
      "pause",
      "rewrite events/2026-01-01",
      "rewrite events/2026-01-02",
      "destroy", // attempt 2 replaces the container
      "start",
    ]);
    expect(t.slice(7)).toEqual(happyTrace().slice(4));
    expect(await instance.waitForStepResult({ name: "rewrite events/2026-01-02" })).toMatchObject({
      attempt: 2,
    });
  });

  it("does not multiply a commit conflict the job already retried", async () => {
    const exhausted = failed(
      "commit",
      "GdprError: commit of events failed, 0 replacement files removed: CommitRetriesExhausted: commit still conflicting after 5 attempts",
    );
    const fake = gdprJob({ overrides: { "commit events": [exhausted] } });
    await using instance = await start("gdpr-conflict", fake);
    await instance.waitForStatus("errored");
    expect(trace(fake).filter((e) => e === "commit events")).toHaveLength(1);
    expect(trace(fake).slice(-3)).toEqual(["start", "abort", "destroy"]);
  });

  it("rewrites the units a commit reports as stale, then commits again", async () => {
    const stale = staleReport(["events/2026-01-02"]);
    const fake = gdprJob({ overrides: { "commit events": [stale] } });
    await using instance = await start("gdpr-stale", fake);
    await instance.waitForStatus("complete");
    expect(trace(fake)).toEqual([
      "start",
      "plan",
      "pause",
      ...UNITS.map((u) => `rewrite ${u}`),
      "commit events",
      "rewrite events/2026-01-02",
      "commit events",
      "commit identity_edges",
      "finalize",
      "destroy",
    ]);
    expect(
      await instance.waitForStepResult({ name: "rewrite events/2026-01-02 (stale 1)" }),
    ).toMatchObject({ exitCode: 0 });
    expect(await instance.waitForStepResult({ name: "commit events (stale 1)" })).toMatchObject({
      report: { ok: true, status: "committed" },
    });
  });

  it("reads the stale units from the structured field, never from the error text", async () => {
    // The text names a unit, but without `status: "stale"` and `stale_units` it is a plain
    // terminal failure: no rewrite is guessed from free text.
    const textOnly = failed(
      "commit",
      "StalePrepare: partitions changed since they were rewritten, run rewrite again: ['events/2026-01-02']",
    );
    const fake = gdprJob({ overrides: { "commit events": [textOnly] } });
    await using instance = await start("gdpr-stale-text", fake);
    await instance.waitForStatus("errored");
    const t = trace(fake);
    expect(t.filter((e) => e === "rewrite events/2026-01-02")).toHaveLength(1);
    expect(t.slice(-3)).toEqual(["start", "abort", "destroy"]);

    // The field decides even when the text names other units.
    const fieldOnly = out(
      "commit",
      {
        status: "stale",
        stale_units: ["events/2026-01-01"],
        error: "StalePrepare: see stale_units",
      },
      1,
    );
    const second = gdprJob({ overrides: { "commit events": [fieldOnly] } });
    await using other = await start("gdpr-stale-field", second);
    await other.waitForStatus("complete");
    expect(trace(second).filter((e) => e === "rewrite events/2026-01-01")).toHaveLength(2);
    expect(trace(second).filter((e) => e === "rewrite events/2026-01-02")).toHaveLength(1);
  });

  it("rejects malformed stale units without rewriting anything", async () => {
    const bad = out(
      "commit",
      { status: "stale", stale_units: ["events/../../x"], error: "StalePrepare" },
      1,
    );
    const fake = gdprJob({ overrides: { "commit events": [bad] } });
    await using instance = await start("gdpr-stale-bad", fake);
    await instance.waitForStatus("errored");
    expect(fake.jobs.some((j) => j.cmd.includes("events/../../x"))).toBe(false);
    expect(logged()).toContain("malformed stale_units");
  });

  it("gives up after the stale rounds and aborts", async () => {
    const stale = staleReport(["events/2026-01-01"]);
    const fake = gdprJob({ overrides: { "commit events": [stale, stale, stale, stale] } });
    await using instance = await start("gdpr-stale-exhausted", fake);
    await instance.waitForStatus("errored");
    const t = trace(fake);
    expect(t.filter((e) => e === "commit events")).toHaveLength(4);
    expect(t.slice(-3)).toEqual(["start", "abort", "destroy"]);
    expect(logged()).toContain("partitions still changing after 4 attempts");
  });

  it("handles a year of daily partitions over both tables within the step limits", async () => {
    const days = Array.from({ length: 366 }, (_, i) =>
      new Date(Date.UTC(2025, 10, 28) + i * 86_400_000).toISOString().slice(0, 10),
    );
    const units = [...days.map((d) => `events/${d}`), ...days.map((d) => `identity_edges/${d}`)];
    const fake = gdprJob({ units });
    await using instance = await start("gdpr-year", fake);
    await instance.waitForStatus("complete");

    expect(fake.jobs).toHaveLength(units.length + 5);
    const plan = await instance.waitForStepResult({ name: "plan" });
    // The unit list is the largest step output; it stays far below the 1 MiB step cap.
    expect(JSON.stringify(plan).length).toBeLessThan(64 * 1024);
    const finalize = await instance.waitForStepResult({ name: "finalize" });
    expect(JSON.stringify(finalize).length).toBeLessThan(4 * 1024);
    expect(JSON.stringify(finalize)).not.toContain("2026-01-01");
  }, 120_000);

  it("refuses a batch with more units than one instance may run, before pausing", async () => {
    const units = Array.from({ length: MAX_UNITS + 1 }, (_, i) => {
      const day = new Date(Date.UTC(2000, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
      return `events/${day}`;
    });
    const fake = gdprJob({ units });
    await using instance = await start("gdpr-too-many", fake);
    await instance.waitForStatus("errored");
    // Nothing paused, so no abort; the lease plan took is given back.
    expect(trace(fake)).toEqual(["start", "plan", "release", "destroy"]);
    expect(logged()).toContain(`more than one instance runs (${MAX_UNITS})`);

    // Persisted plan step output keeps `units` for later steps, while logs keep only counts
    // so every single log line stays far below 64 KiB (even for 8,001 units).
    const planStep = (await instance.waitForStepResult({ name: "plan" })) as {
      report: { units?: string[]; unit_count?: number };
    };
    expect(planStep.report.units).toHaveLength(MAX_UNITS + 1);
    const lines = logs.mock.calls.map((call) => call.join(" "));
    const encoder = new TextEncoder();
    for (const line of lines) {
      expect(encoder.encode(line).byteLength).toBeLessThan(4 * 1024);
    }
    const planLog = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .find((entry) => entry?.event === "jobs.step.ok" && entry?.step === "plan");
    expect(planLog?.report).toMatchObject({
      ok: true,
      status: "planned",
      batch_id: BATCH,
      eligible_through_day: "2026-11-26",
      requests: 2,
      targets: 2,
      conflicts: 1,
      unit_count: MAX_UNITS + 1,
      tables: ["events", "identity_edges"],
    });
    expect(planLog?.report).not.toHaveProperty("units");
    expect(planLog?.report).not.toHaveProperty("units_remaining");
  });

  it('{"action":"plan"} is a read-only preview: no lease, nothing claimed', async () => {
    const fake = gdprJob();
    await using instance = await start("gdpr-preview", fake, { action: "plan" });
    await instance.waitForStatus("complete");
    expect(trace(fake)).toEqual(["start", "preview", "destroy"]);
    expect(fake.jobs[0]?.cmd.slice(1)).toEqual(["gdpr", "plan", "--dry-run"]);
    const output = await instance.getOutput();
    expect(output).toMatchObject({
      action: "plan",
      status: "would_plan",
      report: {
        dry_run: true,
        requests: 2,
        targets: 2,
        unit_count: 3,
        units_remaining: 3,
        bytes_to_rewrite_at_most: 3000,
        deferred_partitions: [{ table: "events", day: "2026-11-28" }],
      },
    });
    // Request IDs it would claim stay out of step output, like everywhere else.
    expect(JSON.stringify(output)).not.toContain("req_01");
    expect(JSON.stringify(await instance.waitForStepResult({ name: "preview" }))).not.toContain(
      "req_01",
    );
  });

  it('{"action":"claim"} plans for real, then gives the lease back and stops', async () => {
    const fake = gdprJob();
    await using instance = await start("gdpr-claim", fake, { action: "claim" });
    await instance.waitForStatus("complete");
    expect(trace(fake)).toEqual(["start", "plan", "release", "destroy"]);
    expect(fake.jobs.map((j) => j.cmd.slice(1))).toEqual([
      ["gdpr", "plan", "--owner", "gdpr-claim"],
      ["gdpr", "release", "--owner", "gdpr-claim"],
    ]);
    expect(await instance.getOutput()).toEqual({
      action: "claim",
      status: "planned",
      batchId: BATCH,
      units: 3,
    });
  });

  it("status and restore-compaction are single steps", async () => {
    const fake = gdprJob();
    await using instance = await start("gdpr-status", fake, { action: "status" });
    await instance.waitForStatus("complete");
    expect(fake.jobs.map((j) => j.cmd.slice(1))).toEqual([["gdpr", "status"]]);
    expect(await instance.getOutput()).toMatchObject({
      action: "status",
      report: { lease: { owner: "gdpr-other" }, queue: { pending: 1 } },
    });

    const restore = gdprJob();
    await using healed = await start("gdpr-restore", restore, { action: "restore-compaction" });
    await healed.waitForStatus("complete");
    expect(restore.jobs.map((j) => j.cmd.slice(1))).toEqual([
      ["gdpr", "restore-compaction", "--owner", "gdpr-restore"],
    ]);
    expect(await healed.getOutput()).toMatchObject({
      action: "restore-compaction",
      status: "restored",
      report: { compaction: { events: { action: "restored" } } },
    });
  });

  it("a plan refused by another instance's lease ends the run before anything is touched", async () => {
    const refused = out(
      "plan",
      {
        status: "lease_refused",
        error:
          "LeaseHeld: another GDPR run (gdpr-other) holds the lease; refusing to run beside it",
        lease: { state: "held", owner: "gdpr-other" },
      },
      1,
    );
    const fake = gdprJob({ overrides: { plan: [refused] } });
    await using instance = await start("gdpr-refused", fake);
    await instance.waitForStatus("errored");
    expect(trace(fake)).toEqual(["start", "plan", "destroy"]); // once, no pause, no abort
    expect(logged()).toContain("holds the lease");
  });

  describe("bounded wait when an import holds the shared lease", () => {
    it("waits until the import releases the lease within the bound, then completes normally", async () => {
      const busy = leaseBusy("plan", "import", "imp-batch-1");
      const fake = gdprJob({ overrides: { plan: [busy, busy] } });
      await using instance = await start("gdpr-import-wait-ok", fake);
      await instance.waitForStatus("complete");

      expect(trace(fake)).toEqual([
        "start",
        "plan",
        "plan",
        "plan",
        "pause",
        ...UNITS.map((u) => `rewrite ${u}`),
        "commit events",
        "commit identity_edges",
        "finalize",
        "destroy",
      ]);
      expect(fake.starts).toHaveLength(1);
      expect(fake.running).toBe(false);
      expect(await instance.waitForStepResult({ name: "plan" })).toMatchObject({
        report: {
          ok: false,
          error_code: "lease_busy",
          status: "lease_refused",
          lease: { kind: "import", owner: "imp-batch-1" },
        },
      });
      expect(await instance.waitForStepResult({ name: "plan (wait 1)" })).toMatchObject({
        report: { ok: false, error_code: "lease_busy" },
      });
      expect(await instance.waitForStepResult({ name: "plan (wait 2)" })).toMatchObject({
        exitCode: 0,
        report: { ok: true, status: "planned", batch_id: BATCH },
      });
      expect(await instance.getOutput()).toMatchObject({
        action: "run",
        status: "finalized",
        batchId: BATCH,
      });
      expect(loggedFor("gdpr-import-wait-ok")).toContain('"event":"jobs.gdpr.import_lease_wait"');
      expect(loggedFor("gdpr-import-wait-ok")).not.toContain("jobs.gdpr.aborted");
      expect(logged()).not.toContain("jobs.gdpr.aborted");
    });

    // Drives MAX_IMPORT_LEASE_WAITS (30) durable plan + sleep steps (69 total steps)
    // through Miniflare; under parallel CI contention this can exceed the 5s default.
    it("succeeds if the import releases the lease on the final allowed retry", async () => {
      const busy = leaseBusy("plan", "import", "imp-slow");
      const fake = gdprJob({
        overrides: { plan: Array.from({ length: MAX_IMPORT_LEASE_WAITS }, () => busy) },
      });
      await using instance = await start("gdpr-import-wait-edge", fake);
      await instance.waitForStatus("complete");

      const t = trace(fake);
      expect(t.filter((e) => e === "plan")).toHaveLength(MAX_IMPORT_LEASE_WAITS + 1);
      expect(t.at(-1)).toBe("destroy");
      expect(await instance.getOutput()).toMatchObject({ status: "finalized", batchId: BATCH });
    }, 30_000);

    // Drives MAX_IMPORT_LEASE_WAITS (30) durable plan + sleep steps (62 total steps)
    // through Miniflare; in CI run 48286928281 parallel load pushed this past 5,000ms.
    it("fails cleanly after MAX_IMPORT_LEASE_WAITS without spinning or releasing an unowned lease", async () => {
      const busy = leaseBusy("plan", "import", "imp-stuck");
      const fake = gdprJob({
        overrides: { plan: Array.from({ length: MAX_IMPORT_LEASE_WAITS + 5 }, () => busy) },
      });
      await using instance = await start("gdpr-import-wait-exhausted", fake);
      await instance.waitForStatus("errored");

      const t = trace(fake);
      expect(t.filter((e) => e === "plan")).toHaveLength(MAX_IMPORT_LEASE_WAITS + 1);
      expect(t).not.toContain("pause");
      expect(t).not.toContain("release");
      expect(t).not.toContain("abort");
      expect(t.at(-1)).toBe("destroy");
      expect(fake.running).toBe(false);
      const instanceLogs = loggedFor("gdpr-import-wait-exhausted");
      expect(instanceLogs).toContain("[lease_busy]");
      expect(instanceLogs).toContain("another import run (imp-stuck) holds the lease");
      expect(instanceLogs).toContain(
        `(waited ${MAX_IMPORT_LEASE_WAITS} × ${IMPORT_LEASE_WAIT_DELAY})`,
      );
    }, 30_000);

    it("preserves immediate terminal failure for non-import lease conflicts (another GDPR run)", async () => {
      const gdprHeld = leaseBusy("plan", "gdpr", "gdpr-other");
      const fake = gdprJob({ overrides: { plan: [gdprHeld] } });
      await using instance = await start("gdpr-busy-gdpr", fake);
      await instance.waitForStatus("errored");

      expect(trace(fake)).toEqual(["start", "plan", "destroy"]);
      expect(loggedFor("gdpr-busy-gdpr")).toContain("[lease_busy]");
      expect(loggedFor("gdpr-busy-gdpr")).not.toContain("jobs.gdpr.import_lease_wait");
      expect(logged()).not.toContain("jobs.gdpr.import_lease_wait");
    });

    it("stops waiting immediately if a non-import lease replaces an import lease between retries", async () => {
      const fake = gdprJob({
        overrides: {
          plan: [leaseBusy("plan", "import", "imp-1"), leaseBusy("plan", "gdpr", "gdpr-other")],
        },
      });
      await using instance = await start("gdpr-import-then-gdpr", fake);
      await instance.waitForStatus("errored");

      expect(trace(fake)).toEqual(["start", "plan", "plan", "destroy"]);
      expect(logged()).toContain("another gdpr run (gdpr-other) holds the lease");
    });

    it("waits for an import lease during claim, then claims and releases cleanly", async () => {
      const fake = gdprJob({ overrides: { plan: [leaseBusy("plan", "import", "imp-1")] } });
      await using instance = await start("gdpr-claim-wait", fake, { action: "claim" });
      await instance.waitForStatus("complete");

      expect(trace(fake)).toEqual(["start", "plan", "plan", "release", "destroy"]);
      expect(await instance.getOutput()).toEqual({
        action: "claim",
        status: "planned",
        batchId: BATCH,
        units: 3,
      });
    });

    it("keeps manual abort and restore-compaction fail-fast even when an import holds the lease", async () => {
      const abortFake = gdprJob({
        overrides: { abort: [leaseBusy("abort", "import", "imp-1")] },
      });
      await using abortInst = await start("gdpr-abort-import-busy", abortFake, {
        action: "abort",
        batch: BATCH,
      });
      await abortInst.waitForStatus("errored");
      expect(trace(abortFake)).toEqual(["start", "abort", "destroy"]);

      const restoreFake = gdprJob({
        overrides: { "restore-compaction": [leaseBusy("restore-compaction", "import", "imp-1")] },
      });
      await using restoreInst = await start("gdpr-restore-import-busy", restoreFake, {
        action: "restore-compaction",
      });
      await restoreInst.waitForStatus("errored");
      expect(trace(restoreFake)).toEqual(["start", "restore-compaction", "destroy"]);
    });

    it("uses durable step.sleep with IMPORT_LEASE_WAIT_DELAY and replays cleanly after eviction mid-wait", async () => {
      const busy = leaseBusy("plan", "import", "imp-1");
      const fake = gdprJob({ overrides: { plan: [busy, busy] } });
      const id = "gdpr-import-sleep-replay";
      await attachFake(id, fake, env.GDPR_CONTAINER);
      const stored = new Map<string, unknown>();
      const sleeps: Array<{ name: string; duration: unknown }> = [];
      let evictAt: string | undefined = "plan (wait 1)";
      let dead = false;
      const step = {
        do: async (name: string, ...rest: unknown[]) => {
          if (dead) throw new Error("evicted");
          if (stored.has(name)) return stored.get(name);
          if (name === evictAt) {
            dead = true;
            throw new Error("evicted");
          }
          const callback = rest.find((r) => typeof r === "function") as (
            ctx: unknown,
          ) => Promise<unknown>;
          const result = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
          stored.set(name, result);
          return result;
        },
        sleep: async (name: string, duration: unknown) => {
          if (dead) throw new Error("evicted");
          if (stored.has(name)) return;
          sleeps.push({ name, duration });
          stored.set(name, true);
        },
      } as unknown as WorkflowStep;
      const event = {
        payload: {},
        timestamp: new Date("2026-11-29T18:40:00Z"),
        instanceId: id,
        workflowName: "hapsu-jobs-gdpr",
      };
      const workflow = { env } as unknown as GdprWorkflow;

      await expect(GdprWorkflow.prototype.run.call(workflow, event, step)).rejects.toThrow(
        "evicted",
      );
      expect(trace(fake)).toEqual(["start", "plan"]);
      expect(sleeps).toEqual([
        { name: "wait for import lease (1)", duration: IMPORT_LEASE_WAIT_DELAY },
      ]);

      dead = false;
      evictAt = undefined;
      fake.events.length = 0;
      const output = await GdprWorkflow.prototype.run.call(workflow, event, step);
      // Replayed "plan" and "wait for import lease (1)" without repeating them.
      expect(trace(fake)).toEqual([
        "plan",
        "plan",
        "pause",
        ...UNITS.map((u) => `rewrite ${u}`),
        "commit events",
        "commit identity_edges",
        "finalize",
        "destroy",
      ]);
      expect(sleeps).toEqual([
        { name: "wait for import lease (1)", duration: IMPORT_LEASE_WAIT_DELAY },
        { name: "wait for import lease (2)", duration: IMPORT_LEASE_WAIT_DELAY },
      ]);
      expect(output).toMatchObject({ status: "finalized", batchId: BATCH });
    });
  });

  describe("a unit refused by the lease is terminal and the rollback never aborts the other run's batch", () => {
    const notOwner = out("abort", {
      status: "not_owner",
      batch_id: BATCH,
      reason: "LeaseLost: run gdpr-x no longer holds the GDPR lease: gdpr-other took it",
      lease: { state: "held", owner: "gdpr-other" },
    });
    it.each([
      ["pause", []],
      ["rewrite events/2026-01-02", ["pause", "rewrite events/2026-01-01"]],
      ["commit events", ["pause", ...UNITS.map((u) => `rewrite ${u}`)]],
      [
        "finalize",
        ["pause", ...UNITS.map((u) => `rewrite ${u}`), "commit events", "commit identity_edges"],
      ],
    ])("%s refused", async (point, before) => {
      const fake = gdprJob({
        overrides: { [point]: [leaseLost(point.split(" ")[0] ?? point)], abort: [notOwner] },
      });
      const id = `gdpr-lost-${point.replace(/[^a-z0-9]+/g, "-")}`;
      await using instance = await start(id, fake);
      await instance.waitForStatus("errored");

      expect(trace(fake)).toEqual([
        "start",
        "plan",
        ...before,
        point, // once: a lease refusal is the job's own terminal answer, not retried
        "destroy",
        "start",
        "abort", // once: `not_owner` ends the rollback, no retry against the other run
        "destroy",
      ]);
      // The rollback's abort is owner-checked: the job acts only for this instance's lease.
      expect(fake.jobs.at(-1)?.cmd.slice(1)).toEqual([
        "gdpr",
        "abort",
        "--batch",
        BATCH,
        "--owner",
        id,
        "--rollback",
      ]);
      expect(logged()).toContain("jobs.gdpr.abort_skipped_not_owner");
      expect(logged()).not.toContain('"event":"jobs.gdpr.aborted"');
      expect(fake.running).toBe(false);
    });
  });

  it("runs a named batch only when it is the open one", async () => {
    const fake = gdprJob({ status: "resumed" });
    await using instance = await start("gdpr-named", fake, { batch: BATCH });
    await instance.waitForStatus("complete");
    expect(trace(fake)).toEqual(happyTrace());

    const other = gdprJob({ status: "resumed" });
    await using refused = await start("gdpr-named-other", other, {
      batch: "20261122T183700Z-ffffff",
    });
    await refused.waitForStatus("errored");
    expect(trace(other)).toEqual(["start", "plan", "release", "destroy"]); // no pause, so no abort
    expect(logged()).toContain(`the open batch is ${BATCH}`);
  });

  it("aborts a named batch on request", async () => {
    const fake = gdprJob();
    await using instance = await start("gdpr-abort", fake, { action: "abort", batch: BATCH });
    await instance.waitForStatus("complete");
    expect(trace(fake)).toEqual(["start", "abort", "destroy"]);
    expect(await instance.getOutput()).toMatchObject({
      action: "abort",
      status: "aborted",
      abort: { ok: true, compaction: { events: { restored: true } } },
    });
  });

  it("rejects invalid params without starting a container", async () => {
    const fake = gdprJob();
    await using instance = await start("gdpr-bad-params", fake, { user_id: "12345" });
    await instance.waitForStatus("errored");
    expect(fake.events).toEqual([]);
    expect(logged()).toContain("unknown params: user_id");
  });

  it("keeps secrets and identifiers out of step outputs and logs", async () => {
    // The job never prints these; a leak here checks the Worker's own redaction and summaries.
    const fake = gdprJob({
      overrides: {
        pause: [{ exitCode: 137, stderr: `Traceback: Bearer ${TOKEN} account ${ACCOUNT}` }],
      },
    });
    await using instance = await start("gdpr-secrets", fake);
    await instance.waitForStatus("complete");

    expect(fake.jobs[0]?.options?.env).toMatchObject({ HAPSU_CATALOG_TOKEN: TOKEN });
    for (const options of fake.starts) expect(options).not.toHaveProperty("env");
    const persisted = JSON.stringify([
      await instance.waitForStepResult({ name: "plan" }),
      await instance.waitForStepResult({ name: "pause" }),
      await instance.waitForStepResult({ name: "finalize" }),
      await instance.getOutput(),
    ]);
    expect(logged()).toContain("jobs.step.retryable");
    for (const text of [persisted, logged()]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(ACCOUNT);
      // The finalize summary keeps counts; request IDs and tombstones stay in R2's report.json.
      expect(text).not.toContain(TOMBSTONE);
      expect(text).not.toContain("req_01");
    }
  });

  it("resumes after an eviction at the unit it was running, without repeating finished ones", async () => {
    // A restarted instance replays finished steps from stored results. This drives run()
    // with a step whose results persist across two calls, the first dying mid-run.
    const fake = gdprJob();
    const id = "gdpr-evicted";
    await attachFake(id, fake, env.GDPR_CONTAINER);
    const stored = new Map<string, unknown>();
    let evictAt: string | undefined = "rewrite events/2026-01-02";
    let dead = false;
    const step = {
      do: async (name: string, ...rest: unknown[]) => {
        if (dead) throw new Error("evicted");
        if (stored.has(name)) return stored.get(name);
        if (name === evictAt) {
          dead = true;
          throw new Error("evicted");
        }
        const callback = rest.find((r) => typeof r === "function") as (
          ctx: unknown,
        ) => Promise<unknown>;
        const result = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
        stored.set(name, result);
        return result;
      },
    } as unknown as WorkflowStep;
    const event = {
      payload: {},
      timestamp: new Date("2026-11-29T18:40:00Z"),
      instanceId: id,
      workflowName: "hapsu-jobs-gdpr",
    };
    const workflow = { env } as unknown as GdprWorkflow;
    await expect(GdprWorkflow.prototype.run.call(workflow, event, step)).rejects.toThrow("evicted");
    expect(trace(fake)).toEqual(["start", "plan", "pause", "rewrite events/2026-01-01"]);

    dead = false;
    evictAt = undefined;
    fake.events.length = 0;
    const output = await GdprWorkflow.prototype.run.call(workflow, event, step);
    expect(trace(fake)).toEqual([
      "rewrite events/2026-01-02",
      "rewrite identity_edges/2026-01-01",
      "commit events",
      "commit identity_edges",
      "finalize",
      "destroy",
    ]);
    expect(output).toMatchObject({ status: "finalized", batchId: BATCH });
  });
});

describe("gdprParams", () => {
  it.each([
    [undefined, { action: "run", batch: undefined }],
    [{}, { action: "run", batch: undefined }],
    [{ action: "plan" }, { action: "plan", batch: undefined }],
    [{ action: "claim" }, { action: "claim", batch: undefined }],
    [{ action: "status" }, { action: "status", batch: undefined }],
    [{ action: "restore-compaction" }, { action: "restore-compaction", batch: undefined }],
    [{ batch: BATCH }, { action: "run", batch: BATCH }],
    [
      { action: "abort", batch: BATCH },
      { action: "abort", batch: BATCH },
    ],
  ])("%j -> %j", (params, expected) => {
    expect(gdprParams(params)).toEqual(expected);
  });
  it.each([
    [{ action: "delete" }, "action"],
    [{ action: "abort" }, "abort needs batch"],
    [{ action: "plan", batch: BATCH }, "plan takes no batch"],
    [{ action: "claim", batch: BATCH }, "claim takes no batch"],
    [{ action: "status", batch: BATCH }, "status takes no batch"],
    [{ batch: "../x" }, "batch must be"],
    [{ batch: `${BATCH} --queue-file /etc/passwd` }, "batch must be"],
    [{ dryRun: true }, "unknown params"],
    [{ user_id: "u" }, "unknown params"],
  ])("rejects %j", (params, message) => {
    expect(() => gdprParams(params)).toThrow(message);
  });
});

describe("readPlan", () => {
  const base = { ok: true, batch_id: BATCH, units: UNITS, tables: ["events"] };
  it("reads a planned batch", () => {
    expect(readPlan({ ...base, status: "planned" })).toEqual({
      status: "planned",
      batchId: BATCH,
      units: UNITS,
      tables: ["events"],
    });
  });
  it("reads an empty queue", () => {
    expect(readPlan({ ok: true, status: "empty" })).toMatchObject({ status: "empty", units: [] });
  });
  it.each([
    [{ ...base, status: "weird" }, "status"],
    [{ ...base, status: "planned", batch_id: "x" }, "batch_id"],
    [{ ...base, status: "planned", units: ["events/../x"] }, "units"],
    [{ ...base, status: "planned", units: ["events/2026-01-01 --x"] }, "units"],
    [{ ...base, status: "planned", tables: "events" }, "tables"],
  ])("rejects %j", (report, message) => {
    expect(() => readPlan(report)).toThrow(message);
  });
});

describe("isImportLeaseBusy", () => {
  it.each([
    [
      "import holds live lease",
      {
        ok: false,
        error_code: "lease_busy",
        status: "lease_refused",
        lease: { state: "held", kind: "import", owner: "imp-1" },
      },
      true,
    ],
    [
      "another GDPR run holds live lease",
      {
        ok: false,
        error_code: "lease_busy",
        status: "lease_refused",
        lease: { state: "held", kind: "gdpr", owner: "gdpr-other" },
      },
      false,
    ],
    [
      "lease metadata omits kind",
      {
        ok: false,
        error_code: "lease_busy",
        status: "lease_refused",
        lease: { state: "held", owner: "gdpr-other" },
      },
      false,
    ],
    [
      "lease_busy without lease metadata (CAS contention)",
      { ok: false, error_code: "lease_busy", status: "lease_refused" },
      false,
    ],
    [
      "lease_lost with import holder is never waited on",
      {
        ok: false,
        error_code: "lease_lost",
        status: "lease_lost",
        lease: { state: "held", kind: "import", owner: "imp-1" },
      },
      false,
    ],
    [
      "missing error_code even with lease.kind === import",
      {
        ok: false,
        status: "lease_refused",
        lease: { state: "held", kind: "import", owner: "imp-1" },
      },
      false,
    ],
    [
      "ok: true is never treated as lease busy",
      { ok: true, error_code: "lease_busy", lease: { kind: "import" } },
      false,
    ],
    ["non-object lease (string)", { ok: false, error_code: "lease_busy", lease: "import" }, false],
    ["non-object lease (array)", { ok: false, error_code: "lease_busy", lease: ["import"] }, false],
    [
      "free-text error mentioning import without structured fields",
      {
        ok: false,
        error_code: "terminal",
        error: "LeaseHeld: another import run (imp-1) holds the lease",
      },
      false,
    ],
  ])("%s -> %s", (_label, report, expected) => {
    expect(isImportLeaseBusy(report)).toBe(expected);
  });
});

describe("StalePrepare", () => {
  const report = {
    ok: false,
    status: "stale",
    stale_units: ["events/2026-01-02", "events/2026-01-03", "identity_edges/2026-01-02"],
    error: "StalePrepare: partitions changed since they were rewritten",
  };
  it("is recognised from the structured status and field", () => {
    expect(isStalePrepare(report)).toBe(true);
    expect(isStalePrepare({ ok: false, error: "GdprError: commit of events failed" })).toBe(false);
    expect(isStalePrepare({ ok: false, error: "StalePrepare: ['events/2026-01-02']" })).toBe(false);
    expect(isStalePrepare({ ok: false, status: "stale" })).toBe(false);
    expect(isStalePrepare({ ...report, ok: true })).toBe(false);
  });
  it("lists the table's stale units", () => {
    expect(staleUnits(report, "events")).toEqual(["events/2026-01-02", "events/2026-01-03"]);
    expect(staleUnits(report, "identity_edges")).toEqual(["identity_edges/2026-01-02"]);
  });
  it("rejects malformed units", () => {
    expect(() =>
      staleUnits({ ...report, stale_units: ["events/2026-01-02 --x"] }, "events"),
    ).toThrow("malformed");
    expect(() => staleUnits({ ...report, stale_units: [7] }, "events")).toThrow("malformed");
  });
});

describe("leaseOwner", () => {
  it("accepts Workflow instance IDs", () => {
    expect(leaseOwner("gdpr-d3b4e1a0-1c2d-4e5f-8a9b-0c1d2e3f4a5b")).toMatch(/^gdpr-/);
    expect(leaseOwner("9f8e7d6c-5b4a-4321-8fed-cba987654321")).toHaveLength(36);
  });
  it.each(["", "-x", "a b", "user@example.com", "x".repeat(101)])("rejects %j", (id) => {
    expect(() => leaseOwner(id)).toThrow("lease owner");
  });
});

describe("summarizeFinalize", () => {
  it("keeps totals, drops per-partition rows, request IDs and tombstones", () => {
    const summary = summarizeFinalize({
      job: "gdpr",
      action: "finalize",
      ok: true,
      status: "finalized",
      batch_id: BATCH,
      report: finalReport(UNITS),
    });
    expect(summary).toMatchObject({
      ok: true,
      status: "finalized",
      summary: {
        requests: 2,
        deferred_partitions: 1,
        tables: {
          events: {
            rows_deleted: 6,
            commit: { commit_ms: 6670, commit_phase_ms: { data_file_ms: 5000 } },
          },
        },
      },
    });
    const text = JSON.stringify(summary);
    expect(text).not.toContain("req_01");
    expect(text).not.toContain(TOMBSTONE);
    expect(text).not.toContain('"partitions":');
  });
});

describe("summarizePlanForLog and summarizeCommitForLog", () => {
  it("keeps plan scalar summary and counts in logs while leaving units in summarizePlan", () => {
    const units = Array.from({ length: MAX_UNITS + 1 }, (_, i) => {
      const day = new Date(Date.UTC(2000, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
      return `events/${day}`;
    });
    const raw = {
      job: "gdpr",
      action: "plan",
      ok: true,
      status: "planned",
      batch_id: BATCH,
      phase: "planned",
      eligible_through_day: "2026-11-26",
      requests: 2,
      targets: 2,
      conflicts: 1,
      tables: ["events"],
      units,
      unit_count: units.length,
      stale_requests_removed: 3,
      carry_over_waiting: 1,
    };
    const persisted = summarizePlan(raw);
    expect(persisted.units).toHaveLength(MAX_UNITS + 1);

    const forLog = summarizePlanForLog(raw);
    expect(forLog).not.toHaveProperty("units");
    expect(forLog).not.toHaveProperty("units_remaining");
    expect(forLog).toMatchObject({
      ok: true,
      status: "planned",
      batch_id: BATCH,
      requests: 2,
      targets: 2,
      conflicts: 1,
      unit_count: MAX_UNITS + 1,
      stale_requests_removed: 3,
      carry_over_waiting: 1,
    });
    expect(new TextEncoder().encode(JSON.stringify(forLog)).byteLength).toBeLessThan(1024);

    // Derives unit_count if the raw report omitted it.
    const { unit_count: _, ...withoutCount } = raw;
    expect(summarizePlanForLog(withoutCount)).toMatchObject({
      unit_count: MAX_UNITS + 1,
    });
  });

  it("drops stale_units and caps error in commit logs", () => {
    const staleUnitsList = Array.from({ length: MAX_UNITS + 1 }, (_, i) => `events/2026-${i}`);
    const raw = {
      job: "gdpr",
      action: "commit",
      ok: false,
      status: "stale",
      stale_units: staleUnitsList,
      error: `StalePrepare: ${JSON.stringify(staleUnitsList)}`,
    };
    const forLog = summarizeCommitForLog(raw);
    expect(forLog).not.toHaveProperty("stale_units");
    expect(forLog).toMatchObject({
      ok: false,
      status: "stale",
      stale_unit_count: MAX_UNITS + 1,
    });
    expect(new TextEncoder().encode(JSON.stringify(forLog)).byteLength).toBeLessThan(1024);
  });
});
