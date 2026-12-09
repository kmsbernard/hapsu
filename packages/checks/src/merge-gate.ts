/**
 * Independent review, contract approval, and the pull request template (G-07).
 *
 * The job is advisory until branch protection or a ruleset is available. This
 * module does not call the protection API and does not change it. main-health
 * remains the safety net for the CI `check` job.
 *
 * Decisions the spec does not spell out:
 * - Either path satisfies independent review. The working path is the review
 *   record, written by any agent or model other than the implementer. An
 *   APPROVED review whose commit_id is the head SHA from another login stays
 *   in the check. There is no second GitHub identity, so that login path
 *   cannot pass today; the gap is on the G-07 row in docs/work-plan.md. A bad
 *   record does not veto a qualifying review.
 * - Logins, reviewer, and implementer are trimmed and compared without case.
 *   An APPROVED review counts by its presence. A later CHANGES_REQUESTED on
 *   the same SHA is not treated as revoking it.
 * - The record lives at docs/reviews/<pr>.md. head_sha equals the head, or
 *   GitHub's three-dot compare from that SHA to the head touches only that
 *   file (an empty diff counts). A compare of 300 files, or a missing compare,
 *   does not pass. Front matter is flat scalars, parsed here so the workflow
 *   does not install packages.
 * - The workflow event is pull_request_target, so GitHub loads
 *   .github/workflows/merge-gate.yml from the default branch. The job checks
 *   out only the pull request base SHA and runs this file from that checkout.
 *   The head is not checked out, and its code is not executed. Changed files,
 *   the review record, labels, and the body come from the GitHub API.
 *   pull_request_review is not a trigger: that event's ref is the merge
 *   branch, so the head's copy of the workflow would run. An APPROVED review
 *   is still read on the next pull_request_target run.
 * - Contract paths are packages/schema/, the public @hapsu/core files
 *   (src/index.ts and the modules it re-exports; src/webcrypto.ts is not
 *   exported), harness/core/ (index.ts re-exports every module there), and
 *   GATE_CONTRACT_FILES. That list is this file (isContractPath,
 *   GATE_CONTRACT_FILES, and MAINTAINER_APPROVAL_PATHS), the workflow, CODEOWNERS,
 *   and every module this file imports (pr-template.ts for the template,
 *   spec-trace.ts for the G2 readTaskRow read). Approval looks at the pull
 *   request file list, including a rename's old path. The review-record
 *   follow-up diff does not waive that.
 * - A label contract-approved:<prefix> or a trailer Contract-Approved: <sha>
 *   matches when the value is a hex prefix of the head at least 7 characters
 *   long. The label has no space after the colon. The trailer key is read
 *   only from the trailer block, case-insensitively, and may have space after
 *   the colon. The label is how approval is attached to an existing head. A
 *   trailer inside the head commit cannot name that commit's full SHA,
 *   because the SHA covers the message.
 * - The PM applies or approves contract-approved when a contract path changes.
 *   Today every agent pushes as kmsbernard, so the label or trailer proves
 *   intent was recorded, not a second identity. The same gap is on the G-07 row.
 * - Maintainer approval is a maintainer-approved label or a maintainer_approved
 *   quote on the review record. MAINTAINER_APPROVAL_PATHS lists the G2 schema
 *   tree (packages/schema/; brief stream-schema decision, work plan §2), the
 *   M3 publish files (.github/workflows/release.yml, packages/cli/package.json,
 *   packages/cli/build.mjs; work plan §3 and §5), fixtures/rows-changelog.json
 *   (golden-row reasons), and harness/recording-waivers.json (recording-waiver
 *   reasons). packages/schema/ is on the active list only once G2 status on
 *   the base branch is done. That status is readTaskRow on docs/work-plan.md
 *   at the pull request base SHA (HAPSU_BASE_SHA, fetched through the contents
 *   API). The head checkout is not consulted, and the SHA is never passed to
 *   a shell. Until then schema stays a contract path and needs
 *   contract-approved. The M3 paths and the two reason files are
 *   unconditional. A missing, unparseable, or unreadable base row is treated
 *   as done, and the reason is included in the gate output. There is no
 *   separate flag. The label minsik-approved and the review field
 *   minsik_approved are deprecated aliases (DEPRECATED_MAINTAINER_APPROVAL_ALIAS).
 *   They still pass, and the gate prints a deprecation notice. They are
 *   removed after the transition.
 * - Template sections are ATX headings with the required names. HTML comments
 *   are not content. The word None is content.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseTemplateSections } from "./pr-template.ts";
import { readTaskRow, WORK_PLAN_REL } from "./spec-trace.ts";

export const CORE_PUBLIC_FILES = [
  "packages/core/src/index.ts",
  "packages/core/src/canonical-json.ts",
  "packages/core/src/event-id.ts",
  "packages/core/src/identity-edges.ts",
  "packages/core/src/ids.ts",
  "packages/core/src/json.ts",
  "packages/core/src/strings.ts",
  "packages/core/src/time.ts",
] as const;

/**
 * Exact paths that need contract-approved because they are the gate.
 * This file defines isContractPath, this list, and MAINTAINER_APPROVAL_PATHS.
 * The workflow is the job that runs the gate. CODEOWNERS is the other copy
 * of the contract set. The remaining entries are the local modules this file
 * imports. An entry is one path, not a directory.
 */
