import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AddOutcome,
  classifyAddFailure,
  compareSemver,
  decideDistTags,
  decideStable,
  type FetchJson,
  isStable,
  npmSupportsOidcDistTag,
  type PromoteDeps,
  parseRegistryView,
  promote,
  RegistryDataError,
  RegistryReadError,
  type RegistrySnapshot,
  readRegistry,
  summaryLines,
  toSnapshot,
} from "../src/release-dist-tags.ts";
import { repoRoot } from "./repo.ts";

// Historical: the registry when #256 was filed (latest still on the first publish).
const HISTORICAL_RC0: RegistrySnapshot = {
  versions: ["0.0.0-stage", "0.1.0-rc.0", "0.1.0-rc.1", "0.1.0-rc.2"],
  latest: "0.1.0-rc.0",
};
// Current starting state: the owner moved latest to rc.2 by hand on 2026-12-12.
const CURRENT_RC2: RegistrySnapshot = { ...HISTORICAL_RC0, latest: "0.1.0-rc.2" };
const AFTER_GA: RegistrySnapshot = {
  versions: [...HISTORICAL_RC0.versions, "0.1.0-rc.3", "0.1.0"],
  latest: "0.1.0",
};
const WITH_RC3: RegistrySnapshot = {
  versions: [...CURRENT_RC2.versions, "0.1.0-rc.3"],
  latest: "0.1.0-rc.2",
};

describe("npm dist-tag decision (runbook §2.4, #256)", () => {
  // Decision table, one row per case: [case, version, registry, publishTag, moveLatest, tags].
  const rows: [string, string, RegistrySnapshot, "latest" | "next", boolean, string[]][] = [
    [
      "prerelease, current state (latest rc.2)",
      "0.1.0-rc.3",
      CURRENT_RC2,
      "next",
      true,
      ["next", "latest"],
    ],
    [
      "prerelease, historical state (latest rc.0)",
      "0.1.0-rc.3",
      HISTORICAL_RC0,
      "next",
      true,
      ["next", "latest"],
    ],
    [
      "prerelease, only 0.0.0-stage (a prerelease)",
      "0.1.0-rc.0",
      { versions: ["0.0.0-stage"], latest: "0.0.0-stage" },
      "next",
      true,
      ["next", "latest"],
    ],
    [
      "prerelease, latest already on this version",
      "0.1.0-rc.3",
      { versions: ["0.1.0-rc.3"], latest: "0.1.0-rc.3" },
      "next",
      true,
      ["next", "latest"],
    ],
    [
      "prerelease, latest on a higher prerelease: never backwards",
      "0.1.0-rc.2",
      { versions: ["0.1.0-rc.3"], latest: "0.1.0-rc.3" },
      "next",
      false,
      ["next"],
    ],
    [
      "prerelease after GA: latest stays on stable",
      "0.1.1-rc.0",
      AFTER_GA,
      "next",
      false,
      ["next"],
    ],
    [
      "prerelease, stable listed but latest elsewhere",
      "0.2.0-rc.0",
      { versions: ["0.1.0", "0.2.0-beta.0"], latest: "0.2.0-beta.0" },
      "next",
      false,
      ["next"],
    ],
    ["stable GA", "0.1.0", CURRENT_RC2, "latest", false, ["latest"]],
    ["stable after GA", "0.1.1", AFTER_GA, "latest", false, ["latest"]],
  ];
  it.each(rows)("%s", (_case, version, registry, publishTag, moveLatest, tags) => {
    const decision = decideDistTags(version, registry);
    expect(decision.publishTag).toBe(publishTag);
    expect(decision.moveLatest).toBe(moveLatest);
    expect(decision.tags).toEqual(tags);
    expect(decision.prerelease).toBe(publishTag === "next");
  });

  it("decides a stable version without the registry, and leaves prereleases to it", () => {
    expect(decideStable("0.1.0")?.publishTag).toBe("latest");
    expect(decideStable("0.1.0-rc.3")).toBeUndefined();
    expect(() => decideStable("v0.1.0")).toThrow(/invalid semver/);
  });

  it("names the stable version that stops prereleases moving latest", () => {
    expect(decideDistTags("0.1.1-rc.0", AFTER_GA).reason).toContain("`0.1.0`");
    expect(summaryLines(decideDistTags("0.1.0-rc.3", CURRENT_RC2))[0]).toContain(
      "`next` + `latest`",
    );
  });
});

