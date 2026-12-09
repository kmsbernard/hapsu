/**
 * Full-board idempotent queue reconciler for GitHub native `blockedBy` edges.
 *
 * Triggered by `.github/workflows/issue-unblock.yml` on `issues: [closed, reopened]`,
 * a 6-hourly safety-net schedule, and `workflow_dispatch`.
 *
 * Design guarantees:
 * - Always reconciles the full open board (never only one triggering issue), so
 *   GitHub concurrency coalescing during close bursts never drops a transition.
 * - Handles unblocking (`state:blocked` -> `state:ready` / `state:needs-human`),
 *   re-blocking (`state:ready` -> `state:blocked` on reopen), and abandoned blockers
 *   (`NOT_PLANNED` / `DUPLICATE` on either `state:blocked` or `state:ready` -> `state:needs-human`).
 * - Preserves independent holds (`state:in-progress`, `state:deferred`, `state:needs-human`).
 * - Respects `docs/gates.json` for same-repo G2 (`#52`) so closing `#52` before G2 is
 *   recorded as `"done"` does not prematurely promote G2-dependent issues.
 * - Re-reads each issue immediately before writing, guards with a CAS check on `fromState`
 *   plus fresh destination labels (`actor:*`/`kind:*`/`gate`), preserves unrelated labels,
 *   writes a single atomic `PATCH`, and reports comment failures separately from label writes.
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
  readonly repository: string;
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

function singleStateOf(labels: readonly string[]): string | null {
  const states = labels.filter((l) => STATE_LABEL_SET.has(l));
  return states.length === 1 ? (states[0] ?? null) : null;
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

  const isLocalG2 = (b: BlockerNode): boolean =>
    b.number === G2_ISSUE_NUMBER && b.repository.toLowerCase() === expectedLower;

  for (const issue of issues) {
    if (issue.state !== "OPEN") continue;
    if (issue.repository.toLowerCase() !== expectedLower) continue;
    if (issue.labels.some((l) => AUTOMATED_ALERT_LABELS.has(l))) continue;
    if (issue.labels.includes("kind:epic")) continue;

    const currentStates = issue.labels.filter((l) => STATE_LABEL_SET.has(l));
    const currentState = currentStates.length === 1 ? (currentStates[0] ?? null) : null;
    // Never overwrite active claims or independent PM/human holds
    if (
      currentState === "state:in-progress" ||
      currentState === "state:deferred" ||
      currentState === "state:needs-human"
    ) {
      continue;
    }

    const openBlockers = issue.blockedBy
      .filter((b) => b.state === "OPEN" || (isLocalG2(b) && options.gates.G2 !== "done"))
      .map((b) => b.number)
      .sort((a, b) => a - b);

    // Case 1: open blocker(s) (or local G2 still open in docs/gates.json) -> state:blocked
    if (openBlockers.length > 0) {
      if (currentState === "state:blocked") continue;
      const blockerText = openBlockers.map((n) => `#${n}`).join(", ");
      const g2Note =
        openBlockers.includes(G2_ISSUE_NUMBER) &&
        issue.blockedBy.some((b) => isLocalG2(b) && b.state === "CLOSED")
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

    // Case 2: 0 open blockers, but a prerequisite closed without COMPLETED (NOT_PLANNED / DUPLICATE)
    // Applies to BOTH state:blocked and state:ready (and missing state) so abandoned work is never left ready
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

    // Case 3: 0 open blockers, all closed blockers COMPLETED -> promote blocked or missing-state issue
    const shouldPromote =
      currentState === "state:blocked" ||
      (currentStates.length === 0 && issue.blockedBy.length > 0);
    if (!shouldPromote) continue;

    const targetState = targetStateAfterUnblock(issue.labels);
    const triggerMention =
      options.triggerIssue !== undefined &&
      issue.blockedBy.some(
        (b) => b.number === options.triggerIssue && b.repository.toLowerCase() === expectedLower,
      )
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
): Promise<{
  applied: number[];
  skipped: number[];
  errors: string[];
  commentWarnings: string[];
}> {
  const applied: number[] = [];
  const skipped: number[] = [];
  const errors: string[] = [];
  const commentWarnings: string[] = [];

  for (const action of actions) {
    if (options.dryRun) {
      applied.push(action.issue);
      continue;
    }
    try {
      const live = await client.getIssue(action.issue);
      if (live.state !== "open") {
        skipped.push(action.issue);
        continue;
      }
      // CAS check: discard stale plan if state changed concurrently (e.g. in-progress, deferred, needs-human)
      const liveState = singleStateOf(live.labels);
      if (liveState !== action.fromState) {
        skipped.push(action.issue);
        continue;
      }
      // Re-validate destination against fresh actor/kind/gate labels
      if (
        action.targetState === "state:ready" &&
        targetStateAfterUnblock(live.labels) !== "state:ready"
      ) {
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
      applied.push(action.issue);
      // Best-effort explanatory comment: report failure separately without misreporting label apply
      try {
        await client.postComment(action.issue, action.comment);
      } catch (commentErr) {
        commentWarnings.push(
          `#${action.issue} comment failed after label update: ${
            commentErr instanceof Error ? commentErr.message : String(commentErr)
          }`,
        );
      }
    } catch (err) {
      errors.push(`#${action.issue}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { applied, skipped, errors, commentWarnings };
}

interface GraphBoardNode {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly repository: { readonly nameWithOwner: string };
  readonly labels: { readonly nodes: readonly { readonly name: string }[] };
  readonly blockedBy: {
    readonly nodes: readonly {
      readonly number: number;
      readonly repository: { readonly nameWithOwner: string };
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
                  repository { nameWithOwner }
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
      repository: b.repository.nameWithOwner,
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
  for (const warn of result.commentWarnings) console.warn(`Warning: ${warn}`);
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
