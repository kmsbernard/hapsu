/**
 * Full-board idempotent reconciler for GitHub native `blockedBy` edges.
 *
 * Triggered by `.github/workflows/issue-unblock.yml` on `issues: [closed, reopened]`,
 * a 6-hourly safety-net schedule, and `workflow_dispatch`.
 *
 * Rules (docs/issue-tracking.md):
 * - An open blocker (or local G2 `#52` while `docs/gates.json` records G2 as open) adds `blocked`.
 * - When an issue labelled `blocked` has no open blocker left and every blocker closed as
 *   `COMPLETED`, `blocked` is removed. A `kind:decision` issue gets `needs-owner` instead.
 * - When an issue labelled `blocked` has no open blocker left but a blocker closed as
 *   `NOT_PLANNED` / `DUPLICATE`, `blocked` is replaced by `needs-owner`.
 * - Transitions are keyed on `blocked` only, so removing `needs-owner` after the owner answers is
 *   never undone by a later sweep. Labels are added before they are removed, one at a time, so
 *   unrelated labels added concurrently are never erased.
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
export const BLOCKED_LABEL = "blocked";
export const NEEDS_OWNER_LABEL = "needs-owner";
const AUTOMATED_ALERT_LABELS = new Set(["ci-failure", "sdk-drift"]);
/**
 * External intake labels (`.github/ISSUE_TEMPLATE/bug-report.yml`). A maintainer triages these
 * issues by hand and relabels them as `kind:defect` / `kind:task`; the reconciler never touches an
 * untriaged report, even when it has native `Blocked by` links.
 */
export const TRIAGE_ONLY_LABELS = new Set<string>(["kind:bug-report"]);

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

export type ReconcileReason = "completed" | "abandoned" | "reblocked";

export interface ReconcileAction {
  readonly issue: number;
  readonly reason: ReconcileReason;
  /** Labels to add (before any removal). */
  readonly add: readonly string[];
  /** Labels to remove (after the additions). */
  readonly remove: readonly string[];
  readonly comment: string;
}

/** Labels to add when every blocker of a `blocked` issue closed as completed. */
export function labelsAfterUnblock(labels: readonly string[]): string[] {
  return labels.includes("kind:decision") ? [NEEDS_OWNER_LABEL] : [];
}

function hasTriageOnlyLabel(labels: readonly string[]): boolean {
  return labels.some((l) => TRIAGE_ONLY_LABELS.has(l));
}

