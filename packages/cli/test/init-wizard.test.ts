import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  buildInitCommand,
  formatFlagSize,
  isNonInteractiveInit,
  parseSize,
  validateLabel,
  validateProject,
  validateQuotaSize,
  worstCaseUsdPerDay,
} from "../src/cf/init-args.ts";
import { instanceNames } from "../src/cf/naming.ts";
import {
  CANCEL_ANSWER,
  CancelledError,
  createClackUi,
  createPromptUi,
  fitSpinnerLine,
  paint,
  type SpinnerHandle,
  withSpinner,
} from "../src/cf/ui.ts";
import { type CfDeps, Redactor } from "../src/io.ts";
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
const NAME = "hapsu-t1abc123";

function env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    CLOUDFLARE_API_TOKEN: DEPLOY_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: CF_ACCOUNT,
    HAPSU_DATA_TOKEN: DATA_TOKEN,
    HAPSU_SQL_TOKEN: SQL_TOKEN,
    ...extra,
  };
}

function deps(fake: FakeCloudflare, extra: Partial<CfDeps> = {}): CfDeps {
  let counter = 0;
  return {
    wrangler: () => fake.wrangler(),
    dockerAvailable: async () => true,
    randomBytes: (n) => Uint8Array.from({ length: n }, () => (counter++ * 37 + 11) % 256),
    cwd: REPO,
    s3Endpoint: S3,
    ...extra,
  };
}

function cf(
  fake: FakeCloudflare,
  argv: string[],
  options: FakeIoOptions & { deps?: Partial<CfDeps> } = {},
) {
  return run(argv, {
    env: env(),
    fetch: fake.fetch,
    ...options,
    cf: deps(fake, options.deps),
  });
}