describe("semver helpers", () => {
  it.each([
    ["0.1.0", true],
    ["1.2.3+build.5", true],
    ["0.0.0-stage", false],
    ["0.1.0-rc.3", false],
    ["not-a-version", false],
    ["01.0.0", false],
  ])("isStable(%s) = %s", (version, stable) => {
    expect(isStable(version)).toBe(stable);
  });

  const ordered = [
    "0.0.0-stage",
    "0.1.0-alpha",
    "0.1.0-alpha.1",
    "0.1.0-alpha.beta",
    "0.1.0-beta",
    "0.1.0-beta.2",
    "0.1.0-beta.11",
    "0.1.0-rc.1",
    "0.1.0-rc.9",
    "0.1.0-rc.10",
    "0.1.0-rc.9007199254740992",
    "0.1.0-rc.9007199254740993",
    "0.1.0",
    "0.1.1-rc.0",
    "0.2.0",
    "9007199254740992.0.0",
    "9007199254740993.0.0",
  ];
  it.each(ordered.slice(1).map((v, i) => [ordered[i] ?? "", v]))("%s < %s", (lower, higher) => {
    expect(compareSemver(lower, higher)).toBe(-1);
    expect(compareSemver(higher, lower)).toBe(1);
  });

  it("keeps the backwards guard exact beyond 2^53", () => {
    const registry = {
      versions: ["0.1.0-rc.9007199254740993"],
      latest: "0.1.0-rc.9007199254740993",
    };
    expect(decideDistTags("0.1.0-rc.9007199254740992", registry).moveLatest).toBe(false);
  });

  it("ignores build metadata and rejects invalid input", () => {
    expect(compareSemver("0.1.0+a", "0.1.0+b")).toBe(0);
    expect(() => compareSemver("0.1.0", "x")).toThrow(/invalid semver: x/);
  });

  // Both major-version boundaries of OIDC support for `npm dist-tag` (npm/cli#10038, #10056).
  it.each([
    ["10.9.2", false],
    ["11.19.1", false],
    ["11.20.9", false],
    ["11.21.0", true],
    ["11.21.3", true],
    ["12.0.0", false],
    ["12.1.9", false],
    ["12.2.0", true],
    ["13.0.0", true],
    ["11.21.0-pre.1", false],
    ["unknown", false],
  ])("npmSupportsOidcDistTag(%s) = %s", (version, ok) => {
    expect(npmSupportsOidcDistTag(version)).toBe(ok);
  });
});

