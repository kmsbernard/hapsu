/**
 * The end-of-setup screen of `hapsu init`: short, credentials last, the MCP token printed once,
 * and `--json` unchanged. The rendered screen below uses placeholders, never real values.
 */
import { readFileSync } from "node:fs";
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
const NAME = "hapsu-end1abc";
const N = instanceNames(NAME);

function cf(
  fake: FakeCloudflare,
  argv: string[],
  options: FakeIoOptions = {},
  env: Record<string, string | undefined> = {
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    HAPSU_SQL_TOKEN: SQL_TOKEN,
  },
) {
  let counter = 0;
  const deps: CfDeps = {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
  };
  return run(argv, {
    env: {
      CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
      ...env,
    },
    fetch: fake.fetch,
    ...options,
    cf: deps,
  });
}

function credentials(fake: FakeCloudflare) {
  return {
    writeKey: Object.keys(fake.writeKeys(N.worker.ingest))[0] as string,
    mcpToken: fake.workers.get(N.worker.mcp)?.secrets.MCP_AUTH_TOKENS as string,
  };
}

/** Swaps the run's own values (URLs, credentials, timing) for placeholders. */
function placeholders(text: string, fake: FakeCloudflare): string {
  const { writeKey, mcpToken } = credentials(fake);
  return text
    .replaceAll(writeKey, "<write-key>")
    .replaceAll(mcpToken, "<mcp-token>")
    .replaceAll(/https:\/\/[^\s)]+\.workers\.dev\/mcp/g, "<mcp-url>")
    .replaceAll(/https:\/\/[^\s)]+\.workers\.dev/g, "<ingest-url>")
    .replaceAll(NAME, "<name>")
    .replace(/is ready \([^)]*total\)/, "is ready (<time> total)");
}

// The fake terminal renders Clack's outro without its rail ("└  Setup finished." in a real one).
const END_SCREEN = `Setup finished.

Hapsu instance <name> is ready (<time> total).

  Ingest URL  <ingest-url>
  MCP URL     <mcp-url>
  Write key   <write-key>
              (project: default; shown again any time: hapsu keys list --name <name>)

Next:
  SDK setup          hapsu snippets --name <name>  (https://kmsbernard.github.io/hapsu/send/sdks/)
  Connect an agent   https://kmsbernard.github.io/hapsu/start/connect-agent/
  RevenueCat webhook hapsu webhook add revenuecat --name <name>
  Health & drops     hapsu status --name <name>

Save this secret now:
  MCP token   <mcp-token>
              (shown only in this output: Hapsu stores no copy; keep it in a secret manager)
`;

