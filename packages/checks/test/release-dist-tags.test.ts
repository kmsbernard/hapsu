import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  compareSemver,
  decide,
  isStable,
  npmSupportsOidcDistTag,
  parseRegistry,
  type Registry,
} from "../src/release-dist-tags.ts";
import { repoRoot } from "./repo.ts";

// npm `latest` until GA (#256, docs/release-runbook.md §2.4).

const RCS = ["0.0.0-stage", "0.1.0-rc.0", "0.1.0-rc.1", "0.1.0-rc.2"];
// Current state: the owner moved latest to rc.2 by hand on 2026-12-12.
const CURRENT: Registry = { versions: RCS, latest: "0.1.0-rc.2" };
// Historical state when #256 was filed: latest still on the first publish.
const HISTORICAL: Registry = { versions: RCS, latest: "0.1.0-rc.0" };
const AFTER_GA: Registry = { versions: [...RCS, "0.1.0-rc.3", "0.1.0"], latest: "0.1.0" };

describe("decide (one row per case)", () => {
  it.each([
    ["prerelease, current state", "0.1.0-rc.3", CURRENT, true],
    ["prerelease, historical state", "0.1.0-rc.3", HISTORICAL, true],
    ["prerelease, latest already on it", "0.1.0-rc.2", CURRENT, true],
    [
      "prerelease, only 0.0.0-stage (a prerelease)",
      "0.1.0-rc.0",
      { versions: ["0.0.0-stage"], latest: "0.0.0-stage" },
      true,
    ],
    ["prerelease, latest on a higher prerelease", "0.1.0-rc.1", CURRENT, false],
    ["prerelease after GA", "0.1.1-rc.0", AFTER_GA, false],
    [
      "prerelease, a stable listed but latest elsewhere",
      "0.2.0-rc.0",
      { versions: ["0.1.0", "0.2.0-beta.0"], latest: "0.2.0-beta.0" },
      false,
    ],
    ["stable release (publish --tag latest moves it)", "0.1.0", CURRENT, false],
  ] as const)("%s", (_case, version, registry, move) => {
    expect(decide(version, registry).moveLatest).toBe(move);
  });

  it("names the stable version that stops a prerelease", () => {
    expect(decide("0.1.1-rc.0", AFTER_GA).reason).toContain("`0.1.0`");
  });

  it("rejects an invalid version", () => {
    expect(() => decide("v0.1.0", CURRENT)).toThrow(/invalid semver/);
  });
});

describe("semver", () => {
  it.each([
    ["0.1.0", true],
    ["0.0.0-stage", false],
    ["0.1.0-rc.3", false],
    ["01.0.0", false],
    ["nope", false],
  ])("isStable(%s) = %s", (version, stable) => {
    expect(isStable(version)).toBe(stable);
  });

  const ordered = [
    "0.0.0-stage",
    "0.1.0-alpha",
    "0.1.0-alpha.1",
    "0.1.0-alpha.beta",
    "0.1.0-beta.2",
    "0.1.0-beta.11",
    "0.1.0-rc.9",
    "0.1.0-rc.10",
    "0.1.0-rc.9007199254740992",
    "0.1.0-rc.9007199254740993",
    "0.1.0",
    "0.1.1-rc.0",
    "1.0.0",
  ];
  it.each(ordered.slice(1).map((v, i) => [ordered[i] ?? "", v]))("%s < %s", (lower, higher) => {
    expect(compareSemver(lower, higher)).toBe(-1);
    expect(compareSemver(higher, lower)).toBe(1);
  });

  // Both major-version boundaries of OIDC support for `npm dist-tag` (npm/cli#10038, #10056).
  it.each([
    ["11.19.1", false],
    ["11.20.9", false],
    ["11.21.0", true],
    ["11.21.3", true],
    ["12.0.0", false],
    ["12.1.9", false],
    ["12.2.0", true],
    ["13.0.0", true],
    ["10.9.0", false],
  ])("npmSupportsOidcDistTag(%s) = %s", (version, ok) => {
    expect(npmSupportsOidcDistTag(version)).toBe(ok);
  });
});

