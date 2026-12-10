import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  type BasinConfig,
  basinQuery,
  compareEngines,
  dumpedRow,
  dumpSql,
  type EngineResult,
  guideQueries,
  pinNow,
  type SqlQuery,
  summarize,
  unlimitedQueries,
} from "../quality/basin.ts";
import {
  buildScenario,
  CI_PERSONS,
  deliver,
  QUALITY_RENDERERS,
  QUESTIONS,
  type QuestionContext,
  type RenderedRequest,
} from "../quality/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DAY = 86_400_000;
const PAGE = 5000;

interface ReplayRecord {
  readonly persons: number;
  readonly seed?: number;
  readonly startMs: number;
  /** Protocols whose every request was accepted; `statuses` also has the failed ones. */
  readonly protocols: readonly string[];
  readonly sentFrom: string;
  readonly sentTo: string;
  readonly statuses: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

function flag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx === -1 ? undefined : args[idx + 1];
}

/** Protocols the record shows fully replayed: at least one request, and every one answered 200. */
function completedProtocols(record: ReplayRecord): string[] {
  return record.protocols.filter((p) => {
    const counts = Object.entries(record.statuses[p] ?? {}).filter(([, n]) => n > 0);
    return counts.length > 0 && counts.every(([status]) => status === "200");
  });
}

/** Protocols the record mentions that are not fully replayed. */
function incompleteProtocols(record: ReplayRecord): string[] {
  const done = new Set(completedProtocols(record));
  return [...new Set([...record.protocols, ...Object.keys(record.statuses)])].filter(
    (p) => !done.has(p),
  );
}

/** The renderers `--protocol` selects (all without it); null when it names none of them. */
function selectRenderers(args: readonly string[]): typeof QUALITY_RENDERERS | null {
  if (!args.includes("--protocol")) return QUALITY_RENDERERS;
  const protocol = flag(args, "--protocol");
  const selected = QUALITY_RENDERERS.filter((r) => r.protocol === protocol);
  if (selected.length > 0) return selected;
  console.error(
    `Unknown --protocol ${protocol ?? "(no value)"}: use one of ${QUALITY_RENDERERS.map((r) => r.protocol).join(", ")}.`,
  );
  return null;
}

const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const USAGE = `pnpm harness quality-basin replay --ingest-url URL --out DIR --confirm-live [--protocol P] [--persons N] [--seed N] [--rps N] [--concurrency N]
pnpm harness quality-basin query --out DIR [--protocol P] [--guide PATH]

Issue #67 phase 2: run the quality questions and the SQL guide's queries on a live instance's
Basin SQL and on DuckDB over the same rows, and report where the engines disagree
(harness/quality/README.md). replay sends traffic to a live ingest Worker; query reads rows and
runs SQL with BASIN_ACCOUNT_ID (or CLOUDFLARE_ACCOUNT_ID), BASIN_BUCKET (or HAPSU_BUCKET) and
BASIN_SQL_TOKEN (or CLOUDFLARE_API_TOKEN) from the environment.
A protocol with a request that was not answered 200 is sent again on the next replay into the same
DIR, and query does not compare it.
Exit: 0 engines agree, 1 a discrepancy, a failed or incomplete step, or a bad argument, 2 not run (credentials or uv missing).`;

/** `pnpm harness quality-basin replay|query ...` */
export async function runQualityBasin(args: readonly string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "replay") return await replay(rest);
  if (sub === "query") return await query(rest);
  console.error(USAGE);
  return 1;
}

