import { describe, expect, it } from "vitest";
import type { SyncedPage } from "../scripts/pages.ts";
import { SYNCED_PAGES } from "../scripts/pages.ts";
import { buildIndexes, renderAll } from "../scripts/sync-guides.ts";
import {
  convertAlerts,
  fencedLines,
  headingsOf,
  indexSource,
  type LinkContext,
  plainHeading,
  renderPage,
  rewriteDestination,
  rewriteLinks,
  type SourceIndex,
  siteHeading,
} from "../scripts/sync-lib.ts";

const GUIDE = [
  "# Guide",
  "",
  "Intro.",
  "",
  "## 1. Install `hapsu`",
  "",
  "```bash",
  "## not a heading",
  "```",
  "",
  "## 2. Connect",
  "",
  "### Details",
  "",
  "## Intro",
].join("\n");

const OTHER = ["# Other", "", "## Topic", "", "Text."].join("\n");

const guidePages: SyncedPage[] = [
  {
    slug: "start/install",
    title: "Install",
    description: "d",
    source: "docs/guides/guide.md",
    until: "## 2. Connect",
  },
  {
    slug: "start/connect",
    title: "Connect",
    description: "d",
    source: "docs/guides/guide.md",
    from: "## 2. Connect",
  },
];
const otherPages: SyncedPage[] = [
  { slug: "other", title: "Other", description: "d", source: "docs/guides/other.md" },
];

function setup(): Map<string, SourceIndex> {
  return new Map([
    ["docs/guides/guide.md", indexSource(GUIDE, guidePages)],
    ["docs/guides/other.md", indexSource(OTHER, otherPages)],
  ]);
}

const files = new Set([
  "docs/guides/guide.md",
  "docs/guides/other.md",
  "docs/spec",
  "assets/brand/mark.svg",
  "README.md",
]);

function ctx(page = "start/install", source = "docs/guides/guide.md"): LinkContext {
  return {
    source,
    page,
    indexes: setup(),
    exists: (p) => files.has(p),
    isDirectory: (p) => p === "docs/spec",
  };
}

describe("plainHeading", () => {
  it("drops inline markup the way GitHub's anchors do", () => {
    expect(plainHeading("1. Install `hapsu` **now** [here](x.md)<!-- c -->")).toBe(
      "1. Install hapsu now here",
    );
  });
});

describe("indexSource", () => {
  const index = setup().get("docs/guides/guide.md") as SourceIndex;

  it("starts the first page after the H1 and splits at the named heading", () => {
    expect(index.ranges.map((r) => [r.page.slug, r.start, r.end])).toEqual([
      ["start/install", 1, 10],
      ["start/connect", 10, 15],
    ]);
  });

  it("ignores headings inside code fences", () => {
    expect(index.headings.map((h) => h.text)).not.toContain("not a heading");
  });

  it("maps each source anchor to its page, slugged per page", () => {
    expect(index.anchors.get("1-install-hapsu")).toEqual({
      page: "start/install",
      anchor: "1-install-hapsu",
    });
    expect(index.anchors.get("details")).toEqual({ page: "start/connect", anchor: "details" });
    // GitHub names the second "Intro"-like slug in the whole file; on its own page it has no suffix.
    expect(index.anchors.get("intro")).toEqual({ page: "start/connect", anchor: "intro" });
  });

  it("fails when a split heading is missing or not unique", () => {
    expect(() =>
      indexSource(GUIDE, [{ ...guidePages[0], until: "## Missing" } as SyncedPage]),
    ).toThrow(/exactly one line/);
    expect(() => indexSource(`${GUIDE}\n## 2. Connect`, guidePages)).toThrow(/found 2/);
  });

  it("fails when until comes before from", () => {
    expect(() =>
      indexSource(GUIDE, [
        { ...guidePages[0], from: "## 2. Connect", until: "## 1. Install `hapsu`" } as SyncedPage,
      ]),
    ).toThrow(/comes before/);
  });
});

