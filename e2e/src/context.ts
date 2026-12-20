import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CliRunner } from "./clients.ts";
import { buildIngestFixture } from "./fixture.ts";
import { Redactor } from "./redact.ts";
import type { CheckRecord, E2eReport, InstanceStateFile, StageId, StageResult } from "./types.ts";

export interface E2eConfig {
  readonly accountId: string;
  readonly apiToken: string;
  readonly project: string;
  readonly repoRoot: string;
  readonly reportPath: string | null;
  readonly statePath: string | null;
  readonly visibilityTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly workflowTimeoutMs: number;
  readonly workflowPollMs: number;
  readonly runId?: string;
}

export interface StateStore {
  write(path: string, state: InstanceStateFile): void;
  remove(path: string): void;
}

export interface E2eDeps {
  readonly cli: CliRunner;
  readonly wrangler?: CliRunner;
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  readonly stateStore: StateStore;
  readonly writeReport: (path: string, report: E2eReport) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function defaultStateStore(): StateStore {
  return {
    write(path, state) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    },
    remove(path) {
      rmSync(path, { force: true });
    },
  };
}

export function defaultWriteReport(path: string, report: E2eReport): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

function defaultRunId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "z")
    .toLowerCase();
  const rand = randomBytes(3).toString("hex");
  return `${stamp}-${rand}`;
}

export interface InstanceInfo {
  readonly instance: string;
  readonly project: string;
  readonly ingestUrl: string;
  readonly mcpUrl: string;
  readonly writeKey: string;
  readonly mcpToken: string;
}

export function createContext(config: E2eConfig, deps: E2eDeps) {
  const startedAt = deps.now();
  const runId = config.runId ?? defaultRunId(startedAt);
  const redactor = new Redactor({
    "cf-api-token": config.apiToken,
    "cf-account-id": config.accountId,
    "hapsu-data-token": deps.env.HAPSU_DATA_TOKEN,
    "hapsu-sql-token": deps.env.HAPSU_SQL_TOKEN,
    "r2-secret": deps.env.HAPSU_R2_SECRET_ACCESS_KEY,
  });

  const say = (msg: string) => {
    const secs = ((deps.now().getTime() - startedAt.getTime()) / 1000).toFixed(1).padStart(6);
    deps.log(`[${secs}s] ${redactor.scrubText(msg)}`);
  };

  const cliEnv: Record<string, string | undefined> = {
    ...deps.env,
    CF_API_TOKEN: config.apiToken,
    CLOUDFLARE_API_TOKEN: config.apiToken,
    CF_ACCOUNT_ID: config.accountId,
    CLOUDFLARE_ACCOUNT_ID: config.accountId,
  };

  const stages: StageResult[] = [];

  const persistState = (state: InstanceStateFile) => {
    if (!config.statePath) return;
    try {
      deps.stateStore.write(config.statePath, state);
    } catch (err) {
      say(
        `warning: could not write state file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const runStage = async (
    id: StageId,
    label: string,
    fn: (checks: CheckRecord[]) => Promise<Record<string, unknown> | undefined>,
  ): Promise<boolean> => {
    const t0 = deps.now().getTime();
    const checks: CheckRecord[] = [];
    say(`stage ${id}: start`);
    try {
      const metrics = await fn(checks);
      const durationMs = Math.max(0, deps.now().getTime() - t0);
      const ok = checks.length > 0 && checks.every((c) => c.ok);
      const failedChecks = checks.filter((c) => !c.ok).map((c) => c.name);
      stages.push({
        id,
        label,
        status: ok ? "pass" : "fail",
        duration_ms: durationMs,
        checks,
        ...(metrics ? { metrics } : {}),
        ...(ok ? {} : { error: `failed checks: ${failedChecks.join(", ")}` }),
      });
      say(`stage ${id}: ${ok ? "PASS" : "FAIL"} (${(durationMs / 1000).toFixed(1)}s)`);
      return ok;
    } catch (err) {
      const durationMs = Math.max(0, deps.now().getTime() - t0);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const message = redactor.scrubText(rawMsg);
      stages.push({
        id,
        label,
        status: "fail",
        duration_ms: durationMs,
        checks,
        error: message,
      });
      say(`stage ${id}: FAIL (${(durationMs / 1000).toFixed(1)}s) — ${message}`);
      return false;
    }
  };

  return {
    config,
    deps,
    startedAt,
    runId,
    redactor,
    say,
    cliEnv,
    stages,
    persistState,
    runStage,
    fixture: buildIngestFixture(runId, startedAt),
    instanceName: null as string | null,
    info: null as InstanceInfo | null,
    leftovers: [] as string[],
  };
}

export type E2eContext = ReturnType<typeof createContext>;

export function skippedStage(id: StageId, label: string, reason: string): StageResult {
  return {
    id,
    label,
    status: "skip",
    duration_ms: 0,
    checks: [],
    error: reason,
  };
}

const STAGE_LABELS = {
  mcp_token_rotate: "Rotate the MCP token with the CLI",
  ingest: "Send Segment and PostHog events",
  wait_visibility: "Wait for Pipelines flush to Iceberg",
  mcp_checks: "Verify MCP tools and SQL guard",
  quota_keys: "Raise the hourly quota; key still works",
  cf_upgrade: "Upgrade the instance in place; it stays healthy",
  cleanup_ttl: "Trigger and verify TTL workflow",
  cleanup_gdpr: "Queue GDPR deletion and verify workflow",
} as const;

export function skipFrom(ctx: E2eContext, first: keyof typeof STAGE_LABELS, reason: string): void {
  const ids = Object.keys(STAGE_LABELS) as (keyof typeof STAGE_LABELS)[];
  for (const id of ids.slice(ids.indexOf(first))) {
    ctx.stages.push(skippedStage(id, STAGE_LABELS[id], reason));
  }
}
