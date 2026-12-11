/**
 * Starting Wrangler on native Windows (#220). `npx` and `node_modules/.bin/wrangler` are batch
 * and shell shims there, which `spawn` cannot start without a shell, so the CLI runs their
 * JavaScript entry with Node. The Windows layouts are built in a temporary directory.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPS, TABLES } from "../src/cf/naming.ts";
import { packageSource, repoSource, resolveSource } from "../src/cf/source.ts";
import { npxCommand, type SpawnHost, spawnWrangler } from "../src/cf/wrangler.ts";
import { UsageError } from "../src/io.ts";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const REPO = resolve(import.meta.dirname, "../../..");
const CREDS = { token: "test-token", accountId: "a".repeat(32) };
const ARGS = ["--yes", "wrangler@4.1.2"];
// Prints what the child received, so a test sees the argv after the real spawn.
const ECHO = "console.log(JSON.stringify(process.argv.slice(1)));";

let temp: string;
beforeEach(() => {
  // The space stands for `C:\Program Files\nodejs`.
  temp = mkdtempSync(join(tmpdir(), "hapsu windows-"));
  vi.mocked(spawn).mockClear();
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

function file(path: string, text = ""): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** `<dir>/npx.cmd` with npm under `<dir>/node_modules`; returns its npx-cli.js. */
function npmIn(dir: string): string {
  file(join(dir, "npx.cmd"));
  file(join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
  return file(join(dir, "node_modules", "npm", "bin", "npx-cli.js"), ECHO);
}

function windows(env: Record<string, string | undefined> = {}, nodeDir = "node"): SpawnHost {
  return { platform: "win32", execPath: join(temp, nodeDir, "node.exe"), env };
}

/** The smallest release directory that packageSource accepts. */
function release(): string {
  const dist = join(temp, "dist");
  file(
    join(dist, "package-manifest.json"),
    JSON.stringify({ wranglerVersion: "4.1.2", jobsImage: "docker.io/example/jobs:1.0.0" }),
  );
  for (const t of TABLES)
    file(join(dist, "streams", `${t}.schema.json`), JSON.stringify({ fields: [{ name: "id" }] }));
  for (const app of APPS) {
    const config = { no_bundle: true, main: "main.js", containers: [{}] };
    file(join(dist, "workers", app, "wrangler.jsonc"), JSON.stringify(config));
    file(join(dist, "workers", app, "main.js"), "export default {}");
  }
  return dist;
}

/** The files that make a directory a Hapsu checkout, with both Wrangler entries on request. */
function checkout(installed: boolean): string {
  const root = join(temp, "checkout");
  for (const app of APPS) file(join(root, "apps", app, "wrangler.jsonc"), "{}");
  file(join(root, "packages/schema/streams/events.schema.json"), "{}");
  if (installed) {
    file(join(root, "node_modules/.bin/wrangler"));
    file(join(root, "node_modules/.bin/wrangler.cmd"));
    file(join(root, "node_modules/wrangler/bin/wrangler.js"), ECHO);
  }
  return root;
}

describe("npx on Windows", () => {
  it("prefers the npm that started the CLI (npm_execpath)", () => {
    npmIn(join(temp, "node"));
    const npx = npmIn(join(temp, "other"));
    const host = windows({ npm_execpath: join(dirname(npx), "npm-cli.js") });
    expect(npxCommand(ARGS, host)).toEqual([host.execPath, npx, ...ARGS]);
  });

  it("falls back to the npm next to node.exe when npm_execpath is another package manager", () => {
    const npx = npmIn(join(temp, "node"));
    const pnpm = file(join(temp, "pnpm", "bin", "pnpm.cjs"));
    for (const env of [{}, { npm_execpath: "" }, { npm_execpath: pnpm }]) {
      const host = windows(env);
      expect(npxCommand(ARGS, host)).toEqual([host.execPath, npx, ...ARGS]);
    }
  });

  it.each(["PATH", "Path"])("falls back to npx.cmd on %s", (key) => {
    const npx = npmIn(join(temp, "with npm"));
    // Has npm's files but no npx.cmd, and an npx.cmd without npm's files: both are passed over.
    file(join(temp, "no-shim", "node_modules", "npm", "bin", "npx-cli.js"));
    file(join(temp, "no-npm", "npx.cmd"));
    const path = ["", join(temp, "no-shim"), join(temp, "no-npm"), `"${join(temp, "with npm")}"`];
    const host = windows({ [key]: path.join(delimiter) });
    expect(npxCommand(ARGS, host)).toEqual([host.execPath, npx, ...ARGS]);
  });

  it("never resolves through a relative npm_execpath or PATH entry", () => {
    const npx = npmIn(join(temp, "planted"));
    const here = relative(process.cwd(), join(temp, "planted"));
    const host = windows({
      npm_execpath: relative(process.cwd(), join(dirname(npx), "npm-cli.js")),
      PATH: here,
    });
    expect(() => npxCommand(ARGS, host)).toThrow(UsageError);
  });

  it("says what is missing and what to do when npm cannot be found", () => {
    const host = windows({ PATH: temp });
    for (const attempt of [
      () => npxCommand(ARGS, host),
      () => resolveSource(undefined, {}, temp, "package", release(), host),
    ]) {
      expect(attempt).toThrow(UsageError);
      expect(attempt).toThrow(
        /^Cannot find npm's npx-cli\.js.*on Windows.*Install Node\.js with npm.*npx --version/,
      );
      // The release is fine, so the message must not ask for a reinstall.
      expect(attempt).not.toThrow(/Reinstall the package/);
    }
  });

  it.each(["darwin", "linux"] as const)("keeps plain npx on %s, without looking for npm", (p) => {
    expect(npxCommand(ARGS, { platform: p, execPath: "/none/node", env: {} })).toEqual([
      "npx",
      ...ARGS,
    ]);
  });
});

describe("deploy sources on Windows", () => {
  it("the published CLI runs the pinned Wrangler through npx-cli.js", () => {
    const npx = npmIn(join(temp, "node"));
    const dist = release();
    const host = windows();
    const expected = [host.execPath, npx, "--yes", "wrangler@4.1.2"];
    expect(packageSource(dist, undefined, host).wranglerCommand).toEqual(expected);
    expect(resolveSource(undefined, {}, temp, undefined, dist, host).wranglerCommand).toEqual(
      expected,
    );
    expect(packageSource(dist, undefined, { platform: "linux" }).wranglerCommand).toEqual([
      "npx",
      "--yes",
      "wrangler@4.1.2",
    ]);
  });

  it("a checkout runs Wrangler's JavaScript entry, not the .bin shim", () => {
    const root = checkout(true);
    const host = windows();
    const expected = [host.execPath, join(root, "node_modules/wrangler/bin/wrangler.js")];
    expect(repoSource(root, host).wranglerCommand).toEqual(expected);
    for (const source of [
      resolveSource(root, {}, temp, undefined, undefined, host),
      resolveSource(undefined, {}, join(root, "apps"), undefined, undefined, host),
    ])
      expect(source.wranglerCommand).toEqual(expected);
    expect(repoSource(root, { platform: "linux" }).wranglerCommand).toEqual([
      join(root, "node_modules/.bin/wrangler"),
    ]);
  });

  it("the entry used on Windows is the bin of the installed Wrangler", () => {
    const [, entry] = repoSource(REPO, { platform: "win32" }).wranglerCommand;
    const dir = join(REPO, "node_modules/wrangler");
    const { bin } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    expect(entry).toBe(join(dir, bin.wrangler));
  });

  it.each(["win32", "linux"] as const)("a checkout without dependencies says so on %s", (p) => {
    const root = checkout(false);
    expect(() => repoSource(root, { platform: p })).toThrow(/not found: run `pnpm install`/);
  });
});

describe("spawnWrangler with a Windows command", () => {
  it("passes every argument literally and never uses a shell", async () => {
    const npx = npmIn(join(temp, "node"));
    const command = npxCommand(ARGS, {
      platform: "win32",
      execPath: process.execPath,
      env: { npm_execpath: join(dirname(npx), "npm-cli.js") },
    });
    const runner = spawnWrangler(command, CREDS, { PATH: process.env.PATH });
    const hostile = ["deploy", "--name", "a b", "x & echo pwned", "%PATH%", '"q"', "$(id)", "^|>"];
    const res = await runner.run(hostile);
    expect(res.code, res.output).toBe(0);
    expect(JSON.parse(res.output).slice(1)).toEqual([...ARGS, ...hostile]);

    expect(spawn).toHaveBeenCalledTimes(1);
    const [bin, args, options] = vi.mocked(spawn).mock.calls[0] as unknown as [
      string,
      string[],
      Parameters<typeof spawn>[2],
    ];
    expect([bin, ...args]).toEqual([process.execPath, npx, ...ARGS, ...hostile]);
    expect(options.shell).toBeUndefined();
  });

  it("still stops a Wrangler that exceeds its timeout", async () => {
    const script = file(join(temp, "npx-cli.js"), "setInterval(() => {}, 1000);");
    const runner = spawnWrangler([process.execPath, script], CREDS, {});
    expect(await runner.run([], { timeoutMs: 200 })).toMatchObject({ timedOut: true });
    const child = vi.mocked(spawn).mock.results[0]?.value as ChildProcess;
    expect(child.killed).toBe(true);
  });

  it("shows the command an operator would type", () => {
    const shown = (command: string[]) => spawnWrangler(command, CREDS, {}).display;
    const node = join(temp, "node.exe");
    expect(shown([node, join(temp, "npx-cli.js"), ...ARGS])).toBe("npx --yes wrangler@4.1.2");
    expect(shown([node, join(temp, "wrangler.js")])).toBe("wrangler");
    expect(shown(["npx", ...ARGS])).toBe("npx --yes wrangler@4.1.2");
    expect(shown(["/repo/node_modules/.bin/wrangler"])).toBe("/repo/node_modules/.bin/wrangler");
  });
});

it("no CLI source starts a process through a shell or a Windows batch shim", () => {
  const src = resolve(import.meta.dirname, "../src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) =>
    f.endsWith(".ts"),
  );
  expect(files.length).toBeGreaterThan(10);
  for (const f of files) {
    const text = readFileSync(join(src, f), "utf8");
    expect(text, f).not.toMatch(/\bshell:\s*(?!false)/);
    expect(text, f).not.toMatch(
      /\b(?:spawn|execFile)(?:Sync)?\(\s*["'`](?:npx|npm|pnpm|yarn|wrangler)\b/,
    );
  }
});
