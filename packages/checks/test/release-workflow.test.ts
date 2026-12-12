import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { PROMOTION_NODE_VERSION } from "../src/release-dist-tags.ts";
import { repoRoot } from "./repo.ts";

// npm dist-tags in .github/workflows/release.yml (#256, docs/release-runbook.md §2.4).

interface Step {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, string>;
  readonly "continue-on-error"?: boolean;
  readonly "timeout-minutes"?: number;
}
interface Job {
  readonly if?: string;
  readonly needs?: string[];
  readonly environment?: unknown;
  readonly permissions?: unknown;
  readonly concurrency?: { group: string; "cancel-in-progress": boolean };
  readonly "timeout-minutes"?: number;
  readonly outputs?: Record<string, string>;
  readonly steps: Step[];
}

const releaseRaw = readFileSync(path.join(repoRoot, ".github/workflows/release.yml"), "utf8");
const release = parse(releaseRaw) as { env: Record<string, string>; jobs: Record<string, Job> };
const SCRIPT = "node --experimental-strip-types packages/checks/src/release-dist-tags.ts";
const job = (name: string): Job => {
  const found = release.jobs[name];
  if (!found) throw new Error(`release.yml has no job ${name}`);
  return found;
};
const stepIndex = (j: Job, pred: (s: Step) => boolean): number => {
  const idx = j.steps.findIndex(pred);
  expect(idx).toBeGreaterThanOrEqual(0);
  return idx;
};
const isPinnedNode = (s: Step) =>
  s.uses?.startsWith("actions/setup-node@") === true &&
  // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow expression
  s.with?.["node-version"] === "${{ env.PROMOTION_NODE_VERSION }}";