export const GATE_CONTRACT_FILES = [
  ".github/CODEOWNERS",
  ".github/workflows/merge-gate.yml",
  "packages/checks/src/merge-gate.ts",
  "packages/checks/src/pr-template.ts",
  "packages/checks/src/spec-trace.ts",
] as const;

const HEX_SHA = /^[0-9a-f]{7,64}$/i;
const LABEL = /^contract-approved:([0-9a-f]{7,64})$/i;
const MAINTAINER_LABEL = /^maintainer-approved:([0-9a-f]{7,64})$/i;

/**
 * Deprecated aliases of the maintainer approval label and review-record field.
 * Removed after the transition: all open pull requests migrated to
 * maintainer-approved; remove in the follow-up PR.
 * Registered in packages/checks/approval-aliases.json.
 */
export const DEPRECATED_MAINTAINER_APPROVAL_ALIAS = {
  label: "minsik-approved:",
  reviewField: "minsik_approved",
} as const;

const ALIAS_LABEL = new RegExp(
  `^${escapeRegExp(DEPRECATED_MAINTAINER_APPROVAL_ALIAS.label)}([0-9a-f]{7,64})$`,
  "i",
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Paths that can need a maintainer's approval (the G2 schema freeze, the M3
 * publish, golden-row reasons, or recording-waiver reasons).
 * An entry that ends with / matches that directory and everything under it.
 * Any other entry is one exact path. This is the full catalog. The active list
 * drops packages/schema/ until G2 status on the base branch is done; see
 * maintainerApprovalFromBase.
 *
 * G2: packages/schema/ — production stream schemas freeze at G2 (brief,
 * "Stream schemas"); the column source is packages/schema/tables/*.json
 * (brief §6). Work plan §2 freezes events, identity_edges, the promoted
 * columns, and the web columns.
 * M3: .github/workflows/release.yml is Release (M3 Draft), the v* tag publish.
 * packages/cli/package.json is the npm package `hapsu` (version, files,
 * prepack). packages/cli/build.mjs is that prepack script and the published
 * jobs image name. Work plan §3 (v0 release) and §5 (M3).
 * Golden-row reasons: fixtures/rows-changelog.json. Recording-waiver reasons:
 * harness/recording-waivers.json. Those files and the three M3 paths stay on
 * the active list whether or not G2 is done.
 */
export const MAINTAINER_APPROVAL_PATHS: readonly string[] = [
  "packages/schema/",
  ".github/workflows/release.yml",
  "packages/cli/package.json",
  "packages/cli/build.mjs",
  "fixtures/rows-changelog.json",
  "harness/recording-waivers.json",
];

const SCHEMA_MAINTAINER_PATH = "packages/schema/";

