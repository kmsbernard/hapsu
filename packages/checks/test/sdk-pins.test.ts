import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot, splitTableRow } from "./repo.ts";

interface SenderPin {
  readonly packageName: string;
  readonly version: string;
  readonly legacy: boolean;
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
    const source = readFileSync(path.join(dir, file), "utf8");
    const start = source.indexOf("const senders");
    const end = source.indexOf("];", start);
    const body = source.slice(start, end);
    for (const part of body.split(/\n {2}\{/)) {
      const packageName = part.match(/package: "([^"]+)"/)?.[1];
      const version = part.match(/\n\s*version: "([^"]+)"/)?.[1];
      if (!packageName || !version) continue;
      senders.push({ packageName, version, legacy: part.includes("pinnedLegacyReason:") });
    }
  }
  return senders;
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
    const versionCell = cells[3] ?? "";
    const version =
      versionCell.match(/tested `([^`]+)`/)?.[1] ??
      versionCell.match(/recorded with `([^`]+)`/)?.[1];
    expect(packageName, line).toBeTruthy();
    expect(version, line).toBeTruthy();
    const set = pins.get(packageName ?? "") ?? new Set<string>();
    set.add(version ?? "");
    pins.set(packageName ?? "", set);
  }
  return pins;
}

describe("SDK guide version pins", () => {
  it("match the non-legacy manifest sender versions", () => {
    const documented = guidePins();
    const senders = manifestSenders().filter((sender) => !sender.legacy);
    expect(documented.size).toBeGreaterThan(0);
    for (const [packageName, versions] of documented) {
      const pinned = new Set(
        senders
          .filter((sender) => sender.packageName === packageName)
          .map((sender) => sender.version),
      );
      expect([...pinned].sort(), packageName).toEqual([...versions].sort());
    }
  });
});
