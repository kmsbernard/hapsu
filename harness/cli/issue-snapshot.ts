import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  changedIssueNumbers,
  GATES_REL,
  gateMirrorProblems,
  type IssueSnapshot,
  type LiveIssue,
  parseGates,
  parseSnapshot,
  SNAPSHOT_REL,
  snapshotDifferences,
  snapshotFromIssues,
} from "../../packages/checks/src/issue-snapshot.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
export interface SnapshotIo {
  readonly root?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly log?: (message: string) => void;
}
export function normalizeApiIssue(value: unknown): LiveIssue | null {
  if (!value || typeof value !== "object") throw new Error("Invalid GitHub issue response");
  const r = value as Record<string, unknown>;
  if (r.pull_request) return null;
  if (
    typeof r.number !== "number" ||
    (r.state !== "open" && r.state !== "closed") ||
    (r.body !== null && typeof r.body !== "string") ||
    !Array.isArray(r.labels)
  )
    throw new Error("Incomplete GitHub issue response");
  const labels = r.labels.map((l) => {
    if (typeof l === "string") return l;
    if (l && typeof l === "object" && typeof l.name === "string") return l.name as string;
    throw new Error("Invalid GitHub issue label");
  });
  let milestone: string | null = null;
  if (r.milestone !== null) {
    if (
      !r.milestone ||
      typeof r.milestone !== "object" ||
      !("title" in r.milestone) ||
      typeof r.milestone.title !== "string"
    )
      throw new Error("Invalid GitHub milestone");
    milestone = r.milestone.title;
  }
  return { number: r.number, body: r.body ?? "", state: r.state, labels, milestone };
}
/** Read only. Error text never includes response bodies, request headers, or tokens. */
export function issueReader(repo: string, token: string, fetchImpl: typeof fetch = fetch) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Invalid GitHub repository");
  async function get(resource: string): Promise<unknown> {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/${resource}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error(`GitHub issue read failed (HTTP ${response.status})`);
    return response.json();
  }
  return {
    async one(n: number): Promise<LiveIssue> {
      const issue = normalizeApiIssue(await get(`issues/${n}`));
      if (!issue || issue.number !== n) throw new Error(`Issue #${n} was not returned`);
      return issue;
    },
    async all(): Promise<LiveIssue[]> {
      const issues: LiveIssue[] = [];
      for (let page = 1; page <= 20; page++) {
        const data = await get(`issues?state=all&per_page=100&page=${page}`);
        if (!Array.isArray(data)) throw new Error("GitHub issue list is not an array");
        for (const raw of data) {
          const issue = normalizeApiIssue(raw);
          if (issue) issues.push(issue);
        }
        if (data.length < 100) return issues;
      }
      throw new Error("GitHub issue list exceeded 20 pages");
    },
  };
}
/** Compare all fields on changed rows. Unchanged rows use the committed snapshot offline. */
export async function checkChangedRows(
  before: IssueSnapshot | null,
  current: IssueSnapshot,
  one: (n: number) => Promise<LiveIssue>,
  extra: readonly number[] = [],
): Promise<string[]> {
  const numbers = [...new Set([...changedIssueNumbers(before, current), ...extra])];
  const live: LiveIssue[] = [];
  for (const n of numbers) live.push(await one(n));
  // Keep unchanged rows so dependency validation still sees the complete graph.
  const unchanged: LiveIssue[] = current.rows
    .filter((row) => !numbers.includes(row.issue))
    .map((row) => ({
      number: row.issue,
      state: row.state,
      milestone: row.milestone,
      body: [
        ...row.ids.map((id) => `<!-- hapsu-row: ${id} -->`),
        ...row.blockedBy.map((n) => `Blocked by #${n}`),
      ].join("\n"),
      labels: [
        `kind:${row.kind}`,
        ...(row.status ? [`status:${row.status}`] : []),
        ...(row.found ? ["found"] : []),
        ...(row.gate ? ["gate"] : []),
        ...row.areas.map((a) => `area:${a}`),
        ...row.owners.map((o) => `owner:${o}`),
      ],
    }));
  return snapshotDifferences(
    current,
    snapshotFromIssues([...unchanged, ...live], current.protectedNames),
  );
}
function baseForEvent(env: NodeJS.ProcessEnv): string | null {
  if (!env.GITHUB_EVENT_PATH) return null;
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const sha: unknown = event.pull_request?.base?.sha ?? event.before;
  return typeof sha === "string" && /^[a-f0-9]{40}$/i.test(sha) && !/^0+$/.test(sha) ? sha : null;
}
export async function runIssuesSnapshot(
  args: readonly string[],
  io: SnapshotIo = {},
): Promise<number> {
  const root = io.root ?? ROOT;
  const env = io.env ?? process.env;
  const log = io.log ?? console.log;
  let token = "";
  try {
    if (
      args.some((a) => a !== "--check" && a !== "--changed") ||
      (args.includes("--changed") && !args.includes("--check"))
    )
      throw new Error("Usage: issues snapshot [--check [--changed]]");
    const current = parseSnapshot(
      JSON.parse(fs.readFileSync(path.join(root, SNAPSHOT_REL), "utf8")),
    );
    const gates = parseGates(fs.readFileSync(path.join(root, GATES_REL), "utf8"));
    if (args.includes("--check")) {
      const mirror = gateMirrorProblems(current, gates);
      if (mirror.length) throw new Error(mirror.join("\n"));
    }
    let before: IssueSnapshot | null = null;
    let gateChanged = false;
    let partial = false;
    if (args.includes("--changed")) {
      const base = baseForEvent(env);
      if (base) {
        const changed = execFileSync(
          "git",
          ["diff", "--name-only", "--no-renames", base, "--", SNAPSHOT_REL, GATES_REL],
          { cwd: root, encoding: "utf8" },
        )
          .trim()
          .split("\n");
        if (!changed.includes(SNAPSHOT_REL) && !changed.includes(GATES_REL)) {
          log("SKIP: issue snapshot and gate file did not change");
          return 0;
        }
        const existing = execFileSync("git", ["ls-tree", "--name-only", base, "--", SNAPSHOT_REL], {
          cwd: root,
          encoding: "utf8",
        }).trim();
        if (existing)
          before = parseSnapshot(
            JSON.parse(
              execFileSync("git", ["show", `${base}:${SNAPSHOT_REL}`], {
                cwd: root,
                encoding: "utf8",
              }),
            ),
          );
        gateChanged = changed.includes(GATES_REL);
        partial = true;
      }
    }
    token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || "";
    if (!token && !env.GITHUB_ACTIONS)
      token = execFileSync("gh", ["auth", "token"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    if (!token) throw new Error("GITHUB_TOKEN or GH_TOKEN is required");
    const origin =
      env.GITHUB_REPOSITORY ??
      env.HAPSU_GITHUB_REPOSITORY ??
      execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8" })
        .trim()
        .replace(/^.*github\.com[:/]/, "")
        .replace(/\.git$/, "");
    const reader = issueReader(origin, token, io.fetch);
    if (partial) {
      const g2 = current.rows.find((row) => row.ids.includes("G2"));
      const problems = await checkChangedRows(
        before,
        current,
        reader.one,
        gateChanged && g2 ? [g2.issue] : [],
      );
      if (problems.length) throw new Error(problems.join("\n"));
      log("Issue snapshot: changed rows match GitHub");
      return 0;
    }
    const actual = snapshotFromIssues(await reader.all(), current.protectedNames);
    const problems = gateMirrorProblems(actual, gates);
    if (problems.length) throw new Error(problems.join("\n"));
    if (args.includes("--check")) {
      const diffs = snapshotDifferences(current, actual);
      if (diffs.length) throw new Error(diffs.join("\n"));
      log(`Issue snapshot: ${actual.rows.length} issues match GitHub`);
    } else {
      fs.writeFileSync(path.join(root, SNAPSHOT_REL), `${JSON.stringify(actual, null, 2)}\n`);
      log(`Issue snapshot: wrote ${actual.rows.length} issues`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Issue snapshot failed";
    log(token ? message.replaceAll(token, "[token]") : message);
    return 1;
  }
}
