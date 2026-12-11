import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { deployWorker } from "../src/cf/deploy.ts";
import type { DeploySource } from "../src/cf/source.ts";
import type { WranglerRunner } from "../src/cf/wrangler.ts";
import { fakeIo } from "./helpers.ts";

const source = { appDir: () => process.cwd() } as unknown as DeploySource;
const secrets = { HAPSU_CATALOG_TOKEN: "FAKE-R2-ADMIN-TOKEN" };

/** The `exit` listeners added since `before`. */
function added(before: readonly unknown[]) {
  return process.rawListeners("exit").filter((l) => !before.includes(l)) as (() => void)[];
}

describe("deployWorker temporary secrets (SEC-3)", () => {
  it("removes the secrets file when the process exits during the deploy", async () => {
    const before = process.rawListeners("exit");
    let checked = false;
    const wrangler: WranglerRunner = {
      display: "wrangler",
      run: async (args) => {
        const path = args[args.indexOf("--secrets-file") + 1] as string;
        expect(readFileSync(path, "utf8")).toContain("FAKE-R2-ADMIN-TOKEN");
        const listeners = added(before);
        expect(listeners).toHaveLength(1);
        // What process.exit() runs: exit listeners, synchronously, and no pending `finally`.
        listeners[0]?.();
        expect(existsSync(path)).toBe(false);
        expect(existsSync(dirname(path))).toBe(false);
        checked = true;
        return { code: 0, output: "" };
      },
    };
    await deployWorker(wrangler, source, "jobs", {}, fakeIo().io, secrets);
    expect(checked).toBe(true);
    expect(added(before)).toEqual([]);
  });

  it.each([0, 1])("leaves no exit listener or file behind when Wrangler exits %i", async (code) => {
    const before = process.rawListeners("exit");
    let path = "";
    const wrangler: WranglerRunner = {
      display: "wrangler",
      run: async (args) => {
        path = args[args.indexOf("--secrets-file") + 1] as string;
        return { code, output: "boom" };
      },
    };
    const done = deployWorker(wrangler, source, "jobs", {}, fakeIo().io, secrets);
    if (code === 0) await done;
    else await expect(done).rejects.toThrow("wrangler deploy exited 1");
    expect(path).not.toBe("");
    expect(existsSync(path)).toBe(false);
    expect(added(before)).toEqual([]);
  });
});