describe("registry data fails closed", () => {
  it("accepts the packument object, an array, or npm view's single-version string", () => {
    expect(toSnapshot({ "0.1.0-rc.2": {} }, { latest: "0.1.0-rc.2" })).toEqual({
      versions: ["0.1.0-rc.2"],
      latest: "0.1.0-rc.2",
    });
    expect(
      parseRegistryView(
        JSON.stringify({ versions: "0.1.0-rc.0", "dist-tags": { latest: "0.1.0-rc.0" } }),
      ),
    ).toEqual({
      versions: ["0.1.0-rc.0"],
      latest: "0.1.0-rc.0",
    });
  });

  it.each([
    ["no versions", undefined, { latest: "0.1.0" }],
    ["empty versions", [], { latest: "0.1.0" }],
    ["empty packument versions", {}, { latest: "0.1.0" }],
    ["invalid version string", ["0.1.0-rc.2", "garbage"], { latest: "0.1.0-rc.2" }],
    ["non-string version", ["0.1.0-rc.2", 1], { latest: "0.1.0-rc.2" }],
    ["no dist-tags", ["0.1.0-rc.2"], undefined],
    ["missing latest", ["0.1.0-rc.2"], { next: "0.1.0-rc.2" }],
    ["invalid latest", ["0.1.0-rc.2"], { latest: "nope" }],
    ["invalid other tag", ["0.1.0-rc.2"], { latest: "0.1.0-rc.2", next: 3 }],
    // Only RCs listed while latest says stable: a lagging packument after GA.
    ["latest not among versions", ["0.1.0-rc.2", "0.2.0-rc.0"], { latest: "0.1.0" }],
  ])("rejects %s", (_case, versions, tags) => {
    expect(() => toSnapshot(versions, tags)).toThrow(RegistryDataError);
  });

  it.each([["not json"], ["[]"], ["null"]])("rejects fixture %s", (json) => {
    expect(() => parseRegistryView(json)).toThrow(RegistryDataError);
  });

  const fetchFrom =
    (
      packument: { status: number; body: unknown },
      tags: { status: number; body: unknown },
    ): FetchJson =>
    async (url) =>
      url.includes("/-/package/") ? tags : packument;

  it("reads versions from the packument and latest from the dist-tags endpoint", async () => {
    const snap = await readRegistry(
      fetchFrom(
        {
          status: 200,
          body: {
            versions: { "0.1.0-rc.2": {}, "0.1.0-rc.3": {} },
            "dist-tags": { latest: "0.1.0-rc.2" },
          },
        },
        { status: 200, body: { latest: "0.1.0-rc.3", next: "0.1.0-rc.3" } },
      ),
    );
    expect(snap).toEqual({ versions: ["0.1.0-rc.2", "0.1.0-rc.3"], latest: "0.1.0-rc.3" });
  });

  it("treats E404/401 as a data error and 5xx as a read error", async () => {
    const ok = { status: 200, body: { latest: "0.1.0-rc.2" } };
    await expect(readRegistry(fetchFrom({ status: 404, body: {} }, ok))).rejects.toThrow(
      RegistryDataError,
    );
    await expect(
      readRegistry(fetchFrom({ status: 200, body: { versions: {} } }, { status: 401, body: {} })),
    ).rejects.toThrow(RegistryDataError);
    await expect(readRegistry(fetchFrom({ status: 503, body: {} }, ok))).rejects.toThrow(
      RegistryReadError,
    );
    await expect(readRegistry(fetchFrom({ status: 200, body: "x" }, ok))).rejects.toThrow(
      RegistryDataError,
    );
  });
});

describe("npm dist-tag add failure classification", () => {
  it.each([
    [
      "npm error code E403\nnpm error 403 Forbidden - OIDC permission denied for this action",
      "permission",
    ],
    ["npm error code ENEEDAUTH", "permission"],
    ["npm error code E401 Unauthorized", "permission"],
    ["npm error code E404\nnpm error 404 Not Found", "indexing"],
    ["npm error code ECONNRESET", "error"],
  ])("%s -> %s", (stderr, kind) => {
    expect(classifyAddFailure(stderr, null).kind).toBe(kind);
  });

  it("treats a killed add as an unknown error, never as permission", () => {
    expect(classifyAddFailure("E403", "SIGTERM").kind).toBe("error");
  });
});

