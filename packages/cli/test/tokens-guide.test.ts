import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { buildPreflightBlocker, classifyStepFailure } from "../src/cf/blockers.ts";
import { renderBlockerNote } from "../src/cf/remediate.ts";
import {
  dataTokenTemplateUrl,
  deployTokenTemplateUrl,
  PERMISSION_GROUP_IDS,
  sqlTokenTemplateUrl,
  validateTokenInput,
} from "../src/cf/tokens-guide.ts";
import {
  CANCEL_ANSWER,
  CancelledError,
  createClackUi,
  createPromptUi,
  type WizardUi,
} from "../src/cf/ui.ts";
import { type CfDeps, type Io, Redactor } from "../src/io.ts";
import {
  CF_ACCOUNT,
  DATA_TOKEN,
  DEPLOY_TOKEN,
  FakeCloudflare,
  S3,
  SQL_TOKEN,
} from "./fake-cloudflare.ts";
import { type FakeIoOptions, fakeIo, run } from "./helpers.ts";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));

function deps(
  fake: FakeCloudflare,
  openedUrls: string[] = [],
  extra: Partial<CfDeps> = {},
): CfDeps {
  let counter = 0;
  return {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
    openBrowser: async (url) => {
      openedUrls.push(url);
      return true;
    },
    ...extra,
  };
}

function cf(
  fake: FakeCloudflare,
  argv: string[],
  options: FakeIoOptions & { deps?: Partial<CfDeps>; openedUrls?: string[] } = {},
) {
  return run(argv, {
    env: {},
    fetch: fake.fetch,
    ...options,
    cf: deps(fake, options.openedUrls, options.deps),
  });
}

