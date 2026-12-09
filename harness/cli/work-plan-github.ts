/**
 * `pnpm harness issues migrate`.
 *
 * `--dry-run` is the default and does not call GitHub. `--apply` needs
 * `GITHUB_TOKEN` or `GH_TOKEN` and is the only path that writes issues.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  type ApplyResult,
  applyPlan,
  formatDryRunMarkdown,
  formatDryRunTsv,
  type GitHubIssue,
  type GitHubMilestone,
  type IssuesClient,
  type IssueWrite,
  type LedgerEntry,
  MigrationError,
  type MilestoneWrite,
  planWorkPlan,
  readLedger,
  rollbackMigration,
} from "./work-plan-issues.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const API = "https://api.github.com";

export interface MigrateIo {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly fetch?: typeof fetch;
  readonly cwd?: string;
  readonly ledgerPath?: string;
  readonly snapshotPath?: string;
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

function tokenFrom(env: NodeJS.ProcessEnv): string | undefined {
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  return token ? token : undefined;
}

function repoFromEnv(env: NodeJS.ProcessEnv, cwd: string): string {
  const named = env.HAPSU_GITHUB_REPOSITORY?.trim();
  if (named) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(named)) {
      throw new MigrationError("HAPSU_GITHUB_REPOSITORY must be owner/name");
    }
    return named;
  }
  const res = spawnSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8" });
  const url = (res.stdout ?? "").trim();
  const match = url.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
  if (!match?.[1] || !match[2]) {
    throw new MigrationError("Could not read the GitHub repository from origin.");
  }
  return `${match[1]}/${match[2]}`;
}

interface GitHubClientOptions {
  readonly token: string;
  readonly repo: string;
  readonly fetchImpl?: typeof fetch;
}

export function githubIssuesClient(options: GitHubClientOptions): IssuesClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = options.token;

  async function request(method: string, urlPath: string, body?: unknown): Promise<unknown> {
    const response = await fetchImpl(`${API}${urlPath}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "hapsu-work-plan-migrate",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 204) return null;
    const text = await response.text();
    if (!response.ok) {
      let message = "";
      try {
        const parsed = JSON.parse(text) as { message?: unknown };
        if (typeof parsed.message === "string") message = parsed.message;
      } catch {
        message = "";
      }
      const safe = message.replaceAll(token, "[token]");
      throw new MigrationError(
        `GitHub ${method} ${urlPath} failed (${response.status}) ${safe}`.trim(),
      );
    }
    if (text.trim() === "") return null;
    return JSON.parse(text) as unknown;
  }

  async function pages(urlPath: string): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 1; page <= 20; page++) {
      const join = urlPath.includes("?") ? "&" : "?";
      const batch = await request("GET", `${urlPath}${join}per_page=100&page=${page}`);
      if (!Array.isArray(batch))
        throw new MigrationError(`GitHub ${urlPath} did not return a list`);
      all.push(...batch);
      if (batch.length < 100) return all;
    }
    throw new MigrationError(`GitHub ${urlPath} exceeded 20 pages`);
  }

  function asIssue(value: unknown): GitHubIssue | null {
    if (typeof value !== "object" || value === null) return null;
    const record = value as {
      number?: unknown;
      title?: unknown;
      body?: unknown;
      state?: unknown;
      labels?: unknown;
      milestone?: unknown;
      pull_request?: unknown;
    };
    if (record.pull_request) return null;
    if (typeof record.number !== "number" || typeof record.title !== "string") return null;
    if (record.state !== "open" && record.state !== "closed") return null;
    const labels = Array.isArray(record.labels)
      ? record.labels.flatMap((label) => {
          if (typeof label === "string") return [label];
          if (
            typeof label === "object" &&
            label !== null &&
            typeof (label as { name?: unknown }).name === "string"
          ) {
            return [(label as { name: string }).name];
          }
          return [];
        })
      : [];
    let milestone: string | null = null;
    if (typeof record.milestone === "object" && record.milestone !== null) {
      const title = (record.milestone as { title?: unknown }).title;
      if (typeof title === "string") milestone = title;
    }
    return {
      number: record.number,
      title: record.title,
      body: typeof record.body === "string" ? record.body : "",
      state: record.state,
      labels,
      milestone,
    };
  }

  function asMilestone(value: unknown): GitHubMilestone | null {
    if (typeof value !== "object" || value === null) return null;
    const record = value as {
      number?: unknown;
      title?: unknown;
      state?: unknown;
      description?: unknown;
    };
    if (typeof record.number !== "number" || typeof record.title !== "string") return null;
    if (record.state !== "open" && record.state !== "closed") return null;
    return {
      number: record.number,
      title: record.title,
      state: record.state,
      description: typeof record.description === "string" ? record.description : "",
    };
  }

  const milestoneNumbers = new Map<string, number>();

  return {
    async listIssues() {
      const rows = await pages(`/repos/${options.repo}/issues?state=all`);
      return rows.flatMap((row) => {
        const issue = asIssue(row);
        return issue ? [issue] : [];
      });
    },
    async createIssue(input: IssueWrite) {
      const milestone = input.milestone ? milestoneNumbers.get(input.milestone) : undefined;
      const created = asIssue(
        await request("POST", `/repos/${options.repo}/issues`, {
          title: input.title,
          body: input.body,
          labels: [...input.labels],
          ...(milestone === undefined ? {} : { milestone }),
        }),
      );
      if (!created) throw new MigrationError("GitHub create issue returned no issue");
      if (input.state === "closed" && created.state !== "closed") {
        return this.updateIssue(created.number, input);
      }
      return created;
    },
    async updateIssue(number: number, input: IssueWrite) {
      const milestone = input.milestone ? milestoneNumbers.get(input.milestone) : undefined;
      const updated = asIssue(
        await request("PATCH", `/repos/${options.repo}/issues/${number}`, {
          title: input.title,
          body: input.body,
          state: input.state,
          labels: [...input.labels],
          ...(input.milestone === null ? { milestone: null } : {}),
          ...(milestone === undefined ? {} : { milestone }),
        }),
      );
      if (!updated) throw new MigrationError(`GitHub update issue ${number} returned no issue`);
      return updated;
    },
    async listLabels() {
      const rows = await pages(`/repos/${options.repo}/labels`);
      return rows.flatMap((row) => {
        if (typeof row !== "object" || row === null) return [];
        const name = (row as { name?: unknown }).name;
        return typeof name === "string" ? [name] : [];
      });
    },
    async createLabel(name: string) {
      await request("POST", `/repos/${options.repo}/labels`, { name, color: labelColor(name) });
    },
    async listMilestones() {
      const rows = await pages(`/repos/${options.repo}/milestones?state=all`);
      return rows.flatMap((row) => {
        const milestone = asMilestone(row);
        if (!milestone) return [];
        milestoneNumbers.set(milestone.title, milestone.number);
        return [milestone];
      });
    },
    async createMilestone(input: MilestoneWrite) {
      const milestone = asMilestone(
        await request("POST", `/repos/${options.repo}/milestones`, {
          title: input.title,
          state: input.state,
          description: input.description.slice(0, 1000),
        }),
      );
      if (!milestone) throw new MigrationError("GitHub create milestone returned no milestone");
      milestoneNumbers.set(milestone.title, milestone.number);
      return milestone;
    },
    async updateMilestone(number: number, input: MilestoneWrite) {
      const milestone = asMilestone(
        await request("PATCH", `/repos/${options.repo}/milestones/${number}`, {
          title: input.title,
          state: input.state,
          description: input.description.slice(0, 1000),
        }),
      );
      if (!milestone)
        throw new MigrationError(`GitHub update milestone ${number} returned nothing`);
      milestoneNumbers.set(milestone.title, milestone.number);
      return milestone;
    },
    async addComment(issue: number, body: string) {
      await request("POST", `/repos/${options.repo}/issues/${issue}/comments`, { body });
    },
  };
}

function labelColor(name: string): string {
  if (name.startsWith("status:")) return "5319e7";
  if (name.startsWith("kind:")) return "0052cc";
  if (name.startsWith("area:")) return "c5def5";
  if (name.startsWith("owner:")) return "fbca04";
  if (name === "found") return "d93f0b";
  if (name === "gate") return "b60205";
  return "ededed";
}

export async function runIssuesMigrate(
  args: readonly string[],
  io: MigrateIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = io.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? REPO_ROOT;
  const apply = args.includes("--apply");
  const rollback = args.includes("--rollback");
  const dry = args.includes("--dry-run") || (!apply && !rollback);
  if ((apply && dry && args.includes("--dry-run")) || (apply && rollback)) {
    stderr("Pass only one of --dry-run, --apply, or --rollback.\n");
    return 1;
  }
  const workPlanPath = flagValue(args, "--work-plan");
  if (!workPlanPath) {
    stderr(
      "Migration is complete. Use issues snapshot; legacy migrate requires an explicit --work-plan PATH.\n",
    );
    return 1;
  }
  const outPath = flagValue(args, "--out");
  let markdown: string;
  try {
    markdown = fs.readFileSync(workPlanPath, "utf8");
  } catch {
    stderr(`Could not read ${workPlanPath}\n`);
    return 1;
  }
  let plan: ReturnType<typeof planWorkPlan>;
  try {
    plan = planWorkPlan(markdown);
  } catch (error) {
    stderr(`${error instanceof Error ? error.message : "plan failed"}\n`);
    return 1;
  }
  if (dry) {
    stdout(formatDryRunTsv(plan));
    if (outPath) fs.writeFileSync(outPath, formatDryRunMarkdown(plan));
    stderr(
      `dry-run: ${plan.counts.issues} issues, ${plan.labels.length} labels, ${plan.milestones.length} milestones, 0 GitHub writes\n`,
    );
    return 0;
  }
  const token = tokenFrom(env);
  if (!token) {
    stderr("GITHUB_TOKEN is required for --apply and --rollback.\n");
    return 2;
  }
  let repo = flagValue(args, "--repo");
  try {
    repo = repo ?? repoFromEnv(env, cwd);
  } catch (error) {
    stderr(`${error instanceof Error ? error.message : "repo"}\n`);
    return 1;
  }
  const client = githubIssuesClient({ token, repo, ...(io.fetch ? { fetchImpl: io.fetch } : {}) });
  try {
    if (rollback) {
      const ledgerPath = io.ledgerPath ?? (await defaultLedgerPath(env));
      const entries = readLedger(ledgerPath);
      if (entries.length === 0) {
        stderr(`No ledger entries at ${ledgerPath}\n`);
        return 1;
      }
      await rollbackMigration(client, entries);
      stderr(`rollback: closed ${entries.length} ledger issues\n`);
      return 0;
    }
    const ledgerPath = io.ledgerPath ?? (await defaultLedgerPath(env));
    const snapshotPath =
      io.snapshotPath ??
      flagValue(args, "--snapshot") ??
      path.join(cwd, "fixtures/issues/snapshot.json");
    const result: ApplyResult = await applyPlan(plan, client, { ledgerPath, snapshotPath });
    stderr(
      `apply: created ${result.created}, updated ${result.updated}, unchanged ${result.unchanged}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "apply failed";
    stderr(`${message.replaceAll(token, "[token]")}\n`);
    return error instanceof MigrationError ? error.exitCode : 1;
  }
}

async function defaultLedgerPath(env: NodeJS.ProcessEnv): Promise<string> {
  const { resolveHarnessStateDir } = await import("./state-dir.ts");
  return path.join(resolveHarnessStateDir(env), "issues-migrate-ledger.json");
}

export type { LedgerEntry };