describe("rewriteDestination", () => {
  const rows: [string, string, string, string][] = [
    // [link written in source, page being written, source file, expected]
    ["https://example.com/x", "start/install", "docs/guides/guide.md", "https://example.com/x"],
    ["/absolute/", "start/install", "docs/guides/guide.md", "/absolute/"],
    ["mailto:a@example.com", "start/install", "docs/guides/guide.md", "mailto:a@example.com"],
    ["#details", "start/install", "docs/guides/guide.md", "/hapsu/start/connect/#details"],
    ["#details", "start/connect", "docs/guides/guide.md", "#details"],
    ["guide.md", "other", "docs/guides/other.md", "/hapsu/start/install/"],
    ["guide.md", "start/install", "docs/guides/guide.md", "#_top"],
    ["./guide.md#2-connect", "other", "docs/guides/other.md", "/hapsu/start/connect/#2-connect"],
    ["other.md#topic", "start/install", "docs/guides/guide.md", "/hapsu/other/#topic"],
    [
      "../spec/",
      "start/install",
      "docs/guides/guide.md",
      "https://github.com/kmsbernard/hapsu/tree/main/docs/spec",
    ],
    [
      "../../README.md#x",
      "start/install",
      "docs/guides/guide.md",
      "https://github.com/kmsbernard/hapsu/blob/main/README.md#x",
    ],
    [
      "../../assets/brand/mark.svg",
      "start/install",
      "docs/guides/guide.md",
      "https://raw.githubusercontent.com/kmsbernard/hapsu/main/assets/brand/mark.svg",
    ],
  ];
  it.each(rows)("%s on %s from %s -> %s", (dest, page, source, expected) => {
    expect(rewriteDestination(dest, ctx(page, source))).toBe(expected);
  });

  it("links an image of a synced file to the raw file", () => {
    expect(rewriteDestination("other.md", ctx(), true)).toBe(
      "https://raw.githubusercontent.com/kmsbernard/hapsu/main/docs/guides/other.md",
    );
  });

  it("fails on an anchor that names no heading", () => {
    expect(() => rewriteDestination("other.md#nope", ctx())).toThrow(/no heading/);
  });

  it("fails on a target that does not exist", () => {
    expect(() => rewriteDestination("../missing.md", ctx())).toThrow(/does not exist/);
  });

  it("fails on a link that leaves the repository", () => {
    expect(() => rewriteDestination("../../../x.md", ctx())).toThrow(/leaves the repository/);
  });
});

describe("rewriteLinks", () => {
  it("rewrites links and images but not code", () => {
    const lines = [
      'See [other](other.md) and ![mark](../../assets/brand/mark.svg "t") or `[x](missing.md)`.',
      "```",
      "[y](missing.md)",
      "```",
    ];
    expect(rewriteLinks(lines, ctx())).toEqual([
      'See [other](/hapsu/other/) and ![mark](https://raw.githubusercontent.com/kmsbernard/hapsu/main/assets/brand/mark.svg "t") or `[x](missing.md)`.',
      "```",
      "[y](missing.md)",
      "```",
    ]);
  });

  it("refuses relative URLs in raw HTML, which it cannot rewrite", () => {
    expect(() => rewriteLinks(['<img src="mark.svg">'], ctx())).toThrow(/raw HTML/);
    expect(rewriteLinks(['<a href="https://example.com">x</a>'], ctx())).toHaveLength(1);
  });

  it.each([
    '<img src = "missing.svg">',
    "<img src='missing.svg'>",
    "<img src=missing.svg>",
    "<img src = missing.svg>",
    "<a href=../x.md>x</a>",
    // A tag can span lines, so the attribute may start its line.
    "src=missing.svg",
  ])("refuses the relative URL in %s", (line) => {
    expect(() => rewriteLinks([line], ctx())).toThrow(/raw HTML/);
  });

  it.each([
    '<img src = "https://example.com/a.svg">',
    "<img src='https://example.com/a.svg'>",
    "<img src=https://example.com/a.svg>",
    "<img src = //example.com/a.svg>",
    "<a href=#anchor>x</a>",
    "<a href = '#anchor'>x</a>",
    '<img src="data:image/png;base64,AAAA">',
    "<img src=data:image/png;base64,AAAA>",
    "<img data-src=missing.svg>",
    "`<img src=missing.svg>`",
    "Set src=`value` first.",
  ])("allows %s", (line) => {
    expect(rewriteLinks([line], ctx())).toEqual([line]);
  });
});

describe("code fences", () => {
  const inner = ["[example](README.md)", "# Example", "> [!NOTE]", "> text"];
  const rows: [string, string[]][] = [
    ["longer backtick fence", ["````md", "```", ...inner, "```", ...inner, "````"]],
    ["longer tilde fence", ["~~~~md", "~~~", ...inner, "~~~", ...inner, "~~~~"]],
    ["other fence character", ["```md", "~~~", ...inner, "~~~", ...inner, "```"]],
    ["run with info text", ["```md", "```js", ...inner, "```"]],
    ["run indented 4 spaces", ["```md", "    ```", ...inner, "```"]],
    ["longer, indented closing run", ["```md", ...inner, "   `````  "]],
    ["fence in a list item", ["     ```md", ...inner, "     ```"]],
  ];
  it.each(rows)("%s: keeps every inner line as written", (_name, block) => {
    expect(fencedLines([...block, "after"])).toEqual([...block.map(() => true), false]);
    expect(rewriteLinks(block, ctx())).toEqual(block);
    expect(convertAlerts(block)).toEqual(block);
    // Processing resumes after the block closes.
    const doc = [...block, "## After", "[other](other.md)"];
    expect(headingsOf(doc).map((h) => h.text)).toEqual(["After"]);
    expect(rewriteLinks(doc, ctx()).at(-1)).toBe("[other](/hapsu/other/)");
  });

  it("does not open a block on inline code written with three backticks", () => {
    expect(fencedLines(["```code``` text", "after"])).toEqual([false, false]);
  });
});