function describeLabels(add: readonly string[], remove: readonly string[]): string {
  const parts = [...add.map((l) => `added \`${l}\``), ...remove.map((l) => `removed \`${l}\``)];
  return `${parts.join(" and ")}.`.replace(/^./, (c) => c.toUpperCase());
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
    if (hasTriageOnlyLabel(issue.labels)) continue;

    const isBlocked = issue.labels.includes(BLOCKED_LABEL);
    const hasNeedsOwner = issue.labels.includes(NEEDS_OWNER_LABEL);
    const openBlockers = issue.blockedBy
      .filter((b) => b.state === "OPEN" || (isLocalG2(b) && options.gates.G2 !== "done"))
      .map((b) => b.number)
      .sort((a, b) => a - b);

    // Case 1: open blocker(s) (or local G2 still open in docs/gates.json) -> blocked
    if (openBlockers.length > 0) {
      if (isBlocked) continue;
      const blockerText = openBlockers.map((n) => `#${n}`).join(", ");
      const g2Note =
        openBlockers.includes(G2_ISSUE_NUMBER) &&
        issue.blockedBy.some((b) => isLocalG2(b) && b.state === "CLOSED")
          ? ` (G2 is still \`open\` in \`${GATES_REL}\`)`
          : "";
      actions.push({
        issue: issue.number,
        reason: "reblocked",
        add: [BLOCKED_LABEL],
        remove: [],
        comment: `Blocked by open prerequisite(s) ${blockerText}${g2Note}. Added \`${BLOCKED_LABEL}\`.`,
      });
      continue;
    }

    // Every other transition starts from `blocked`, so a sweep never re-adds a removed needs-owner.
    if (!isBlocked) continue;

    // Case 2: no open blockers, but a prerequisite closed without COMPLETED (NOT_PLANNED / DUPLICATE)
    const nonCompleted = issue.blockedBy
      .filter((b) => b.state === "CLOSED" && b.stateReason !== "COMPLETED")
      .map((b) => `#${b.number} (${b.stateReason ?? "unknown"})`);
    if (nonCompleted.length > 0) {
      const add = hasNeedsOwner ? [] : [NEEDS_OWNER_LABEL];
      actions.push({
        issue: issue.number,
        reason: "abandoned",
        add,
        remove: [BLOCKED_LABEL],
        comment: `Prerequisite(s) closed without completion: ${nonCompleted.join(", ")}. ${describeLabels(add, [BLOCKED_LABEL])} The owner decides what happens next.`,
      });
      continue;
    }

    // Case 3: no open blockers, all closed blockers COMPLETED -> drop blocked (decisions -> needs-owner)
    const triggerMention =
      options.triggerIssue !== undefined &&
      issue.blockedBy.some(
        (b) => b.number === options.triggerIssue && b.repository.toLowerCase() === expectedLower,
      )
        ? `Blocker #${options.triggerIssue} closed and no open blockers remain.`
        : "All blockers are completed.";
    const add = labelsAfterUnblock(issue.labels).filter((l) => !issue.labels.includes(l));
    actions.push({
      issue: issue.number,
      reason: "completed",
      add,
      remove: [BLOCKED_LABEL],
      comment: `${triggerMention} ${describeLabels(add, [BLOCKED_LABEL])}`,
    });
  }

  return actions.sort((a, b) => a.issue - b.issue);
}

export interface IssueRestClient {
  getIssue(issueNumber: number): Promise<{ state: string; labels: string[] }>;
  addLabels(issueNumber: number, labels: readonly string[]): Promise<void>;
  removeLabel(issueNumber: number, label: string): Promise<void>;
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
  const request = async (
    method: string,
    suffix: string,
    body?: unknown,
    allow404 = false,
  ): Promise<Response> => {
    const res = await fetchImpl(`${base}${suffix}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok && !(allow404 && res.status === 404)) {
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
    async addLabels(issueNumber, labels) {
      await request("POST", `/issues/${issueNumber}/labels`, { labels: [...labels] });
    },
    async removeLabel(issueNumber, label) {
      await request(
        "DELETE",
        `/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
        undefined,
        true,
      );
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
      // The plan holds only while `blocked` is where the board read left it.
      const expectBlocked = action.reason !== "reblocked";
      if (
        live.state !== "open" ||
        hasTriageOnlyLabel(live.labels) ||
        live.labels.includes(BLOCKED_LABEL) !== expectBlocked
      ) {
        skipped.push(action.issue);
        continue;
      }
      const toAdd = action.add.filter((l) => !live.labels.includes(l));
      if (toAdd.length > 0) await client.addLabels(action.issue, toAdd);
      for (const label of action.remove) {
        if (live.labels.includes(label)) await client.removeLabel(action.issue, label);
      }
      applied.push(action.issue);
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
    console.log("Board reconciled: no label changes needed.");
    return;
  }

  if (dryRun) {
    for (const a of actions) {
      console.log(
        `[dry-run] #${a.issue} (${a.reason}): +[${a.add.join(",")}] -[${a.remove.join(",")}]`,
      );
    }
    return;
  }

  const client = createRestClient(owner, name, token, apiUrl);
  const result = await applyReconcileActions(actions, client);
  for (const num of result.applied) console.log(`Reconciled #${num}`);
  for (const num of result.skipped) console.log(`Skipped #${num} (changed concurrently)`);
  for (const warn of result.commentWarnings) console.warn(`Warning: ${warn}`);
  if (result.errors.length > 0) {
    console.error("Board reconciliation failed on one or more issues:");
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