describe("release.yml npm dist-tag wiring", () => {
  it("pins the promotion Node in one place, matching the script", () => {
    expect(release.env.PROMOTION_NODE_VERSION).toBe(PROMOTION_NODE_VERSION);
  });

  it("prepare decides from the registry (dry run included) and checks the pinned npm", () => {
    const prepare = job("prepare");
    const tags = prepare.steps[stepIndex(prepare, (s) => s.id === "tags")];
    expect(tags?.run).toBe(`${SCRIPT} plan --version "$VERSION"`);
    expect(tags).not.toHaveProperty("if");
    const tagsIdx = stepIndex(prepare, (s) => s.id === "tags");
    const pinIdx = stepIndex(prepare, isPinnedNode);
    const checkIdx = stepIndex(prepare, (s) => s.run === `${SCRIPT} check-npm`);
    expect(tagsIdx).toBeLessThan(pinIdx);
    expect(pinIdx).toBeLessThan(checkIdx);
    for (const idx of [pinIdx, checkIdx]) {
      expect(prepare.steps[idx]?.if).toBe("steps.tags.outputs.move_latest == 'true'");
    }
    // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow expression
    expect(prepare.outputs?.move_latest).toBe("${{ steps.tags.outputs.move_latest }}");
  });

  it("has no manual switch or fixture data", () => {
    expect(releaseRaw).not.toContain("--registry-json");
    expect(releaseRaw).not.toMatch(/inputs\.|vars\.[A-Z_]*(LATEST|DIST_TAG|PROMOT)/);
  });

  it("writes to the registry only in the release-gated publish job, never on dispatch", () => {
    for (const name of ["publish", "github-release"]) {
      expect(job(name).if).toBe("needs.prepare.outputs.publish == 'true'");
    }
    const publish = job("publish");
    expect(publish.environment).toEqual({ name: "release" });
    expect(publish.permissions).toEqual({ contents: "read", "id-token": "write" });
    // The only dist-tag write is the script's `npm dist-tag add`; the workflow itself has none.
    expect(releaseRaw).not.toMatch(/^\s*npm dist-tag/m);
    for (const [name, j] of Object.entries(release.jobs)) {
      if (name === "publish") continue;
      expect(JSON.stringify(j), name).not.toContain("release-dist-tags.ts promote");
    }
  });

  it("serialises every publish of the package across tags", () => {
    const { concurrency } = job("publish");
    expect(concurrency).toEqual({ group: "release-npm-hapsu-cli", "cancel-in-progress": false });
    expect(concurrency?.group).not.toContain("github.ref");
  });

  it("checks npm before anything is pushed, and promotes with the pinned npm after publishing", () => {
    const publish = job("publish");
    const firstPin = stepIndex(publish, isPinnedNode);
    const check = stepIndex(publish, (s) => s.run === `${SCRIPT} check-npm`);
    const login = stepIndex(publish, (s) => s.uses?.startsWith("docker/login-action@") === true);
    const push = stepIndex(publish, (s) => s.id === "push");
    const nvmrc = stepIndex(publish, (s) => s.with?.["node-version-file"] === ".nvmrc");
    const npmPublish = stepIndex(publish, (s) => s.run?.includes("npm publish ") === true);
    const latest = stepIndex(publish, (s) => s.id === "latest");
    const secondPin = publish.steps.findIndex((s, i) => i > nvmrc && isPinnedNode(s));
    expect(firstPin).toBeLessThan(check);
    expect(check).toBeLessThan(login);
    expect(check).toBeLessThan(push);
    expect(npmPublish).toBeLessThan(latest);
    expect(secondPin).toBeGreaterThan(npmPublish);
    expect(secondPin).toBeLessThan(latest);
    for (const idx of [firstPin, check, secondPin, latest]) {
      expect(publish.steps[idx]?.if).toBe("needs.prepare.outputs.move_latest == 'true'");
    }
    // The stable publish command is unchanged.
    expect(publish.steps[npmPublish]?.run).toContain(
      'npm publish "$TARBALL" --access public --provenance --tag "$DIST_TAG"',
    );
  });

  it("bounds the latest step inside the job budget and leaves time to report", () => {
    const publish = job("publish");
    const latest = publish.steps[stepIndex(publish, (s) => s.id === "latest")];
    const match = /promote --version "\$VERSION" --deadline-seconds (\d+)$/.exec(latest?.run ?? "");
    expect(latest?.run?.startsWith(SCRIPT)).toBe(true);
    const deadline = Number(match?.[1]);
    const stepMinutes = latest?.["timeout-minutes"] ?? Infinity;
    // Deadline + one bounded add (90 s) + final read (2 x 30 s) fits in the step timeout.
    expect(deadline + 90 + 60).toBeLessThan(stepMinutes * 60);
    // Docker push and publish took under 2 minutes on rc.2; reserve 10 more for the rest.
    expect(stepMinutes + 10).toBeLessThanOrEqual(publish["timeout-minutes"] ?? 0);
    expect(latest?.["continue-on-error"]).toBe(true);
    expect(JSON.stringify(latest)).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
    const record = publish.steps[stepIndex(publish, (s) => s.id === "dist-tags")];
    expect(record?.if).toBe("always()");
  });
});