describe("guided cf init helpers", () => {
  it("enables guided mode only when BOTH stdin and stderr are TTYs and no non-interactive signal is set", () => {
    expect(isNonInteractiveInit(fakeIo({ interactive: true, stderrIsTty: true }).io, {})).toBe(
      false,
    );
    expect(isNonInteractiveInit(fakeIo({ interactive: false, stderrIsTty: true }).io, {})).toBe(
      true,
    );
    // P1-4: redirected stderr (2>err.log) disables guided mode even when stdin is a TTY.
    expect(isNonInteractiveInit(fakeIo({ interactive: true, stderrIsTty: false }).io, {})).toBe(
      true,
    );
    expect(isNonInteractiveInit(fakeIo({ interactive: true }).io, { json: true })).toBe(true);
    expect(isNonInteractiveInit(fakeIo({ interactive: true }).io, { yes: true })).toBe(true);
    expect(isNonInteractiveInit(fakeIo({ interactive: true, env: { CI: "true" } }).io, {})).toBe(
      true,
    );
    expect(isNonInteractiveInit(fakeIo({ interactive: true, env: { CI: "1" } }).io, {})).toBe(true);
    expect(
      isNonInteractiveInit(
        fakeIo({ interactive: true, env: { HAPSU_NON_INTERACTIVE: "1" } }).io,
        {},
      ),
    ).toBe(true);
    expect(
      isNonInteractiveInit(
        fakeIo({ interactive: true, env: { HAPSU_NON_INTERACTIVE: "true" } }).io,
        {},
      ),
    ).toBe(true);
    expect(isNonInteractiveInit(fakeIo({ interactive: true, env: { CI: "false" } }).io, {})).toBe(
      false,
    );
  });

  it("prices the quota presets' worst case at $0.10/GB, Pipelines sink plus transform", () => {
    // The wizard's preset hints: Light 10 GB, Standard 100 GB and High 500 GB a day.
    expect(worstCaseUsdPerDay(10e9)).toBe(1);
    expect(worstCaseUsdPerDay(100e9)).toBe(10);
    expect(worstCaseUsdPerDay(500e9)).toBe(50);
    expect(worstCaseUsdPerDay(100e6)).toBe(0.01);
  });

  it("validates label, project, and quota sizes consistently", () => {
    expect(validateLabel("prod")).toBeUndefined();
    expect(validateLabel("a1")).toBeUndefined();
    expect(validateLabel("abcdefghijklmnopqr")).toBeUndefined(); // 18 chars
    expect(validateLabel("BAD")).toMatch(/1-18 lowercase/);
    expect(validateLabel("abcdefghijklmnopqrs")).toMatch(/1-18 lowercase/); // 19 chars
    expect(validateLabel("my-prod")).toMatch(/1-18 lowercase/);
    expect(validateLabel("ingest")).toMatch(/reserved/);
    expect(validateLabel("mcp")).toMatch(/reserved/);
    expect(validateLabel("jobs")).toMatch(/reserved/);
    expect(validateLabel("e2e", true)).toBeUndefined();
    expect(validateLabel("toolongtag123", true)).toMatch(/1-12 lowercase/);

    expect(validateProject("default")).toBeUndefined();
    expect(validateProject("my_app-1.prod")).toBeUndefined();
    expect(validateProject("bad project")).toMatch(/1-64/);
    expect(validateProject("")).toMatch(/1-64/);

    expect(validateQuotaSize("quota-daily", "50GB")).toBeUndefined();
    expect(validateQuotaSize("quota-hourly", "500MB")).toBeUndefined();
    expect(validateQuotaSize("quota-daily", "500")).toMatch(/at least 1KB/);
    expect(validateQuotaSize("quota-daily", "nope")).toMatch(/at least 1KB/);
  });

  it("formatFlagSize round-trips losslessly through parseSize (P2-4)", () => {
    for (const bytes of [1_000, 1_500, 999_999, 1_234_567, 50e6, 12e9, 100e9, 2e12]) {
      const formatted = formatFlagSize(bytes);
      expect(parseSize("quota-daily", formatted)).toBe(bytes);
    }
    expect(formatFlagSize(100e9)).toBe("100GB");
    expect(formatFlagSize(12e9)).toBe("12GB");
    expect(formatFlagSize(50e6)).toBe("50MB");
    expect(formatFlagSize(1_234_567)).toBe("1234567");
    expect(formatFlagSize(999_999)).toBe("999999");
  });

  it("builds reproducible non-interactive commands without secrets", () => {
    const cmd = buildInitCommand({
      label: "prod",
      project: "my-app",
      quota: { dailyBytes: 10e9, hourlyBytes: 2e9 },
      defaultQuota: { dailyBytes: 100e9, hourlyBytes: 12e9 },
      singleToken: true,
      verifyTimeoutSeconds: 120,
      teardownOnFailure: false,
      dryRun: false,
      yes: true,
    });
    expect(cmd).toBe(
      "hapsu init --label prod --project my-app --quota-daily 10GB --quota-hourly 2GB --single-token --yes",
    );
    expect(cmd).not.toContain(DEPLOY_TOKEN);
    expect(cmd).not.toContain(CF_ACCOUNT);
  });

  it("Redactor scrubs dynamically added secrets without recreating io or ui (P2-1 / P2-8)", () => {
    const { io, err } = fakeIo({ interactive: true, stderrIsTty: true, env: { NO_COLOR: "1" } });
    const redactor = new Redactor({ token: DEPLOY_TOKEN });
    const wrapped = redactor.wrap(io);
    const ui = createClackUi(wrapped, {
      scrub: (s) => redactor.scrub(s),
      columns: 80,
    });

    // Add a secret after UI construction (simulates late accountId / pasted token).
    const lateSecret = "0123456789abcdef0123456789abcdef";
    redactor.add("account", lateSecret);

    // Put the secret right across the 80-column wrap boundary inside a Clack note() box!
    const longLine = `${"a".repeat(60)}/accounts/${lateSecret}/workers`;
    ui.intro("hapsu init");
    ui.info(`deploy=${DEPLOY_TOKEN}`);
    ui.note(longLine, "Long line wrap test");
    ui.outro("Done");

    const rendered = err.join("");
    expect(rendered).toContain("<token>");
    // Pre-render scrubbing replaces the secret BEFORE Clack wraps at 80 columns, so the placeholder
    // itself may wrap across lines while the box borders stay perfectly aligned.
    expect(rendered.replace(/[│\s]/g, "")).toContain("<account>");
    expect(rendered).not.toContain(DEPLOY_TOKEN);
    expect(rendered).not.toContain(lateSecret);
    expect(rendered).not.toContain(lateSecret.slice(0, 16));
  });

  it("paint respects stderr TTY independently of stdout and honors NO_COLOR", () => {
    const ttyIo = fakeIo({ interactive: true, stderrIsTty: true, env: {} }).io;
    expect(paint(ttyIo, "green", "ok")).toContain("\x1b[");

    const noColorIo = fakeIo({ interactive: true, stderrIsTty: true, env: { NO_COLOR: "1" } }).io;
    expect(paint(noColorIo, "green", "ok")).toBe("ok");

    const nonTtyStderrIo = fakeIo({ interactive: true, stderrIsTty: false, env: {} }).io;
    expect(paint(nonTtyStderrIo, "green", "ok")).toBe("ok");
  });

  it("fitSpinnerLine trims long messages so animated rows never wrap", () => {
    const long = "Deploying a very long Worker name with extra status detail ".repeat(3);
    const fitted = fitSpinnerLine(long, 60);
    expect(fitted.length).toBeLessThanOrEqual(45);
    expect(fitted.endsWith("…")).toBe(true);
  });

  it("rail spinner never enters stdin raw mode and stops cleanly on stop/error/cancel (P1-1)", async () => {
    const { io, err } = fakeIo({ interactive: true, stderrIsTty: true, env: { NO_COLOR: "1" } });
    const ui = createClackUi(io, { columns: 80 });
    const spin = ui.spinner("Deploying Worker...");
    // Stopping immediately clears the timer and restores the cursor.
    spin.stop("Deployed Worker");
    // Repeated settle calls are idempotent.
    spin.error("should be ignored");
    const output = err.join("");
    expect(output).toContain("Deploying Worker");
    expect(output).toContain("Deployed Worker");
    expect(output).toContain("\x1b[?25h");
    expect(output).not.toContain("should be ignored");

    // withSpinner stops with error when fn throws (P1-2).
    await expect(
      withSpinner(
        ui,
        "Running check",
        async () => {
          throw new Error("boom");
        },
        { onError: () => "Check crashed" },
      ),
    ).rejects.toThrow("boom");
    expect(err.join("")).toContain("Check crashed");

    // SIGINT during a standalone spinner restores the cursor and exits 130 (P2-A).
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      const { io: sigIo, err: sigErr } = fakeIo({
        interactive: true,
        stderrIsTty: true,
        env: { NO_COLOR: "1" },
      });
      const sigUi = createClackUi(sigIo, { columns: 80 });
      sigUi.spinner("Checking preflight...");
      process.emit("SIGINT");
      const sigOut = sigErr.join("");
      expect(sigOut).toContain("\x1b[?25l");
      expect(sigOut).toContain("\x1b[?25h");
      expect(sigOut).toContain("Interrupted");
      expect(exitSpy).toHaveBeenCalledWith(130);
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("SIGINT during guided applyInit cancels spinner, prints resume hint, and exits 130 (P2-B)", async () => {
    const fake = new FakeCloudflare();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let releaseStep: (() => void) | undefined;
    const baseWrangler = fake.wrangler();
    try {
      const promise = cf(fake, ["init", "--name", NAME], {
        interactive: true,
        answers: ["billing", "light", "y"],
        deps: {
          wrangler: () => ({
            display: baseWrangler.display,
            async run(args, opts) {
              if (args[0] === "r2" && args[1] === "bucket" && args[2] === "create") {
                process.emit("SIGINT");
                await new Promise<void>((resolve) => {
                  releaseStep = resolve;
                  resolve();
                });
              }
              return baseWrangler.run(args, opts);
            },
          }),
        },
      });
      const res = await promise;
      expect(exitSpy).toHaveBeenCalledWith(130);
      expect(res.stderr).toContain("Interrupted");
      expect(res.stderr).toContain(
        `hapsu init --name ${NAME} --project billing --quota-daily 10GB --quota-hourly 2GB`,
      );
      expect(releaseStep).toBeDefined();
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("Ctrl+C mid-deploy delivered twice (npx forwards it) still lists what exists and how to resume or remove it (F3)", async () => {
    const fake = new FakeCloudflare();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const baseWrangler = fake.wrangler();
    let sent = false;
    let listenersDuringNote = -1;
    try {
      const res = await cf(fake, ["init", "--name", NAME], {
        interactive: true,
        answers: ["", "standard", "y"],
        deps: {
          wrangler: () => ({
            display: baseWrangler.display,
            async run(args, opts) {
              if (args[0] === "deploy" && !sent) {
                sent = true;
                process.emit("SIGINT"); // from the terminal
                listenersDuringNote = process.listenerCount("SIGINT");
                process.emit("SIGINT"); // forwarded by npm: ignored, never the default action
              }
              return baseWrangler.run(args, opts);
            },
          }),
        },
      });
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(130);
      // A listener stays installed, so a second SIGINT cannot fall back to Node's default kill.
      expect(listenersDuringNote).toBeGreaterThan(0);
      expect(res.stderr).toMatch(/Confirmed so far \(\d+\):\n {2}/);
      expect(res.stderr).toContain("The step in progress may also have completed.");
      expect(res.stderr).toContain(`bucket      ${NAME}`);
      expect(res.stderr).toContain(`Resume:    hapsu init --name ${NAME}`);
      expect(res.stderr).toContain(`Tear down: hapsu teardown --name ${NAME}`);
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("createClackUi handles real PassThrough text, select, confirm, and Ctrl+C cancel", async () => {
    const runClack = async (
      keys: string[],
      fn: (ui: ReturnType<typeof createClackUi>) => Promise<unknown>,
    ) => {
      const input = new PassThrough();
      const { io } = fakeIo({ interactive: true, stderrIsTty: true, env: { NO_COLOR: "1" } });
      const ui = createClackUi(io, { input });
      const promise = fn(ui);
      for (const key of keys) {
        await new Promise((r) => setTimeout(r, 15));
        input.write(key);
      }
      return promise;
    };

    const textAnswer = await runClack(["\r"], (ui) =>
      ui.text({ message: "Label", defaultValue: "cf", validate: validateLabel }),
    );
    expect(textAnswer).toBe("cf");

    const confirmAnswer = await runClack(["\r"], (ui) =>
      ui.confirm({ message: "Proceed?", initialValue: true }),
    );
    expect(confirmAnswer).toBe(true);

    const selectAnswer = await runClack(["\x1b[B", "\r"], (ui) =>
      ui.select({
        message: "Quota",
        options: [
          { value: "standard", label: "Standard" },
          { value: "light", label: "Light" },
        ],
      }),
    );
    expect(selectAnswer).toBe("light");

    await expect(
      runClack(["\x03"], (ui) => ui.text({ message: "Label", defaultValue: "cf" })),
    ).rejects.toBeInstanceOf(CancelledError);
  });

  it("fallback select never exposes raw account IDs in prompt defaults or errors (P2-2)", async () => {
    const secretAccountA = "11111111111111111111111111111111";
    const secretAccountB = "22222222222222222222222222222222";
    const { io, err, prompts } = fakeIo({
      interactive: true,
      answers: ["invalid", "2"],
    });
    const ui = createPromptUi(io);
    const picked = await ui.select({
      message: "Select Cloudflare account",
      options: [
        { value: secretAccountA, label: "Sandbox", hint: "111111...1111" },
        { value: secretAccountB, label: "Production", hint: "222222...2222" },
      ],
    });
    expect(picked).toBe(secretAccountB);
    expect(prompts.join("\n")).not.toContain(secretAccountA);
    expect(prompts.join("\n")).not.toContain(secretAccountB);
    expect(err.join("\n")).not.toContain(secretAccountA);
    expect(err.join("\n")).not.toContain(secretAccountB);
  });
});

describe("guided cf init (interactive terminal)", () => {
  it("runs preflight first and offers inline repair before setup questions when preflight fails", async () => {
    const fake = new FakeCloudflare();
    fake.deny.add("/pipelines/");
    const res = await cf(fake, ["init"], {
      interactive: true,
      answers: ["stop"],
    });
    expect(res.code).toBe(1);
    expect(res.prompts).toHaveLength(1);
    expect(res.prompts[0]).toContain("fix the deploy token");
    expect(res.stderr).toContain("Preflight checks");
    expect(res.stderr).toContain("Pipelines");
    expect(res.stderr).toContain("Nothing was created");
    expect(fake.inventory()).toEqual([]);
  });

  it("stops the preflight spinner cleanly when a network probe throws (P1-2)", async () => {
    const fake = new FakeCloudflare();
    const events: string[] = [];
    const failingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/pipelines/v1/streams")) {
        throw new TypeError("fetch failed");
      }
      return fake.fetch(input, init);
    };
    const res = await run(["init"], {
      env: env(),
      fetch: failingFetch,
      interactive: true,
      cf: deps(fake, {
        ui: (io, opts) => {
          const base = createPromptUi(io, opts);
          return {
            ...base,
            spinner(label): SpinnerHandle {
              events.push(`start:${label}`);
              const inner = base.spinner(label);
              return {
                stop(text) {
                  events.push(`stop:${text ?? label}`);
                  inner.stop(text);
                },
                error(text) {
                  events.push(`error:${text ?? label}`);
                  inner.error(text);
                },
                cancel(text) {
                  events.push(`cancel:${text ?? label}`);
                  inner.cancel(text);
                },
              };
            },
          };
        },
      }),
    });
    expect(res.code).toBe(1);
    expect(events).toContain("start:Running read-only preflight checks...");
    expect(events).toContain("error:Preflight check failed");
  });

  it("validates explicit bad flags before any network request or prompt", async () => {
    const fake = new FakeCloudflare();
    const badLabel = await cf(fake, ["init", "--label", "BAD"], { interactive: true });
    expect(badLabel.code).toBe(2);
    expect(badLabel.prompts).toEqual([]);
    expect(fake.api).toEqual([]);

    const both = await cf(fake, ["init", "--name", NAME, "--label", "ok"], { interactive: true });
    expect(both.code).toBe(2);
    expect(both.prompts).toEqual([]);
    expect(fake.api).toEqual([]);

    const badProject = await cf(fake, ["init", "--project", "bad project"], { interactive: true });
    expect(badProject.code).toBe(2);
    expect(badProject.prompts).toEqual([]);
    expect(fake.api).toEqual([]);
  });

  it("walks through prompts with an explicit label and prints a reproducible CLI command", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init"], {
      interactive: true,
      answers: ["demo", "", "", ""],
    });
    expect(res.code).toBe(0);
    expect(res.prompts).toHaveLength(4);
    expect(res.prompts[0]).toContain("Instance label");
    expect(res.prompts[1]).toContain("project_id");
    expect(res.prompts[2]).toContain("Per-write-key ingest cap");
    expect(res.prompts[3]).toContain("Proceed with deployment?");
    expect(res.stderr).toContain("Preflight checks");
    expect(res.stderr).toContain("Deployment plan");
    expect(res.stdout).toContain("Hapsu instance hapsu-demo is ready");
    expect(res.stdout).toContain("(project: default; shown again any time");
    expect(res.stdout).toContain("Write key   hk_");
    // The plan box shows the CLI command before the confirmation; the end screen does not repeat it.
    expect(res.stderr).toContain("hapsu init --label demo --yes");
    expect(res.stdout).not.toContain("hapsu init --label");
    for (const secret of [DEPLOY_TOKEN, DATA_TOKEN, SQL_TOKEN, CF_ACCOUNT]) {
      expect(res.stdout).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
    }
  });

  it("re-prompts in guided mode when the entered label is already taken (§3.4)", async () => {
    const fake = new FakeCloudflare();
    fake.buckets.set("hapsu-taken", new Set());
    fake.seedBucketMarker("hapsu-taken", "hapsu-taken", false);
    // hapsu-taken is partial (bucket only): declining to continue it asks for another label.
    const res = await cf(fake, ["init"], {
      interactive: true,
      answers: ["taken", "n", "fresh", "", "", "y"],
    });
    expect(res.code).toBe(0);
    expect(res.prompts[1]).toContain(
      "hapsu-taken is a partial instance in this account. Continue setting it up?",
    );
    expect(res.stdout).toContain("Hapsu instance hapsu-fresh is ready");
    expect(fake.calls.some((c) => String(c.config?.name).startsWith("hapsu-taken-"))).toBe(false);
  });

  it("states the label rule in the label prompt before anything is typed (F1)", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init"], {
      interactive: true,
      answers: ["demo", "app", "standard", "n"],
    });
    expect(res.prompts[0]).toContain(
      "Instance label: 1-18 lowercase letters or digits, no hyphen or underscore, not ingest/mcp/jobs (creates hapsu-<label>, e.g. prod)",
    );
  });

  it("offers to continue a partial instance whose label is typed, still behind Proceed (F4/F5)", async () => {
    const partial = () => {
      const fake = new FakeCloudflare();
      fake.buckets.set("hapsu-half", new Set());
      fake.seedBucketMarker("hapsu-half", "hapsu-half", false);
      return fake;
    };
    // Yes to "Continue?" then No at Proceed: nothing is deployed or created.
    const declinedFake = partial();
    const before = declinedFake.inventory();
    const declined = await cf(declinedFake, ["init"], {
      interactive: true,
      answers: ["half", "y", "app", "standard", "n"],
    });
    expect(declined.code).toBe(1);
    expect(declined.stderr).toContain(
      "found 1 partial instance in this account (hapsu-half). To resume it, type its label below",
    );
    expect(declined.prompts.slice(0, 3)).toEqual([
      expect.stringContaining("Instance label"),
      expect.stringContaining(
        "hapsu-half is a partial instance in this account. Continue setting it up?",
      ),
      expect.stringContaining("Initial project_id"),
    ]);
    const continuing = declined.stderr.indexOf("Continuing hapsu-half: 2 of ");
    expect(continuing).toBeGreaterThan(-1);
    expect(declined.stderr).toContain("already done (create R2 bucket, write bucket marker)");
    const t = declined.transcript;
    expect(t.indexOf("Continuing hapsu-half")).toBeLessThan(t.indexOf("? Initial project_id"));
    expect(declined.prompts.at(-1)).toContain("Proceed with deployment?");
    expect(declinedFake.inventory()).toEqual(before);
    expect(declinedFake.calls.some((c) => c.args[0] === "deploy")).toBe(false);

    // Yes at Proceed continues hapsu-half like `init --name hapsu-half`.
    const fake = partial();
    const res = await cf(fake, ["init"], {
      interactive: true,
      answers: ["half", "y", "app", "standard", "y"],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("hapsu init --name hapsu-half");
    expect(res.stdout).toContain("Hapsu instance hapsu-half is ready");
  });

  it("refuses to continue a typed partial label whose marker names another instance", async () => {
    const fake = new FakeCloudflare();
    fake.buckets.set("hapsu-half", new Set());
    fake.seedBucketMarker("hapsu-half", "hapsu-other", false);
    const res = await cf(fake, ["init"], {
      interactive: true,
      answers: ["half", "y"],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Refusing to continue hapsu-half");
    expect(fake.calls.some((c) => c.args[0] === "deploy")).toBe(false);
  });

  it("applies custom label, project, and custom quotas and re-prompts on invalid input", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init"], {
      interactive: true,
      answers: [
        "BAD_LABEL",
        "prod",
        "bad project!",
        "analytics-v1",
        "custom",
        "500",
        "50GB",
        "nope",
        "6GB",
        "y",
      ],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("invalid: Use 1-18 lowercase");
    expect(res.stderr).toContain("invalid: Use 1-64");
    expect(res.stderr).toContain("invalid: --quota-daily");
    expect(res.stderr).toContain("invalid: --quota-hourly");
    expect(
      res.prompts.some((p) => p.startsWith("Daily ingest cap per write key (UTC day, e.g. 50GB)")),
    ).toBe(true);
    expect(
      res.prompts.some((p) => p.startsWith("Hourly ingest cap per write key (UTC hour, e.g. 6GB)")),
    ).toBe(true);

    const ingestDeploy = fake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-ingest"),
    );
    expect(String(ingestDeploy?.config?.name)).toBe("hapsu-prod-ingest");
    const vars = (ingestDeploy?.config?.vars ?? {}) as Record<string, string>;
    expect(vars.QUOTA_DAILY_BYTES).toBe(String(50e9));
    expect(vars.QUOTA_HOURLY_BYTES).toBe(String(6e9));
    const keys = JSON.parse(vars.INGEST_WRITE_KEYS ?? "{}") as Record<string, string>;
    expect(Object.values(keys)).toEqual(["analytics-v1"]);
    expect(res.stderr).toContain(
      "hapsu init --label prod --project analytics-v1 --quota-daily 50GB --quota-hourly 6GB --yes",
    );
  });

  it("applies light and high quota presets directly", async () => {
    const lightFake = new FakeCloudflare();
    const lightRes = await cf(lightFake, ["init", "--label", "dev", "--project", "p1"], {
      interactive: true,
      answers: ["light", "y"],
    });
    expect(lightRes.code).toBe(0);
    const lightIngest = lightFake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-ingest"),
    );
    const lightVars = (lightIngest?.config?.vars ?? {}) as Record<string, string>;
    expect(lightVars.QUOTA_DAILY_BYTES).toBe(String(10e9));
    expect(lightVars.QUOTA_HOURLY_BYTES).toBe(String(2e9));

    const highFake = new FakeCloudflare();
    const highRes = await cf(highFake, ["init", "--label", "scale", "--project", "p2"], {
      interactive: true,
      answers: ["high", "y"],
    });
    expect(highRes.code).toBe(0);
    const highIngest = highFake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-ingest"),
    );
    const highVars = (highIngest?.config?.vars ?? {}) as Record<string, string>;
    expect(highVars.QUOTA_DAILY_BYTES).toBe(String(500e9));
    expect(highVars.QUOTA_HOURLY_BYTES).toBe(String(60e9));
  });

  it("skips questions whose flags were already provided (partial flags)", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--label", "part", "--quota-daily", "40GB"], {
      interactive: true,
      answers: ["web", "4GB", "y"],
    });
    expect(res.code).toBe(0);
    expect(res.prompts).toHaveLength(3);
    expect(res.prompts[0]).toContain("project_id");
    expect(res.prompts[1]).toContain("Hourly ingest cap");
    expect(res.prompts[2]).toContain("Proceed with deployment?");
    const ingest = fake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-ingest"),
    );
    const vars = (ingest?.config?.vars ?? {}) as Record<string, string>;
    expect(vars.QUOTA_DAILY_BYTES).toBe(String(40e9));
    expect(vars.QUOTA_HOURLY_BYTES).toBe(String(4e9));
  });

  it("when all config flags are provided in a terminal, asks only for confirmation", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(
      fake,
      [
        "init",
        "--label",
        "full",
        "--project",
        "shop",
        "--quota-daily",
        "25GB",
        "--quota-hourly",
        "5GB",
      ],
      { interactive: true, answers: ["y"] },
    );
    expect(res.code).toBe(0);
    expect(res.prompts).toHaveLength(1);
    expect(res.prompts[0]).toContain("Proceed with deployment?");
  });

  it("cancels cleanly without creating resources when declining confirmation or pressing Ctrl+C", async () => {
    const declinedFake = new FakeCloudflare();
    const declined = await cf(declinedFake, ["init"], {
      interactive: true,
      answers: ["demo", "app", "standard", "n"],
    });
    expect(declined.code).toBe(1);
    // F2: no back-navigation; the No path says the questions are asked again.
    expect(declined.stderr).toContain(
      "Setup cancelled. Nothing was created. Run `hapsu init` again to answer the questions again, or run the CLI command above to skip them.",
    );
    // The command the clause points to is in the plan shown right before the last question.
    expect(declined.stderr).toContain("CLI command  hapsu init --label demo --project app");
    expect(declined.prompts.at(-1)).toContain("Proceed with deployment?");
    expect(declinedFake.inventory()).toEqual([]);

    const ctrlCFake = new FakeCloudflare();
    const cancelled = await cf(ctrlCFake, ["init"], {
      interactive: true,
      answers: ["demo", CANCEL_ANSWER],
    });
    expect(cancelled.code).toBe(1);
    expect(cancelled.stderr).toContain("Setup cancelled. Nothing was created.");
    expect(ctrlCFake.inventory()).toEqual([]);
  });

  it("offers an interactive account picker when multiple accounts exist and notes CLOUDFLARE_ACCOUNT_ID (P2-3)", async () => {
    const fake = new FakeCloudflare();
    const otherAccount = "fedcba9876543210fedcba9876543210";
    fake.accounts = [
      { id: otherAccount, name: "Personal Sandbox" },
      { id: CF_ACCOUNT, name: "Production Org" },
    ];
    const res = await cf(
      fake,
      [
        "init",
        "--label",
        "multi",
        "--project",
        "app",
        "--quota-daily",
        "10GB",
        "--quota-hourly",
        "2GB",
      ],
      {
        env: env({ CLOUDFLARE_ACCOUNT_ID: undefined }),
        interactive: true,
        answers: ["2", "y"],
      },
    );
    expect(res.code).toBe(0);
    expect(res.prompts[0]).toContain("Select Cloudflare account");
    expect(res.stderr).toContain("Personal Sandbox");
    expect(res.stderr).toContain("Production Org");
    // Neither raw account ID leaks into prompts or output.
    expect(res.prompts[0]).not.toContain(otherAccount);
    expect(res.prompts[0]).not.toContain(CF_ACCOUNT);
    expect(res.stderr).toContain("Set CLOUDFLARE_ACCOUNT_ID first");
    expect(res.stdout).not.toContain(CF_ACCOUNT);
    expect(fake.workers.size).toBe(3);

    // Non-interactive mode with multiple accounts still refuses with UsageError (exit 2).
    const nonInteractive = await cf(fake, ["init", "--label", "multi2", "--yes"], {
      env: env({ CLOUDFLARE_ACCOUNT_ID: undefined }),
      interactive: true,
    });
    expect(nonInteractive.code).toBe(2);
    expect(nonInteractive.prompts).toEqual([]);
    expect(nonInteractive.stderr).toContain("cannot pick the Cloudflare account (2 visible");
  });

  it("interactive --dry-run asks config questions, shows the plan before outro, and creates nothing", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--dry-run"], {
      interactive: true,
      answers: ["preview", "demo", "light"],
    });
    expect(res.code).toBe(0);
    expect(res.prompts).toHaveLength(3);
    expect(res.prompts.some((p) => p.includes("Proceed"))).toBe(false);
    expect(res.stdout).toContain("Plan for hapsu-preview ");
    expect(res.stdout).toContain(
      "hapsu init --label preview --project demo --quota-daily 10GB --quota-hourly 2GB --dry-run --yes",
    );
    expect(fake.inventory()).toEqual([]);
  });

  it("complete instance on interactive --name exits 0 without asking questions", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);

    const rerun = await cf(fake, ["init", "--name", NAME], { interactive: true });
    expect(rerun.code).toBe(0);
    expect(rerun.prompts).toEqual([]);
    expect(rerun.stderr).toContain("already complete");
  });

  it("repairing catalog drift on a live instance skips project/quota questions and preserves Workers", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--name", NAME, "--yes"])).code).toBe(0);
    const n = instanceNames(NAME);
    const cat = fake.catalogs.get(n.bucket);
    if (cat) cat.age = "7d";
    const beforeIngestSecrets = { ...fake.workers.get(n.worker.ingest)?.secrets };

    const repair = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["y"],
    });
    expect(repair.code).toBe(0);
    expect(repair.prompts).toHaveLength(1);
    expect(repair.prompts[0]).toContain("Proceed with deployment?");
    expect(fake.catalogs.get(n.bucket)?.age).toBe("1d");
    expect(fake.workers.get(n.worker.ingest)?.secrets).toEqual(beforeIngestSecrets);
  });

  it("preserves chosen project and quota in the failure resume command (P2-3)", async () => {
    const fake = new FakeCloudflare();
    fake.failWrangler = (args) => (args[0] === "deploy" ? "deploy boom" : undefined);
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["billing", "light", "y", CANCEL_ANSWER],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `hapsu init --name ${NAME} --project billing --quota-daily 10GB --quota-hourly 2GB`,
    );
    // Ctrl+C at failure teardown prompt keeps partial resources safely.
    expect(fake.buckets.has(NAME)).toBe(true);
  });

  it("guided + --teardown-on-failure tears down automatically without asking for name when Stop & tear down is explicitly chosen", async () => {
    const fake = new FakeCloudflare();
    fake.failWrangler = (args) => (args[0] === "deploy" ? "deploy boom" : undefined);
    const res = await cf(fake, ["init", "--name", NAME, "--teardown-on-failure"], {
      interactive: true,
      // project, quota, confirm deploy, then explicitly pick "3" (Stop here and tear down (--teardown-on-failure)).
      answers: ["", "standard", "y", "3"],
    });
    expect(res.code).toBe(1);
    // Recovery menu ran first, and choosing Stop & tear down skipped the typed-name confirmation.
    expect(res.prompts.some((p) => p.includes("Tear down"))).toBe(false);
    expect(fake.inventory().filter((r) => r.includes("abc123"))).toEqual([]);
  });
});

