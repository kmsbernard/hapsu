/**
 * npm dist-tags for `.github/workflows/release.yml` (docs/release-runbook.md §2.4, #256).
 *
 * Rule:
 * - A stable version publishes with `--tag latest`. Nothing else moves, and the decision
 *   needs no registry read.
 * - A prerelease publishes with `--tag next`. While no stable version is on the registry,
 *   the release also points `latest` at the prerelease. Once any stable version exists, a
 *   prerelease never moves `latest`. `latest` never moves backwards.
 *
 * The rule is decided from the version and the registry, never from a switch. Registry data
 * that is incomplete or inconsistent fails closed: no write. The package is already
 * bootstrapped (runbook §2.4), so a missing package is an error, not a first publish.
 *
 * Subcommands (run with `node --experimental-strip-types`, Node built-ins only):
 * - `plan --version <v> [--registry-json <file>]`: the decision, for `prepare` and dry runs.
 *   `--registry-json` replaces the registry read with fixture data for local rehearsal; the
 *   workflow never passes it (packages/checks/test/workflows.test.ts).
 * - `check-npm [--npm-version <v>]`: fails unless npm can use trusted publishing (OIDC) for
 *   `npm dist-tag` (11.21.0 or later on 11, 12.2.0 or later on 12, any later major).
 * - `promote --version <v> [--deadline-seconds <n>]`: points `latest` at `<v>` if, and only if,
 *   a fresh registry read just before each attempt still allows it, then reconciles the final
 *   registry state. Also the guarded manual recovery command (runbook §2.4).
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "@hapsu/cli";
export const REGISTRY_URL = "https://registry.npmjs.org";
/** Node pinned on the promotion path in release.yml; its bundled npm is 11.21.3. */
export const PROMOTION_NODE_VERSION = "24.23.0";