export interface MaintainerApproval {
  readonly paths: readonly string[];
  readonly reason: string | null;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * A pull-request base SHA: 40 hex digits. Anything else is refused so a
 * PR-controlled string cannot be placed in a URL path or a shell.
 */
export function fullBaseSha(value: string | undefined): string | null {
  const sha = (value ?? "").trim().toLowerCase();
  return FULL_SHA.test(sha) ? sha : null;
}

/**
 * Active maintainer paths for a work-plan document. G2's status is readTaskRow
 * on the G2 row (the task_done parse): done when a cell is exactly "done".
 * Open leaves packages/schema/ off the list. Missing or unparseable fails
 * closed (the path stays on the list) and sets reason for the gate output.
 */
export function maintainerApprovalForWorkPlan(markdown: string): MaintainerApproval {
  const row = readTaskRow(markdown, "G2");
  if (row.state === "open") return { paths: maintainerPathsBeforeG2(), reason: null };
  if (row.state === "done") return { paths: MAINTAINER_APPROVAL_PATHS, reason: null };
  const why =
    row.state === "missing"
      ? `No G2 task row in ${WORK_PLAN_REL}`
      : `${row.detail} (${WORK_PLAN_REL})`;
  return { paths: MAINTAINER_APPROVAL_PATHS, reason: treatedAsDone(why) };
}

/**
 * G2 status on the base branch. `head` is the pull request's copy of the work
 * plan and is ignored: a head that un-marks G2, or marks it done, does not
 * change the list. A null base means the base content could not be obtained.
 */
export function maintainerApprovalFromBase(source: {
  readonly base: string | null;
  readonly head: string | null;
}): MaintainerApproval {
  if (source.base === null) {
    return {
      paths: MAINTAINER_APPROVAL_PATHS,
      reason: treatedAsDone(`base ${WORK_PLAN_REL} is unavailable`),
    };
  }
  return maintainerApprovalForWorkPlan(source.base);
}

/** Fail closed when the work plan cannot be read. reason is the gate output. */
export function maintainerApprovalWhenUnreadable(error: unknown): MaintainerApproval {
  const message = error instanceof Error ? error.message : String(error);
  return {
    paths: MAINTAINER_APPROVAL_PATHS,
    reason: treatedAsDone(`Could not read ${WORK_PLAN_REL} (${message})`),
  };
}

function treatedAsDone(why: string): string {
  return `${why}; treating G2 as done, so ${SCHEMA_MAINTAINER_PATH} requires maintainer-approved.`;
}

/** Every catalog path except the G2 schema tree. Those stay on before G2 is done. */
function maintainerPathsBeforeG2(): readonly string[] {
  return MAINTAINER_APPROVAL_PATHS.filter((entry) => entry !== SCHEMA_MAINTAINER_PATH);
}

const TRAILER_LINE = /^([A-Za-z0-9-]+):\s*(.*)$/;
const COMPARE_FILE_CAP = 300;

export interface GateReview {
  readonly login: string;
  readonly state: string;
  readonly commitId: string;
}

export interface ChangedFile {
  readonly filename: string;
  readonly previousFilename: string | null;
}

export interface MergeGateInput {
  readonly number: number;
  readonly authorLogin: string;
  readonly body: string;
  readonly headSha: string;
  readonly labels: readonly string[];
  readonly reviews: readonly GateReview[];
  readonly files: readonly ChangedFile[];
  readonly commitMessages: readonly string[];
  readonly reviewRecord: string | null;
  readonly diffSinceRecordSha: readonly string[] | null;
}

export interface MergeGateFailure {
  readonly code: string;
  readonly detail: string;
}

export interface MergeGateResult {
  readonly ok: boolean;
  readonly failures: readonly MergeGateFailure[];
  /** Set when G2 was treated as done because its row could not be read. */
  readonly notes: readonly string[];
  /** Printed when a deprecated approval alias granted maintainer approval. */
  readonly notices: readonly string[];
}

type Env = Readonly<Record<string, string | undefined>>;

interface GithubResponse {
  readonly status: number;
  readonly body: unknown;
}

type ParsedRecord =
  | { readonly status: "invalid"; readonly detail: string }
  | { readonly status: "same-person"; readonly detail: string }
  | { readonly status: "ready"; readonly headSha: string };

type RecordOutcome = "absent" | "pass" | MergeGateFailure;

export function reviewRecordPath(prNumber: number): string {
  return `docs/reviews/${String(prNumber)}.md`;
}

export function normalizeRepoPath(file: string): string {
  let rel = file.trim().replaceAll("\\", "/");
  while (rel.startsWith("./")) rel = rel.slice(2);
  while (rel.startsWith("/")) rel = rel.slice(1);
  if (rel.endsWith("/") && rel.length > 1) rel = rel.slice(0, -1);
  return rel;
}

export function isContractPath(file: string): boolean {
  const rel = normalizeRepoPath(file);
  if (rel === "packages/schema" || rel.startsWith("packages/schema/")) return true;
  if (rel === "harness/core" || rel.startsWith("harness/core/")) return true;
  if ((CORE_PUBLIC_FILES as readonly string[]).includes(rel)) return true;
  return (GATE_CONTRACT_FILES as readonly string[]).includes(rel);
}

export function shaPrefixMatches(token: string, head: string): boolean {
  const value = token.trim().toLowerCase();
  const full = head.trim().toLowerCase();
  if (!HEX_SHA.test(value) || !HEX_SHA.test(full)) return false;
  return full.startsWith(value);
}

export function labelApproves(label: string, head: string): boolean {
  const token = LABEL.exec(label.trim())?.[1];
  if (token === undefined) return false;
  return shaPrefixMatches(token, head);
}

export function maintainerLabelApproves(label: string, head: string): boolean {
  const token = MAINTAINER_LABEL.exec(label.trim())?.[1];
  if (token === undefined) return false;
  return shaPrefixMatches(token, head);
}

function aliasLabelApproves(label: string, head: string): boolean {
  const token = ALIAS_LABEL.exec(label.trim())?.[1];
  if (token === undefined) return false;
  return shaPrefixMatches(token, head);
}

export interface MergeGateOptions {
  readonly maintainerPaths?: readonly string[];
  /** Why G2 was treated as done. Printed, and appended to maintainer-unapproved. */
  readonly g2Reason?: string | null;
}

export function evaluateMergeGate(
  input: MergeGateInput,
  options: MergeGateOptions = {},
): MergeGateResult {
  const failures: MergeGateFailure[] = [];
  for (const problem of parseTemplateSections(input.body).problems) {
    failures.push({ code: problem.code, detail: problem.section });
  }
  failures.push(...independentReviewFailures(input));
  const contract = contractFailure(input);
  if (contract) failures.push(contract);
  const reason = options.g2Reason ?? null;
  const maintainer = maintainerFailure(
    input,
    options.maintainerPaths ?? MAINTAINER_APPROVAL_PATHS,
    reason,
  );
  if (maintainer.failure) failures.push(maintainer.failure);
  const notes = reason === null || reason === "" ? [] : [reason];
  return { ok: failures.length === 0, failures, notes, notices: maintainer.notices };
}

export function inputFromFixture(value: unknown): MergeGateInput {
  const fixture = asRecord(value, "fixture");
  const pull = readPull(fixture.pull_request);
  return {
    number: pull.number,
    authorLogin: pull.authorLogin,
    body: pull.body,
    headSha: pull.headSha,
    labels: pull.labels,
    reviews: readReviews(fixture.reviews ?? []),
    files: readFiles(fixture.files ?? [], "files"),
    commitMessages: readCommitMessages(fixture.commits ?? []),
    reviewRecord: readOptionalString(fixture.review_record, "review_record"),
    diffSinceRecordSha: readOptionalFileNames(fixture.compare_files, "compare_files"),
  };
}

export function pullNumberFromEvent(payload: unknown): number {
  const event = asRecord(payload, "GitHub event");
  const pull = isRecord(event.pull_request) ? event.pull_request : null;
  const candidate = pull && typeof pull.number === "number" ? pull.number : event.number;
  if (typeof candidate !== "number" || !Number.isInteger(candidate) || candidate <= 0) {
    throw new Error("GitHub event has no pull request number");
  }
  return candidate;
}

function independentReviewFailures(input: MergeGateInput): readonly MergeGateFailure[] {
  const record = recordOutcome(input);
  if (qualifyingReview(input) || record === "pass") return [];
  const failures: MergeGateFailure[] = [];
  if (selfReview(input)) {
    failures.push({
      code: "self-review",
      detail: "the APPROVED review of the head SHA is by the pull request author",
    });
  }
  if (staleReview(input)) {
    failures.push({
      code: "stale-review",
      detail: "an APPROVED review is on a commit other than the head SHA",
    });
  }
  if (typeof record === "object") failures.push(record);
  if (failures.length === 0) {
    failures.push({
      code: "no-independent-review",
      detail: "no APPROVED review of the head by another login, and no review record",
    });
  }
  return failures;
}

function qualifyingReview(input: MergeGateInput): boolean {
  const author = fold(input.authorLogin);
  if (author.length === 0) return false;
  return input.reviews.some((review) => {
    const login = fold(review.login);
    return (
      isApproved(review) &&
      shaEqual(review.commitId, input.headSha) &&
      login.length > 0 &&
      login !== author
    );
  });
}

function selfReview(input: MergeGateInput): boolean {
  const author = fold(input.authorLogin);
  if (author.length === 0) return false;
  return input.reviews.some(
    (review) =>
      isApproved(review) &&
      shaEqual(review.commitId, input.headSha) &&
      fold(review.login) === author,
  );
}

function staleReview(input: MergeGateInput): boolean {
  const author = fold(input.authorLogin);
  return input.reviews.some((review) => {
    const login = fold(review.login);
    return (
      isApproved(review) &&
      !shaEqual(review.commitId, input.headSha) &&
      login.length > 0 &&
      login !== author
    );
  });
}

function recordOutcome(input: MergeGateInput): RecordOutcome {
  if (input.reviewRecord === null) return "absent";
  const parsed = parseRecord(input.reviewRecord, input.number);
  if (parsed.status === "invalid") {
    return { code: "invalid-review-record", detail: parsed.detail };
  }
  if (parsed.status === "same-person") {
    return { code: "reviewer-is-implementer", detail: parsed.detail };
  }
  if (shaEqual(parsed.headSha, input.headSha)) return "pass";
  if (input.diffSinceRecordSha === null) {
    return {
      code: "review-record-unverified",
      detail: "the diff from the reviewed SHA to the head is not available",
    };
  }
  const expected = reviewRecordPath(input.number);
  const extra = input.diffSinceRecordSha.filter((file) => normalizeRepoPath(file) !== expected);
  if (extra.length === 0) return "pass";
  const shown = extra.slice(0, 5).join(", ");
  const more = extra.length > 5 ? ` (+${String(extra.length - 5)} more)` : "";
  return {
    code: "review-record-diverged",
    detail: `the diff since the reviewed SHA touches ${shown}${more}`,
  };
}

function parseRecord(markdown: string, prNumber: number): ParsedRecord {
  const fields = parseFlatFrontMatter(markdown);
  if (!fields) return { status: "invalid", detail: "review record has no flat front matter" };
  const pr = fields.pr;
  if (pr === undefined || !/^[1-9][0-9]*$/.test(pr)) {
    return { status: "invalid", detail: "review record pr does not match the pull request" };
  }
  const parsedPr = Number(pr);
  if (!Number.isSafeInteger(parsedPr) || parsedPr !== prNumber) {
    return { status: "invalid", detail: "review record pr does not match the pull request" };
  }
  if ((fields.verdict ?? "").trim() !== "approve") {
    return { status: "invalid", detail: "review record verdict must be approve" };
  }
  const reviewer = fields.reviewer ?? "";
  const implementer = fields.implementer ?? "";
  if (reviewer.trim() === "" || implementer.trim() === "") {
    return { status: "invalid", detail: "review record reviewer and implementer are required" };
  }
  if (fold(reviewer) === fold(implementer)) {
    return {
      status: "same-person",
      detail: "review record reviewer and implementer are the same",
    };
  }
  const headSha = (fields.head_sha ?? "").trim();
  if (!HEX_SHA.test(headSha)) {
    return { status: "invalid", detail: "review record head_sha must be a hex SHA" };
  }
  return { status: "ready", headSha };
}

function parseFlatFrontMatter(markdown: string): Record<string, string> | null {
  const text = markdown.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const block = match?.[1];
  if (block === undefined) return null;
  const fields: Record<string, string> = {};
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const kv = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    const key = kv?.[1];
    const raw = kv?.[2];
    if (key === undefined || raw === undefined) return null;
    fields[key] = unquote(raw);
  }
  return fields;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function recordedHeadSha(markdown: string): string | null {
  const fields = parseFlatFrontMatter(markdown);
  if (!fields) return null;
  const headSha = (fields.head_sha ?? "").trim();
  if (!HEX_SHA.test(headSha)) return null;
  return headSha;
}

// The PM applies or approves this. Today every agent pushes as `kmsbernard`,
// so a label or trailer proves the approval was recorded, not a second identity.
// That gap is on the G-07 row in docs/work-plan.md.
function contractFailure(input: MergeGateInput): MergeGateFailure | null {
  const touched = input.files.some(
    (file) =>
      isContractPath(file.filename) ||
      (file.previousFilename !== null && isContractPath(file.previousFilename)),
  );
  if (!touched) return null;
  if (input.labels.some((label) => labelApproves(label, input.headSha))) return null;
  if (input.commitMessages.some((message) => messageApproves(message, input.headSha))) {
    return null;
  }
  return {
    code: "contract-unapproved",
    detail:
      "the diff touches a contract path without a contract-approved label or Contract-Approved trailer for this head",
  };
}

// A maintainer's approval for a path in MAINTAINER_APPROVAL_PATHS.
// An entry that ends with / matches that directory and everything under it;
// any other entry is one exact path. A deprecated alias that grants approval
// still passes and adds a notice.
function maintainerFailure(
  input: MergeGateInput,
  paths: readonly string[],
  reason: string | null,
): { readonly failure: MergeGateFailure | null; readonly notices: readonly string[] } {
  const touched = input.files.some(
    (file) =>
      pathListed(file.filename, paths) ||
      (file.previousFilename !== null && pathListed(file.previousFilename, paths)),
  );
  if (!touched) return { failure: null, notices: [] };
  const grant = maintainerGrant(input);
  if (grant.granted) {
    return { failure: null, notices: grant.usedAlias ? [aliasDeprecationNotice()] : [] };
  }
  const base =
    "the diff touches a maintainer path without a maintainer-approved label " +
    "or a maintainer_approved quote on the review record";
  return {
    failure: {
      code: "maintainer-unapproved",
      detail: reason === null || reason === "" ? base : `${base}. ${reason}`,
    },
    notices: [],
  };
}

function maintainerGrant(input: MergeGateInput): {
  readonly granted: boolean;
  readonly usedAlias: boolean;
} {
  const currentLabel = input.labels.some((label) => maintainerLabelApproves(label, input.headSha));
  const aliasLabel = input.labels.some((label) => aliasLabelApproves(label, input.headSha));
  const currentQuote = maintainerApprovedQuote(input.reviewRecord) !== null;
  const aliasQuote = aliasApprovedQuote(input.reviewRecord) !== null;
  return {
    granted: currentLabel || aliasLabel || currentQuote || aliasQuote,
    usedAlias: aliasLabel || aliasQuote,
  };
}

function aliasDeprecationNotice(): string {
  const alias = DEPRECATED_MAINTAINER_APPROVAL_ALIAS;
  return (
    `deprecated alias ${alias.label} and ${alias.reviewField}; ` +
    "use maintainer-approved: and maintainer_approved. " +
    "Removed after the transition: all open PRs migrated to maintainer-approved; " +
    "remove in the follow-up PR."
  );
}

function pathListed(file: string, paths: readonly string[]): boolean {
  const rel = normalizeRepoPath(file);
  return paths.some((entry) => {
    const directory = entry.trim().replaceAll("\\", "/").endsWith("/");
    const rule = normalizeRepoPath(entry);
    if (rule.length === 0) return false;
    if (directory) return rel === rule || rel.startsWith(`${rule}/`);
    return rel === rule;
  });
}

function maintainerApprovedQuote(markdown: string | null): string | null {
  return quotedField(markdown, "maintainer_approved");
}

function aliasApprovedQuote(markdown: string | null): string | null {
  return quotedField(markdown, DEPRECATED_MAINTAINER_APPROVAL_ALIAS.reviewField);
}

function quotedField(markdown: string | null, key: string): string | null {
  if (markdown === null) return null;
  const fields = parseFlatFrontMatter(markdown);
  if (!fields) return null;
  const value = (fields[key] ?? "").trim();
  return value.length > 0 ? value : null;
}

function messageApproves(message: string, head: string): boolean {
  return trailerValues(message).some((value) => shaPrefixMatches(value, head));
}

function trailerValues(message: string): string[] {
  const lines = message.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && (lines[end - 1] ?? "").trim() === "") end -= 1;
  const values: string[] = [];
  for (let index = end - 1; index >= 0; index -= 1) {
    const line = (lines[index] ?? "").trim();
    if (line === "") break;
    const match = TRAILER_LINE.exec(line);
    const token = match?.[1];
    const value = match?.[2];
    if (token === undefined || value === undefined) break;
    if (token.toLowerCase() === "contract-approved") values.push(value.trim());
  }
  return values;
}

