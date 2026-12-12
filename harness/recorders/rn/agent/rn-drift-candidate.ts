#!/usr/bin/env -S node --experimental-strip-types
// Mac scratch script for unattended latest-RN SDK drift comparison (H28, issue #97).
// Copies harness/recorders/rn/app to an isolated scratch directory outside the repo,
// installs the target published RN SDK version (explicit or latest from npm),
// runs `pnpm harness record ... --unattended --upstream stub --out <scratch>/out`,
// launches the Expo dev build with the in-app driver, and invokes
// `pnpm harness drift --candidate-dir ...` without ever mutating `fixtures/` or pins.

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchLatestRegistryVersion } from "../../../../harness/cli/drift.ts";
import { collectFormat2FixtureFiles } from "../../../../harness/cli/drift-scratch.ts";
import {
  DEFAULT_KILL_GRACE_MS,
  DEFAULT_UNATTENDED_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
} from "../../../../harness/cli/record.ts";
import type { DriftReport, ProtocolHarness, Sender } from "../../../../harness/core/index.ts";
import { BUILTIN_PROTOCOLS } from "../../../../harness/protocols/index.ts";

export const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
export const DEFAULT_RECORDER_PORT = 8787;
export const DEFAULT_RECORDER_READY_TIMEOUT_MS = 90_000;
export const DEFAULT_RECORDER_POLL_INTERVAL_MS = 250;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const EXCLUDED_APP_COPY_ENTRIES = new Set([
  "node_modules",
  "ios",
  "android",
  ".expo",
  "dist",
  "variants",
]);

const PROTECTED_SINGLE_FILES = [
  "harness/reencoded-wire.json",
  "fixtures/rows-changelog.json",
  "harness/recorders/rn/app/package.json",
  "harness/recorders/rn/app/package-lock.json",
] as const;

const FORBIDDEN_OUT_JSON_PREFIXES = [
  "fixtures",
  "harness/recorders/rn/app",
  "packages/schema",
  "packages/core/src",
  "harness/core",
] as const;

const FORBIDDEN_OUT_JSON_FILES = [
  "harness/reencoded-wire.json",
  "fixtures/rows-changelog.json",
  "docs/spec-waivers.json",
  "packages/checks/known-defects.json",
] as const;

export const USAGE = `usage: node --experimental-strip-types harness/recorders/rn/agent/rn-drift-candidate.ts [options]

Copies harness/recorders/rn/app into an isolated scratch directory outside the repo,
installs the target RN SDK version, records with \`pnpm harness record --unattended\`
against the local stub proxy, and runs \`pnpm harness drift --candidate-dir\`.

Never mutates or commits files under fixtures/, harness/reencoded-wire.json,
fixtures/rows-changelog.json, or harness/recorders/rn/app/.

Required:
  --protocol <id>           Protocol manifest id (e.g. segment, posthog, mixpanel)
  --sender <id>             rn-expo sender id (e.g. rn-ios, rn-android, rn-js, rn-ios-v1, rn-android-v1)

Version selection:
  --sdk-version <ver>       Exact semver from the weekly drift report, or "latest" (default: latest;
                            with --same-pin defaults to the manifest's pinned version)
  --latest                  Explicitly resolve the latest published version from npm

Platform & device:
  --platform <ios|android>  Target platform (inferred from sender id; defaults to ios for rn-js)
  --device <name-or-udid>   Optional simulator/emulator target passed to \`expo run:ios|android\`

Recording & drift:
  --mode <payloads|faults>  Recorder mode (default: payloads)
  --scenario <id>           Optional scenario id forwarded to \`pnpm harness record\`
  --port <1..65535>         Local recorder proxy port (default: ${DEFAULT_RECORDER_PORT})
  --timeout <sec>           Unattended recording timeout in seconds (default: ${DEFAULT_UNATTENDED_TIMEOUT_SECONDS})
  --same-pin                Compare a fresh scratch recording of the pinned version (\`drift --same-pin\`)
  --no-worker-replay        Forward \`--no-worker-replay\` to \`pnpm harness drift\`

Scratch & output:
  --scratch-dir <dir>       Custom scratch directory (MUST be strictly outside the repo)
  --keep-scratch            Keep the scratch directory on disk after completion (default: clean up)
  --out-json <file>         Write the drift report JSON to <file> (refuses protected repo paths)
  --dry-run                 Validate args, resolve version, verify safety guards, print plan, make no changes
  --json                    Print structured JSON output
  -h, --help                Show this help
`;

export type RnPlatform = "ios" | "android";
export type RnRecordMode = "payloads" | "faults";

export interface ParsedRnDriftArgs {
  readonly ok: true;
  readonly help?: false | undefined;
  readonly protocol: string;
  readonly sender: string;
  readonly sdkVersion?: string | undefined;
  readonly latest: boolean;
  readonly platform?: RnPlatform | undefined;
  readonly device?: string | undefined;
  readonly mode: RnRecordMode;
  readonly scenario?: string | undefined;
  readonly port: number;
  readonly timeoutSeconds: number;
  readonly scratchDir?: string | undefined;
  readonly keepScratch: boolean;
  readonly outJson?: string | undefined;
  readonly noWorkerReplay: boolean;
  readonly samePin: boolean;
  readonly dryRun: boolean;
  readonly json: boolean;
}

export type ParseRnDriftResult =
  | ParsedRnDriftArgs
  | { readonly ok: true; readonly help: true }
  | { readonly ok: false; readonly error: string; readonly exitCode: number };