async function replay(args: readonly string[]): Promise<number> {
  const ingestUrl = flag(args, "--ingest-url");
  const outArg = flag(args, "--out");
  if (!ingestUrl || !outArg || !args.includes("--confirm-live")) {
    console.error(
      `replay needs --ingest-url, --out and --confirm-live (it sends live traffic).\n\n${USAGE}`,
    );
    return 1;
  }
  if (!/^https:\/\//.test(ingestUrl)) {
    console.error(
      "--ingest-url must be an https:// URL of the disposable instance's ingest Worker",
    );
    return 1;
  }
  const renderers = selectRenderers(args);
  if (!renderers) return 1;
  const persons = Number(flag(args, "--persons") ?? CI_PERSONS);
  const seedArg = flag(args, "--seed");
  const rps = Number(flag(args, "--rps") ?? 20);
  if (!Number.isInteger(persons) || persons < 20 || !(rps > 0)) {
    console.error("--persons below 20, or a bad --rps.");
    return 1;
  }
  const concurrency = Number(flag(args, "--concurrency") ?? 8);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error("--concurrency must be a positive integer");
    return 1;
  }
  const out = path.resolve(outArg);
  fs.mkdirSync(out, { recursive: true });
  const replayFile = path.join(out, "replay.json");
  // Resuming into the same DIR keeps the first run's timeline and adds protocols to it.
  const previous = fs.existsSync(replayFile)
    ? (JSON.parse(fs.readFileSync(replayFile, "utf8")) as ReplayRecord)
    : null;
  if (
    previous &&
    (previous.persons !== persons || previous.seed !== (seedArg ? Number(seedArg) : undefined))
  ) {
    console.error(`${replayFile} was written for another --persons/--seed; use another --out.`);
    return 1;
  }
  // The 21 days end before today (UTC), so every client time is within 30 days of receipt.
  const startMs = previous?.startMs ?? Math.floor(Date.now() / DAY) * DAY - 22 * DAY;
  const scenario = buildScenario({
    persons,
    startMs,
    ...(seedArg ? { seed: Number(seedArg) } : {}),
  });
  const base = ingestUrl.replace(/\/+$/, "");
  const statuses: Record<string, Record<string, number>> = { ...(previous?.statuses ?? {}) };
  const protocols = new Set(previous ? completedProtocols(previous) : []);
  const sentFrom = previous?.sentFrom ?? new Date().toISOString();
  const save = (): ReplayRecord => {
    const record: ReplayRecord = {
      persons,
      ...(seedArg ? { seed: Number(seedArg) } : {}),
      startMs,
      protocols: [...protocols],
      sentFrom,
      sentTo: new Date().toISOString(),
      statuses,
    };
    fs.writeFileSync(replayFile, `${JSON.stringify(record, null, 2)}\n`);
    return record;
  };
  const send = async (request: RenderedRequest): Promise<number> => {
    let status = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(`${base}${request.path}`, {
          method: "POST",
          headers: request.headers,
          body: typeof request.body === "string" ? request.body : JSON.stringify(request.body),
        });
        await res.arrayBuffer();
        status = res.status;
      } catch {
        status = 0;
      }
      if (status !== 429 && status !== 0 && status < 500) break;
      await sleep(2 ** attempt * 1000);
    }
    return status;
  };
  for (const renderer of renderers) {
    if (protocols.has(renderer.protocol)) {
      console.log(`${renderer.protocol}: already replayed into ${out}, skipped`);
      continue;
    }
    if (statuses[renderer.protocol]) {
      // Sent again as a whole: the rows already stored become duplicates, on both engines alike.
      console.log(`${renderer.protocol}: the last replay did not complete, sending it again`);
    }
    const counts: Record<string, number> = {};
    const requests = deliver(scenario, renderer.delivery).flatMap((batch) => {
      const rendered = renderer.render(batch);
      return Array.isArray(rendered) ? rendered : [rendered];
    });
    // Send order is kept up to `concurrency` requests in flight, paced to at most `rps`.
    let next = 0;
    const worker = async () => {
      while (next < requests.length) {
        const request = requests[next++] as RenderedRequest;
        await sleep((1000 * concurrency) / rps);
        const status = await send(request);
        counts[status] = (counts[status] ?? 0) + 1;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    statuses[renderer.protocol] = counts;
    if (Object.keys(counts).every((status) => status === "200")) protocols.add(renderer.protocol);
    save();
    console.log(
      `${renderer.protocol}: ${requests.length} requests, statuses ${JSON.stringify(counts)}`,
    );
  }
  // Also a protocol that failed in an earlier run and was not selected in this one.
  const incomplete = incompleteProtocols(save());
  if (incomplete.length > 0) {
    console.log(
      `FAIL: not fully replayed: ${incomplete.join(", ")}. Run 'replay' into ${out} again to send them again.`,
    );
    return 1;
  }
  console.log(`replay.json written to ${out}. Wait for the Pipelines flush before 'query'.`);
  return 0;
}

function basinConfig(env: NodeJS.ProcessEnv): BasinConfig | null {
  const accountId = env.BASIN_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID;
  const bucket = env.BASIN_BUCKET || env.HAPSU_BUCKET;
  const token = env.BASIN_SQL_TOKEN || env.CLOUDFLARE_API_TOKEN;
  return accountId && bucket && token ? { accountId, bucket, token } : null;
}

async function dumpTable(
  config: BasinConfig,
  table: "events" | "identity_edges",
  projectId: string | null,
  ingestFrom: string,
): Promise<{ rows: Record<string, unknown>[]; error?: string }> {
  const rows: Record<string, unknown>[] = [];
  let after: { eventId: string; receivedAt: string } | null = null;
  for (;;) {
    const sql = dumpSql(table, projectId, ingestFrom, after, PAGE);
    const res = await basinQueryObjects(config, sql);
    if (res.error !== undefined) return { rows, error: res.error };
    rows.push(...res.rows);
    const last = res.rows[res.rows.length - 1];
    if (res.rows.length < PAGE || !last) return { rows };
    // Basin's timestamp text, as a SQL literal (`YYYY-MM-DD HH:MM:SS[.ffffff]`).
    after = {
      eventId: String(last.event_id),
      receivedAt: String(last.received_at)
        .replace("T", " ")
        .replace(/(Z|[+-]00:?00)$/, ""),
    };
  }
}

/** Like `basinQuery`, keeping rows as objects (for the dump). */
async function basinQueryObjects(
  config: BasinConfig,
  sql: string,
): Promise<{ rows: Record<string, unknown>[]; error?: string }> {
  let captured: Record<string, unknown>[] = [];
  const res = await basinQuery(
    {
      ...config,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        const text = await response.text();
        try {
          const body = JSON.parse(text) as { result?: { rows?: Record<string, unknown>[] } };
          captured = body.result?.rows ?? [];
        } catch {
          captured = [];
        }
        return new Response(text, { status: response.status, headers: response.headers });
      },
    },
    sql,
  );
  return res.error !== undefined ? { rows: [], error: res.error } : { rows: captured };
}