function isApproved(review: GateReview): boolean {
  return fold(review.state) === "approved";
}

function shaEqual(left: string, right: string): boolean {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  return a.length > 0 && a === b;
}

function fold(value: string): string {
  return value.trim().toLowerCase();
}

function readPull(value: unknown): {
  readonly number: number;
  readonly authorLogin: string;
  readonly body: string;
  readonly headSha: string;
  readonly labels: readonly string[];
} {
  const pull = asRecord(value, "pull_request");
  const user = asRecord(pull.user, "pull_request.user");
  const head = asRecord(pull.head, "pull_request.head");
  if (typeof user.login !== "string") throw new Error("pull_request.user.login is not a string");
  if (typeof head.sha !== "string" || head.sha.length === 0) {
    throw new Error("pull_request.head.sha is not a string");
  }
  return {
    number: readPositiveInt(pull.number, "pull_request.number"),
    authorLogin: user.login,
    body: readBody(pull.body),
    headSha: head.sha,
    labels: readLabels(pull.labels),
  };
}

function readBody(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error("pull_request.body is not a string");
  return value;
}

function readLabels(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("pull_request.labels is not a list");
  return value.map((item, index) => {
    const label = asRecord(item, `labels[${String(index)}]`);
    if (typeof label.name !== "string")
      throw new Error(`labels[${String(index)}].name is not a string`);
    return label.name;
  });
}

