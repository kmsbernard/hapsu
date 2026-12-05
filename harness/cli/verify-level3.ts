/**
 * Local Hapsu Worker runner & CLI glue for Ingest Level 3 (Check A) (§9, §9.1).
 * Protocol-agnostic: reads everything from `ServiceHarness.oracle` and `harness/credentials.json`.
 */
import fs from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import {
  type CheckAOracleExtension,
  type CheckAReport,
  type HapsuProbeResponse,
  type Probe,
  type RawRequest,
  runCheckA,
} from "../core/index.ts";
import credentials from "../credentials.json" with { type: "json" };

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const APP_DIR = path.join(REPO_ROOT, "apps/ingest");
const CAPTURE_WORKER = path.join(APP_DIR, "contract/capture/worker.ts");

function parseInspected(message: string): Record<string, unknown> | null {
  try {
    return runInNewContext(`(${message})`, Object.create(null), { timeout: 50 }) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

async function createLocalWorkerProbeRunner(): Promise<{
  run(probe: Probe, req: RawRequest): Promise<HapsuProbeResponse>;
  close(): Promise<void>;
}> {
  const { createTestHarness } = await import("wrangler");
  const harness = createTestHarness({
    root: APP_DIR,
    workers: [
      {
        configPath: "./wrangler.jsonc",
        secrets: { INGEST_WRITE_KEYS: JSON.stringify(credentials.writeKeys) },
        bindingOverrides: { EVENTS_STREAM: "l3-events", IDENTITY_EDGES_STREAM: "l3-edges" },
      },
      {
        config: {
          name: "l3-events",
          main: CAPTURE_WORKER,
          compatibility_date: "2026-11-01",
          vars: { STREAM: "events" },
        },
      },
      {
        config: {
          name: "l3-edges",
          main: CAPTURE_WORKER,
          compatibility_date: "2026-11-01",
          vars: { STREAM: "identity_edges" },
        },
      },
    ],
  });
  const { url } = await harness.listen();
  let logCursor = 0;

  return {
    async run(probe: Probe, req: RawRequest): Promise<HapsuProbeResponse> {
      const target = new URL(`${req.path}${req.query ? `?${req.query}` : ""}`, url);
      const res = await harness.fetch(target, {
        method: req.method,
        headers: { ...req.headers, "cf-connecting-ip": "192.0.2.10" },
        ...(req.body && req.body.length > 0 && req.method !== "GET"
          ? { body: Buffer.from(req.body) }
          : {}),
      });
      const text = await res.text();
      let body: unknown = null;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }

      await new Promise((r) => setTimeout(r, 150));
      const logs = harness.getLogs();
      const events: Record<string, unknown>[] = [];
      const identityEdges: Record<string, unknown>[] = [];
      let rejected: Record<string, number> = {};
      let discarded: Record<string, number> = {};

      for (const entry of logs.slice(logCursor)) {
        const msg = entry.message;
        if (msg.startsWith('{"msg":"contract.capture"')) {
          const parsed = JSON.parse(msg) as { stream: string; records: Record<string, unknown>[] };
          (parsed.stream === "events" ? events : identityEdges).push(...parsed.records);
        } else if (/^\{\s*msg: 'ingest\.request'/.test(msg)) {
          const parsed = parseInspected(msg);
          if (parsed?.rejected && typeof parsed.rejected === "object") {
            rejected = parsed.rejected as Record<string, number>;
          }
          if (parsed?.discarded && typeof parsed.discarded === "object") {
            discarded = parsed.discarded as Record<string, number>;
          }
        }
      }
      logCursor = logs.length;

      return {
        probeId: probe.id,
        status: res.status,
        body,
        events,
        identityEdges,
        rejected,
        discarded,
      };
    },
    async close(): Promise<void> {
      await harness.close();
    },
  };
}

export async function executeIngestLevel3(options: {
  readonly service: string;
  readonly oracle: CheckAOracleExtension;
  readonly mode: "observe" | "diff";
  readonly outJsonPath?: string | undefined;
}): Promise<CheckAReport> {
  const runId = `l3-${Date.now().toString(36)}`;
  let localRunner: Awaited<ReturnType<typeof createLocalWorkerProbeRunner>> | null = null;
  try {
    if (options.mode === "diff") {
      // Only boot Wrangler after oracle preflight passes!
      const pre = await options.oracle.preflight();
      if (!pre.ok) {
        return {
          service: options.service,
          mode: options.mode,
          runId,
          ranAt: new Date().toISOString(),
          verdict: pre.verdict === "PASS" ? "BLOCKED_ENV" : pre.verdict,
          detail: pre.detail,
          probes: [],
          unwaivedDifferences: [],
          waivedDifferences: [],
        };
      }
      localRunner = await createLocalWorkerProbeRunner();
    }

    const activeRunner = localRunner;
    const report = await runCheckA({
      service: options.service,
      oracle: options.oracle,
      mode: options.mode,
      runId,
      ...(activeRunner ? { runLocalHapsu: (p, r) => activeRunner.run(p, r) } : {}),
    });

    if (options.outJsonPath) {
      fs.writeFileSync(options.outJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    return report;
  } finally {
    await localRunner?.close();
  }
}
