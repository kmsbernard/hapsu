import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveInitialScenario,
  UnsupportedScenarioError,
} from "../../harness/recorders/rn/recorder/recorder.ts";
import {
  buildRecordDispatchPlan,
  DEFAULT_UNATTENDED_TIMEOUT_SECONDS,
  type EnvCheckReport,
  EXPECTED_ENV_CHECK_SCHEMA,
  evaluateEnvCheckReport,
  MAX_TIMEOUT_MS,
  MAX_TIMEOUT_SECONDS,
  parseRecordArgs,
  resolveRecordSender,
  runEnvCheckProbe,
  runRecordCommand,
  spawnWithTimeout,
} from "../cli/record.ts";
import { mixpanelManifest, revenuecatManifest, segmentManifest } from "../protocols/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function makeValidDarwinReport(overrides?: Partial<EnvCheckReport>): EnvCheckReport {
  return {
    schema: EXPECTED_ENV_CHECK_SCHEMA,
    os: "Darwin",
    required_ok: true,
    items: [
      { id: "console_user", area: "gui", required: true, status: "ok", detail: "exit 0" },
      { id: "xcodebuild", area: "xcode", required: true, status: "ok", detail: "exit 0" },
      { id: "adb", area: "android", required: true, status: "ok", detail: "exit 0" },
    ],
    ...overrides,
  };
}