export function parseRnDriftArgs(args: readonly string[]): ParseRnDriftResult {
  let protocol: string | undefined;
  let sender: string | undefined;
  let sdkVersion: string | undefined;
  let latest = false;
  let platform: RnPlatform | undefined;
  let device: string | undefined;
  let mode: RnRecordMode = "payloads";
  let scenario: string | undefined;
  let port = DEFAULT_RECORDER_PORT;
  let timeoutSeconds = DEFAULT_UNATTENDED_TIMEOUT_SECONDS;
  let scratchDir: string | undefined;
  let keepScratch = false;
  let outJson: string | undefined;
  let noWorkerReplay = false;
  let samePin = false;
  let dryRun = false;
  let json = false;

  const takeValue = (arg: string, flag: string, idxRef: { i: number }): string | null => {
    const val = arg === flag ? args[++idxRef.i] : arg.slice(flag.length + 1);
    return val !== undefined && val.length > 0 && !val.startsWith("-") ? val : null;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const idxRef = { i };

    if (arg === "-h" || arg === "--help") {
      return { ok: true, help: true };
    }
    if (arg === "--protocol" || arg.startsWith("--protocol=")) {
      const val = takeValue(arg, "--protocol", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--protocol requires a value", exitCode: 1 };
      protocol = val;
    } else if (arg === "--sender" || arg.startsWith("--sender=")) {
      const val = takeValue(arg, "--sender", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--sender requires a value", exitCode: 1 };
      sender = val;
    } else if (arg === "--sdk-version" || arg.startsWith("--sdk-version=")) {
      const val = takeValue(arg, "--sdk-version", idxRef);
      i = idxRef.i;
      if (!val)
        return { ok: false, error: "--sdk-version requires a version or 'latest'", exitCode: 1 };
      if (val === "latest") {
        latest = true;
        sdkVersion = undefined;
      } else if (!SEMVER_RE.test(val)) {
        return {
          ok: false,
          error: `Invalid --sdk-version "${val}" (expected exact semver like 2.25.0 or "latest")`,
          exitCode: 1,
        };
      } else {
        sdkVersion = val;
      }
    } else if (arg === "--latest") {
      latest = true;
    } else if (arg === "--platform" || arg.startsWith("--platform=")) {
      const val = takeValue(arg, "--platform", idxRef);
      i = idxRef.i;
      if (val !== "ios" && val !== "android") {
        return {
          ok: false,
          error: `Invalid --platform "${val ?? ""}" (expected ios or android)`,
          exitCode: 1,
        };
      }
      platform = val;
    } else if (arg === "--device" || arg.startsWith("--device=")) {
      const val = takeValue(arg, "--device", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--device requires a device name or UDID", exitCode: 1 };
      device = val;
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = takeValue(arg, "--mode", idxRef);
      i = idxRef.i;
      if (val !== "payloads" && val !== "faults") {
        return {
          ok: false,
          error: `Invalid --mode "${val ?? ""}" (expected payloads or faults)`,
          exitCode: 1,
        };
      }
      mode = val;
    } else if (arg === "--scenario" || arg.startsWith("--scenario=")) {
      const val = takeValue(arg, "--scenario", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--scenario requires a scenario id", exitCode: 1 };
      scenario = val;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const rawVal = arg === "--port" ? args[++idxRef.i] : arg.slice("--port=".length);
      i = idxRef.i;
      const n = Number(rawVal);
      if (!rawVal || !/^[1-9]\d*$/.test(rawVal) || !Number.isInteger(n) || n < 1 || n > 65535) {
        return {
          ok: false,
          error: `Invalid --port "${rawVal ?? ""}" (expected integer between 1 and 65535)`,
          exitCode: 1,
        };
      }
      port = n;
    } else if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const rawVal = arg === "--timeout" ? args[++idxRef.i] : arg.slice("--timeout=".length);
      i = idxRef.i;
      const n = Number(rawVal);
      if (
        !rawVal ||
        !/^[1-9]\d*$/.test(rawVal) ||
        !Number.isSafeInteger(n) ||
        n > MAX_TIMEOUT_SECONDS
      ) {
        return {
          ok: false,
          error: `Invalid --timeout "${rawVal ?? ""}" (expected integer seconds between 1 and ${MAX_TIMEOUT_SECONDS})`,
          exitCode: 1,
        };
      }
      timeoutSeconds = n;
    } else if (arg === "--scratch-dir" || arg.startsWith("--scratch-dir=")) {
      const val = takeValue(arg, "--scratch-dir", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--scratch-dir requires a directory path", exitCode: 1 };
      scratchDir = val;
    } else if (arg === "--keep-scratch") {
      keepScratch = true;
    } else if (arg === "--out-json" || arg.startsWith("--out-json=")) {
      const val = takeValue(arg, "--out-json", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--out-json requires a file path", exitCode: 1 };
      outJson = val;
    } else if (arg === "--no-worker-replay") {
      noWorkerReplay = true;
    } else if (arg === "--same-pin") {
      samePin = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      return { ok: false, error: `Unknown argument: ${arg}`, exitCode: 1 };
    }
  }

  if (!protocol || !sender) {
    return {
      ok: false,
      error: "Both --protocol and --sender are required (run with --help for usage)",
      exitCode: 1,
    };
  }
  if (latest && sdkVersion) {
    return {
      ok: false,
      error: "Cannot combine --latest with an explicit --sdk-version",
      exitCode: 1,
    };
  }
  if (samePin && latest) {
    return {
      ok: false,
      error: "Cannot combine --same-pin with --latest",
      exitCode: 1,
    };
  }

  return {
    ok: true,
    protocol,
    sender,
    ...(sdkVersion ? { sdkVersion } : {}),
    latest,
    ...(platform ? { platform } : {}),
    ...(device ? { device } : {}),
    mode,
    ...(scenario ? { scenario } : {}),
    port,
    timeoutSeconds,
    ...(scratchDir ? { scratchDir } : {}),
    keepScratch,
    ...(outJson ? { outJson } : {}),
    noWorkerReplay,
    samePin,
    dryRun,
    json,
  };
}

export interface ResolvedRnDriftTarget {
  readonly protocol: ProtocolHarness;
  readonly sender: Sender;
  readonly packageName: string;
  readonly platform: RnPlatform;
  readonly mixpanelJsMode: boolean;
}

export type ResolveTargetResult =
  | { readonly ok: true; readonly target: ResolvedRnDriftTarget }
  | {
      readonly ok: false;
      readonly status: "BLOCKED_NEEDS_HUMAN" | "INVALID_TARGET";
      readonly error: string;
      readonly exitCode: number;
    };

export function inferPlatformForSender(senderId: string): RnPlatform | "either" | null {
  if (senderId === "rn-ios" || senderId.startsWith("rn-ios-")) return "ios";
  if (senderId === "rn-android" || senderId.startsWith("rn-android-")) return "android";
  if (senderId === "rn-js" || senderId.startsWith("rn-js-")) return "either";
  return null;
}

export function resolveRnDriftTarget(
  parsed: Pick<ParsedRnDriftArgs, "protocol" | "sender" | "platform">,
  protocols: readonly ProtocolHarness[] = BUILTIN_PROTOCOLS,
): ResolveTargetResult {
  const manifest = protocols.find((p) => p.protocol === parsed.protocol);
  if (!manifest) {
    return {
      ok: false,
      status: "INVALID_TARGET",
      error: `Unknown protocol "${parsed.protocol}". Available: ${protocols.map((p) => p.protocol).join(", ")}`,
      exitCode: 1,
    };
  }

  const sender = manifest.senders.find((s) => s.id === parsed.sender);
  if (!sender) {
    return {
      ok: false,
      status: "INVALID_TARGET",
      error: `Unknown sender "${parsed.sender}" for protocol "${manifest.protocol}". Available: ${manifest.senders.map((s) => s.id).join(", ")}`,
      exitCode: 1,
    };
  }

  if (sender.pinnedLegacyReason) {
    return {
      ok: false,
      status: "BLOCKED_NEEDS_HUMAN",
      error: `BLOCKED_NEEDS_HUMAN: ${manifest.protocol}/${sender.id} (${sender.package ?? "legacy"}@${sender.version}) is a pinned legacy sender (${sender.pinnedLegacyReason}). Do not downgrade the sample app by hand; request a Q4 waiver from a maintainer (brief amendment 15).`,
      exitCode: 2,
    };
  }

  if (sender.runtime !== "rn-expo") {
    return {
      ok: false,
      status: "INVALID_TARGET",
      error: `Sender "${manifest.protocol}/${sender.id}" uses runtime "${sender.runtime}"; rn-drift-candidate.ts only supports rn-expo senders.`,
      exitCode: 1,
    };
  }

  if (!sender.package) {
    return {
      ok: false,
      status: "INVALID_TARGET",
      error: `Sender "${manifest.protocol}/${sender.id}" declares no npm package in its manifest.`,
      exitCode: 1,
    };
  }

  const inferred = inferPlatformForSender(sender.id);
  if (inferred === null) {
    return {
      ok: false,
      status: "INVALID_TARGET",
      error: `Cannot determine target platform for rn-expo sender "${manifest.protocol}/${sender.id}".`,
      exitCode: 1,
    };
  }
  if (inferred !== "either" && parsed.platform && parsed.platform !== inferred) {
    return {
      ok: false,
      status: "INVALID_TARGET",
      error: `Platform mismatch: sender "${manifest.protocol}/${sender.id}" requires --platform ${inferred}, got ${parsed.platform}.`,
      exitCode: 1,
    };
  }

  const platform: RnPlatform = inferred === "either" ? (parsed.platform ?? "ios") : inferred;
  const mixpanelJsMode = manifest.protocol === "mixpanel" && sender.id === "rn-js";

  return {
    ok: true,
    target: {
      protocol: manifest,
      sender,
      packageName: sender.package,
      platform,
      mixpanelJsMode,
    },
  };
}

export type ResolveVersionResult =
  | {
      readonly ok: true;
      readonly targetVersion: string;
      readonly versionSource: "explicit" | "registry-latest" | "same-pin";
    }
  | {
      readonly ok: false;
      readonly status: "BLOCKED_ENV" | "INVALID_VERSION";
      readonly error: string;
      readonly exitCode: number;
    };

export async function resolveTargetSdkVersion(args: {
  readonly target: ResolvedRnDriftTarget;
  readonly parsed: Pick<ParsedRnDriftArgs, "sdkVersion" | "latest" | "samePin">;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<ResolveVersionResult> {
  const { target, parsed, fetchImpl } = args;
  const pinnedVersion = target.sender.version;

  if (parsed.samePin) {
    if (parsed.sdkVersion && parsed.sdkVersion !== pinnedVersion) {
      return {
        ok: false,
        status: "INVALID_VERSION",
        error: `--same-pin requires the manifest pinned version (${pinnedVersion}), got --sdk-version ${parsed.sdkVersion}.`,
        exitCode: 1,
      };
    }
    return { ok: true, targetVersion: pinnedVersion, versionSource: "same-pin" };
  }

  if (parsed.sdkVersion) {
    return { ok: true, targetVersion: parsed.sdkVersion, versionSource: "explicit" };
  }

  const reg = await fetchLatestRegistryVersion("npm", target.packageName, fetchImpl);
  if (!reg.ok || !reg.latestVersion) {
    return {
      ok: false,
      status: "BLOCKED_ENV",
      error: `BLOCKED_ENV: failed to resolve latest npm version for ${target.packageName}: ${reg.error ?? "unknown error"}. Pass --sdk-version <semver> from the weekly drift report to avoid querying the registry.`,
      exitCode: 2,
    };
  }
  if (!SEMVER_RE.test(reg.latestVersion)) {
    return {
      ok: false,
      status: "BLOCKED_ENV",
      error: `BLOCKED_ENV: npm registry returned non-semver version "${reg.latestVersion}" for ${target.packageName}.`,
      exitCode: 2,
    };
  }
  return { ok: true, targetVersion: reg.latestVersion, versionSource: "registry-latest" };
}

/**
 * Resolves a path via realpath on its nearest existing ancestor so symlinked paths inside the repo
 * cannot bypass containment checks.
 */
export function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let current = abs;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return abs;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.realpathSync(current);
  return tail.length > 0 ? path.join(realBase, ...tail) : realBase;
}

export function isPathInside(candidatePath: string, containerDir: string): boolean {
  const candidate = resolveCanonicalPath(candidatePath);
  const container = resolveCanonicalPath(containerDir);
  if (candidate === container) return true;
  const rel = path.relative(container, candidate);
  return (
    rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

export function validateScratchDirIsolation(
  scratchDir: string,
  repoRoot: string = REPO_ROOT,
):
  | { readonly ok: true; readonly resolved: string }
  | { readonly ok: false; readonly error: string } {
  const resolved = path.resolve(scratchDir);
  if (path.dirname(resolved) === resolved) {
    return {
      ok: false,
      error: `BLOCKED_ENV: scratch directory "${resolved}" cannot be a filesystem root.`,
    };
  }
  const canonical = resolveCanonicalPath(resolved);
  for (const unsafe of [os.homedir(), os.tmpdir()]) {
    if (canonical === resolveCanonicalPath(unsafe)) {
      return {
        ok: false,
        error: `BLOCKED_ENV: scratch directory "${resolved}" must be a dedicated subdirectory, not "${unsafe}".`,
      };
    }
  }
  if (isPathInside(resolved, repoRoot)) {
    return {
      ok: false,
      error: `BLOCKED_ENV: scratch directory "${resolved}" must sit strictly outside the git repository/worktree ("${path.resolve(repoRoot)}").`,
    };
  }
  const fixturesDir = path.join(repoRoot, "fixtures");
  if (isPathInside(resolved, fixturesDir)) {
    return {
      ok: false,
      error: `BLOCKED_ENV: scratch directory "${resolved}" must not be inside fixtures/.`,
    };
  }
  return { ok: true, resolved };
}

export function validateOutJsonPath(
  outJsonPath: string,
  repoRoot: string = REPO_ROOT,
):
  | { readonly ok: true; readonly resolved: string }
  | { readonly ok: false; readonly error: string } {
  const resolved = path.resolve(outJsonPath);
  for (const relPrefix of FORBIDDEN_OUT_JSON_PREFIXES) {
    const forbiddenDir = path.join(repoRoot, relPrefix);
    if (isPathInside(resolved, forbiddenDir)) {
      return {
        ok: false,
        error: `BLOCKED_ENV: --out-json path "${resolved}" must not write inside protected path "${relPrefix}/".`,
      };
    }
  }
  for (const relFile of FORBIDDEN_OUT_JSON_FILES) {
    const forbiddenFile = resolveCanonicalPath(path.join(repoRoot, relFile));
    if (resolveCanonicalPath(resolved) === forbiddenFile) {
      return {
        ok: false,
        error: `BLOCKED_ENV: --out-json path "${resolved}" must not overwrite protected file "${relFile}".`,
      };
    }
  }
  return { ok: true, resolved };
}

export type ProtectedPathSnapshot = ReadonlyMap<string, string>;

function hashFileSha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function collectFilesRecursive(dir: string, root: string, out: Map<string, string>): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, root, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const rel = path.relative(root, full).split(path.sep).join("/");
      out.set(rel, hashFileSha256(full));
    }
  }
}

/**
 * Captures a SHA-256 manifest of `fixtures/`, `harness/reencoded-wire.json`,
 * `fixtures/rows-changelog.json`, and `harness/recorders/rn/app/{package.json,package-lock.json}`
 * so any accidental write is detected and fails closed.
 */
export function snapshotProtectedPaths(repoRoot: string = REPO_ROOT): ProtectedPathSnapshot {
  const manifest = new Map<string, string>();
  collectFilesRecursive(path.join(repoRoot, "fixtures"), repoRoot, manifest);
  for (const relFile of PROTECTED_SINGLE_FILES) {
    const abs = path.join(repoRoot, relFile);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      manifest.set(relFile, hashFileSha256(abs));
    }
  }
  return manifest;
}

export interface ProtectedPathDiff {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly modified: readonly string[];
}

export function diffProtectedPathSnapshots(
  before: ProtectedPathSnapshot,
  after: ProtectedPathSnapshot,
): ProtectedPathDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const [rel, hash] of after.entries()) {
    const prev = before.get(rel);
    if (prev === undefined) added.push(rel);
    else if (prev !== hash) modified.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) removed.push(rel);
  }

  return {
    added: added.sort(),
    removed: removed.sort(),
    modified: modified.sort(),
  };
}

export function hasProtectedPathDiff(diff: ProtectedPathDiff): boolean {
  return diff.added.length > 0 || diff.removed.length > 0 || diff.modified.length > 0;
}

export interface RewrittenPackageJsonResult {
  readonly packageJson: Record<string, unknown>;
  readonly useVariantLockfile: "base" | "posthog-v1" | "none";
}

/**
 * Pure transformer that produces the scratch `app/package.json` for `(target, targetVersion)`
 * without ever modifying the repo's `harness/recorders/rn/app/package.json`.
 */
export function buildScratchPackageJson(args: {
  readonly basePackageJson: Record<string, unknown>;
  readonly posthogV1PackageJson?: Record<string, unknown> | undefined;
  readonly target: Pick<ResolvedRnDriftTarget, "sender" | "packageName">;
  readonly targetVersion: string;
}): RewrittenPackageJsonResult {
  const { basePackageJson, posthogV1PackageJson, target, targetVersion } = args;
  const baseDeps = (basePackageJson.dependencies ?? {}) as Record<string, string>;
  const basePinnedInApp = baseDeps[target.packageName];

  // Exact match for the committed posthog-v1 app variant (e.g. --same-pin on rn-ios-v1 / rn-android-v1).
  if (
    target.packageName === "posthog-react-native" &&
    target.sender.id.endsWith("-v1") &&
    posthogV1PackageJson
  ) {
    const v1Deps = (posthogV1PackageJson.dependencies ?? {}) as Record<string, string>;
    if (v1Deps["posthog-react-native"] === targetVersion) {
      return {
        packageJson: structuredClone(posthogV1PackageJson),
        useVariantLockfile: "posthog-v1",
      };
    }
  }

  // Exact match for the base app/package.json (e.g. --same-pin on base senders).
  if (basePinnedInApp === targetVersion) {
    return {
      packageJson: structuredClone(basePackageJson),
      useVariantLockfile: "base",
    };
  }

  // Candidate version differs from base app pin: rewrite dependencies[packageName] in scratch copy.
  const next = structuredClone(basePackageJson);
  const nextDeps = { ...((next.dependencies ?? {}) as Record<string, string>) };
  nextDeps[target.packageName] = targetVersion;
  next.dependencies = nextDeps;

  // When changing posthog-react-native away from the base 4.87.3 pin, drop the stale
  // `@posthog/core` override so npm resolves the new SDK version's compatible core package.
  if (
    target.packageName === "posthog-react-native" &&
    next.overrides &&
    typeof next.overrides === "object"
  ) {
    const nextOverrides = { ...(next.overrides as Record<string, string>) };
    delete nextOverrides["@posthog/core"];
    if (Object.keys(nextOverrides).length === 0) {
      delete next.overrides;
    } else {
      next.overrides = nextOverrides;
    }
  }

  return {
    packageJson: next,
    useVariantLockfile: "none",
  };
}

export interface PreparedScratchApp {
  readonly scratchAppDir: string;
  readonly usedLockfile: "base" | "posthog-v1" | "none";
  readonly installCommand: string;
  readonly installArgs: readonly string[];
}

function copyAppDirectoryFiltered(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (EXCLUDED_APP_COPY_ENTRIES.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyAppDirectoryFiltered(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Copies `harness/recorders/rn/app` into `scratchAppDir` (strictly outside `repoRoot`) and rewrites
 * only the scratch `package.json` for `targetVersion`.
 */
export function prepareScratchApp(args: {
  readonly repoRoot: string;
  readonly scratchAppDir: string;
  readonly target: Pick<ResolvedRnDriftTarget, "sender" | "packageName">;
  readonly targetVersion: string;
}): PreparedScratchApp {
  const isolation = validateScratchDirIsolation(args.scratchAppDir, args.repoRoot);
  if (!isolation.ok) {
    throw new Error(isolation.error);
  }

  const sourceAppDir = path.join(args.repoRoot, "harness/recorders/rn/app");
  if (!fs.existsSync(path.join(sourceAppDir, "package.json"))) {
    throw new Error(`Sample RN app missing at ${sourceAppDir}`);
  }

  copyAppDirectoryFiltered(sourceAppDir, args.scratchAppDir);

  const basePackageJson = JSON.parse(
    fs.readFileSync(path.join(sourceAppDir, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  const v1PkgPath = path.join(sourceAppDir, "variants/posthog-v1/package.json");
  const posthogV1PackageJson = fs.existsSync(v1PkgPath)
    ? (JSON.parse(fs.readFileSync(v1PkgPath, "utf8")) as Record<string, unknown>)
    : undefined;

  const rewritten = buildScratchPackageJson({
    basePackageJson,
    posthogV1PackageJson,
    target: args.target,
    targetVersion: args.targetVersion,
  });

  fs.writeFileSync(
    path.join(args.scratchAppDir, "package.json"),
    `${JSON.stringify(rewritten.packageJson, null, 2)}\n`,
    "utf8",
  );

  const scratchLockPath = path.join(args.scratchAppDir, "package-lock.json");
  const v1LockPath = path.join(sourceAppDir, "variants/posthog-v1/package-lock.json");
  let usedLockfile = rewritten.useVariantLockfile;

  if (usedLockfile === "posthog-v1") {
    if (fs.existsSync(v1LockPath)) {
      fs.copyFileSync(v1LockPath, scratchLockPath);
    } else {
      fs.rmSync(scratchLockPath, { force: true });
      usedLockfile = "none";
    }
  } else if (usedLockfile === "none") {
    fs.rmSync(scratchLockPath, { force: true });
  } else if (!fs.existsSync(scratchLockPath)) {
    usedLockfile = "none";
  }

  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const installArgs =
    usedLockfile !== "none"
      ? ["ci", "--no-audit", "--no-fund"]
      : ["install", "--no-audit", "--no-fund"];

  return {
    scratchAppDir: args.scratchAppDir,
    usedLockfile,
    installCommand: npmBin,
    installArgs,
  };
}

export function verifyInstalledSdkVersion(
  scratchAppDir: string,
  packageName: string,
  expectedVersion: string,
):
  | { readonly ok: true; readonly installedVersion: string }
  | { readonly ok: false; readonly error: string } {
  const pkgJsonPath = path.join(
    scratchAppDir,
    "node_modules",
    ...packageName.split("/"),
    "package.json",
  );
  if (!fs.existsSync(pkgJsonPath)) {
    return {
      ok: false,
      error: `Expected installed package ${packageName}@${expectedVersion} not found at ${pkgJsonPath}`,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { version?: unknown };
    const actual = typeof parsed.version === "string" ? parsed.version.trim() : "";
    if (actual !== expectedVersion) {
      return {
        ok: false,
        error: `Installed ${packageName} version mismatch: expected ${expectedVersion}, got "${actual}"`,
      };
    }
    return { ok: true, installedVersion: actual };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read installed package metadata at ${pkgJsonPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface CommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface RnDriftExecutionPlan {
  readonly protocol: string;
  readonly sender: string;
  readonly packageName: string;
  readonly pinnedVersion: string;
  readonly targetVersion: string;
  readonly versionSource: "explicit" | "registry-latest" | "same-pin";
  readonly platform: RnPlatform;
  readonly mode: RnRecordMode;
  readonly scratchDir: string;
  readonly scratchAppDir: string;
  readonly scratchOutDir: string;
  readonly candidateDir: string;
  readonly driftJsonPath: string;
  readonly install: CommandSpec;
  readonly prebuild: CommandSpec;
  readonly record: CommandSpec;
  readonly launch: CommandSpec;
  readonly drift: CommandSpec;
}

export function buildRnDriftExecutionPlan(args: {
  readonly repoRoot: string;
  readonly scratchDir: string;
  readonly target: ResolvedRnDriftTarget;
  readonly targetVersion: string;
  readonly versionSource: "explicit" | "registry-latest" | "same-pin";
  readonly parsed: ParsedRnDriftArgs;
  readonly useLockfile?: boolean | undefined;
}): RnDriftExecutionPlan {
  const { repoRoot, scratchDir, target, targetVersion, versionSource, parsed } = args;
  const scratchAppDir = path.join(scratchDir, "app");
  const scratchOutDir = path.join(scratchDir, "out");
  const candidateDir = path.join(
    scratchOutDir,
    target.protocol.protocol,
    target.sender.id,
    targetVersion,
  );
  const driftJsonPath = path.join(scratchDir, "drift-report.json");

  const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const npxBin = process.platform === "win32" ? "npx.cmd" : "npx";

  const baseEnv: Record<string, string> = {
    HAPSU_NO_STORED_AUTH: "1",
  };

  const installArgs = args.useLockfile
    ? ["ci", "--no-audit", "--no-fund"]
    : ["install", "--no-audit", "--no-fund"];

  const recordArgs = [
    "harness",
    "record",
    target.protocol.protocol,
    target.sender.id,
    "--mode",
    parsed.mode,
    "--upstream",
    "stub",
    "--unattended",
    "--port",
    String(parsed.port),
    "--timeout",
    String(parsed.timeoutSeconds),
    ...(parsed.scenario ? ["--scenario", parsed.scenario] : []),
    "--out",
    scratchOutDir,
  ];

  const launchArgs = [
    "expo",
    target.platform === "ios" ? "run:ios" : "run:android",
    ...(parsed.device ? ["--device", parsed.device] : []),
  ];

  const recorderHost = target.platform === "android" ? "10.0.2.2" : "127.0.0.1";
  const launchEnv: Record<string, string> = {
    ...baseEnv,
    EXPO_NO_TELEMETRY: "1",
    EXPO_PUBLIC_HAPSU_DRIVE: "1",
    EXPO_PUBLIC_HAPSU_RECORDER: `http://${recorderHost}:${parsed.port}`,
    EXPO_PUBLIC_HAPSU_RECORDER_PORT: String(parsed.port),
    EXPO_PUBLIC_HAPSU_RECORDER_FORCE: "1",
    ...(target.platform === "ios" ? { REACT_NATIVE_PACKAGER_HOSTNAME: "127.0.0.1" } : {}),
    ...(target.mixpanelJsMode ? { EXPO_PUBLIC_MIXPANEL_JS_MODE: "1" } : {}),
  };

  const driftArgs = [
    "harness",
    "drift",
    "--protocol",
    target.protocol.protocol,
    "--sender",
    target.sender.id,
    "--candidate-dir",
    candidateDir,
    "--candidate-version",
    targetVersion,
    ...(parsed.samePin ? ["--same-pin"] : []),
    ...(parsed.noWorkerReplay ? ["--no-worker-replay"] : []),
    "--out-json",
    driftJsonPath,
    "--markdown",
  ];

  return {
    protocol: target.protocol.protocol,
    sender: target.sender.id,
    packageName: target.packageName,
    pinnedVersion: target.sender.version,
    targetVersion,
    versionSource,
    platform: target.platform,
    mode: parsed.mode,
    scratchDir,
    scratchAppDir,
    scratchOutDir,
    candidateDir,
    driftJsonPath,
    install: {
      command: npmBin,
      args: installArgs,
      cwd: scratchAppDir,
      env: baseEnv,
    },
    prebuild: {
      command: npxBin,
      args: ["expo", "prebuild", "--platform", target.platform],
      cwd: scratchAppDir,
      env: { ...baseEnv, EXPO_NO_TELEMETRY: "1" },
    },
    record: {
      command: pnpmBin,
      args: recordArgs,
      cwd: repoRoot,
      env: baseEnv,
    },
    launch: {
      command: npxBin,
      args: launchArgs,
      cwd: scratchAppDir,
      env: launchEnv,
    },
    drift: {
      command: pnpmBin,
      args: driftArgs,
      cwd: repoRoot,
      env: baseEnv,
    },
  };
}

export interface StepExecResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string | undefined;
}

export interface ManagedProcess {
  readonly wait: () => Promise<StepExecResult>;
  readonly terminate: () => Promise<StepExecResult | undefined>;
}

export interface RnDriftDeps {
  readonly repoRoot?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly tmpDir?: string | undefined;
  readonly protocols?: readonly ProtocolHarness[] | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly runStep?: ((name: string, spec: CommandSpec) => Promise<StepExecResult>) | undefined;
  readonly startProcess?: ((name: string, spec: CommandSpec) => ManagedProcess) | undefined;
  readonly waitForRecorderReady?:
    | ((args: {
        readonly port: number;
        readonly recorder: ManagedProcess;
        readonly timeoutMs: number;
        readonly signal?: AbortSignal | undefined;
      }) => Promise<
        | { readonly ready: true }
        | {
            readonly ready: false;
            readonly reason: string;
            readonly earlyExit?: StepExecResult | undefined;
            readonly cancelled?: boolean | undefined;
          }
      >)
    | undefined;
  readonly verifyInstalled?:
    | ((
        scratchAppDir: string,
        packageName: string,
        expectedVersion: string,
      ) =>
        | { readonly ok: true; readonly installedVersion: string }
        | { readonly ok: false; readonly error: string })
    | undefined;
  readonly log?: ((line: string) => void) | undefined;
  readonly errorLog?: ((line: string) => void) | undefined;
}

function terminateChildGroup(child: ChildProcess, signal: NodeJS.Signals, detached: boolean): void {
  const pid = child.pid;
  if (!pid) return;
  if (detached && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

export function spawnManagedProcess(spec: CommandSpec): ManagedProcess {
  const detached = process.platform !== "win32";
  const child = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached,
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

  let settled = false;
  const donePromise = new Promise<StepExecResult>((resolve) => {
    const finish = (result: StepExecResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once("error", (err) => {
      finish({
        exitCode: null,
        signal: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error: err.message,
      });
    });
    child.once("close", (code, signal) => {
      finish({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });

  return {
    wait: () => donePromise,
    terminate: async () => {
      if (settled) return donePromise;
      terminateChildGroup(child, "SIGTERM", detached);
      const grace = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!settled) terminateChildGroup(child, "SIGKILL", detached);
          resolve();
        }, DEFAULT_KILL_GRACE_MS);
        void donePromise.finally(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      await grace;
      return donePromise;
    },
  };
}

export async function defaultRunStep(_name: string, spec: CommandSpec): Promise<StepExecResult> {
  const proc = spawnManagedProcess(spec);
  return proc.wait();
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function defaultWaitForRecorderReady(args: {
  readonly port: number;
  readonly recorder: ManagedProcess;
  readonly timeoutMs: number;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<
  | { readonly ready: true }
  | {
      readonly ready: false;
      readonly reason: string;
      readonly earlyExit?: StepExecResult | undefined;
      readonly cancelled?: boolean | undefined;
    }
> {
  const fetchFn = args.fetchImpl ?? fetch;
  const deadline = Date.now() + args.timeoutMs;
  let earlyExit: StepExecResult | undefined;
  void args.recorder.wait().then((res) => {
    earlyExit = res;
  });

  while (Date.now() < deadline) {
    if (args.signal?.aborted) {
      return {
        ready: false,
        reason: "Cancelled waiting for unattended recorder",
        cancelled: true,
      };
    }
    if (earlyExit) {
      return {
        ready: false,
        reason: `Recorder exited before becoming ready (exit=${String(earlyExit.exitCode)})`,
        earlyExit,
      };
    }
    try {
      const reqSignal = args.signal
        ? AbortSignal.any([AbortSignal.timeout(1_500), args.signal])
        : AbortSignal.timeout(1_500);
      const res = await fetchFn(`http://127.0.0.1:${args.port}/_rec/status`, {
        signal: reqSignal,
      });
      if (res.ok) return { ready: true };
    } catch {
      // Recorder not listening yet (or aborted); check cancellation next.
    }
    if (args.signal?.aborted) {
      return {
        ready: false,
        reason: "Cancelled waiting for unattended recorder",
        cancelled: true,
      };
    }
    await sleepAbortable(DEFAULT_RECORDER_POLL_INTERVAL_MS, args.signal);
  }

  return {
    ready: false,
    reason: `Timed out after ${args.timeoutMs}ms waiting for unattended recorder on 127.0.0.1:${args.port}`,
  };
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  return 1;
}

function summarizeOutput(res: StepExecResult): string {
  const parts: string[] = [];
  const stdout = res.stdout.trim();
  const stderr = res.stderr.trim();
  if (stdout) {
    parts.push(stdout.length > 600 ? `...${stdout.slice(-600)}` : stdout);
  }
  if (stderr) {
    if (stderr.length > 1600) {
      parts.push(`stderr:\n${stderr.slice(0, 800)}\n...\n${stderr.slice(-800)}`);
    } else {
      parts.push(`stderr:\n${stderr}`);
    }
  }
  return parts.join("\n");
}

function formatPlanText(plan: RnDriftExecutionPlan, hostPlatform: NodeJS.Platform): string {
  const lines = [
    "=== RN Drift Candidate Plan (dry-run) ===",
    `protocol:        ${plan.protocol}`,
    `sender:          ${plan.sender}`,
    `package:         ${plan.packageName}`,
    `pinned_version:  ${plan.pinnedVersion}`,
    `target_version:  ${plan.targetVersion} (${plan.versionSource})`,
    `platform:        ${plan.platform}`,
    `mode:            ${plan.mode}`,
    `scratch_dir:     ${plan.scratchDir}`,
    `candidate_dir:   ${plan.candidateDir}`,
    `safety_guard:    fixtures/, harness/reencoded-wire.json, fixtures/rows-changelog.json, and harness/recorders/rn/app/ are verified unchanged`,
  ];
  if (hostPlatform !== "darwin") {
    lines.push(
      `host_note:       current host is ${hostPlatform}; live execution requires macOS (darwin) and would stop BLOCKED_ENV`,
    );
  }
  lines.push(
    "",
    "Planned steps:",
    `  1. copy     harness/recorders/rn/app -> ${plan.scratchAppDir} (rewrite package.json to ${plan.packageName}@${plan.targetVersion})`,
    `  2. install  ${plan.install.command} ${plan.install.args.join(" ")}  (cwd=${plan.install.cwd})`,
    `  3. prebuild ${plan.prebuild.command} ${plan.prebuild.args.join(" ")}  (cwd=${plan.prebuild.cwd})`,
    `  4. record   HAPSU_NO_STORED_AUTH=1 ${plan.record.command} ${plan.record.args.join(" ")}  (cwd=${plan.record.cwd})`,
    `  5. launch   ${Object.entries(plan.launch.env)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ")} ${plan.launch.command} ${plan.launch.args.join(" ")}  (cwd=${plan.launch.cwd})`,
    `  6. drift    HAPSU_NO_STORED_AUTH=1 ${plan.drift.command} ${plan.drift.args.join(" ")}  (cwd=${plan.drift.cwd})`,
  );
  return lines.join("\n");
}

/**
 * Main entry point for the unattended RN drift candidate workflow.
 * Returns a process exit code:
 *   0 — dry-run succeeded, or live recording + drift comparison completed (without CHECK_ERROR)
 *   1 — usage/argument error, build/install/drift failure, CHECK_ERROR, or safety violation
 *   2 — BLOCKED_ENV (non-macOS, env-check failure, timeout, NATIVE_UPDATE_DUE, bad scratch path)
 *       or BLOCKED_NEEDS_HUMAN (pinned legacy sender)
 */
export async function runRnDriftCandidate(
  args: readonly string[],
  deps?: RnDriftDeps,
): Promise<number> {
  const repoRoot = deps?.repoRoot ?? REPO_ROOT;
  const hostPlatform = deps?.platform ?? process.platform;
  const tmpDir = deps?.tmpDir ?? os.tmpdir();
  const log = deps?.log ?? console.log;
  const errorLog = deps?.errorLog ?? console.error;
  const injectedRunStep = deps?.runStep;
  const startProcess = deps?.startProcess ?? ((_name, spec) => spawnManagedProcess(spec));
  const waitForReady =
    deps?.waitForRecorderReady ??
    ((opts) => defaultWaitForRecorderReady({ ...opts, fetchImpl: deps?.fetchImpl }));
  const verifyInstalled = deps?.verifyInstalled ?? verifyInstalledSdkVersion;

  const parsed = parseRnDriftArgs(args);
  if (!parsed.ok) {
    errorLog(parsed.error);
    return parsed.exitCode;
  }
  if (parsed.help) {
    log(USAGE.trimEnd());
    return 0;
  }

  const resolvedTarget = resolveRnDriftTarget(parsed, deps?.protocols);
  if (!resolvedTarget.ok) {
    if (resolvedTarget.status === "BLOCKED_NEEDS_HUMAN") {
      log(resolvedTarget.error);
    } else {
      errorLog(resolvedTarget.error);
    }
    return resolvedTarget.exitCode;
  }
  const { target } = resolvedTarget;

  if (parsed.outJson) {
    const outCheck = validateOutJsonPath(parsed.outJson, repoRoot);
    if (!outCheck.ok) {
      log(outCheck.error);
      return 2;
    }
  }

  if (parsed.scratchDir) {
    const scratchCheck = validateScratchDirIsolation(parsed.scratchDir, repoRoot);
    if (!scratchCheck.ok) {
      log(scratchCheck.error);
      return 2;
    }
    if (fs.existsSync(scratchCheck.resolved)) {
      const stat = fs.statSync(scratchCheck.resolved);
      if (!stat.isDirectory()) {
        log(`BLOCKED_ENV: --scratch-dir "${scratchCheck.resolved}" exists and is not a directory.`);
        return 2;
      }
      if (fs.readdirSync(scratchCheck.resolved).length > 0) {
        log(
          `BLOCKED_ENV: --scratch-dir "${scratchCheck.resolved}" already exists and is non-empty. Pass a fresh directory path or omit --scratch-dir.`,
        );
        return 2;
      }
    }
  }

  const versionResult = await resolveTargetSdkVersion({
    target,
    parsed,
    fetchImpl: deps?.fetchImpl,
  });
  if (!versionResult.ok) {
    if (versionResult.status === "BLOCKED_ENV") {
      log(versionResult.error);
    } else {
      errorLog(versionResult.error);
    }
    return versionResult.exitCode;
  }

  // Dry-run validates everything, inspects lockfile suitability, prints the exact plan,
  // and exits without creating or mutating any files.
  if (parsed.dryRun) {
    const plannedScratchDir = parsed.scratchDir
      ? path.resolve(parsed.scratchDir)
      : path.join(
          tmpDir,
          `hapsu-rn-drift-${target.protocol.protocol}-${target.sender.id}-<ephemeral>`,
        );
    const sourceAppPkgPath = path.join(repoRoot, "harness/recorders/rn/app/package.json");
    const v1AppPkgPath = path.join(
      repoRoot,
      "harness/recorders/rn/app/variants/posthog-v1/package.json",
    );
    let useLockfile = false;
    if (fs.existsSync(sourceAppPkgPath)) {
      const basePkg = JSON.parse(fs.readFileSync(sourceAppPkgPath, "utf8")) as Record<
        string,
        unknown
      >;
      const v1Pkg = fs.existsSync(v1AppPkgPath)
        ? (JSON.parse(fs.readFileSync(v1AppPkgPath, "utf8")) as Record<string, unknown>)
        : undefined;
      const rewritten = buildScratchPackageJson({
        basePackageJson: basePkg,
        posthogV1PackageJson: v1Pkg,
        target,
        targetVersion: versionResult.targetVersion,
      });
      useLockfile = rewritten.useVariantLockfile !== "none";
    }
    const plan = buildRnDriftExecutionPlan({
      repoRoot,
      scratchDir: plannedScratchDir,
      target,
      targetVersion: versionResult.targetVersion,
      versionSource: versionResult.versionSource,
      parsed,
      useLockfile,
    });
    if (parsed.json) {
      log(
        JSON.stringify(
          {
            dryRun: true,
            hostPlatform,
            liveSupportedOnHost: hostPlatform === "darwin",
            safetyGuarantees: {
              scratchOutsideRepo: true,
              protectedPathsVerified: ["fixtures/", ...PROTECTED_SINGLE_FILES],
            },
            plan,
          },
          null,
          2,
        ),
      );
    } else {
      log(formatPlanText(plan, hostPlatform));
    }
    return 0;
  }

  // Live execution requires macOS (iOS Simulator / Android Emulator on Mac, amendment 15).
  if (hostPlatform !== "darwin") {
    log(
      `BLOCKED_ENV: unattended RN drift candidate recording requires macOS (darwin); current host is ${hostPlatform}. Use --dry-run on non-macOS hosts.`,
    );
    return 2;
  }

  // Create or prepare the isolated scratch directory strictly outside the repository.
  const createdScratchDir = !parsed.scratchDir;
  let scratchDir: string;
  if (parsed.scratchDir) {
    scratchDir = path.resolve(parsed.scratchDir);
    if (fs.existsSync(scratchDir)) {
      const stat = fs.statSync(scratchDir);
      if (!stat.isDirectory()) {
        log(`BLOCKED_ENV: --scratch-dir "${scratchDir}" exists and is not a directory.`);
        return 2;
      }
      if (fs.readdirSync(scratchDir).length > 0) {
        log(
          `BLOCKED_ENV: --scratch-dir "${scratchDir}" already exists and is non-empty. Pass a fresh directory path or omit --scratch-dir.`,
        );
        return 2;
      }
    }
  } else {
    scratchDir = fs.mkdtempSync(
      path.join(tmpDir, `hapsu-rn-drift-${target.protocol.protocol}-${target.sender.id}-`),
    );
  }
  const scratchIsolation = validateScratchDirIsolation(scratchDir, repoRoot);
  if (!scratchIsolation.ok) {
    if (createdScratchDir) fs.rmSync(scratchDir, { recursive: true, force: true });
    log(scratchIsolation.error);
    return 2;
  }
  fs.mkdirSync(scratchDir, { recursive: true });

  // Snapshot all protected repo paths BEFORE any command runs.
  const protectedBefore = snapshotProtectedPaths(repoRoot);

  const activeProcesses = new Set<ManagedProcess>();
  const cancelController = new AbortController();
  let cancelledSignal: NodeJS.Signals | null = null;

  const stopAllChildren = async () => {
    const procs = [...activeProcesses];
    await Promise.allSettled(procs.map((p) => p.terminate()));
  };

  const triggerCancel = (sig: NodeJS.Signals) => {
    if (cancelledSignal) return;
    cancelledSignal = sig;
    cancelController.abort(sig);
    for (const proc of activeProcesses) {
      void proc.terminate();
    }
  };
  const onSigInt = () => triggerCancel("SIGINT");
  const onSigTerm = () => triggerCancel("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const startTrackedProcess = (name: string, spec: CommandSpec): ManagedProcess => {
    const proc = startProcess(name, spec);
    activeProcesses.add(proc);
    void proc.wait().finally(() => {
      activeProcesses.delete(proc);
    });
    if (cancelledSignal) {
      void proc.terminate();
    }
    return proc;
  };

  const execTrackedStep = async (name: string, spec: CommandSpec): Promise<StepExecResult> => {
    if (cancelledSignal) {
      return { exitCode: null, signal: cancelledSignal, stdout: "", stderr: "" };
    }
    if (injectedRunStep) {
      return injectedRunStep(name, spec);
    }
    const proc = startTrackedProcess(name, spec);
    return proc.wait();
  };

  const handleCancelled = (): number => {
    const sig = cancelledSignal ?? "SIGINT";
    errorLog(`Cancelled by ${sig}; terminated active subprocesses and halted remaining phases.`);
    return signalExitCode(sig);
  };

  let resultCode = 1;
  try {
    const scratchAppDir = path.join(scratchDir, "app");
    const prepared = prepareScratchApp({
      repoRoot,
      scratchAppDir,
      target,
      targetVersion: versionResult.targetVersion,
    });

    const plan = buildRnDriftExecutionPlan({
      repoRoot,
      scratchDir,
      target,
      targetVersion: versionResult.targetVersion,
      versionSource: versionResult.versionSource,
      parsed,
      useLockfile: prepared.usedLockfile !== "none",
    });

    const runWorkflow = async (): Promise<number> => {
      if (cancelledSignal) return handleCancelled();

      // 1. Install target RN SDK version in scratch copy.
      const installRes = await execTrackedStep("install", plan.install);
      if (cancelledSignal) return handleCancelled();
      if (installRes.error || installRes.exitCode !== 0) {
        errorLog(
          `Scratch npm install failed for ${target.packageName}@${versionResult.targetVersion} (exit=${String(installRes.exitCode)}): ${installRes.error ?? summarizeOutput(installRes)}`,
        );
        return 1;
      }

      const verified = verifyInstalled(
        scratchAppDir,
        target.packageName,
        versionResult.targetVersion,
      );
      if (!verified.ok) {
        errorLog(verified.error);
        return 1;
      }

      if (cancelledSignal) return handleCancelled();

      // 2. Expo prebuild in scratch copy.
      const prebuildRes = await execTrackedStep("prebuild", plan.prebuild);
      if (cancelledSignal) return handleCancelled();
      if (prebuildRes.error || prebuildRes.exitCode !== 0) {
        errorLog(
          `Scratch expo prebuild failed for ${target.platform} (exit=${String(prebuildRes.exitCode)}): ${prebuildRes.error ?? summarizeOutput(prebuildRes)}`,
        );
        return 1;
      }

      if (cancelledSignal) return handleCancelled();

      // 3. Start unattended recorder first (`pnpm harness record ... --unattended --upstream stub --out <scratch>/out`).
      fs.mkdirSync(plan.scratchOutDir, { recursive: true });
      const activeRecorder = startTrackedProcess("record", plan.record);

      const ready = await waitForReady({
        port: parsed.port,
        recorder: activeRecorder,
        timeoutMs: Math.min(DEFAULT_RECORDER_READY_TIMEOUT_MS, parsed.timeoutSeconds * 1000),
        signal: cancelController.signal,
      });

      if (cancelledSignal || (!ready.ready && ready.cancelled)) {
        await activeRecorder.terminate();
        return handleCancelled();
      }

      if (!ready.ready) {
        await activeRecorder.terminate();
        const early = ready.earlyExit;
        if (early && early.exitCode === 2) {
          const msg = summarizeOutput(early);
          log(msg || `BLOCKED_ENV: ${ready.reason}`);
          return 2;
        }
        errorLog(
          early
            ? `${ready.reason}: ${early.error ?? summarizeOutput(early)}`
            : `BLOCKED_ENV: ${ready.reason}`,
        );
        return early?.exitCode === 2 ? 2 : 1;
      }

      if (cancelledSignal) {
        await activeRecorder.terminate();
        return handleCancelled();
      }

      // 4. Launch the Expo dev build from the scratch app with in-app driver enabled.
      const activeApp = startTrackedProcess("launch", plan.launch);

      const recorderPromise = activeRecorder
        .wait()
        .then((res) => ({ who: "recorder" as const, res }));
      const appPromise = activeApp.wait().then((res) => ({ who: "app" as const, res }));

      const first = await Promise.race([recorderPromise, appPromise]);

      if (cancelledSignal) {
        await stopAllChildren();
        return handleCancelled();
      }

      let recorderResult: StepExecResult;
      let appResult: StepExecResult | undefined;
      if (first.who === "app") {
        appResult = first.res;
        if (first.res.error || first.res.exitCode !== 0) {
          await activeRecorder.terminate();
          errorLog(
            `Expo app launch failed before recording completed (exit=${String(first.res.exitCode)}): ${first.res.error ?? summarizeOutput(first.res)}`,
          );
          return 1;
        }
        recorderResult = (await recorderPromise).res;
      } else {
        recorderResult = first.res;
        appResult = await activeApp.terminate();
      }

      if (cancelledSignal) {
        await stopAllChildren();
        return handleCancelled();
      }

      if (recorderResult.error || recorderResult.exitCode !== 0) {
        const appTail = appResult ? summarizeOutput(appResult) : "";
        if (recorderResult.exitCode === 2) {
          const msg = summarizeOutput(recorderResult);
          log(msg || "BLOCKED_ENV: unattended recorder exited 2");
          if (appTail) errorLog(`Expo launcher output (tail):\n${appTail}`);
          return 2;
        }
        errorLog(
          `Unattended recorder failed (exit=${String(recorderResult.exitCode)}): ${recorderResult.error ?? summarizeOutput(recorderResult)}${appTail ? `\nExpo launcher output (tail):\n${appTail}` : ""}`,
        );
        return 1;
      }

      // 5. Verify recorded Format 2 candidate fixtures exist inside scratch output.
      const candidateFiles = collectFormat2FixtureFiles(plan.candidateDir);
      if (candidateFiles.length === 0) {
        const anyOutFiles = collectFormat2FixtureFiles(plan.scratchOutDir);
        errorLog(
          `No Format 2 candidate fixtures recorded under ${plan.candidateDir} (total fixtures under scratch out dir: ${anyOutFiles.length}).`,
        );
        return 1;
      }

      if (cancelledSignal) return handleCancelled();

      // 6. Invoke `pnpm harness drift --candidate-dir ... --candidate-version ...`.
      const driftRes = await execTrackedStep("drift", plan.drift);
      if (cancelledSignal) return handleCancelled();
      if (!fs.existsSync(plan.driftJsonPath)) {
        errorLog(
          `pnpm harness drift did not write ${plan.driftJsonPath} (exit=${String(driftRes.exitCode)}): ${driftRes.error ?? summarizeOutput(driftRes)}`,
        );
        return 1;
      }

      const driftReport = JSON.parse(fs.readFileSync(plan.driftJsonPath, "utf8")) as DriftReport;
      const senderResult = driftReport.results.find(
        (r) => r.protocol === target.protocol.protocol && r.sender === target.sender.id,
      );

      if (parsed.outJson) {
        const outPath = path.resolve(parsed.outJson);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.copyFileSync(plan.driftJsonPath, outPath);
      }

      if (senderResult?.verdict === "NATIVE_UPDATE_DUE") {
        log(
          `BLOCKED_ENV: pnpm harness drift returned NATIVE_UPDATE_DUE even though --candidate-dir "${plan.candidateDir}" was passed.`,
        );
        return 2;
      }

      if (parsed.json) {
        log(
          JSON.stringify(
            {
              protocol: target.protocol.protocol,
              sender: target.sender.id,
              package: target.packageName,
              pinnedVersion: target.sender.version,
              targetVersion: versionResult.targetVersion,
              versionSource: versionResult.versionSource,
              platform: target.platform,
              scratchDir: plan.scratchDir,
              scratchCleaned: !parsed.keepScratch,
              candidateDir: plan.candidateDir,
              recordedFixtureCount: candidateFiles.length,
              verdict: senderResult?.verdict ?? "UNKNOWN",
              driftReport,
            },
            null,
            2,
          ),
        );
      } else {
        log(
          [
            "=== RN Drift Candidate Comparison ===",
            `protocol:        ${target.protocol.protocol}`,
            `sender:          ${target.sender.id}`,
            `package:         ${target.packageName}`,
            `pinned_version:  ${target.sender.version}`,
            `target_version:  ${versionResult.targetVersion} (${versionResult.versionSource})`,
            `scratch_dir:     ${plan.scratchDir}${parsed.keepScratch ? " (kept)" : " (cleaned on exit)"}`,
            `recorded_files:  ${candidateFiles.length}`,
            `verdict:         ${senderResult?.verdict ?? "UNKNOWN"}`,
            ...(driftRes.stdout.trim() ? ["", driftRes.stdout.trim()] : []),
          ].join("\n"),
        );
      }

      if (driftRes.error || driftRes.exitCode !== 0 || senderResult?.verdict === "CHECK_ERROR") {
        return 1;
      }
      return 0;
    };

    resultCode = await runWorkflow();
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await stopAllChildren();

    // Hard safety guarantee: verify zero mutations under fixtures/, reencoded-wire.json,
    // rows-changelog.json, or harness/recorders/rn/app/{package.json,package-lock.json}.
    const protectedAfter = snapshotProtectedPaths(repoRoot);
    const diff = diffProtectedPathSnapshots(protectedBefore, protectedAfter);

    if (!parsed.keepScratch) {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }

    if (hasProtectedPathDiff(diff)) {
      const parts: string[] = [];
      if (diff.added.length > 0) parts.push(`added=[${diff.added.join(", ")}]`);
      if (diff.removed.length > 0) parts.push(`removed=[${diff.removed.join(", ")}]`);
      if (diff.modified.length > 0) parts.push(`modified=[${diff.modified.join(", ")}]`);
      errorLog(
        `SAFETY_VIOLATION: protected repository files changed during scratch run: ${parts.join("; ")}`,
      );
      resultCode = 1;
    }
  }

  return resultCode;
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  const code = await runRnDriftCandidate(process.argv.slice(2));
  process.exit(code);
}
