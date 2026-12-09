import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const listPath = path.join(repoRoot, "harness/reencoded-wire.json");

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const abs = path.join(dir, name);
    if (statSync(abs).isDirectory()) walk(abs, out);
    else if (name.endsWith(".json")) out.push(abs);
  }
}

function reencodedFixtures(): string[] {
  const files: string[] = [];
  walk(path.join(repoRoot, "fixtures"), files);
  const hits: string[] = [];
  for (const abs of files) {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(abs, "utf8")) as unknown;
    } catch {
      continue;
    }
    if (
      typeof data === "object" &&
      data !== null &&
      (data as { wire?: unknown }).wire === "reencoded"
    ) {
      hits.push(path.relative(repoRoot, abs).split(path.sep).join("/"));
    }
  }
  hits.sort();
  return hits;
}

describe("reencoded fixture ratchet", () => {
  it("matches the committed list, so the set cannot grow or shrink unnoticed", () => {
    const committed = JSON.parse(readFileSync(listPath, "utf8")) as unknown;
    expect(Array.isArray(committed)).toBe(true);
    const listed = [...(committed as string[])].sort();
    expect(committed).toEqual(listed);
    const found = reencodedFixtures();
    expect(found, "Update harness/reencoded-wire.json to the new set").toEqual(listed);
  });
});