function makeTempRepoWithProbe(scriptBody: string): { repoRoot: string; cleanup: () => void } {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-record-unattended-"));
  const agentDir = path.join(repoRoot, "harness/recorders/rn/agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const probePath = path.join(agentDir, "env-check.sh");
  fs.writeFileSync(probePath, scriptBody, { mode: 0o755 });
  return {
    repoRoot,
    cleanup: () => fs.rmSync(repoRoot, { recursive: true, force: true }),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("failed to allocate free port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function waitForStatus(
  baseUrl: string,
  maxWaitMs = 5_000,
): Promise<{
  session: string;
  session_dir: string;
  run: { id: string; scenario: string } | null;
}> {
  const deadline = Date.now() + maxWaitMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/_rec/status`);
      if (res.ok) {
        return (await res.json()) as {
          session: string;
          session_dir: string;
          run: { id: string; scenario: string } | null;
        };
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`recorder did not become ready at ${baseUrl}: ${String(lastErr)}`);
}

describe("H20 `pnpm harness record --unattended` CLI argument parsing & dispatch", () => {
  it("parses --unattended and --timeout and rejects invalid flag combinations and timer overflows", () => {
    const okUnattended = parseRecordArgs([
      "segment",
      "rn-ios",
      "--mode",
      "payloads",
      "--upstream",
      "stub",
      "--unattended",
      "--timeout",
      "120",
      "--scenario",
      "baseline-segment",
      "--out",
      "/tmp/out",
    ]);
    expect(okUnattended.ok).toBe(true);
    if (okUnattended.ok) {
      expect(okUnattended.unattended).toBe(true);
      expect(okUnattended.interactive).toBe(false);
      expect(okUnattended.timeoutSeconds).toBe(120);
      expect(okUnattended.scenario).toBe("baseline-segment");
      expect(okUnattended.outDir).toBe("/tmp/out");
    }

    const okEqTimeout = parseRecordArgs(["posthog", "rn-android", "--unattended", "--timeout=45"]);
    expect(okEqTimeout.ok).toBe(true);
    if (okEqTimeout.ok) {
      expect(okEqTimeout.timeoutSeconds).toBe(45);
    }

    // Largest supported 32-bit Node timer whole-second value (2147483s = 2147483000ms <= 2147483647ms)
    expect(MAX_TIMEOUT_SECONDS).toBe(2_147_483);
    const maxTimeout = parseRecordArgs([
      "segment",
      "rn-ios",
      "--unattended",
      "--timeout",
      String(MAX_TIMEOUT_SECONDS),
    ]);
    expect(maxTimeout.ok).toBe(true);
    if (maxTimeout.ok) {
      expect(maxTimeout.timeoutSeconds).toBe(2_147_483);
      expect((maxTimeout.timeoutSeconds ?? 0) * 1000).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
    }

    // Rejects timer overflow values (2147484s -> 2147484000ms > 2^31-1, MAX_SAFE_INTEGER, etc.)
    for (const badTimeout of [
      "0",
      "-5",
      "3.5",
      "abc",
      " 10 ",
      "2147484",
      String(Number.MAX_SAFE_INTEGER),
      "99999999999999999999",
    ]) {
      const res = parseRecordArgs(["segment", "rn-ios", "--unattended", "--timeout", badTimeout]);
      expect(res.ok, `expected invalid timeout for ${badTimeout}`).toBe(false);
    }
    expect(parseRecordArgs(["segment", "rn-ios", "--unattended", "--timeout"]).ok).toBe(false);

    const bothFlags = parseRecordArgs(["segment", "rn-ios", "--interactive", "--unattended"]);
    expect(bothFlags.ok).toBe(false);
    if (!bothFlags.ok) {
      expect(bothFlags.error).toContain("--interactive");
      expect(bothFlags.error).toContain("--unattended");
    }

    const bothFlagsReversed = parseRecordArgs([
      "segment",
      "rn-ios",
      "--unattended",
      "--interactive",
    ]);
    expect(bothFlagsReversed.ok).toBe(false);
  });

  it("rejects out-of-range timeoutMs defensively in spawnWithTimeout", async () => {
    await expect(
      spawnWithTimeout(process.execPath, ["-e", "process.exit(0)"], {
        cwd: REPO_ROOT,
        timeoutMs: 2_147_484_000,
        stdio: "ignore",
      }),
    ).rejects.toThrow(RangeError);
  });

  it("plans no-flag, --interactive, --unattended (non-macOS / missing tool / happy path), and vendor --unattended", () => {
    const rnSender = resolveRecordSender(segmentManifest, "rn-ios");
    if (!rnSender) throw new Error("expected segment rn-ios sender");

    // 1. No-flag remains BLOCKED_NEEDS_HUMAN
    const noFlagParsed = parseRecordArgs(["segment", "rn-ios", "--upstream", "stub"]);
    if (!noFlagParsed.ok) throw new Error("unexpected parse failure");
    const noFlagPlan = buildRecordDispatchPlan(segmentManifest, rnSender, noFlagParsed, "/repo");
    expect(noFlagPlan.kind).toBe("blocked");
    if (noFlagPlan.kind === "blocked") {
      expect(noFlagPlan.verdict).toBe("BLOCKED_NEEDS_HUMAN");
      expect(noFlagPlan.message).toContain("BLOCKED_NEEDS_HUMAN");
    }

    // 2. --interactive stays the attended spawn without unattended flags or default timeout
    const interactiveParsed = parseRecordArgs([
      "segment",
      "rn-ios",
      "--upstream",
      "stub",
      "--interactive",
    ]);
    if (!interactiveParsed.ok) throw new Error("unexpected parse failure");
    const interactivePlan = buildRecordDispatchPlan(
      segmentManifest,
      rnSender,
      interactiveParsed,
      "/repo",
    );
    expect(interactivePlan.kind).toBe("spawn");
    if (interactivePlan.kind === "spawn") {
      expect(interactivePlan.unattended).toBeUndefined();
      expect(interactivePlan.env).toBeUndefined();
      expect(interactivePlan.timeoutMs).toBeUndefined();
      expect(interactivePlan.args).toContain("/repo/harness/recorders/rn/recorder/recorder.ts");
      expect(interactivePlan.args).not.toContain("--unattended");
      expect(interactivePlan.args).not.toContain("--fail-closed-keys");
    }

    // 3. --unattended on non-macOS returns BLOCKED_ENV
    const unattendedParsed = parseRecordArgs([
      "segment",
      "rn-ios",
      "--upstream",
      "stub",
      "--unattended",
    ]);
    if (!unattendedParsed.ok) throw new Error("unexpected parse failure");
    for (const nonMac of ["linux", "win32"] as const) {
      const nonMacPlan = buildRecordDispatchPlan(
        segmentManifest,
        rnSender,
        unattendedParsed,
        "/repo",
        { platform: nonMac },
      );
      expect(nonMacPlan.kind).toBe("blocked");
      if (nonMacPlan.kind === "blocked") {
        expect(nonMacPlan.verdict).toBe("BLOCKED_ENV");
        expect(nonMacPlan.message).toContain("BLOCKED_ENV");
        expect(nonMacPlan.message).toContain("macOS");
        expect(nonMacPlan.message).toContain(nonMac);
      }
    }

    // 4. --unattended on macOS with failed env probe names missing tools
    const missingToolPlan = buildRecordDispatchPlan(
      segmentManifest,
      rnSender,
      unattendedParsed,
      "/repo",
      {
        platform: "darwin",
        envProbe: {
          ok: false,
          missingTools: ["xcodebuild", "adb"],
          reason:
            "missing or mismatched required tool(s): xcodebuild (missing: command not found), adb (missing: command not found).",
        },
      },
    );
    expect(missingToolPlan.kind).toBe("blocked");
    if (missingToolPlan.kind === "blocked") {
      expect(missingToolPlan.verdict).toBe("BLOCKED_ENV");
      expect(missingToolPlan.message).toContain("xcodebuild");
      expect(missingToolPlan.message).toContain("adb");
    }

    // 5. --unattended on macOS happy path passes --unattended, --mode, --fail-closed-keys, and default timeout
    const happyPlan = buildRecordDispatchPlan(
      segmentManifest,
      rnSender,
      unattendedParsed,
      "/repo",
      {
        platform: "darwin",
        envProbe: { ok: true, report: makeValidDarwinReport() },
      },
    );
    expect(happyPlan.kind).toBe("spawn");
    if (happyPlan.kind === "spawn") {
      expect(happyPlan.unattended).toBe(true);
      expect(happyPlan.timeoutMs).toBe(DEFAULT_UNATTENDED_TIMEOUT_SECONDS * 1000);
      expect(happyPlan.env).toEqual({
        HAPSU_RECORD_UNATTENDED: "1",
      });
      expect(happyPlan.args).toContain("/repo/harness/recorders/rn/recorder/recorder.ts");
      expect(happyPlan.args).toContain("--unattended");
      expect(happyPlan.args).toContain("--mode");
      expect(happyPlan.args).toContain("payloads");
      expect(happyPlan.args).toContain("--fail-closed-keys");
      expect(happyPlan.args).toContain("segment");
      expect(happyPlan.args).toContain("rn-ios");
    }

    // 6. --unattended forwards explicit --scenario, --timeout, --port, --out
    const customParsed = parseRecordArgs([
      "mixpanel",
      "rn-js",
      "--upstream",
      "stub",
      "--unattended",
      "--scenario",
      "baseline-mixpanel",
      "--timeout",
      "90",
      "--port",
      "8799",
      "--out",
      "/tmp/f2",
    ]);
    if (!customParsed.ok) throw new Error("unexpected parse failure");
    const mpSender = resolveRecordSender(mixpanelManifest, "rn-js");
    if (!mpSender) throw new Error("expected mixpanel rn-js sender");
    const customPlan = buildRecordDispatchPlan(mixpanelManifest, mpSender, customParsed, "/repo", {
      platform: "darwin",
      envProbe: { ok: true, report: makeValidDarwinReport() },
    });
    expect(customPlan.kind).toBe("spawn");
    if (customPlan.kind === "spawn") {
      expect(customPlan.timeoutMs).toBe(90_000);
      expect(customPlan.args).toContain("--scenario");
      expect(customPlan.args).toContain("baseline-mixpanel");
      expect(customPlan.args).toContain("--port");
      expect(customPlan.args).toContain("8799");
      expect(customPlan.args).toContain("--format2-out");
      expect(customPlan.args).toContain("/tmp/f2");
    }

    // 7. Belt-and-suspenders: buildRecordDispatchPlan rejects combined interactive+unattended
    const conflictingPlan = buildRecordDispatchPlan(
      segmentManifest,
      rnSender,
      { ...unattendedParsed, interactive: true, unattended: true },
      "/repo",
      { platform: "darwin" },
    );
    expect(conflictingPlan.kind).toBe("blocked");
    if (conflictingPlan.kind === "blocked") {
      expect(conflictingPlan.verdict).toBe("BLOCKED_ENV");
      expect(conflictingPlan.message).toContain("--interactive");
      expect(conflictingPlan.message).toContain("--unattended");
    }

    // 8. --unattended on a vendor webhook without --port/--out/--confirm-live never binds
    // (the live recorder itself is covered in record-webhook-live.test.ts, #129)
    const whParsed = parseRecordArgs(["revenuecat", "--unattended"]);
    if (!whParsed.ok) throw new Error("unexpected parse failure");
    const whSender = resolveRecordSender(revenuecatManifest);
    if (!whSender) throw new Error("expected revenuecat sender");
    const whPlan = buildRecordDispatchPlan(revenuecatManifest, whSender, whParsed, "/repo");
    expect(whPlan.kind).toBe("blocked");
    if (whPlan.kind === "blocked") {
      expect(whPlan.verdict).toBe("BLOCKED_ENV");
      expect(whPlan.message).toContain("--unattended");
      expect(whPlan.message).toContain("--port");
    }
  });
});

describe("H20 environment probe evaluation and execution", () => {
  it("evaluates env-check.sh JSON reports strictly and rejects malformed report shapes", () => {
    // All required ok (including console_user); optional tools missing -> ok
    const okReport: EnvCheckReport = {
      schema: EXPECTED_ENV_CHECK_SCHEMA,
      os: "Darwin",
      required_ok: true,
      items: [
        { id: "console_user", area: "gui", required: true, status: "ok", detail: "exit 0" },
        { id: "xcodebuild", area: "xcode", required: true, status: "ok", detail: "exit 0" },
        { id: "adb", area: "android", required: true, status: "ok", detail: "exit 0" },
        {
          id: "maestro",
          area: "ui",
          required: false,
          status: "missing",
          detail: "command not found",
        },
      ],
    };
    expect(evaluateEnvCheckReport(okReport, 0).ok).toBe(true);

    // Missing/mismatched required tools are named explicitly
    const missingReport: EnvCheckReport = {
      schema: EXPECTED_ENV_CHECK_SCHEMA,
      os: "Darwin",
      required_ok: false,
      items: [
        { id: "console_user", area: "gui", required: true, status: "ok", detail: "exit 0" },
        {
          id: "xcodebuild",
          area: "xcode",
          required: true,
          status: "missing",
          detail: "command not found",
        },
        { id: "node", area: "node", required: true, status: "mismatch", detail: "expected 24" },
        {
          id: "cloudflared",
          area: "tunnel",
          required: false,
          status: "missing",
          detail: "command not found",
        },
      ],
    };
    const missingRes = evaluateEnvCheckReport(missingReport, 1);
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.missingTools).toEqual(["xcodebuild", "node"]);
      expect(missingRes.reason).toContain("xcodebuild");
      expect(missingRes.reason).toContain("node");
      expect(missingRes.reason).not.toContain("cloudflared");
    }

    // Non-Darwin OS reported in JSON -> fails even if required_ok is true
    const linuxRes = evaluateEnvCheckReport(
      makeValidDarwinReport({ os: "Linux", required_ok: true }),
      0,
    );
    expect(linuxRes.ok).toBe(false);
    if (!linuxRes.ok) {
      expect(linuxRes.reason).toContain("Linux");
    }

    // Malformed report shapes must fail closed (never trust required_ok alone)
    expect(evaluateEnvCheckReport(null, 0).ok).toBe(false);
    expect(evaluateEnvCheckReport([], 0).ok).toBe(false);
    expect(evaluateEnvCheckReport({ required_ok: true }, 0).ok).toBe(false);
    expect(evaluateEnvCheckReport({ os: "Darwin", required_ok: true, items: "broken" }, 0).ok).toBe(
      false,
    );
    expect(
      evaluateEnvCheckReport(
        {
          schema: EXPECTED_ENV_CHECK_SCHEMA,
          os: "Darwin",
          required_ok: true,
          items: "broken",
        },
        0,
      ).ok,
    ).toBe(false);
    expect(
      evaluateEnvCheckReport(
        {
          schema: EXPECTED_ENV_CHECK_SCHEMA,
          os: "Darwin",
          required_ok: true,
          items: [
            { id: "console_user", area: "gui", required: true, status: "ok" },
            { id: "xcodebuild", area: "xcode", required: "true", status: "missing" },
          ],
        },
        0,
      ).ok,
    ).toBe(false);
    // Wrong schema
    expect(
      evaluateEnvCheckReport(makeValidDarwinReport({ schema: "unknown.schema.v0" }), 0).ok,
    ).toBe(false);
    // Missing required console_user item
    const missingConsole = evaluateEnvCheckReport(
      {
        schema: EXPECTED_ENV_CHECK_SCHEMA,
        os: "Darwin",
        required_ok: true,
        items: [{ id: "xcodebuild", area: "xcode", required: true, status: "ok" }],
      },
      0,
    );
    expect(missingConsole.ok).toBe(false);
    if (!missingConsole.ok) {
      expect(missingConsole.missingTools).toContain("console_user");
    }

    // required_ok=false without failing items -> fails closed
    expect(evaluateEnvCheckReport(makeValidDarwinReport({ required_ok: false }), 1).ok).toBe(false);
    // Non-zero exit code despite required_ok=true -> fails closed
    expect(evaluateEnvCheckReport(makeValidDarwinReport(), 2).ok).toBe(false);
    // Missing required_ok -> fails closed
    expect(
      evaluateEnvCheckReport(
        {
          schema: EXPECTED_ENV_CHECK_SCHEMA,
          os: "Darwin",
          items: [{ id: "console_user", area: "gui", required: true, status: "ok" }],
        },
        0,
      ).ok,
    ).toBe(false);
  });

  it("executes env-check.sh probe for ok, missing tool, invalid JSON, missing script, and probe timeout", async () => {
    // 1. Missing script
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-no-probe-"));
    try {
      const res = await runEnvCheckProbe(emptyRoot);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.missingTools).toContain("env-check.sh");
      }
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }

    // 2. Passing probe script
    const okStub = makeTempRepoWithProbe(`#!/usr/bin/env bash
cat <<'EOF'
{"schema":"hapsu.mac-env-check.v1","os":"Darwin","required_ok":true,"items":[{"id":"console_user","area":"gui","required":true,"status":"ok","detail":"exit 0"},{"id":"xcodebuild","area":"xcode","required":true,"status":"ok","detail":"exit 0"}]}
EOF
exit 0
`);
    try {
      const res = await runEnvCheckProbe(okStub.repoRoot);
      expect(res.ok).toBe(true);
    } finally {
      okStub.cleanup();
    }

    // 3. Failing probe script naming missing required tools
    const failStub = makeTempRepoWithProbe(`#!/usr/bin/env bash
cat <<'EOF'
{"schema":"hapsu.mac-env-check.v1","os":"Darwin","required_ok":false,"items":[{"id":"console_user","area":"gui","required":true,"status":"ok","detail":"exit 0"},{"id":"simctl","area":"xcode","required":true,"status":"missing","detail":"command not found"},{"id":"emulator","area":"android","required":true,"status":"missing","detail":"command not found"}]}
EOF
exit 1
`);
    try {
      const res = await runEnvCheckProbe(failStub.repoRoot);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.missingTools).toEqual(["simctl", "emulator"]);
        expect(res.reason).toContain("simctl");
        expect(res.reason).toContain("emulator");
      }
    } finally {
      failStub.cleanup();
    }

    // 4. Invalid JSON output
    const badJsonStub = makeTempRepoWithProbe(`#!/usr/bin/env bash
echo "not json"
exit 2
`);
    try {
      const res = await runEnvCheckProbe(badJsonStub.repoRoot);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toContain("invalid JSON");
      }
    } finally {
      badJsonStub.cleanup();
    }

    // 5. Hung probe times out and exits cleanly
    const hangStub = makeTempRepoWithProbe(`#!/usr/bin/env bash
sleep 30
`);
    try {
      const res = await runEnvCheckProbe(hangStub.repoRoot, { timeoutMs: 150, killGraceMs: 50 });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toContain("timed out");
      }
    } finally {
      hangStub.cleanup();
    }
  });
});

describe("H20 `runRecordCommand` end-to-end verdict paths, live recorder lifecycle & timeout cleanup", () => {
  it("returns exit 2 BLOCKED_NEEDS_HUMAN for no-flag rn-expo without probing or spawning", async () => {
    const logs: string[] = [];
    let probeCalled = false;
    let spawnCalled = false;

    const code = await runRecordCommand(["posthog", "rn-ios", "--upstream", "stub"], {
      platform: "darwin",
      log: (line) => logs.push(line),
      errorLog: (line) => logs.push(line),
      runEnvProbe: () => {
        probeCalled = true;
        return { ok: true, report: makeValidDarwinReport() };
      },
      spawnPlan: async () => {
        spawnCalled = true;
        return { exitCode: 0, signal: null, timedOut: false };
      },
    });

    expect(code).toBe(2);
    expect(probeCalled).toBe(false);
    expect(spawnCalled).toBe(false);
    expect(logs.join("\n")).toContain("BLOCKED_NEEDS_HUMAN");
  });

  it("spawns attended recorder for --interactive without env probe or unattended flags", async () => {
    let probeCalled = false;
    let seenEnv: Readonly<Record<string, string>> | undefined;
    let seenUnattended: boolean | undefined;

    const code = await runRecordCommand(
      ["posthog", "rn-ios", "--upstream", "stub", "--interactive"],
      {
        platform: "linux",
        runEnvProbe: () => {
          probeCalled = true;
          return { ok: true, report: makeValidDarwinReport() };
        },
        spawnPlan: async (plan) => {
          seenEnv = plan.env;
          seenUnattended = plan.unattended;
          return { exitCode: 0, signal: null, timedOut: false };
        },
      },
    );

    expect(code).toBe(0);
    expect(probeCalled).toBe(false);
    expect(seenEnv).toBeUndefined();
    expect(seenUnattended).toBeUndefined();
  });

  it("returns exit 1 on invalid flag combination --interactive --unattended", async () => {
    const errors: string[] = [];
    let probeCalled = false;
    let spawnCalled = false;

    const code = await runRecordCommand(["segment", "rn-ios", "--interactive", "--unattended"], {
      platform: "darwin",
      errorLog: (line) => errors.push(line),
      runEnvProbe: () => {
        probeCalled = true;
        return { ok: true, report: makeValidDarwinReport() };
      },
      spawnPlan: async () => {
        spawnCalled = true;
        return { exitCode: 0, signal: null, timedOut: false };
      },
    });

    expect(code).toBe(1);
    expect(probeCalled).toBe(false);
    expect(spawnCalled).toBe(false);
    expect(errors.join("\n")).toContain("Cannot combine --interactive and --unattended");
  });

  it("returns exit 2 BLOCKED_ENV on non-macOS host for --unattended without probing or spawning", async () => {
    const logs: string[] = [];
    let probeCalled = false;
    let spawnCalled = false;

    const code = await runRecordCommand(
      ["segment", "rn-ios", "--upstream", "stub", "--unattended"],
      {
        platform: "linux",
        log: (line) => logs.push(line),
        runEnvProbe: () => {
          probeCalled = true;
          return { ok: true, report: makeValidDarwinReport() };
        },
        spawnPlan: async () => {
          spawnCalled = true;
          return { exitCode: 0, signal: null, timedOut: false };
        },
      },
    );

    expect(code).toBe(2);
    expect(probeCalled).toBe(false);
    expect(spawnCalled).toBe(false);
    expect(logs.join("\n")).toContain("BLOCKED_ENV");
    expect(logs.join("\n")).toContain("macOS");
    expect(logs.join("\n")).toContain("linux");
  });

  it("returns exit 2 BLOCKED_ENV naming the missing required tool via real env-check.sh stub", async () => {
    const stub = makeTempRepoWithProbe(`#!/usr/bin/env bash
cat <<'EOF'
{"schema":"hapsu.mac-env-check.v1","os":"Darwin","required_ok":false,"items":[{"id":"console_user","area":"gui","required":true,"status":"ok","detail":"exit 0"},{"id":"xcodebuild","area":"xcode","required":true,"status":"missing","detail":"command not found"},{"id":"pod","area":"ios","required":true,"status":"missing","detail":"command not found"}]}
EOF
exit 1
`);
    const logs: string[] = [];
    let spawnCalled = false;

    try {
      const code = await runRecordCommand(
        ["segment", "rn-ios", "--upstream", "stub", "--unattended"],
        {
          repoRoot: stub.repoRoot,
          platform: "darwin",
          log: (line) => logs.push(line),
          spawnPlan: async () => {
            spawnCalled = true;
            return { exitCode: 0, signal: null, timedOut: false };
          },
        },
      );

      expect(code).toBe(2);
      expect(spawnCalled).toBe(false);
      const output = logs.join("\n");
      expect(output).toContain("BLOCKED_ENV");
      expect(output).toContain("xcodebuild");
      expect(output).toContain("pod");
    } finally {
      stub.cleanup();
    }
  });

  it("runs env probe before spawning real recorder, auto-starts scenario, records traffic, and exits 0 on driver-finished", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-unattended-live-ok-"));
    const outDir = path.join(tmpDir, "fixtures-out");
    const sessionsDir = path.join(tmpDir, "sessions");
    const port = await getFreePort();
    const order: string[] = [];

    try {
      const runPromise = runRecordCommand(
        [
          "segment",
          "rn-ios",
          "--mode",
          "payloads",
          "--upstream",
          "stub",
          "--unattended",
          "--port",
          String(port),
          "--out",
          outDir,
          "--timeout",
          "15",
        ],
        {
          repoRoot: REPO_ROOT,
          platform: "darwin",
          runEnvProbe: () => {
            order.push("probe");
            return { ok: true, report: makeValidDarwinReport() };
          },
          spawnPlan: (plan, repoRoot) => {
            order.push("spawn");
            return spawnWithTimeout(
              plan.command,
              [...plan.args, "--no-adb", "--sessions-dir", sessionsDir, "--session", "ut-ok"],
              {
                cwd: repoRoot,
                env: plan.env,
                timeoutMs: plan.timeoutMs,
                killGraceMs: 200,
                stdio: "ignore",
              },
            );
          },
        },
      );

      const baseUrl = `http://127.0.0.1:${port}`;
      const status = await waitForStatus(baseUrl);
      expect(status.run?.scenario).toBe("baseline-segment");

      // Fake in-app driver handshake: announce device, step 0, send fake-key batch, mark driver-finished.
      const devRes = await fetch(`${baseUrl}/_rec/device`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          event: "app_start",
          device: { platform: "ios", os_version: "18.0" },
        }),
      });
      expect(devRes.status).toBe(200);

      const stepRes = await fetch(`${baseUrl}/_rec/step`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ index: 0 }),
      });
      expect(stepRes.status).toBe(200);

      const fakeKey = segmentManifest.wire.fakeKeys["rn-ios"] ?? "";
      expect(fakeKey.length).toBeGreaterThan(0);
      const batchRes = await fetch(`${baseUrl}/v1/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          writeKey: fakeKey,
          batch: [{ type: "track", event: "Order Completed", messageId: "ut-m1" }],
        }),
      });
      expect(batchRes.status).toBe(200);

      const doneRes = await fetch(`${baseUrl}/_rec/mark`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "driver-finished" }),
      });
      expect(doneRes.status).toBe(200);

      const exitCode = await runPromise;
      expect(exitCode).toBe(0);
      expect(order).toEqual(["probe", "spawn"]);

      // Verify recorder flushed run.json (stopped_at populated), timeline mark, and Format 2 fixture.
      const runDir = path.join(sessionsDir, "ut-ok", "01-baseline-segment");
      const runMeta = JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8")) as {
        stopped_at: string | null;
        requests: number;
      };
      expect(runMeta.stopped_at).not.toBeNull();
      expect(runMeta.requests).toBe(1);

      const timeline = fs.readFileSync(path.join(runDir, "timeline.jsonl"), "utf8");
      expect(timeline).toContain('"driver-finished"');

      const f2Dir = path.join(outDir, "segment", "rn-ios");
      expect(fs.existsSync(f2Dir)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("times out real unattended recorder with exit 2 BLOCKED_ENV when driver-finished never arrives", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-unattended-live-timeout-"));
    const sessionsDir = path.join(tmpDir, "sessions");
    const port = await getFreePort();
    const logs: string[] = [];

    try {
      const runPromise = runRecordCommand(
        [
          "segment",
          "rn-ios",
          "--mode",
          "payloads",
          "--upstream",
          "stub",
          "--unattended",
          "--port",
          String(port),
          "--timeout",
          "1",
        ],
        {
          repoRoot: REPO_ROOT,
          platform: "darwin",
          timeoutMsOverride: 1_500,
          killGraceMs: 200,
          log: (line) => logs.push(line),
          runEnvProbe: () => ({ ok: true, report: makeValidDarwinReport() }),
          spawnPlan: (plan, repoRoot) =>
            spawnWithTimeout(
              plan.command,
              [...plan.args, "--no-adb", "--sessions-dir", sessionsDir, "--session", "ut-timeout"],
              {
                cwd: repoRoot,
                env: plan.env,
                timeoutMs: plan.timeoutMs,
                killGraceMs: 200,
                stdio: "ignore",
              },
            ),
        },
      );

      // Confirm real recorder actually came up and auto-started the scenario, then stay silent.
      const baseUrl = `http://127.0.0.1:${port}`;
      const status = await waitForStatus(baseUrl);
      expect(status.run?.scenario).toBe("baseline-segment");

      const exitCode = await runPromise;
      expect(exitCode).toBe(2);
      const output = logs.join("\n");
      expect(output).toContain("BLOCKED_ENV");
      expect(output).toContain("timed out");

      // Confirm server is no longer listening.
      await expect(fetch(`${baseUrl}/_rec/status`)).rejects.toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exits non-zero (not 0) and still closes the proxy when final session persistence fails on driver-finished", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-unattended-save-fail-"));
    const sessionsDir = path.join(tmpDir, "sessions");
    const port = await getFreePort();
    let capturedStderr = "";

    try {
      const runPromise = runRecordCommand(
        [
          "segment",
          "rn-ios",
          "--mode",
          "payloads",
          "--upstream",
          "stub",
          "--unattended",
          "--port",
          String(port),
          "--timeout",
          "15",
        ],
        {
          repoRoot: REPO_ROOT,
          platform: "darwin",
          runEnvProbe: () => ({ ok: true, report: makeValidDarwinReport() }),
          spawnPlan: async (plan, repoRoot) => {
            const res = await spawnWithTimeout(
              plan.command,
              [...plan.args, "--no-adb", "--sessions-dir", sessionsDir, "--session", "ut-savefail"],
              {
                cwd: repoRoot,
                env: plan.env,
                timeoutMs: plan.timeoutMs,
                killGraceMs: 200,
                stdio: "pipe",
              },
            );
            capturedStderr = res.stderr ?? "";
            return res;
          },
        },
      );

      const baseUrl = `http://127.0.0.1:${port}`;
      const status = await waitForStatus(baseUrl);
      expect(status.run?.scenario).toBe("baseline-segment");

      // Replace the active run's run.json with a directory so writeRunMeta() throws EISDIR on close.
      const runJsonPath = path.join(sessionsDir, "ut-savefail", "01-baseline-segment", "run.json");
      expect(fs.existsSync(runJsonPath)).toBe(true);
      fs.rmSync(runJsonPath);
      fs.mkdirSync(runJsonPath);

      const doneRes = await fetch(`${baseUrl}/_rec/mark`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "driver-finished" }),
      });
      expect(doneRes.status).toBe(200);

      const exitCode = await runPromise;
      expect(exitCode).toBe(1);
      expect(capturedStderr).toContain("failed to save session");

      // Proxy cleanup must still have closed the listening socket even after persistence failure.
      await expect(fetch(`${baseUrl}/_rec/status`)).rejects.toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces protocol x mode scenario selection table and fails closed on missing or incompatible scenarios", () => {
    // Supported protocol x mode table rows
    const supportedCases: ReadonlyArray<{
      readonly protocol: string;
      readonly mode: "payloads" | "faults";
      readonly expectedId: string;
    }> = [
      { protocol: "segment", mode: "payloads", expectedId: "baseline-segment" },
      { protocol: "posthog", mode: "payloads", expectedId: "baseline-posthog" },
      { protocol: "mixpanel", mode: "payloads", expectedId: "baseline-mixpanel" },
      { protocol: "segment", mode: "faults", expectedId: "err-400" },
      { protocol: "posthog", mode: "faults", expectedId: "err-400" },
      { protocol: "mixpanel", mode: "faults", expectedId: "mixpanel-status-0" },
    ];
    for (const tc of supportedCases) {
      const selected = resolveInitialScenario({
        exitOnDriverFinish: true,
        format2Protocol: tc.protocol,
        mode: tc.mode,
      });
      expect(selected?.id, `${tc.protocol}/${tc.mode}`).toBe(tc.expectedId);
    }

    // Explicit compatible scenario succeeds
    expect(
      resolveInitialScenario({
        exitOnDriverFinish: true,
        format2Protocol: "segment",
        mode: "payloads",
        scenario: "identity-journey",
      })?.id,
    ).toBe("identity-journey");

    // Attended mode without --scenario keeps null (no auto-start)
    expect(
      resolveInitialScenario({
        exitOnDriverFinish: false,
        format2Protocol: "mixpanel",
        mode: "faults",
      }),
    ).toBeNull();

    // Missing catalog scenario for an unsupported (protocol, mode) fails closed immediately
    expect(() =>
      resolveInitialScenario({
        exitOnDriverFinish: true,
        format2Protocol: "revenuecat",
        mode: "faults",
      }),
    ).toThrow(UnsupportedScenarioError);
    expect(() =>
      resolveInitialScenario(
        {
          exitOnDriverFinish: true,
          format2Protocol: "mixpanel",
          mode: "faults",
        },
        [],
      ),
    ).toThrow(UnsupportedScenarioError);

    // Explicit unknown scenario fails closed
    expect(() =>
      resolveInitialScenario({
        exitOnDriverFinish: true,
        format2Protocol: "segment",
        mode: "payloads",
        scenario: "no-such-scenario",
      }),
    ).toThrow(UnsupportedScenarioError);

    // Explicit scenario incompatible with protocol fails closed
    expect(() =>
      resolveInitialScenario({
        exitOnDriverFinish: true,
        format2Protocol: "mixpanel",
        mode: "payloads",
        scenario: "baseline-segment",
      }),
    ).toThrow(UnsupportedScenarioError);

    // Unattended without protocol or scenario fails closed
    expect(() =>
      resolveInitialScenario({
        exitOnDriverFinish: true,
        mode: "payloads",
      }),
    ).toThrow(UnsupportedScenarioError);
  });

  it("fails fast with exit 2 (not timeout) on unsupported unattended protocol/mode and incompatible/unknown --scenario", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-unattended-failfast-"));
    const sessionsDir = path.join(tmpDir, "sessions");

    const cases = [
      {
        label: "incompatible explicit scenario",
        args: [
          "mixpanel",
          "rn-ios",
          "--upstream",
          "stub",
          "--unattended",
          "--scenario",
          "baseline-segment",
          "--timeout",
          "15",
        ],
        expectedFragments: ["BLOCKED_ENV", "baseline-segment", "mixpanel"],
      },
      {
        label: "unknown explicit scenario",
        args: [
          "segment",
          "rn-ios",
          "--upstream",
          "stub",
          "--unattended",
          "--scenario",
          "nonexistent-scenario",
          "--timeout",
          "15",
        ],
        expectedFragments: ["BLOCKED_ENV", "nonexistent-scenario"],
      },
    ];

    try {
      for (const tc of cases) {
        let stderr = "";
        let timedOut = true;
        const code = await runRecordCommand(tc.args, {
          repoRoot: REPO_ROOT,
          platform: "darwin",
          runEnvProbe: () => ({ ok: true, report: makeValidDarwinReport() }),
          spawnPlan: async (plan, repoRoot) => {
            const res = await spawnWithTimeout(
              plan.command,
              [...plan.args, "--no-adb", "--sessions-dir", sessionsDir, "--session", "ut-ff"],
              {
                cwd: repoRoot,
                env: plan.env,
                timeoutMs: plan.timeoutMs,
                killGraceMs: 200,
                stdio: "pipe",
              },
            );
            stderr = res.stderr ?? "";
            timedOut = res.timedOut;
            return res;
          },
        });
        expect(code, tc.label).toBe(2);
        expect(timedOut, tc.label).toBe(false);
        for (const fragment of tc.expectedFragments) {
          expect(stderr, `${tc.label}: missing ${fragment}`).toContain(fragment);
        }
        // Fail-fast must happen before creating the session directory.
        expect(fs.existsSync(path.join(sessionsDir, "ut-ff")), tc.label).toBe(false);
      }

      // Missing catalog scenario for an unsupported protocol+mode fails fast with exit 2.
      const missingRes = await spawnWithTimeout(
        process.execPath,
        [
          "--experimental-strip-types",
          path.join(REPO_ROOT, "harness/recorders/rn/recorder/recorder.ts"),
          "--upstream",
          "stub",
          "--protocol",
          "revenuecat",
          "--mode",
          "faults",
          "--exit-on-driver-finish",
          "--no-adb",
          "--sessions-dir",
          sessionsDir,
          "--session",
          "ut-ff-missing",
        ],
        {
          cwd: REPO_ROOT,
          timeoutMs: 15_000,
          killGraceMs: 200,
          stdio: "pipe",
        },
      );
      expect(missingRes.exitCode, "missing catalog scenario exit code").toBe(2);
      expect(missingRes.timedOut, "missing catalog scenario timedOut").toBe(false);
      expect(missingRes.stderr).toContain("BLOCKED_ENV");
      expect(missingRes.stderr).toContain("revenuecat");
      expect(missingRes.stderr).toContain("faults");
      expect(fs.existsSync(path.join(sessionsDir, "ut-ff-missing"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("propagates non-zero exit code without misreporting BLOCKED_ENV when recorder fails before timeout", async () => {
    const logs: string[] = [];
    const code = await runRecordCommand(
      ["segment", "rn-ios", "--upstream", "stub", "--unattended"],
      {
        platform: "darwin",
        log: (line) => logs.push(line),
        runEnvProbe: () => ({ ok: true, report: makeValidDarwinReport() }),
        spawnPlan: async () => ({ exitCode: 1, signal: null, timedOut: false }),
      },
    );

    expect(code).toBe(1);
    expect(logs.join("\n")).not.toContain("BLOCKED_ENV");
  });

  for (const stdioMode of ["ignore", "inherit"] as const) {
    it(`kills SIGTERM-ignoring grandchild even when parent exits immediately on SIGTERM (stdio: ${stdioMode})`, async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-pgroup-parent-exits-"));
      const childPidFile = path.join(tmpDir, "child.pid");
      const grandPidFile = path.join(tmpDir, "grand.pid");

      // Parent uses default SIGTERM handler (exits immediately on SIGTERM), while grandchild
      // ignores SIGTERM. spawnWithTimeout must NOT settle until SIGKILL kills the grandchild.
      const script = `
        const fs = require("node:fs");
        const { spawn } = require("node:child_process");
        fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
        const grand = spawn(
          process.execPath,
          ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
          { stdio: "ignore" }
        );
        fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid));
        setInterval(() => {}, 1000);
      `;

      try {
        const res = await spawnWithTimeout(process.execPath, ["-e", script], {
          cwd: tmpDir,
          timeoutMs: 600,
          killGraceMs: 150,
          stdio: stdioMode,
        });

        expect(res.timedOut).toBe(true);
        expect(res.signal).toBe("SIGTERM");

        const childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
        const grandPid = Number(fs.readFileSync(grandPidFile, "utf8").trim());
        expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
        expect(Number.isInteger(grandPid) && grandPid > 0).toBe(true);

        // Immediately upon promise resolution (no extra waiting), both parent AND grandchild must be dead.
        expect(isPidAlive(childPid)).toBe(false);
        expect(isPidAlive(grandPid)).toBe(false);
      } finally {
        for (const f of [childPidFile, grandPidFile]) {
          if (fs.existsSync(f)) {
            const p = Number(fs.readFileSync(f, "utf8").trim());
            if (Number.isInteger(p) && p > 0) {
              try {
                process.kill(p, "SIGKILL");
              } catch {
                // already gone
              }
            }
          }
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }

  it("escalates SIGTERM to SIGKILL when both parent and grandchild ignore SIGTERM", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-pgroup-kill-"));
    const childPidFile = path.join(tmpDir, "child.pid");
    const grandPidFile = path.join(tmpDir, "grand.pid");

    const script = `
      const fs = require("node:fs");
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => {});
      fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
      const grand = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid));
      setInterval(() => {}, 1000);
    `;

    try {
      const res = await spawnWithTimeout(process.execPath, ["-e", script], {
        cwd: tmpDir,
        timeoutMs: 600,
        killGraceMs: 150,
        stdio: "ignore",
      });

      expect(res.timedOut).toBe(true);
      expect(res.signal).toBe("SIGKILL");

      const childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      const grandPid = Number(fs.readFileSync(grandPidFile, "utf8").trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(Number.isInteger(grandPid) && grandPid > 0).toBe(true);
      expect(isPidAlive(childPid)).toBe(false);
      expect(isPidAlive(grandPid)).toBe(false);
    } finally {
      for (const f of [childPidFile, grandPidFile]) {
        if (fs.existsSync(f)) {
          const p = Number(fs.readFileSync(f, "utf8").trim());
          if (Number.isInteger(p) && p > 0) {
            try {
              process.kill(p, "SIGKILL");
            } catch {
              // already gone
            }
          }
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns exit 2 BLOCKED_ENV for vendor webhook --unattended via runRecordCommand", async () => {
    const logs: string[] = [];
    const code = await runRecordCommand(["revenuecat", "--unattended"], {
      log: (line) => logs.push(line),
    });
    expect(code).toBe(2);
    expect(logs.join("\n")).toContain("BLOCKED_ENV");
  });

  it("exits 2 with BLOCKED_NEEDS_HUMAN (no-flag) and exits 1 (--interactive --unattended) via the real CLI entrypoint", () => {
    const noFlagRes = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        path.join(REPO_ROOT, "harness/cli/index.ts"),
        "record",
        "segment",
        "rn-ios",
        "--upstream",
        "stub",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(noFlagRes.status).toBe(2);
    expect(noFlagRes.stdout).toContain("BLOCKED_NEEDS_HUMAN");

    const invalidComboRes = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        path.join(REPO_ROOT, "harness/cli/index.ts"),
        "record",
        "segment",
        "rn-ios",
        "--interactive",
        "--unattended",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(invalidComboRes.status).toBe(1);
    expect(invalidComboRes.stderr).toContain("Cannot combine --interactive and --unattended");
  });
});