const NUM = "0|[1-9]\\d*";
const PRE_ID = `(?:${NUM}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(
  `^(${NUM})\\.(${NUM})\\.(${NUM})(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

export interface Semver {
  readonly major: string;
  readonly minor: string;
  readonly patch: string;
  readonly prerelease: readonly string[];
}

/** Numeric parts stay strings: no precision limit (9007199254740993 > 9007199254740992). */
export function parseSemver(version: string): Semver | undefined {
  const match = SEMVER.exec(version);
  if (!match) return undefined;
  return {
    major: match[1] ?? "",
    minor: match[2] ?? "",
    patch: match[3] ?? "",
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** A version with no prerelease part. `0.0.0-stage` and `0.1.0-rc.3` are prereleases. */
export function isStable(version: string): boolean {
  const parsed = parseSemver(version);
  return parsed !== undefined && parsed.prerelease.length === 0;
}

/** Compares digit strings without leading zeros: length first, then digits. */
function compareDigits(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIdentifier(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return compareDigits(a, b);
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** SemVer 2.0.0 §11 precedence; build metadata is ignored. Throws on an invalid version. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`invalid semver: ${pa ? b : a}`);
  for (const key of ["major", "minor", "patch"] as const) {
    const cmp = compareDigits(pa[key], pb[key]);
    if (cmp !== 0) return cmp;
  }
  if (pa.prerelease.length === 0 || pb.prerelease.length === 0) {
    return Math.sign(pb.prerelease.length - pa.prerelease.length);
  }
  const len = Math.min(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareIdentifier(pa.prerelease[i] ?? "", pb.prerelease[i] ?? "");
    if (cmp !== 0) return cmp;
  }
  return Math.sign(pa.prerelease.length - pb.prerelease.length);
}

/** Whether this npm CLI can use trusted publishing (OIDC) for `npm dist-tag`. */
export function npmSupportsOidcDistTag(npmVersion: string): boolean {
  const parsed = parseSemver(npmVersion.trim());
  if (!parsed || parsed.prerelease.length > 0) return false;
  const v = npmVersion.trim();
  if (compareDigits(parsed.major, "11") < 0) return false;
  if (parsed.major === "11") return compareSemver(v, "11.21.0") >= 0;
  if (parsed.major === "12") return compareSemver(v, "12.2.0") >= 0;
  return true;
}

// ---------------------------------------------------------------------------------------------
// Registry snapshot

/** Registry data that cannot be trusted for a decision. Never retried into a write. */
export class RegistryDataError extends Error {}
/** A read that failed (network, timeout, HTTP 5xx). Safe to retry the read. */
export class RegistryReadError extends Error {}

export interface RegistrySnapshot {
  /** Every version on the registry, all valid SemVer, never empty. */
  readonly versions: readonly string[];
  /** The version `latest` points at: valid SemVer and one of `versions`. */
  readonly latest: string;
}

/**
 * Validates raw registry data. `versions` may be the packument's object (keyed by version),
 * an array, or npm view's single-version string. Fails closed on anything incomplete.
 */
export function toSnapshot(rawVersions: unknown, rawTags: unknown): RegistrySnapshot {
  let versions: unknown[];
  if (typeof rawVersions === "string") versions = [rawVersions];
  else if (Array.isArray(rawVersions)) versions = rawVersions;
  else if (typeof rawVersions === "object" && rawVersions !== null)
    versions = Object.keys(rawVersions);
  else throw new RegistryDataError("registry data has no versions");
  if (versions.length === 0) throw new RegistryDataError("registry lists no versions");
  for (const v of versions) {
    if (typeof v !== "string" || !parseSemver(v)) {
      throw new RegistryDataError(`registry lists an invalid version: ${JSON.stringify(v)}`);
    }
  }
  if (typeof rawTags !== "object" || rawTags === null || Array.isArray(rawTags)) {
    throw new RegistryDataError("registry data has no dist-tags");
  }
  for (const [tag, v] of Object.entries(rawTags)) {
    if (typeof v !== "string" || !parseSemver(v)) {
      throw new RegistryDataError(`dist-tag ${tag} is not a valid version: ${JSON.stringify(v)}`);
    }
  }
  const latest = (rawTags as Record<string, unknown>).latest;
  if (typeof latest !== "string") throw new RegistryDataError("registry has no latest dist-tag");
  const list = versions as string[];
  if (!list.includes(latest)) {
    throw new RegistryDataError(`latest (${latest}) is not among the listed versions`);
  }
  return { versions: list, latest };
}

/** Parses fixture data shaped like `npm view <pkg> versions dist-tags --json`. */
export function parseRegistryView(json: string): RegistrySnapshot {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new RegistryDataError("registry data is not JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new RegistryDataError("registry data is not an object");
  }
  const record = data as Record<string, unknown>;
  return toSnapshot(record.versions, record["dist-tags"]);
}

export type FetchJson = (url: string) => Promise<{ status: number; body: unknown }>;

const READ_TIMEOUT_MS = 30_000;

const defaultFetchJson: FetchJson = async (url) => {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "application/vnd.npm.install-v1+json", "cache-control": "no-cache" },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
  } catch (error) {
    throw new RegistryReadError(
      `GET ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: res.status, body };
};

/**
 * Reads versions from the packument and `latest` from the dist-tags endpoint (fresher than a
 * cached packument). A 404 or 401 is a data error: the package must already exist.
 */
export async function readRegistry(
  fetchJson: FetchJson = defaultFetchJson,
): Promise<RegistrySnapshot> {
  const escaped = PACKAGE_NAME.replace("/", "%2f");
  const urls = [`${REGISTRY_URL}/${escaped}`, `${REGISTRY_URL}/-/package/${escaped}/dist-tags`];
  const results = [];
  for (const url of urls) {
    const res = await fetchJson(url);
    if (res.status === 404 || res.status === 401) {
      throw new RegistryDataError(`GET ${url}: HTTP ${res.status}, ${PACKAGE_NAME} not found`);
    }
    if (res.status !== 200) throw new RegistryReadError(`GET ${url}: HTTP ${res.status}`);
    if (typeof res.body !== "object" || res.body === null) {
      throw new RegistryDataError(`GET ${url}: response is not a JSON object`);
    }
    results.push(res.body as Record<string, unknown>);
  }
  return toSnapshot(results[0]?.versions, results[1]);
}

// ---------------------------------------------------------------------------------------------
// Decision

export interface DistTagDecision {
  readonly version: string;
  readonly prerelease: boolean;
  /** `--tag` for `npm publish`. */
  readonly publishTag: "latest" | "next";
  /** Whether the release also points `latest` at `version` after publishing. */
  readonly moveLatest: boolean;
  /** Every dist-tag the release plans to point at `version`, in order. */
  readonly tags: readonly string[];
  readonly reason: string;
}

/** Stable releases never need the registry. */
export function decideStable(version: string): DistTagDecision | undefined {
  if (!parseSemver(version)) throw new Error(`invalid semver: ${version}`);
  if (!isStable(version)) return undefined;
  return {
    version,
    prerelease: false,
    publishTag: "latest",
    moveLatest: false,
    tags: ["latest"],
    reason: "stable release: `npm publish --tag latest` moves `latest`",
  };
}

export function decideDistTags(version: string, registry: RegistrySnapshot): DistTagDecision {
  const stableDecision = decideStable(version);
  if (stableDecision) return stableDecision;
  const base = { version, prerelease: true, publishTag: "next" } as const;
  const newestStable = registry.versions.filter(isStable).sort(compareSemver).at(-1);
  if (newestStable !== undefined) {
    return {
      ...base,
      moveLatest: false,
      tags: ["next"],
      reason: `stable \`${newestStable}\` is on the registry, so prereleases no longer move \`latest\``,
    };
  }
  if (isStable(registry.latest)) {
    return {
      ...base,
      moveLatest: false,
      tags: ["next"],
      reason: `\`latest\` points at stable \`${registry.latest}\`, so prereleases no longer move it`,
    };
  }
  if (compareSemver(registry.latest, version) > 0) {
    return {
      ...base,
      moveLatest: false,
      tags: ["next"],
      reason: `\`latest\` already points at the higher version \`${registry.latest}\`; it never moves backwards`,
    };
  }
  return {
    ...base,
    moveLatest: true,
    tags: ["next", "latest"],
    reason:
      "no stable version on the registry yet, so `latest` follows the newest prerelease until GA",
  };
}

// ---------------------------------------------------------------------------------------------
// Promotion

export type AddOutcome =
  | { readonly kind: "ok" }
  /** 401/403/ENEEDAUTH: retrying cannot help (trusted publisher setting, OIDC, rights). */
  | { readonly kind: "permission"; readonly detail: string }
  /** 404/409/422 on the version: npm has not finished indexing it. */
  | { readonly kind: "indexing"; readonly detail: string }
  /** Timeout, network, anything else: the write may or may not have happened. */
  | { readonly kind: "error"; readonly detail: string };

export type LatestStatus = "moved" | "already" | "not-moved" | "unknown";

export interface PromoteResult {
  readonly status: LatestStatus;
  /** The phase that decided the outcome. */
  readonly phase:
    | "confirmed"
    | "eligibility"
    | "registry-data"
    | "registry-read"
    | "indexing"
    | "permission"
    | "add-error"
    | "npm-version"
    | "deadline";
  readonly note: string;
  readonly attempts: number;
  /** Whether the run must fail: `latest` should have moved and did not, or nobody knows. */
  readonly failed: boolean;
}

export interface PromoteDeps {
  readonly read: () => Promise<RegistrySnapshot>;
  readonly add: (version: string) => Promise<AddOutcome>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly npmVersion: () => string;
}

export interface PromoteOptions {
  readonly version: string;
  readonly deadlineMs: number;
  readonly retryDelayMs: number;
}

export async function promote(opts: PromoteOptions, deps: PromoteDeps): Promise<PromoteResult> {
  const { version } = opts;
  if (!parseSemver(version) || isStable(version)) {
    throw new Error(`promote is for prereleases only: ${version}`);
  }
  const npmVersion = deps.npmVersion();
  if (!npmSupportsOidcDistTag(npmVersion)) {
    return {
      status: "not-moved",
      phase: "npm-version",
      note: `npm ${npmVersion} cannot use trusted publishing for npm dist-tag (needs 11.21.0+ or 12.2.0+); nothing was written`,
      attempts: 0,
      failed: true,
    };
  }
  const start = deps.now();
  const remaining = () => opts.deadlineMs - (deps.now() - start);
  let attempts = 0;
  let stop: { phase: PromoteResult["phase"]; note: string; policy: boolean } | undefined;
  let last: { phase: PromoteResult["phase"]; note: string } = { phase: "deadline", note: "" };

  while (stop === undefined) {
    if (remaining() <= 0) {
      stop = {
        phase: last.phase,
        note: `deadline reached after ${attempts} attempt(s); last: ${last.note}`,
        policy: false,
      };
      break;
    }
    // Fresh eligibility immediately before every attempt.
    let snap: RegistrySnapshot;
    try {
      snap = await deps.read();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof RegistryDataError) {
        stop = { phase: "registry-data", note: message, policy: false };
        break;
      }
      last = { phase: "registry-read", note: message };
      await deps.sleep(Math.max(0, Math.min(opts.retryDelayMs, remaining())));
      continue;
    }
    if (snap.latest === version) {
      return confirmed(attempts);
    }
    const decision = decideDistTags(version, snap);
    if (!decision.moveLatest) {
      stop = { phase: "eligibility", note: decision.reason, policy: true };
      break;
    }
    if (!snap.versions.includes(version)) {
      last = { phase: "indexing", note: `${version} is not listed on the registry yet` };
      await deps.sleep(Math.max(0, Math.min(opts.retryDelayMs, remaining())));
      continue;
    }
    attempts += 1;
    const outcome = await deps.add(version);
    if (outcome.kind === "ok") {
      // The next read confirms it, or re-checks eligibility before any further attempt.
      last = {
        phase: "add-error",
        note: "npm dist-tag add succeeded but the registry did not show it",
      };
      await deps.sleep(Math.max(0, Math.min(CONFIRM_DELAY_MS, remaining())));
      continue;
    }
    if (outcome.kind === "permission") {
      stop = { phase: "permission", note: outcome.detail, policy: false };
      break;
    }
    last = { phase: outcome.kind === "indexing" ? "indexing" : "add-error", note: outcome.detail };
    await deps.sleep(Math.max(0, Math.min(opts.retryDelayMs, remaining())));
  }

  // Reconcile the final registry state: a lost response may still have moved `latest`.
  let final: RegistrySnapshot | undefined;
  try {
    final = await deps.read();
  } catch {
    final = undefined;
  }
  if (final?.latest === version) return confirmed(attempts);
  const failed = !stop.policy;
  if (final === undefined && attempts > 0) {
    return {
      status: "unknown",
      phase: stop.phase,
      note: `${stop.note}; the final registry read failed, so whether latest moved is unknown`,
      attempts,
      failed: true,
    };
  }
  return {
    status: "not-moved",
    phase: stop.phase,
    note: final === undefined ? stop.note : `${stop.note}; latest is ${final.latest}`,
    attempts,
    failed,
  };

  function confirmed(n: number): PromoteResult {
    return n > 0
      ? {
          status: "moved",
          phase: "confirmed",
          note: `latest now points at ${version}`,
          attempts: n,
          failed: false,
        }
      : {
          status: "already",
          phase: "confirmed",
          note: `latest already pointed at ${version}; nothing was written`,
          attempts: n,
          failed: false,
        };
  }
}

