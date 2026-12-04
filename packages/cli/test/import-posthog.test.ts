import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import { afterEach, describe, expect, it } from "vitest";
import { CloudflareApi } from "../src/cf/api.ts";
import type { SpinnerHandle, WizardUi } from "../src/cf/ui.ts";
import { importCommand } from "../src/commands/import.ts";
import {
  type ObjectStore,
  PreconditionFailed,
  type PutOptions,
  R2Store,
  type StoredObject,
} from "../src/gdpr/store.ts";
import {
  normalizePostHogHost,
  PostHogClient,
  PostHogExportError,
} from "../src/import/posthog-client.ts";
import { ImportStager, resolveInputFiles } from "../src/import/stage.ts";
import { queryHapsuEventCountsByDay, reconcileCounts } from "../src/import/verify.ts";
import { advanceWatermark, readWatermark, watermarkKey } from "../src/import/watermark.ts";
import {
  allowedDayWindow,
  exportSupersetRange,
  parseUtcDay,
  splitIntoExportWindows,
  validateRequestedRange,
} from "../src/import/window.ts";
import {
  followImportWorkflow,
  ImportWorkflowError,
  runImportWorkflow,
} from "../src/import/workflow.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io } from "../src/io.ts";
import { main } from "../src/main.ts";

const NOW = new Date("2026-06-15T12:00:00Z"); // earliest: 2025-06-15, latestClosed: 2026-06-12
const tmpDirs: string[] = [];

async function makeTempDir(prefix = "hapsu-x3-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/** In-memory ObjectStore with conditional PUT and delete support. */
class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, { data: Uint8Array; etag: string }>();
  putCalls = 0;
  deleteCalls = 0;
  failOnPutCall: number | null = null;

  constructor(private readonly prefix = "import/") {}

  describe(key: string): string {
    return `r2://test-bucket/${this.prefix}${key}`;
  }

  async get(key: string): Promise<StoredObject | null> {
    const item = this.objects.get(key);
    return item ? { data: new Uint8Array(item.data), etag: item.etag } : null;
  }

  async put(key: string, data: string | Uint8Array, options: PutOptions = {}): Promise<string> {
    this.putCalls++;
    if (this.failOnPutCall !== null && this.putCalls === this.failOnPutCall) {
      throw new Error(`simulated R2 PUT failure on call ${this.putCalls}`);
    }
    const existing = this.objects.get(key);
    if (options.ifNoneMatch && existing) {
      throw new PreconditionFailed(`${key}: already exists`);
    }
    if (options.ifMatch !== undefined && (!existing || existing.etag !== options.ifMatch)) {
      throw new PreconditionFailed(`${key}: etag mismatch`);
    }
    const bytes = typeof data === "string" ? Buffer.from(data, "utf-8") : new Uint8Array(data);
    const etag = `"${createHash("md5").update(bytes).digest("hex")}"`;
    this.objects.set(key, { data: bytes, etag });
    return etag;
  }

  async delete(key: string): Promise<void> {
    this.deleteCalls++;
    this.objects.delete(key);
  }
}

/** Disk-backed ObjectStore used for TS -> Python PyIceberg parity testing. */
class DiskObjectStore implements ObjectStore {
  constructor(private readonly rootDir: string) {}

  describe(key: string): string {
    return `file://${join(this.rootDir, key)}`;
  }

  async get(key: string): Promise<StoredObject | null> {
    try {
      const data = await readFile(join(this.rootDir, key));
      const etag = `"${createHash("md5").update(data).digest("hex")}"`;
      return { data: new Uint8Array(data), etag };
    } catch {
      return null;
    }
  }

  async put(key: string, data: string | Uint8Array): Promise<string> {
    const full = join(this.rootDir, key);
    await mkdir(dirname(full), { recursive: true });
    const bytes = typeof data === "string" ? Buffer.from(data, "utf-8") : new Uint8Array(data);
    await writeFile(full, bytes);
    return `"${createHash("md5").update(bytes).digest("hex")}"`;
  }
}

function makeIo(
  overrides: {
    env?: Io["env"];
    interactive?: boolean;
    fetch?: typeof fetch;
    now?: () => Date;
  } = {},
): {
  io: Io;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const io: Io = {
    env: overrides.env ?? {},
    interactive: overrides.interactive ?? false,
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    readStdin: async () => "",
    prompt: async () => "",
    fetch: overrides.fetch ?? (async () => new Response("unexpected fetch", { status: 500 })),
    now: overrides.now ?? (() => NOW),
    sleep: async () => {},
  };
  return { io, stdout: () => out, stderr: () => err };
}

function sampleEvent(
  uuid: string,
  day: string,
  event = "Button Clicked",
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    uuid,
    event,
    distinct_id: `user-${uuid}`,
    timestamp: `${day}T10:00:00.000000Z`,
    created_at: `${day}T10:00:01.000000Z`,
    properties: JSON.stringify({
      $lib: "posthog-react-native",
      $lib_version: "4.0.0",
      $os_name: "iOS",
      $geoip_country_code: "KR",
      $geoip_city_name: "Seoul",
      $ip: "203.0.113.5",
      plan: "pro",
      ...((extra.properties as Record<string, unknown> | undefined) ?? {}),
    }),
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "properties")),
  };
}

