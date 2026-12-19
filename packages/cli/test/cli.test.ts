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
    expect(res.stdout).toContain("init ");
    expect(res.stdout).toContain("upgrade ");
    expect(res.stdout).toContain("status ");
    expect(res.stdout).toContain("webhook ");
    expect(res.stdout).toContain("keys ");
    expect(res.stdout).toContain("teardown ");
    expect(res.stdout).toContain("queue-delete-user");
    expect(res.stdout).toContain("tool ");
    expect(res.stdout).toContain("domains ");
    expect(res.stdout).toContain("cf-access ");
    expect(res.stdout).toContain("Cloudflare Access (cf-access enable)");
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
    [["help", "auth"], "hapsu auth login"],
    [["auth", "--help"], "OS keychain"],
    [["help", "init"], "hapsu init [--name <instance>"],
    [["init", "--help"], "The ingest Worker never receives a token"],
    [["help", "upgrade"], "hapsu upgrade [--name <instance>]"],
    [["upgrade", "--help"], "--only <app>"],
    [["help", "keys"], "hapsu keys migrate [--name <instance>]"],
    [["keys", "--help"], "anyone with Workers read access"],
    [["help", "status"], "hapsu status [--name <instance>]"],
    [["status", "--help"], "--hours <n>"],
    [["help", "webhook"], "hapsu webhook add <source>"],
    [["webhook", "--help"], "INGEST_WEBHOOK_<SOURCE>"],
    [["help", "teardown"], "hapsu teardown [--name <instance>]"],
    [["teardown", "--help"], "cannot be undone"],
    [["help", "queue-delete-user"], "hapsu queue-delete-user add <user-id> --project"],
    [["queue-delete-user", "--help"], "hapsu queue-delete-user cancel <request-id>"],
    [["help", "tool"], "hapsu tool call <tool>"],
    [["tool", "--help"], "hapsu tool list"],
    [["help", "domains"], "hapsu domains add [--name <instance>] [--ingest <host>] [--mcp <host>]"],
    [["domains", "--help"], "--keep-workers-dev"],
    [["help", "cf-access"], "hapsu cf-access enable [--name <instance>] [--allow <rules>]"],
    [["cf-access", "--help"], "Self-hosted Cloudflare Access"],
  ])("per-command help: %j", async (argv, text) => {
    const res = await run(argv);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(text);
  });

  it("unknown commands and options are usage errors", async () => {
    expect((await run(["frobnicate"])).code).toBe(2);
    expect((await run(["toString"])).code).toBe(2);
    expect((await run(["help", "toString"])).code).toBe(2);
    const res = await run(["queue-delete-user", "--token", "x"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--token");
  });

  it.each([
    [["cf"]],
    [["cf", "init"]],
    [["cf", "--help"]],
    [["cf", "init", "--help"]],
    [["help", "cf"]],
  ])("rejects removed cf command group: %j", async (argv) => {
    const res = await run(argv);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('unknown command "cf"');
  });

  it.each(["init", "upgrade", "status", "webhook", "keys", "teardown"] as const)(
    "%s help prints usage on stdout and exits 0",
    async (cmd) => {
      const res = await run([cmd, "help"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`hapsu ${cmd}`);
    },
  );

  it("rejects extra positional arguments on init", async () => {
    const res = await run(["init", "foo"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('unexpected argument "foo"');
  });

  it.each([
    [["upgrade"], "hapsu upgrade requires an explicit --name <instance>"],
    [["teardown"], "hapsu teardown requires an explicit --name <instance>"],
    [["webhook", "add", "revenuecat"], "hapsu webhook add requires an explicit --name <instance>"],
  ])("requires --name in non-interactive mode for %j", async (argv, expected) => {
    const res = await run(argv);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(expected);
  });

  it("checks deploy token before auto-discovering instance on status without --name", async () => {
    const res = await run(["status"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("missing deploy token");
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
    const allowed = new Set([
      ...Object.keys(pkg.dependencies),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]);
    expect(pkg.optionalDependencies?.["@napi-rs/keyring"]).toBe("2.1.2");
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
    expect(pkg.name).toBe("@hapsu/cli");
    expect(pkg.homepage).toBe("https://kmsbernard.github.io/hapsu/");
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.bin).toEqual({ hapsu: "dist/hapsu.js" });
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE"]);
    expect(Object.keys(pkg.dependencies).some((d) => d.startsWith("@hapsu/"))).toBe(false);
  });
});
