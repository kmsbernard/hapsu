/**
 * Named click and search events for the docs site (issue #273), sent through the same posthog-js
 * instance as the page view, after it has started. Each event is captured explicitly from one
 * delegated listener on the document; autocapture stays off.
 *
 * | Event                 | Properties                                         |
 * |-----------------------|----------------------------------------------------|
 * | outbound_link_click   | page_path, link_host, link_path, link_text         |
 * | code_copy             | page_path, code_language, command_group            |
 * | cta_click             | page_path, target_path, label                      |
 * | search_run            | page_path, query, result_count                     |
 * | search_result_click   | page_path, query, target_path, position            |
 *
 * Nothing is read from a form field other than Starlight's search box, and a copied code block
 * is reduced to its command group (for example `npx @hapsu/cli`), never its full text.
 */

export interface Capture {
  capture(event: string, properties: Record<string, string | number | null>): unknown;
}

/** Starlight's search box and result links, as rendered by Pagefind's default UI. */
const SEARCH_INPUT = "#starlight__search input.pagefind-ui__search-input";
const SEARCH_RESULT_LINK = "#starlight__search a.pagefind-ui__result-link";
/** Copy buttons: Expressive Code's on every code block, and the home page install command's. */
const CODE_COPY_BUTTON = ".expressive-code .copy button[data-code], button.hp-copy-btn[data-copy]";
/** Calls to action on the home page: the hero buttons and the link cards. */
const CTA_LINK = ".hp-actions a[href], .sl-link-card a[href]";

/** How long typing must stop before a search counts as run. */
export const SEARCH_IDLE_MS = 1000;
const MAX_TEXT = 100;
const MAX_QUERY = 200;

const SHELL_LANGUAGES = new Set(["sh", "bash", "shell", "zsh", "console", "shellscript"]);
/** Package runners: the group is the runner and the package, without its version. */
const RUNNERS = new Set(["npx", "bunx", "pnpx"]);
/** Commands whose first plain word is a subcommand: the group is the command and that word. */
const COMMANDS = new Set([
  "hapsu",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "wrangler",
  "claude",
  "git",
  "docker",
  "brew",
]);

/**
 * The command group of a copied code block: the first command's program and its package or
 * subcommand, for example `npx @hapsu/cli` or `hapsu import`. Null when the block is not shell
 * or does not start with a known command, so arbitrary code is never sent.
 */
export function commandGroup(code: string, language: string | null): string | null {
  if (!language || !SHELL_LANGUAGES.has(language)) return null;
  const line = code
    .split(/\r?\n|\x7f/)
    .map((text) => text.trim().replace(/^\$\s+/, ""))
    .find((text) => text !== "" && !text.startsWith("#") && !/^(export\s|\w+=)/.test(text));
  const [program, ...rest] = line?.split(/\s+/) ?? [];
  if (!program) return null;
  if (RUNNERS.has(program)) {
    const pkg = rest.find((word) => !word.startsWith("-"));
    const name = pkg?.match(/^(@[a-z0-9][\w.-]*\/[\w.-]+|[a-z0-9][\w.-]*)(@[\w.-]+)?$/i)?.[1];
    return name ? `${program} ${name}` : program;
  }
  if (COMMANDS.has(program)) {
    const sub = rest.find((word) => !word.startsWith("-"));
    return sub && /^[a-z][\w-]*$/i.test(sub) ? `${program} ${sub}` : program;
  }
  return null;
}

/** True for an http(s) link that leaves the site: another origin, or outside the base path. */
export function isOutbound(url: URL, site: { origin: string; base: string }): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return url.origin !== site.origin || !url.pathname.startsWith(site.base);
}

/** Visible text of a link, whitespace collapsed and cut to a short label. */
export function linkText(element: Element): string {
  const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
  return (text || element.getAttribute("aria-label") || "").slice(0, MAX_TEXT);
}

export interface SearchTrackerOptions {
  readonly send: Capture["capture"];
  /** The number of results Pagefind finds for a query; null when it cannot tell. */
  readonly count: (query: string) => Promise<number | null>;
  readonly pagePath: () => string;
  readonly idleMs?: number;
}