// Executable checks of the reporting and release shell bodies with a stand-in `gh`.
function runScript(script: string, env: Record<string, string>, ghReleaseExists = false) {
  const dir = mkdtempSync(path.join(tmpdir(), "hapsu-release-wf-"));
  const bin = path.join(dir, "bin");
  spawnSync("mkdir", ["-p", bin]);
  const ghLog = path.join(dir, "gh.log");
  writeFileSync(
    path.join(bin, "gh"),
    `#!/usr/bin/env bash\necho "$*" >> "${ghLog}"\nif [ "$1 $2" = "release view" ]; then exit ${ghReleaseExists ? 0 : 1}; fi\nexit 0\n`,
  );
  chmodSync(path.join(bin, "gh"), 0o755);
  const output = path.join(dir, "out");
  const summary = path.join(dir, "summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const res = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  const outputs = Object.fromEntries(
    readFileSync(output, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  const notesFile = path.join(dir, "release-notes.md");
  return {
    status: res.status,
    stderr: res.stderr,
    stdout: res.stdout,
    outputs,
    gh: existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "",
    notes: existsSync(notesFile) ? readFileSync(notesFile, "utf8") : "",
  };
}

describe("publish: which npm dist-tags moved", () => {
  const publish = job("publish");
  const script = publish.steps[stepIndex(publish, (s) => s.id === "dist-tags")]?.run ?? "";
  // GitHub sets every `env:` key, empty when the step output is missing.
  const base = {
    VERSION: "0.1.0-rc.3",
    DIST_TAG: "next",
    MOVE_LATEST: "true",
    REASON: "r",
    LATEST_STATUS: "",
    LATEST_PHASE: "",
    LATEST_NOTE: "",
    LATEST_FAILED: "",
  };

  it.each([
    [
      "stable (not planned)",
      { VERSION: "0.1.0", DIST_TAG: "latest", MOVE_LATEST: "false" },
      "latest",
      "not-planned",
      "false",
    ],
    [
      "confirmed move",
      {
        LATEST_STATUS: "moved",
        LATEST_PHASE: "confirmed",
        LATEST_NOTE: "n",
        LATEST_FAILED: "false",
      },
      "next latest",
      "moved",
      "false",
    ],
    [
      "already set: not a move",
      {
        LATEST_STATUS: "already",
        LATEST_PHASE: "confirmed",
        LATEST_NOTE: "n",
        LATEST_FAILED: "false",
      },
      "next",
      "already",
      "false",
    ],
    [
      "policy stop (GA appeared)",
      {
        LATEST_STATUS: "not-moved",
        LATEST_PHASE: "eligibility",
        LATEST_NOTE: "n",
        LATEST_FAILED: "false",
      },
      "next",
      "not-moved",
      "false",
    ],
    [
      "permission error",
      {
        LATEST_STATUS: "not-moved",
        LATEST_PHASE: "permission",
        LATEST_NOTE: "E403",
        LATEST_FAILED: "true",
      },
      "next",
      "not-moved",
      "true",
    ],
    [
      "unknown after a lost final read",
      {
        LATEST_STATUS: "unknown",
        LATEST_PHASE: "add-error",
        LATEST_NOTE: "n",
        LATEST_FAILED: "true",
      },
      "next",
      "unknown",
      "true",
    ],
    ["step crashed or timed out", {}, "next", "unknown", "true"],
  ])("%s", (_case, env, moved, status, failed) => {
    const res = runScript(script, { ...base, ...env });
    expect(res.status).toBe(0);
    expect(res.outputs).toMatchObject({ moved, latest_status: status, latest_failed: failed });
  });
});

describe("github-release: idempotent, states the dist-tags, fails on a failed promotion", () => {
  const gr = job("github-release");
  const script = gr.steps.find((s) => s.name === "Create GitHub Release")?.run ?? "";
  const env = {
    TAG: "v0.1.0-rc.3",
    VERSION: "0.1.0-rc.3",
    PRERELEASE: "true",
    NPM_DIST_TAGS: "next latest",
    LATEST_STATUS: "moved",
    LATEST_FAILED: "false",
    DIST_TAGS_NOTE: "confirmed: latest now points at 0.1.0-rc.3",
    JOBS_IMAGE: "docker.io/example/hapsu-jobs:0.1.0-rc.3",
    DIGEST: "sha256:abc",
  };

  it("creates the release with the moved dist-tags", () => {
    const res = runScript(script, env);
    expect(res.status).toBe(0);
    expect(res.gh).toContain("release create v0.1.0-rc.3");
    expect(res.notes).toContain(
      "npm dist-tags moved to `0.1.0-rc.3` by this release:** `next`, `latest`",
    );
  });

  it("leaves an existing release and its notes alone on a re-run", () => {
    const res = runScript(script, env, true);
    expect(res.status).toBe(0);
    expect(res.gh).not.toContain("release create");
    expect(res.gh).not.toContain("release edit");
  });

  it.each([
    ["failed", "true"],
    ["no result", ""],
  ])("fails the run after the release when the promotion %s", (_case, failed) => {
    const res = runScript(script, {
      ...env,
      NPM_DIST_TAGS: "next",
      LATEST_STATUS: "unknown",
      LATEST_FAILED: failed,
    });
    expect(res.status).toBe(1);
    expect(res.gh).toContain("release create");
    expect(res.stdout).toContain("::error::npm latest for @hapsu/cli@0.1.0-rc.3: unknown");
  });
});
