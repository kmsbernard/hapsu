// `hapsu snippets` (issue #329): prints the SDK and MCP snippets of an existing instance again,
// for one write key, with the MCP token always the <MCP_TOKEN> placeholder.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { instanceNames } from "../src/cf/naming.ts";
import { writeKeyId } from "../src/cf/write-keys.ts";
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
const NAME = "hapsu-s329abc1";
const N = instanceNames(NAME);
const MOBILE = "hk_mobile_fedcba9876543210fedcba9876543210";
const WEB = "hk_web_fedcba9876543210fedcba987654321001";

function cf(fake: FakeCloudflare, argv: string[], options: FakeIoOptions = {}) {
  let counter = 0;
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

/** A complete instance whose ingest Worker holds exactly `map` in INGEST_WRITE_KEYS. */
async function instance(map: Record<string, string>) {
  const fake = new FakeCloudflare();
  expect((await cf(fake, ["init", "--name", NAME])).code).toBe(0);
  const w = fake.workers.get(N.worker.ingest);
  if (!w) throw new Error("no ingest Worker");
  (w.config.vars as Record<string, string>).INGEST_WRITE_KEYS = JSON.stringify(map);
  fake.api.length = 0;
  fake.calls.length = 0;
  return fake;
}

const worker = (fake: FakeCloudflare, name: string) => {
  const w = fake.workers.get(name);
  if (!w) throw new Error(`no ${name}`);
  return w;
};
const mcpToken = (fake: FakeCloudflare) =>
  worker(fake, N.worker.mcp).secrets.MCP_AUTH_TOKENS as string;
const ingestUrl = (fake: FakeCloudflare) =>
  `https://${N.worker.ingest}.${fake.subdomain}.workers.dev`;
const mcpUrl = (fake: FakeCloudflare) =>
  `https://${N.worker.mcp}.${fake.subdomain}.workers.dev/mcp`;

function expectReadOnly(fake: FakeCloudflare) {
  expect(fake.api.length).toBeGreaterThan(0);
  expect(fake.api.filter((c) => c.method !== "GET")).toEqual([]);
  expect(fake.calls).toEqual([]);
}

describe("hapsu snippets", () => {
  it("one write key: prints its snippets with the <MCP_TOKEN> placeholder, never the token", async () => {
    const fake = await instance({ [MOBILE]: "app" });
    const res = await cf(fake, ["snippets", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      `Connection snippets for ${NAME} (write key ${writeKeyId(MOBILE)}, project app).`,
    );
    expect(res.stdout).toContain(
      `replace <MCP_TOKEN> with yours\n(lost it? hapsu mcp-token rotate --name ${NAME}).`,
    );
    expect(res.stdout).toContain(`writeKey: "${MOBILE}"`);
    expect(res.stdout).toContain(`proxy: "${ingestUrl(fake)}/v1"`);
    expect(res.stdout).toContain(
      `claude mcp add --transport http hapsu ${mcpUrl(fake)} --header "Authorization: Bearer <MCP_TOKEN>"`,
    );
    expect(res.stdout).toContain(`hapsu mcp-token rotate --name ${NAME}`);
    expect(res.stdout + res.stderr).not.toContain(mcpToken(fake));
    expectReadOnly(fake);
  });

  it("--json prints {ok, instance, ingest_url, mcp_url, write_key, key_id, project, access_protected, snippets}", async () => {
    const fake = await instance({ [MOBILE]: "app" });
    const res = await cf(fake, ["snippets", "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(Object.keys(out)).toEqual([
      "ok",
      "instance",
      "ingest_url",
      "mcp_url",
      "write_key",
      "key_id",
      "project",
      "access_protected",
      "snippets",
    ]);
    expect(out).toMatchObject({
      ok: true,
      instance: NAME,
      ingest_url: ingestUrl(fake),
      mcp_url: mcpUrl(fake),
      write_key: MOBILE,
      key_id: writeKeyId(MOBILE),
      project: "app",
      access_protected: false,
    });
    expect(out.snippets).toContain("Bearer <MCP_TOKEN>");
    expect(res.stdout).not.toContain(mcpToken(fake));
  });

  it("several keys without --key: refuses and lists each key_id with its project", async () => {
    const fake = await instance({ [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["snippets", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(`key_id ${writeKeyId(MOBILE)} (project app)`);
    expect(res.stderr).toContain(`key_id ${writeKeyId(WEB)} (project web)`);
    expect(res.stderr).toContain("Pass --key <key_id>");
    expectReadOnly(fake);
  });

  it.each([
    ["the full key", WEB],
    ["the key_id", writeKeyId(WEB)],
  ])("--key matches exactly, by %s", async (_what, value) => {
    const fake = await instance({ [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["snippets", "--name", NAME, "--key", value, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out).toMatchObject({ write_key: WEB, key_id: writeKeyId(WEB), project: "web" });
    expect(out.snippets).toContain(`writeKey: "${WEB}"`);
    expect(out.snippets).not.toContain(MOBILE);
  });

  it.each([
    ["a padded key_id", ` ${writeKeyId(WEB)} `],
    ["a prefix of a key", WEB.slice(0, 12)],
  ])("--key refuses %s", async (_what, value) => {
    const fake = await instance({ [MOBILE]: "app", [WEB]: "web" });
    const res = await cf(fake, ["snippets", "--name", NAME, `--key=${value}`]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("matches the given key or key_id exactly");
  });

  it("--key refuses a value that matches two keys (one key equals another's key_id)", async () => {
    const A = "hk_a_0123456789abcdef0123456789abcdef";
    const B = writeKeyId(A);
    const fake = await instance({ [A]: "app", [B]: "backend" });
    const res = await cf(fake, ["snippets", "--name", NAME, "--key", B]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("matches 2 write keys");
  });

  it("no public ingest URL: says so, prints the MCP part only, and exits 0", async () => {
    const fake = await instance({ [MOBILE]: "app" });
    worker(fake, N.worker.ingest).workersDev = false;
    const res = await cf(fake, ["snippets", "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.ingest_url).toBeNull();
    expect(out.snippets).toContain(`${N.worker.ingest} has no public URL`);
    expect(out.snippets).toContain("claude mcp add");
    expect(out.snippets).not.toContain("Segment");
    const text = await cf(fake, ["snippets", "--name", NAME]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("has no public URL");
    expect(text.stdout).toContain("Bearer <MCP_TOKEN>");
  });

  it("behind Cloudflare Access: the Service Token variant, and access_protected true", async () => {
    const fake = await instance({ [MOBILE]: "app" });
    const mcp = worker(fake, N.worker.mcp);
    (mcp.config.vars as Record<string, string>).ACCESS_AUD = "aud-1";
    mcp.workersDev = false;
    fake.domains.push({
      id: "d1",
      zone_id: "z1",
      zone_name: "example.com",
      hostname: "mcp.example.com",
      service: N.worker.mcp,
      environment: "production",
    } as (typeof fake.domains)[number]);
    const res = await cf(fake, ["snippets", "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out).toMatchObject({ access_protected: true, mcp_url: "https://mcp.example.com/mcp" });
    expect(out.snippets).toContain("CF-Access-Client-Id: <client-id>");
    expect(res.stdout).not.toContain(mcpToken(fake));
  });

  it("an Access app alone (ACCESS_AUD lost) still counts as Access", async () => {
    const fake = await instance({ [MOBILE]: "app" });
    worker(fake, N.worker.mcp).workersDev = false;
    fake.domains.push({
      id: "d1",
      zone_id: "z1",
      zone_name: "example.com",
      hostname: "mcp.example.com",
      service: N.worker.mcp,
      environment: "production",
    } as (typeof fake.domains)[number]);
    fake.zeroTrustEnabled = true;
    fake.accessApps.push({
      id: "app-1",
      name: N.worker.mcp,
      domain: "mcp.example.com",
      aud: "aud-1",
      type: "self_hosted",
      policies: [],
    });
    const res = await cf(fake, ["snippets", "--name", NAME, "--json"]);
    expect(res.code, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.access_protected).toBe(true);
    expect(out.snippets).toContain("CF-Access-Client-Id: <client-id>");
  });

  it("no public MCP URL: prints the SDK snippets and says the MCP part has no URL", async () => {
    const fake = await instance({ [MOBILE]: "app" });
    worker(fake, N.worker.mcp).workersDev = false;
    const res = await cf(fake, ["snippets", "--name", NAME]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain(`writeKey: "${MOBILE}"`);
    expect(res.stdout).toContain(`${N.worker.mcp} has no public URL`);
    expect(res.stdout).not.toContain("claude mcp add");
  });

  it("refuses an ingest Worker whose marker names another instance", async () => {
    const fake = await instance({ [MOBILE]: "app" });
    (worker(fake, N.worker.ingest).config.vars as Record<string, string>).HAPSU_INSTANCE =
      "hapsu-other";
    const res = await cf(fake, ["snippets", "--name", NAME]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`Refusing to read ${N.worker.ingest}`);
    expect(res.stdout).not.toContain(MOBILE);
  });

  it("auto-selects the only instance without --name when non-interactive", async () => {
    const fake = await instance({ [MOBILE]: "app" });
    const res = await cf(fake, ["snippets", "--json"]);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).instance).toBe(NAME);
  });

  it("help names the command and its flags; mutating flags are refused", async () => {
    const res = await run(["snippets", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(
      "hapsu snippets [--name <instance>] [--key <key | key_id>] [--json] [--account-id <id>]",
    );
    expect(res.stdout).toContain("<MCP_TOKEN>");
    expect((await run(["--help"])).stdout).toMatch(/snippets\s+Print the SDK and MCP/);
    const bad = await run(["snippets", "--yes"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("--yes does not apply to hapsu snippets");
  });
});
