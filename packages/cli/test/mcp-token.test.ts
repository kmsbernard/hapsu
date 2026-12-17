// `hapsu mcp-token rotate` (issue #328): replaces MCP_AUTH_TOKENS on <instance>-mcp with one new
// token, checks it with an authenticated tools/list, and prints it once and nowhere else.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { instanceNames } from "../src/cf/naming.ts";
import type { CfDeps } from "../src/io.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  S3,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";
import { type FakeIoOptions, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const NAME = "hapsu-m328abc1";
const N = instanceNames(NAME);

/** Runs the CLI; `seed` changes the random bytes so a rotated token differs from init's. */
function cf(fake: FakeCloudflare, argv: string[], options: FakeIoOptions = {}, seed = 0) {
  let counter = seed;
  const deps: CfDeps = {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
  };
  return run(argv, {
    fetch: fake.fetch,
    ...options,
    env: {
      CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      HAPSU_DATA_TOKEN: DATA_TOKEN,
      HAPSU_SQL_TOKEN: SQL_TOKEN,
      ...options.env,
    },
    cf: deps,
  });
}

const rotate = (fake: FakeCloudflare, argv: string[], options: FakeIoOptions = {}) =>
  cf(fake, ["mcp-token", "rotate", ...argv], options, 1000);

async function instance() {
  const fake = new FakeCloudflare();
  expect((await cf(fake, ["init", "--name", NAME])).code).toBe(0);
  fake.calls.length = 0;
  fake.settingsPatches.length = 0;
  fake.workerRequests.length = 0;
  return fake;
}

const mcpWorker = (fake: FakeCloudflare) => {
  const w = fake.workers.get(N.worker.mcp);
  if (!w) throw new Error("no mcp Worker");
  return w;
};
const tokenOf = (fake: FakeCloudflare) => mcpWorker(fake).secrets.MCP_AUTH_TOKENS as string;
const mcpUrl = (fake: FakeCloudflare) =>
  `https://${N.worker.mcp}.${fake.subdomain}.workers.dev/mcp`;

async function toolsListStatus(fake: FakeCloudflare, token: string, url = mcpUrl(fake)) {
  const res = await fake.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  await res.body?.cancel();
  return res.status;
}

/** Everything of the MCP Worker except its token secret. */
function others(fake: FakeCloudflare) {
  const w = structuredClone(mcpWorker(fake));
  const { MCP_AUTH_TOKENS: _t, ...secrets } = w.secrets;
  return { config: w.config, secrets, dev: w.workersDev, others: w.others };
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

/** Puts Access in front of the MCP Worker's Custom Domain, by ACCESS_AUD or by an app alone. */
function protectWithAccess(fake: FakeCloudflare, how: "var" | "app") {
  mcpWorker(fake).workersDev = false;
  fake.domains.push({
    id: "d1",
    zone_id: "z1",
    zone_name: "example.com",
    hostname: "mcp.example.com",
    service: N.worker.mcp,
    environment: "production",
  } as (typeof fake.domains)[number]);
  if (how === "var") (mcpWorker(fake).config.vars as Record<string, string>).ACCESS_AUD = "aud-1";
  else {
    fake.zeroTrustEnabled = true;
    fake.accessApps.push({
      id: "app-1",
      name: N.worker.mcp,
      domain: "mcp.example.com",
      aud: "aud-1",
      type: "self_hosted",
      policies: [{ decision: "non_identity" }],
    } as (typeof fake.accessApps)[number]);
  }
}

/** The secrets PUT reaches the fake (when `apply`), but its answer is lost to a reset. */
function dropSecretsAnswer(fake: FakeCloudflare, apply: boolean, malformed = false): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    if (req.method === "PUT" && new URL(req.url).pathname.endsWith("/secrets")) {
      if (apply) await fake.fetch(req);
      // A 200 without Cloudflare's `success: true` (a proxy page, say) acknowledges nothing.
      if (malformed) return new Response("<html>ok</html>", { status: 200 });
      throw new TypeError("fetch failed: socket hang up");
    }
    return fake.fetch(req);
  };
}

