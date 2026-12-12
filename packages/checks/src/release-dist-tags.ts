/**
 * npm dist-tag decision for `.github/workflows/release.yml` (docs/release-runbook.md §2.4, #256).
 *
 * - A stable version publishes with `--tag latest`. Nothing else moves.
 * - A prerelease publishes with `--tag next`. Until the first stable version is on the
 *   registry, the release also points `latest` at the prerelease, so an untagged
 *   `npx @hapsu/cli` never installs an older prerelease. Once any stable version exists,
 *   a prerelease never moves `latest`: GA and later stable releases own it.
 * - `latest` never moves backwards: if it already points at a higher version, it stays.
 *
 * The rule is decided from the version and the registry (`npm view`), never from a switch.
 * The workflow runs this file with `node --experimental-strip-types`, so it uses only
 * Node built-ins. `--registry-json <file>` replaces the registry read with fixture data
 * for local rehearsal; the workflow never passes it (packages/checks/test/workflows.test.ts).
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "@hapsu/cli";

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export function parseSemver(version: string): Semver | undefined {
  const match = SEMVER.exec(version);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** A version with no prerelease part. `0.0.0-stage` and `0.1.0-rc.3` are prereleases. */
export function isStable(version: string): boolean {
  const parsed = parseSemver(version);
  return parsed !== undefined && parsed.prerelease.length === 0;
}

function compareIdentifier(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Math.sign(Number(a) - Number(b));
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
    if (pa[key] !== pb[key]) return Math.sign(pa[key] - pb[key]);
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

export interface RegistryState {
  /** Every version on the registry (unpublished versions are absent). */
  readonly versions: readonly string[];
  /** The version `latest` points at, if the package exists. */
  readonly latest?: string;
}

export interface DistTagDecision {
  readonly version: string;
  readonly prerelease: boolean;
  /** `--tag` for `npm publish`. */
  readonly publishTag: "latest" | "next";
  /** Whether the release runs `npm dist-tag add <pkg>@<version> latest` after publishing. */
  readonly moveLatest: boolean;
  /** Every dist-tag the release points at `version`, in order. */
  readonly tags: readonly string[];
  readonly reason: string;
}

export function decideDistTags(version: string, registry: RegistryState): DistTagDecision {
  if (!parseSemver(version)) throw new Error(`invalid semver: ${version}`);
  if (isStable(version)) {
    return {
      version,
      prerelease: false,
      publishTag: "latest",
      moveLatest: false,
      tags: ["latest"],
      reason: "stable release: `npm publish --tag latest` moves `latest`",
    };
  }
  const base = { version, prerelease: true, publishTag: "next" } as const;
  const stable = registry.versions.filter(isStable).sort(compareSemver);
  const newestStable = stable.at(-1);
  if (newestStable !== undefined) {
    return {
      ...base,
      moveLatest: false,
      tags: ["next"],
      reason: `stable \`${newestStable}\` is on the registry, so prereleases no longer move \`latest\``,
    };
  }
  const latest = registry.latest;
  if (latest !== undefined && parseSemver(latest) && compareSemver(latest, version) > 0) {
    return {
      ...base,
      moveLatest: false,
      tags: ["next"],
      reason: `\`latest\` already points at the higher version \`${latest}\`; it never moves backwards`,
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

/**
 * Parses `npm view <pkg> versions dist-tags --json` output. npm prints `versions` as a
 * string when the package has exactly one version.
 */
export function parseRegistryView(json: string): RegistryState {
  const data = JSON.parse(json) as unknown;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("npm view output is not an object");
  }
  const record = data as Record<string, unknown>;
  const raw = typeof record.versions === "string" ? [record.versions] : record.versions;
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
    throw new Error("npm view output has no list of string versions");
  }
  const versions = raw as string[];
  const tags = record["dist-tags"];
  const latest =
    typeof tags === "object" && tags !== null
      ? (tags as Record<string, unknown>).latest
      : undefined;
  return typeof latest === "string" ? { versions, latest } : { versions };
}

/** Reads the public registry. A package that does not exist yet has no versions. */
export function readRegistry(pkg: string = PACKAGE_NAME): RegistryState {
  let stdout: string;
  try {
    stdout = execFileSync("npm", ["view", pkg, "versions", "dist-tags", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const out = String((error as { stdout?: unknown }).stdout ?? "");
    if (/"code":\s*"E404"/.test(out)) return { versions: [] };
    throw new Error(`npm view ${pkg} failed: ${out || String(error)}`);
  }
  return parseRegistryView(stdout);
}

export function summaryLines(decision: DistTagDecision): string[] {
  const tags = decision.tags.map((t) => `\`${t}\``).join(" + ");
  return [
    `- **npm dist-tags for \`${decision.version}\`:** ${tags} (publish \`--tag ${decision.publishTag}\`${
      decision.moveLatest ? ", then `npm dist-tag add … latest`" : ""
    })`,
    `- **Why:** ${decision.reason}`,
  ];
}

function argValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function main(args: readonly string[]): void {
  const version = argValue(args, "--version");
  if (!version)
    throw new Error("usage: release-dist-tags.ts --version <semver> [--registry-json <file>]");
  const fixture = argValue(args, "--registry-json");
  const registry = fixture ? parseRegistryView(readFileSync(fixture, "utf8")) : readRegistry();
  const decision = decideDistTags(version, registry);
  process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `npm_dist_tag=${decision.publishTag}`,
        `move_latest=${decision.moveLatest}`,
        `dist_tags_reason=${decision.reason}`,
        "",
      ].join("\n"),
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryLines(decision).join("\n")}\n\n`);
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