describe("registry data fails closed", () => {
  it("reads the packument object, an array, or npm view's single-version string", () => {
    expect(
      parseRegistry({ versions: { "0.1.0-rc.2": {} }, "dist-tags": { latest: "0.1.0-rc.2" } }),
    ).toEqual({
      versions: ["0.1.0-rc.2"],
      latest: "0.1.0-rc.2",
    });
    expect(
      parseRegistry({ versions: "0.1.0-rc.2", "dist-tags": { latest: "0.1.0-rc.2" } }).versions,
    ).toEqual(["0.1.0-rc.2"]);
  });

  it.each([
    ["no document", null],
    ["no versions", { "dist-tags": { latest: "0.1.0" } }],
    ["empty versions", { versions: [], "dist-tags": { latest: "0.1.0" } }],
    ["invalid version", { versions: ["0.1.0-rc.2", "x"], "dist-tags": { latest: "0.1.0-rc.2" } }],
    ["no latest", { versions: ["0.1.0-rc.2"], "dist-tags": {} }],
    // Only RCs listed while latest says stable: a lagging packument after GA.
    ["latest not listed", { versions: ["0.1.0-rc.2"], "dist-tags": { latest: "0.1.0" } }],
  ])("rejects %s", (_case, data) => {
    expect(() => parseRegistry(data)).toThrow();
  });
});

describe("decide CLI (rehearsal with fixture registry data)", () => {
  const script = path.join(repoRoot, "packages/checks/src/release-dist-tags.ts");
  const run = (version: string, registry: unknown) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hapsu-latest-"));
    const fixture = path.join(dir, "registry.json");
    const output = path.join(dir, "out");
    writeFileSync(fixture, JSON.stringify(registry));
    writeFileSync(output, "");
    const res = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        script,
        "decide",
        "--version",
        version,
        "--registry-json",
        fixture,
      ],
      { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: "" } },
    );
    return { ...res, output: readFileSync(output, "utf8") };
  };

  it("prerelease before GA: move", () => {
    const res = run("0.1.0-rc.3", { versions: RCS, "dist-tags": { latest: "0.1.0-rc.2" } });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).moveLatest).toBe(true);
    expect(res.output).toContain("move_latest=true\n");
  });

  it("prerelease after GA: leave", () => {
    const res = run("0.1.1-rc.0", {
      versions: AFTER_GA.versions,
      "dist-tags": { latest: "0.1.0" },
    });
    expect(res.output).toContain("move_latest=false\n");
  });

  it("unusable registry data: exits 1 and writes no decision", () => {
    const res = run("0.1.0-rc.3", { versions: [], "dist-tags": {} });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("::error::registry data lists no versions");
    expect(res.output).toBe("");
  });
});

// release.yml wiring. Steps are read from the workflow file.
interface Step {
  readonly id?: string;
  readonly if?: string;
  readonly run?: string;
  readonly "continue-on-error"?: boolean;
}
interface Job {
  readonly if?: string;
  readonly concurrency?: unknown;
  readonly environment?: unknown;
  readonly permissions?: unknown;
  readonly "timeout-minutes"?: number;
  readonly steps: Step[];
}
const releaseRaw = readFileSync(path.join(repoRoot, ".github/workflows/release.yml"), "utf8");
const release = parse(releaseRaw) as { jobs: Record<string, Job> };
const SCRIPT = "node --experimental-strip-types packages/checks/src/release-dist-tags.ts";
const steps = (name: string): Step[] => release.jobs[name]?.steps ?? [];
const stepById = (job: string, id: string): Step => {
  const step = steps(job).find((s) => s.id === id);
  if (!step) throw new Error(`${job} has no step ${id}`);
  return step;
};