describe("non-interactive & agent parity for cf init", () => {
  const nonInteractiveCases: [string, string[], FakeIoOptions][] = [
    ["non-TTY stdin", ["init", "--label", "agent"], { interactive: false }],
    [
      "TTY stdin with redirected stderr (P1-4)",
      ["init", "--label", "agent"],
      { interactive: true, stderrIsTty: false },
    ],
    ["TTY with --yes", ["init", "--label", "agent", "--yes"], { interactive: true }],
    ["TTY with -y", ["init", "--label", "agent", "-y"], { interactive: true }],
    ["TTY with --json", ["init", "--label", "agent", "--json"], { interactive: true }],
    [
      "TTY with CI=true",
      ["init", "--label", "agent"],
      { interactive: true, env: env({ CI: "true" }) },
    ],
    [
      "TTY with HAPSU_NON_INTERACTIVE=1",
      ["init", "--label", "agent"],
      { interactive: true, env: env({ HAPSU_NON_INTERACTIVE: "1" }) },
    ],
  ];

  it.each(nonInteractiveCases)(
    "%s never prompts and deploys cleanly",
    async (_case, argv, opts) => {
      const fake = new FakeCloudflare();
      const res = await cf(fake, argv, opts);
      expect(res.code).toBe(0);
      expect(res.prompts).toEqual([]);
      expect(fake.workers.size).toBe(3);
      if (argv.includes("--json")) {
        const data = JSON.parse(res.stdout) as { ok: boolean; instance: string };
        expect(data.ok).toBe(true);
        expect(data.instance).toBe("hapsu-agent");
      }
    },
  );

  it.each(nonInteractiveCases)(
    "%s never prompts for teardown on failure either (P1-3 / P1-4)",
    async (_case, argv, opts) => {
      const fake = new FakeCloudflare();
      fake.failWrangler = (args) => (args[0] === "deploy" ? "deploy failed" : undefined);
      const res = await cf(fake, argv, opts);
      expect(res.code).toBe(1);
      expect(res.prompts).toEqual([]);
      expect(fake.buckets.size).toBe(1);
    },
  );

  it("reproducible command emitted by guided mode executes cleanly with identical settings", async () => {
    const guidedFake = new FakeCloudflare();
    const guided = await cf(guidedFake, ["init"], {
      interactive: true,
      answers: ["repro", "billing", "light", "y"],
    });
    expect(guided.code).toBe(0);
    const match = /CLI command +(hapsu init .+? --yes)/.exec(guided.stderr);
    expect(match?.[1]).toBe(
      "hapsu init --label repro --project billing --quota-daily 10GB --quota-hourly 2GB --yes",
    );

    const cmdLine = match?.[1] ?? "";
    const argv = cmdLine.replace(/^hapsu\s+/, "").split(/\s+/);
    const replayFake = new FakeCloudflare();
    const replay = await run(argv, {
      env: env(),
      fetch: replayFake.fetch,
      interactive: true,
      cf: deps(replayFake),
    });
    expect(replay.code).toBe(0);
    expect(replay.prompts).toEqual([]);
    const ingest = replayFake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-ingest"),
    );
    const ingestVars = (ingest?.config?.vars ?? {}) as Record<string, string>;
    expect(ingestVars.QUOTA_DAILY_BYTES).toBe(String(10e9));
    expect(ingestVars.QUOTA_HOURLY_BYTES).toBe(String(2e9));
    const keys = JSON.parse(ingestVars.INGEST_WRITE_KEYS ?? "{}") as Record<string, string>;
    expect(Object.values(keys)).toEqual(["billing"]);
  });
});

