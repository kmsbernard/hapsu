/**
 * Live GitHub issue staleness check for CI (fail-closed, read-only).
 *
 * Intentionally minimal — checks only code-coupled references explicitly listed
 * in the repository so filing or editing unrelated GitHub issues never breaks CI:
 * - docs/spec-waivers.json & docs/spec-row-waivers.json: every referenced issue
 *   must exist, and no `issue_closed` waiver may remain once its target issue is
 *   closed (or is being closed by the current PR via `closingIssuesReferences`).
 * - packages/checks/known-defects.json: every pinned issue must exist and remain
 *   open (not already closed and not being closed by the current PR).
 * - docs/gates.json: valid JSON (`{ "G2": "open" | "done" }`), authoritative on
 *   its own without coupling PRs to GitHub issue close timing.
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
const MAX_GRAPHQL_PAGES = 50;

export interface LiveIssueSummary {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: readonly string[];
}

export interface IssueAuditInput {
  readonly waivers: readonly Waiver[];
  readonly rowWaivers: readonly Waiver[];
  readonly pins: readonly KnownDefectPin[];
  readonly issues: ReadonlyMap<number, LiveIssueSummary>;
  /** Same-repo issue numbers GitHub will close when the current PR merges. */
  readonly closingIssues?: ReadonlySet<number>;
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