describe("hapsu mcp-token rotate", () => {
  it("replaces the token: the new one gets 200, the old one 401, and nothing else changes", async () => {
    const fake = await instance();
    const old = tokenOf(fake);
    const before = others(fake);
    expect(await toolsListStatus(fake, old)).toBe(200);

    const res = await rotate(fake, ["--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    const next = tokenOf(fake);
    expect(next).toMatch(/^[0-9a-f]{64}$/);
    expect(next).not.toBe(old);
    expect(await toolsListStatus(fake, next)).toBe(200);
    expect(await toolsListStatus(fake, old)).toBe(401);
    expect(others(fake)).toEqual(before);
    // One secrets PUT; no Wrangler call, no redeploy, no settings PATCH.
    expect(fake.calls).toEqual([]);
    expect(fake.settingsPatches).toEqual([]);
    expect(fake.api.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([
      `/accounts/${CF_ACCOUNT}/workers/scripts/${N.worker.mcp}/secrets`,
    ]);

    expect(res.stdout).toContain(`New MCP token for ${NAME}:`);
    expect(res.stdout).toContain(`  MCP token   ${next}\n`);
    expect(res.stdout).toContain("(shown once: Hapsu stores no copy; keep it in a secret manager)");
    expect(res.stdout).toContain(`  MCP URL     ${mcpUrl(fake)}\n`);
    expect(res.stdout).toContain("Every previous MCP token stopped working.");
    expect(res.stdout).toContain(
      `claude mcp add --transport http hapsu ${mcpUrl(fake)} --header "Authorization: Bearer <MCP_TOKEN>"`,
    );
    expect(res.stderr).toContain("tools/list with the new token returned 2 tools");
  });

  it("prints the token once, on stdout only: never in progress, prompts or files", async () => {
    const fake = await instance();
    const dir = mkdtempSync(join(tmpdir(), "hapsu-328-"));
    try {
      const res = await rotate(fake, ["--name", NAME], {
        interactive: true,
        stderrIsTty: true,
        answers: ["y"],
        env: { HAPSU_CONFIG_DIR: dir, HAPSU_NO_STORED_AUTH: "1" },
      });
      expect(res.code, res.stderr).toBe(0);
      const token = tokenOf(fake);
      expect(count(res.stdout, token)).toBe(1);
      expect(res.stderr).not.toContain(token);
      expect(res.prompts.join("\n")).not.toContain(token);
      const files: string[] = [];
      const walk = (d: string) => {
        for (const f of readdirSync(d)) {
          const p = join(d, f);
          if (statSync(p).isDirectory()) walk(p);
          else files.push(readFileSync(p, "utf8"));
        }
      };
      walk(dir);
      for (const f of files) expect(f).not.toContain(token);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--json prints {ok, instance, mcp_token, mcp_url, verified, replaced}", async () => {
    const fake = await instance();
    const res = await rotate(fake, ["--name", NAME, "--yes", "--json"]);
    expect(res.code, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out).toEqual({
      ok: true,
      instance: NAME,
      mcp_token: tokenOf(fake),
      mcp_url: mcpUrl(fake),
      verified: true,
      replaced: true,
    });
    expect(res.stderr).not.toContain(tokenOf(fake));
  });

  it("refuses without --yes when there is no terminal, and changes nothing", async () => {
    const fake = await instance();
    const old = tokenOf(fake);
    const res = await rotate(fake, ["--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      "Every MCP client using the current token gets 401 until you give it the new one.",
    );
    expect(res.stderr).toContain("--yes");
    expect(tokenOf(fake)).toBe(old);
  });

  it("requires an explicit --name without a terminal", async () => {
    const fake = await instance();
    const old = tokenOf(fake);
    const res = await rotate(fake, ["--yes"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("hapsu mcp-token rotate requires an explicit --name <instance>");
    expect(tokenOf(fake)).toBe(old);
  });

  it("asks first in a terminal: declining changes nothing", async () => {
    const fake = await instance();
    const old = tokenOf(fake);
    const res = await rotate(fake, ["--name", NAME], {
      interactive: true,
      stderrIsTty: true,
      answers: ["n"],
    });
    expect(res.code).toBe(1);
    expect(res.prompts.join("\n")).toContain(`Replace MCP_AUTH_TOKENS on ${N.worker.mcp}?`);
    expect(res.stderr).toContain(
      "Every MCP client using the current token gets 401 until you give it the new one.",
    );
    expect(tokenOf(fake)).toBe(old);
    expect(res.stdout).toBe("");
  });

  it("--dry-run writes nothing and issues no token", async () => {
    const fake = await instance();
    const old = tokenOf(fake);
    const text = await rotate(fake, ["--name", NAME, "--dry-run"]);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain("Dry run (not written)");
    const json = await rotate(fake, ["--name", NAME, "--dry-run", "--json"]);
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      instance: NAME,
      mcp_token: null,
      mcp_url: mcpUrl(fake),
      verified: false,
      replaced: false,
    });
    expect(tokenOf(fake)).toBe(old);
    expect(fake.api.some((c) => c.method === "PUT")).toBe(false);
  });

  it("refuses an MCP Worker whose HAPSU_INSTANCE marker names another instance", async () => {
    const fake = await instance();
    const old = tokenOf(fake);
    (mcpWorker(fake).config.vars as Record<string, string>).HAPSU_INSTANCE = "hapsu-other";
    const res = await rotate(fake, ["--name", NAME, "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`Refusing to change the MCP token on ${N.worker.mcp}`);
    expect(res.stderr).toContain('HAPSU_INSTANCE="hapsu-other"');
    expect(tokenOf(fake)).toBe(old);
  });

  it.each([
    ["ACCESS_AUD only", "var"],
    ["an Access app only (ACCESS_AUD lost)", "app"],
  ])(
    "behind Cloudflare Access (%s): replaces the token, sends no Bearer probe, says so",
    async (_what, how) => {
      const fake = await instance();
      const old = tokenOf(fake);
      protectWithAccess(fake, how as "var" | "app");
      const res = await rotate(fake, ["--name", NAME, "--yes", "--json"]);
      expect(res.code, res.stderr + res.stdout).toBe(0);
      expect(tokenOf(fake)).not.toBe(old);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: true,
        mcp_url: "https://mcp.example.com/mcp",
        verified: false,
        replaced: true,
      });
      expect(fake.workerRequests.filter((r) => new URL(r.url).pathname === "/mcp")).toEqual([]);
      expect(res.stderr).toContain("so the new token was not checked");
      const text = await rotate(fake, ["--name", NAME, "--yes"]);
      expect(count(text.stdout, tokenOf(fake))).toBe(1);
      expect(text.stdout).not.toContain("claude mcp add");
    },
  );

  it("a blank ACCESS_AUD on a Custom Domain does not count as Access: the token is checked", async () => {
    const fake = await instance();
    protectWithAccess(fake, "var");
    (mcpWorker(fake).config.vars as Record<string, string>).ACCESS_AUD = "  ";
    const res = await rotate(fake, ["--name", NAME, "--yes", "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      mcp_url: "https://mcp.example.com/mcp",
      verified: true,
    });
    expect(fake.workerRequests.some((r) => r.url === "https://mcp.example.com/mcp")).toBe(true);
  });

  it.each([true, false])(
    "a 200 without success: true is unconfirmed and settled by tools/list (applied: %s)",
    async (applied) => {
      const fake = await instance();
      const old = tokenOf(fake);
      const res = await cf(
        fake,
        ["mcp-token", "rotate", "--name", NAME, "--yes", "--json"],
        { fetch: dropSecretsAnswer(fake, applied, true) },
        1000,
      );
      if (applied) {
        expect(res.code, res.stderr).toBe(0);
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, verified: true, replaced: true });
      } else {
        expect(res.code).toBe(1);
        expect(tokenOf(fake)).toBe(old);
        expect(res.stderr).toContain("whether it is live is unknown");
        expect(res.stdout).not.toMatch(/[0-9a-f]{64}/);
      }
    },
  );

  it("a tools/list answer whose tools is not a non-empty array does not verify", async () => {
    const fake = await instance();
    const notArray: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === "/mcp")
        return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: "run_sql" } });
      return fake.fetch(req);
    };
    const res = await cf(
      fake,
      ["mcp-token", "rotate", "--name", NAME, "--yes", "--json"],
      { fetch: notArray },
      1000,
    );
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, verified: false, replaced: true });
  });

  it.each([false, true])(
    "a write applied but answered with a dropped connection: checked, then a normal success (json: %s)",
    async (json) => {
      const fake = await instance();
      const res = await cf(
        fake,
        ["mcp-token", "rotate", "--name", NAME, "--yes", ...(json ? ["--json"] : [])],
        { fetch: dropSecretsAnswer(fake, true) },
        1000,
      );
      expect(res.code, res.stderr).toBe(0);
      const token = tokenOf(fake);
      expect(await toolsListStatus(fake, token)).toBe(200);
      if (json)
        expect(JSON.parse(res.stdout)).toMatchObject({
          ok: true,
          mcp_token: token,
          verified: true,
          replaced: true,
        });
      else expect(res.stdout).toContain(`  MCP token   ${token}\n`);
      expect(count(res.stdout, token)).toBe(1);
      expect(res.stderr).not.toContain(token);
    },
  );

  it.each([false, true])(
    "a dropped answer that cannot be settled: outcome unknown, no token, rerun is safe (json: %s)",
    async (json) => {
      const fake = await instance();
      const old = tokenOf(fake);
      // Not applied: the new token is never accepted.
      const res = await cf(
        fake,
        ["mcp-token", "rotate", "--name", NAME, "--yes", ...(json ? ["--json"] : [])],
        { fetch: dropSecretsAnswer(fake, false) },
        1000,
      );
      expect(res.code).toBe(1);
      expect(tokenOf(fake)).toBe(old);
      expect(res.stderr).toContain("whether it is live is unknown");
      expect(res.stderr).toContain("Running hapsu mcp-token rotate again is safe");
      expect(res.stdout).not.toMatch(/[0-9a-f]{64}/);
      if (json) expect(JSON.parse(res.stdout)).toMatchObject({ ok: false });
      // Applied, but without a public URL to check it: still unknown, no token printed.
      mcpWorker(fake).workersDev = false;
      const unchecked = await cf(
        fake,
        ["mcp-token", "rotate", "--name", NAME, "--yes", ...(json ? ["--json"] : [])],
        { fetch: dropSecretsAnswer(fake, true) },
        2000,
      );
      expect(unchecked.code).toBe(1);
      expect(tokenOf(fake)).not.toBe(old);
      expect(unchecked.stdout + unchecked.stderr).not.toContain(tokenOf(fake));
      expect(unchecked.stderr).toContain("cannot be checked");
    },
  );

  it("a definite refusal (4xx) prints no token and changes nothing", async () => {
    const fake = await instance();
    const old = tokenOf(fake);
    const refusing: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "PUT" && new URL(req.url).pathname.endsWith("/secrets"))
        return Response.json(
          { success: false, errors: [{ code: 10000, message: "no" }] },
          { status: 403 },
        );
      return fake.fetch(req);
    };
    const res = await cf(
      fake,
      ["mcp-token", "rotate", "--name", NAME, "--yes", "--json"],
      { fetch: refusing },
      1000,
    );
    expect(res.code).toBe(1);
    expect(tokenOf(fake)).toBe(old);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: false,
      instance: NAME,
      error: expect.any(String),
    });
    expect(res.stderr).not.toContain("unknown");
  });

  it("--dry-run without a terminal also needs --name", async () => {
    const fake = await instance();
    const res = await rotate(fake, ["--dry-run", "--json"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("requires an explicit --name <instance>");
  });

  it("without a public URL: replaces the token, skips the check, and says so", async () => {
    const fake = await instance();
    mcpWorker(fake).workersDev = false;
    const res = await rotate(fake, ["--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain(`  MCP token   ${tokenOf(fake)}\n`);
    expect(res.stderr).toContain("has no public URL");
  });

  it("still prints the token, and fails, when the new token is not accepted", async () => {
    const fake = await instance();
    const realFetch = fake.fetch;
    const failing: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/mcp") return new Response("unauthorized", { status: 401 });
      return realFetch(input, init);
    };
    const res = await cf(
      fake,
      ["mcp-token", "rotate", "--name", NAME, "--yes", "--json"],
      { fetch: failing },
      1000,
    );
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: false,
      mcp_token: tokenOf(fake),
      verified: false,
      replaced: true,
    });
    expect(res.stderr).toContain(
      "MCP_AUTH_TOKENS was replaced, but the new token was not accepted",
    );
    expect(res.stderr).not.toContain(tokenOf(fake));
  });

  it("help names the command, its flags and the immediate cutover", async () => {
    const res = await run(["mcp-token", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(
      "hapsu mcp-token rotate [--name <instance>] [--yes] [--dry-run] [--json] [--account-id <id>]",
    );
    expect(res.stdout).toContain("stops working at once (401)");
    expect((await run(["--help"])).stdout).toMatch(/mcp-token\s+Replace the MCP token/);
    const bad = await run(["mcp-token", "add"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('unknown hapsu mcp-token action "add" (rotate)');
  });
});