async function query(args: readonly string[]): Promise<number> {
  const selected = selectRenderers(args);
  if (!selected) return 1;
  const outArg = flag(args, "--out");
  if (!outArg) {
    console.error(USAGE);
    return 1;
  }
  const out = path.resolve(outArg);
  const replayFile = path.join(out, "replay.json");
  if (!fs.existsSync(replayFile)) {
    console.error(`${replayFile} is missing: run 'quality-basin replay' first.`);
    return 1;
  }
  const record = JSON.parse(fs.readFileSync(replayFile, "utf8")) as ReplayRecord;
  const completed = completedProtocols(record);
  const renderers = selected.filter((r) => completed.includes(r.protocol));
  const missing = args.includes("--protocol")
    ? selected.map((r) => r.protocol).filter((p) => !completed.includes(p))
    : incompleteProtocols(record);
  if (renderers.length === 0) {
    console.error(
      `${replayFile} has no completed replay of ${selected.map((r) => r.protocol).join(", ")}: nothing to compare. Completed: ${completed.join(", ") || "none"}.`,
    );
    return 1;
  }
  const config = basinConfig(process.env);
  const haveUv = spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0;
  if (!config || !haveUv) {
    console.log(
      `BLOCKED_ENV: ${!config ? "Basin SQL credentials (BASIN_ACCOUNT_ID, BASIN_BUCKET, BASIN_SQL_TOKEN) are not set" : "`uv` is not installed"}; nothing was compared (not run, not passed).`,
    );
    return 2;
  }
  const redact = (text: string) =>
    text.replaceAll(config.token, "<token>").replaceAll(config.accountId, "<account>");
  const guidePath = path.resolve(
    flag(args, "--guide") ?? path.join(REPO_ROOT, "docs/guides/sql-guide.md"),
  );
  const guide = fs.readFileSync(guidePath, "utf8");
  const ingestFrom = sqlTime(Date.parse(record.sentFrom) - 10 * 60_000);
  const report: unknown[] = [];
  let discrepancies = 0;
  let failedSteps = 0;
  let compared = 0;
  for (const p of missing) {
    console.log(`FAIL ${p}: its replay did not complete, so it is not compared`);
    failedSteps++;
  }

  for (const renderer of renderers) {
    const dir = path.join(out, renderer.protocol);
    fs.mkdirSync(dir, { recursive: true });
    // Every project's rows: guide queries that do not filter by project see the same tables
    // on both engines.
    const events = await dumpTable(config, "events", null, ingestFrom);
    const edges = await dumpTable(config, "identity_edges", null, ingestFrom);
    if (events.error || edges.error || events.rows.length === 0) {
      console.log(
        `FAIL ${renderer.protocol}: could not read the stored rows back (${redact(events.error ?? edges.error ?? "no rows yet: wait for the Pipelines flush")})`,
      );
      failedSteps++;
      continue;
    }
    const jsonl = (rows: Record<string, unknown>[]) =>
      `${rows.map((r) => JSON.stringify(dumpedRow(r))).join("\n")}\n`;
    fs.writeFileSync(path.join(dir, "events.jsonl"), jsonl(events.rows));
    fs.writeFileSync(path.join(dir, "edges.jsonl"), jsonl(edges.rows));

    // The questions' window around the times actually stored (the live replay moves them).
    const times = events.rows
      .filter((r) => r.project_id === renderer.projectId)
      .map((r) => Date.parse(String(r.occurred_at)))
      .filter(Number.isFinite);
    if (times.length === 0) {
      console.log(`FAIL ${renderer.protocol}: no rows of ${renderer.projectId} read back yet`);
      failedSteps++;
      continue;
    }
    const scenario = buildScenario({
      persons: record.persons,
      startMs: record.startMs,
      ...(record.seed !== undefined ? { seed: record.seed } : {}),
    });
    const ctx: QuestionContext = {
      protocol: renderer.protocol,
      projectId: renderer.projectId,
      scenario: {
        ...scenario,
        startMs: Math.floor(Math.min(...times) / DAY) * DAY,
        endMs: Math.floor(Math.max(...times) / DAY) * DAY + DAY,
      },
      traits: renderer.traits,
      batches: deliver(scenario, renderer.delivery),
    };
    const guideAll = guideQueries(guide, renderer.projectId);
    const pinnedAt = Date.now();
    const queries: SqlQuery[] = [
      ...QUESTIONS.map((q) => ({ id: q.id, sql: q.sql(ctx) })),
      ...guideAll.filter((g) => !g.skip).map((g) => ({ id: g.id, sql: g.sql })),
    ].map((q) => ({ ...q, sql: pinNow(q.sql, pinnedAt) }));
    fs.writeFileSync(
      path.join(dir, "queries.json"),
      JSON.stringify([...queries, ...unlimitedQueries(queries)], null, 1),
    );

    const basin = new Map<string, EngineResult>();
    for (const q of queries) {
      const res = await basinQuery(config, q.sql);
      basin.set(q.id, res.error !== undefined ? { ...res, error: redact(res.error) } : res);
    }
    fs.writeFileSync(
      path.join(dir, "basin-results.json"),
      JSON.stringify(
        queries.map((q) => ({ id: q.id, ...basin.get(q.id) })),
        null,
        1,
      ),
    );

    fs.rmSync(path.join(dir, "results.json"), { force: true });
    const evaluated = spawnSync(
      "uv",
      ["run", "-q", "--script", path.join(REPO_ROOT, "harness/quality/evaluate.py"), dir],
      { cwd: REPO_ROOT, stdio: ["ignore", "inherit", "inherit"] },
    );
    if (evaluated.status !== 0) {
      console.log(`FAIL ${renderer.protocol}: evaluate.py (DuckDB) did not finish`);
      failedSteps++;
      continue;
    }
    const duck = new Map(
      (
        JSON.parse(fs.readFileSync(path.join(dir, "results.json"), "utf8")) as ({
          id: string;
        } & EngineResult)[]
      ).map((r) => [r.id, r as EngineResult]),
    );
    const comparisons = compareEngines(queries, basin, duck);
    const summary = summarize(comparisons);
    discrepancies += summary.discrepancies;
    compared += comparisons.length;
    report.push({
      protocol: renderer.protocol,
      rows: { events: events.rows.length, edges: edges.rows.length },
      summary,
      skippedGuideBlocks: guideAll.filter((g) => g.skip).map((g) => ({ id: g.id, skip: g.skip })),
      comparisons,
    });
    console.log(
      `\n=== ${renderer.protocol}: ${events.rows.length} events, ${edges.rows.length} edges, ${queries.length} queries ===`,
    );
    console.log(`  ${JSON.stringify(summary.counts)}`);
    for (const c of comparisons) {
      if (c.verdict === "same") continue;
      const brief = (r: EngineResult | undefined) =>
        r?.error !== undefined
          ? `error ${r.status ?? ""} ${r.code ?? ""} ${r.error}`.slice(0, 300)
          : `${JSON.stringify(r?.rows ?? null).slice(0, 200)}`;
      console.log(
        `  [${c.verdict}] ${c.id}\n      basin  ${brief(c.basin)}\n      duckdb ${brief(c.duckdb)}`,
      );
    }
  }
  fs.writeFileSync(path.join(out, "basin-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    `\nEngine discrepancies: ${discrepancies}. Report: ${path.join(out, "basin-report.json")}`,
  );
  if (compared === 0) console.log("FAIL: no query was compared.");
  return discrepancies > 0 || failedSteps > 0 || compared === 0 ? 1 : 0;
}
