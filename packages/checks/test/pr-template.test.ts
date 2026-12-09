import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PR_TEMPLATE_SECTIONS,
  type PrTemplateSection,
  parseTemplateSections,
} from "../src/pr-template.ts";
import { repoRoot } from "./repo.ts";

function document(emptySection?: PrTemplateSection, emptyBody = ""): string {
  return PR_TEMPLATE_SECTIONS.map((name) => {
    const text = name === emptySection ? emptyBody : "None";
    return `## ${name}\n\n${text}\n`;
  }).join("\n");
}

function without(section: PrTemplateSection): string {
  return PR_TEMPLATE_SECTIONS.filter((name) => name !== section)
    .map((name) => `## ${name}\n\nNone\n`)
    .join("\n");
}

describe("pull request template", () => {
  it("has each required section, filled in, with no placeholder comment", () => {
    const text = readFileSync(path.join(repoRoot, ".github/pull_request_template.md"), "utf8");
    const parsed = parseTemplateSections(text);
    expect(parsed.problems).toEqual([]);
    expect(Object.keys(parsed.sections).sort()).toEqual([...PR_TEMPLATE_SECTIONS].sort());
    let cursor = -1;
    for (const name of PR_TEMPLATE_SECTIONS) {
      const at = text.indexOf(`## ${name}`, cursor + 1);
      expect(at, name).toBeGreaterThan(cursor);
      cursor = at;
    }
    expect(text).not.toMatch(/<!--/);
  });

  it("accepts None in every section", () => {
    expect(parseTemplateSections(document()).problems).toEqual([]);
  });

  it.each(PR_TEMPLATE_SECTIONS)("rejects an empty %s section", (section) => {
    expect(parseTemplateSections(document(section, "")).problems).toEqual([
      { code: "empty-template-section", section },
    ]);
    expect(parseTemplateSections(document(section, " \n\t")).problems).toEqual([
      { code: "empty-template-section", section },
    ]);
    expect(parseTemplateSections(document(section, "<!-- fill this in -->")).problems).toEqual([
      { code: "empty-template-section", section },
    ]);
  });

  it.each(PR_TEMPLATE_SECTIONS)("rejects a missing %s section", (section) => {
    expect(parseTemplateSections(without(section)).problems).toEqual([
      { code: "missing-template-section", section },
    ]);
  });

  it("keeps text that follows an HTML comment, and ignores a fenced heading", () => {
    expect(parseTemplateSections(document("Summary", "<!-- note -->\nDone")).problems).toEqual([]);
    const fenced = [
      "## Summary",
      "",
      "```",
      "## Summary",
      "```",
      "Still the summary.",
      "",
      ...PR_TEMPLATE_SECTIONS.filter((name) => name !== "Summary").flatMap((name) => [
        `## ${name}`,
        "",
        "None",
        "",
      ]),
    ].join("\n");
    const parsed = parseTemplateSections(fenced);
    expect(parsed.problems).toEqual([]);
    expect(parsed.sections.Summary).toContain("Still the summary.");
  });
});