/**
 * Debounced search events: `search_run` once typing has stopped for `idleMs`, or at once when a
 * result is clicked before that, and never twice in a row for the same query.
 */
export function searchTracker(options: SearchTrackerOptions) {
  const idleMs = options.idleMs ?? SEARCH_IDLE_MS;
  let query = "";
  let lastSent = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = async () => {
    clearTimeout(timer);
    timer = undefined;
    const current = query;
    if (current === "" || current === lastSent) return;
    lastSent = current;
    let resultCount: number | null = null;
    try {
      resultCount = await options.count(current);
    } catch {
      // The count is a nicety; the query is still worth recording.
    }
    options.send("search_run", {
      page_path: options.pagePath(),
      query: current,
      result_count: resultCount,
    });
  };

  return {
    /** The search box changed. */
    input(value: string) {
      query = value.trim().slice(0, MAX_QUERY);
      clearTimeout(timer);
      timer = setTimeout(run, idleMs);
    },
    /** A result was clicked: record it, and the search behind it if that is still pending. */
    resultClick(targetPath: string, position: number | null) {
      options.send("search_result_click", {
        page_path: options.pagePath(),
        query,
        target_path: targetPath,
        position,
      });
      return run();
    },
  };
}

/** 1-based position of a Pagefind result among the results shown; sub-results take their page's. */
export function resultPosition(link: Element): number | null {
  const item = link.closest(".pagefind-ui__result");
  if (!item?.parentElement) return null;
  return Array.from(item.parentElement.children).indexOf(item) + 1;
}

/** Counts Pagefind results with its own JS API: the module the search UI already loaded. */
async function pagefindCount(base: string, query: string): Promise<number | null> {
  const pagefind = await import(/* @vite-ignore */ `${base}pagefind/pagefind.js`);
  const found = await pagefind.search(query);
  return Array.isArray(found?.results) ? found.results.length : null;
}

/**
 * Starts the listeners. `base` is the site's base path with a trailing slash (`/hapsu/`).
 */
export function trackEvents(posthog: Capture, doc: Document, base: string): void {
  const location = doc.defaultView?.location;
  if (!location) return;
  const site = { origin: location.origin, base };
  const pagePath = () => location.pathname;
  const send: Capture["capture"] = (event, properties) => posthog.capture(event, properties);
  const search = searchTracker({ send, pagePath, count: (query) => pagefindCount(base, query) });

  doc.addEventListener("input", (event) => {
    const target = event.target;
    if (target instanceof Element && target.matches(SEARCH_INPUT)) {
      search.input((target as HTMLInputElement).value);
    }
  });

  const onClick = (event: MouseEvent) => {
    if (event.type === "auxclick" && event.button !== 1) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const copy = target.closest(CODE_COPY_BUTTON);
    if (copy instanceof HTMLElement && event.type === "click") {
      const hero = copy.matches("button.hp-copy-btn");
      const language = hero
        ? "sh"
        : (copy.closest("figure")?.querySelector("pre")?.getAttribute("data-language") ?? null);
      const code = (hero ? copy.dataset.copy : copy.dataset.code) ?? "";
      send("code_copy", {
        page_path: pagePath(),
        code_language: language,
        command_group: commandGroup(code, language),
      });
      return;
    }

    const link = target.closest("a[href]");
    if (!(link instanceof HTMLAnchorElement)) return;
    let url: URL;
    try {
      url = new URL(link.href, location.href);
    } catch {
      return;
    }

    if (link.matches(SEARCH_RESULT_LINK)) {
      search.resultClick(url.pathname + url.hash, resultPosition(link)).catch(() => {});
    } else if (isOutbound(url, site)) {
      send("outbound_link_click", {
        page_path: pagePath(),
        link_host: url.host,
        link_path: url.pathname,
        link_text: linkText(link),
      });
    } else if (location.pathname === base && link.matches(CTA_LINK)) {
      const title = link.querySelector(".title");
      send("cta_click", {
        page_path: pagePath(),
        target_path: url.pathname,
        label: linkText(title ?? link),
      });
    }
  };
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("auxclick", onClick, true);
}
