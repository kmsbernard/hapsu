/**
 * Live GitHub issue audit for CI (fail-closed, read-only).
 *
 * Replaces the committed issue-snapshot file and drift workflow:
 * - Reads docs/spec-waivers.json, docs/spec-row-waivers.json,
 *   packages/checks/known-defects.json, and docs/gates.json from the repo.
 * - Queries live GitHub issues (including native blockedBy) via GraphQL using
 *   GITHUB_TOKEN / GH_TOKEN (or `gh auth token` locally).
 * - Fails closed on missing credentials, API/GraphQL errors, expired waivers,
 *   stale/missing known-defect pins, G2 gate-mirror mismatch, or broken agent
 *   queue labels (e.g., `state:ready` with an open blocker).
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type KnownDefectPin, parsePins } from "./known-defects.ts";
import {
  parseRowWaivers,
  parseWaiverList,
  ROW_WAIVERS_REL,
  WAIVERS_REL,
  type Waiver,
} from "./spec-trace.ts";

export const GATES_REL = "docs/gates.json";
export const KNOWN_DEFECTS_REL = "packages/checks/known-defects.json";
export const G2_MIRROR_ISSUE = 52;

export const WORK_STATES = [
  "state:ready",
  "state:in-progress",
  "state:blocked",
  "state:needs-human",
  "state:deferred",
] as const;

export const WORK_ACTORS = ["actor:implementer", "actor:mac", "actor:pm", "actor:human"] as const;

export const WORK_KINDS = ["kind:epic", "kind:task", "kind:decision", "kind:defect"] as const;

export const AUTOMATED_ALERT_LABELS = ["ci-failure", "sdk-drift"] as const;

export interface LiveBlockerRef {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
}

export interface LiveGraphIssue {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: readonly string[];
  readonly blockedBy: readonly LiveBlockerRef[];
}

export interface IssueAuditInput {
  readonly waivers: readonly Waiver[];
  readonly rowWaivers: readonly Waiver[];
  readonly pins: readonly KnownDefectPin[];
  readonly gates: { readonly G2: "open" | "done" };
  readonly issues: ReadonlyMap<number, LiveGraphIssue>;
}

export function parseGates(body: string): { G2: "open" | "done" } {
  const data = JSON.parse(body) as unknown;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("G2 could not be parsed (expected an object)");
  }
  const record = data as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || (record.G2 !== "open" && record.G2 !== "done")) {
    throw new Error("G2 could not be parsed (expected open or done)");
  }
  return { G2: record.G2 };
}

function isAutomatedAlert(issue: LiveGraphIssue): boolean {
  return AUTOMATED_ALERT_LABELS.some((label) => issue.labels.includes(label));
}

export function auditIssuesAgainstRepo(input: IssueAuditInput): string[] {
  const problems: string[] = [];

  // 1. G2 gate mirror consistency
  const g2Issue = input.issues.get(G2_MIRROR_ISSUE);
  if (!g2Issue?.labels.includes("gate")) {
    problems.push(`G2 gate mirror issue #${G2_MIRROR_ISSUE} is missing or lacks the "gate" label`);
  } else {
    const expectedState = input.gates.G2 === "done" ? "CLOSED" : "OPEN";
    if (g2Issue.state !== expectedState) {
      problems.push(
        `G2 mirror issue #${G2_MIRROR_ISSUE} is ${g2Issue.state}, disagreeing with ${GATES_REL} (G2=${input.gates.G2})`,
      );
    }
  }

  // 2. Spec waivers and row waivers
  for (const waiver of [...input.waivers, ...input.rowWaivers]) {
    const owner = input.issues.get(waiver.issue);
    if (!owner) {
      problems.push(`waiver ${waiver.id} references unknown GitHub issue #${waiver.issue}`);
    }
    if (waiver.expires_when.kind === "issue_closed") {
      const target = input.issues.get(waiver.expires_when.issue);
      if (!target) {
        problems.push(
          `waiver ${waiver.id} expires_when references unknown GitHub issue #${waiver.expires_when.issue}`,
        );
      } else if (target.state === "CLOSED") {
        problems.push(
          `waiver ${waiver.id} has expired (GitHub issue #${waiver.expires_when.issue} is closed): add tests or renew with a reason`,
        );
      }
    }
  }

  // 3. Known-defect pins <-> GitHub issues
  const pinnedIssues = new Set<number>();
  for (const pin of input.pins) {
    pinnedIssues.add(pin.issue);
    const issue = input.issues.get(pin.issue);
    if (!issue) {
      problems.push(`known-defect pin ${pin.id} references unknown GitHub issue #${pin.issue}`);
      continue;
    }
    if (issue.state === "CLOSED") {
      problems.push(
        `known-defect pin ${pin.id} references closed issue #${pin.issue}; remove or update the pin`,
      );
      continue;
    }
    if (pin.kind === "undecided") {
      const stillUndecided =
        issue.labels.includes("kind:decision") && issue.labels.includes("state:needs-human");
      if (!stillUndecided) {
        problems.push(
          `known-defect pin ${pin.id} is undecided, but #${pin.issue} is not an open kind:decision + state:needs-human issue; reclassify or remove the pin`,
        );
      }
    }
  }

  // 4. Open issue checks: defect pin coverage & agent queue hygiene
  const stateSet = new Set<string>(WORK_STATES);
  const actorSet = new Set<string>(WORK_ACTORS);
  const kindSet = new Set<string>(WORK_KINDS);

  for (const issue of input.issues.values()) {
    if (issue.state !== "OPEN" || isAutomatedAlert(issue)) continue;

    if (issue.labels.includes("kind:defect") && !pinnedIssues.has(issue.number)) {
      problems.push(`open kind:defect issue #${issue.number} has no pin in ${KNOWN_DEFECTS_REL}`);
    }

    const states = issue.labels.filter((l) => stateSet.has(l));
    const actors = issue.labels.filter((l) => actorSet.has(l));
    const kinds = issue.labels.filter((l) => kindSet.has(l));

    if (kinds.length !== 1) {
      problems.push(
        `open issue #${issue.number} must have exactly one kind:* label (found: ${kinds.join(", ") || "none"})`,
      );
    }
    if (states.length !== 1) {
      problems.push(
        `open issue #${issue.number} must have exactly one state:* label (found: ${states.join(", ") || "none"})`,
      );
    }
    if (actors.length !== 1) {
      problems.push(
        `open issue #${issue.number} must have exactly one actor:* label (found: ${actors.join(", ") || "none"})`,
      );
    }

    const openBlockers = issue.blockedBy.filter((b) => b.state === "OPEN").map((b) => b.number);
    if (states[0] === "state:blocked" && openBlockers.length === 0) {
      problems.push(
        `open issue #${issue.number} is labelled state:blocked but has no open GitHub blockedBy issues`,
      );
    }
    if (states[0] === "state:ready" && openBlockers.length > 0) {
      problems.push(
        `open issue #${issue.number} is labelled state:ready but is blocked by open issue(s): ${openBlockers.map((n) => `#${n}`).join(", ")}`,
      );
    }
  }

  return problems.sort();
}

export function resolveGitHubToken(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  if (env.GITHUB_ACTIONS === "true") {
    throw new Error("GITHUB_TOKEN is required in GitHub Actions");
  }
  try {
    const token = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (token) return token;
  } catch {
    // Fall through to fail-closed error below.
  }
  throw new Error("Missing GitHub token (set GITHUB_TOKEN/GH_TOKEN or authenticate with gh)");
}

export function resolveRepository(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): { owner: string; name: string } {
  const fromEnv = env.GITHUB_REPOSITORY?.trim();
  if (fromEnv && /^[^/\s]+\/[^/\s]+$/.test(fromEnv)) {
    const [owner, name] = fromEnv.split("/") as [string, string];
    return { owner, name };
  }
  const remote = execFileSync("git", ["remote", "get-url", "origin"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(remote);
  if (!match?.[1] || !match[2]) {
    throw new Error(`Could not determine GitHub repository from origin (${remote})`);
  }
  return { owner: match[1], name: match[2] };
}

interface GraphQLIssueNode {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: { readonly nodes: readonly { readonly name: string }[] };
  readonly blockedBy: {
    readonly nodes: readonly { readonly number: number; readonly state: "OPEN" | "CLOSED" }[];
  };
}

function toLiveGraphIssue(node: GraphQLIssueNode): LiveGraphIssue {
  return {
    number: node.number,
    state: node.state,
    labels: node.labels.nodes.map((l) => l.name),
    blockedBy: node.blockedBy.nodes.map((b) => ({ number: b.number, state: b.state })),
  };
}

async function runGraphQL<T>(
  apiUrl: string,
  token: string,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const endpoint = `${apiUrl.replace(/\/$/, "")}/graphql`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "hapsu-issue-audit",
    },
    body: JSON.stringify(variables ? { query, variables } : { query }),
  });
  if (!res.ok) {
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as { data?: T; errors?: readonly { message: string }[] };
  if (body.errors?.length) {
    throw new Error(`GitHub GraphQL errors: ${body.errors.map((e) => e.message).join("; ")}`);
  }
  if (!body.data) throw new Error("GitHub GraphQL response missing data");
  return body.data;
}

export async function fetchRepoIssues(
  owner: string,
  name: string,
  referencedNumbers: readonly number[],
  token: string,
  apiUrl = process.env.GITHUB_API_URL || "https://api.github.com",
): Promise<Map<number, LiveGraphIssue>> {
  const issues = new Map<number, LiveGraphIssue>();

  // Fetch all open issues (paginated)
  let cursor: string | null = null;
  type OpenIssuesPage = {
    repository: {
      issues: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: GraphQLIssueNode[];
      };
    };
  };
  for (let page = 0; page < 20; page++) {
    const data: OpenIssuesPage = await runGraphQL<OpenIssuesPage>(
      apiUrl,
      token,
      `query($owner: String!, $name: String!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          issues(states: [OPEN], first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              number
              state
              labels(first: 50) { nodes { name } }
              blockedBy(first: 50) { nodes { number state } }
            }
          }
        }
      }`,
      { owner, name, cursor },
    );
    for (const node of data.repository.issues.nodes) {
      issues.set(node.number, toLiveGraphIssue(node));
    }
    if (!data.repository.issues.pageInfo.hasNextPage) break;
    cursor = data.repository.issues.pageInfo.endCursor;
  }

  // Fetch any referenced issues not in the open set (e.g., closed issues referenced by waivers/pins/gates)
  const missing = [...new Set(referencedNumbers)].filter((n) => !issues.has(n));
  for (let start = 0; start < missing.length; start += 40) {
    const chunk = missing.slice(start, start + 40);
    const fields = chunk
      .map(
        (n) =>
          `i${n}: issue(number: ${n}) { number state labels(first: 50) { nodes { name } } blockedBy(first: 50) { nodes { number state } } }`,
      )
      .join("\n");
    const data = await runGraphQL<{ repository: Record<string, GraphQLIssueNode | null> }>(
      apiUrl,
      token,
      `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          ${fields}
        }
      }`,
      { owner, name },
    );
    for (const node of Object.values(data.repository)) {
      if (node) issues.set(node.number, toLiveGraphIssue(node));
    }
  }

  return issues;
}

export async function runLiveIssueAudit(repoRoot: string): Promise<string[]> {
  const waiversRaw = JSON.parse(readFileSync(path.join(repoRoot, WAIVERS_REL), "utf8")) as unknown;
  const waiverParse = parseWaiverList(waiversRaw);
  const rowWaiversPath = path.join(repoRoot, ROW_WAIVERS_REL);
  const rowWaiversRaw = existsSync(rowWaiversPath)
    ? (JSON.parse(readFileSync(rowWaiversPath, "utf8")) as unknown)
    : [];
  const rowWaiverParse = parseRowWaivers(rowWaiversRaw);
  const pinsRaw = JSON.parse(
    readFileSync(path.join(repoRoot, KNOWN_DEFECTS_REL), "utf8"),
  ) as unknown;
  const pinParse = parsePins(pinsRaw);
  const gates = parseGates(readFileSync(path.join(repoRoot, GATES_REL), "utf8"));

  const parseProblems = [
    ...waiverParse.problems.map((p) => p.detail),
    ...rowWaiverParse.problems.map((p) => p.detail),
    ...pinParse.problems,
  ];
  if (parseProblems.length > 0) return parseProblems;

  const referenced = [
    G2_MIRROR_ISSUE,
    ...waiverParse.waivers.flatMap((w) =>
      w.expires_when.kind === "issue_closed" ? [w.issue, w.expires_when.issue] : [w.issue],
    ),
    ...rowWaiverParse.waivers.flatMap((w) =>
      w.expires_when.kind === "issue_closed" ? [w.issue, w.expires_when.issue] : [w.issue],
    ),
    ...pinParse.pins.map((p) => p.issue),
  ];

  const token = resolveGitHubToken();
  const { owner, name } = resolveRepository(repoRoot);
  const issues = await fetchRepoIssues(owner, name, referenced, token);
  return auditIssuesAgainstRepo({
    waivers: waiverParse.waivers,
    rowWaivers: rowWaiverParse.waivers,
    pins: pinParse.pins,
    gates,
    issues,
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  runLiveIssueAudit(repoRoot)
    .then((problems) => {
      if (problems.length > 0) {
        console.error("Issue audit failed:");
        for (const p of problems) console.error(`  - ${p}`);
        process.exit(1);
      }
      console.log(
        "Issue audit passed (waivers, known-defect pins, G2 mirror, agent queue hygiene).",
      );
    })
    .catch((err) => {
      console.error(`Issue audit error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
