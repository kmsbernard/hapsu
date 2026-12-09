/**
 * Full-board idempotent queue reconciler for GitHub native `blockedBy` edges.
 *
 * Triggered by `.github/workflows/issue-unblock.yml` on `issues: [closed, reopened]`,
 * a 6-hourly safety-net schedule, and `workflow_dispatch`.
 *
 * Design guarantees:
 * - Always reconciles the full open board (never only one triggering issue), so
 *   GitHub concurrency coalescing during close bursts never drops a transition.
 * - Handles both unblocking (`state:blocked` -> `state:ready` / `state:needs-human`)
 *   and re-blocking (`state:ready` / `state:needs-human` -> `state:blocked` on reopen).
 * - Checks `stateReason === "COMPLETED"` on closed blockers (non-completed closures
 *   like `NOT_PLANNED` / `DUPLICATE` route to `state:needs-human` for triage).
 * - Respects `docs/gates.json` for G2 (`#52`) so closing `#52` before G2 is recorded
 *   as `"done"` does not prematurely promote G2-dependent issues.
 * - Re-reads each issue immediately before writing, skips concurrent claims
 *   (`state:in-progress`), preserves unrelated labels, and writes a single atomic
 *   `PATCH` so an HTTP error never leaves an issue stranded without a `state:*` label.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createGraphQLRunner,
  GATES_REL,
  type GraphQLRunner,
  paginateConnection,
  parseGates,
  resolveGitHubToken,
  resolveRepository,
} from "./issue-audit.ts";

export const G2_ISSUE_NUMBER = 52;
export const STATE_LABELS = [
  "state:ready",
  "state:in-progress",
  "state:blocked",
  "state:needs-human",
  "state:deferred",
] as const;

const STATE_LABEL_SET = new Set<string>(STATE_LABELS);
const AUTOMATED_ALERT_LABELS = new Set(["ci-failure", "sdk-drift"]);

export interface BlockerNode {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly stateReason: string | null;
}

export interface BoardIssue {
  readonly number: number;
  readonly repository: string;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: readonly string[];
  readonly blockedBy: readonly BlockerNode[];
}

export interface ReconcileAction {
  readonly issue: number;
  readonly fromState: string | null;
  readonly targetState: "state:ready" | "state:needs-human" | "state:blocked";
  readonly comment: string;
}

export function targetStateAfterUnblock(
  labels: readonly string[],
): "state:ready" | "state:needs-human" {
  if (
    labels.includes("actor:human") ||
    labels.includes("kind:decision") ||
    labels.includes("gate")
  ) {
    return "state:needs-human";
  }
  return "state:ready";
}

export function computeReconcileActions(
  issues: readonly BoardIssue[],
  options: {
    readonly expectedRepo: string;
    readonly gates: { readonly G2: "open" | "done" };
    readonly triggerIssue?: number;
  },
): ReconcileAction[] {
  const expectedLower = options.expectedRepo.toLowerCase();
  const actions: ReconcileAction[] = [];

  for (const issue of issues) {
    if (issue.state !== "OPEN") continue;
    if (issue.repository.toLowerCase() !== expectedLower) continue;
    if (issue.labels.some((l) => AUTOMATED_ALERT_LABELS.has(l))) continue;
    if (issue.labels.includes("kind:epic")) continue;

    const currentStates = issue.labels.filter((l) => STATE_LABEL_SET.has(l));
    const currentState = currentStates.length === 1 ? (currentStates[0] ?? null) : null;
    if (currentState === "state:in-progress" || currentState === "state:deferred") continue;

    const openBlockers = issue.blockedBy
      .filter(
        (b) => b.state === "OPEN" || (b.number === G2_ISSUE_NUMBER && options.gates.G2 !== "done"),
      )
      .map((b) => b.number)
      .sort((a, b) => a - b);

    // Case 1: has open blocker(s) (or G2 is not done in docs/gates.json) -> should be state:blocked
    if (openBlockers.length > 0) {
      if (currentState === "state:blocked") continue;
      // Only demote issues that are in ready / needs-human / missing-state
      const blockerText = openBlockers.map((n) => `#${n}`).join(", ");
      const g2Note =
        openBlockers.includes(G2_ISSUE_NUMBER) &&
        issue.blockedBy.some((b) => b.number === G2_ISSUE_NUMBER && b.state === "CLOSED")
          ? ` (G2 is still \`open\` in \`${GATES_REL}\`)`
          : "";
      actions.push({
        issue: issue.number,
        fromState: currentState,
        targetState: "state:blocked",
        comment: `Blocked by open prerequisite(s) ${blockerText}${g2Note}. Moved to \`state:blocked\`.`,
      });
      continue;
    }

    // Case 2: 0 open blockers; promote if currently state:blocked (or recover missing state on an issue with closed blockers)
    const shouldPromote =
      currentState === "state:blocked" ||
      (currentStates.length === 0 && issue.blockedBy.length > 0);
    if (!shouldPromote) continue;

    const nonCompleted = issue.blockedBy
      .filter((b) => b.state === "CLOSED" && b.stateReason !== "COMPLETED")
      .map((b) => `#${b.number} (${b.stateReason ?? "unknown"})`);

    if (nonCompleted.length > 0) {
      actions.push({
        issue: issue.number,
        fromState: currentState,
        targetState: "state:needs-human",
        comment: `Prerequisite(s) closed without completion: ${nonCompleted.join(", ")}. Moved to \`state:needs-human\` for triage instead of \`state:ready\`.`,
      });
      continue;
    }

    const targetState = targetStateAfterUnblock(issue.labels);
    const triggerMention =
      options.triggerIssue !== undefined &&
      issue.blockedBy.some((b) => b.number === options.triggerIssue)
        ? `Blocker #${options.triggerIssue} closed and no open blockers remain.`
        : "All blockers are completed.";
    actions.push({
      issue: issue.number,
      fromState: currentState,
      targetState,
      comment: `${triggerMention} Automatically moved to \`${targetState}\`.`,
    });
  }

  return actions.sort((a, b) => a.issue - b.issue);
}

export interface IssueRestClient {
  getIssue(issueNumber: number): Promise<{ state: string; labels: string[] }>;
  patchLabels(issueNumber: number, labels: readonly string[]): Promise<void>;
  postComment(issueNumber: number, body: string): Promise<void>;
}

export function createRestClient(
  owner: string,
  name: string,
  token: string,
  apiUrl = process.env.GITHUB_API_URL || "https://api.github.com",
  fetchImpl: typeof fetch = fetch,
): IssueRestClient {
  const base = `${apiUrl.replace(/\/$/, "")}/repos/${owner}/${name}`;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "hapsu-issue-unblock",
  };
  const request = async (method: string, suffix: string, body?: unknown): Promise<Response> => {
    const res = await fetchImpl(`${base}${suffix}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      throw new Error(
        `GitHub REST ${method} ${suffix} failed (${res.status}): ${await res.text()}`,
      );
    }
    return res;
  };
  return {
    async getIssue(issueNumber) {
      const res = await request("GET", `/issues/${issueNumber}`);
      const data = (await res.json()) as {
        state: string;
        labels: readonly { name?: string }[];
      };
      return {
        state: data.state,
        labels: data.labels.map((l) => l.name).filter((n): n is string => Boolean(n)),
      };
    },
    async patchLabels(issueNumber, labels) {
      await request("PATCH", `/issues/${issueNumber}`, { labels: [...labels] });
    },
    async postComment(issueNumber, body) {
      await request("POST", `/issues/${issueNumber}/comments`, { body });
    },
  };
}

export async function applyReconcileActions(
  actions: readonly ReconcileAction[],
  client: IssueRestClient,
  options: { readonly dryRun?: boolean } = {},
): Promise<{ applied: number[]; skipped: number[]; errors: string[] }> {
  const applied: number[] = [];
  const skipped: number[] = [];
  const errors: string[] = [];

  for (const action of actions) {
    if (options.dryRun) {
      applied.push(action.issue);
      continue;
    }
    try {
      const live = await client.getIssue(action.issue);
      if (live.state !== "open" || live.labels.includes("state:in-progress")) {
        skipped.push(action.issue);
        continue;
      }
      const preserved = live.labels.filter((l) => !STATE_LABEL_SET.has(l));
      const nextLabels = [...preserved, action.targetState];
      const sameSet =
        nextLabels.length === live.labels.length &&
        nextLabels.every((l) => live.labels.includes(l));
      if (sameSet) {
        skipped.push(action.issue);
        continue;
      }
      await client.patchLabels(action.issue, nextLabels);
      await client.postComment(action.issue, action.comment);
      applied.push(action.issue);
    } catch (err) {
      errors.push(`#${action.issue}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { applied, skipped, errors };
}

interface GraphBoardNode {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly repository: { readonly nameWithOwner: string };
  readonly labels: { readonly nodes: readonly { readonly name: string }[] };
  readonly blockedBy: {
    readonly nodes: readonly {
      readonly number: number;
      readonly state: "OPEN" | "CLOSED";
      readonly stateReason: string | null;
    }[];
  };
}

export async function fetchOpenBoardIssues(
  owner: string,
  name: string,
  runQuery: GraphQLRunner,
): Promise<BoardIssue[]> {
  const nodes = await paginateConnection<GraphBoardNode>(async (cursor) => {
    const data = await runQuery<{
      repository: {
        issues: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: GraphBoardNode[];
        };
      };
    }>(
      `query($owner: String!, $name: String!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          issues(states: [OPEN], first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              number
              state
              repository { nameWithOwner }
              labels(first: 50) { nodes { name } }
              blockedBy(first: 50) {
                nodes {
                  number
                  state
                  stateReason
                }
              }
            }
          }
        }
      }`,
      { owner, name, cursor },
    );
    return data.repository.issues;
  }, `${owner}/${name} open issues`);

  return nodes.map((node) => ({
    number: node.number,
    repository: node.repository.nameWithOwner,
    state: node.state,
    labels: node.labels.nodes.map((l) => l.name),
    blockedBy: node.blockedBy.nodes.map((b) => ({
      number: b.number,
      state: b.state,
      stateReason: b.stateReason,
    })),
  }));
}

async function assertTriggerExists(
  owner: string,
  name: string,
  issueNumber: number,
  runQuery: GraphQLRunner,
): Promise<void> {
  const data = await runQuery<{ repository: { issue: { number: number } | null } }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) { number }
      }
    }`,
    { owner, name, number: issueNumber },
  );
  if (!data.repository.issue) {
    throw new Error(`Triggering issue #${issueNumber} not found in ${owner}/${name}`);
  }
}

async function run(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const token = resolveGitHubToken();
  const { owner, name } = resolveRepository(repoRoot);
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
  const dryRun = process.argv.includes("--dry-run");
  const rawTrigger = process.env.UNBLOCK_TRIGGER_ISSUE?.trim();
  const triggerIssue = rawTrigger ? Number(rawTrigger) : undefined;
  if (rawTrigger && (!Number.isSafeInteger(triggerIssue) || (triggerIssue ?? 0) < 1)) {
    throw new Error(`Invalid UNBLOCK_TRIGGER_ISSUE: ${rawTrigger}`);
  }

  const gates = parseGates(readFileSync(path.join(repoRoot, GATES_REL), "utf8"));
  const runQuery = createGraphQLRunner(token, apiUrl);
  if (triggerIssue !== undefined) {
    await assertTriggerExists(owner, name, triggerIssue, runQuery);
  }

  const board = await fetchOpenBoardIssues(owner, name, runQuery);
  const actions = computeReconcileActions(board, {
    expectedRepo: `${owner}/${name}`,
    gates,
    ...(triggerIssue === undefined ? {} : { triggerIssue }),
  });

  if (actions.length === 0) {
    console.log("Queue reconciled: no state transitions needed.");
    return;
  }

  if (dryRun) {
    for (const a of actions) {
      console.log(`[dry-run] #${a.issue}: ${a.fromState ?? "(none)"} -> ${a.targetState}`);
    }
    return;
  }

  const client = createRestClient(owner, name, token, apiUrl);
  const result = await applyReconcileActions(actions, client);
  for (const num of result.applied) console.log(`Reconciled #${num}`);
  for (const num of result.skipped) console.log(`Skipped #${num} (changed concurrently)`);
  if (result.errors.length > 0) {
    console.error("Queue reconciliation failed on one or more issues:");
    for (const err of result.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  run().catch((err) => {
    console.error(`Issue reconcile error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