function readReviews(value: unknown): GateReview[] {
  if (!Array.isArray(value)) throw new Error("reviews is not a list");
  return value.map((item, index) => {
    const review = asRecord(item, `reviews[${String(index)}]`);
    const user = asRecord(review.user, `reviews[${String(index)}].user`);
    if (typeof user.login !== "string") {
      throw new Error(`reviews[${String(index)}].user.login is not a string`);
    }
    if (typeof review.state !== "string") {
      throw new Error(`reviews[${String(index)}].state is not a string`);
    }
    const commitId = review.commit_id;
    if (commitId !== null && commitId !== undefined && typeof commitId !== "string") {
      throw new Error(`reviews[${String(index)}].commit_id is not a string`);
    }
    return {
      login: user.login,
      state: review.state,
      commitId: typeof commitId === "string" ? commitId : "",
    };
  });
}

function readFiles(value: unknown, label: string): ChangedFile[] {
  if (!Array.isArray(value)) throw new Error(`${label} is not a list`);
  return value.map((item, index) => {
    const file = asRecord(item, `${label}[${String(index)}]`);
    if (typeof file.filename !== "string" || file.filename.length === 0) {
      throw new Error(`${label}[${String(index)}] has no filename`);
    }
    const previous = file.previous_filename;
    if (previous !== undefined && previous !== null && typeof previous !== "string") {
      throw new Error(`${label}[${String(index)}] previous_filename is not a string`);
    }
    return {
      filename: file.filename,
      previousFilename: typeof previous === "string" ? previous : null,
    };
  });
}