describe("release.yml wiring", () => {
  it("rehearses the decision in prepare for a prerelease only", () => {
    const rehearsal = steps("prepare").find((s) => s.run?.startsWith(`${SCRIPT} decide`));
    expect(rehearsal?.run).toBe(`${SCRIPT} decide --version "$VERSION"`);
    expect(rehearsal?.if).toBe("steps.meta.outputs.prerelease == 'true'");
    expect(releaseRaw).not.toContain("--registry-json");
    expect(releaseRaw).not.toMatch(/inputs\.|vars\.[A-Z_]*(LATEST|DIST_TAG)/);
  });

  it("moves latest only in the release-gated publish job, after the unchanged publish", () => {
    const publish = release.jobs.publish;
    expect(publish?.if).toBe("needs.prepare.outputs.publish == 'true'");
    expect(publish?.environment).toEqual({ name: "release" });
    expect(publish?.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(publish).not.toHaveProperty("concurrency");
    expect(publish?.["timeout-minutes"]).toBe(15);
    const ids = steps("publish").map((s) => s.id);
    expect(ids.indexOf("npm-publish")).toBeLessThan(ids.indexOf("latest"));
    expect(stepById("publish", "npm-publish").run).toContain(
      'npm publish "$TARBALL" --access public --provenance --tag "$DIST_TAG"',
    );
    const latest = stepById("publish", "latest");
    expect(latest.if).toBe("needs.prepare.outputs.prerelease == 'true'");
    expect(latest["continue-on-error"]).toBe(true);
    expect(latest.run).toContain(`${SCRIPT} decide --version "$VERSION"`);
    expect(JSON.stringify(latest)).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
    // The one dist-tag write, with a pinned npm that supports OIDC for `npm dist-tag`.
    const pinned =
      /npx --yes npm@(\d+\.\d+\.\d+) dist-tag add "@hapsu\/cli@\$\{VERSION\}" latest/.exec(
        latest.run ?? "",
      );
    expect(npmSupportsOidcDistTag(pinned?.[1] ?? "")).toBe(true);
    expect(releaseRaw.match(/dist-tag add/g)).toHaveLength(1);
    expect(stepById("publish", "dist-tags").if).toBe("always()");
  });

  it("the GitHub Release states the dist-tags the publish job recorded", () => {
    const notes = steps("github-release")
      .map((s) => s.run ?? "")
      .join("\n");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable in the workflow
    expect(notes).toContain("(dist-tags moved: ${NPM_DIST_TAGS})");
  });
});

describe("publish summary never claims a move that did not happen", () => {
  const script = stepById("publish", "dist-tags").run ?? "";
  const run = (env: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hapsu-summary-"));
    const output = path.join(dir, "out");
    const summary = path.join(dir, "summary");
    writeFileSync(output, "");
    writeFileSync(summary, "");
    const res = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        // GitHub sets every `env:` key, empty when the value is missing.
        PRERELEASE: "true",
        PUBLISH_OUTCOME: "success",
        LATEST_OUTCOME: "",
        LATEST_MOVED: "",
        LATEST_REASON: "",
        ...env,
      },
    });
    expect(res.status).toBe(0);
    return readFileSync(output, "utf8")
      .replace(/^text=/, "")
      .trim();
  };

  it.each([
    ["stable published", { PRERELEASE: "false" }, "`latest`"],
    [
      "prerelease, latest moved",
      { LATEST_OUTCOME: "success", LATEST_MOVED: "true" },
      "`next`, `latest`",
    ],
    [
      "prerelease, latest left by the rule",
      {
        LATEST_OUTCOME: "success",
        LATEST_MOVED: "false",
        LATEST_REASON: "stable `0.1.0` is on npm",
      },
      "`next` (`latest` left as it is: stable `0.1.0` is on npm)",
    ],
    [
      "prerelease, moving latest failed",
      { LATEST_OUTCOME: "failure" },
      "`next` (moving `latest` failed, so it is not claimed; see runbook section 2.4)",
    ],
    ["prerelease, publish failed", { PUBLISH_OUTCOME: "failure" }, "none (npm publish failure)"],
    ["prerelease, publish never ran", { PUBLISH_OUTCOME: "skipped" }, "none (npm publish skipped)"],
    [
      "stable, publish never ran",
      { PRERELEASE: "false", PUBLISH_OUTCOME: "" },
      "none (npm publish did not run)",
    ],
  ])("%s", (_case, env, text) => {
    expect(run(env)).toBe(text);
  });
});
