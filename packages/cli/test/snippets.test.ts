import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { instanceNames } from "../src/cf/naming.ts";
import { sdkSnippets, snippets } from "../src/cf/snippets.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const WRITE_KEY = "hk_test_0123456789abcdef";
const INGEST = "https://hapsu-demo-ingest.example.workers.dev";
const INGEST_HOST = "hapsu-demo-ingest.example.workers.dev";
const names = instanceNames("hapsu-demo");

function render(ingest = INGEST): string {
  return snippets({
    ingest,
    mcp: "https://hapsu-demo-mcp.example.workers.dev/mcp",
    writeKey: WRITE_KEY,
    mcpToken: "t".repeat(40),
    names,
  });
}

describe("hapsu init Mixpanel snippets", () => {
  it.each([INGEST, `${INGEST}/`])(
    "React Native passes serverURL without a trailing slash (%s)",
    (ingest) => {
      const out = render(ingest);
      expect(out).toContain("Mixpanel React Native (mixpanel-react-native");
      expect(out).toContain(`new Mixpanel("${WRITE_KEY}", true, true);`);
      expect(out).toContain(`await mixpanel.init(false, {}, "${INGEST}", false);`);
      const section = out.slice(out.indexOf("Mixpanel React Native"), out.indexOf("Mixpanel Web"));
      expect(section).not.toContain(`"${INGEST}/"`);
    },
  );

  it("Web passes api_host with the ingest URL", () => {
    const out = render();
    expect(out).toContain("Mixpanel Web (mixpanel-browser)");
    expect(out).toContain(`mixpanel.init("${WRITE_KEY}", { api_host: "${INGEST}" })`);
  });

  it.each([INGEST, `${INGEST}/`, `http://${INGEST_HOST}`])(
    "Python BufferedConsumer gets the bare host with no scheme (%s)",
    (ingest) => {
      const out = render(ingest);
      expect(out).toContain("Mixpanel Python (mixpanel");
      expect(out).toContain(
        `mp = Mixpanel("${WRITE_KEY}", consumer=BufferedConsumer(api_host="${INGEST_HOST}"))`,
      );
      expect(out).not.toMatch(/api_host="https?:\/\//);
    },
  );
});

describe("hapsu init PostHog Web snippet", () => {
  it("keeps posthog-js from loading scripts from PostHog's CDN, as the SDK guide does", () => {
    expect(render()).toContain(
      `posthog.init("${WRITE_KEY}", { api_host: "${INGEST}", disable_external_dependency_loading: true })`,
    );
    expect(readFileSync(`${REPO}docs/guides/sdks.md`, "utf8")).toContain(
      "disable_external_dependency_loading: true",
    );
  });
});

describe("Wrangler commands the CLI prints", () => {
  it.each(["cf/webhook.ts", "cf/blockers.ts", "commands/import.ts"])(
    "%s never prints a bare `wrangler secret put`",
    (file) => {
      const source = readFileSync(`${REPO}packages/cli/src/${file}`, "utf8");
      expect(source).toContain("npx wrangler secret put");
      expect(source).not.toMatch(/(?<!npx )wrangler secret put/);
    },
  );
});

describe("hapsu init credential rotation note", () => {
  const out = render();

  it("points a lost MCP token to hapsu mcp-token rotate, not Wrangler (#328)", () => {
    expect(out).toContain(`Lost the MCP token? Replace it`);
    expect(out).toContain(`  hapsu mcp-token rotate --name ${names.instance}\n`);
    expect(out).not.toContain("wrangler secret put");
  });

  it.each(["cf/init.ts", "cf/snippets.ts"])(
    "%s never hints at wrangler for MCP_AUTH_TOKENS (#328)",
    (file) => {
      const source = readFileSync(`${REPO}packages/cli/src/${file}`, "utf8");
      expect(source).not.toMatch(/wrangler secret put (MCP_AUTH_TOKENS|\$\{binding\})/);
    },
  );

  it("never tells the operator to put the write keys in a secret (#320)", () => {
    expect(out).not.toContain("secret put INGEST_WRITE_KEYS");
    expect(out).toContain(`INGEST_WRITE_KEYS\nvariable on ${names.worker.ingest}`);
    expect(out).toContain("anyone with Workers read access");
  });

  it("points to hapsu keys to show and rotate write keys (#320)", () => {
    expect(out).toContain(`Show them again: hapsu keys list --name ${names.instance}`);
    expect(out).toContain(
      `Rotate: hapsu keys add <project> --name ${names.instance}, ship the new key, then hapsu keys remove <old key>`,
    );
  });

  it("sdkSnippets is the write-key part of the init snippets, without the MCP part", () => {
    const sdk = sdkSnippets({ ingest: "https://ingest.example.com", writeKey: "hk_test" });
    expect(sdk).toContain('writeKey: "hk_test"');
    expect(sdk).not.toContain("claude mcp add");
    expect(
      snippets({
        ingest: "https://ingest.example.com",
        mcp: "https://mcp.example.com/mcp",
        writeKey: "hk_test",
        mcpToken: "t",
        names,
      }).startsWith(sdk),
    ).toBe(true);
  });

  it("links the operations rotation runbook", () => {
    expect(out).toContain(
      "https://github.com/kmsbernard/hapsu/blob/main/docs/guides/operations.md#3-credential-rotation-runbook",
    );
    expect(readFileSync(`${REPO}docs/guides/operations.md`, "utf8")).toContain(
      "## 3. Credential Rotation Runbook",
    );
  });
});

describe("packages/cli/README.md", () => {
  const readme = readFileSync(`${REPO}packages/cli/README.md`, "utf8");

  it("shows the real queue-delete-user syntax", () => {
    expect(readme).not.toContain("--user-id");
    expect(readme).toContain(
      "npx @hapsu/cli@next queue-delete-user add <user-id> --project <project-id> --name <instance>",
    );
  });

  it("lists import posthog", () => {
    expect(readme).toContain("npx @hapsu/cli@next import posthog");
  });

  it("names Mixpanel among the supported SDKs", () => {
    expect(readme).toMatch(/Segment.*PostHog.*Mixpanel/);
  });

  it("links the live documentation site", () => {
    expect(readme).toContain("https://kmsbernard.github.io/hapsu/");
    expect(readme).toContain("https://kmsbernard.github.io/hapsu/llms.txt");
  });

  it("links every guide with a clickable URL to a file that exists", () => {
    const prefix = "https://github.com/kmsbernard/hapsu/blob/main/";
    const links = [
      ...readme.matchAll(/\]\((https:\/\/github\.com\/kmsbernard\/hapsu\/blob\/main\/[^)]+)\)/g),
    ].map((m) => m[1] as string);
    for (const guide of [
      "getting-started.md",
      "sdks.md",
      "sql-guide.md",
      "operations.md",
      "privacy-security-gdpr.md",
    ]) {
      expect(links).toContain(`${prefix}docs/guides/${guide}`);
    }
    for (const link of links) {
      expect(existsSync(`${REPO}${link.slice(prefix.length)}`), link).toBe(true);
    }
  });
});
