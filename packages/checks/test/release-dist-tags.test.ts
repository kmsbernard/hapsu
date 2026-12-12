import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareSemver,
  decideDistTags,
  isStable,
  parseRegistryView,
  type RegistryState,
  summaryLines,
} from "../src/release-dist-tags.ts";
import { repoRoot } from "./repo.ts";

// The registry as it stood when #256 was filed (`npm view @hapsu/cli versions dist-tags --json`).
const BEFORE_GA: RegistryState = {
  versions: ["0.0.0-stage", "0.1.0-rc.0", "0.1.0-rc.1", "0.1.0-rc.2"],
  latest: "0.1.0-rc.0",
};
const AFTER_GA: RegistryState = {
  versions: [...BEFORE_GA.versions, "0.1.0-rc.3", "0.1.0"],
  latest: "0.1.0",
};

describe("npm dist-tag decision (runbook §2.4, #256)", () => {
  // Decision table, one row per case: [case, version, registry, publishTag, moveLatest, tags].
  const rows: [string, string, RegistryState, "latest" | "next", boolean, string[]][] = [
    [
      "prerelease, no stable yet: next then latest",
      "0.1.0-rc.3",
      BEFORE_GA,
      "next",
      true,
      ["next", "latest"],
    ],
    [
      "prerelease, package not on the registry",
      "0.1.0-rc.0",
      { versions: [] },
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
      "prerelease, stable exists but latest points elsewhere",
      "0.2.0-rc.0",
      { versions: ["0.1.0", "0.2.0-beta.0"], latest: "0.2.0-beta.0" },
      "next",
      false,
      ["next"],
    ],
    ["stable GA: publish --tag latest only", "0.1.0", BEFORE_GA, "latest", false, ["latest"]],
    ["stable after GA", "0.1.1", AFTER_GA, "latest", false, ["latest"]],
  ];
  it.each(rows)("%s", (_case, version, registry, publishTag, moveLatest, tags) => {
    const decision = decideDistTags(version, registry);
    expect(decision.publishTag).toBe(publishTag);
    expect(decision.moveLatest).toBe(moveLatest);
    expect(decision.tags).toEqual(tags);
    expect(decision.prerelease).toBe(publishTag === "next");
    expect(decision.reason.length).toBeGreaterThan(0);
  });

  it("rejects an invalid version", () => {
    expect(() => decideDistTags("v0.1.0", BEFORE_GA)).toThrow(/invalid semver/);
    expect(() => decideDistTags("0.1", BEFORE_GA)).toThrow(/invalid semver/);
  });

  it("names the stable version that stops prereleases moving latest", () => {
    expect(decideDistTags("0.1.1-rc.0", AFTER_GA).reason).toContain("`0.1.0`");
    expect(summaryLines(decideDistTags("0.1.0-rc.3", BEFORE_GA))[0]).toContain("`next` + `latest`");
  });
});

describe("semver helpers", () => {
  it.each([
    ["0.1.0", true],
    ["1.2.3+build.5", true],
    ["0.0.0-stage", false],
    ["0.1.0-rc.3", false],
    ["not-a-version", false],
  ])("isStable(%s) = %s", (version, stable) => {
    expect(isStable(version)).toBe(stable);
  });

  // SemVer 2.0.0 §11 examples, each strictly lower than the next.
  const ordered = [
    "0.0.0-stage",
    "0.1.0-alpha",
    "0.1.0-alpha.1",
    "0.1.0-alpha.beta",
    "0.1.0-beta",
    "0.1.0-beta.2",
    "0.1.0-beta.11",
    "0.1.0-rc.1",
    "0.1.0-rc.10",
    "0.1.0",
    "0.1.1-rc.0",
    "0.2.0",
    "1.0.0",
  ];
  it.each(ordered.slice(1).map((v, i) => [ordered[i] ?? "", v]))("%s < %s", (lower, higher) => {
    expect(compareSemver(lower, higher)).toBe(-1);
    expect(compareSemver(higher, lower)).toBe(1);
  });

  it("ignores build metadata and rejects invalid input", () => {
    expect(compareSemver("0.1.0+a", "0.1.0+b")).toBe(0);
    expect(() => compareSemver("0.1.0", "x")).toThrow(/invalid semver: x/);
  });
});

describe("npm view parsing", () => {
  it("reads the versions list and latest", () => {
    expect(
      parseRegistryView(
        JSON.stringify({
          versions: BEFORE_GA.versions,
          "dist-tags": { latest: "0.1.0-rc.0", next: "0.1.0-rc.2" },
        }),
      ),
    ).toEqual(BEFORE_GA);
  });

  it("accepts the single-version string form npm prints", () => {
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
    ["no versions", { "dist-tags": { latest: "0.1.0" } }],
    ["non-string version", { versions: ["0.1.0", 1] }],
    ["array root", []],
  ])("fails closed on %s", (_case, data) => {
    expect(() => parseRegistryView(JSON.stringify(data))).toThrow();
  });
});

describe("release-dist-tags CLI rehearsal with fixture registry data", () => {
  const script = path.join(repoRoot, "packages/checks/src/release-dist-tags.ts");
  const run = (version: string, registry: object) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hapsu-dist-tags-"));
    const fixture = path.join(dir, "registry.json");
    const output = path.join(dir, "github-output");
    const summary = path.join(dir, "summary.md");
    writeFileSync(fixture, JSON.stringify(registry));
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const stdout = execFileSync(
      process.execPath,
      ["--experimental-strip-types", script, "--version", version, "--registry-json", fixture],
      {
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      },
    );
    return { decision: JSON.parse(stdout), output: readFileSync(output, "utf8") };
  };

  it("writes move_latest=true for a prerelease before GA", () => {
    const { decision, output } = run("0.1.0-rc.3", {
      versions: BEFORE_GA.versions,
      "dist-tags": { latest: "0.1.0-rc.0" },
    });
    expect(decision.moveLatest).toBe(true);
    expect(output).toContain("npm_dist_tag=next\n");
    expect(output).toContain("move_latest=true\n");
  });

  it("writes move_latest=false for a prerelease after GA", () => {
    const { decision, output } = run("0.1.1-rc.0", {
      versions: AFTER_GA.versions,
      "dist-tags": { latest: "0.1.0" },
    });
    expect(decision.moveLatest).toBe(false);
    expect(output).toContain("npm_dist_tag=next\n");
    expect(output).toContain("move_latest=false\n");
  });
});
