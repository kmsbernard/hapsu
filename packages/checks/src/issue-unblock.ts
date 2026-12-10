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
 * - Checks protected states (`state:in-progress`, `state:deferred`, `state:needs-human`)
 *   by presence in both planning and writing so even multi-state edge cases never touch a claim/hold.
 * - Respects `docs/gates.json` for same-repo G2 (`#52`) only.
 * - Uses targeted add-first label mutations (`POST /labels` then `DELETE /labels/{old}`)
 *   with pre- and post-add fresh `GET` checks: never replaces the full label array, never
 *   erases unrelated labels added concurrently, rolls back an added automation label if a
 *   concurrent claim/hold appears between `GET` and `POST`, never strands an issue with
 *   zero `state:*` labels, and isolates comment failures from label transitions.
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
export const HARD_PROTECTED_STATES = new Set<string>(["state:in-progress", "state:deferred"]);
export const PROTECTED_STATES = new Set<string>([
  "state:in-progress",
  "state:deferred",
  "state:needs-human",
]);
const AUTOMATED_ALERT_LABELS = new Set(["ci-failure", "sdk-drift"]);
/**
 * External intake labels (`.github/ISSUE_TEMPLATE/bug-report.yml`). A maintainer triages these
 * issues by hand and relabels them as `kind:defect` / `kind:task`; the reconciler never moves an
 * untriaged report into an agent queue, even when it has native `Blocked by` links.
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
  readonly expectedStates: readonly string[];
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

function hasTriageOnlyLabel(labels: readonly string[]): boolean {
  return labels.some((l) => TRIAGE_ONLY_LABELS.has(l));
}

function hasHardProtectedState(labels: readonly string[]): boolean {
  return labels.some((l) => HARD_PROTECTED_STATES.has(l));
}

function hasProtectedState(labels: readonly string[]): boolean {
  return labels.some((l) => PROTECTED_STATES.has(l));
}

function sortedStatesOf(labels: readonly string[]): string[] {
  return labels.filter((l) => STATE_LABEL_SET.has(l)).sort();
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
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

    // Never overwrite active claims or explicit deferrals (checked by presence)
    if (hasHardProtectedState(issue.labels)) continue;

    const currentStates = sortedStatesOf(issue.labels);
    const hasNeedsHuman = currentStates.includes("state:needs-human");
    // Preserve any standalone state:needs-human hold; allow partial-transition recovery
    // ONLY when state:needs-human coexists with an obsolete state:ready / state:blocked
    // AND state:needs-human is still the required target outcome.
    if (hasNeedsHuman && sameStringList(currentStates, ["state:needs-human"])) continue;

    const openBlockers = issue.blockedBy
      .filter((b) => b.state === "OPEN" || (isLocalG2(b) && options.gates.G2 !== "done"))
      .map((b) => b.number)
      .sort((a, b) => a - b);

    // Case 1: open blocker(s) (or local G2 still open in docs/gates.json) -> state:blocked
    if (openBlockers.length > 0) {
      if (hasNeedsHuman) continue;
      if (sameStringList(currentStates, ["state:blocked"])) continue;
      const blockerText = openBlockers.map((n) => `#${n}`).join(", ");
      const g2Note =
        openBlockers.includes(G2_ISSUE_NUMBER) &&
        issue.blockedBy.some((b) => isLocalG2(b) && b.state === "CLOSED")
          ? ` (G2 is still \`open\` in \`${GATES_REL}\`)`
          : "";
      actions.push({
        issue: issue.number,
        reason: "reblocked",
        expectedStates: currentStates,
        targetState: "state:blocked",
        comment: `Blocked by open prerequisite(s) ${blockerText}${g2Note}. Moved to \`state:blocked\`.`,
      });
      continue;
    }

    // Case 2: 0 open blockers, but a prerequisite closed without COMPLETED (NOT_PLANNED / DUPLICATE)
    const nonCompleted = issue.blockedBy
      .filter((b) => b.state === "CLOSED" && b.stateReason !== "COMPLETED")
      .map((b) => `#${b.number} (${b.stateReason ?? "unknown"})`);

    if (nonCompleted.length > 0) {
      actions.push({
        issue: issue.number,
        reason: "abandoned",
        expectedStates: currentStates,
        targetState: "state:needs-human",
        comment: `Prerequisite(s) closed without completion: ${nonCompleted.join(", ")}. Moved to \`state:needs-human\` for triage instead of \`state:ready\`.`,
      });
      continue;
    }

    // Case 3: 0 open blockers, all closed blockers COMPLETED -> promote blocked, partial-dual, or missing-state issue
    const targetState = targetStateAfterUnblock(issue.labels);
    if (hasNeedsHuman && targetState !== "state:needs-human") continue;

    const hasObsoleteState =
      currentStates.includes("state:blocked") ||
      (hasNeedsHuman && currentStates.includes("state:ready"));
    const shouldPromote =
      hasObsoleteState || (currentStates.length === 0 && issue.blockedBy.length > 0);
    if (!shouldPromote) continue;
    const triggerMention =
      options.triggerIssue !== undefined &&
      issue.blockedBy.some(
        (b) => b.number === options.triggerIssue && b.repository.toLowerCase() === expectedLower,
      )
        ? `Blocker #${options.triggerIssue} closed and no open blockers remain.`
        : "All blockers are completed.";
    actions.push({
      issue: issue.number,
      reason: "completed",
      expectedStates: currentStates,
      targetState,
      comment: `${triggerMention} Automatically moved to \`${targetState}\`.`,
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
      const recoveringNeedsHuman =
        action.targetState === "state:needs-human" &&
        action.expectedStates.includes("state:needs-human");
      if (
        live.state !== "open" ||
        hasTriageOnlyLabel(live.labels) ||
        hasHardProtectedState(live.labels) ||
        (!recoveringNeedsHuman && hasProtectedState(live.labels))
      ) {
        skipped.push(action.issue);
        continue;
      }
      // CAS check on planned state labels
      const liveStates = sortedStatesOf(live.labels);
      if (!sameStringList(liveStates, action.expectedStates)) {
        skipped.push(action.issue);
        continue;
      }
      // Recompute destination in BOTH directions for completed-prerequisite promotions
      const effectiveTarget =
        action.reason === "completed" ? targetStateAfterUnblock(live.labels) : action.targetState;
      if (recoveringNeedsHuman && effectiveTarget !== "state:needs-human") {
        skipped.push(action.issue);
        continue;
      }

      if (sameStringList(liveStates, [effectiveTarget])) {
        skipped.push(action.issue);
        continue;
      }

      // Targeted add-first write: never replaces unrelated labels or concurrent claims
      const addedTarget = !live.labels.includes(effectiveTarget);
      if (addedTarget) {
        await client.addLabels(action.issue, [effectiveTarget]);
      }

      // Post-add verification:
      // 1. If a concurrent claim/hold or close arrived, roll back only what we added and skip.
      // 2. If the intended target disappeared before the second GET, preserve source labels and skip.
      // 3. If actor/kind/gate changed a completed promotion's destination, roll back and skip.
      // 4. If a triage-only label (kind:bug-report) arrived concurrently, roll back and skip.
      const afterAdd = await client.getIssue(action.issue);
      const afterStates = sortedStatesOf(afterAdd.labels);
      const concurrentProtected = afterAdd.labels.some(
        (l) => PROTECTED_STATES.has(l) && l !== effectiveTarget,
      );
      const destinationChanged =
        action.reason === "completed" &&
        targetStateAfterUnblock(afterAdd.labels) !== effectiveTarget;
      // If the second GET shows a standalone protected state (whether the issue started blocked
      // or had no initial state), preserve that hold instead of rolling it back. Role-only edits
      // starting from state:blocked still retain state:blocked in afterStates and roll back cleanly.
      const standaloneProtected =
        sameStringList(afterStates, [effectiveTarget]) && PROTECTED_STATES.has(effectiveTarget);
      // A concurrent triage label always undoes the state this run added (addedTarget means the
      // first GET did not carry it), even a standalone state:needs-human; a hold that already
      // existed on the first GET is never added by us, so it is never removed here.
      const triageArrived = hasTriageOnlyLabel(afterAdd.labels);
      if (afterAdd.state !== "open" || concurrentProtected || destinationChanged || triageArrived) {
        if (
          addedTarget &&
          afterAdd.labels.includes(effectiveTarget) &&
          (triageArrived || !standaloneProtected)
        ) {
          await client.removeLabel(action.issue, effectiveTarget);
        }
        skipped.push(action.issue);
        continue;
      }
      if (!afterAdd.labels.includes(effectiveTarget)) {
        skipped.push(action.issue);
        continue;
      }

      // Remove only the old non-protected state label(s) from our planned transition
      const toRemove = liveStates.filter((l) => l !== effectiveTarget && !PROTECTED_STATES.has(l));
      for (const oldLabel of toRemove) {
        await client.removeLabel(action.issue, oldLabel);
      }

      applied.push(action.issue);

      const comment =
        effectiveTarget === action.targetState
          ? action.comment
          : `All blockers are completed. Automatically moved to \`${effectiveTarget}\`.`;
      try {
        await client.postComment(action.issue, comment);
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
      console.log(
        `[dry-run] #${a.issue}: ${a.expectedStates.join(",") || "(none)"} -> ${a.targetState}`,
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