describe("import window math", () => {
  it("computes closed retention window matching hapsu-jobs (cutoff_day .. eligible_through)", () => {
    const win = allowedDayWindow(NOW, 365);
    expect(win).toEqual({
      earliestDay: "2025-06-15",
      latestClosedDay: "2026-06-12",
    });
  });

  it("refuses dates outside the closed retention window and malformed dates", () => {
    const win = allowedDayWindow(NOW, 365);
    expect(() => validateRequestedRange("2025-06-14", "2026-06-10", win)).toThrow(
      /retention cutoff/,
    );
    expect(() => validateRequestedRange("2026-06-10", "2026-06-13", win)).toThrow(/open partition/);
    expect(() => validateRequestedRange("2026-06-11", "2026-06-10", win)).toThrow(/on or before/);
    expect(() => parseUtcDay("2026-02-30")).toThrow(/not a real calendar date/);
    expect(() => parseUtcDay("2026/06/10")).toThrow(/YYYY-MM-DD/);
  });

  it("computes superset export range [from - lookback, to + 1] and splits into <=7-day windows", () => {
    expect(exportSupersetRange("2026-06-10", "2026-06-12", 1, 1)).toEqual({
      exportFromDay: "2026-06-09",
      exportToDay: "2026-06-13",
    });
    const windows = splitIntoExportWindows("2026-06-01", "2026-06-15", 7);
    expect(windows).toEqual([
      {
        fromDay: "2026-06-01",
        toDay: "2026-06-07",
        intervalStart: "2026-06-01T00:00:00Z",
        intervalEnd: "2026-06-08T00:00:00Z",
      },
      {
        fromDay: "2026-06-08",
        toDay: "2026-06-14",
        intervalStart: "2026-06-08T00:00:00Z",
        intervalEnd: "2026-06-15T00:00:00Z",
      },
      {
        fromDay: "2026-06-15",
        toDay: "2026-06-15",
        intervalStart: "2026-06-15T00:00:00Z",
        intervalEnd: "2026-06-16T00:00:00Z",
      },
    ]);
  });

  it("validates PostHog host URLs", () => {
    expect(normalizePostHogHost("https://eu.posthog.com/")).toBe("https://eu.posthog.com");
    expect(normalizePostHogHost("http://127.0.0.1:8000")).toBe("http://127.0.0.1:8000");
    expect(() => normalizePostHogHost("http://us.posthog.com")).toThrow(/https:\/\//);
    expect(() => normalizePostHogHost("https://user:pass@us.posthog.com")).toThrow(/credentials/);
  });
});

describe("PostHogClient", () => {
  it("creates, polls, downloads across cross-origin redirect without leaking auth, and resumes cleanly", async () => {
    const workDir = await makeTempDir();
    const apiKey = "phx_super_secret_personal_key_12345";
    const partPayload = gzipSync(
      Buffer.from(`${JSON.stringify(sampleEvent("ev-1", "2026-06-10"))}\n`, "utf-8"),
    );

    const seenCalls: { url: string; method: string; auth: string | null }[] = [];
    let pollCount = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      seenCalls.push({ url, method, auth: headers.get("authorization") });

      if (method === "POST" && url.endsWith("/file_download_batch_exports/")) {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          model: "events",
          file: { format: "JSONLines", compression: "gzip", max_size_mb: 128 },
          data_interval_start: "2026-06-10T00:00:00Z",
          data_interval_end: "2026-06-12T00:00:00Z",
        });
        // Real PostHog Cloud POST returns 202 with only `{ id }`.
        return Response.json({ id: "exp-run-1" }, { status: 202 });
      }
      if (method === "GET" && url.endsWith("/file_download_batch_exports/exp-run-1/")) {
        pollCount++;
        // Real PostHog Cloud GET omits `id` from status responses.
        if (pollCount === 1) {
          return Response.json({ status: "Running", files: [] });
        }
        return Response.json({
          status: "Completed",
          files: ["part-a"],
          records_completed: 1,
        });
      }
      if (
        method === "GET" &&
        url.endsWith("/file_download_batch_exports/exp-run-1/download/part-a/")
      ) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://s3.amazonaws.com/posthog-exports/part-a.jsonl.gz?sig=abc" },
        });
      }
      if (method === "GET" && url.startsWith("https://s3.amazonaws.com/")) {
        expect(headers.get("authorization")).toBeNull();
        return new Response(partPayload, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const client = new PostHogClient({
      host: "https://us.posthog.com",
      projectId: "42",
      apiKey,
      fetch: fakeFetch,
      sleep: async () => {},
      pollIntervalMs: 1,
    });

    const [win] = splitIntoExportWindows("2026-06-10", "2026-06-11", 7);
    if (!win) throw new Error("expected window");
    const first = await client.exportWindowToDir(win, workDir);
    expect(first.resumed).toBe(false);
    expect(first.exportRunId).toBe("exp-run-1");
    expect(first.localFiles).toHaveLength(1);

    const stateText = await readFile(join(workDir, "2026-06-10_2026-06-11", "state.json"), "utf-8");
    expect(stateText).not.toContain(apiKey);

    // Same project resumes without new HTTP calls.
    const callsBeforeResume = seenCalls.length;
    const second = await client.exportWindowToDir(win, workDir);
    expect(second.resumed).toBe(true);
    expect(second.localFiles).toEqual(first.localFiles);
    expect(seenCalls.length).toBe(callsBeforeResume);

    // M1: A DIFFERENT PostHog project sharing the same workDir MUST NOT reuse project 42's state!
    let otherCreated = 0;
    const otherClient = new PostHogClient({
      host: "https://us.posthog.com",
      projectId: "999",
      apiKey,
      sleep: async () => {},
      pollIntervalMs: 1,
      fetch: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.includes("/api/projects/999/")) {
          otherCreated++;
          return Response.json({
            id: "exp-other-1",
            status: "Completed",
            files: ["p-other"],
            records_completed: 1,
          });
        }
        return new Response(partPayload, { status: 200 });
      },
    });
    const otherRes = await otherClient.exportWindowToDir(win, workDir);
    expect(otherRes.resumed).toBe(false);
    expect(otherRes.exportRunId).toBe("exp-other-1");
    expect(otherCreated).toBe(1);
  });

  it("persists Failed export status and recovers from expired resumed files (M1 + L1)", async () => {
    const workDir = await makeTempDir();
    const [win] = splitIntoExportWindows("2026-06-10", "2026-06-10", 7);
    if (!win) throw new Error("expected window");

    let runNo = 0;
    let downloadCalls = 0;
    const payload = gzipSync(Buffer.from(`${JSON.stringify(sampleEvent("e1", "2026-06-10"))}\n`));

    const client = new PostHogClient({
      host: "https://us.posthog.com",
      projectId: "42",
      apiKey: "phx_key",
      sleep: async () => {},
      pollIntervalMs: 1,
      fetch: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/file_download_batch_exports/")) {
          runNo++;
          if (runNo === 1) return Response.json({ id: "run-dead", status: "Starting", files: [] });
          if (runNo === 2)
            return Response.json({
              id: "run-exp",
              status: "Completed",
              files: ["p1"],
              records_completed: 1,
            });
          return Response.json({
            id: "run-fresh",
            status: "Completed",
            files: ["p2"],
            records_completed: 1,
          });
        }
        if (url.endsWith("/run-dead/")) {
          return Response.json({ id: "run-dead", status: "Failed", error: "ClickHouse timeout" });
        }
        if (url.includes("/run-exp/download/p1/")) {
          downloadCalls++;
          // PostHog's real API answers expired downloads with HTTP 400 + "This file download has expired" (N5).
          return Response.json({ detail: "This file download has expired" }, { status: 400 });
        }
        if (url.includes("/run-fresh/download/p2/")) {
          downloadCalls++;
          return new Response(payload, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Attempt 1 fails with PostHog's `error` field surfaced (L1) and saves Failed into state.json.
    await expect(client.exportWindowToDir(win, workDir)).rejects.toThrow(/ClickHouse timeout/);

    // Attempt 2 starts a new export (does NOT get stuck polling run-dead!).
    await expect(client.exportWindowToDir(win, workDir)).rejects.toThrow(/HTTP 400.*expired/i);

    // Attempt 3: resumed Completed state pointing at expired run-exp -> detects HTTP 400 expired and starts run-fresh automatically!
    await writeFile(
      join(workDir, "2026-06-10_2026-06-10", "state.json"),
      JSON.stringify({
        host: "https://us.posthog.com",
        projectId: "42",
        fromDay: "2026-06-10",
        toDay: "2026-06-10",
        intervalStart: win.intervalStart,
        intervalEnd: win.intervalEnd,
        exportRunId: "run-exp",
        status: "Completed",
        files: ["p1"],
        recordsCompleted: 1,
        downloadedFiles: [],
      }),
    );
    const recovered = await client.exportWindowToDir(win, workDir);
    expect(recovered.exportRunId).toBe("run-fresh");
    expect(downloadCalls).toBeGreaterThanOrEqual(2);
  });

  it("polls PostHog force_async HogQL queries until complete and surfaces async query errors", async () => {
    let polls = 0;
    const client = new PostHogClient({
      host: "https://us.posthog.com",
      projectId: "42",
      apiKey: "phx_secret_key",
      sleep: async () => {},
      pollIntervalMs: 1,
      fetch: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/query/")) {
          const body = JSON.parse(String(init.body));
          expect(body.refresh).toBe("force_async");
          if (String(body.query.query).includes("FAIL_ME")) {
            return Response.json(
              { query_status: { id: "q-err", complete: false, error: false } },
              { status: 202 },
            );
          }
          return Response.json(
            { query_status: { id: "q-ok", complete: false, error: false } },
            { status: 202 },
          );
        }
        if (url.endsWith("/query/q-ok/")) {
          polls++;
          if (polls === 1) {
            return Response.json({ query_status: { id: "q-ok", complete: false, error: false } });
          }
          return Response.json({
            query_status: {
              id: "q-ok",
              complete: true,
              error: false,
              results: {
                results: [["2026-11-25", "$identify", 329]],
                hasMore: false,
              },
            },
          });
        }
        if (url.endsWith("/query/q-err/")) {
          return Response.json({
            query_status: {
              id: "q-err",
              complete: true,
              error: true,
              error_message: "ClickHouse limit hit for phx_secret_key",
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const res = await client.queryEventCountsByDay("2026-11-25", "2026-11-25");
    expect(polls).toBe(2);
    expect(res.counts.get("2026-11-25\0$identify")).toBe(329);
    expect(res.truncatedSlices).toEqual([]);

    await expect(client.runHogQlQuery("SELECT FAIL_ME")).rejects.toThrow(
      /ClickHouse limit hit for <redacted>/,
    );
  });

  it("retries mid-body stream failures and tolerates slow multi-chunk downloads with idle timeout (H2)", async () => {
    const dir = await makeTempDir();
    const dest = join(dir, "part.jsonl.gz");
    const full = gzipSync(Buffer.from(`${JSON.stringify(sampleEvent("slow-1", "2026-06-10"))}\n`));
    let attempts = 0;

    const client = new PostHogClient({
      host: "https://us.posthog.com",
      projectId: "42",
      apiKey: "phx_key",
      sleep: async () => {},
      downloadIdleTimeoutMs: 500,
      downloadMaxAttempts: 3,
      fetch: async () => {
        attempts++;
        if (attempts === 1) {
          // Fails mid-body on attempt 1!
          const failingStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(full.subarray(0, 5));
              controller.error(new Error("connection reset mid-body"));
            },
          });
          return new Response(failingStream, { status: 200 });
        }
        // Slow multi-chunk stream on attempt 2 (each chunk resets the idle timer).
        const slowStream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const half = Math.floor(full.length / 2);
            controller.enqueue(full.subarray(0, half));
            await new Promise((r) => setTimeout(r, 20));
            controller.enqueue(full.subarray(half));
            controller.close();
          },
        });
        return new Response(slowStream, { status: 200 });
      },
    });

    await client.downloadPart("run-1", "p1", dest);
    expect(attempts).toBe(2);
    const saved = await readFile(dest);
    expect(saved.equals(full)).toBe(true);
  });

  it("slices HogQL verify queries with UTC timezone conversion and flags truncation (M2)", async () => {
    const seenQueries: string[] = [];
    const client = new PostHogClient({
      host: "https://us.posthog.com",
      projectId: "42",
      apiKey: "phx_key",
      sleep: async () => {},
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        seenQueries.push(body.query.query);
        return Response.json({
          results: [["2026-06-01", "Clicked", 7]],
          hasMore: seenQueries.length === 2, // simulate truncation on slice 2
        });
      },
    });

    const res = await client.queryEventCountsByDay("2026-06-01", "2026-08-05"); // 66 days -> 2 slices (60 + 6)
    expect(seenQueries).toHaveLength(2);
    expect(seenQueries[0]).toContain("toTimeZone(coalesce(created_at, timestamp), 'UTC')");
    expect(seenQueries[0]).toContain("LIMIT 50000");
    expect(res.truncatedSlices).toEqual(["posthog:2026-07-31..2026-08-05"]);
  });

  it("throws PostHogExportError on failed export and redacts API key from error details", async () => {
    const apiKey = "phx_leak_check_99999";
    const client = new PostHogClient({
      host: "https://us.posthog.com",
      projectId: "42",
      apiKey,
      sleep: async () => {},
      fetch: async () =>
        Response.json({ detail: `invalid key ${apiKey} for project` }, { status: 401 }),
    });

    const [win] = splitIntoExportWindows("2026-06-10", "2026-06-10", 7);
    if (!win) throw new Error("expected window");
    let caught: unknown;
    try {
      await client.startExport(win);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PostHogExportError);
    expect((caught as Error).message).not.toContain(apiKey);
    expect((caught as Error).message).toContain("HTTP 401");
  });
});

