import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { run } from "./helpers.ts";

describe("hapsu (top level)", () => {
  it("--help lists the commands", async () => {
    const res = await run(["--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("queue-delete-user");
    expect(res.stdout).toContain("tool ");
  });

  it("no arguments prints help to stderr and exits 2", async () => {
    const res = await run([]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Usage:");
  });

  it("--version prints the package version", async () => {
    expect((await run(["--version"])).stdout).toBe(`${pkg.version}\n`);
    expect((await run(["-v"])).stdout).toBe(`${pkg.version}\n`);
  });

  it.each([
    [["help", "queue-delete-user"], "hapsu queue-delete-user <user-id> --project"],
    [["queue-delete-user", "--help"], "hapsu queue-delete-user --cancel"],
    [["help", "tool"], "hapsu tool call <tool>"],
    [["tool", "--help"], "hapsu tool list"],
  ])("per-command help: %j", async (argv, text) => {
    const res = await run(argv);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(text);
  });

  it("unknown commands and options are usage errors", async () => {
    expect((await run(["frobnicate"])).code).toBe(2);
    expect((await run(["toString"])).code).toBe(2);
    const res = await run(["queue-delete-user", "--token", "x"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--token");
  });
});

describe("published bundle", () => {
  const dir = fileURLToPath(new URL("..", import.meta.url));
  execFileSync(process.execPath, ["build.mjs"], { cwd: dir });
  const bundle = readFileSync(new URL("../dist/hapsu.js", import.meta.url), "utf8");

  it("imports only Node built-ins and the declared dependencies", () => {
    // esbuild's ESM output puts every static import at the start of a line.
    const specifiers = new Set(
      [...bundle.matchAll(/^import\s+(?:[^"';]+\s+from\s+)?"([^"]+)";$/gm)].map(
        (m) => m[1] as string,
      ),
    );
    expect(specifiers.size).toBeGreaterThan(0);
    expect(bundle).not.toMatch(/\bimport\(\s*["'`]/);
    expect(bundle).not.toMatch(/\brequire\(\s*["'`]/);
    const allowed = new Set(Object.keys(pkg.dependencies));
    const bad = [...specifiers].filter((s) => !s.startsWith("node:") && !allowed.has(s));
    expect(bad).toEqual([]);
    expect(bundle).not.toContain("workspace:");
    expect(bundle.startsWith("#!/usr/bin/env node\n")).toBe(true);
  });

  it("runs under node and prints the version", () => {
    const res = spawnSync(process.execPath, ["dist/hapsu.js", "--version"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe(`${pkg.version}\n`);
  });

  it("package.json publishes only dist, README.md, and LICENSE with the bin", () => {
    expect(pkg.name).toBe("hapsu");
    expect(pkg.bin).toEqual({ hapsu: "dist/hapsu.js" });
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE"]);
    expect(Object.keys(pkg.dependencies).some((d) => d.startsWith("@hapsu/"))).toBe(false);
  });
});