function readCommitMessages(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("commits is not a list");
  return value.map((item, index) => {
    const entry = asRecord(item, `commits[${String(index)}]`);
    const commit =
      entry.commit === undefined
        ? entry
        : asRecord(entry.commit, `commits[${String(index)}].commit`);
    if (typeof commit.message !== "string") {
      throw new Error(`commits[${String(index)}] has no message`);
    }
    return commit.message;
  });
}

function readOptionalString(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error(`${label} is not a string`);
  return value;
}

function readOptionalFileNames(value: unknown, label: string): readonly string[] | null {
  if (value === undefined || value === null) return null;
  return readFiles(value, label).map((file) => file.filename);
}

function readPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} is not a positive integer`);
  }
  return value;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} is not an object`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function repositoryPath(repository: string): string {
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash !== repository.lastIndexOf("/")) {
    throw new Error("GITHUB_REPOSITORY must be owner/repo");
  }
  const owner = encodeURIComponent(repository.slice(0, slash));
  const repo = encodeURIComponent(repository.slice(slash + 1));
  return `${owner}/${repo}`;
}

function requiredRepository(env: Env): string {
  const repository = env.GITHUB_REPOSITORY?.trim() ?? "";
  if (!repository) throw new Error("GITHUB_REPOSITORY is required");
  return repository;
}

