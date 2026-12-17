/**
 * Runs the cleanup job's real queue reader (apps/jobs/container gdpr_queue.py) on queue
 * files this CLI wrote, and on a table of malformed files, so the writer and the reader cannot
 * drift apart. Prefers the job's own uv environment (offline, no network); falls back to a
 * plain python3 (the module only imports the standard library). Outside CI, skipped loudly
 * when neither runs. In GitHub Actions, a missing runner fails the file.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseQueue, QueueFormatError, renderQueue } from "../src/gdpr/queue.ts";
import { FakeR2 } from "./fake-r2.ts";
import { runQueue } from "./helpers.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CONTAINER = `${ROOT}apps/jobs/container`;
const SCRIPT = fileURLToPath(new URL("./gdpr_queue_check.py", import.meta.url));

interface PyResult {
  name: string;
  ok: boolean;
  error?: string;
  requests?: Record<string, string>[];
  rerender_equal?: boolean;
}

const RUNNERS: [string, string[]][] = [
  ["uv", ["run", "--project", CONTAINER, "--frozen", "--offline", "--quiet", "python", SCRIPT]],
  ["python3", [SCRIPT]],
];

function pickRunner(): [string, string[]] | undefined {
  for (const runner of RUNNERS) {
    const probe = spawnSync(runner[0], runner[1], {
      input: JSON.stringify({ src: `${CONTAINER}/src`, cases: [] }),
      encoding: "utf8",
    });
    if (probe.status === 0 && probe.stdout.trim() === "[]") return runner;
  }
  return undefined;
}

function failIfNoPythonRunner(found: [string, string[]] | undefined): void {
  if (found) return;
  if (process.env.GITHUB_ACTIONS === "true") {
    throw new Error("python-parity: neither uv nor python3 could run gdpr_queue.py");
  }
  console.warn("python-parity: SKIPPED, neither uv nor python3 could run gdpr_queue.py");
}

const runner = pickRunner();
failIfNoPythonRunner(runner);

it("fails in CI when no Python runner can run gdpr_queue.py", () => {
  const previous = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = "true";
  try {
    expect(() => failIfNoPythonRunner(undefined)).toThrow(/neither uv nor python3/);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous;
  }
});

function python(cases: { name: string; data: string }[]): PyResult[] {
  const [cmd, args] = runner as [string, string[]];
  const res = spawnSync(cmd, args, {
    input: JSON.stringify({ src: `${CONTAINER}/src`, cases }),
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`python failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as PyResult[];
}

function jsAccepts(data: string): boolean {
  try {
    parseQueue(data);
    return true;
  } catch (err) {
    if (err instanceof QueueFormatError) return false;
    throw err;
  }
}

const QUEUE = "hapsu-jobs/gdpr/queue.json";
const req = {
  request_id: "r1",
  project_id: "p",
  user_id: "u",
  requested_at: "2026-11-29T10:00:00Z",
};
const doc = (requests: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ format: "hapsu-gdpr-queue", version: 1, requests, ...extra });

describe.skipIf(!runner)(`python parity (job's gdpr_queue.py via ${runner?.[0]})`, () => {
  it("the job reads every file the CLI writes, with the same requests and the same bytes", async () => {
    const r2 = new FakeR2();
    const ids = [
      "u-1",
      "00042",
      "사용자",
      "😀".repeat(200),
      "x".repeat(200),
      "a b",
      'quo"te\\back',
      "-dash",
    ];
    const snapshots: { name: string; data: string }[] = [];
    for (const id of ids) {
      const res = await runQueue(r2, ["add", "--project", "app-prod", "--yes", "--", id]);
      expect(res.code).toBe(0);
      snapshots.push({ name: `after ${JSON.stringify(id)}`, data: r2.text(QUEUE) as string });
    }
    const listed = parseQueue(r2.text(QUEUE) as string);
    const cancel = await runQueue(r2, ["cancel", listed[1]?.request_id as string]);
    expect(cancel.code).toBe(0);
    snapshots.push({ name: "after cancel", data: r2.text(QUEUE) as string });
    const dry = await runQueue(r2, ["add", "late", "--project", "p2", "--dry-run", "--json"]);
    snapshots.push({ name: "dry run", data: JSON.parse(dry.stdout).queue_file });
    const all = await runQueue(r2, ["cancel", listed[0]?.request_id as string]);
    expect(all.code).toBe(0);
    snapshots.push({ name: "empty list", data: renderQueue([]) });

    const results = python(snapshots);
    for (const [i, r] of results.entries()) {
      expect(r, r.name).toMatchObject({ ok: true, rerender_equal: true });
      expect(r.requests).toEqual(parseQueue(snapshots[i]?.data as string));
    }
  });

  const malformed: [string, string][] = [
    ...[
      "2026-01-01T00:00:00+25:00",
      "2026-01-01T00:00:00+24:00",
      "2026-01-01T00:00:00-24:00",
      "1900-02-29T00:00:00Z",
      "2025-02-29T00:00:00Z",
      "0000-01-01T00:00:00Z",
    ].map((requested_at): [string, string] => [requested_at, doc([{ ...req, requested_at }])]),
    ["not JSON", "{"],
    ["wrong format", JSON.stringify({ format: "x", version: 1, requests: [] })],
    ["wrong version", JSON.stringify({ format: "hapsu-gdpr-queue", version: 2, requests: [] })],
    ["unknown top-level field", doc([], { note: "x" })],
    [
      "requests not a list",
      JSON.stringify({ format: "hapsu-gdpr-queue", version: 1, requests: {} }),
    ],
    ["request not an object", doc(["r1"])],
    ["unknown request field", doc([{ ...req, scope: "all" }])],
    [
      "missing user_id",
      doc([{ request_id: "r1", project_id: "p", requested_at: req.requested_at }]),
    ],
    ["numeric user_id", doc([{ ...req, user_id: 42 }])],
    ["empty user_id", doc([{ ...req, user_id: "" }])],
    ["whitespace user_id", doc([{ ...req, user_id: " u" }])],
    ["no-break space user_id", doc([{ ...req, user_id: "u " }])],
    ["\\x1f edge (Python whitespace)", doc([{ ...req, user_id: "u\u001f" }])],
    ["user_id 201 chars", doc([{ ...req, user_id: "x".repeat(201) }])],
    ["request_id 129 chars", doc([{ ...req, request_id: "r".repeat(129) }])],
    ["duplicate request_id", doc([req, { ...req, user_id: "v" }])],
    ["requested_at without offset", doc([{ ...req, requested_at: "2026-11-29T10:00:00" }])],
    ["requested_at not a date", doc([{ ...req, requested_at: "yesterday" }])],
    ["requested_at bad day", doc([{ ...req, requested_at: "2026-02-30T10:00:00Z" }])],
  ];
  const wellFormed: [string, string][] = [
    ...[
      "2026-01-01T00:00:00+23:59",
      "2026-01-01T00:00:00-23:59",
      "2000-02-29T00:00:00Z",
      "2024-02-29T00:00:00Z",
      "0004-02-29T00:00:00Z",
      "0001-01-01T00:00:00Z",
    ].map((requested_at): [string, string] => [requested_at, doc([{ ...req, requested_at }])]),
    ["empty", doc([])],
    ["Z offset", doc([req])],
    ["+00:00 and micros", doc([{ ...req, requested_at: "2026-11-29T10:00:00.123456+00:00" }])],
    ["+09:00", doc([{ ...req, requested_at: "2026-11-29T19:00:00+09:00" }])],
    ["200 emoji", doc([{ ...req, user_id: "😀".repeat(200) }])],
    ["BOM inside (not Python whitespace)", doc([{ ...req, user_id: "﻿u" }])],
  ];

  it("the CLI's reader accepts and refuses exactly what the job does", () => {
    const cases = [...malformed, ...wellFormed].map(([name, data]) => ({ name, data }));
    const results = python(cases);
    const disagreements = results
      .map((r, i) => ({
        name: r.name,
        python: r.ok,
        js: jsAccepts(cases[i]?.data as string),
        error: r.error,
      }))
      .filter((r) => r.python !== r.js);
    expect(disagreements).toEqual([]);
    expect(results.slice(0, malformed.length).every((r) => !r.ok)).toBe(true);
    expect(results.slice(malformed.length).every((r) => r.ok)).toBe(true);
  });

  it("forms the job accepts but the CLI does not are only stricter, never looser", () => {
    // The CLI writes only `YYYY-MM-DDTHH:MM:SSZ`; it refuses to rewrite a file whose dates it
    // does not recognise, which blocks the CLI, not the job.
    const data = doc([{ ...req, requested_at: "2026-11-29 10:00:00+00:00" }]);
    const [py] = python([{ name: "space separator", data }]);
    expect(jsAccepts(data)).toBe(false);
    expect(py?.ok).toBe(true);
  });
});