export function auditReferencedIssues(input: IssueAuditInput): string[] {
  const problems: string[] = [];
  const closing = input.closingIssues ?? new Set<number>();

  const effectiveState = (issue: LiveIssueSummary): "OPEN" | "CLOSED" =>
    closing.has(issue.number) ? "CLOSED" : issue.state;

  // 1. Spec waivers & row waivers
  for (const waiver of [...input.waivers, ...input.rowWaivers]) {
    if (!input.issues.has(waiver.issue)) {
      problems.push(`waiver ${waiver.id} references unknown GitHub issue #${waiver.issue}`);
    }
    if (waiver.expires_when.kind === "issue_closed") {
      const targetNum = waiver.expires_when.issue;
      const target = input.issues.get(targetNum);
      if (!target) {
        problems.push(
          `waiver ${waiver.id} expires_when references unknown GitHub issue #${targetNum}`,
        );
      } else if (effectiveState(target) === "CLOSED") {
        const why = closing.has(targetNum)
          ? `this PR closes GitHub issue #${targetNum}`
          : `GitHub issue #${targetNum} is closed`;
        problems.push(`waiver ${waiver.id} has expired (${why}): add tests or renew with a reason`);
      }
    }
  }

  // 2. Known-defect & undecided-decision pins
  for (const pin of input.pins) {
    const issue = input.issues.get(pin.issue);
    if (!issue) {
      problems.push(`known-defect pin ${pin.id} references unknown GitHub issue #${pin.issue}`);
      continue;
    }
    if (effectiveState(issue) === "CLOSED") {
      const why = closing.has(pin.issue)
        ? `this PR closes #${pin.issue}`
        : `issue #${pin.issue} is closed`;
      problems.push(`known-defect pin ${pin.id} is stale (${why}); remove or update the pin`);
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

export type GraphQLRunner = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;

export function createGraphQLRunner(
  token: string,
  apiUrl = process.env.GITHUB_API_URL || "https://api.github.com",
  fetchImpl: typeof fetch = fetch,
): GraphQLRunner {
  const endpoint = `${apiUrl.replace(/\/$/, "")}/graphql`;
  return async <T>(query: string, variables?: Record<string, unknown>): Promise<T> => {
    const res = await fetchImpl(endpoint, {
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
  };
}

export async function paginateConnection<TNode>(
  fetchPage: (cursor: string | null) => Promise<{
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: readonly TNode[];
  }>,
  label: string,
  maxPages = MAX_GRAPHQL_PAGES,
): Promise<TNode[]> {
  const items: TNode[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const conn = await fetchPage(cursor);
    items.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) return items;
    const next = conn.pageInfo.endCursor;
    if (!next || seenCursors.has(next)) {
      throw new Error(`${label} pagination failed: missing or repeated cursor`);
    }
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error(`${label} pagination exceeded ${maxPages}-page ceiling`);
}

interface GraphQLIssueNode {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: { readonly nodes: readonly { readonly name: string }[] };
}

export async function fetchReferencedIssues(
  owner: string,
  name: string,
  numbers: readonly number[],
  runQuery: GraphQLRunner,
): Promise<Map<number, LiveIssueSummary>> {
  const issues = new Map<number, LiveIssueSummary>();
  const unique = [...new Set(numbers)].sort((a, b) => a - b);
  for (let start = 0; start < unique.length; start += 40) {
    const chunk = unique.slice(start, start + 40);
    const fields = chunk
      .map(
        (n) => `i${n}: issue(number: ${n}) { number state labels(first: 50) { nodes { name } } }`,
      )
      .join("\n");
    const data = await runQuery<{ repository: Record<string, GraphQLIssueNode | null> }>(
      `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          ${fields}
        }
      }`,
      { owner, name },
    );
    for (const node of Object.values(data.repository)) {
      if (!node) continue;
      issues.set(node.number, {
        number: node.number,
        state: node.state,
        labels: node.labels.nodes.map((l) => l.name),
      });
    }
  }
  return issues;
}

export async function fetchPrClosingIssues(
  owner: string,
  name: string,
  prNumber: number,
  runQuery: GraphQLRunner,
): Promise<Set<number>> {
  const repoFull = `${owner}/${name}`.toLowerCase();
  type ClosingNode = {
    readonly number: number;
    readonly repository: { readonly nameWithOwner: string };
  };
  const nodes = await paginateConnection<ClosingNode>(async (cursor) => {
    const data = await runQuery<{
      repository: {
        pullRequest: {
          closingIssuesReferences: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: ClosingNode[];
          };
        } | null;
      };
    }>(
      `query($owner: String!, $name: String!, $pr: Int!, $cursor: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $pr) {
            closingIssuesReferences(first: 100, after: $cursor) {
              pageInfo { hasNextPage endCursor }
              nodes {
                number
                repository { nameWithOwner }
              }
            }
          }
        }
      }`,
      { owner, name, pr: prNumber, cursor },
    );
    if (!data.repository.pullRequest) {
      throw new Error(`Pull request #${prNumber} not found in ${owner}/${name}`);
    }
    return data.repository.pullRequest.closingIssuesReferences;
  }, `PR #${prNumber} closingIssuesReferences`);

  const sameRepo = new Set<number>();
  for (const node of nodes) {
    if (node.repository.nameWithOwner.toLowerCase() === repoFull) {
      sameRepo.add(node.number);
    }
  }
  return sameRepo;
}

export async function runLiveIssueAudit(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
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
  parseGates(readFileSync(path.join(repoRoot, GATES_REL), "utf8"));

  const parseProblems = [
    ...waiverParse.problems.map((p) => p.detail),
    ...rowWaiverParse.problems.map((p) => p.detail),
    ...pinParse.problems,
  ];
  if (parseProblems.length > 0) return parseProblems;

  const referenced = [
    ...waiverParse.waivers.flatMap((w) =>
      w.expires_when.kind === "issue_closed" ? [w.issue, w.expires_when.issue] : [w.issue],
    ),
    ...rowWaiverParse.waivers.flatMap((w) =>
      w.expires_when.kind === "issue_closed" ? [w.issue, w.expires_when.issue] : [w.issue],
    ),
    ...pinParse.pins.map((p) => p.issue),
  ];

  const token = resolveGitHubToken(env);
  const { owner, name } = resolveRepository(repoRoot, env);
  const runQuery = createGraphQLRunner(token, env.GITHUB_API_URL || "https://api.github.com");

  const rawPr = env.GITHUB_PR_NUMBER?.trim();
  let closingIssues = new Set<number>();
  if (rawPr) {
    const prNum = Number(rawPr);
    if (!Number.isSafeInteger(prNum) || prNum < 1) {
      throw new Error(`Invalid GITHUB_PR_NUMBER: ${rawPr}`);
    }
    closingIssues = await fetchPrClosingIssues(owner, name, prNum, runQuery);
  }

  const issues = await fetchReferencedIssues(owner, name, referenced, runQuery);
  return auditReferencedIssues({
    waivers: waiverParse.waivers,
    rowWaivers: rowWaiverParse.waivers,
    pins: pinParse.pins,
    issues,
    closingIssues,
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
      console.log("Issue audit passed (waiver expiry & known-defect pin staleness).");
    })
    .catch((err) => {
      console.error(`Issue audit error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