// A scripted registry and npm: every read and add is recorded, sleeps advance a fake clock.
function harness(opts: {
  reads: (RegistrySnapshot | Error | ((calls: number) => RegistrySnapshot | Error))[];
  adds?: AddOutcome[];
  npmVersion?: string;
  onAdd?: (version: string) => void;
}) {
  let clock = 0;
  let readCalls = 0;
  const log: string[] = [];
  const reads = [...opts.reads];
  const adds = [...(opts.adds ?? [])];
  const deps: PromoteDeps = {
    read: async () => {
      readCalls += 1;
      const next = reads.length > 1 ? reads.shift() : reads[0];
      const value = typeof next === "function" ? next(readCalls) : next;
      log.push(`read:${value instanceof Error ? value.constructor.name : value?.latest}`);
      if (value instanceof Error) throw value;
      if (!value) throw new Error("harness: no read scripted");
      return value;
    },
    add: async (version) => {
      log.push(`add:${version}`);
      opts.onAdd?.(version);
      const outcome = adds.shift();
      if (!outcome) throw new Error("harness: unexpected add");
      return outcome;
    },
    sleep: async (ms) => {
      log.push(`sleep:${ms}`);
      clock += ms;
    },
    now: () => clock,
    npmVersion: () => opts.npmVersion ?? "11.21.3",
  };
  return { deps, log, clock: () => clock };
}

const RUN = { version: "0.1.0-rc.3", deadlineMs: 480_000, retryDelayMs: 45_000 };
const AT_RC3: RegistrySnapshot = { ...WITH_RC3, latest: "0.1.0-rc.3" };
const GA_DURING_SLEEP: RegistrySnapshot = {
  versions: [...WITH_RC3.versions, "0.1.0"],
  latest: "0.1.0",
};

