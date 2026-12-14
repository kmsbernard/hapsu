// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://kmsbernard.github.io/hapsu/"}
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Capture,
  commandGroup,
  isOutbound,
  linkText,
  SEARCH_IDLE_MS,
  searchTracker,
  trackEvents,
} from "../src/page-views/events.ts";

const SITE = { origin: "https://kmsbernard.github.io", base: "/hapsu/" };

describe("commandGroup", () => {
  it.each([
    ["npx @hapsu/cli@next init", "sh", "npx @hapsu/cli"],
    ["npx -y @hapsu/cli@0.1.0 init --disposable", "bash", "npx @hapsu/cli"],
    ["npx wrangler login", "sh", "npx wrangler"],
    ["npx hapsu@latest init", "sh", "npx hapsu"],
    ["$ hapsu import posthog --since 2024-01-01", "shell", "hapsu import"],
    ["hapsu status", "sh", "hapsu status"],
    ["npm install -g @hapsu/cli", "sh", "npm install"],
    ["claude mcp add --transport http hapsu https://x", "sh", "claude mcp"],
    ["git clone https://github.com/kmsbernard/hapsu", "sh", "git clone"],
    // Comment and variable lines before the command are skipped.
    ['# Preview\nexport CLOUDFLARE_API_TOKEN="<token>"\nhapsu tool run_sql', "sh", "hapsu tool"],
    ["TOKEN=abc hapsu status", "sh", null],
    // Expressive Code stores newlines as U+007F in data-code.
    ["# Interactive\x7fnpx @hapsu/cli@next init", "sh", "npx @hapsu/cli"],
    // A program alone, when what follows is not a plain word or package name.
    ["hapsu --help", "sh", "hapsu"],
    ["npx ./local-script.js", "sh", "npx"],
    // Unknown programs and non-shell blocks send nothing.
    ["mkdir -p ~/.config/hapsu", "sh", null],
    ["curl -X POST https://ingest.example.com/batch", "sh", null],
    ["npx @hapsu/cli init", "ts", null],
    ["npx @hapsu/cli init", null, null],
    ["", "sh", null],
  ])("%j (%s) -> %s", (code, language, expected) => {
    expect(commandGroup(code, language)).toBe(expected);
  });
});

describe("isOutbound", () => {
  it.each([
    ["https://github.com/kmsbernard/hapsu", true],
    ["https://www.npmjs.com/package/@hapsu/cli", true],
    ["http://hub.docker.com/r/x", true],
    // Another GitHub Pages site of the same account.
    ["https://kmsbernard.github.io/other/", true],
    ["https://kmsbernard.github.io/hapsu/start/quick-start/", false],
    ["https://kmsbernard.github.io/hapsu/", false],
    ["mailto:someone@example.com", false],
    ["javascript:void(0)", false],
  ])("%s -> %s", (href, expected) => {
    expect(isOutbound(new URL(href), SITE)).toBe(expected);
  });
});

describe("linkText", () => {
  it("collapses whitespace, falls back to aria-label and cuts long text", () => {
    const a = document.createElement("a");
    a.innerHTML = "  Get\n   started  ";
    expect(linkText(a)).toBe("Get started");
    const icon = document.createElement("a");
    icon.setAttribute("aria-label", "GitHub");
    expect(linkText(icon)).toBe("GitHub");
    const long = document.createElement("a");
    long.textContent = "x".repeat(300);
    expect(linkText(long)).toHaveLength(100);
  });
});

describe("searchTracker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function tracker(count: (q: string) => Promise<number | null> = async () => 3) {
    const sent: [string, Record<string, unknown>][] = [];
    const search = searchTracker({
      send: (event, properties) => sent.push([event, properties]),
      count,
      pagePath: () => "/hapsu/",
    });
    return { sent, search };
  }

  it("sends one search_run after typing stops, not per keystroke", async () => {
    const { sent, search } = tracker();
    for (const value of ["h", "ha", "hap", "haps", "hapsu"]) {
      search.input(value);
      await vi.advanceTimersByTimeAsync(SEARCH_IDLE_MS - 1);
    }
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([
      ["search_run", { page_path: "/hapsu/", query: "hapsu", result_count: 3 }],
    ]);
  });

  it("does not repeat the same query, and skips an empty box", async () => {
    const { sent, search } = tracker();
    search.input("hapsu ");
    await vi.advanceTimersByTimeAsync(SEARCH_IDLE_MS);
    search.input(" hapsu");
    await vi.advanceTimersByTimeAsync(SEARCH_IDLE_MS);
    search.input("");
    await vi.advanceTimersByTimeAsync(SEARCH_IDLE_MS);
    expect(sent.map(([event, p]) => [event, p.query])).toEqual([["search_run", "hapsu"]]);
  });

  it("runs a pending search at once when a result is clicked", async () => {
    const { sent, search } = tracker();
    search.input("import");
    await search.resultClick("/hapsu/operate/import/#posthog", 2);
    expect(sent).toEqual([
      [
        "search_result_click",
        {
          page_path: "/hapsu/",
          query: "import",
          target_path: "/hapsu/operate/import/#posthog",
          position: 2,
        },
      ],
      ["search_run", { page_path: "/hapsu/", query: "import", result_count: 3 }],
    ]);
    await vi.advanceTimersByTimeAsync(SEARCH_IDLE_MS);
    expect(sent).toHaveLength(2);
  });

  it("sends a null count when Pagefind cannot count", async () => {
    const { sent, search } = tracker(async () => {
      throw new Error("no index");
    });
    search.input("x");
    await vi.advanceTimersByTimeAsync(SEARCH_IDLE_MS);
    expect(sent[0]?.[1].result_count).toBeNull();
  });

  it("cuts a long query to 200 characters", async () => {
    const { sent, search } = tracker();
    search.input("q".repeat(500));
    await vi.advanceTimersByTimeAsync(SEARCH_IDLE_MS);
    expect(String(sent[0]?.[1].query)).toHaveLength(200);
  });
});

