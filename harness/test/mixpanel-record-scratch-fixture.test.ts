import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CaptureRefused,
  LOCATION_KEYS,
  runRecorder,
  sanitizeRecord,
} from "../services/mixpanel/record-scratch-fixture.ts";

const SECRET = "scratch-secret-QQQQQQQQQQQQ";

describe("Mixpanel scratch fixture recorder sanitizer", () => {
  it("replaces location keys with typed placeholders and reports them", () => {
    const { record, replaced } = sanitizeRecord(
      {
        event: "e",
        properties: { mp_country_code: "KR", $city: "Seoul", $region: "Seoul", plan: "pro" },
      },
      "properties",
      [SECRET],
    );
    expect(replaced.sort()).toEqual(["$city", "$region", "mp_country_code"]);
    expect(record.properties).toEqual({
      mp_country_code: "ZZ",
      $city: "Synthetic",
      $region: "Synthetic",
      plan: "pro",
    });
    expect(LOCATION_KEYS).toContain("$timezone");
  });

  it("refuses a record that still holds a credential or an IP address", () => {
    expect(() =>
      sanitizeRecord({ $properties: { note: `x ${SECRET}` } }, "$properties", [SECRET]),
    ).toThrow(CaptureRefused);
    expect(() =>
      sanitizeRecord({ properties: { $ip: "203.0.113.7" } }, "properties", [SECRET]),
    ).toThrow(CaptureRefused);
    expect(() =>
      sanitizeRecord({ properties: { addr: "2001:db8::1" } }, "properties", [SECRET]),
    ).toThrow(CaptureRefused);
    expect(() =>
      sanitizeRecord({ properties: { at: "2026-12-12T02:35:00" } }, "properties", [SECRET]),
    ).not.toThrow();
  });

  it("uses the measure scrubber's IPv6 pattern, so a hex pair is not an address", () => {
    for (const addr of ["2001:db8::1", "::1", "fe80::1:2", "2001:db8:0:0:0:0:0:1"]) {
      expect(() => sanitizeRecord({ properties: { addr } }, "properties", [SECRET])).toThrow(
        CaptureRefused,
      );
    }
    for (const value of ["cafe:babe", "12:34", "seed-user-v2-2026-12-12", "2026-12-12#day"]) {
      expect(() => sanitizeRecord({ properties: { value } }, "properties", [SECRET])).not.toThrow();
    }
  });
});

describe("Mixpanel scratch fixture recorder command", () => {
  let previous: string | undefined;
  let dir: string | undefined;
  afterEach(() => {
    if (previous === undefined) delete process.env.HAPSU_HARNESS_STATE_DIR;
    else process.env.HAPSU_HARNESS_STATE_DIR = previous;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("refuses a credentials.env wider than 0600 before any request", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-mp-record-"));
    fs.writeFileSync(
      path.join(dir, "projects.json"),
      JSON.stringify({
        version: 1,
        projects: [
          {
            service: "mixpanel",
            role: "scratch",
            host: "https://api.mixpanel.com",
            export_host: "https://data.mixpanel.com",
            project_id: "1",
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dir, "credentials.env"),
      "HAPSU_HARNESS_MIXPANEL_SCRATCH_TOKEN=t\n",
      { mode: 0o644 },
    );
    fs.chmodSync(path.join(dir, "credentials.env"), 0o644);
    previous = process.env.HAPSU_HARNESS_STATE_DIR;
    process.env.HAPSU_HARNESS_STATE_DIR = dir;
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((m: unknown) => {
      errors.push(String(m));
    });
    const code = await runRecorder(["--confirm-live", "--out-dir", path.join(dir, "out")]);
    expect(code).toBe(2);
    expect(errors.join("\n")).toContain(
      "BLOCKED_CREDENTIALS: credentials.env mode wider than 0600",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, "out"))).toBe(false);
  });
});
