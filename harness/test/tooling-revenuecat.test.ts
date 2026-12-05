import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProtocolInventory } from "../cli/inventory.ts";
import { collectPreflight } from "../cli/preflight.ts";
import {
  inspectStateDir,
  renderStateDirTemplates,
  resolveHarnessStateDir,
} from "../cli/state-dir.ts";
import { revenuecatManifest } from "../protocols/index.ts";

describe("H10 agent tooling: state dir, preflight, inventory", () => {
  it("resolves state directory precedence: HAPSU_HARNESS_STATE_DIR > XDG_STATE_HOME > default", () => {
    expect(resolveHarnessStateDir({ HAPSU_HARNESS_STATE_DIR: "/tmp/custom-dir" })).toBe(
      path.resolve("/tmp/custom-dir"),
    );
    expect(resolveHarnessStateDir({ XDG_STATE_HOME: "/tmp/xdg-state" })).toBe(
      path.resolve("/tmp/xdg-state", "hapsu-harness"),
    );
    expect(resolveHarnessStateDir({})).toBe(
      path.join(os.homedir(), ".local", "state", "hapsu-harness"),
    );
  });

  it("refuses credentials.env wider than 0600 and validates projects.json cleanly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-state-test-"));
    try {
      const templates = renderStateDirTemplates();
      fs.writeFileSync(path.join(tmp, "projects.json"), templates.projectsJson, "utf8");
      const credPath = path.join(tmp, "credentials.env");
      fs.writeFileSync(credPath, "HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY=phc_test\n", "utf8");
      fs.chmodSync(credPath, 0o644);

      const wide = inspectStateDir({ HAPSU_HARNESS_STATE_DIR: tmp });
      expect(wide.state.projects?.projects.length).toBe(8);
      expect(wide.state.credentialsModeError).toContain("wider than 0600");
      expect(wide.credentials.HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY).toBeUndefined();

      fs.chmodSync(credPath, 0o600);
      const tight = inspectStateDir({
        HAPSU_HARNESS_STATE_DIR: tmp,
        HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY: "env_wins",
      });
      expect(tight.state.credentialsModeError).toBeUndefined();
      // Environment variable overrides credentials.env (§9.5)
      expect(tight.credentials.HAPSU_HARNESS_POSTHOG_SCRATCH_WRITE_KEY).toBe("env_wins");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("collectPreflight returns the full 6-cell grid for every service", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-preflight-test-"));
    try {
      const report = collectPreflight({ HAPSU_HARNESS_STATE_DIR: path.join(tmp, "missing") });
      expect(report.stateDir.exists).toBe(false);
      // 4 services × 6 cells = 24 cells
      expect(report.grid).toHaveLength(24);
      const rcL1 = report.grid.find(
        (c) => c.service === "revenuecat" && c.axis === "ingest" && c.level === 1,
      );
      const rcL2 = report.grid.find(
        (c) => c.service === "revenuecat" && c.axis === "ingest" && c.level === 2,
      );
      const rcL3 = report.grid.find(
        (c) => c.service === "revenuecat" && c.axis === "ingest" && c.level === 3,
      );
      expect(rcL1?.verdict).toBe("PASS");
      expect(rcL2?.verdict).toBe("BLOCKED_NEEDS_HUMAN");
      expect(rcL3?.state).toBe("n/a");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("buildProtocolInventory inspects RevenueCat wire key paths and golden row fill rates", async () => {
    const inv = await buildProtocolInventory(revenuecatManifest);
    expect(inv.protocol).toBe("revenuecat");
    expect(inv.senders).toHaveLength(1);
    const webhook = inv.senders[0];
    expect(webhook?.ingestFixtures).toBe(6);
    expect(webhook?.rowCount).toBe(5); // TEST event discarded
    expect(webhook?.wireKeyPaths.some((p) => p.path === "event.type")).toBe(true);
    const countryCol = webhook?.columnFillRates.find((c) => c.column === "country_code");
    expect(countryCol?.fillRatePct).toBe(100);
  });
});