describe("trackEvents", () => {
  const sent: [string, Record<string, unknown>][] = [];
  const posthog: Capture = { capture: (event, properties) => sent.push([event, properties]) };

  beforeEach(() => {
    sent.length = 0;
    document.body.innerHTML = `
      <div class="hp-actions">
        <a id="cta" href="/hapsu/start/quick-start/">Get started <svg></svg></a>
        <a id="gh" href="https://github.com/kmsbernard/hapsu?tab=readme#top">GitHub</a>
      </div>
      <div class="sl-link-card"><span><a id="card" href="/hapsu/start/connect-agent/"><span class="title">Connect your agent</span></a></span></div>
      <a id="internal" href="/hapsu/send/sdks/">SDKs</a>
      <div class="expressive-code"><figure class="frame"><pre data-language="sh"><code>x</code></pre>
        <div class="copy"><button id="copy" data-code="# Interactive\x7fnpx @hapsu/cli@next init --token secret"><div></div></button></div>
      </figure></div>
      <div class="expressive-code"><figure class="frame"><pre data-language="ts"><code>x</code></pre>
        <div class="copy"><button id="copy-ts" data-code="posthog.init('key')"><div></div></button></div>
      </figure></div>
      <button type="button" id="hero-copy" class="hp-copy-btn" data-copy="npx @hapsu/cli@next init"><svg></svg></button>
      <site-search><div id="starlight__search">
        <input class="pagefind-ui__search-input" id="search" />
        <input id="other-field" />
        <ol class="pagefind-ui__results">
          <li class="pagefind-ui__result"><a class="pagefind-ui__result-link" href="/hapsu/a/">A</a></li>
          <li class="pagefind-ui__result"><a class="pagefind-ui__result-link" href="/hapsu/b/">B</a>
            <div class="pagefind-ui__result-nested"><a id="sub" class="pagefind-ui__result-link" href="/hapsu/b/#part">Part</a></div>
          </li>
        </ol>
      </div></site-search>`;
    for (const a of document.querySelectorAll("a"))
      a.addEventListener("click", (e) => e.preventDefault());
  });

  // One listener set for the whole file: trackEvents is started once per page.
  trackEvents(posthog, document, "/hapsu/");

  const click = (id: string, init: MouseEventInit = {}) =>
    document.getElementById(id)?.dispatchEvent(
      new MouseEvent(init.button === 1 ? "auxclick" : "click", {
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );

  it("sends outbound_link_click with host, path and text, without the query string", () => {
    click("gh");
    expect(sent).toEqual([
      [
        "outbound_link_click",
        {
          page_path: "/hapsu/",
          link_host: "github.com",
          link_path: "/kmsbernard/hapsu",
          link_text: "GitHub",
        },
      ],
    ]);
  });

  it("counts a middle click on an outbound link, but not a right click", () => {
    click("gh", { button: 1 });
    document
      .getElementById("gh")
      ?.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(sent.map(([event]) => event)).toEqual(["outbound_link_click"]);
  });

  it("sends cta_click for the home page hero buttons and link cards, and nothing for other internal links", () => {
    click("cta");
    click("card");
    click("internal");
    expect(sent).toEqual([
      [
        "cta_click",
        { page_path: "/hapsu/", target_path: "/hapsu/start/quick-start/", label: "Get started" },
      ],
      [
        "cta_click",
        {
          page_path: "/hapsu/",
          target_path: "/hapsu/start/connect-agent/",
          label: "Connect your agent",
        },
      ],
    ]);
  });

  it("sends code_copy with the language and command group, never the code", () => {
    click("copy");
    click("copy-ts");
    click("hero-copy");
    expect(sent).toEqual([
      ["code_copy", { page_path: "/hapsu/", code_language: "sh", command_group: "npx @hapsu/cli" }],
      ["code_copy", { page_path: "/hapsu/", code_language: "ts", command_group: null }],
      ["code_copy", { page_path: "/hapsu/", code_language: "sh", command_group: "npx @hapsu/cli" }],
    ]);
    expect(JSON.stringify(sent)).not.toMatch(/secret|init|posthog\.init/);
  });

  it("sends search_result_click with position, and reads no other field", async () => {
    vi.useFakeTimers();
    const other = document.getElementById("other-field") as HTMLInputElement;
    other.value = "private";
    other.dispatchEvent(new Event("input", { bubbles: true }));
    const search = document.getElementById("search") as HTMLInputElement;
    search.value = "hapsu-verify-273";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    click("sub");
    vi.useRealTimers();
    expect(sent[0]).toEqual([
      "search_result_click",
      {
        page_path: "/hapsu/",
        query: "hapsu-verify-273",
        target_path: "/hapsu/b/#part",
        position: 2,
      },
    ]);
    // The pending search is flushed too; jsdom has no Pagefind bundle, so its count is null.
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual([
      "search_run",
      { page_path: "/hapsu/", query: "hapsu-verify-273", result_count: null },
    ]);
    expect(JSON.stringify(sent)).not.toMatch(/private/);
  });
});
