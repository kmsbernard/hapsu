import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

// A unit test run must never reach a live service, whatever is on the machine (#355).
// Every test file gets a fresh, empty harness state directory, so nothing reads the real
// `~/.local/state/hapsu-harness` (or a developer's own HAPSU_HARNESS_STATE_DIR). Tests that need
// state still set their own HAPSU_HARNESS_STATE_DIR and restore this one afterwards.
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-harness-test-state-"));
process.env.HAPSU_HARNESS_STATE_DIR = isolated;

// Vendor credentials exported in the developer's shell would override a test's own fixture
// (env wins over credentials.env) and could be printed in an assertion diff. Clear them so
// every test file starts from only the values it installs itself.
for (const name of Object.keys(process.env)) {
  if (/^HAPSU_HARNESS_(POSTHOG|MIXPANEL|SEGMENT|REVENUECAT)_/.test(name)) delete process.env[name];
}

afterAll(() => {
  fs.rmSync(isolated, { recursive: true, force: true });
});
