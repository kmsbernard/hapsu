import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot, splitTableRow } from "./repo.ts";

interface SenderPin {
  readonly id: string;
  readonly packageName: string;
  readonly version: string;
  readonly legacy: boolean;
  readonly protocol: string;
}

function posthogCaptureV1Adapted(): boolean {
  const source = readFileSync(
    path.join(repoRoot, "apps/ingest/src/adapters/posthog/index.ts"),
    "utf8",
  );
  return source.includes("/i/v1/analytics/events");
}

function manifestSenders(): SenderPin[] {
  const dir = path.join(repoRoot, "harness/protocols");
  const files = [
    "segment/index.ts",
    "posthog/index.ts",
    "mixpanel/index.ts",
    "revenuecat/index.ts",
  ];
  const senders: SenderPin[] = [];
  for (const file of files) {
    const protocol = file.split("/")[0] ?? "";
    const source = readFileSync(path.join(dir, file), "utf8");
    const start = source.indexOf("const senders");
    const end = source.indexOf("];", start);
    const body = source.slice(start, end);
    for (const part of body.split(/\n {2}\{/)) {
      const id = part.match(/id: "([^"]+)"/)?.[1];
      const packageName = part.match(/package: "([^"]+)"/)?.[1];
      const version = part.match(/\n\s*version: "([^"]+)"/)?.[1];
      if (!id || !packageName || !version) continue;
      senders.push({
        id,
        packageName,
        version,
        legacy: part.includes("pinnedLegacyReason:"),
        protocol,
      });
    }
  }
  return senders;
}

/** Guide rows and manifest senders are matched per package, with pinned legacy rows kept apart. */
function pinKey(packageName: string, legacy: boolean): string {
  return legacy ? `${packageName} (legacy)` : packageName;
}

function guidePins(): Map<string, Set<string>> {
  const markdown = readFileSync(path.join(repoRoot, "docs/guides/sdks.md"), "utf8");
  const start = markdown.indexOf("## 1. Supported");
  const end = markdown.indexOf("\n## 2.", start);
  const section = markdown.slice(start, end);
  const pins = new Map<string, Set<string>>();
  for (const line of section.split("\n")) {
    if (!line.startsWith("| **")) continue;
    const cells = splitTableRow(line);
    const packageName = [...(cells[2] ?? "").matchAll(/`([^`]+)`/g)]
      .map((hit) => hit[1] ?? "")
      .find((name) => /[A-Za-z]/.test(name) && !/^\d/.test(name));
    const legacy = /\bLegacy\b/.test(cells[1] ?? "");
    const versionCell = cells[3] ?? "";
    const version =
      versionCell.match(/tested `([^`]+)`/)?.[1] ??
      versionCell.match(/recorded with `([^`]+)`/)?.[1];
    expect(packageName, line).toBeTruthy();
    expect(version, line).toBeTruthy();
    const key = pinKey(packageName ?? "", legacy);
    const set = pins.get(key) ?? new Set<string>();
    set.add(version ?? "");
    pins.set(key, set);
  }
  return pins;
}

describe("SDK guide version pins", () => {
  it("match the adapted manifest sender versions, legacy rows against pinned legacy senders", () => {
    const documented = guidePins();
    const v1Adapted = posthogCaptureV1Adapted();
    const senders = manifestSenders().filter(
      (sender) => v1Adapted || !(sender.protocol === "posthog" && sender.id.endsWith("-v1")),
    );
    expect(documented.size).toBeGreaterThan(0);
    // Both PostHog RN rows must stay documented; iterating only documented keys would miss a removed row.
    expect(documented.has("posthog-react-native"), "posthog-react-native row").toBe(true);
    expect(
      documented.has("posthog-react-native (legacy)"),
      "posthog-react-native (legacy) row",
    ).toBe(true);
    for (const [key, versions] of documented) {
      const pinned = new Set(
        senders
          .filter((sender) => pinKey(sender.packageName, sender.legacy) === key)
          .map((sender) => sender.version),
      );
      expect([...pinned].sort(), key).toEqual([...versions].sort());
    }
  });
});