describe("D8 token template URLs and validation", () => {
  it("deployTokenTemplateUrl pre-selects all verified canonical IDs and account_analytics", () => {
    const raw = deployTokenTemplateUrl();
    const url = new URL(raw);
    expect(url.origin).toBe("https://dash.cloudflare.com");
    expect(url.searchParams.get("to")).toBe("/:account/api-tokens");
    expect(url.searchParams.get("name")).toBe("Hapsu Deploy Token");
    const keys = JSON.parse(url.searchParams.get("permissionGroupKeys") ?? "[]") as {
      key: string;
      type: string;
    }[];
    const idSet = new Set(keys.map((k) => k.key));
    expect(idSet.has(PERMISSION_GROUP_IDS.workersScriptsWrite)).toBe(true);
    expect(idSet.has(PERMISSION_GROUP_IDS.workersR2StorageWrite)).toBe(true);
    expect(idSet.has(PERMISSION_GROUP_IDS.workersR2DataCatalogWrite)).toBe(true);
    expect(idSet.has(PERMISSION_GROUP_IDS.pipelinesWrite)).toBe(true);
    expect(idSet.has(PERMISSION_GROUP_IDS.workersContainersWrite)).toBe(true);
    expect(idSet.has(PERMISSION_GROUP_IDS.zoneRead)).toBe(true);
    expect(idSet.has(PERMISSION_GROUP_IDS.billingRead)).toBe(true);
    expect(idSet.has("access")).toBe(true);
    expect(idSet.has("account_analytics")).toBe(true);
    // Custom Domains attach uses Workers Scripts Write (do not request broad Workers Routes Write by default).
    expect(keys.some((k) => k.key === "28f4b596e7d643029c524985477ae49a")).toBe(false);
    // Opting out of billing / access removes only those permissions.
    const minimalKeys = JSON.parse(
      new URL(deployTokenTemplateUrl({ billing: false, access: false })).searchParams.get(
        "permissionGroupKeys",
      ) ?? "[]",
    ) as { key: string }[];
    expect(minimalKeys.some((k) => k.key === PERMISSION_GROUP_IDS.billingRead)).toBe(false);
    expect(minimalKeys.some((k) => k.key === "access")).toBe(false);
  });

  it("dataTokenTemplateUrl pre-selects R2 Storage Write, Data Catalog Write and SQL Read on the account token page", () => {
    const url = new URL(dataTokenTemplateUrl());
    expect(url.origin).toBe("https://dash.cloudflare.com");
    expect(url.searchParams.get("to")).toBe("/:account/api-tokens");
    expect(url.searchParams.get("name")).toBe("Hapsu Data Token");
    const keys = JSON.parse(url.searchParams.get("permissionGroupKeys") ?? "[]") as {
      key: string;
      type: string;
    }[];
    expect(keys).toEqual([
      { key: "bf7481a1826f439697cb59a20b22293e", type: "edit" }, // Workers R2 Storage Write
      { key: "d229766a2f7f4d299f20eaa8c9b1fde9", type: "edit" }, // Workers R2 Data Catalog Write
      { key: "f45430d92e2b4a6cb9f94f2594c141b8", type: "read" }, // Workers R2 SQL Read
    ]);
  });

  it("sqlTokenTemplateUrl pre-selects Basin SQL Read, Catalog Read, and R2 Storage Read", () => {
    const url = new URL(sqlTokenTemplateUrl());
    expect(url.searchParams.get("to")).toBe("/:account/api-tokens");
    const keys = JSON.parse(url.searchParams.get("permissionGroupKeys") ?? "[]") as {
      key: string;
      type: string;
    }[];
    expect(keys.map((k) => k.key)).toEqual([
      PERMISSION_GROUP_IDS.workersR2SqlRead,
      PERMISSION_GROUP_IDS.workersR2DataCatalogRead,
      PERMISSION_GROUP_IDS.workersR2StorageRead,
    ]);
  });

  it("validates pasted token format and catches R2 S3 Access/Secret keys", () => {
    expect(validateTokenInput("short")).toMatch(/at least 16/);
    expect(validateTokenInput("token with spaces 12345")).toMatch(/must not contain spaces/);
    expect(validateTokenInput(DEPLOY_TOKEN)).toBeUndefined();
    expect(validateTokenInput("0123456789abcdef0123456789abcdef", { kind: "data" })).toMatch(
      /Access Key ID.*Token value/i,
    );
    expect(validateTokenInput("a".repeat(64), { kind: "data" })).toMatch(
      /Secret Access Key.*Token value/i,
    );
    expect(validateTokenInput(DATA_TOKEN, { kind: "data" })).toBeUndefined();
  });

  it("createClackUi password() reads masked input and throws CancelledError on Ctrl+C", async () => {
    const runPass = async (keys: string[]) => {
      const input = new PassThrough();
      const { io } = fakeIo({ interactive: true, stderrIsTty: true, env: { NO_COLOR: "1" } });
      const ui = createClackUi(io, { input });
      const promise = ui.password({ message: "Paste token", validate: validateTokenInput });
      for (const key of keys) {
        await new Promise((r) => setTimeout(r, 15));
        input.write(key);
      }
      return promise;
    };

    const value = await runPass([`${DEPLOY_TOKEN}\r`]);
    expect(value).toBe(DEPLOY_TOKEN);

    await expect(runPass(["\x03"])).rejects.toBeInstanceOf(CancelledError);
  });
});

