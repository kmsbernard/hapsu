// Local end-to-end rehearsal of the whole harness, including the parts that need tables.
//
// A proxy sits between the generator and `wrangler dev` and stands in for Pipelines + Basin:
// every request is forwarded to the real local Worker, and when the Worker answers 2xx the proxy
// runs the same adapters on the same body to find the rows the Worker sent, and stores them in
// an in-memory table that becomes visible after `--delay` seconds (Day 0: ~120 s in production).
// The generator polls it through test/fake-engine.ts (every statement through guardSql), and the
// verifier reconciles and writes the report. `--drop N` loses N acknowledged events on purpose
// to show that the report catches it.
//
// This proves the harness logic, not the platform: Miniflare's Pipelines binding discards rows.
//
//   wrangler dev on :8799 (README "Local rehearsal"), then
//   node --experimental-transform-types --no-warnings poc/2/local/e2e.ts [--drop 3] [--seconds 120]
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { posthogAdapter } from "../../../apps/ingest/src/adapters/posthog/index.ts";
import { segmentAdapter } from "../../../apps/ingest/src/adapters/segment/index.ts";
import { makeConfig } from "../lib/config.ts";
import { Generator } from "../lib/generator.ts";
import { Ledger, readLedger } from "../lib/ledger.ts";
import { readTail } from "../lib/metrics.ts";
import { reconcile } from "../lib/reconcile.ts";
import { reportJson, reportMarkdown } from "../lib/report.ts";
import { RunState } from "../lib/state.ts";
import { FakeEngine, type FakeRow } from "../test/fake-engine.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback: number) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const drop = flag("--drop", 0);
const seconds = flag("--seconds", 120);
const delayS = flag("--delay", 5);
// With --sendfail, local/sendfail-stub.ts must listen on :8798 with this proxy (:8797) upstream.
const sendfail = args.includes("--sendfail") ? "http://localhost:8798" : null;
const upstream = "http://localhost:8799";
const PORT = 8797;
const PROJECT = "p2soak";
const REPO = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "");

const rows: FakeRow[] = [];
let toDrop = drop;
const routes = [...segmentAdapter.ingestRoutes, ...posthogAdapter.ingestRoutes].map((r) => r);

const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string" && k !== "host" && k !== "connection") headers[k] = v;
  }
  const up = await fetch(upstream + (req.url ?? "/"), {
    method: req.method ?? "POST",
    headers,
    body,
  });
  const text = await up.text();
  if (up.ok) {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const route = routes.find((r) => r.path === path);
    if (route) {
      const info = {
        method: "POST",
        path,
        query: new URLSearchParams(),
        headers: new Headers(headers),
      };
      const raw = route.bodyEncoding(info) === "gzip" ? gunzipSync(body) : body;
      const parsed = route.parse(info, new Uint8Array(raw));
      if (parsed.ok) {
        const out = await route.normalize(parsed.payload, {
          projectId: PROJECT,
          receivedAt: new Date(),
          geo: null,
        });
        const now = Date.now();
        const visibleAt = now + delayS * 1000;
        for (const e of out.events) {
          // Lose acknowledged main-lane events on purpose, after some traffic has gone by.
          if (toDrop > 0 && e.event_id.includes("-e-") && rows.length > 2000) {
            toDrop--;
            continue;
          }
          rows.push({
            table: "events",
            project_id: PROJECT,
            event_id: e.event_id,
            ingestMs: now,
            visibleAt,
          });
        }
        for (const e of out.identityEdges) {
          rows.push({
            table: "identity_edges",
            project_id: PROJECT,
            event_id: e.event_id,
            ingestMs: now,
            visibleAt,
          });
        }
      }
    }
  }
  res.writeHead(up.status, { "content-type": "application/json" }).end(text);
});
await new Promise<void>((r) => server.listen(PORT, r));

const runDir = join(REPO, "poc", ".state", "p2-local", `e2e-drop${drop}`);
rmSync(runDir, { recursive: true, force: true });
mkdirSync(runDir, { recursive: true });
const runId = `p2e2e${String(drop).padStart(3, "0")}`.slice(0, 8);
const config = makeConfig({
  runId,
  mode: "short",
  startedAt: Date.now(),
  ingestUrl: `http://localhost:${PORT}`,
  sendfailUrl: sendfail,
  projectId: PROJECT,
  namespace: "hapsu",
  overrides: {
    durationS: seconds,
    burstOffsetS: Math.floor(seconds / 2),
    faultFirstAtS: 5,
    faultEveryS: Math.max(5, Math.floor((seconds * 0.7) / 11)),
    deployFirstAtS: Math.floor(seconds * 0.6),
    probeIntervalS: 3,
    pollIntervalS: 2,
    lateMarginS: 30,
    sendfailWindowS: 10,
  },
});
const ledgerPath = join(runDir, "ledger.jsonl");
const ledger = new Ledger(ledgerPath);
ledger.append({ t: "run", at: config.startedAt, config });
const engine = new FakeEngine(rows);
const inputs = {
  ingestUrl: config.ingestUrl,
  writeKey: "p2-local-key",
  floodWriteKey: "p2-local-flood",
  sendfailUrl: sendfail ?? undefined,
  sendfailBreakCmd: sendfail ? `curl -s -X POST ${sendfail}/__break` : undefined,
  sendfailRestoreCmd: sendfail ? `curl -s -X POST ${sendfail}/__restore` : undefined,
  deployCmd: "sleep 2",
  tailCmd: undefined,
  projectId: PROJECT,
  accountId: undefined,
  apiToken: undefined,
  sqlToken: undefined,
  bucket: undefined,
  namespace: "hapsu",
  workerScript: undefined,
  pipelineIds: [],
};
const state = RunState.fromRecords(readLedger(ledgerPath).records);
const result = await new Generator(state, ledger, { runDir, inputs, engine, repoRoot: REPO }).run();
ledger.close();
server.close();
console.log(`[e2e] generator ${result}; ${rows.length} rows stored; waiting ${delayS + 1} s`);
await new Promise((r) => setTimeout(r, (delayS + 1) * 1000));

const final = RunState.fromRecords(readLedger(ledgerPath).records);
const recon = await reconcile(final, engine);
const json = reportJson({
  state: final,
  recon,
  reconError: null,
  tail: readTail(join(runDir, "tail.jsonl"), PROJECT),
  workers: null,
  pipelines: null,
  generatedAt: new Date(),
});
writeFileSync(join(runDir, "report.json"), `${JSON.stringify(json, null, 2)}\n`);
writeFileSync(join(runDir, "report.md"), reportMarkdown(json));
const v = json.verdict as { code: string; failed_checks: string[] };
console.log(
  `[e2e] ${v.code} failed=${v.failed_checks.join(",")} lost=${recon.lanes.e.ackedMissing} statements=${engine.statements.length} -> ${runDir}/report.md`,
);
process.exit(0);