export function classifyAddFailure(stderr: string, signal: string | null): AddOutcome {
  const detail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300) || `signal ${signal}`;
  if (signal) return { kind: "error", detail: `npm dist-tag add timed out (${signal})` };
  if (/E401|E403|ENEEDAUTH|permission denied|Forbidden|Unauthorized|need auth/i.test(stderr)) {
    return { kind: "permission", detail };
  }
  if (/E404|E409|E422|not found|No such version/i.test(stderr)) return { kind: "indexing", detail };
  return { kind: "error", detail };
}

const ADD_TIMEOUT_MS = 90_000;
const CONFIRM_DELAY_MS = 5_000;

function npmAdd(version: string): Promise<AddOutcome> {
  const res = spawnSync(
    "npm",
    [
      "dist-tag",
      "add",
      `${PACKAGE_NAME}@${version}`,
      "latest",
      "--fetch-retries=0",
      "--fetch-timeout=60000",
    ],
    { encoding: "utf8", timeout: ADD_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] },
  );
  process.stderr.write(res.stderr ?? "");
  process.stdout.write(res.stdout ?? "");
  if (res.status === 0) return Promise.resolve({ kind: "ok" });
  return Promise.resolve(classifyAddFailure(res.stderr ?? "", res.signal));
}

function npmVersionOf(): string {
  const res = spawnSync("npm", ["--version"], { encoding: "utf8", timeout: 30_000 });
  return res.status === 0 ? res.stdout.trim() : "unknown";
}