describe("convertAlerts", () => {
  const rows: [string, string][] = [
    ["NOTE", ":::note"],
    ["TIP", ":::tip"],
    ["IMPORTANT", ":::caution[Important]"],
    ["WARNING", ":::caution"],
    ["CAUTION", ":::danger"],
  ];
  it.each(rows)("[!%s] -> %s", (kind, open) => {
    expect(convertAlerts([`> [!${kind}]`, "> Line one", ">", "> Line two", "", "after"])).toEqual([
      open,
      "Line one",
      "",
      "Line two",
      ":::",
      "",
      "after",
    ]);
  });

  it("leaves plain quotes and fenced text alone", () => {
    expect(convertAlerts(["> quote", "```", "> [!NOTE]", "```"])).toEqual([
      "> quote",
      "```",
      "> [!NOTE]",
      "```",
    ]);
  });

  it("fails on an unknown alert type", () => {
    expect(() => convertAlerts(["> [!BOGUS]"])).toThrow(/unknown/);
  });
});

describe("renderPage", () => {
  it("writes frontmatter, the source notice and the page body", () => {
    const indexes = setup();
    const index = indexes.get("docs/guides/guide.md") as SourceIndex;
    const page = renderPage(
      index.ranges[1] as SourceIndex["ranges"][number],
      index,
      ctx("start/connect"),
    );
    expect(page).toBe(
      [
        "---",
        'title: "Connect"',
        'description: "d"',
        'slug: "start/connect"',
        'editUrl: "https://github.com/kmsbernard/hapsu/edit/main/docs/guides/guide.md"',
        "---",
        "",
        "<!-- Generated from docs/guides/guide.md by website/scripts/sync-guides.ts. Edit the source, not this file. -->",
        "",
        "## 2. Connect",
        "",
        "### Details",
        "",
        "## Intro",
        "",
      ].join("\n"),
    );
  });
});

describe("the real guides", () => {
  it("split and link cleanly with the configured pages", () => {
    // Site links carry the GitHub Pages base path; a bare "/x/" would 404 there.
    const pages = renderAll();
    expect(pages.size).toBe(SYNCED_PAGES.length);
    for (const content of pages.values()) {
      expect(content).not.toMatch(/\]\((?!https?:|\/|#|mailto:)[^)]+\)/);
      expect(content).not.toMatch(/^> \[!/m);
      expect(content).not.toMatch(/\]\(\/(?!hapsu\/)/);
    }
  });

  it("puts every split page's headings on that page only", () => {
    const indexes = buildIndexes(
      (p) => (p === "docs/guides/guide.md" ? GUIDE : OTHER),
      [...guidePages, ...otherPages],
    );
    expect([...(indexes.get("docs/guides/guide.md")?.anchors.keys() ?? [])]).toEqual([
      "1-install-hapsu",
      "2-connect",
      "details",
      "intro",
    ]);
  });
});

describe("rewriteLinks with code in link text", () => {
  it("rewrites a link whose text is inline code", () => {
    expect(rewriteLinks(["See [`other.md`](other.md)."], ctx())).toEqual([
      "See [`other.md`](/hapsu/other/).",
    ]);
  });
});

describe("siteHeading", () => {
  const rows: [string, string][] = [
    [
      "Rule 1: Always bound `__ingest_ts` on `events`",
      "Rule 1: Always bound __ingest_ts on events",
    ],
    ["**Bold** and _em_ and snake_case", "Bold and em and snake_case"],
    ["[Link](x.md) ![alt](i.png) <b>t</b><!-- c -->", "Link alt t"],
  ];
  it.each(rows)("%s -> %s", (raw, expected) => {
    expect(siteHeading(raw)).toBe(expected);
  });
});

describe("dropFirstHeading, promoteHeadings, and same-site URL rewriting", () => {
  it("drops the splitting heading, maps its anchor to the page top, and promotes subheadings", () => {
    const pages: SyncedPage[] = [
      {
        slug: "start/install",
        title: "Install",
        description: "d",
        source: "docs/guides/guide.md",
        until: "## 2. Connect",
      },
      {
        slug: "start/connect",
        title: "Connect",
        description: "d",
        source: "docs/guides/guide.md",
        from: "## 2. Connect",
        dropFirstHeading: true,
        promoteHeadings: true,
      },
    ];
    const index = indexSource(GUIDE, pages);
    expect(index.anchors.get("2-connect")).toEqual({ page: "start/connect", anchor: "" });
    const indexes = new Map([["docs/guides/guide.md", index]]);
    const context: LinkContext = {
      source: "docs/guides/guide.md",
      page: "start/install",
      indexes,
      exists: () => true,
      isDirectory: () => false,
    };
    expect(rewriteDestination("#2-connect", context)).toBe("/hapsu/start/connect/");
    expect(
      rewriteDestination("https://kmsbernard.github.io/hapsu/reference/cli/#hapsu-init", context),
    ).toBe("/hapsu/reference/cli/#hapsu-init");
    const rendered = renderPage(index.ranges[1] as SourceIndex["ranges"][number], index, {
      ...context,
      page: "start/connect",
    });
    expect(rendered).not.toContain("## 2. Connect");
    expect(rendered).toContain("## Details");
  });
});