describe("ImportStager (spool-and-sort, multi-chunk order independence, cleanup)", () => {
  it("produces identical chunk IDs on multi-chunk days regardless of input order and under external merge-sort (H3 + H4)", async () => {
    const events = [
      sampleEvent("ev-d", "2026-06-10", "Click"),
      sampleEvent("ev-a", "2026-06-10", "Click"),
      sampleEvent("ev-c", "2026-06-10", "Click"),
      sampleEvent("ev-b", "2026-06-10", "Click"),
      sampleEvent("ev-e", "2026-06-10", "Click"),
    ];

    const runWithOrder = async (
      ordered: Record<string, unknown>[],
      maxInMemorySortBytes: number,
    ) => {
      const store = new MemoryObjectStore();
      const stager = new ImportStager({
        runId: "run-mc",
        projectId: "my-app",
        allowedWindow: allowedDayWindow(NOW, 365),
        store,
        maxChunkRows: 2, // 5 events -> 3 chunks (2 + 2 + 1)
        maxInMemorySortBytes,
        trackVerifyCounts: true,
      });
      for (const e of ordered) await stager.addEvent(e);
      const res = await stager.finalize();
      return { res, store };
    };

    // Order 1 (in-memory sort)
    const r1 = await runWithOrder(events, 1024 * 1024);
    // Order 2 (completely reversed, AND forced external merge-sort!)
    const r2 = await runWithOrder([...events].reverse(), 256);

    const ids1 = r1.res.manifest.days["2026-06-10"]?.events?.map((c) => c.chunk_id);
    const ids2 = r2.res.manifest.days["2026-06-10"]?.events?.map((c) => c.chunk_id);
    expect(ids1).toHaveLength(3);
    expect(ids2).toEqual(ids1);
    expect(r2.res.expectedDistinctByDayEvent.get("2026-06-10\0Click")).toBe(5);

    // L9: JSON columns are serialized as strings inside the staged NDJSON chunk.
    const firstKey = r1.res.manifest.days["2026-06-10"]?.events?.[0]?.key as string;
    const rawChunk = gunzipSync(r1.store.objects.get(firstKey)?.data as Uint8Array).toString(
      "utf-8",
    );
    const firstRow = JSON.parse(rawChunk.split("\n")[0] as string);
    expect(typeof firstRow.properties).toBe("string");
    expect(typeof firstRow.context).toBe("string");

    // Re-export with 1 extra event produces a new chunk ID rather than silently skipping it.
    const r3 = await runWithOrder(
      [...events, sampleEvent("ev-f", "2026-06-10", "Click")],
      1024 * 1024,
    );
    const ids3 = r3.res.manifest.days["2026-06-10"]?.events?.map((c) => c.chunk_id);
    expect(ids3).not.toEqual(ids1);
  });

  it("handles U+2028 and U+2029 inside JSON strings via addFile, in-memory sort, and external merge-sort (N1)", async () => {
    const dir = await makeTempDir();
    const u2028 = sampleEvent("ev-u2028", "2026-06-10", "Note", {
      properties: { text: "line one\u2028line two", $lib: "posthog-js" },
    });
    const u2029 = sampleEvent("ev-u2029", "2026-06-10", "Note", {
      properties: { text: "para one\u2029para two", $lib: "posthog-js" },
    });
    const input = join(dir, "unicode-sep.jsonl");
    // Raw unescaped U+2028 and U+2029 inside JSON string values (valid JSON; Node readline breaks on these!).
    await writeFile(input, `${JSON.stringify(u2028)}\n${JSON.stringify(u2029)}\n`, "utf-8");

    for (const sortBudget of [1024 * 1024, 128]) {
      const store = new MemoryObjectStore();
      const stager = new ImportStager({
        runId: `run-u-${sortBudget}`,
        projectId: "my-app",
        allowedWindow: allowedDayWindow(NOW, 365),
        store,
        maxInMemorySortBytes: sortBudget,
        spoolParentDir: dir,
      });
      const rowsRead = await stager.addFile(input);
      expect(rowsRead).toBe(2);
      const res = await stager.finalize();
      expect(res.counts.acceptedEvents).toBe(2);
      const chunkKey = res.manifest.days["2026-06-10"]?.events?.[0]?.key as string;
      const lines = gunzipSync(store.objects.get(chunkKey)?.data as Uint8Array)
        .toString("utf-8")
        .trim()
        .split("\n");
      expect(lines).toHaveLength(2);
      const parsed0 = JSON.parse(lines[0] as string);
      const parsed1 = JSON.parse(lines[1] as string);
      expect(JSON.parse(parsed0.properties).text).toBe("line one\u2028line two");
      expect(JSON.parse(parsed1.properties).text).toBe("para one\u2029para two");
    }
  });

  it("streams .jsonl and .jsonl.gz, counts discards/rejects/out-of-window, and deduplicates loss UUIDs (M2)", async () => {
    const dir = await makeTempDir();
    const ev1 = sampleEvent("ev-1", "2026-06-10", "Signed Up");
    const ev2 = sampleEvent("ev-2", "2026-06-10", "$identify", {
      distinct_id: "user-1",
      properties: {
        $anon_distinct_id: "anon-1",
        $lib: "posthog-react-native",
        $lib_version: "4.0.0",
      },
    });
    const snap1 = sampleEvent("ev-snap", "2026-06-10", "$snapshot");
    const snapDup = sampleEvent("ev-snap", "2026-06-10", "$snapshot"); // duplicate discarded UUID!
    const badUuid = { ...sampleEvent("ev-bad", "2026-06-10"), uuid: "" };
    const openDay = sampleEvent("ev-open", "2026-06-14", "Recent");
    const oldDay = sampleEvent("ev-old", "2025-01-01", "Ancient");

    const fileA = join(dir, "a.jsonl");
    const fileB = join(dir, "b.jsonl.gz");
    await writeFile(
      fileA,
      `${[ev1, snap1, snapDup, openDay].map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
    await writeFile(
      fileB,
      gzipSync(Buffer.from(`${[ev2, badUuid, oldDay].map((r) => JSON.stringify(r)).join("\n")}\n`)),
    );

    const files = await resolveInputFiles([dir]);
    expect(files).toEqual([fileA, fileB]);

    const store = new MemoryObjectStore();
    const stager = new ImportStager({
      runId: "run-counts",
      projectId: "my-app",
      allowedWindow: allowedDayWindow(NOW, 365),
      store,
      trackVerifyCounts: true,
    });
    for (const f of files) await stager.addFile(f);
    const res = await stager.finalize();

    expect(res.counts.totalInputRows).toBe(7);
    expect(res.counts.acceptedEvents).toBe(2);
    expect(res.counts.acceptedEdges).toBe(1);
    expect(res.counts.discarded).toEqual({ "posthog.snapshot": 2 });
    // M2: Distinct explained loss for `$snapshot` is 1 (not 2!), because both rows had UUID `ev-snap`.
    expect(res.explainedLossByDayEvent.get("2026-06-10\0$snapshot")).toBe(1);
    expect(res.counts.rejected).toEqual({ "posthog.import_uuid_missing": 1 });
    expect(res.counts.outOfWindow).toEqual({ open_partition: 1, too_old: 1 });
  });

  it("cleans up uploaded chunks if staging fails mid-upload (H5)", async () => {
    const store = new MemoryObjectStore();
    store.failOnPutCall = 2; // chunk 1 uploads, chunk 2 fails!
    const stager = new ImportStager({
      runId: "run-orphan",
      projectId: "my-app",
      allowedWindow: allowedDayWindow(NOW, 365),
      store,
      maxChunkRows: 1,
    });
    await stager.addEvent(sampleEvent("o1", "2026-06-10"));
    await stager.addEvent(sampleEvent("o2", "2026-06-10"));
    await expect(stager.finalize()).rejects.toThrow(/simulated R2 PUT failure/);
    expect(store.objects.size).toBe(1);
    const cleaned = await stager.cleanupUploaded();
    expect(cleaned).toBe(1);
    expect(store.objects.size).toBe(0);
  });

  it("writes zero objects in dryRun mode", async () => {
    const store = new MemoryObjectStore();
    const stager = new ImportStager({
      runId: "run-dry",
      projectId: "my-app",
      allowedWindow: allowedDayWindow(NOW, 365),
      store,
      dryRun: true,
    });
    await stager.addEvent(sampleEvent("ev-dry-1", "2026-06-10"));
    const res = await stager.finalize();
    expect(res.counts.acceptedEvents).toBe(1);
    expect(res.totalChunks).toBe(1);
    expect(store.putCalls).toBe(0);
    expect(store.objects.size).toBe(0);
  });
});

describe("watermark (M3 + L8)", () => {
  const scope = {
    posthogHost: "https://us.posthog.com",
    posthogProjectId: "42",
    hapsuProjectId: "my-app",
  };

  it("creates, advances contiguously, refuses to jump over gaps, and scopes by host+project", async () => {
    const store = new MemoryObjectStore();
    expect(await readWatermark(store, scope)).toBeNull();

    // Ambiguous hyphenated IDs get distinct hashed keys (L8).
    expect(
      watermarkKey({
        posthogHost: "https://us.posthog.com",
        posthogProjectId: "a-b",
        hapsuProjectId: "c",
      }),
    ).not.toBe(
      watermarkKey({
        posthogHost: "https://us.posthog.com",
        posthogProjectId: "a",
        hapsuProjectId: "b-c",
      }),
    );
    expect(
      watermarkKey({
        posthogHost: "https://us.posthog.com",
        posthogProjectId: "42",
        hapsuProjectId: "my-app",
      }),
    ).not.toBe(
      watermarkKey({
        posthogHost: "https://eu.posthog.com",
        posthogProjectId: "42",
        hapsuProjectId: "my-app",
      }),
    );

    const r1 = await advanceWatermark(store, {
      ...scope,
      coveredFromDay: "2026-06-01",
      completedThroughDay: "2026-06-10",
      runId: "run-1",
      now: NOW,
    });
    expect(r1.advanced).toBe(true);
    expect(r1.watermark?.last_completed_day).toBe("2026-06-10");

    // Non-contiguous gap (from 2026-06-12 skips 2026-06-11) MUST NOT jump watermark!
    const rGap = await advanceWatermark(store, {
      ...scope,
      coveredFromDay: "2026-06-12",
      completedThroughDay: "2026-06-12",
      runId: "run-gap",
      now: NOW,
    });
    expect(rGap.advanced).toBe(false);
    expect(rGap.skippedReason).toBe("non_contiguous_gap");
    expect(rGap.watermark?.last_completed_day).toBe("2026-06-10");

    // Older backfill MUST NOT move watermark backwards.
    const rBack = await advanceWatermark(store, {
      ...scope,
      coveredFromDay: "2026-06-01",
      completedThroughDay: "2026-06-05",
      runId: "run-back",
      now: NOW,
    });
    expect(rBack.advanced).toBe(false);
    expect(rBack.skippedReason).toBe("already_ahead");

    // Contiguous run starting at 2026-06-11 advances cleanly to 2026-06-12.
    const r2 = await advanceWatermark(store, {
      ...scope,
      coveredFromDay: "2026-06-11",
      completedThroughDay: "2026-06-12",
      runId: "run-2",
      now: NOW,
    });
    expect(r2.advanced).toBe(true);
    expect(r2.watermark?.last_completed_day).toBe("2026-06-12");
  });
});

describe("verify reconciliation", () => {
  it("slices Basin SQL queries, fails on truncated PostHog or Basin results, and reconciles discards/surpluses", async () => {
    const queries: string[] = [];
    const engine: QueryEngine = {
      explain: async () => {
        throw new Error("unused");
      },
      query: async (sql) => {
        queries.push(sql);
        const rows =
          queries.length === 1
            ? [
                ["2026-05-01", "Clicked", 10],
                ["2026-05-01", "LiveExtra", 5],
              ]
            : [["2026-06-05", "Clicked", 3]];
        return {
          ok: true,
          value: {
            columns: [
              { name: "day", type: "date" },
              { name: "event_name", type: "string" },
              { name: "events", type: "int64" },
            ],
            rows,
            elapsedMs: 1,
            metrics: { bytesScanned: 0, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
          },
        };
      },
    };

    const { counts: hapsuCounts, truncatedSlices } = await queryHapsuEventCountsByDay({
      engine,
      namespace: "hapsu",
      projectId: "my-app",
      fromDay: "2026-05-01",
      toDay: "2026-06-05",
    });
    expect(queries).toHaveLength(2);

    const okReport = reconcileCounts({
      sourceKind: "posthog-hogql",
      fromDay: "2026-05-01",
      toDay: "2026-06-05",
      sourceCounts: new Map([
        ["2026-05-01\0Clicked", 10],
        ["2026-05-01\0$snapshot", 4],
        ["2026-06-05\0Clicked", 3],
      ]),
      explainedLoss: new Map([["2026-05-01\0$snapshot", 4]]),
      expectedDistinct: new Map([
        ["2026-05-01\0Clicked", 10],
        ["2026-06-05\0Clicked", 3],
      ]),
      hapsuCounts,
      truncatedSlices,
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.surpluses[0]).toMatchObject({ eventName: "LiveExtra", extra: 5 });

    // Truncated PostHog HogQL slice MUST fail verification (M2).
    const truncReport = reconcileCounts({
      sourceKind: "posthog-hogql",
      fromDay: "2026-05-01",
      toDay: "2026-06-05",
      sourceCounts: new Map([["2026-05-01\0Clicked", 10]]),
      explainedLoss: new Map(),
      expectedDistinct: new Map([["2026-05-01\0Clicked", 10]]),
      hapsuCounts,
      truncatedSlices: ["posthog:2026-05-15..2026-05-28"],
    });
    expect(truncReport.ok).toBe(false);
  });

  it("reports small PostHog export omissions (<=2%) without failing when Hapsu loss is 0, and fails hard on >2% or any Hapsu loss", () => {
    // 0.3% PostHog export omission (3 out of 1000), 0 Hapsu loss -> PASS with exportOmissions reported.
    const smallGap = reconcileCounts({
      sourceKind: "posthog-hogql",
      fromDay: "2026-11-25",
      toDay: "2026-11-25",
      sourceCounts: new Map([["2026-11-25\0$screen", 1000]]),
      explainedLoss: new Map(),
      expectedDistinct: new Map([["2026-11-25\0$screen", 997]]),
      hapsuCounts: new Map([["2026-11-25\0$screen", 997]]),
      truncatedSlices: [],
    });
    expect(smallGap.ok).toBe(true);
    expect(smallGap.mismatches).toHaveLength(0);
    expect(smallGap.totalExportOmissions).toBe(3);
    expect(smallGap.exportOmissions).toHaveLength(1);

    // 5% PostHog export omission -> exceeds 2% safety ceiling -> FAIL hard!
    const largeGap = reconcileCounts({
      sourceKind: "posthog-hogql",
      fromDay: "2026-11-25",
      toDay: "2026-11-25",
      sourceCounts: new Map([["2026-11-25\0$screen", 1000]]),
      explainedLoss: new Map(),
      expectedDistinct: new Map([["2026-11-25\0$screen", 950]]),
      hapsuCounts: new Map([["2026-11-25\0$screen", 950]]),
      truncatedSlices: [],
    });
    expect(largeGap.ok).toBe(false);
    expect(largeGap.mismatches).toHaveLength(1);
    expect(largeGap.mismatches[0]?.reason).toBe("source_export_mismatch");

    // Even 1 row lost between PostHog export and Hapsu -> ALWAYS FAIL hard!
    const hapsuLoss = reconcileCounts({
      sourceKind: "posthog-hogql",
      fromDay: "2026-11-25",
      toDay: "2026-11-25",
      sourceCounts: new Map([["2026-11-25\0$screen", 1000]]),
      explainedLoss: new Map(),
      expectedDistinct: new Map([["2026-11-25\0$screen", 997]]),
      hapsuCounts: new Map([["2026-11-25\0$screen", 996]]),
      truncatedSlices: [],
    });
    expect(hapsuLoss.ok).toBe(false);
    expect(hapsuLoss.mismatches[0]?.reason).toBe("missing_in_hapsu");
  });
});

describe("Workflow helpers (M4 + N2)", () => {
  it("handles errored status, timeout with --attach hint, and surfaces 409 instead of blindly reattaching", async () => {
    // 409 on trigger surfaces ApiError (callers generate fresh instance IDs per attempt; N2).
    const api409 = new CloudflareApi("tok", "acct-1", async () =>
      Response.json(
        { success: false, errors: [{ code: 10000, message: "already exists" }] },
        { status: 409 },
      ),
    );
    await expect(
      runImportWorkflow({
        api: api409,
        workflowName: "hapsu-x-jobs-import",
        instanceId: "run-409",
        params: { runId: "run-409" },
        sleep: async () => {},
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow(/HTTP 409/);

    // Errored workflow throws ImportWorkflowError.
    const apiErr = new CloudflareApi("tok", "acct-1", async () =>
      Response.json({
        success: true,
        result: { status: "errored", error: { message: "lease lost" }, steps: [] },
      }),
    );
    await expect(
      followImportWorkflow({
        api: apiErr,
        workflowName: "hapsu-x-jobs-import",
        instanceId: "run-err",
        sleep: async () => {},
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow(ImportWorkflowError);

    // Timeout surfaces `--attach <id>` hint.
    let tick = 0;
    const apiTimeout = new CloudflareApi("tok", "acct-1", async () =>
      Response.json({ success: true, result: { status: "running", steps: [] } }),
    );
    await expect(
      followImportWorkflow({
        api: apiTimeout,
        workflowName: "hapsu-x-jobs-import",
        instanceId: "run-slow",
        sleep: async () => {
          tick += 100;
        },
        now: () => tick,
        pollIntervalMs: 10,
        timeoutMs: 50,
      }),
    ).rejects.toThrow(/--attach run-slow/);
  });
});

describe("R2Store retry (H5)", () => {
  it("retries transient 503 on PUT and succeeds", async () => {
    let calls = 0;
    const r2 = new R2Store({
      accountId: "acct-1",
      bucket: "test-bucket",
      prefix: "import/",
      credentials: { accessKeyId: "k", secretAccessKey: "s" },
      retry: { sleep: async () => {}, maxAttempts: 3 },
      fetch: async () => {
        calls++;
        if (calls === 1) return new Response("unavailable", { status: 503 });
        return new Response(null, { status: 200, headers: { etag: '"abc"' } });
      },
    });
    const etag = await r2.put("r1/chunks/c1.jsonl.gz", new Uint8Array([1, 2, 3]), {
      contentType: "application/gzip",
    });
    expect(etag).toBe('"abc"');
    expect(calls).toBe(2);
  });
});

describe("hapsu import posthog CLI end-to-end", () => {
  it("runs superset API export across boundary timestamps -> staging -> workflow -> watermark -> --verify -> noop re-run", async () => {
    const store = new MemoryObjectStore();
    const posthogKey = "phx_cli_e2e_secret_0001";
    const cfToken = "cf_cli_e2e_secret_0002";

    // H1 boundary scenario: event `e-boundary` has created_at 23:59:59 on 2026-06-11, but PostHog
    // only exports it inside the 2026-06-12 superset margin! Superset [from-1, to+1] captures it!
    const partGz = gzipSync(
      Buffer.from(
        `${[
          sampleEvent("e1", "2026-06-10", "App Opened"),
          sampleEvent("e2", "2026-06-10", "$snapshot"),
          sampleEvent("e-boundary", "2026-06-11", "Purchase", {
            timestamp: "2026-06-11T23:59:58.000000Z",
            created_at: "2026-06-11T23:59:59.000000Z",
          }),
          // Padding row from superset +1 day (2026-06-13 open partition) -> cleanly ignored as open_partition.
          sampleEvent("e-pad", "2026-06-13", "Future"),
        ]
          .map((r) => JSON.stringify(r))
          .join("\n")}\n`,
        "utf-8",
      ),
    );

    const exportIntervals: { start: string; end: string }[] = [];
    const wfTriggered: { params: Record<string, unknown> }[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.includes("/file_download_batch_exports/") && method === "POST") {
        const body = JSON.parse(String(init?.body));
        exportIntervals.push({ start: body.data_interval_start, end: body.data_interval_end });
        return Response.json({
          id: "ph-run-1",
          status: "Completed",
          files: ["p1"],
          records_completed: 4,
        });
      }
      if (url.includes("/download/p1/")) {
        return new Response(partGz, { status: 200 });
      }
      if (url.includes("/api/projects/99/query/")) {
        return Response.json({
          results: [
            ["2026-06-10", "App Opened", 1],
            ["2026-06-10", "$snapshot", 1],
            ["2026-06-11", "Purchase", 1],
          ],
        });
      }
      // Cloudflare Workflows preflight + trigger + poll
      if (url.endsWith("/workflows/hapsu-prod-abc123-jobs-import") && method === "GET") {
        return Response.json({ success: true, result: { name: "hapsu-prod-abc123-jobs-import" } });
      }
      if (url.includes("/workflows/hapsu-prod-abc123-jobs-import/instances") && method === "POST") {
        const body = JSON.parse(String(init?.body));
        wfTriggered.push({ params: body.params });
        return Response.json({ success: true, result: { id: body.instance_id } });
      }
      if (url.includes("/workflows/hapsu-prod-abc123-jobs-import/instances/") && method === "GET") {
        return Response.json({
          success: true,
          result: {
            status: "complete",
            output: { status: "loaded", daysLoaded: 2, rowsLoaded: 2 },
            steps: [],
          },
        });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 404 });
    };

    const fakeEngine: QueryEngine = {
      explain: async () => {
        throw new Error("unused");
      },
      query: async () => ({
        ok: true,
        value: {
          columns: [
            { name: "day", type: "date" },
            { name: "event_name", type: "string" },
            { name: "events", type: "int64" },
          ],
          rows: [
            ["2026-06-10", "App Opened", 1],
            ["2026-06-11", "Purchase", 1],
          ],
          elapsedMs: 1,
          metrics: { bytesScanned: 0, filesScanned: 1, storageRequests: 1, cacheHits: 0 },
        },
      }),
    };

    const { io, stdout, stderr } = makeIo({
      env: {
        POSTHOG_API_KEY: posthogKey,
        CLOUDFLARE_API_TOKEN: cfToken,
        CLOUDFLARE_ACCOUNT_ID: "acct-1",
      },
      fetch: fakeFetch,
    });

    const code = await importCommand(
      [
        "posthog",
        "--posthog-project",
        "99",
        "--project",
        "my-app",
        "--instance",
        "hapsu-prod-abc123",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-12",
        "--verify",
        "--json",
      ],
      io,
      {
        createStore: async () => store,
        createQueryEngine: () => fakeEngine,
        workflowPollIntervalMs: 1,
      },
    );

    expect(code, stderr()).toBe(EXIT_OK);
    expect(stdout()).not.toContain(posthogKey);
    expect(stdout()).not.toContain(cfToken);
    // H1: Superset interval requested [2026-06-09, 2026-06-14) for [--from 2026-06-10, --to 2026-06-12]
    expect(exportIntervals).toEqual([
      { start: "2026-06-09T00:00:00Z", end: "2026-06-14T00:00:00Z" },
    ]);
    // L7: retentionDays NOT passed when --retention-days wasn't explicit
    expect(wfTriggered[0]?.params.retentionDays).toBeUndefined();

    const report = JSON.parse(stdout());
    expect(report.ok).toBe(true);
    expect(report.status).toBe("imported");
    expect(report.staging.counts.acceptedEvents).toBe(2);
    expect(report.staging.counts.discarded).toEqual({ "posthog.snapshot": 1 });
    expect(report.verify.ok).toBe(true);
    expect(report.watermark.last_completed_day).toBe("2026-06-12");

    // Repeat run without --from sees watermark through 2026-06-12 -> up_to_date noop!
    const run2 = makeIo({
      env: {
        POSTHOG_API_KEY: posthogKey,
        CLOUDFLARE_API_TOKEN: cfToken,
        CLOUDFLARE_ACCOUNT_ID: "acct-1",
      },
      fetch: fakeFetch,
    });
    const code2 = await importCommand(
      [
        "posthog",
        "--posthog-project",
        "99",
        "--project",
        "my-app",
        "--instance",
        "hapsu-prod-abc123",
        "--json",
      ],
      run2.io,
      { createStore: async () => store },
    );
    expect(code2).toBe(EXIT_OK);
    expect(JSON.parse(run2.stdout()).status).toBe("up_to_date");
  });

  it("does NOT advance watermark when PostHog export returns 0 rows (M3)", async () => {
    const store = new MemoryObjectStore();
    const fakeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/workflows/hapsu-prod-abc123-jobs-import")) {
        return Response.json({ success: true, result: { name: "hapsu-prod-abc123-jobs-import" } });
      }
      if (url.includes("/file_download_batch_exports/") && init?.method === "POST") {
        return Response.json({
          id: "ph-empty",
          status: "Completed",
          files: [],
          records_completed: 0,
        });
      }
      return new Response("not found", { status: 404 });
    };
    const { io, stdout, stderr } = makeIo({
      env: { POSTHOG_API_KEY: "phx_k", CLOUDFLARE_API_TOKEN: "cf_k", CLOUDFLARE_ACCOUNT_ID: "a1" },
      fetch: fakeFetch,
    });
    const code = await importCommand(
      [
        "posthog",
        "--posthog-project",
        "99",
        "--project",
        "my-app",
        "--instance",
        "hapsu-prod-abc123",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--json",
      ],
      io,
      { createStore: async () => store },
    );
    expect(code, stderr()).toBe(EXIT_OK);
    const out = JSON.parse(stdout());
    expect(out.status).toBe("empty");
    expect(out.watermark).toBeUndefined();
    expect(out.watermark_note).toContain("0 rows");
    expect(store.objects.size).toBe(0);
  });

  it("fails upfront on missing CF/SQL tokens BEFORE calling PostHog, and rejects conflicting flags / future --now (H5, L4, L5)", async () => {
    let posthogCalled = false;
    const { io } = makeIo({
      env: { POSTHOG_API_KEY: "phx_k", CLOUDFLARE_ACCOUNT_ID: "acct-1" }, // missing CLOUDFLARE_API_TOKEN!
      fetch: async () => {
        posthogCalled = true;
        return new Response("should not be called", { status: 500 });
      },
    });
    const code = await main(
      [
        "import",
        "posthog",
        "--posthog-project",
        "99",
        "--project",
        "my-app",
        "--instance",
        "hapsu-prod-abc123",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
      ],
      io,
    );
    expect(code).toBe(EXIT_USAGE);
    expect(posthogCalled).toBe(false);

    // Conflicting --verify + --dry-run (L4)
    const cConflict = await main(
      [
        "import",
        "posthog",
        "--from-files",
        "/tmp/x",
        "--project",
        "my-app",
        "--dry-run",
        "--verify",
      ],
      makeIo().io,
    );
    expect(cConflict).toBe(EXIT_USAGE);

    // Future --now rejected upfront (L5)
    const cFuture = await main(
      [
        "import",
        "posthog",
        "--from-files",
        "/tmp/x",
        "--project",
        "my-app",
        "--dry-run",
        "--now",
        "2026-06-16T00:00:00Z",
      ],
      makeIo().io,
    );
    expect(cFuture).toBe(EXIT_USAGE);
  });

  it("retries --load-staged after an errored attempt and allows --run-id reuse with fresh Workflow instance IDs (N2 + M4)", async () => {
    const dir = await makeTempDir();
    const input = join(dir, "events.jsonl");
    await writeFile(input, `${JSON.stringify(sampleEvent("r-1", "2026-06-10", "LoadMe"))}\n`);

    const instances = new Map<string, { status: string; params: Record<string, unknown> }>();
    const createdIds: string[] = [];
    const fakeFetch: typeof fetch = async (urlRaw, init) => {
      const url =
        typeof urlRaw === "string"
          ? urlRaw
          : urlRaw instanceof URL
            ? urlRaw.toString()
            : urlRaw.url;
      if (
        url.endsWith("/workflows/hapsu-prod-abc123-jobs-import") &&
        (init?.method ?? "GET") === "GET"
      ) {
        return Response.json({ success: true, result: { name: "hapsu-prod-abc123-jobs-import" } });
      }
      if (init?.method === "POST" && url.includes("/instances")) {
        const body = JSON.parse(String(init.body));
        if (instances.has(body.instance_id)) {
          return Response.json(
            { success: false, errors: [{ code: 10000, message: "already exists" }] },
            { status: 409 },
          );
        }
        createdIds.push(body.instance_id);
        // First trigger errors (e.g. GDPR held the lease); subsequent triggers complete!
        const status = createdIds.length === 1 ? "errored" : "complete";
        instances.set(body.instance_id, { status, params: body.params });
        return Response.json({ success: true, result: { id: body.instance_id } });
      }
      if ((init?.method ?? "GET") === "GET" && url.includes("/instances/")) {
        const id = url.split("/instances/")[1] as string;
        const entry = instances.get(id);
        return Response.json({
          success: true,
          result: {
            status: entry?.status ?? "complete",
            ...(entry?.status === "errored"
              ? { error: { message: "lease held by gdpr" } }
              : { output: { rowsLoaded: 1 } }),
            steps: [],
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const store = new MemoryObjectStore();
    const env = { CLOUDFLARE_API_TOKEN: "cf_k", CLOUDFLARE_ACCOUNT_ID: "acct-1" };

    // Attempt 1 with explicit --run-id "fixed-run": Workflow errors!
    const run1 = makeIo({ env, fetch: fakeFetch });
    await expect(
      importCommand(
        [
          "posthog",
          "--from-files",
          input,
          "--project",
          "my-app",
          "--instance",
          "hapsu-prod-abc123",
          "--run-id",
          "fixed-run",
        ],
        run1.io,
        { createStore: async () => store, workflowPollIntervalMs: 1 },
      ),
    ).rejects.toThrow(/lease held by gdpr/);
    expect(createdIds).toHaveLength(1);
    expect(createdIds[0]).not.toBe("fixed-run");

    // Attempt 2: `--load-staged fixed-run` gets a FRESH instance ID (no 409!) and completes!
    const run2 = makeIo({ env, fetch: fakeFetch });
    const c2 = await importCommand(
      ["posthog", "--load-staged", "fixed-run", "--instance", "hapsu-prod-abc123", "--json"],
      run2.io,
      { workflowPollIntervalMs: 1 },
    );
    expect(c2, run2.stderr()).toBe(EXIT_OK);
    expect(createdIds).toHaveLength(2);
    expect(createdIds[1]).not.toBe(createdIds[0]);

    // Attempt 3: reusing `--run-id fixed-run` after completion triggers a NEW Workflow instance (does NOT falsely report success without loading!).
    const run3 = makeIo({ env, fetch: fakeFetch });
    const c3 = await importCommand(
      [
        "posthog",
        "--from-files",
        input,
        "--project",
        "my-app",
        "--instance",
        "hapsu-prod-abc123",
        "--run-id",
        "fixed-run",
        "--json",
      ],
      run3.io,
      { createStore: async () => store, workflowPollIntervalMs: 1 },
    );
    expect(c3, run3.stderr()).toBe(EXIT_OK);
    expect(createdIds).toHaveLength(3);
    expect(new Set(createdIds).size).toBe(3);

    // `--attach <instanceId>` polls the existing instance without triggering a new one.
    const rAttach = makeIo({ env, fetch: fakeFetch });
    const cAttach = await importCommand(
      ["posthog", "--attach", createdIds[1] as string, "--instance", "hapsu-prod-abc123", "--json"],
      rAttach.io,
      { workflowPollIntervalMs: 1 },
    );
    expect(cAttach, rAttach.stderr()).toBe(EXIT_OK);
    expect(createdIds).toHaveLength(3);
  });

  it("captures late-delivered events across two watermark runs when --export-lookback-days covers timestamp lag (N3)", async () => {
    const store = new MemoryObjectStore();
    // Simulate PostHog event-time export: an event occurred on 2026-06-06 (timestamp) but was
    // delivered offline on 2026-06-11 (created_at) -> 5-day lag across watermark boundary 2026-06-10!
    const evRun1 = sampleEvent("e-r1", "2026-06-10", "Early");
    const evLate = sampleEvent("e-late", "2026-06-11", "OfflineQueue", {
      timestamp: "2026-06-06T12:00:00.000000Z",
      created_at: "2026-06-11T08:00:00.000000Z",
    });

    // Event-time filter simulator: returns only rows whose `timestamp` lies in [intervalStart, intervalEnd).
    const allRows = [evRun1, evLate];
    const requestedStarts: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/workflows/hapsu-prod-abc123-jobs-import")) {
        return Response.json({ success: true, result: { name: "hapsu-prod-abc123-jobs-import" } });
      }
      if (url.includes("/file_download_batch_exports/") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        requestedStarts.push(body.data_interval_start);
        const id = `exp-${requestedStarts.length}`;
        const matching = allRows.filter(
          (r) =>
            String(r.timestamp) >= body.data_interval_start &&
            String(r.timestamp) < body.data_interval_end,
        );
        const gz = gzipSync(
          Buffer.from(
            matching.map((r) => JSON.stringify(r)).join("\n") + (matching.length ? "\n" : ""),
          ),
        );
        (fakeFetch as unknown as { parts: Map<string, Uint8Array> }).parts.set(id, gz);
        return Response.json({
          id,
          status: "Completed",
          files: matching.length > 0 ? ["p1"] : [],
          records_completed: matching.length,
        });
      }
      if (url.includes("/download/p1/")) {
        const m = url.match(/file_download_batch_exports\/([^/]+)\/download/);
        const gz = (fakeFetch as unknown as { parts: Map<string, Uint8Array> }).parts.get(
          m?.[1] ?? "",
        );
        return new Response(gz ? Buffer.from(gz) : new Uint8Array(), { status: 200 });
      }
      if (url.includes("/instances") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return Response.json({ success: true, result: { id: body.instance_id } });
      }
      if (url.includes("/instances/")) {
        return Response.json({
          success: true,
          result: { status: "complete", output: { rowsLoaded: 1 }, steps: [] },
        });
      }
      return new Response("not found", { status: 404 });
    };
    (fakeFetch as unknown as { parts: Map<string, Uint8Array> }).parts = new Map();

    const env = {
      POSTHOG_API_KEY: "phx_k",
      CLOUDFLARE_API_TOKEN: "cf_k",
      CLOUDFLARE_ACCOUNT_ID: "a1",
    };
    // Run 1 imports through 2026-06-10 -> advances watermark to 2026-06-10 (e-late's created_at is 2026-06-11, so Run 1 excludes it).
    const r1 = makeIo({ env, fetch: fakeFetch });
    const c1 = await importCommand(
      [
        "posthog",
        "--posthog-project",
        "99",
        "--project",
        "my-app",
        "--instance",
        "hapsu-prod-abc123",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-10",
        "--json",
      ],
      r1.io,
      { createStore: async () => store, workflowPollIntervalMs: 1 },
    );
    expect(c1, r1.stderr()).toBe(EXIT_OK);
    expect(JSON.parse(r1.stdout()).staging.counts.acceptedEvents).toBe(1);

    // Run 2 starts automatically at 2026-06-11 with `--export-lookback-days 5`: lookback reaches 2026-06-06 and captures e-late!
    const r2 = makeIo({ env, fetch: fakeFetch });
    const c2 = await importCommand(
      [
        "posthog",
        "--posthog-project",
        "99",
        "--project",
        "my-app",
        "--instance",
        "hapsu-prod-abc123",
        "--export-lookback-days",
        "5",
        "--json",
      ],
      r2.io,
      { createStore: async () => store, workflowPollIntervalMs: 1 },
    );
    expect(c2, r2.stderr()).toBe(EXIT_OK);
    const out2 = JSON.parse(r2.stdout());
    expect(out2.staging.counts.acceptedEvents).toBe(1);
    expect(out2.staging.days).toEqual(["2026-06-11"]);
  });

  it("supports --from-files without POSTHOG_API_KEY and refuses open-partition --to via main()", async () => {
    const dir = await makeTempDir();
    const input = join(dir, "events.jsonl");
    await writeFile(input, `${JSON.stringify(sampleEvent("f1", "2026-06-10", "Login"))}\n`);

    const dryRun = makeIo();
    const code = await main(
      ["import", "posthog", "--from-files", input, "--project", "my-app", "--dry-run", "--json"],
      dryRun.io,
    );
    expect(code, dryRun.stderr()).toBe(EXIT_OK);
    const out = JSON.parse(dryRun.stdout());
    expect(out.status).toBe("dry_run");
    expect(out.staging.counts.acceptedEvents).toBe(1);

    const badRange = makeIo();
    const badCode = await main(
      [
        "import",
        "posthog",
        "--from-files",
        input,
        "--project",
        "my-app",
        "--from",
        "2026-06-10",
        "--to",
        "2026-06-14",
        "--dry-run",
      ],
      badRange.io,
    );
    expect(badCode).toBe(EXIT_USAGE);
    expect(badRange.stderr()).toContain("open partition");
  });

  it("supports guided interactive prompts and aborts cleanly when cancelled", async () => {
    const dir = await makeTempDir();
    const input = join(dir, "events.jsonl");
    await writeFile(input, `${JSON.stringify(sampleEvent("g1", "2026-06-10", "Guided"))}\n`);

    const notes: string[] = [];
    const fakeSpinner = (): SpinnerHandle => ({
      stop: () => {},
      error: () => {},
      cancel: () => {},
    });
    const makeUi = (confirmAnswer: boolean): WizardUi => {
      let textIdx = 0;
      const textAnswers = [input, "my-app"];
      return {
        intro: () => {},
        outro: () => {},
        cancel: () => {},
        note: (body) => {
          notes.push(body);
        },
        link: () => {},
        info: () => {},
        success: () => {},
        step: () => {},
        warn: () => {},
        error: () => {},
        spinner: fakeSpinner,
        select: async <T extends string>() => "files" as T,
        text: async () => textAnswers[textIdx++] ?? "",
        confirm: async () => confirmAnswer,
        password: async () => "",
        waitForCondition: async () => ({ kind: "cancelled" }),
      };
    };

    const declined = makeIo({ interactive: true });
    const c1 = await importCommand(["posthog", "--dry-run"], declined.io, { ui: makeUi(false) });
    expect(c1).toBe(EXIT_FAILED);
    expect(notes.length).toBeGreaterThan(0);

    const accepted = makeIo({ interactive: true });
    const c2 = await importCommand(["posthog", "--dry-run"], accepted.io, { ui: makeUi(true) });
    expect(c2).toBe(EXIT_OK);
    expect(accepted.stdout()).toContain("PostHog import: dry_run");
  });
});

// --- Cross-language TS (X3) -> Python (X2) PyIceberg parity test -----------------------------

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CONTAINER = `${ROOT}apps/jobs/container`;
const CHECK_SCRIPT = fileURLToPath(new URL("./import_load_check.py", import.meta.url));

function canRunPythonImportLoad(): boolean {
  const probe = spawnSync(
    "uv",
    [
      "run",
      "--project",
      CONTAINER,
      "--frozen",
      "--offline",
      "--quiet",
      "python",
      "-c",
      "import hapsu_jobs.import_load",
    ],
    { encoding: "utf8" },
  );
  return probe.status === 0;
}

const hasPyIceberg = canRunPythonImportLoad();

describe.skipIf(!hasPyIceberg)("X3 TS stager -> X2 Python import_load PyIceberg parity", () => {
  it("loads chunks and manifest staged by ImportStager into PyIceberg and skips them on repeat", async () => {
    const tmp = await makeTempDir("hapsu-x3-parity-");
    const importDir = join(tmp, "import");
    const runId = "parity-run-1";
    const store = new DiskObjectStore(importDir);

    const stager = new ImportStager({
      runId,
      projectId: "my-app",
      allowedWindow: allowedDayWindow(NOW, 365),
      store,
    });
    await stager.addEvent(sampleEvent("ev-py-1", "2026-06-10", "Checkout Started"));
    await stager.addEvent(
      sampleEvent("ev-py-2", "2026-06-10", "$identify", {
        distinct_id: "acct-42",
        properties: {
          $anon_distinct_id: "anon-42",
          $lib: "posthog-react-native",
          $lib_version: "4.0.0",
        },
      }),
    );
    await stager.addEvent(sampleEvent("ev-py-3", "2026-06-11", "Order Paid"));
    const staged = await stager.finalize();
    expect(staged.days).toEqual(["2026-06-10", "2026-06-11"]);

    const py = spawnSync(
      "uv",
      ["run", "--project", CONTAINER, "--frozen", "--offline", "--quiet", "python", CHECK_SCRIPT],
      {
        input: JSON.stringify({
          src: `${CONTAINER}/src`,
          tmp_dir: tmp,
          import_dir: importDir,
          run_id: runId,
          now: NOW.toISOString(),
          schema_dir: `${ROOT}packages/schema/tables`,
        }),
        encoding: "utf8",
      },
    );
    expect(py.status, py.stderr).toBe(0);
    const out = JSON.parse(py.stdout);
    expect(out.ok).toBe(true);
    expect(out.plan1.status).toBe("planned");
    expect(out.plan1.days).toEqual(["2026-06-10", "2026-06-11"]);
    expect(out.events_rows).toBe(3);
    expect(out.edges_rows).toBe(1);
    expect(out.event_ids).toEqual(["ev-py-1", "ev-py-2", "ev-py-3"]);
    expect(out.plan2.status).toBe("noop");
    expect(out.plan2.pending_chunks).toBe(0);
  });
});

describe("CloudflareApi workflow helpers", () => {
  it("sends instance_id + params to /workflows/<name>/instances", async () => {
    let capturedBody: unknown;
    const api = new CloudflareApi("tok", "acct-1", async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body));
      return Response.json({ success: true, result: { id: "inst-1" } });
    });
    const id = await api.triggerWorkflow("hapsu-x-jobs-import", "inst-1", { runId: "r1" });
    expect(id).toBe("inst-1");
    expect(capturedBody).toEqual({ instance_id: "inst-1", params: { runId: "r1" } });
  });
});