describe("guided init: the ingest cap of a resumed run (N3)", () => {
  /** A partial instance an earlier run left: bucket and marker only, no ingest Worker yet. */
  const partial = () => {
    const fake = new FakeCloudflare();
    fake.buckets.set("hapsu-half", new Set());
    fake.seedBucketMarker("hapsu-half", "hapsu-half", false);
    return fake;
  };
  const ingestVars = (fake: FakeCloudflare) => {
    const ingest = fake.calls.find(
      (c) => c.args[0] === "deploy" && String(c.config?.name).endsWith("-ingest"),
    );
    return (ingest?.config?.vars ?? {}) as Record<string, string>;
  };
  const NOT_PRESELECTED =
    "Choose an ingest cap: the ingest Worker is not deployed, so no earlier cap is preselected.";

  it("typed-label resume: no bound is preselected, and Enter asks again", async () => {
    const fake = partial();
    const res = await cf(fake, ["init"], {
      interactive: true,
      // label, continue, project, Enter at the ingest cap, then Light, Proceed.
      answers: ["half", "y", "app", "", "light", "y"],
    });
    expect(res.code).toBe(0);
    const bound = res.prompts.filter((p) => p.includes("Per-write-key ingest cap"));
    expect(bound).toHaveLength(2);
    // The first option is the one Enter lands on, and it chooses nothing.
    expect(bound[0]).toContain("[1]");
    expect(res.stderr).toContain(
      "1) Choose an ingest cap below (the ingest Worker is not deployed, so no earlier cap is preselected)",
    );
    expect(res.stderr).toContain(NOT_PRESELECTED);
    expect(res.stderr).toContain("2) Standard — 100 GB/day · 12 GB/hour");
    expect(ingestVars(fake).QUOTA_DAILY_BYTES).toBe(String(10e9));
    expect(ingestVars(fake).QUOTA_HOURLY_BYTES).toBe(String(2e9));
    expect(res.stderr).toContain(
      "hapsu init --name hapsu-half --project app --quota-daily 10GB --quota-hourly 2GB",
    );
  });

  it("init --name resume: no bound is preselected, and Enter asks again", async () => {
    const fake = partial();
    const res = await cf(fake, ["init", "--name", "hapsu-half"], {
      interactive: true,
      answers: ["app", "", "light", "y"],
    });
    expect(res.code).toBe(0);
    expect(res.prompts.filter((p) => p.includes("Per-write-key ingest cap"))).toHaveLength(2);
    expect(res.stderr).toContain(NOT_PRESELECTED);
    expect(ingestVars(fake).QUOTA_DAILY_BYTES).toBe(String(10e9));
    expect(ingestVars(fake).QUOTA_HOURLY_BYTES).toBe(String(2e9));
  });

  it("init --name resume with one size flag: the other size has no default", async () => {
    const fake = partial();
    const res = await cf(fake, ["init", "--name", "hapsu-half", "--quota-daily", "10GB"], {
      interactive: true,
      answers: ["app", "", "2GB", "y"],
    });
    expect(res.code).toBe(0);
    const hourly = res.prompts.filter((p) => p.includes("Hourly ingest cap"));
    expect(hourly).toHaveLength(2);
    expect(hourly[0]).not.toContain("[12GB]");
    expect(res.stderr).toContain("invalid: --quota-hourly");
    expect(ingestVars(fake).QUOTA_HOURLY_BYTES).toBe(String(2e9));
  });

  it("the resume command's quota flags carry the bound, on both paths, with no question", async () => {
    const flags = ["--quota-daily", "10GB", "--quota-hourly", "2GB"];
    const byName = partial();
    const named = await cf(byName, ["init", "--name", "hapsu-half", ...flags], {
      interactive: true,
      answers: ["app", "y"],
    });
    expect(named.code).toBe(0);
    expect(named.prompts.some((p) => p.includes("Per-write-key ingest cap"))).toBe(false);
    expect(ingestVars(byName).QUOTA_DAILY_BYTES).toBe(String(10e9));
    expect(ingestVars(byName).QUOTA_HOURLY_BYTES).toBe(String(2e9));

    const byLabel = partial();
    const typed = await cf(byLabel, ["init", ...flags], {
      interactive: true,
      answers: ["half", "y", "app", "y"],
    });
    expect(typed.code).toBe(0);
    expect(typed.prompts.some((p) => p.includes("Per-write-key ingest cap"))).toBe(false);
    expect(ingestVars(byLabel).QUOTA_DAILY_BYTES).toBe(String(10e9));
  });

  it("a deployed ingest Worker keeps its bound, with no question", async () => {
    const fake = new FakeCloudflare();
    expect(
      (
        await cf(fake, ["init", "--label", "dev", "--project", "p1"], {
          interactive: true,
          answers: ["light", "y"],
        })
      ).code,
    ).toBe(0);
    fake.pipelines.clear();
    const res = await cf(fake, ["init", "--name", "hapsu-dev"], {
      interactive: true,
      answers: ["y", "n"],
    });
    expect(res.code).toBe(0);
    expect(res.prompts.some((p) => p.includes("Per-write-key ingest cap"))).toBe(false);
    const vars = fake.workers.get("hapsu-dev-ingest")?.config.vars as Record<string, string>;
    expect(vars.QUOTA_DAILY_BYTES).toBe(String(10e9));
  });

  it("a new instance keeps Standard preselected", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["app", "", "y"],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).not.toContain("Choose an ingest cap below");
    expect(res.prompts.filter((p) => p.includes("Per-write-key ingest cap"))).toHaveLength(1);
    expect(ingestVars(fake).QUOTA_DAILY_BYTES).toBe(String(100e9));
  });

  it("words every preset as an ingest cap, capacity only, row by row", async () => {
    const fake = new FakeCloudflare();
    const res = await cf(fake, ["init", "--name", NAME], {
      interactive: true,
      answers: ["app", "", "y"],
    });
    expect(res.code).toBe(0);
    for (const row of [
      "1) Standard — 100 GB/day · 12 GB/hour (default)\n",
      "2) Light / Dev — 10 GB/day · 2 GB/hour\n",
      "3) High volume — 500 GB/day · 60 GB/hour\n",
      "4) Custom... (enter daily and hourly ingest caps)",
    ])
      expect(res.stderr).toContain(row);
    expect(res.stderr).toMatch(/Ingest cap {3}100 GB\/day, 12 GB\/hour per key *(?:│ *)?\n/);
    // --json keeps the worst-case field (also pinned by the init --json parity fixture).
    const json = await cf(new FakeCloudflare(), ["init", "--name", NAME, "--json"]);
    expect(
      (JSON.parse(json.stdout) as { quota: Record<string, unknown> }).quota.worst_case_usd_per_day,
    ).toBe(10);
    for (const banned of [
      "runaway",
      "abused",
      "not an estimate of your bill",
      "normal use is far lower",
      "spend bound",
      "Spend bound",
      "~$",
      "/day per key",
    ]) {
      expect(res.stderr).not.toContain(banned);
      expect(res.stdout).not.toContain(banned);
    }
  });
});

