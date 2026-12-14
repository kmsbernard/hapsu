import { describe, expect, it } from "vitest";
import { pageViewProblems } from "../scripts/check-page-views.ts";
import {
  PAGE_VIEW_NOTE,
  type PageViewConfig,
  pageViewConfig,
  starlightComponents,
} from "../src/page-views/config.ts";

const CONFIG: PageViewConfig = { ingestUrl: "https://ingest.example.com", writeKey: "hk_example" };

describe("page view build switch", () => {
  it("is off without configuration, including the empty values GitHub gives unset variables", () => {
    expect(pageViewConfig({})).toBeNull();
    expect(pageViewConfig({ HAPSU_DOCS_INGEST_URL: "", HAPSU_DOCS_WRITE_KEY: "" })).toBeNull();
    expect(pageViewConfig({ HAPSU_DOCS_INGEST_URL: " ", HAPSU_DOCS_WRITE_KEY: "\n" })).toBeNull();
  });

  it("is on with both variables, normalized to the bare origin", () => {
    expect(
      pageViewConfig({
        HAPSU_DOCS_INGEST_URL: "https://ingest.example.com/",
        HAPSU_DOCS_WRITE_KEY: " hk_example ",
      }),
    ).toEqual(CONFIG);
  });

  it.each([
    [{ HAPSU_DOCS_INGEST_URL: "https://ingest.example.com" }, /set together/],
    [{ HAPSU_DOCS_WRITE_KEY: "hk_example" }, /set together/],
    [{ HAPSU_DOCS_INGEST_URL: "ingest.example.com", HAPSU_DOCS_WRITE_KEY: "k" }, /not a URL/],
    [{ HAPSU_DOCS_INGEST_URL: "http://ingest.example.com", HAPSU_DOCS_WRITE_KEY: "k" }, /https/],
    [{ HAPSU_DOCS_INGEST_URL: "https://ingest.example.com/v1", HAPSU_DOCS_WRITE_KEY: "k" }, /bare/],
    [
      { HAPSU_DOCS_INGEST_URL: "https://ingest.example.com/?a=1", HAPSU_DOCS_WRITE_KEY: "k" },
      /bare/,
    ],
    [{ HAPSU_DOCS_INGEST_URL: "https://u@ingest.example.com", HAPSU_DOCS_WRITE_KEY: "k" }, /bare/],
    [
      { HAPSU_DOCS_INGEST_URL: "https://ingest.example.com", HAPSU_DOCS_WRITE_KEY: "a b" },
      /whitespace/,
    ],
  ])("fails the build on a half or wrong configuration %#", (env, message) => {
    expect(() => pageViewConfig(env)).toThrow(message);
  });

  it("keeps the visible note free of characters HTML escapes, so the build check finds it", () => {
    expect(PAGE_VIEW_NOTE).not.toMatch(/[&<>"']/);
    expect(PAGE_VIEW_NOTE).toMatch(/local storage/);
    expect(PAGE_VIEW_NOTE).toMatch(/No cookie/);
    expect(PAGE_VIEW_NOTE).toMatch(/no stored IP address/);
  });

  it.each([
    ["the anonymous ID in local storage", /anonymous random ID kept in the local storage/],
    ["no cookie", /No cookie/],
    ["no stored IP address", /no stored IP address/],
    ["no session recording", /no session recording/],
    ["the named clicks", /outbound links, copy buttons and home page buttons/],
    ["search queries", /search queries with their result counts/],
    ["no other form input", /nothing read from forms other than the search box/],
    [
      "Do Not Track and GPC: nothing sent",
      /Do Not Track or Global Privacy Control on, nothing is sent/,
    ],
    ["Do Not Track and GPC: stored ID removed", /the stored ID is removed/],
  ])("says %s in the visible note", (_, pattern) => {
    expect(PAGE_VIEW_NOTE).toMatch(pattern);
  });

  it("overrides Starlight's footer only while counting is on", () => {
    expect(starlightComponents(null)).toEqual({ Hero: "./src/components/Hero.astro" });
    expect(starlightComponents(CONFIG)).toEqual({
      Hero: "./src/components/Hero.astro",
      Footer: "./src/components/PageViewFooter.astro",
    });
  });
});

describe("built site check", () => {
  const counted = (url = CONFIG.ingestUrl) =>
    `<p class="hp-page-views" data-hapsu-page-views data-ingest-url="${url}" data-write-key="k">` +
    `${PAGE_VIEW_NOTE} <a href="#">How it works</a></p>` +
    '<script type="module" src="/hapsu/_astro/PageViewFooter.astro_astro_type_script_index_0_lang.x.js"></script>';

  it("passes a build without counter, note, script or SDK while counting is off", () => {
    const files = new Map([
      ["index.html", "<footer></footer>"],
      ["_astro/page.js", "export{}"],
    ]);
    expect(pageViewProblems(files, null)).toEqual([]);
  });

  it.each([
    ["index.html", counted()],
    ["index.html", `<p>${PAGE_VIEW_NOTE}</p>`],
    ["_astro/PageViewFooter.astro_astro_type_script_index_0_lang.x.js", "x"],
    ["_astro/module.no-external.js", 'const s="$posthog_cookieless"'],
    ["_astro/module.no-external.js", 'localStorage.setItem("__mplssupport__","xyz")'],
  ])("flags %s while counting is off", (file, text) => {
    const files = new Map([
      ["start/index.html", "<footer></footer>"],
      [file, text],
    ]);
    expect(pageViewProblems(files, null)).not.toEqual([]);
  });

  it("requires exactly one counter, the note and the script on every page while counting is on", () => {
    const good = new Map([
      ["index.html", counted()],
      ["start/index.html", counted()],
    ]);
    expect(pageViewProblems(good, CONFIG)).toEqual([]);
    const bad = new Map([
      ["index.html", counted()],
      ["start/index.html", "<footer></footer>"],
      ["twice/index.html", counted() + counted()],
      ["other/index.html", counted("https://other.example.com")],
    ]);
    const problems = pageViewProblems(bad, CONFIG);
    expect(problems.some((p) => p.startsWith("start/index.html: 0 page view counters"))).toBe(true);
    expect(problems.some((p) => p.startsWith("start/index.html: page view note missing"))).toBe(
      true,
    );
    expect(problems.some((p) => p.startsWith("start/index.html: page view script missing"))).toBe(
      true,
    );
    expect(problems.some((p) => p.startsWith("twice/index.html: 2 page view counters"))).toBe(true);
    expect(problems.some((p) => p.startsWith("other/index.html: counter does not point"))).toBe(
      true,
    );
    expect(problems.some((p) => p.startsWith("index.html"))).toBe(false);
  });

  it("refuses an empty build", () => {
    expect(pageViewProblems(new Map(), null)).toEqual(["no HTML page in the build"]);
  });
});