describe("D8 browser-guided token creation in cf init", () => {
  it("guides creation of deploy, data, and dedicated SQL tokens when env is empty and redacts all of them", async () => {
    const fake = new FakeCloudflare();
    const opened: string[] = [];
    const res = await cf(fake, ["init"], {
      env: {},
      interactive: true,
      openedUrls: opened,
      answers: [
        "y", // open deploy token URL in browser
        DEPLOY_TOKEN, // paste deploy token
        "create", // create dedicated data token
        "y", // open R2 data token URL in browser
        DATA_TOKEN, // paste data token
        "create", // create dedicated read-only SQL token
        "y", // open SQL token URL in browser
        SQL_TOKEN, // paste SQL token
        "guided", // label
        "prod", // project
        "standard", // quota
        "y", // confirm deployment
      ],
    });
    expect(res.code).toBe(0);
    expect(opened).toEqual([
      deployTokenTemplateUrl(),
      dataTokenTemplateUrl(),
      sqlTokenTemplateUrl(),
    ]);
    // The wizard names the three pre-selected permissions so they can be checked on the page.
    expect(res.stderr).toContain(dataTokenTemplateUrl());
    expect(res.stderr).toMatch(
      /Workers R2 Storage Write,\s+Workers R2 Data Catalog Write\s+and\s+Workers R2 SQL Read/,
    );
    expect(fake.workers.size).toBe(3);

    // MCP Worker received the dedicated SQL token; cleanup received DATA_TOKEN; ingest received none.
    const mcpDeploy = fake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-mcp"),
    );
    const jobsDeploy = fake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-jobs"),
    );
    const ingestDeploy = fake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-ingest"),
    );
    expect(mcpDeploy?.secrets?.BASIN_SQL_TOKEN).toBe(SQL_TOKEN);
    expect(jobsDeploy?.secrets?.HAPSU_CATALOG_TOKEN).toBe(DATA_TOKEN);
    // The public Worker gets no secret: its write keys are a plain-text variable (#320).
    expect(ingestDeploy?.secrets).toBeUndefined();
    expect(
      typeof (ingestDeploy?.config?.vars as Record<string, unknown> | undefined)?.INGEST_WRITE_KEYS,
    ).toBe("string");

    // The plan's reproduce note reminds about env vars without ever leaking any token or account ID.
    expect(res.stderr).toContain("CLOUDFLARE_API_TOKEN");
    expect(res.stderr).toContain("HAPSU_DATA_TOKEN");
    expect(res.stderr).toContain("HAPSU_SQL_TOKEN");
    for (const secret of [DEPLOY_TOKEN, DATA_TOKEN, SQL_TOKEN, CF_ACCOUNT]) {
      expect(res.stdout).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
    }
  });

  it("allows choosing --single-token interactively when HAPSU_DATA_TOKEN is missing", async () => {
    const fake = new FakeCloudflare();
    const opened: string[] = [];
    const res = await cf(
      fake,
      [
        "init",
        "--label",
        "eval",
        "--project",
        "p1",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT },
        interactive: true,
        openedUrls: opened,
        answers: [
          "single", // reuse deploy token
          "y", // confirm
        ],
      },
    );
    expect(res.code).toBe(0);
    expect(opened).toEqual([]);
    expect(res.stderr).toContain("Billing Read");
    expect(res.stderr).toContain("Access Edit");
    expect(res.stderr).toContain("--single-token --yes");
    // The end screen repeats the evaluation-only warning, which scrolled off during the deploy.
    expect(res.stdout).toContain(
      "Note: --single-token (evaluation only): your deploy token is stored in the sinks and Workers.\n" +
        "  Rotation runbook: https://kmsbernard.github.io/hapsu/operate/upgrades-and-rotation/\n\nSave this secret now:\n",
    );
    expect(fake.workers.size).toBe(3);
  });

  it("rejects pasting the deploy token into HAPSU_DATA_TOKEN or HAPSU_SQL_TOKEN", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(
      fake,
      [
        "init",
        "--label",
        "dup",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT },
        interactive: true,
        answers: [
          "create", // create dedicated data token
          "n", // do not open browser
          DEPLOY_TOKEN, // accidentally paste deploy token as data token
          "y", // retry
          DATA_TOKEN, // valid separate data token
          "create", // create dedicated SQL token
          "n", // do not open browser
          DEPLOY_TOKEN, // accidentally paste deploy token as SQL token
          "y", // retry
          SQL_TOKEN, // valid separate SQL token
          "y", // confirm deploy
        ],
      },
    );
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("same value as your deploy token");
    expect(res.stderr).not.toContain(DEPLOY_TOKEN);
    expect(res.stdout).not.toContain(DEPLOY_TOKEN);
  });

  it("verifies pasted deploy token and lets the operator retry on invalid token without leaking the bad token", async () => {
    const fake = new FakeCloudflare();
    const badToken = "bad-invalid-deploy-token-999999";
    const opened: string[] = [];
    const res = await cf(
      fake,
      [
        "init",
        "--single-token",
        "--label",
        "retry",
        "--project",
        "p",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: { CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT },
        interactive: true,
        openedUrls: opened,
        answers: [
          "n", // do not open browser
          badToken, // invalid deploy token
          "y", // retry pasting
          DEPLOY_TOKEN, // valid deploy token
          "y", // confirm deployment
        ],
      },
    );
    expect(res.code).toBe(0);
    expect(opened).toEqual([]);
    expect(res.stderr).toContain("Deploy token check failed");
    expect(res.stderr).not.toContain(badToken);
    expect(res.stdout).not.toContain(badToken);
    expect(res.stderr).not.toContain(DEPLOY_TOKEN);
    expect(res.stdout).not.toContain(DEPLOY_TOKEN);
  });

  it("handles browser launch failure gracefully and cancels cleanly on Ctrl+C during password prompt", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init"], {
      env: {},
      interactive: true,
      deps: { openBrowser: async () => false },
      answers: [
        "y", // try opening browser (fails gracefully)
        CANCEL_ANSWER, // Ctrl+C at password prompt
      ],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Could not launch a browser automatically");
    expect(res.stderr).toContain("Setup cancelled. Nothing was created.");
    expect(fake.inventory()).toEqual([]);
  });

  it("non-interactive runs still fail fast with UsageError (exit 2) when tokens are missing", async () => {
    const fake = new FakeCloudflare();
    const opened: string[] = [];
    for (const [argv, opts] of [
      [["init", "--label", "demo"], { interactive: false }],
      [["init", "--label", "demo", "--yes"], { interactive: true }],
      [["init", "--label", "demo", "--json"], { interactive: true }],
      [["init", "--label", "demo"], { interactive: true, env: { CI: "true" } }],
    ] as const) {
      const res = await cf(fake, [...argv], { ...opts, openedUrls: opened });
      expect(res.code).toBe(2);
      expect(res.prompts).toEqual([]);
      expect(res.stderr).toContain("missing deploy token");
    }
    expect(opened).toEqual([]);
  });

  it("Redactor keeps rejected first pasted token masked even after registering the valid token under the same label (P2-1)", () => {
    const r = new Redactor();
    const bad = "rejected-but-real-token-AAAAAAAAAAAA";
    const good = "accepted-real-token-BBBBBBBBBBBBBBBB";
    r.add("deploy", bad);
    r.add("deploy", good);
    expect(r.scrub(`first=${bad} second=${good}`)).toBe("first=<deploy> second=<deploy>");
  });

  it("prints token URL unwrapped outside Clack boxes so copy/click stays intact (P1-4)", () => {
    let err = "";
    const ui = createClackUi(
      {
        env: {},
        stdout: () => {},
        stderr: (t) => {
          err += t;
        },
        interactive: true,
        stderrIsTty: true,
        prompt: async () => "",
        readStdin: async () => "",
        now: () => new Date(),
        sleep: async () => {},
        fetch: globalThis.fetch,
      },
      { columns: 80 },
    );
    const url = deployTokenTemplateUrl();
    ui.link(url);
    const plain = stripVTControlCharacters(err);
    // Entire ~700-char URL must appear verbatim on a single line with zero box borders.
    expect(plain).toContain(url);
    expect(plain).not.toContain("│");
  });

  it("cancels immediately on Ctrl+C in the multi-account picker and reports 401 clearly on invalid pasted token (P2-2)", async () => {
    const fake = new FakeCloudflare();
    fake.accounts = [
      { id: CF_ACCOUNT, name: "Primary" },
      { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "Sandbox" },
    ];
    const cancelled = await cf(fake, ["init"], {
      env: {},
      interactive: true,
      answers: [
        "n", // do not open browser
        DEPLOY_TOKEN, // paste deploy token -> triggers multi-account picker
        CANCEL_ANSWER, // Ctrl+C in account picker
      ],
    });
    expect(cancelled.code).toBe(1);
    expect(cancelled.stderr).toContain("Setup cancelled. Nothing was created.");
    expect(cancelled.prompts.some((p) => p.includes("Try pasting a different deploy token"))).toBe(
      false,
    );

    // Invalid token without --account-id reports 401 rejection, not "0 visible to the token".
    const badToken = "cf_invalid_token_rejected_401_xxxxxxxx";
    const rejected = await cf(fake, ["init"], {
      env: {},
      interactive: true,
      answers: [
        "n", // do not open browser
        badToken, // rejected with 401 on GET /accounts
        "n", // decline retry -> cancel
      ],
    });
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("Cloudflare rejected this token (HTTP 401");
    expect(rejected.stderr).not.toContain("0 visible to the token");
    expect(rejected.stderr).not.toContain(badToken);
    expect(rejected.stderr).toContain("Cloudflare shows the token value once");
  });
});

