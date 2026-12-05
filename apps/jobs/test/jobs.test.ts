import { describe, expect, it } from "vitest";
import { classify, fitReport, type JobRun, parseReport, redact, redactions } from "../src/jobs.ts";
import { ttlCommand } from "../src/ttl-workflow.ts";
import { ACCOUNT, POSTHOG_KEY, report, TOKEN } from "./helpers.ts";

function run(fields: Partial<JobRun>): JobRun {
  return {
    exitCode: 0,
    stdout: "",
    stderrTail: "",
    durationMs: 1,
    timedOut: false,
    reusedContainer: false,
    ...fields,
  };
}

const OK = report({ ok: true, tables: [{ table: "events", status: "noop" }] });
const FAILED = report({
  ok: false,
  tables: [{ table: "events", status: "error", error: "TtlError: straddles" }],
});
const CONFIG = report({ ok: false, error: "config: HAPSU_CATALOG_TOKEN is not set" });

describe("classify", () => {
  it.each([
    ["transient", "retryable"],
    ["commit_unknown", "retryable"],
    ["lease_busy", "terminal"],
    ["lease_lost", "terminal"],
    ["stale_prepare", "terminal"],
    ["terminal", "terminal"],
  ])("classifies structured %s errors as %s", (errorCode, kind) => {
    const value = run({ exitCode: 1, stdout: report({ ok: false, error_code: errorCode }) });
    expect(classify(value).kind).toBe(kind);
  });
  it.each([
    ["exit 0 with an ok report", run({ exitCode: 0, stdout: OK }), "ok"],
    [
      "exit 1 with a report (job failed, e.g. a file straddles the cutoff)",
      run({ exitCode: 1, stdout: FAILED }),
      "terminal",
    ],
    ["exit 2 with a report (configuration)", run({ exitCode: 2, stdout: CONFIG }), "terminal"],
    [
      "exit 2 without a report (usage error)",
      run({ exitCode: 2, stderr: "usage" } as Partial<JobRun>),
      "terminal",
    ],
    [
      "exit 1 without a report (uncaught crash)",
      run({ exitCode: 1, stdout: "Traceback" }),
      "retryable",
    ],
    ["exit 137 (killed, out of memory)", run({ exitCode: 137 }), "retryable"],
    ["exit 0 without a report", run({ exitCode: 0, stdout: "" }), "retryable"],
    [
      "timed out, even with a report",
      run({ exitCode: 137, stdout: OK, timedOut: true }),
      "retryable",
    ],
  ])("%s is %s", (_, value, kind) => {
    expect(classify(value).kind).toBe(kind);
  });

  it("names the failed tables of a terminal failure", () => {
    expect(classify(run({ exitCode: 1, stdout: FAILED }))).toMatchObject({
      reason: "events: TtlError: straddles",
    });
    expect(classify(run({ exitCode: 2, stdout: CONFIG }))).toMatchObject({
      reason: "config: HAPSU_CATALOG_TOKEN is not set",
    });
  });

  it("surfaces error_code on terminal reports", () => {
    const out = classify(
      run({
        exitCode: 1,
        stdout: report({ ok: false, error: "bad key", error_code: "posthog_auth" }),
      }),
    );
    expect(out).toMatchObject({ kind: "terminal", errorCode: "posthog_auth", reason: "bad key" });
  });
});

describe("parseReport", () => {
  it("reads the last non-empty line", () => {
    expect(parseReport(`warning\n${OK}\n`)).toMatchObject({ ok: true });
  });
  it.each([[""], ["not json"], ["[1]"], ['{"job":"ttl"}']])("rejects %j", (stdout) => {
    expect(parseReport(stdout)).toBeUndefined();
  });
});

describe("fitReport", () => {
  it("keeps a report under the limit as is", () => {
    const value = { ok: true, tables: [] };
    expect(fitReport(value, 1024)).toEqual({ report: value, truncated: false });
  });
  it("keeps only the summary of an oversized report", () => {
    const partitions = Array.from({ length: 200 }, (_, i) => ({ day: i, files: 1 }));
    const value = {
      ok: true,
      job: "ttl",
      tables: [{ table: "events", status: "dropped", partitions }],
    };
    const fitted = fitReport(value, 1024);
    expect(fitted.truncated).toBe(true);
    expect(fitted.report).toMatchObject({
      ok: true,
      job: "ttl",
      tables: [{ table: "events", status: "dropped" }],
    });
    expect(JSON.stringify(fitted.report)).not.toContain("partitions");
  });
});

describe("redact", () => {
  const pairs = redactions({
    HAPSU_CATALOG_TOKEN: TOKEN,
    HAPSU_CATALOG_URI: `https://catalog.cloudflarestorage.com/${ACCOUNT}/b`,
    HAPSU_CATALOG_WAREHOUSE: `${ACCOUNT}_b`,
    POSTHOG_API_KEY: POSTHOG_KEY,
  });
  it("replaces the PostHog key, token, URI, warehouse and account ID", () => {
    const text = `${POSTHOG_KEY} ${TOKEN} https://catalog.cloudflarestorage.com/${ACCOUNT}/b ${ACCOUNT}_b ${ACCOUNT}`;
    expect(redact(text, pairs)).toBe("<posthog-key> <token> <catalog-uri> <warehouse> <account>");
  });
  it("extracts account ID from URI even when warehouse is absent", () => {
    const uriOnly = redactions({
      HAPSU_CATALOG_URI: `https://catalog.cloudflarestorage.com/${ACCOUNT}/b`,
    });
    expect(redact(`acct ${ACCOUNT}`, uriOnly)).toBe("acct <account>");
  });
  it("ignores unset values", () => {
    expect(redactions({})).toEqual([]);
  });
});

describe("ttlCommand", () => {
  const now = { timestamp: new Date("2026-11-29T18:37:00Z") };
  it.each([
    [undefined, ["--as-of", "2026-11-29"]],
    [{}, ["--as-of", "2026-11-29"]],
    [{ dryRun: false }, ["--as-of", "2026-11-29"]],
    [{ dryRun: true, asOf: "2026-01-01" }, ["--dry-run", "--as-of", "2026-01-01"]],
    [
      { retentionDays: 7, tables: ["events"] },
      ["--as-of", "2026-11-29", "--retention-days", "7", "--table", "events"],
    ],
  ])("%j -> %j", (params, args) => {
    expect(ttlCommand(params, now)).toEqual({ job: "ttl", args });
  });

  it("counts a scheduled run from its trigger time, not its creation time", () => {
    const scheduled = {
      timestamp: new Date("2026-11-30T00:05:00Z"),
      schedule: { cron: "37 18 * * SUN", scheduledTime: Date.UTC(2026, 10, 29, 18, 37) },
    };
    expect(ttlCommand(undefined, scheduled).args).toEqual(["--as-of", "2026-11-29"]);
    expect(ttlCommand({ asOf: "2026-01-01" }, scheduled).args).toEqual(["--as-of", "2026-01-01"]);
  });
  it.each([
    [{ dryRun: "no" }, "dryRun"],
    [{ asOf: "2026/11/29" }, "asOf"],
    [{ retentionDays: 0 }, "retentionDays"],
    [{ retentionDays: 1.5 }, "retentionDays"],
    [{ tables: [] }, "tables"],
    [{ tables: ["--table"] }, "invalid table name"],
    [{ token: "x" }, "unknown params"],
    [{ trigger: "cron" }, "unknown params"],
  ])("rejects %j", (params, message) => {
    expect(() => ttlCommand(params, now)).toThrow(message);
  });
});
