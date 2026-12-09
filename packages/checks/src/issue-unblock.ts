/**
 * Automatic state:blocked -> state:ready / state:needs-human transition when all
 * native GitHub blockedBy issues are closed.
 *
 * Triggered by `.github/workflows/issue-unblock.yml` on `issues: [closed]` or
 * manually via `workflow_dispatch` (`--sweep` checks all open state:blocked issues).
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { type LiveGraphIssue, resolveGitHubToken, resolveRepository } from "./issue-audit.ts";

export interface UnblockAction {
  readonly issue: number;
  readonly removeLabel: "state:blocked";
  readonly addLabel: "state:ready" | "state:needs-human";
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

export function computeUnblockActions(
  candidates: readonly LiveGraphIssue[],
  closedTrigger?: number,
): UnblockAction[] {
  const actions: UnblockAction[] = [];
  for (const issue of candidates) {
    if (issue.state !== "OPEN") continue;
    if (!issue.labels.includes("state:blocked")) continue;
    const hasOpenBlocker = issue.blockedBy.some((b) => b.state === "OPEN");
    if (hasOpenBlocker) continue;
    const addLabel = targetStateAfterUnblock(issue.labels);
    const reason =
      closedTrigger !== undefined
        ? `Blocker #${closedTrigger} closed and no open blockers remain.`
        : "No open blockers remain.";
    actions.push({
      issue: issue.number,
      removeLabel: "state:blocked",
      addLabel,
      comment: `${reason} Automatically moved from \`state:blocked\` to \`${addLabel}\`.`,
    });
  }
  return actions.sort((a, b) => a.issue - b.issue);
}

interface GraphNode {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: { readonly nodes: readonly { readonly name: string }[] };
  readonly blockedBy: {
    readonly nodes: readonly { readonly number: number; readonly state: "OPEN" | "CLOSED" }[];
  };
}

function toLive(node: GraphNode): LiveGraphIssue {
  return {
    number: node.number,
    state: node.state,
    labels: node.labels.nodes.map((l) => l.name),
    blockedBy: node.blockedBy.nodes.map((b) => ({ number: b.number, state: b.state })),
  };
}

async function graphql<T>(
  apiUrl: string,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${apiUrl.replace(/\/$/, "")}/graphql`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "hapsu-issue-unblock",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { data?: T; errors?: readonly { message: string }[] };
  if (body.errors?.length) {
    throw new Error(`GraphQL errors: ${body.errors.map((e) => e.message).join("; ")}`);
  }
  if (!body.data) throw new Error("GraphQL response missing data");
  return body.data;
}

async function rest(
  apiUrl: string,
  token: string,
  method: string,
  endpoint: string,
  body?: unknown,
): Promise<void> {
  const res = await fetch(`${apiUrl.replace(/\/$/, "")}${endpoint}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "hapsu-issue-unblock",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    throw new Error(
      `GitHub REST ${method} ${endpoint} failed (${res.status}): ${await res.text()}`,
    );
  }
}

async function run(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const token = resolveGitHubToken();
  const { owner, name } = resolveRepository(repoRoot);
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
  const dryRun = process.argv.includes("--dry-run");
  const rawClosed = process.env.UNBLOCK_CLOSED_ISSUE?.trim();
  const closedNumber = rawClosed ? Number(rawClosed) : undefined;
  if (rawClosed && (!Number.isSafeInteger(closedNumber) || (closedNumber ?? 0) < 1)) {
    throw new Error(`Invalid UNBLOCK_CLOSED_ISSUE: ${rawClosed}`);
  }

  let candidates: LiveGraphIssue[];
  if (closedNumber !== undefined) {
    const data = await graphql<{
      repository: { issue: { blocking: { nodes: GraphNode[] } } | null };
    }>(
      apiUrl,
      token,
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          issue(number: $number) {
            blocking(first: 100) {
              nodes {
                number
                state
                labels(first: 50) { nodes { name } }
                blockedBy(first: 50) { nodes { number state } }
              }
            }
          }
        }
      }`,
      { owner, name, number: closedNumber },
    );
    candidates = (data.repository.issue?.blocking.nodes ?? []).map(toLive);
  } else {
    const data = await graphql<{
      repository: { issues: { nodes: GraphNode[] } };
    }>(
      apiUrl,
      token,
      `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          issues(states: [OPEN], labels: ["state:blocked"], first: 100) {
            nodes {
              number
              state
              labels(first: 50) { nodes { name } }
              blockedBy(first: 50) { nodes { number state } }
            }
          }
        }
      }`,
      { owner, name },
    );
    candidates = data.repository.issues.nodes.map(toLive);
  }

  const actions = computeUnblockActions(candidates, closedNumber);
  if (actions.length === 0) {
    console.log("No blocked issues became ready.");
    return;
  }

  for (const action of actions) {
    if (dryRun) {
      console.log(`[dry-run] #${action.issue}: ${action.removeLabel} -> ${action.addLabel}`);
      continue;
    }
    const base = `/repos/${owner}/${name}/issues/${action.issue}`;
    await rest(apiUrl, token, "DELETE", `${base}/labels/${encodeURIComponent(action.removeLabel)}`);
    await rest(apiUrl, token, "POST", `${base}/labels`, { labels: [action.addLabel] });
    await rest(apiUrl, token, "POST", `${base}/comments`, { body: action.comment });
    console.log(`Unblocked #${action.issue}: ${action.removeLabel} -> ${action.addLabel}`);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  run().catch((err) => {
    console.error(`Issue unblock error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
