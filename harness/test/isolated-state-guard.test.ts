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
});
