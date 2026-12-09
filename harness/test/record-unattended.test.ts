import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRecordDispatchPlan,
  DEFAULT_UNATTENDED_TIMEOUT_SECONDS,
  type EnvCheckReport,
  evaluateEnvCheckReport,
  parseRecordArgs,
  resolveRecordSender,
  runEnvCheckProbe,
  runRecordCommand,
  spawnWithTimeout,
} from "../cli/record.ts";
import { mixpanelManifest, revenuecatManifest, segmentManifest } from "../protocols/index.ts";

function makeTempRepoWithProbe(scriptBody: string): { repoRoot: string; cleanup: () => void } {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-record-unattended-"));
  const agentDir = path.join(repoRoot, "poc/5/rn-recorder/agent");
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

async function waitForPidExit(pid: number, maxWaitMs = 1000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

describe("H20 `pnpm harness record --unattended` CLI argument parsing & dispatch", () => {
  it("parses --unattended and --timeout and rejects invalid flag combinations", () => {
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
      "--out",
      "/tmp/out",
    ]);
    expect(okUnattended.ok).toBe(true);
    if (okUnattended.ok) {
      expect(okUnattended.unattended).toBe(true);
      expect(okUnattended.interactive).toBe(false);
      expect(okUnattended.timeoutSeconds).toBe(120);
      expect(okUnattended.outDir).toBe("/tmp/out");
    }

    const okEqTimeout = parseRecordArgs(["posthog", "rn-android", "--unattended", "--timeout=45"]);
    expect(okEqTimeout.ok).toBe(true);
    if (okEqTimeout.ok) {
      expect(okEqTimeout.timeoutSeconds).toBe(45);
    }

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

    for (const badArgs of [
      ["segment", "rn-ios", "--unattended", "--timeout", "0"],
      ["segment", "rn-ios", "--unattended", "--timeout", "-5"],
      ["segment", "rn-ios", "--unattended", "--timeout=3.5"],
      ["segment", "rn-ios", "--unattended", "--timeout=abc"],
      ["segment", "rn-ios", "--unattended", "--timeout"],
      ["segment", "rn-ios", "--unattended", "--timeout= 10 "],
    ]) {
      const res = parseRecordArgs(badArgs);
      expect(res.ok, `expected invalid timeout for ${badArgs.join(" ")}`).toBe(false);
    }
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

    // 2. --interactive stays the attended spawn without in-app driver env or default timeout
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
      expect(interactivePlan.args).toContain("/repo/poc/5/rn-recorder/recorder/recorder.ts");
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

    // 5. --unattended on macOS happy path sets in-app driver env, --fail-closed-keys, and default timeout
    const happyPlan = buildRecordDispatchPlan(
      segmentManifest,
      rnSender,
      unattendedParsed,
      "/repo",
      {
        platform: "darwin",
        envProbe: { ok: true, report: { os: "Darwin", required_ok: true, items: [] } },
      },
    );
    expect(happyPlan.kind).toBe("spawn");
    if (happyPlan.kind === "spawn") {
      expect(happyPlan.unattended).toBe(true);
      expect(happyPlan.timeoutMs).toBe(DEFAULT_UNATTENDED_TIMEOUT_SECONDS * 1000);
      expect(happyPlan.env).toEqual({
        EXPO_PUBLIC_HAPSU_DRIVE: "1",
        HAPSU_RECORD_UNATTENDED: "1",
      });
      expect(happyPlan.args).toContain("/repo/poc/5/rn-recorder/recorder/recorder.ts");
      expect(happyPlan.args).toContain("--fail-closed-keys");
      expect(happyPlan.args).toContain("segment");
      expect(happyPlan.args).toContain("rn-ios");
    }

    // 6. --unattended forwards explicit --timeout and --port
    const customParsed = parseRecordArgs([
      "mixpanel",
      "rn-js",
      "--upstream",
      "stub",
      "--unattended",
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
      envProbe: { ok: true, report: { os: "Darwin", required_ok: true, items: [] } },
    });
    expect(customPlan.kind).toBe("spawn");
    if (customPlan.kind === "spawn") {
      expect(customPlan.timeoutMs).toBe(90_000);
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

    // 8. --unattended on vendor webhook returns BLOCKED_ENV
    const whParsed = parseRecordArgs(["revenuecat", "--unattended"]);
    if (!whParsed.ok) throw new Error("unexpected parse failure");
    const whSender = resolveRecordSender(revenuecatManifest);
    if (!whSender) throw new Error("expected revenuecat sender");
    const whPlan = buildRecordDispatchPlan(revenuecatManifest, whSender, whParsed, "/repo");
    expect(whPlan.kind).toBe("blocked");
    if (whPlan.kind === "blocked") {
      expect(whPlan.verdict).toBe("BLOCKED_ENV");
      expect(whPlan.message).toContain("--unattended");
    }
  });
});

describe("H20 environment probe evaluation and execution", () => {
  it("evaluates env-check.sh JSON reports across ok, missing required tools, optional missing tools, non-Darwin, and malformed cases", () => {
    // All required ok; optional tools missing -> ok
    const okReport: EnvCheckReport = {
      schema: "hapsu.mac-env-check.v1",
      os: "Darwin",
      required_ok: true,
      items: [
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
      schema: "hapsu.mac-env-check.v1",
      os: "Darwin",
      required_ok: false,
      items: [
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
    const linuxRes = evaluateEnvCheckReport({ os: "Linux", required_ok: true, items: [] }, 0);
    expect(linuxRes.ok).toBe(false);
    if (!linuxRes.ok) {
      expect(linuxRes.reason).toContain("Linux");
    }

    // required_ok=false without item details -> still fails closed
    const falseOkRes = evaluateEnvCheckReport({ os: "Darwin", required_ok: false, items: [] }, 1);
    expect(falseOkRes.ok).toBe(false);

    // Non-zero exit code despite required_ok=true -> fails closed
    const badExitRes = evaluateEnvCheckReport({ os: "Darwin", required_ok: true, items: [] }, 2);
    expect(badExitRes.ok).toBe(false);

    // Missing required_ok -> fails closed
    const missingFlagRes = evaluateEnvCheckReport({ os: "Darwin", items: [] }, 0);
    expect(missingFlagRes.ok).toBe(false);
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
{"schema":"hapsu.mac-env-check.v1","os":"Darwin","required_ok":true,"items":[{"id":"xcodebuild","area":"xcode","required":true,"status":"ok","detail":"exit 0"}]}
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
{"schema":"hapsu.mac-env-check.v1","os":"Darwin","required_ok":false,"items":[{"id":"simctl","area":"xcode","required":true,"status":"missing","detail":"command not found"},{"id":"emulator","area":"android","required":true,"status":"missing","detail":"command not found"}]}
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

describe("H20 `runRecordCommand` end-to-end verdict paths & timeout cleanup", () => {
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
        return { ok: true, report: { os: "Darwin", required_ok: true, items: [] } };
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

  it("spawns attended recorder for --interactive without env probe or in-app driver env", async () => {
    let probeCalled = false;
    let seenEnv: Readonly<Record<string, string>> | undefined;
    let seenUnattended: boolean | undefined;

    const code = await runRecordCommand(
      ["posthog", "rn-ios", "--upstream", "stub", "--interactive"],
      {
        platform: "linux",
        runEnvProbe: () => {
          probeCalled = true;
          return { ok: true, report: { os: "Darwin", required_ok: true, items: [] } };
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
        return { ok: true, report: { os: "Darwin", required_ok: true, items: [] } };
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
          return { ok: true, report: { os: "Darwin", required_ok: true, items: [] } };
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
{"schema":"hapsu.mac-env-check.v1","os":"Darwin","required_ok":false,"items":[{"id":"xcodebuild","area":"xcode","required":true,"status":"missing","detail":"command not found"},{"id":"pod","area":"ios","required":true,"status":"missing","detail":"command not found"}]}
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

  it("runs env probe first and spawns recorder with in-app driver env on --unattended happy path", async () => {
    const order: string[] = [];
    let capturedEnv: Readonly<Record<string, string>> | undefined;
    let capturedArgs: readonly string[] = [];
    let capturedTimeoutMs: number | undefined;

    const code = await runRecordCommand(
      [
        "mixpanel",
        "rn-android",
        "--mode",
        "payloads",
        "--upstream",
        "stub",
        "--unattended",
        "--timeout",
        "180",
      ],
      {
        platform: "darwin",
        runEnvProbe: () => {
          order.push("probe");
          return { ok: true, report: { os: "Darwin", required_ok: true, items: [] } };
        },
        spawnPlan: async (plan) => {
          order.push("spawn");
          capturedEnv = plan.env;
          capturedArgs = plan.args;
          capturedTimeoutMs = plan.timeoutMs;
          return { exitCode: 0, signal: null, timedOut: false };
        },
      },
    );

    expect(code).toBe(0);
    expect(order).toEqual(["probe", "spawn"]);
    expect(capturedEnv).toEqual({
      EXPO_PUBLIC_HAPSU_DRIVE: "1",
      HAPSU_RECORD_UNATTENDED: "1",
    });
    expect(capturedArgs).toContain("--fail-closed-keys");
    expect(capturedTimeoutMs).toBe(180_000);
  });

  it("propagates non-zero exit code without misreporting BLOCKED_ENV when recorder fails before timeout", async () => {
    const logs: string[] = [];
    const code = await runRecordCommand(
      ["segment", "rn-ios", "--upstream", "stub", "--unattended"],
      {
        platform: "darwin",
        log: (line) => logs.push(line),
        runEnvProbe: () => ({ ok: true, report: { os: "Darwin", required_ok: true, items: [] } }),
        spawnPlan: async () => ({ exitCode: 1, signal: null, timedOut: false }),
      },
    );

    expect(code).toBe(1);
    expect(logs.join("\n")).not.toContain("BLOCKED_ENV");
  });

  it("enforces session timeout on hung simulator/recorder, kills child cleanly, and exits 2 with BLOCKED_ENV", async () => {
    const pidFile = path.join(os.tmpdir(), `hapsu-hung-child-${process.pid}-${Date.now()}.pid`);
    const logs: string[] = [];

    try {
      const code = await runRecordCommand(
        ["segment", "rn-ios", "--upstream", "stub", "--unattended", "--timeout", "1"],
        {
          platform: "darwin",
          timeoutMsOverride: 400,
          killGraceMs: 100,
          log: (line) => logs.push(line),
          runEnvProbe: () => ({ ok: true, report: { os: "Darwin", required_ok: true, items: [] } }),
          spawnPlan: (plan, repoRoot) =>
            spawnWithTimeout(
              process.execPath,
              [
                "-e",
                `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
              ],
              {
                cwd: repoRoot,
                env: plan.env,
                timeoutMs: plan.timeoutMs,
                killGraceMs: 100,
                stdio: "ignore",
              },
            ),
        },
      );

      expect(code).toBe(2);
      const output = logs.join("\n");
      expect(output).toContain("BLOCKED_ENV");
      expect(output).toContain("timed out");
      expect(fs.existsSync(pidFile)).toBe(true);
      const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(childPid)).toBe(true);
      expect(await waitForPidExit(childPid)).toBe(true);
    } finally {
      fs.rmSync(pidFile, { force: true });
    }
  });

  it("escalates SIGTERM to SIGKILL and cleans up child + grandchild process group on timeout", async () => {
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
        timeoutMs: 800,
        killGraceMs: 100,
        stdio: "ignore",
      });

      expect(res.timedOut).toBe(true);
      expect(res.signal).toBe("SIGKILL");

      // Confirm both child and grandchild were terminated (no orphan processes).
      const childPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
      const grandPid = Number(fs.readFileSync(grandPidFile, "utf8").trim());
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(Number.isInteger(grandPid) && grandPid > 0).toBe(true);
      expect(await waitForPidExit(childPid)).toBe(true);
      expect(await waitForPidExit(grandPid)).toBe(true);
    } finally {
      // Defensive cleanup in case anything ever survived on a slow system.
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
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const noFlagRes = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        path.join(repoRoot, "harness/cli/index.ts"),
        "record",
        "segment",
        "rn-ios",
        "--upstream",
        "stub",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(noFlagRes.status).toBe(2);
    expect(noFlagRes.stdout).toContain("BLOCKED_NEEDS_HUMAN");

    const invalidComboRes = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        path.join(repoRoot, "harness/cli/index.ts"),
        "record",
        "segment",
        "rn-ios",
        "--interactive",
        "--unattended",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(invalidComboRes.status).toBe(1);
    expect(invalidComboRes.stderr).toContain("Cannot combine --interactive and --unattended");
  });
});
