/**
 * Pull request template sections (G-07).
 *
 * A section is an ATX heading whose text is exactly one of the required names.
 * The body runs until the next heading outside a fence. HTML comments are not
 * content, so a leftover placeholder comment is empty. The word None is content.
 * The first heading of each name wins.
 */

export const PR_TEMPLATE_SECTIONS = [
  "Summary",
  "Spec deviations",
  "Work-plan rows",
  "Checks not run",
  "Review record",
] as const;

export type PrTemplateSection = (typeof PR_TEMPLATE_SECTIONS)[number];

export interface TemplateProblem {
  readonly code: "missing-template-section" | "empty-template-section";
  readonly section: PrTemplateSection;
}

export interface TemplateParse {
  readonly sections: Readonly<Partial<Record<PrTemplateSection, string>>>;
  readonly problems: readonly TemplateProblem[];
}

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^(?:`{3,}|~{3,})/;

export function parseTemplateSections(body: string): TemplateParse {
  const found = new Map<PrTemplateSection, string[]>();
  let current: PrTemplateSection | null = null;
  let fence = false;
  for (const line of body.split(/\r?\n/)) {
    if (FENCE.test(line.trim())) {
      fence = !fence;
      if (current) found.get(current)?.push(line);
      continue;
    }
    if (!fence) {
      const heading = headingName(line);
      if (heading !== null) {
        if (isSection(heading) && !found.has(heading)) {
          current = heading;
          found.set(heading, []);
        } else {
          current = null;
        }
        continue;
      }
    }
    if (current) found.get(current)?.push(line);
  }

  const sections: Partial<Record<PrTemplateSection, string>> = {};
  const problems: TemplateProblem[] = [];
  for (const name of PR_TEMPLATE_SECTIONS) {
    const lines = found.get(name);
    if (lines === undefined) {
      problems.push({ code: "missing-template-section", section: name });
      continue;
    }
    const text = lines.join("\n");
    sections[name] = text;
    if (substantive(text) === "") {
      problems.push({ code: "empty-template-section", section: name });
    }
  }
  return { sections, problems };
}

function headingName(line: string): string | null {
  const match = HEADING.exec(line);
  const name = match?.[2];
  if (name === undefined) return null;
  return name.trim();
}

function isSection(name: string): name is PrTemplateSection {
  return (PR_TEMPLATE_SECTIONS as readonly string[]).includes(name);
}

function substantive(text: string): string {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, "").trim();
}