describe("promote: guarded, reconciled latest move", () => {
  it("moves latest once and confirms it from the registry", async () => {
    const h = harness({ reads: [WITH_RC3, AT_RC3], adds: [{ kind: "ok" }] });
    const result = await promote(RUN, h.deps);
    expect(result).toMatchObject({
      status: "moved",
      phase: "confirmed",
      attempts: 1,
      failed: false,
    });
    expect(h.log.filter((l) => l.startsWith("add"))).toHaveLength(1);
  });

  it("reports an already-set latest as already, never as a move, and writes nothing", async () => {
    const h = harness({ reads: [AT_RC3] });
    expect(await promote(RUN, h.deps)).toMatchObject({
      status: "already",
      attempts: 0,
      failed: false,
    });
    expect(h.log.some((l) => l.startsWith("add"))).toBe(false);
  });

  it("refuses to run with an npm that cannot use OIDC for dist-tag, before any read or write", async () => {
    for (const npmVersion of ["11.19.1", "12.1.0"]) {
      const h = harness({ reads: [WITH_RC3], npmVersion });
      expect(await promote(RUN, h.deps)).toMatchObject({
        status: "not-moved",
        phase: "npm-version",
        failed: true,
      });
      expect(h.log).toEqual([]);
    }
  });

  it("re-reads eligibility before every attempt: a GA published during the sleep stops the retry", async () => {
    const h = harness({
      reads: [WITH_RC3, GA_DURING_SLEEP],
      adds: [{ kind: "error", detail: "ECONNRESET" }],
    });
    const result = await promote(RUN, h.deps);
    expect(result).toMatchObject({ status: "not-moved", phase: "eligibility", failed: false });
    expect(result.note).toContain("0.1.0");
    expect(h.log.filter((l) => l.startsWith("add"))).toHaveLength(1);
    expect(h.log).toEqual([
      "read:0.1.0-rc.2",
      "add:0.1.0-rc.3",
      "sleep:45000",
      "read:0.1.0",
      "read:0.1.0",
    ]);
  });

  it("stops when a higher prerelease took latest during the sleep", async () => {
    const rc4 = { versions: [...WITH_RC3.versions, "0.1.0-rc.4"], latest: "0.1.0-rc.4" };
    const h = harness({ reads: [WITH_RC3, rc4], adds: [{ kind: "indexing", detail: "E404" }] });
    expect(await promote(RUN, h.deps)).toMatchObject({ status: "not-moved", phase: "eligibility" });
    expect(h.log.filter((l) => l.startsWith("add"))).toHaveLength(1);
  });

  it("reports a lost response as moved once the registry shows it", async () => {
    const h = harness({
      reads: [WITH_RC3, AT_RC3],
      adds: [{ kind: "error", detail: "npm dist-tag add timed out (SIGTERM)" }],
    });
    expect(await promote(RUN, h.deps)).toMatchObject({
      status: "moved",
      attempts: 1,
      failed: false,
    });
  });

  it("reconciles after a permission error: a lost earlier response still counts as moved", async () => {
    const h = harness({
      reads: [WITH_RC3, WITH_RC3, AT_RC3],
      adds: [
        { kind: "error", detail: "ETIMEDOUT" },
        { kind: "permission", detail: "E403" },
      ],
    });
    expect(await promote(RUN, h.deps)).toMatchObject({
      status: "moved",
      attempts: 2,
      failed: false,
    });
  });

  it("stops at once on a permission error and does not burn the retry budget", async () => {
    const h = harness({
      reads: [WITH_RC3],
      adds: [{ kind: "permission", detail: "E403 OIDC permission denied" }],
    });
    const result = await promote(RUN, h.deps);
    expect(result).toMatchObject({
      status: "not-moved",
      phase: "permission",
      attempts: 1,
      failed: true,
    });
    expect(h.log.some((l) => l.startsWith("sleep"))).toBe(false);
  });

  it("waits for the candidate to be listed before any write", async () => {
    const h = harness({
      reads: [CURRENT_RC2, CURRENT_RC2, WITH_RC3, AT_RC3],
      adds: [{ kind: "ok" }],
    });
    expect(await promote(RUN, h.deps)).toMatchObject({ status: "moved", attempts: 1 });
    expect(h.log.slice(0, 5)).toEqual([
      "read:0.1.0-rc.2",
      "sleep:45000",
      "read:0.1.0-rc.2",
      "sleep:45000",
      "read:0.1.0-rc.2",
    ]);
    expect(h.log.indexOf("add:0.1.0-rc.3")).toBe(5);
  });

  it("never writes when the candidate never appears, and stays within the deadline", async () => {
    const h = harness({ reads: [CURRENT_RC2] });
    const result = await promote(RUN, h.deps);
    expect(result).toMatchObject({
      status: "not-moved",
      phase: "indexing",
      attempts: 0,
      failed: true,
    });
    expect(h.clock()).toBeLessThanOrEqual(RUN.deadlineMs);
    expect(h.log.some((l) => l.startsWith("add"))).toBe(false);
  });

  it("retries indexing delays and recovers within the deadline", async () => {
    const h = harness({
      reads: [WITH_RC3, WITH_RC3, AT_RC3],
      adds: [{ kind: "indexing", detail: "E404" }, { kind: "ok" }],
    });
    expect(await promote(RUN, h.deps)).toMatchObject({ status: "moved", attempts: 2 });
  });

  it("stops without writing on incomplete registry data", async () => {
    const h = harness({ reads: [new RegistryDataError("registry lists no versions")] });
    expect(await promote(RUN, h.deps)).toMatchObject({
      status: "not-moved",
      phase: "registry-data",
      failed: true,
    });
    expect(h.log.some((l) => l.startsWith("add"))).toBe(false);
  });

  it("reports unknown when an attempt ran and the final state cannot be read", async () => {
    const h = harness({
      reads: [WITH_RC3, new RegistryDataError("registry has no latest dist-tag")],
      adds: [{ kind: "error", detail: "ECONNRESET" }],
    });
    expect(await promote(RUN, h.deps)).toMatchObject({
      status: "unknown",
      failed: true,
      attempts: 1,
    });
  });

  it("retries transient read errors, never writes on them, and ends at the deadline", async () => {
    const h = harness({ reads: [new RegistryReadError("HTTP 503")] });
    const result = await promote(RUN, h.deps);
    expect(result).toMatchObject({
      status: "not-moved",
      phase: "registry-read",
      attempts: 0,
      failed: true,
    });
    expect(h.clock()).toBeLessThanOrEqual(RUN.deadlineMs);
  });

  it("bounds repeated add errors by the deadline", async () => {
    const h = harness({
      reads: [WITH_RC3],
      adds: Array.from({ length: 20 }, () => ({ kind: "error", detail: "ECONNRESET" }) as const),
    });
    const result = await promote(RUN, h.deps);
    expect(result).toMatchObject({ status: "not-moved", phase: "add-error", failed: true });
    expect(result.attempts).toBeLessThanOrEqual(Math.ceil(RUN.deadlineMs / RUN.retryDelayMs) + 1);
    expect(h.clock()).toBeLessThanOrEqual(RUN.deadlineMs);
  });

  it("refuses stable versions: GA owns latest through npm publish", async () => {
    const h = harness({ reads: [WITH_RC3] });
    await expect(promote({ ...RUN, version: "0.1.0" }, h.deps)).rejects.toThrow(/prereleases only/);
  });
});