async function githubGet(
  env: Env,
  apiPath: string,
  allowNotFound = false,
): Promise<GithubResponse> {
  const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  if (!token) throw new Error("GITHUB_TOKEN is required");
  const base = (env.GITHUB_API_URL?.trim() || "https://api.github.com").replace(/\/$/, "");
  const response = await fetch(`${base}${apiPath}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "hapsu-merge-gate",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  const text = await response.text();
  if (response.status === 404 && allowNotFound) {
    return { status: 404, body: text ? parseJson(text) : null };
  }
  if (!response.ok) {
    throw new Error(
      `GitHub GET ${apiPath} failed (${String(response.status)}): ${text.slice(0, 500)}`,
    );
  }
  return { status: response.status, body: text ? parseJson(text) : null };
}

async function githubList(env: Env, apiPath: string): Promise<unknown[]> {
  const items: unknown[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const joiner = apiPath.includes("?") ? "&" : "?";
    const response = await githubGet(env, `${apiPath}${joiner}per_page=100&page=${String(page)}`);
    if (!Array.isArray(response.body)) throw new Error(`${apiPath} did not return a list`);
    items.push(...response.body);
    if (response.body.length < 100) return items;
  }
  throw new Error(`${apiPath} did not end within 20 pages`);
}

function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

async function loadReviewRecord(
  env: Env,
  repo: string,
  headSha: string,
  prNumber: number,
): Promise<string | null> {
  const recordPath = reviewRecordPath(prNumber);
  const response = await githubGet(
    env,
    `/repos/${repo}/contents/${recordPath}?ref=${encodeURIComponent(headSha)}`,
    true,
  );
  if (response.status === 404) return null;
  return decodeContents(response.body);
}

function decodeContents(body: unknown): string {
  const record = asRecord(body, "contents");
  if (record.encoding !== "base64" || typeof record.content !== "string") {
    throw new Error("review record response is not base64 content");
  }
  return Buffer.from(record.content.replaceAll(/\s/g, ""), "base64").toString("utf8");
}

async function diffSince(
  env: Env,
  repo: string,
  base: string,
  head: string,
): Promise<readonly string[] | null> {
  const response = await githubGet(
    env,
    `/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    true,
  );
  if (response.status === 404) return null;
  const body = asRecord(response.body, "compare");
  if (!Array.isArray(body.files) || body.files.length >= COMPARE_FILE_CAP) return null;
  return readFiles(body.files, "compare.files").map((file) => file.filename);
}