describe("init end screen", () => {
  it("renders the short screen on a fresh interactive run, credentials last", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", "n"],
    });
    expect(res.code, res.stderr).toBe(0);
    const t = placeholders(res.transcript, fake);
    expect(t.slice(t.indexOf("Setup finished.\n"))).toBe(END_SCREEN);
  });

  it("says once that the account has no active zones, with the hapsu domains add hint", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [];
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["default", "", "y", "n"],
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.transcript.split("No active Cloudflare zones")).toHaveLength(2);
    expect(res.transcript).toContain(
      `No active Cloudflare zones in this account — skipping Custom Domains. Add a zone later and run \`hapsu domains add --name ${NAME}\`.`,
    );
  });

  it("prints the MCP token exactly once in the whole run, and only on stdout", async () => {
    for (const interactive of [true, false]) {
      const fake = new FakeCloudflare();
      const res = interactive
        ? await cf(fake, ["init", "--name", NAME], {
            interactive: true,
            answers: ["default", "", "y", "n"],
          })
        : await cf(fake, ["init", "--name", NAME, "--yes"]);
      expect(res.code, res.stderr).toBe(0);
      const { mcpToken } = credentials(fake);
      expect(mcpToken).toMatch(/^[0-9a-f]{64}$/);
      expect(res.transcript.split(mcpToken)).toHaveLength(2);
      expect(res.stdout.split(mcpToken)).toHaveLength(2);
      expect(res.stderr).not.toContain(mcpToken);
      // Progress lines say "ingest cap"; only the --json step record keeps its wording.
      expect(res.transcript).toContain(
        "WriteKeyQuota Durable Object namespace exists (per-key ingest cap)",
      );
      expect(res.transcript).not.toContain("byte quota");
    }
  });

  it("prints the same stdout summary without a terminal", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    const summary = END_SCREEN.slice(END_SCREEN.indexOf("\nHapsu instance"));
    expect(placeholders(res.stdout, fake)).toBe(summary);
  });

  it("moves day-2 material off the end screen; hapsu snippets still carries it", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    for (const moved of [
      "Spend bound",
      "Data Studio",
      "QUOTA_DAILY_BYTES",
      "non-interactively",
      "Segment",
      "PostHog",
      "Mixpanel",
      "curl",
      "claude mcp add",
      "mcpServers",
      "Write keys are not secret",
      "Lost the MCP token?",
      "hapsu teardown",
      "Docs ",
      "Send a test event",
    ])
      expect(res.stdout).not.toContain(moved);
    const snippets = await cf(fake, ["snippets", "--name", NAME]);
    expect(snippets.code, snippets.stderr).toBe(0);
    for (const kept of [
      "Segment React Native",
      "PostHog",
      "Mixpanel Web",
      "curl -u",
      "claude mcp add",
      "Write keys are not secret",
      "Lost the MCP token?",
      "https://kmsbernard.github.io/hapsu/operate/upgrades-and-rotation/#3-credential-rotation-runbook",
      `hapsu teardown --name ${NAME}`,
    ])
      expect(snippets.stdout).toContain(kept);
    const quota = await cf(fake, ["quota", "show", "--name", NAME]);
    expect(quota.code, quota.stderr).toBe(0);
    expect(quota.stdout).toContain(`Ingest cap of ${N.worker.ingest}`);
    expect(quota.stdout).toContain("Data Studio");
  });

  it("adds the two-line reminder with --single-token", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME, "--single-token", "--yes"], {}, {});
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      "  Health & drops     hapsu status --name hapsu-end1abc\n\n" +
        "Note: --single-token (evaluation only): your deploy token is stored in the sinks and Workers.\n" +
        "  Rotation runbook: https://kmsbernard.github.io/hapsu/operate/upgrades-and-rotation/\n\n" +
        "Save this secret now:\n",
    );
  });

  it("a partial resume that kept both credentials prints Next and the kept note, no credentials", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    fake.pipelines.clear();
    const res = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("Next:\n  SDK setup          hapsu snippets --name");
    expect(res.stdout).toContain("The existing write keys and MCP token were kept.");
    expect(res.stdout).not.toContain("Save this secret now:");
  });

  it("a partial resume that changes Access and workers.dev promises only the kept credentials", async () => {
    const fake = new FakeCloudflare();
    fake.zones = [{ id: "zone-1", name: "example.com", status: "active" }];
    fake.zeroTrustEnabled = true;
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    fake.pipelines.clear();
    const res = await cf(fake, [
      "init",
      "--name",
      NAME,
      "--mcp-domain",
      "mcp.example.com",
      "--access",
      "--yes",
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain("(set on MCP Worker)");
    expect(fake.workers.get(N.worker.mcp)?.workersDev).toBe(false);
    expect(res.stdout).not.toContain("variables");
    expect(res.stdout).not.toContain("workers.dev settings");
    expect(res.stdout).toContain("The existing write keys and MCP token were kept.");
  });

  it("a partial --single-token resume that kept both credentials still prints the reminder", async () => {
    const fake = new FakeCloudflare();
    const argv = ["init", "--name", NAME, "--single-token", "--yes"];
    expect((await cf(fake, argv, {}, {})).code).toBe(0);
    fake.pipelines.clear();
    const res = await cf(fake, argv, {}, {});
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).not.toContain("Save this secret now:");
    expect(res.stdout).toContain(
      "Note: --single-token (evaluation only): your deploy token is stored in the sinks and Workers.\n" +
        "  Rotation runbook: https://kmsbernard.github.io/hapsu/operate/upgrades-and-rotation/\n\n" +
        "The existing write keys and MCP token were kept.",
    );
  });

  it("a rerun that issues only a new MCP token prints no write key with the URLs, the secret last", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    fake.workers.delete(N.worker.mcp);
    const res = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    const t = placeholders(res.stdout, fake);
    expect(t).toContain("  MCP URL     <mcp-url>\n\nNext:");
    expect(t).not.toContain("Write key   ");
    expect(t).toContain("The existing write keys were kept.");
    expect(t).toMatch(
      /\nSave this secret now:\n {2}MCP token {3}<mcp-token>\n {14}\(shown only in this output: [^\n]*\)\n$/,
    );
  });

  it("a rerun that issues only a new write key shows it with the URLs and prints no secret heading", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    fake.workers.delete(N.worker.ingest);
    const res = await cf(fake, ["init", "--name", NAME, "--yes"]);
    expect(res.code, res.stderr).toBe(0);
    const t = placeholders(res.stdout, fake);
    expect(t).toContain(
      "  MCP URL     <mcp-url>\n  Write key   <write-key>\n" +
        "              (project: default; shown again any time: hapsu keys list --name <name>)\n\nNext:",
    );
    expect(t).toContain("The existing MCP token was kept.");
    expect(t).not.toContain("Save this secret now:");
    expect(t).not.toContain("Credentials:");
  });
});

/**
 * `--json` output is unchanged byte for byte. The fixture was captured from origin/main
 * (c48f2d6f) with this fake; only run-dependent timings are normalized.
 */
describe("init --json is unchanged", () => {
  const FIXTURE = fileURLToPath(new URL("./fixtures/init-json-c48f2d6f.json", import.meta.url));
  // Timings vary; the fake's synthetic credentials are kept out of the committed fixture.
  const normalize = (text: string) =>
    text
      .replaceAll(/("(?:total_seconds|seconds)": )[0-9.e-]+/g, "$1<n>")
      .replaceAll(/hk_[0-9a-f]{40}/g, "<write-key>")
      .replaceAll(/"[0-9a-f]{64}"/g, '"<mcp-token>"');

  it("fresh run, partial resume and dry run match the captured output", async () => {
    const expected = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, string>;
    const fake = new FakeCloudflare();
    const fresh = await cf(fake, ["init", "--name", NAME, "--json"]);
    fake.pipelines.clear();
    const resume = await cf(fake, ["init", "--name", NAME, "--json"]);
    const dry = await cf(new FakeCloudflare(), ["init", "--name", NAME, "--dry-run", "--json"]);
    expect(normalize(fresh.stdout)).toBe(expected.fresh);
    expect(normalize(resume.stdout)).toBe(expected.resume);
    expect(normalize(dry.stdout)).toBe(expected.dry);
  });
});