describe("guided init: a taken label (N7)", () => {
  it("for a complete instance, says it is already set up and points to hapsu status", async () => {
    const fake = new FakeCloudflare();
    expect((await cf(fake, ["init", "--label", "prod", "--yes"])).code).toBe(0);
    const typed = await cf(fake, ["init"], {
      interactive: true,
      answers: ["prod", CANCEL_ANSWER],
    });
    expect(typed.stderr).toContain(
      'Label "prod" is taken: hapsu-prod is already set up. Choose another label, or run `hapsu status --name hapsu-prod` to see that instance.',
    );
    expect(typed.stderr).not.toContain("to continue that instance");

    const flagged = await cf(fake, ["init", "--label", "prod"], { interactive: true });
    expect(flagged.code).toBe(1);
    expect(flagged.stderr).toContain(
      'The label "prod" is taken: hapsu-prod is already set up. Choose another label, or run `hapsu status --name hapsu-prod` to see that instance.',
    );
    expect(flagged.stderr).not.toContain("to continue that instance");
  });

  it("for a partial instance, keeps the wording that offers to continue it", async () => {
    const fake = new FakeCloudflare();
    fake.buckets.set("hapsu-half", new Set());
    fake.seedBucketMarker("hapsu-half", "hapsu-half", false);
    const res = await cf(fake, ["init", "--label", "half"], { interactive: true });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      'The label "half" is taken (hapsu-half already exists). Choose another label, or run `hapsu init --name hapsu-half` to continue that instance.',
    );
  });
});