describe("the pre-filled data token link survives Clack notes at 80 columns", () => {
  // Prompts stay scripted; notes and links go through the real Clack renderer at 80 columns.
  const clackNotes = (io: Io): WizardUi => {
    const clack = createClackUi(io, { columns: 80 });
    return { ...createPromptUi(io), note: clack.note, link: clack.link };
  };
  const expectWholeLink = (output: string) => {
    const lines = stripVTControlCharacters(output).split("\n");
    const url = dataTokenTemplateUrl();
    expect(lines.some((l) => l.trim() === url)).toBe(true);
    // No broken fragment of the URL is left inside a box.
    expect(lines.filter((l) => l.includes("permissionGroupKeys"))).toEqual([url]);
  };

  it("after a rejected paste", async () => {
    const res = await cf(new FakeCloudflare(), ["init"], {
      env: {},
      interactive: true,
      deps: { ui: clackNotes },
      answers: [
        "n", // do not open deploy token URL
        DEPLOY_TOKEN,
        "create", // dedicated data token
        "n", // do not open the data token URL
        "revoked-data-token-000", // rejected paste
        CANCEL_ANSWER, // stop at "Try pasting a different HAPSU_DATA_TOKEN?"
      ],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("HAPSU_DATA_TOKEN check failed");
    expectWholeLink(res.stderr.split("HAPSU_DATA_TOKEN check failed")[1] ?? "");
  });

  it("after the environment token fails", async () => {
    const res = await cf(new FakeCloudflare(), ["init"], {
      env: { CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN, HAPSU_DATA_TOKEN: "revoked-data-token-000" },
      interactive: true,
      deps: { ui: clackNotes },
      answers: [CANCEL_ANSWER],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("HAPSU_DATA_TOKEN check failed");
    expectWholeLink(res.stderr);
  });

  it("in both data token blocker notes", () => {
    for (const blocker of [
      buildPreflightBlocker("data_token_invalid", { accountId: CF_ACCOUNT }),
      classifyStepFailure({
        stepId: "sink_events",
        stepLabel: "create events sink",
        output: "catalog token invalid",
        accountId: CF_ACCOUNT,
      }),
    ]) {
      const { io, err } = fakeIo({ interactive: true, stderrIsTty: true, env: { NO_COLOR: "1" } });
      renderBlockerNote(createClackUi(io, { columns: 80 }), blocker);
      const output = err.join("");
      expectWholeLink(output);
      expect(stripVTControlCharacters(output)).toMatch(/the pre-filled link[\s│]+below/);
      expect(output).toContain(blocker.displayUrl);
    }
  });
});
