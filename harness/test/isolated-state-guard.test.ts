import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectStateDir, resolveHarnessStateDir } from "../cli/state-dir.ts";

// #355: the harness test setup (test/setup-isolated-state.ts) must keep every test away from
// the real harness state, whatever HOME or XDG_STATE_HOME holds on the machine.
describe("harness test suite state isolation", () => {
  const saved = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  let fakeHome: string | undefined;

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (fakeHome) fs.rmSync(fakeHome, { recursive: true, force: true });
    fakeHome = undefined;
  });

  it("resolves to the isolated empty directory, not a populated default location", () => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-fake-home-"));
    const realDefault = path.join(fakeHome, ".local", "state", "hapsu-harness");
    fs.mkdirSync(realDefault, { recursive: true });
    fs.writeFileSync(
      path.join(realDefault, "projects.json"),
      JSON.stringify({
        version: 1,
        projects: [
          {
            service: "mixpanel",
            role: "seeded",
            host: "https://api.mixpanel.com",
            project_id: "1",
            note: "fake",
          },
        ],
      }),
    );
    process.env.HOME = fakeHome;
    delete process.env.XDG_STATE_HOME;
    // Without the guard, the default location under this HOME is what would be read.
    expect(path.join(os.homedir(), ".local", "state", "hapsu-harness")).toBe(realDefault);

    const resolved = resolveHarnessStateDir();
    expect(resolved).not.toBe(realDefault);
    expect(resolved.startsWith(path.resolve(os.tmpdir()))).toBe(true);
    expect(fs.readdirSync(resolved)).toEqual([]);

    const { state } = inspectStateDir();
    expect(state.stateDir).toBe(resolved);
    expect(state.projects).toBeNull();
    expect(state.credentialsFilePresent).toBe(false);
  });

  it("clears exported vendor credentials, so they never reach a fixture or the test output", () => {
    // Synthetic values only. Run a fixture-based test file in a child Vitest whose shell exports
    // credentials that differ from the fixture's: it must pass and never print them.
    const sentinel = "SYNTHETIC-EXPORTED-SENTINEL-355";
    const harnessDir = path.resolve(import.meta.dirname, "..");
    const res = spawnSync(
      process.execPath,
      [
        path.join(harnessDir, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "test/mixpanel-import-spec.test.ts",
      ],
      {
        cwd: harnessDir,
        encoding: "utf8",
        env: {
          ...process.env,
          HAPSU_VITEST_REPORT_DIR: "",
          HAPSU_HARNESS_MIXPANEL_SEEDED_TOKEN: `${sentinel}-token`,
          HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_USER: `${sentinel}-user`,
          HAPSU_HARNESS_MIXPANEL_SEEDED_SERVICE_SECRET: `${sentinel}-secret`,
        },
      },
    );
    const output = `${res.stdout}${res.stderr}`;
    expect(output).not.toContain(sentinel);
    expect(res.status, "child Vitest run of mixpanel-import-spec.test.ts failed").toBe(0);
  }, 60_000);
});