// ---------------------------------------------------------------------------------------------
// CLI

export function summaryLines(decision: DistTagDecision): string[] {
  const tags = decision.tags.map((t) => `\`${t}\``).join(" + ");
  return [
    `- **npm dist-tags planned for \`${decision.version}\`:** ${tags} (publish \`--tag ${decision.publishTag}\`${
      decision.moveLatest ? ", then a guarded `npm dist-tag add … latest`" : ""
    })`,
    `- **Why:** ${decision.reason}`,
  ];
}

function argValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function writeOutputs(lines: Record<string, string>): void {
  if (!process.env.GITHUB_OUTPUT) return;
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `${Object.entries(lines)
      .map(([k, v]) => `${k}=${v.replace(/\r?\n/g, " ")}`)
      .join("\n")}\n`,
  );
}

function writeSummary(lines: readonly string[]): void {
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n\n`);
}

export async function main(args: readonly string[]): Promise<number> {
  const [command] = args;
  if (command === "plan") {
    const version = argValue(args, "--version");
    if (!version) throw new Error("usage: plan --version <semver> [--registry-json <file>]");
    const fixture = argValue(args, "--registry-json");
    const decision =
      decideStable(version) ??
      decideDistTags(
        version,
        fixture ? parseRegistryView(readFileSync(fixture, "utf8")) : await readRegistry(),
      );
    process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
    writeOutputs({
      npm_dist_tag: decision.publishTag,
      move_latest: String(decision.moveLatest),
      dist_tags_reason: decision.reason,
    });
    writeSummary(summaryLines(decision));
    return 0;
  }
  if (command === "check-npm") {
    const version = argValue(args, "--npm-version") ?? npmVersionOf();
    const ok = npmSupportsOidcDistTag(version);
    const line = ok
      ? `npm ${version} supports trusted publishing for npm dist-tag`
      : `npm ${version} cannot use trusted publishing for npm dist-tag (needs 11.21.0+ on 11, 12.2.0+ on 12)`;
    if (ok) console.log(line);
    else console.error(`::error::${line}`);
    writeSummary([`- **npm for the \`latest\` step:** ${line}`]);
    return ok ? 0 : 1;
  }
  if (command === "promote") {
    const version = argValue(args, "--version");
    if (!version) throw new Error("usage: promote --version <semver> [--deadline-seconds <n>]");
    const deadlineSeconds = Number(argValue(args, "--deadline-seconds") ?? "480");
    const result = await promote(
      { version, deadlineMs: deadlineSeconds * 1000, retryDelayMs: 45_000 },
      {
        read: () => readRegistry(),
        add: npmAdd,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
        npmVersion: npmVersionOf,
      },
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    writeOutputs({
      latest_status: result.status,
      latest_phase: result.phase,
      latest_note: result.note,
      latest_failed: String(result.failed),
    });
    if (result.failed)
      console.error(`::error::latest ${result.status} (${result.phase}): ${result.note}`);
    return 0;
  }
  throw new Error("usage: release-dist-tags.ts plan|check-npm|promote ...");
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}
