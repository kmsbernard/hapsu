/**
 * Whether a prerelease also moves npm `latest` (docs/release-runbook.md §2.4, #256).
 *
 * Until the first stable version is on npm, a prerelease release points `latest` at itself
 * after `npm publish --tag next`. Once any stable version exists, or when `latest` already
 * points at a higher version, `latest` stays. A stable release never comes here: its
 * `npm publish --tag latest` moves `latest`.
 *
 * Registry data that cannot be read or does not make sense fails closed: no move.
 *
 * `node --experimental-strip-types release-dist-tags.ts decide --version <v> [--registry-json <f>]`
 * prints the decision and writes `move_latest` and `reason` to GITHUB_OUTPUT. `--registry-json`
 * replaces the registry read with fixture data for local rehearsal; the workflow never passes it.
 */

import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_URL = "https://registry.npmjs.org/@hapsu%2fcli";

const NUM = "0|[1-9]\\d*";
const PRE_ID = `(?:${NUM}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(
  `^(${NUM})\\.(${NUM})\\.(${NUM})(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?(?:\\+[0-9A-Za-z.-]+)?$`,
);

/** Core and prerelease identifiers as strings, or undefined if not SemVer. */
function parts(version: string): { core: string[]; pre: string[] } | undefined {
  const m = SEMVER.exec(version);
  if (!m) return undefined;
  return { core: [m[1] ?? "", m[2] ?? "", m[3] ?? ""], pre: m[4] ? m[4].split(".") : [] };
}

export function isStable(version: string): boolean {
  return parts(version)?.pre.length === 0;
}

/** Numeric strings without leading zeros compare by length, then digits (no 2^53 limit). */
function compareIdentifier(a: string, b: string): number {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn && a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (an !== bn) return an ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** SemVer 2.0.0 §11 precedence. Throws on an invalid version. */
export function compareSemver(a: string, b: string): number {
  const pa = parts(a);
  const pb = parts(b);
  if (!pa || !pb) throw new Error(`invalid semver: ${pa ? b : a}`);
  for (let i = 0; i < 3; i += 1) {
    const cmp = compareIdentifier(pa.core[i] ?? "", pb.core[i] ?? "");
    if (cmp !== 0) return cmp;
  }
  if (pa.pre.length === 0 || pb.pre.length === 0) return Math.sign(pb.pre.length - pa.pre.length);
  for (let i = 0; i < Math.min(pa.pre.length, pb.pre.length); i += 1) {
    const cmp = compareIdentifier(pa.pre[i] ?? "", pb.pre[i] ?? "");
    if (cmp !== 0) return cmp;
  }
  return Math.sign(pa.pre.length - pb.pre.length);
}

/** Whether an npm CLI can use trusted publishing (OIDC) for `npm dist-tag`. */
export function npmSupportsOidcDistTag(npmVersion: string): boolean {
  const p = parts(npmVersion);
  if (!p || p.pre.length > 0) return false;
  const major = Number(p.core[0]);
  if (major === 11) return compareSemver(npmVersion, "11.21.0") >= 0;
  if (major === 12) return compareSemver(npmVersion, "12.2.0") >= 0;
  return major > 12;
}

export interface Registry {
  readonly versions: readonly string[];
  readonly latest: string;
}

/**
 * Validates a packument (or `npm view <pkg> versions dist-tags --json`). Throws unless there is
 * at least one version, every version is SemVer, and `latest` is one of them.
 */
export function parseRegistry(data: unknown): Registry {
  const doc = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const raw = doc.versions;
  const versions: unknown[] =
    typeof raw === "string"
      ? [raw]
      : Array.isArray(raw)
        ? raw
        : typeof raw === "object" && raw !== null
          ? Object.keys(raw)
          : [];
  if (versions.length === 0) throw new Error("registry data lists no versions");
  for (const v of versions) {
    if (typeof v !== "string" || !parts(v)) {
      throw new Error(`registry lists an invalid version: ${JSON.stringify(v)}`);
    }
  }
  const tags = doc["dist-tags"];
  const latest =
    typeof tags === "object" && tags !== null
      ? (tags as Record<string, unknown>).latest
      : undefined;
  if (typeof latest !== "string" || !versions.includes(latest)) {
    throw new Error(
      `registry latest is missing or not a listed version: ${JSON.stringify(latest)}`,
    );
  }
  return { versions: versions as string[], latest };
}

export interface Decision {
  readonly moveLatest: boolean;
  readonly reason: string;
}

export function decide(version: string, registry: Registry): Decision {
  if (!parts(version)) throw new Error(`invalid semver: ${version}`);
  if (isStable(version)) {
    return {
      moveLatest: false,
      reason: "stable release: `npm publish --tag latest` moves `latest`",
    };
  }
  const stable = registry.versions.filter(isStable).sort(compareSemver).at(-1);
  if (stable) {
    return {
      moveLatest: false,
      reason: `stable \`${stable}\` is on npm, so a prerelease leaves \`latest\``,
    };
  }
  if (compareSemver(registry.latest, version) > 0) {
    return {
      moveLatest: false,
      reason: `\`latest\` is on the higher \`${registry.latest}\`; it never moves back`,
    };
  }
  return {
    moveLatest: true,
    reason: "no stable version on npm yet, so `latest` follows this prerelease",
  };
}

async function fetchRegistry(): Promise<Registry> {
  const res = await fetch(PACKAGE_URL, {
    headers: { accept: "application/vnd.npm.install-v1+json", "cache-control": "no-cache" },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status !== 200) throw new Error(`GET ${PACKAGE_URL}: HTTP ${res.status}`);
  return parseRegistry(await res.json());
}

function argValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

export async function main(args: readonly string[]): Promise<void> {
  const version = argValue(args, "--version");
  if (args[0] !== "decide" || !version) {
    throw new Error(
      "usage: release-dist-tags.ts decide --version <semver> [--registry-json <file>]",
    );
  }
  const fixture = argValue(args, "--registry-json");
  const registry = fixture
    ? parseRegistry(JSON.parse(readFileSync(fixture, "utf8")))
    : await fetchRegistry();
  const decision = decide(version, registry);
  process.stdout.write(`${JSON.stringify({ version, latest: registry.latest, ...decision })}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `move_latest=${decision.moveLatest}\nreason=${decision.reason}\n`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `- **npm \`latest\` for \`${version}\`:** ${decision.moveLatest ? "move" : "leave"} (${decision.reason}; \`latest\` is \`${registry.latest}\`)\n`,
    );
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