describe("release-dist-tags CLI", () => {
  const script = path.join(repoRoot, "packages/checks/src/release-dist-tags.ts");
  const run = (args: string[], extraEnv: Record<string, string> = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hapsu-dist-tags-"));
    const output = path.join(dir, "github-output");
    writeFileSync(output, "");
    const res = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: path.join(dir, "summary.md"),
        ...extraEnv,
      },
    });
    return { ...res, output: readFileSync(output, "utf8"), dir };
  };
  const fixture = (data: object) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hapsu-registry-"));
    const file = path.join(dir, "registry.json");
    writeFileSync(file, JSON.stringify(data));
    return file;
  };

  it("plan: prerelease against the current registry state moves latest", () => {
    const file = fixture({
      versions: CURRENT_RC2.versions,
      "dist-tags": { latest: "0.1.0-rc.2", next: "0.1.0-rc.2" },
    });
    const res = run(["plan", "--version", "0.1.0-rc.3", "--registry-json", file]);
    expect(res.status).toBe(0);
    expect(res.output).toContain("npm_dist_tag=next\n");
    expect(res.output).toContain("move_latest=true\n");
  });

  it("plan: prerelease after GA does not move latest", () => {
    const file = fixture({ versions: AFTER_GA.versions, "dist-tags": { latest: "0.1.0" } });
    const res = run(["plan", "--version", "0.1.1-rc.0", "--registry-json", file]);
    expect(res.output).toContain("move_latest=false\n");
  });

  it("plan: stable needs no registry (an unreadable fixture is never opened)", () => {
    const res = run([
      "plan",
      "--version",
      "0.1.0",
      "--registry-json",
      "/nonexistent/registry.json",
    ]);
    expect(res.status).toBe(0);
    expect(res.output).toContain("npm_dist_tag=latest\nmove_latest=false\n");
  });

  it("plan: incomplete registry data fails closed for a prerelease", () => {
    const file = fixture({ versions: [], "dist-tags": { latest: "0.1.0" } });
    const res = run(["plan", "--version", "0.1.0-rc.3", "--registry-json", file]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("::error::registry lists no versions");
    expect(res.output).toBe("");
  });

  it.each([
    ["11.19.1", 1],
    ["11.21.0", 0],
    ["12.1.0", 1],
    ["12.2.0", 0],
  ])("check-npm --npm-version %s exits %s", (version, code) => {
    expect(run(["check-npm", "--npm-version", version]).status).toBe(code);
  });

  it("check-npm reads the real npm when no version is given", () => {
    const res = run(["check-npm"]);
    const npm = execFileSync("npm", ["--version"], { encoding: "utf8" }).trim();
    expect(res.status).toBe(npmSupportsOidcDistTag(npm) ? 0 : 1);
  });
});