function readEventPayload(env: Env): unknown {
  const eventPath = env.GITHUB_EVENT_PATH?.trim();
  if (!eventPath) throw new Error("GITHUB_EVENT_PATH is required");
  return parseJson(readFileSync(eventPath, "utf8"));
}

async function run(env: Env): Promise<number> {
  const repo = repositoryPath(requiredRepository(env));
  const number = pullNumberFromEvent(readEventPayload(env));
  const pullResponse = await githubGet(env, `/repos/${repo}/pulls/${String(number)}`);
  const pull = readPull(pullResponse.body);
  if (pull.number !== number) throw new Error("pull request number did not match the event");
  const reviews = readReviews(
    await githubList(env, `/repos/${repo}/pulls/${String(number)}/reviews`),
  );
  const files = readFiles(
    await githubList(env, `/repos/${repo}/pulls/${String(number)}/files`),
    "files",
  );
  const commitMessages = readCommitMessages(
    await githubList(env, `/repos/${repo}/pulls/${String(number)}/commits`),
  );
  const reviewRecord = await loadReviewRecord(env, repo, pull.headSha, pull.number);
  const recorded = reviewRecord === null ? null : recordedHeadSha(reviewRecord);
  const diffSinceRecordSha =
    recorded !== null && !shaEqual(recorded, pull.headSha)
      ? await diffSince(env, repo, recorded, pull.headSha)
      : null;
  const approval = await loadMaintainerApproval(env, repo, readPullBaseSha(pullResponse.body));
  const result = evaluateMergeGate(
    {
      number: pull.number,
      authorLogin: pull.authorLogin,
      body: pull.body,
      headSha: pull.headSha,
      labels: pull.labels,
      reviews,
      files,
      commitMessages,
      reviewRecord,
      diffSinceRecordSha,
    },
    { maintainerPaths: approval.paths, g2Reason: approval.reason },
  );
  for (const note of result.notes) {
    console.error(`merge-gate: g2-status: ${note}`);
  }
  for (const notice of result.notices) {
    console.error(`merge-gate: deprecated: ${notice}`);
  }
  if (result.ok) {
    console.log("merge-gate: pass");
    return 0;
  }
  for (const failure of result.failures) {
    console.error(`merge-gate: ${failure.code}: ${failure.detail}`);
  }
  return 1;
}

async function loadMaintainerApproval(
  env: Env,
  repo: string,
  pullBaseSha: string | null,
): Promise<MaintainerApproval> {
  const fromEnv = fullBaseSha(env.HAPSU_BASE_SHA);
  const fromPull = fullBaseSha(pullBaseSha ?? undefined);
  if (fromEnv === null) {
    return maintainerApprovalWhenUnreadable(
      new Error("HAPSU_BASE_SHA is missing or not a full SHA"),
    );
  }
  if (fromPull !== null && fromPull !== fromEnv) {
    return maintainerApprovalWhenUnreadable(
      new Error("HAPSU_BASE_SHA does not match the pull request base SHA"),
    );
  }
  try {
    const markdown = await loadBaseWorkPlan(env, repo, fromEnv);
    return maintainerApprovalFromBase({ base: markdown, head: null });
  } catch (error: unknown) {
    return maintainerApprovalWhenUnreadable(error);
  }
}

function readPullBaseSha(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const base = value.base;
  if (!isRecord(base) || typeof base.sha !== "string") return null;
  return base.sha;
}

async function loadBaseWorkPlan(env: Env, repo: string, sha: string): Promise<string | null> {
  const ref = encodeURIComponent(sha);
  const response = await githubGet(
    env,
    `/repos/${repo}/contents/${WORK_PLAN_REL}?ref=${ref}`,
    true,
  );
  if (response.status === 404) return null;
  return decodeContents(response.body);
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  run(process.env)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
