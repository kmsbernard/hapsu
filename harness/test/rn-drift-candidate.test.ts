import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildRnDriftExecutionPlan,
  buildScratchPackageJson,
  type CommandSpec,
  diffProtectedPathSnapshots,
  hasProtectedPathDiff,
  type ManagedProcess,
  parseRnDriftArgs,
  prepareScratchApp,
  REPO_ROOT,
  resolveRnDriftTarget,
  resolveTargetSdkVersion,
  runRnDriftCandidate,
  type StepExecResult,
  snapshotProtectedPaths,
  validateOutJsonPath,
  validateScratchDirIsolation,
  verifyInstalledSdkVersion,
} from "../../poc/5/rn-recorder/agent/rn-drift-candidate.ts";
import { runDrift } from "../cli/drift.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds a minimal fake repository root outside the real repo so tests can safely simulate
 * sample-app copying and even test SAFETY_VIOLATION mutations without touching the real repo.
 */
function makeFakeRepo(): string {
  const fakeRepo = makeTempDir("hapsu-fake-repo-");
  const appDir = path.join(fakeRepo, "poc/5/rn-recorder/app");
  fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "node_modules/some-dep"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "ios"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "android"), { recursive: true });
  fs.mkdirSync(path.join(appDir, ".expo"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "variants/posthog-v1"), { recursive: true });
  fs.mkdirSync(path.join(fakeRepo, "fixtures/segment/rn-ios/2.24.2/recorded-ios"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(fakeRepo, "harness"), { recursive: true });

  fs.copyFileSync(
    path.join(REPO_ROOT, "poc/5/rn-recorder/app/package.json"),
    path.join(appDir, "package.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "poc/5/rn-recorder/app/package-lock.json"),
    path.join(appDir, "package-lock.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "poc/5/rn-recorder/app/variants/posthog-v1/package.json"),
    path.join(appDir, "variants/posthog-v1/package.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "poc/5/rn-recorder/app/variants/posthog-v1/package-lock.json"),
    path.join(appDir, "variants/posthog-v1/package-lock.json"),
  );
  fs.writeFileSync(
    path.join(appDir, "App.tsx"),
    "export default function App() { return null; }\n",
  );
  fs.writeFileSync(path.join(appDir, "src/config.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(appDir, "node_modules/some-dep/index.js"), "// should not copy\n");
  fs.writeFileSync(path.join(appDir, "ios/Placeholder.txt"), "should not copy\n");
  fs.writeFileSync(path.join(appDir, "android/Placeholder.txt"), "should not copy\n");
  fs.writeFileSync(path.join(appDir, ".expo/cache.json"), "{}\n");

  fs.writeFileSync(
    path.join(fakeRepo, "fixtures/segment/rn-ios/2.24.2/recorded-ios/baseline-segment-1.json"),
    '{"format":2}\n',
  );
  fs.writeFileSync(path.join(fakeRepo, "fixtures/rows-changelog.json"), '{"entries":[]}\n');
  fs.writeFileSync(path.join(fakeRepo, "harness/reencoded-wire.json"), '{"entries":[]}\n');

  return fakeRepo;
}

function makeFakeInstalledPkg(scratchAppDir: string, pkgName: string, version: string): void {
  const pkgDir = path.join(scratchAppDir, "node_modules", ...pkgName.split("/"));
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    `${JSON.stringify({ name: pkgName, version }, null, 2)}\n`,
    "utf8",
  );
}

function writeSampleFormat2Fixture(
  filePath: string,
  opts: {
    readonly protocol: string;
    readonly senderId: string;
    readonly packageName: string;
    readonly version: string;
  },
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = JSON.stringify({
    batch: [
      {
        type: "track",
        event: "Order Completed",
        messageId: "msg-1",
        anonymousId: "anon-1",
        timestamp: "2026-12-09T00:00:00.000Z",
        context: { library: { name: "analytics-react-native", version: opts.version } },
      },
    ],
    writeKey: "FAKE_WRITE_KEY_rn",
  });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify(
      {
        format: 2,
        protocol: opts.protocol,
        scenario: "baseline-segment",
        sender: {
          id: opts.senderId,
          package: opts.packageName,
          version: opts.version,
        },
        received_at: "2026-12-09T00:00:00.000Z",
        request: {
          method: "POST",
          path: "/v1/b",
          query: "",
          headers: { "content-type": "application/json" },
          body_text: body,
          body_base64: Buffer.from(body, "utf8").toString("base64"),
        },
        response: { status: 200, headers: {}, body: { success: true } },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

describe("rn-drift-candidate argument parsing", () => {
  it("handles --help and -h", () => {
    expect(parseRnDriftArgs(["--help"])).toEqual({ ok: true, help: true });
    expect(parseRnDriftArgs(["-h"])).toEqual({ ok: true, help: true });
  });

  it("parses full flag set in space and equals forms", () => {
    const parsed = parseRnDriftArgs([
      "--protocol",
      "mixpanel",
      "--sender=rn-js",
      "--sdk-version=4.2.0-beta.1",
      "--platform",
      "android",
      "--device=Pixel_9",
      "--mode",
      "faults",
      "--scenario=mixpanel-status-0",
      "--port",
      "8799",
      "--timeout=300",
      "--scratch-dir",
      "/tmp/custom-scratch",
      "--keep-scratch",
      "--out-json=/tmp/report.json",
      "--no-worker-replay",
      "--dry-run",
      "--json",
    ]);
    expect(parsed).toEqual({
      ok: true,
      protocol: "mixpanel",
      sender: "rn-js",
      sdkVersion: "4.2.0-beta.1",
      latest: false,
      platform: "android",
      device: "Pixel_9",
      mode: "faults",
      scenario: "mixpanel-status-0",
      port: 8799,
      timeoutSeconds: 300,
      scratchDir: "/tmp/custom-scratch",
      keepScratch: true,
      outJson: "/tmp/report.json",
      noWorkerReplay: true,
      samePin: false,
      dryRun: true,
      json: true,
    });
  });

  it("treats --sdk-version latest identically to --latest", () => {
    const a = parseRnDriftArgs([
      "--protocol",
      "segment",
      "--sender",
      "rn-ios",
      "--sdk-version",
      "latest",
    ]);
    const b = parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--latest"]);
    expect(a.ok && !a.help && a.latest).toBe(true);
    expect(b.ok && !b.help && b.latest).toBe(true);
    expect(a).toEqual(b);
  });

  it("rejects missing required flags, invalid versions, bad ports/timeouts, and conflicting flags", () => {
    expect(parseRnDriftArgs([]).ok).toBe(false);
    expect(parseRnDriftArgs(["--protocol", "segment"]).ok).toBe(false);
    expect(parseRnDriftArgs(["--sender", "rn-ios"]).ok).toBe(false);
    expect(
      parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--sdk-version", "^2.25.0"])
        .ok,
    ).toBe(false);
    expect(
      parseRnDriftArgs([
        "--protocol",
        "segment",
        "--sender",
        "rn-ios",
        "--sdk-version",
        "2.25.0;rm",
      ]).ok,
    ).toBe(false);
    expect(
      parseRnDriftArgs([
        "--protocol",
        "segment",
        "--sender",
        "rn-ios",
        "--latest",
        "--sdk-version",
        "2.25.0",
      ]).ok,
    ).toBe(false);
    expect(
      parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--same-pin", "--latest"])
        .ok,
    ).toBe(false);
    expect(
      parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--platform", "web"]).ok,
    ).toBe(false);
    expect(
      parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--mode", "live"]).ok,
    ).toBe(false);
    expect(
      parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--port", "0"]).ok,
    ).toBe(false);
    expect(
      parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--port", "70000"]).ok,
    ).toBe(false);
    expect(
      parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--timeout", "0"]).ok,
    ).toBe(false);
    expect(parseRnDriftArgs(["--protocol", "segment", "--sender", "rn-ios", "--bogus"]).ok).toBe(
      false,
    );
  });
});

describe("rn-drift-candidate target and version resolution", () => {
  it("resolves all supported rn-expo senders and infers platform & JS mode", () => {
    const cases = [
      {
        protocol: "segment",
        sender: "rn-ios",
        platform: "ios",
        pkg: "@segment/analytics-react-native",
        js: false,
      },
      {
        protocol: "segment",
        sender: "rn-android",
        platform: "android",
        pkg: "@segment/analytics-react-native",
        js: false,
      },
      {
        protocol: "posthog",
        sender: "rn-ios",
        platform: "ios",
        pkg: "posthog-react-native",
        js: false,
      },
      {
        protocol: "posthog",
        sender: "rn-android",
        platform: "android",
        pkg: "posthog-react-native",
        js: false,
      },
      {
        protocol: "posthog",
        sender: "rn-ios-v1",
        platform: "ios",
        pkg: "posthog-react-native",
        js: false,
      },
      {
        protocol: "posthog",
        sender: "rn-android-v1",
        platform: "android",
        pkg: "posthog-react-native",
        js: false,
      },
      {
        protocol: "mixpanel",
        sender: "rn-ios",
        platform: "ios",
        pkg: "mixpanel-react-native",
        js: false,
      },
      {
        protocol: "mixpanel",
        sender: "rn-android",
        platform: "android",
        pkg: "mixpanel-react-native",
        js: false,
      },
      {
        protocol: "mixpanel",
        sender: "rn-js",
        platform: "ios",
        pkg: "mixpanel-react-native",
        js: true,
      },
    ] as const;

    for (const c of cases) {
      const res = resolveRnDriftTarget({ protocol: c.protocol, sender: c.sender });
      expect(res.ok, `${c.protocol}/${c.sender}`).toBe(true);
      if (res.ok) {
        expect(res.target.platform).toBe(c.platform);
        expect(res.target.packageName).toBe(c.pkg);
        expect(res.target.mixpanelJsMode).toBe(c.js);
      }
    }

    const rnJsAndroid = resolveRnDriftTarget({
      protocol: "mixpanel",
      sender: "rn-js",
      platform: "android",
    });
    expect(rnJsAndroid.ok && rnJsAndroid.target.platform).toBe("android");
    expect(rnJsAndroid.ok && rnJsAndroid.target.mixpanelJsMode).toBe(true);
  });

  it("refuses pinned legacy sender segment/rn-legacy with BLOCKED_NEEDS_HUMAN (exit 2, Q4)", () => {
    const res = resolveRnDriftTarget({ protocol: "segment", sender: "rn-legacy" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe("BLOCKED_NEEDS_HUMAN");
      expect(res.exitCode).toBe(2);
      expect(res.error).toContain("BLOCKED_NEEDS_HUMAN");
      expect(res.error).toContain("Q4");
    }
  });

  it("rejects non-rn-expo senders, platform mismatches, and unknown protocols/senders", () => {
    const py = resolveRnDriftTarget({ protocol: "segment", sender: "python" });
    expect(py.ok).toBe(false);
    if (!py.ok) expect(py.exitCode).toBe(1);

    const mismatch = resolveRnDriftTarget({
      protocol: "segment",
      sender: "rn-ios",
      platform: "android",
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error).toContain("Platform mismatch");

    expect(resolveRnDriftTarget({ protocol: "unknown", sender: "rn-ios" }).ok).toBe(false);
    expect(resolveRnDriftTarget({ protocol: "segment", sender: "rn-unknown" }).ok).toBe(false);
  });

  it("resolves explicit version without querying registry, resolves --latest via npm, and handles --same-pin", async () => {
    const targetRes = resolveRnDriftTarget({ protocol: "segment", sender: "rn-ios" });
    expect(targetRes.ok).toBe(true);
    if (!targetRes.ok) return;

    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      expect(String(input)).toContain(
        "registry.npmjs.org/%40segment%2Fanalytics-react-native/latest",
      );
      return new Response(JSON.stringify({ version: "2.26.0" }), { status: 200 });
    };

    // 1. Explicit version: zero registry calls.
    const explicit = await resolveTargetSdkVersion({
      target: targetRes.target,
      parsed: { sdkVersion: "2.25.0", latest: false, samePin: false },
      fetchImpl: mockFetch,
    });
    expect(explicit).toEqual({ ok: true, targetVersion: "2.25.0", versionSource: "explicit" });
    expect(fetchCalls).toBe(0);

    // 2. Same-pin: zero registry calls, rejects conflicting --sdk-version.
    const samePin = await resolveTargetSdkVersion({
      target: targetRes.target,
      parsed: { latest: false, samePin: true },
      fetchImpl: mockFetch,
    });
    expect(samePin).toEqual({ ok: true, targetVersion: "2.24.2", versionSource: "same-pin" });
    expect(fetchCalls).toBe(0);

    const badSamePin = await resolveTargetSdkVersion({
      target: targetRes.target,
      parsed: { sdkVersion: "2.25.0", latest: false, samePin: true },
      fetchImpl: mockFetch,
    });
    expect(badSamePin.ok).toBe(false);

    // 3. Latest: queries npm registry.
    const latest = await resolveTargetSdkVersion({
      target: targetRes.target,
      parsed: { latest: true, samePin: false },
      fetchImpl: mockFetch,
    });
    expect(latest).toEqual({ ok: true, targetVersion: "2.26.0", versionSource: "registry-latest" });
    expect(fetchCalls).toBe(1);

    // 4. Registry failure -> BLOCKED_ENV (exit 2).
    const failFetch: typeof fetch = async () => new Response("down", { status: 503 });
    const regFail = await resolveTargetSdkVersion({
      target: targetRes.target,
      parsed: { latest: true, samePin: false },
      fetchImpl: failFetch,
    });
    expect(regFail.ok).toBe(false);
    if (!regFail.ok) {
      expect(regFail.status).toBe("BLOCKED_ENV");
      expect(regFail.exitCode).toBe(2);
    }
  });
});

describe("scratch isolation and protected-path immutability guards", () => {
  it("enforces scratch directory sits strictly outside repo, fixtures, root, homedir, and tmpdir", () => {
    const fakeRepo = makeFakeRepo();
    const safeOutside = path.join(os.tmpdir(), "hapsu-rn-drift-safe-sub-test");

    expect(validateScratchDirIsolation(safeOutside, fakeRepo).ok).toBe(true);
    expect(validateScratchDirIsolation(fakeRepo, fakeRepo).ok).toBe(false);
    expect(validateScratchDirIsolation(path.join(fakeRepo, "scratch"), fakeRepo).ok).toBe(false);
    expect(validateScratchDirIsolation(path.join(fakeRepo, "fixtures/tmp"), fakeRepo).ok).toBe(
      false,
    );
    expect(validateScratchDirIsolation("/", fakeRepo).ok).toBe(false);
    expect(validateScratchDirIsolation(os.homedir(), fakeRepo).ok).toBe(false);
    expect(validateScratchDirIsolation(os.tmpdir(), fakeRepo).ok).toBe(false);

    // Symlink outside repo pointing INTO repo must also be rejected.
    const linkParent = makeTempDir("hapsu-symlink-test-");
    const sneakyLink = path.join(linkParent, "link-to-repo");
    fs.symlinkSync(fakeRepo, sneakyLink);
    expect(validateScratchDirIsolation(path.join(sneakyLink, "sub"), fakeRepo).ok).toBe(false);
  });

  it("refuses --out-json inside fixtures, app, frozen contracts, or governance files", () => {
    const fakeRepo = makeFakeRepo();
    const outside = path.join(makeTempDir("hapsu-out-safe-"), "drift.json");

    expect(validateOutJsonPath(outside, fakeRepo).ok).toBe(true);
    expect(validateOutJsonPath(path.join(fakeRepo, "fixtures/drift.json"), fakeRepo).ok).toBe(
      false,
    );
    expect(
      validateOutJsonPath(path.join(fakeRepo, "fixtures/rows-changelog.json"), fakeRepo).ok,
    ).toBe(false);
    expect(
      validateOutJsonPath(path.join(fakeRepo, "harness/reencoded-wire.json"), fakeRepo).ok,
    ).toBe(false);
    expect(
      validateOutJsonPath(path.join(fakeRepo, "poc/5/rn-recorder/app/drift.json"), fakeRepo).ok,
    ).toBe(false);
    expect(
      validateOutJsonPath(path.join(fakeRepo, "packages/schema/drift.json"), fakeRepo).ok,
    ).toBe(false);
    expect(
      validateOutJsonPath(path.join(fakeRepo, "packages/core/src/drift.json"), fakeRepo).ok,
    ).toBe(false);
    expect(validateOutJsonPath(path.join(fakeRepo, "harness/core/drift.json"), fakeRepo).ok).toBe(
      false,
    );
    expect(validateOutJsonPath(path.join(fakeRepo, "docs/spec-waivers.json"), fakeRepo).ok).toBe(
      false,
    );
    expect(
      validateOutJsonPath(path.join(fakeRepo, "packages/checks/known-defects.json"), fakeRepo).ok,
    ).toBe(false);
  });

  it("detects added, modified, or removed files across fixtures/, reencoded-wire.json, and app pins", () => {
    const fakeRepo = makeFakeRepo();
    const before = snapshotProtectedPaths(fakeRepo);
    expect(
      hasProtectedPathDiff(diffProtectedPathSnapshots(before, snapshotProtectedPaths(fakeRepo))),
    ).toBe(false);

    // Mutate fixtures/
    const addedFixture = path.join(
      fakeRepo,
      "fixtures/segment/rn-ios/2.24.2/recorded-ios/extra.json",
    );
    fs.writeFileSync(addedFixture, "{}\n");
    const diffAdded = diffProtectedPathSnapshots(before, snapshotProtectedPaths(fakeRepo));
    expect(diffAdded.added).toEqual(["fixtures/segment/rn-ios/2.24.2/recorded-ios/extra.json"]);

    // Modify harness/reencoded-wire.json and app/package.json
    fs.writeFileSync(path.join(fakeRepo, "harness/reencoded-wire.json"), '{"entries":["x"]}\n');
    fs.writeFileSync(
      path.join(fakeRepo, "poc/5/rn-recorder/app/package.json"),
      '{"modified":true}\n',
    );
    const diffMod = diffProtectedPathSnapshots(before, snapshotProtectedPaths(fakeRepo));
    expect(diffMod.modified).toContain("harness/reencoded-wire.json");
    expect(diffMod.modified).toContain("poc/5/rn-recorder/app/package.json");
  });
});

describe("scratch app copy and package.json rewrite", () => {
  it("rewrites dependencies in scratch copy without touching repo app/package.json and handles PostHog overrides", () => {
    const fakeRepo = makeFakeRepo();
    const beforeSnapshot = snapshotProtectedPaths(fakeRepo);

    // 1. Segment bump: 2.24.2 -> 2.25.0 (removes lockfile, keeps @posthog/core override).
    const segTarget = resolveRnDriftTarget({ protocol: "segment", sender: "rn-ios" });
    expect(segTarget.ok).toBe(true);
    if (!segTarget.ok) return;

    const scratchSeg = path.join(makeTempDir("hapsu-scratch-seg-"), "app");
    const prepSeg = prepareScratchApp({
      repoRoot: fakeRepo,
      scratchAppDir: scratchSeg,
      target: segTarget.target,
      targetVersion: "2.25.0",
    });
    expect(prepSeg.usedLockfile).toBe("none");
    expect(prepSeg.installArgs).toEqual(["install", "--no-audit", "--no-fund"]);
    expect(fs.existsSync(path.join(scratchSeg, "package-lock.json"))).toBe(false);
    expect(fs.existsSync(path.join(scratchSeg, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(scratchSeg, "ios"))).toBe(false);
    expect(fs.existsSync(path.join(scratchSeg, "android"))).toBe(false);
    expect(fs.existsSync(path.join(scratchSeg, ".expo"))).toBe(false);
    expect(fs.existsSync(path.join(scratchSeg, "variants"))).toBe(false);
    expect(fs.existsSync(path.join(scratchSeg, "src/config.ts"))).toBe(true);

    const segPkg = JSON.parse(fs.readFileSync(path.join(scratchSeg, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      overrides?: Record<string, string>;
    };
    expect(segPkg.dependencies["@segment/analytics-react-native"]).toBe("2.25.0");
    expect(segPkg.overrides?.["@posthog/core"]).toBe("1.69.2");

    // 2. PostHog bump away from 4.87.3 (e.g. 5.2.0): drops stale @posthog/core override.
    const phTarget = resolveRnDriftTarget({ protocol: "posthog", sender: "rn-ios" });
    expect(phTarget.ok).toBe(true);
    if (!phTarget.ok) return;

    const scratchPh = path.join(makeTempDir("hapsu-scratch-ph-"), "app");
    const prepPh = prepareScratchApp({
      repoRoot: fakeRepo,
      scratchAppDir: scratchPh,
      target: phTarget.target,
      targetVersion: "5.2.0",
    });
    expect(prepPh.usedLockfile).toBe("none");
    const phPkg = JSON.parse(fs.readFileSync(path.join(scratchPh, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      overrides?: Record<string, string>;
    };
    expect(phPkg.dependencies["posthog-react-native"]).toBe("5.2.0");
    expect(phPkg.overrides).toBeUndefined();

    // 3. PostHog Capture v1 exact same-pin (rn-ios-v1 @ 5.1.0): uses variants/posthog-v1 + npm ci.
    const phV1Target = resolveRnDriftTarget({ protocol: "posthog", sender: "rn-ios-v1" });
    expect(phV1Target.ok).toBe(true);
    if (!phV1Target.ok) return;

    const scratchPhV1 = path.join(makeTempDir("hapsu-scratch-phv1-"), "app");
    const prepPhV1 = prepareScratchApp({
      repoRoot: fakeRepo,
      scratchAppDir: scratchPhV1,
      target: phV1Target.target,
      targetVersion: "5.1.0",
    });
    expect(prepPhV1.usedLockfile).toBe("posthog-v1");
    expect(prepPhV1.installArgs).toEqual(["ci", "--no-audit", "--no-fund"]);
    expect(fs.existsSync(path.join(scratchPhV1, "package-lock.json"))).toBe(true);
    const phV1Pkg = JSON.parse(fs.readFileSync(path.join(scratchPhV1, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      overrides?: Record<string, string>;
    };
    expect(phV1Pkg.dependencies["posthog-react-native"]).toBe("5.1.0");
    expect(phV1Pkg.overrides?.["@posthog/core"]).toBe("1.72.0");

    // 4. Base same-pin (segment/rn-ios @ 2.24.2): keeps base lockfile + npm ci.
    const scratchSame = path.join(makeTempDir("hapsu-scratch-same-"), "app");
    const prepSame = prepareScratchApp({
      repoRoot: fakeRepo,
      scratchAppDir: scratchSame,
      target: segTarget.target,
      targetVersion: "2.24.2",
    });
    expect(prepSame.usedLockfile).toBe("base");
    expect(prepSame.installArgs).toEqual(["ci", "--no-audit", "--no-fund"]);
    expect(fs.existsSync(path.join(scratchSame, "package-lock.json"))).toBe(true);

    // 5. Verify repo's app/package.json and fixtures/ remained completely untouched.
    expect(
      hasProtectedPathDiff(
        diffProtectedPathSnapshots(beforeSnapshot, snapshotProtectedPaths(fakeRepo)),
      ),
    ).toBe(false);
  });

  it("verifies installed SDK version in scratch node_modules and fails closed on mismatch", () => {
    const scratchApp = makeTempDir("hapsu-verify-pkg-");
    expect(
      verifyInstalledSdkVersion(scratchApp, "@segment/analytics-react-native", "2.25.0").ok,
    ).toBe(false);

    makeFakeInstalledPkg(scratchApp, "@segment/analytics-react-native", "2.24.2");
    const mismatch = verifyInstalledSdkVersion(
      scratchApp,
      "@segment/analytics-react-native",
      "2.25.0",
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error).toContain("mismatch");

    makeFakeInstalledPkg(scratchApp, "@segment/analytics-react-native", "2.25.0");
    expect(
      verifyInstalledSdkVersion(scratchApp, "@segment/analytics-react-native", "2.25.0"),
    ).toEqual({
      ok: true,
      installedVersion: "2.25.0",
    });
  });

  it("preserves non-posthog overrides when bumping posthog-react-native", () => {
    const phTarget = resolveRnDriftTarget({ protocol: "posthog", sender: "rn-ios" });
    expect(phTarget.ok).toBe(true);
    if (!phTarget.ok) return;

    const rewritten = buildScratchPackageJson({
      basePackageJson: {
        dependencies: { "posthog-react-native": "4.87.3" },
        overrides: { "@posthog/core": "1.69.2", "other-pkg": "1.0.0" },
      },
      target: phTarget.target,
      targetVersion: "5.3.0",
    });
    expect(rewritten.packageJson.overrides).toEqual({ "other-pkg": "1.0.0" });
  });
});

describe("execution plan and runRnDriftCandidate orchestration", () => {
  it("builds exact commands with HAPSU_NO_STORED_AUTH=1, --unattended, driver env, and --candidate-dir", () => {
    const parsed = parseRnDriftArgs([
      "--protocol",
      "mixpanel",
      "--sender",
      "rn-js",
      "--platform",
      "android",
      "--device",
      "Pixel_9",
      "--sdk-version",
      "4.2.0",
      "--port",
      "8791",
      "--timeout",
      "420",
      "--scenario",
      "baseline-mixpanel",
      "--no-worker-replay",
    ]);
    expect(parsed.ok && !parsed.help).toBe(true);
    if (!parsed.ok || parsed.help) return;

    const target = resolveRnDriftTarget(parsed);
    expect(target.ok).toBe(true);
    if (!target.ok) return;

    const scratchDir = "/tmp/hapsu-rn-drift-plan-test";
    const plan = buildRnDriftExecutionPlan({
      repoRoot: "/repo",
      scratchDir,
      target: target.target,
      targetVersion: "4.2.0",
      versionSource: "explicit",
      parsed,
    });

    expect(plan.candidateDir).toBe(path.join(scratchDir, "out/mixpanel/rn-js/4.2.0"));
    expect(plan.record.env.HAPSU_NO_STORED_AUTH).toBe("1");
    expect(plan.record.args).toEqual([
      "harness",
      "record",
      "mixpanel",
      "rn-js",
      "--mode",
      "payloads",
      "--upstream",
      "stub",
      "--unattended",
      "--port",
      "8791",
      "--timeout",
      "420",
      "--scenario",
      "baseline-mixpanel",
      "--out",
      path.join(scratchDir, "out"),
    ]);
    expect(plan.launch.cwd).toBe(path.join(scratchDir, "app"));
    expect(plan.launch.args).toEqual(["expo", "run:android", "--device", "Pixel_9"]);
    expect(plan.launch.env.EXPO_PUBLIC_HAPSU_DRIVE).toBe("1");
    expect(plan.launch.env.EXPO_PUBLIC_MIXPANEL_JS_MODE).toBe("1");
    expect(plan.launch.env.EXPO_PUBLIC_HAPSU_RECORDER).toBe("http://10.0.2.2:8791");
    expect(plan.launch.env.EXPO_PUBLIC_HAPSU_RECORDER_PORT).toBe("8791");
    expect(plan.launch.env.REACT_NATIVE_PACKAGER_HOSTNAME).toBeUndefined();

    // Verify iOS plan sets loopback recorder URL and Metro packager hostname.
    const iosParsed = parseRnDriftArgs([
      "--protocol",
      "segment",
      "--sender",
      "rn-ios",
      "--sdk-version",
      "2.25.0",
    ]);
    expect(iosParsed.ok && !iosParsed.help).toBe(true);
    if (iosParsed.ok && !iosParsed.help) {
      const iosTarget = resolveRnDriftTarget(iosParsed);
      expect(iosTarget.ok).toBe(true);
      if (iosTarget.ok) {
        const iosPlan = buildRnDriftExecutionPlan({
          repoRoot: "/repo",
          scratchDir,
          target: iosTarget.target,
          targetVersion: "2.25.0",
          versionSource: "explicit",
          parsed: iosParsed,
        });
        expect(iosPlan.launch.env.EXPO_PUBLIC_HAPSU_RECORDER).toBe("http://127.0.0.1:8787");
        expect(iosPlan.launch.env.REACT_NATIVE_PACKAGER_HOSTNAME).toBe("127.0.0.1");
        expect(iosPlan.launch.env.EXPO_PUBLIC_MIXPANEL_JS_MODE).toBeUndefined();
      }
    }
    expect(plan.drift.env.HAPSU_NO_STORED_AUTH).toBe("1");
    expect(plan.drift.args).toEqual([
      "harness",
      "drift",
      "--protocol",
      "mixpanel",
      "--sender",
      "rn-js",
      "--candidate-dir",
      path.join(scratchDir, "out/mixpanel/rn-js/4.2.0"),
      "--no-worker-replay",
      "--out-json",
      path.join(scratchDir, "drift-report.json"),
      "--markdown",
    ]);
  });

  it("supports --dry-run on Linux and macOS with zero filesystem side effects", async () => {
    const fakeRepo = makeFakeRepo();
    const before = snapshotProtectedPaths(fakeRepo);
    const scratchPath = path.join(makeTempDir("hapsu-dry-parent-"), "never-created");
    const logs: string[] = [];
    const errors: string[] = [];

    let stepsCalled = 0;
    const code = await runRnDriftCandidate(
      [
        "--protocol",
        "segment",
        "--sender",
        "rn-ios",
        "--sdk-version",
        "2.25.0",
        "--scratch-dir",
        scratchPath,
        "--dry-run",
        "--json",
      ],
      {
        repoRoot: fakeRepo,
        platform: "linux",
        log: (l) => logs.push(l),
        errorLog: (l) => errors.push(l),
        runStep: async () => {
          stepsCalled += 1;
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        },
      },
    );

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(stepsCalled).toBe(0);
    expect(fs.existsSync(scratchPath)).toBe(false);
    const out = JSON.parse(logs.join("\n")) as {
      dryRun: boolean;
      liveSupportedOnHost: boolean;
      plan: { targetVersion: string; candidateDir: string };
    };
    expect(out.dryRun).toBe(true);
    expect(out.liveSupportedOnHost).toBe(false);
    expect(out.plan.targetVersion).toBe("2.25.0");
    expect(out.plan.candidateDir).toBe(path.join(scratchPath, "out/segment/rn-ios/2.25.0"));
    expect(
      hasProtectedPathDiff(diffProtectedPathSnapshots(before, snapshotProtectedPaths(fakeRepo))),
    ).toBe(false);
  });

  it("blocks live execution on non-macOS hosts with BLOCKED_ENV (exit 2)", async () => {
    const fakeRepo = makeFakeRepo();
    const logs: string[] = [];
    const code = await runRnDriftCandidate(
      ["--protocol", "segment", "--sender", "rn-ios", "--sdk-version", "2.25.0"],
      {
        repoRoot: fakeRepo,
        platform: "linux",
        log: (l) => logs.push(l),
      },
    );
    expect(code).toBe(2);
    expect(logs.join("\n")).toContain("BLOCKED_ENV");
  });

  it("refuses non-empty existing --scratch-dir without deleting its contents", async () => {
    const fakeRepo = makeFakeRepo();
    const existing = makeTempDir("hapsu-existing-scratch-");
    const sentinel = path.join(existing, "keep-me.txt");
    fs.writeFileSync(sentinel, "do not delete\n");

    const logs: string[] = [];
    const code = await runRnDriftCandidate(
      [
        "--protocol",
        "segment",
        "--sender",
        "rn-ios",
        "--sdk-version",
        "2.25.0",
        "--scratch-dir",
        existing,
      ],
      {
        repoRoot: fakeRepo,
        platform: "darwin",
        log: (l) => logs.push(l),
      },
    );

    expect(code).toBe(2);
    expect(logs.join("\n")).toContain("BLOCKED_ENV");
    expect(fs.existsSync(sentinel)).toBe(true);
  });

  it("runs full end-to-end mocked workflow: copy -> install -> prebuild -> record+launch -> drift --candidate-dir -> cleanup", async () => {
    const fakeRepo = makeFakeRepo();
    const tmpBase = makeTempDir("hapsu-e2e-tmp-");
    const outJson = path.join(makeTempDir("hapsu-e2e-out-"), "drift-out.json");
    const before = snapshotProtectedPaths(fakeRepo);

    const events: string[] = [];
    let observedScratchDir = "";
    let observedCandidateDir = "";
    let appTerminated = false;

    const runStep = async (name: string, spec: CommandSpec): Promise<StepExecResult> => {
      events.push(`step:${name}`);
      if (name === "install") {
        // Verify scratch app has rewritten package.json and simulate npm install.
        const pkg = JSON.parse(fs.readFileSync(path.join(spec.cwd, "package.json"), "utf8")) as {
          dependencies: Record<string, string>;
        };
        expect(pkg.dependencies["@segment/analytics-react-native"]).toBe("2.25.0");
        makeFakeInstalledPkg(spec.cwd, "@segment/analytics-react-native", "2.25.0");
        observedScratchDir = path.dirname(spec.cwd);
        return { exitCode: 0, signal: null, stdout: "installed", stderr: "" };
      }
      if (name === "prebuild") {
        expect(spec.args).toEqual(["expo", "prebuild", "--platform", "ios"]);
        return { exitCode: 0, signal: null, stdout: "prebuilt", stderr: "" };
      }
      if (name === "drift") {
        const candIdx = spec.args.indexOf("--candidate-dir");
        observedCandidateDir = spec.args[candIdx + 1] ?? "";
        const outIdx = spec.args.indexOf("--out-json");
        const driftJsonOut = spec.args[outIdx + 1] as string;
        expect(spec.env.HAPSU_NO_STORED_AUTH).toBe("1");
        fs.writeFileSync(
          driftJsonOut,
          JSON.stringify({
            schema_version: 1,
            checked_at: "2026-12-09T00:00:00.000Z",
            needsIssue: false,
            results: [
              {
                protocol: "segment",
                sender: "rn-ios",
                runtime: "rn-expo",
                package: "@segment/analytics-react-native",
                pinnedVersion: "2.24.2",
                latestVersion: "2.25.0",
                verdict: "COMPATIBLE",
                detail: "normalized recording identical",
                diffs: [],
              },
            ],
          }),
        );
        return {
          exitCode: 0,
          signal: null,
          stdout: "| segment | rn-ios | COMPATIBLE |",
          stderr: "",
        };
      }
      throw new Error(`Unexpected step ${name}`);
    };

    let finishRecorder!: (res: StepExecResult) => void;
    const recorderDone = new Promise<StepExecResult>((resolve) => {
      finishRecorder = resolve;
    });
    let finishApp!: (res: StepExecResult) => void;
    const appDone = new Promise<StepExecResult>((resolve) => {
      finishApp = resolve;
    });

    const startProcess = (name: string, spec: CommandSpec): ManagedProcess => {
      events.push(`start:${name}`);
      if (name === "record") {
        expect(spec.args).toContain("--unattended");
        expect(spec.args).toContain("--upstream");
        expect(spec.args).toContain("stub");
        const outIdx = spec.args.indexOf("--out");
        const scratchOut = spec.args[outIdx + 1] as string;
        expect(scratchOut).toBe(path.join(observedScratchDir, "out"));
        return {
          wait: () => recorderDone,
          terminate: async () => {
            const res: StepExecResult = {
              exitCode: null,
              signal: "SIGTERM",
              stdout: "",
              stderr: "",
            };
            finishRecorder(res);
            return res;
          },
        };
      }
      if (name === "launch") {
        expect(spec.env.EXPO_PUBLIC_HAPSU_DRIVE).toBe("1");
        // Simulate app driving scenario -> recorder writes Format 2 fixture into scratch out -> exits 0.
        const fixturePath = path.join(
          observedScratchDir,
          "out/segment/rn-ios/2.25.0/recorded-ios/baseline-segment-01.json",
        );
        writeSampleFormat2Fixture(fixturePath, {
          protocol: "segment",
          senderId: "rn-ios",
          packageName: "@segment/analytics-react-native",
          version: "2.25.0",
        });
        queueMicrotask(() => {
          finishRecorder({ exitCode: 0, signal: null, stdout: "driver-finished", stderr: "" });
        });
        return {
          wait: () => appDone,
          terminate: async () => {
            appTerminated = true;
            const res: StepExecResult = {
              exitCode: null,
              signal: "SIGTERM",
              stdout: "",
              stderr: "",
            };
            finishApp(res);
            return res;
          },
        };
      }
      throw new Error(`Unexpected process ${name}`);
    };

    const logs: string[] = [];
    const errors: string[] = [];

    const code = await runRnDriftCandidate(
      [
        "--protocol",
        "segment",
        "--sender",
        "rn-ios",
        "--sdk-version",
        "2.25.0",
        "--out-json",
        outJson,
        "--json",
      ],
      {
        repoRoot: fakeRepo,
        platform: "darwin",
        tmpDir: tmpBase,
        runStep,
        startProcess,
        waitForRecorderReady: async () => {
          events.push("ready:record");
          return { ready: true };
        },
        log: (l) => logs.push(l),
        errorLog: (l) => errors.push(l),
      },
    );

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(events).toEqual([
      "step:install",
      "step:prebuild",
      "start:record",
      "ready:record",
      "start:launch",
      "step:drift",
    ]);
    expect(appTerminated).toBe(true);
    expect(observedCandidateDir).toBe(path.join(observedScratchDir, "out/segment/rn-ios/2.25.0"));
    // Scratch directory was cleaned up automatically (no --keep-scratch).
    expect(fs.existsSync(observedScratchDir)).toBe(false);
    // Out-json was preserved.
    expect(fs.existsSync(outJson)).toBe(true);

    const summary = JSON.parse(logs.join("\n")) as {
      verdict: string;
      recordedFixtureCount: number;
      scratchCleaned: boolean;
    };
    expect(summary.verdict).toBe("COMPATIBLE");
    expect(summary.recordedFixtureCount).toBe(1);
    expect(summary.scratchCleaned).toBe(true);

    // Zero mutations to fixtures/ or repo pins.
    expect(
      hasProtectedPathDiff(diffProtectedPathSnapshots(before, snapshotProtectedPaths(fakeRepo))),
    ).toBe(false);
  });

  it("fails closed with SAFETY_VIOLATION if any file under fixtures/ is mutated during execution", async () => {
    const fakeRepo = makeFakeRepo();
    const tmpBase = makeTempDir("hapsu-safety-tmp-");
    const errors: string[] = [];
    let observedScratchDir = "";

    const code = await runRnDriftCandidate(
      ["--protocol", "segment", "--sender", "rn-ios", "--sdk-version", "2.25.0"],
      {
        repoRoot: fakeRepo,
        platform: "darwin",
        tmpDir: tmpBase,
        runStep: async (name, spec) => {
          if (name === "install") {
            observedScratchDir = path.dirname(spec.cwd);
            makeFakeInstalledPkg(spec.cwd, "@segment/analytics-react-native", "2.25.0");
            // Simulate a rogue mutation inside fixtures/.
            fs.writeFileSync(
              path.join(fakeRepo, "fixtures/segment/rn-ios/2.24.2/recorded-ios/rogue.json"),
              '{"rogue":true}\n',
            );
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          }
          if (name === "prebuild") {
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          }
          if (name === "drift") {
            const outIdx = spec.args.indexOf("--out-json");
            fs.writeFileSync(
              spec.args[outIdx + 1] as string,
              JSON.stringify({
                schema_version: 1,
                checked_at: "2026-12-09T00:00:00.000Z",
                needsIssue: false,
                results: [
                  {
                    protocol: "segment",
                    sender: "rn-ios",
                    runtime: "rn-expo",
                    package: "@segment/analytics-react-native",
                    pinnedVersion: "2.24.2",
                    latestVersion: "2.25.0",
                    verdict: "COMPATIBLE",
                    detail: "ok",
                    diffs: [],
                  },
                ],
              }),
            );
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          }
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        },
        startProcess: (name) => {
          if (name === "record") {
            const fixturePath = path.join(
              observedScratchDir,
              "out/segment/rn-ios/2.25.0/recorded-ios/baseline-segment-01.json",
            );
            writeSampleFormat2Fixture(fixturePath, {
              protocol: "segment",
              senderId: "rn-ios",
              packageName: "@segment/analytics-react-native",
              version: "2.25.0",
            });
            return {
              wait: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "" }),
              terminate: async () => undefined,
            };
          }
          return {
            wait: () => new Promise<StepExecResult>(() => {}),
            terminate: async () => undefined,
          };
        },
        waitForRecorderReady: async () => ({ ready: true }),
        log: () => {},
        errorLog: (l) => errors.push(l),
      },
    );

    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("SAFETY_VIOLATION");
    expect(errors.join("\n")).toContain("fixtures/segment/rn-ios/2.24.2/recorded-ios/rogue.json");
    expect(fs.existsSync(observedScratchDir)).toBe(false);
  });

  it("stops BLOCKED_ENV (exit 2) when recorder exits 2 early or drift returns NATIVE_UPDATE_DUE, and exits 1 on app failure or CHECK_ERROR", async () => {
    const fakeRepo = makeFakeRepo();

    // Case A: Recorder exits 2 (BLOCKED_ENV from env-check.sh) before ready.
    const logsA: string[] = [];
    let launchStarted = false;
    const codeA = await runRnDriftCandidate(
      ["--protocol", "segment", "--sender", "rn-ios", "--sdk-version", "2.25.0"],
      {
        repoRoot: fakeRepo,
        platform: "darwin",
        tmpDir: makeTempDir("hapsu-case-a-"),
        runStep: async (name, spec) => {
          if (name === "install") {
            makeFakeInstalledPkg(spec.cwd, "@segment/analytics-react-native", "2.25.0");
          }
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        },
        startProcess: (name) => {
          if (name === "launch") launchStarted = true;
          return {
            wait: async () => ({
              exitCode: 2,
              signal: null,
              stdout: "BLOCKED_ENV: missing xcodebuild",
              stderr: "",
            }),
            terminate: async () => undefined,
          };
        },
        waitForRecorderReady: async ({ recorder }) => {
          const early = await recorder.wait();
          return { ready: false, reason: "early exit", earlyExit: early };
        },
        log: (l) => logsA.push(l),
        errorLog: () => {},
      },
    );
    expect(codeA).toBe(2);
    expect(launchStarted).toBe(false);
    expect(logsA.join("\n")).toContain("BLOCKED_ENV");

    // Case B: Expo launch fails before recorder finishes -> recorder terminated cleanly, exit 1.
    let recorderTerminated = false;
    const errorsB: string[] = [];
    const codeB = await runRnDriftCandidate(
      ["--protocol", "segment", "--sender", "rn-ios", "--sdk-version", "2.25.0"],
      {
        repoRoot: fakeRepo,
        platform: "darwin",
        tmpDir: makeTempDir("hapsu-case-b-"),
        runStep: async (name, spec) => {
          if (name === "install") {
            makeFakeInstalledPkg(spec.cwd, "@segment/analytics-react-native", "2.25.0");
          }
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        },
        startProcess: (name) => {
          if (name === "record") {
            return {
              wait: () => new Promise<StepExecResult>(() => {}),
              terminate: async () => {
                recorderTerminated = true;
                return undefined;
              },
            };
          }
          return {
            wait: async () => ({
              exitCode: 1,
              signal: null,
              stdout: "",
              stderr: "xcodebuild failed",
            }),
            terminate: async () => undefined,
          };
        },
        waitForRecorderReady: async () => ({ ready: true }),
        log: () => {},
        errorLog: (l) => errorsB.push(l),
      },
    );
    expect(codeB).toBe(1);
    expect(recorderTerminated).toBe(true);
    expect(errorsB.join("\n")).toContain("Expo app launch failed");

    // Case C: drift returns NATIVE_UPDATE_DUE despite --candidate-dir -> exit 2 (BLOCKED_ENV).
    const logsC: string[] = [];
    let scratchC = "";
    const codeC = await runRnDriftCandidate(
      ["--protocol", "segment", "--sender", "rn-ios", "--sdk-version", "2.25.0"],
      {
        repoRoot: fakeRepo,
        platform: "darwin",
        tmpDir: makeTempDir("hapsu-case-c-"),
        runStep: async (name, spec) => {
          if (name === "install") {
            scratchC = path.dirname(spec.cwd);
            makeFakeInstalledPkg(spec.cwd, "@segment/analytics-react-native", "2.25.0");
          }
          if (name === "drift") {
            const outIdx = spec.args.indexOf("--out-json");
            fs.writeFileSync(
              spec.args[outIdx + 1] as string,
              JSON.stringify({
                schema_version: 1,
                checked_at: "2026-12-09T00:00:00.000Z",
                needsIssue: true,
                results: [
                  {
                    protocol: "segment",
                    sender: "rn-ios",
                    runtime: "rn-expo",
                    package: "@segment/analytics-react-native",
                    pinnedVersion: "2.24.2",
                    latestVersion: "2.25.0",
                    verdict: "NATIVE_UPDATE_DUE",
                    detail: "not compared",
                    diffs: [],
                  },
                ],
              }),
            );
          }
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        },
        startProcess: (name) => {
          if (name === "record") {
            writeSampleFormat2Fixture(
              path.join(
                scratchC,
                "out/segment/rn-ios/2.25.0/recorded-ios/baseline-segment-01.json",
              ),
              {
                protocol: "segment",
                senderId: "rn-ios",
                packageName: "@segment/analytics-react-native",
                version: "2.25.0",
              },
            );
            return {
              wait: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "" }),
              terminate: async () => undefined,
            };
          }
          return {
            wait: () => new Promise<StepExecResult>(() => {}),
            terminate: async () => undefined,
          };
        },
        waitForRecorderReady: async () => ({ ready: true }),
        log: (l) => logsC.push(l),
        errorLog: () => {},
      },
    );
    expect(codeC).toBe(2);
    expect(logsC.join("\n")).toContain("NATIVE_UPDATE_DUE");

    // Case D: drift returns CHECK_ERROR -> exit 1.
    let scratchD = "";
    const codeD = await runRnDriftCandidate(
      ["--protocol", "segment", "--sender", "rn-ios", "--sdk-version", "2.25.0", "--keep-scratch"],
      {
        repoRoot: fakeRepo,
        platform: "darwin",
        tmpDir: makeTempDir("hapsu-case-d-"),
        runStep: async (name, spec) => {
          if (name === "install") {
            scratchD = path.dirname(spec.cwd);
            makeFakeInstalledPkg(spec.cwd, "@segment/analytics-react-native", "2.25.0");
          }
          if (name === "drift") {
            const outIdx = spec.args.indexOf("--out-json");
            fs.writeFileSync(
              spec.args[outIdx + 1] as string,
              JSON.stringify({
                schema_version: 1,
                checked_at: "2026-12-09T00:00:00.000Z",
                needsIssue: true,
                results: [
                  {
                    protocol: "segment",
                    sender: "rn-ios",
                    runtime: "rn-expo",
                    package: "@segment/analytics-react-native",
                    pinnedVersion: "2.24.2",
                    latestVersion: "2.25.0",
                    verdict: "CHECK_ERROR",
                    detail: "worker replay failed",
                    diffs: [],
                  },
                ],
              }),
            );
            return { exitCode: 1, signal: null, stdout: "", stderr: "check error" };
          }
          return { exitCode: 0, signal: null, stdout: "", stderr: "" };
        },
        startProcess: (name) => {
          if (name === "record") {
            writeSampleFormat2Fixture(
              path.join(
                scratchD,
                "out/segment/rn-ios/2.25.0/recorded-ios/baseline-segment-01.json",
              ),
              {
                protocol: "segment",
                senderId: "rn-ios",
                packageName: "@segment/analytics-react-native",
                version: "2.25.0",
              },
            );
            return {
              wait: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "" }),
              terminate: async () => undefined,
            };
          }
          return {
            wait: () => new Promise<StepExecResult>(() => {}),
            terminate: async () => undefined,
          };
        },
        waitForRecorderReady: async () => ({ ready: true }),
        log: () => {},
        errorLog: () => {},
      },
    );
    expect(codeD).toBe(1);
    // --keep-scratch preserved the directory.
    expect(fs.existsSync(scratchD)).toBe(true);
  });

  it("integrates directly with real runDrift --candidate-dir using the planned scratch directory layout", async () => {
    const beforeRealRepo = snapshotProtectedPaths(REPO_ROOT);
    const tmpBase = makeTempDir("hapsu-real-drift-int-");
    const committedSegDir = path.join(REPO_ROOT, "fixtures/segment/rn-ios/2.24.2/recorded-ios");

    let scratchDir = "";
    const logs: string[] = [];
    const errors: string[] = [];

    const code = await runRnDriftCandidate(
      [
        "--protocol",
        "segment",
        "--sender",
        "rn-ios",
        "--sdk-version",
        "2.25.0",
        "--no-worker-replay",
        "--json",
      ],
      {
        repoRoot: REPO_ROOT,
        platform: "darwin",
        tmpDir: tmpBase,
        runStep: async (name, spec) => {
          if (name === "install") {
            scratchDir = path.dirname(spec.cwd);
            makeFakeInstalledPkg(spec.cwd, "@segment/analytics-react-native", "2.25.0");
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          }
          if (name === "prebuild") {
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          }
          if (name === "drift") {
            // Invoke the REAL `runDrift` CLI handler with the exact args planned by the script!
            // Strip leading `["harness", "drift"]` so `runDrift` gets the drift subcommand args.
            expect(spec.args.slice(0, 2)).toEqual(["harness", "drift"]);
            const driftCode = await runDrift(spec.args.slice(2), {
              fetchImpl: async () =>
                new Response(JSON.stringify({ version: "2.25.0" }), { status: 200 }),
            });
            return { exitCode: driftCode, signal: null, stdout: "", stderr: "" };
          }
          throw new Error(`Unexpected step ${name}`);
        },
        startProcess: (name) => {
          if (name === "record") {
            // Copy committed Segment RN iOS captures into `<scratch>/out/segment/rn-ios/2.25.0/recorded-ios/`
            // with `sender.version = "2.25.0"`, matching what `recorder.ts` emits on a real run.
            const destDir = path.join(scratchDir, "out/segment/rn-ios/2.25.0/recorded-ios");
            fs.mkdirSync(destDir, { recursive: true });
            for (const file of fs.readdirSync(committedSegDir)) {
              if (!file.endsWith(".json")) continue;
              const src = path.join(committedSegDir, file);
              const dst = path.join(destDir, file);
              if (file.endsWith(".rows.json")) {
                fs.copyFileSync(src, dst);
                continue;
              }
              const parsed = JSON.parse(fs.readFileSync(src, "utf8")) as {
                sender: Record<string, unknown>;
              };
              parsed.sender = { ...parsed.sender, version: "2.25.0" };
              fs.writeFileSync(dst, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
            }
            return {
              wait: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "" }),
              terminate: async () => undefined,
            };
          }
          return {
            wait: () => new Promise<StepExecResult>(() => {}),
            terminate: async () => undefined,
          };
        },
        waitForRecorderReady: async () => ({ ready: true }),
        log: (l) => logs.push(l),
        errorLog: (l) => errors.push(l),
      },
    );

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    const parsedOut = JSON.parse(logs.join("\n")) as {
      verdict: string;
      recordedFixtureCount: number;
      driftReport: { results: { verdict: string; latestVersion: string }[] };
    };
    expect(parsedOut.verdict).toBe("COMPATIBLE");
    expect(parsedOut.recordedFixtureCount).toBeGreaterThan(0);
    expect(parsedOut.driftReport.results[0]?.verdict).toBe("COMPATIBLE");
    expect(parsedOut.driftReport.results[0]?.latestVersion).toBe("2.25.0");

    // Verify zero mutations on the real repository's fixtures/ and app pins.
    expect(
      hasProtectedPathDiff(
        diffProtectedPathSnapshots(beforeRealRepo, snapshotProtectedPaths(REPO_ROOT)),
      ),
    ).toBe(false);
  });
});
