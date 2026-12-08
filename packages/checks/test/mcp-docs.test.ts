import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot, splitTableRow } from "./repo.ts";

interface ToolTtl {
  readonly name: string;
  readonly ttl: number | null;
}

function constList(source: string, exportName: string): string[] {
  const match = source.match(
    new RegExp(`export const ${exportName}[\\s\\S]*?= \\[([\\s\\S]*?)\\]`),
  );
  expect(match?.[1], exportName).toBeTruthy();
  return [...(match?.[1] ?? "").matchAll(/\b(\w+)\b/g)].map((hit) => hit[1] ?? "");
}

function toolsFromCode(): ToolTtl[] {
  const indexPath = path.join(repoRoot, "apps/mcp/src/tools/index.ts");
  const index = readFileSync(indexPath, "utf8");
  const imports = new Map<string, string>();
  for (const hit of index.matchAll(/import \{ (\w+) \} from "\.\/([\w-]+)\.ts"/g)) {
    if (hit[1] && hit[2]) imports.set(hit[1], hit[2]);
  }
  const order = constList(index, "ALL_TOOLS").flatMap((token) =>
    token === "V0_TOOLS" ? constList(index, "V0_TOOLS") : [token],
  );
  return order.map((constName) => {
    const file = imports.get(constName);
    expect(file, constName).toBeTruthy();
    const src = readFileSync(path.join(repoRoot, "apps/mcp/src/tools", `${file}.ts`), "utf8");
    const at = src.indexOf(`export const ${constName} = defineTool(`);
    expect(at, constName).toBeGreaterThanOrEqual(0);
    const slice = src.slice(at, at + 6000);
    const name = slice.match(/name: "([^"]+)"/)?.[1];
    const ttlRaw = slice.match(/cacheTtlSeconds: (null|\d+)/)?.[1];
    expect(name, constName).toBeTruthy();
    expect(ttlRaw, constName).toBeTruthy();
    return { name: name ?? "", ttl: ttlRaw === "null" ? null : Number(ttlRaw) };
  });
}

function cacheCell(cell: string): number | null {
  if (/no cache/i.test(cell)) return null;
  const minutes = cell.match(/(\d+)\s*min/);
  if (minutes?.[1]) return Number(minutes[1]) * 60;
  const plain = cell.replace(/[`*]/g, "").trim();
  if (/static/i.test(plain) || plain === "Basin SQL") return null;
  throw new Error(`Could not read a cache TTL from "${cell}"`);
}

function toolsFromSpec(): ToolTtl[] {
  const markdown = readFileSync(path.join(repoRoot, "docs/spec/6.5-remote-mcp.md"), "utf8");
  const lines = markdown.split("\n");
  const header = lines.findIndex((line) => line.startsWith("| Tool |"));
  expect(header).toBeGreaterThanOrEqual(0);
  const tools: ToolTtl[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break;
    const cells = splitTableRow(line);
    const name = cells[0]?.match(/`([a-z_]+)`/)?.[1];
    expect(name, line).toBeTruthy();
    tools.push({ name: name ?? "", ttl: cacheCell(cells[1] ?? "") });
  }
  return tools;
}

function operationsCache(): Map<string, number | null> {
  const markdown = readFileSync(path.join(repoRoot, "docs/guides/operations.md"), "utf8");
  const start = markdown.indexOf("Activates MCP metadata caching");
  expect(start).toBeGreaterThanOrEqual(0);
  const paragraph = markdown.slice(start, markdown.indexOf("\n\n", start));
  const found = new Map<string, number | null>();
  for (const hit of paragraph.matchAll(/`([a-z_]+)`\s*\((\d+)\s*min\)/g)) {
    if (hit[1] && hit[2]) found.set(hit[1], Number(hit[2]) * 60);
  }
  const uncached = paragraph.match(/`([a-z_]+)` and `([a-z_]+)` are not cached/);
  expect(uncached?.[1]).toBeTruthy();
  expect(uncached?.[2]).toBeTruthy();
  if (uncached?.[1]) found.set(uncached[1], null);
  if (uncached?.[2]) found.set(uncached[2], null);
  return found;
}

// spec: 6.5.tools
describe("MCP tool names and cache TTLs", () => {
  it("matches spec 6.5 and the operations guide to ALL_TOOLS", () => {
    const code = toolsFromCode();
    expect(code).toHaveLength(10);
    expect(toolsFromSpec()).toEqual(code);

    const documented = operationsCache();
    for (const tool of code) {
      if (tool.name === "get_schema") {
        expect(documented.has("get_schema")).toBe(false);
        expect(tool.ttl).toBeNull();
        continue;
      }
      expect(documented.get(tool.name), tool.name).toBe(tool.ttl);
    }
    for (const name of documented.keys()) {
      expect(
        code.some((tool) => tool.name === name),
        name,
      ).toBe(true);
    }
  });
});
