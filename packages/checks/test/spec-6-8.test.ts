// spec: 6.8.cost

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot, splitTableRow } from "./repo.ts";

const SPEC_REL = "docs/spec/6.8-cost-and-gates.md";
const TOTAL_ITEM = "Total (G2 model, corrected 2026-12-19)";
const TIERS = ["10M", "50M", "100M"] as const;
/** Every row of the cost table, in order, with Markdown emphasis and code marks removed. */
const EXPECTED_ITEMS = [
  "Workers Paid base",
  "Additional Workers requests",
  "Basin Pipelines sink (2 sets)",
  "Basin Pipelines SQL transform (2 sets)",
  "R2 Storage (incl. 1–7d snapshots)",
  "Basin Catalog",
  "Basin SQL queries (incl. metadata cache)",
  "Weekly TTL job (hapsu-jobs)",
  "Weekly GDPR batch (hapsu-jobs)",
  TOTAL_ITEM,
];

type Range = readonly [low: number, high: number];

function read(rel: string): string {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

/** Strips Markdown emphasis and code marks from a table cell. */
function plain(cell: string): string {
  return cell.replace(/[*`]/g, "").trim();
}

/**
 * Parses a dollar cell: `$5.00`, `$0.00 – $6.64` or `~$0`. Cells without a fixed amount
 * (`Minimal`, `Scales with volume`, which the headline lists as "large GDPR rewrites
 * separate") count as zero. Anything else is a malformed cell.
 */
function parseDollarRange(cell: string): Range {
  const text = plain(cell);
  if (text === "Minimal" || text === "Scales with volume" || text === "~$0") return [0, 0];
  const range = /^\$(\d+\.\d{2}) – \$(\d+\.\d{2})$/.exec(text);
  if (range) return [Number(range[1]), Number(range[2])];
  const single = /^\$(\d+\.\d{2})$/.exec(text);
  if (single) return [Number(single[1]), Number(single[1])];
  throw new Error(`not a dollar amount: ${cell}`);
}

function costTable(markdown: string): Map<string, readonly string[]> {
  const lines = markdown.split("\n");
  const marker = lines.findIndex((line) => line.trim() === "<!-- spec-id: 6.8.cost -->");
  expect(marker).toBeGreaterThanOrEqual(0);
  const header = splitTableRow(lines[marker + 1] ?? "").map((cell) => cell.trim());
  expect(header.slice(1, 4)).toEqual(["10M events/mo", "50M events/mo", "100M events/mo"]);
  const rows = new Map<string, readonly string[]>();
  for (let i = marker + 3; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.trim().startsWith("|")) break;
    const cells = splitTableRow(line);
    expect(cells.length, `row width at ${SPEC_REL}:${i + 1}`).toBe(header.length);
    const item = plain(cells[0] ?? "");
    expect(rows.has(item), `duplicate cost row ${item}`).toBe(false);
    rows.set(item, cells.slice(1));
  }
  return rows;
}

function cents(value: number): number {
  return Math.round(value * 100);
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function usdRange([low, high]: Range, sep: string): string {
  return low === high ? usd(low) : `${usd(low)}${sep}${usd(high)}`;
}

describe("spec 6.8.cost monthly cost table", () => {
  const rows = costTable(read(SPEC_REL));
  const totalRow = rows.get(TOTAL_ITEM);
  const totals = (totalRow ?? []).slice(0, 3).map(parseDollarRange);

  it("parses dollar cells and rejects malformed ones", () => {
    expect(parseDollarRange("**$1.50 – $16.29**")).toEqual([1.5, 16.29]);
    expect(parseDollarRange("$0.45")).toEqual([0.45, 0.45]);
    expect(parseDollarRange("**~$0**")).toEqual([0, 0]);
    expect(() => parseDollarRange("TBD")).toThrow();
    expect(() => parseDollarRange("$15–$44")).toThrow();
  });

  it("has a total row whose low and high amounts equal the sum of the item rows per tier", () => {
    expect([...rows.keys()], "cost table rows and their order").toEqual(EXPECTED_ITEMS);
    expect(totalRow).toBeDefined();
    for (const [column, tier] of TIERS.entries()) {
      let low = 0;
      let high = 0;
      for (const [item, cells] of rows) {
        if (item === TOTAL_ITEM) continue;
        const [l, h] = parseDollarRange(cells[column] ?? "");
        expect(l, `${item} at ${tier}`).toBeLessThanOrEqual(h);
        low += cents(l);
        high += cents(h);
      }
      const total = totals[column];
      expect(total, `total at ${tier}`).toBeDefined();
      if (!total) continue;
      expect([low, high], `sum of rows at ${tier}`).toEqual([cents(total[0]), cents(total[1])]);
    }
  });

  it("states the same totals in the headline, spec 6.7 row 3, project brief, costs guide, and home page, and the README starting figure", () => {
    const [t10, t50, t100] = totals;
    expect(t10 && t50 && t100).toBeTruthy();
    if (!t10 || !t50 || !t100) return;

    const headline = totalRow?.[3] ?? "";
    expect(headline).toContain(
      `${usdRange(t10, "–")}/mo at 10M, ${usdRange(t50, "–")}/mo at 50M, ${usdRange(t100, "–")}/mo at 100M`,
    );

    const spec67 = read("docs/spec/6.7-non-functional.md");
    expect(spec67).toContain(
      `**${usdRange(t10, "–")}/month at 10M events/month, ${usdRange(t50, "–")}/month at 50M events/month, ${usdRange(t100, "–")}/month at 100M events/month**`,
    );

    // README states only the starting (10M) figure; the Costs guide carries all three tiers.
    expect(t10[0], "10M total is a single figure").toBe(t10[1]);
    const readme = read("README.md");
    expect(readme).toContain(`modeled monthly cost starts at ${usdRange(t10, "–")} `);
    expect(readme).toContain("](https://kmsbernard.github.io/hapsu/operate/costs-and-quotas/)");

    const guide = read("docs/guides/costs-and-quotas.md");
    expect(guide).toContain(`| 10M | **\`${usdRange(t10, " – ")} / mo\`** |`);
    expect(guide).toContain(`| 50M | **\`${usdRange(t50, " – ")} / mo\`** |`);
    expect(guide).toContain(`| 100M | **\`${usdRange(t100, " – ")} / mo\`** |`);

    const brief = read("docs/hapsu-project-brief.md");
    expect(brief).toContain(
      `${usdRange(t10, "–")}/month at 10M events/month, ${usdRange(t50, "–")}/month at 50M, and ${usdRange(t100, "–")}/month at 100M`,
    );
    expect(brief).toContain(
      `${usdRange(t10, "–")}/mo at 10M, ${usdRange(t50, "–")}/mo at 50M, ${usdRange(t100, "–")}/mo at 100M`,
    );

    const home = read("website/src/content/docs/index.mdx");
    expect(home).toContain(usdRange(t10, "–"));
  });
});
