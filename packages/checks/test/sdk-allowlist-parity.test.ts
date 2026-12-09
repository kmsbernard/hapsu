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

  it("matches Mixpanel server and client allowlists", () => {
    const mixpanelSrc = readFileSync(
      path.join(repoRoot, "apps/ingest/src/adapters/mixpanel/libraries.ts"),
      "utf8",
    );
    const server = stringLiteralsInBlock(mixpanelSrc, "export const SERVER_LIBS", "]);");
    const client = mapKeyLiteralsInBlock(mixpanelSrc, "export const CLIENT_LIBS", "]);");
    const expected = [...server, ...client].sort();
    expect(knownSdkNamesFromMcp("mixpanel").sort()).toEqual(expected);
  });
});
