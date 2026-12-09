import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./repo.ts";

function stringLiteralsInBlock(source: string, marker: string, endMarker: string): string[] {
  const start = source.indexOf(marker);
  expect(start, marker).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(endMarker, start);
  expect(end, endMarker).toBeGreaterThan(start);
  const block = source.slice(start + marker.length, end);
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
}

function mapKeyLiteralsInBlock(source: string, marker: string, endMarker: string): string[] {
  const start = source.indexOf(marker);
  expect(start, marker).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(endMarker, start);
  expect(end, endMarker).toBeGreaterThan(start);
  const block = source.slice(start + marker.length, end);
  return [...block.matchAll(/\[\s*"([^"]+)"\s*,/g)].map((m) => m[1] ?? "");
}

function knownSdkNamesFromMcp(protocol: string): string[] {
  const source = readFileSync(path.join(repoRoot, "apps/mcp/src/tools/get-status.ts"), "utf8");
  const start = source.indexOf("export const KNOWN_SDK_NAMES");
  expect(start).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("};", start);
  const obj = source.slice(start, end);
  return stringLiteralsInBlock(obj, `${protocol}: [`, "]");
}

describe("MCP get_status KNOWN_SDK_NAMES parity with ingest adapters", () => {
  it("matches Segment server, client, and Android-guarded analytics-kotlin allowlists", () => {
    const segmentSrc = readFileSync(
      path.join(repoRoot, "apps/ingest/src/adapters/segment/libraries.ts"),
      "utf8",
    );
    const server = stringLiteralsInBlock(segmentSrc, "const SERVER_LIBRARIES", "]);");
    const client = mapKeyLiteralsInBlock(segmentSrc, "const CLIENT_LIBRARIES", "]);");
    expect(segmentSrc).toContain('name === "analytics-kotlin"');
    const expected = [...server, ...client, "analytics-kotlin"].sort();
    expect(knownSdkNamesFromMcp("segment").sort()).toEqual(expected);
  });

  it("matches PostHog server and client allowlists", () => {
    const posthogSrc = readFileSync(
      path.join(repoRoot, "apps/ingest/src/adapters/posthog/normalize.ts"),
      "utf8",
    );
    const server = stringLiteralsInBlock(posthogSrc, "export const SERVER_LIBS", "]);");
    const client = stringLiteralsInBlock(posthogSrc, "export const CLIENT_LIBS", "]);");
    const expected = [...server, ...client].sort();
    expect(knownSdkNamesFromMcp("posthog").sort()).toEqual(expected);
  });

  it("matches RevenueCat webhook sdk_name", () => {
    const rcSrc = readFileSync(
      path.join(repoRoot, "apps/ingest/src/adapters/revenuecat/normalize.ts"),
      "utf8",
    );
    const match = rcSrc.match(/export const REVENUECAT_SDK_NAME = "([^"]+)"/);
    expect(match?.[1]).toBeTruthy();
    expect(knownSdkNamesFromMcp("revenuecat")).toEqual([match?.[1]]);
  });

  // Pinned against docs/spec/6.2-adapter-layer.md (Mixpanel "Sender class") until the Mixpanel
  // ingest adapter lands; switch to comparing the adapter's constants once implemented.
  const MIXPANEL_SPEC_SDKS = [
    "web",
    "swift",
    "iphone",
    "android",
    "react-native",
    "python",
  ] as const;

  it("matches the exact 6 Mixpanel SDK names contracted in spec 6.2", () => {
    expect(knownSdkNamesFromMcp("mixpanel").sort()).toEqual([...MIXPANEL_SPEC_SDKS].sort());
  });

  it.each(MIXPANEL_SPEC_SDKS)("includes contracted Mixpanel SDK %s from spec 6.2", (sdkName) => {
    const specSrc = readFileSync(path.join(repoRoot, "docs/spec/6.2-adapter-layer.md"), "utf8");
    const senderClassRow = specSrc
      .split("\n")
      .find((line) => line.startsWith("| **Sender class** |"));
    expect(senderClassRow).toBeTruthy();
    expect(senderClassRow).toContain(`\`${sdkName}\``);
    expect(knownSdkNamesFromMcp("mixpanel")).toContain(sdkName);
  });
});
