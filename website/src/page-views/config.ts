/**
 * Build-time switch for counting the docs site's page views with Hapsu (issue #250).
 *
 * Counting is off unless both variables are set when the site is built. Only the Pages deploy
 * build sets them, so local dev, `astro preview`, and the pull request build in CI ship no
 * analytics code and send nothing.
 *
 *   HAPSU_DOCS_INGEST_URL  origin of the instance's hapsu-ingest Worker, e.g. https://ingest.example.com
 *   HAPSU_DOCS_WRITE_KEY   that instance's ingest-only write key (public by design: it ships in the page)
 *
 * An empty value counts as unset, because GitHub Actions expands an undefined variable to "".
 * One without the other, or a URL that is not a bare https origin, fails the build instead of
 * quietly counting nothing.
 */

export const INGEST_URL_VAR = "HAPSU_DOCS_INGEST_URL";
export const WRITE_KEY_VAR = "HAPSU_DOCS_WRITE_KEY";

export interface PageViewConfig {
  /** Bare https origin of hapsu-ingest, no trailing slash. */
  readonly ingestUrl: string;
  readonly writeKey: string;
}

/** The page view configuration from build environment variables, or null when counting is off. */
export function pageViewConfig(
  env: Readonly<Record<string, string | undefined>>,
): PageViewConfig | null {
  const rawUrl = env[INGEST_URL_VAR]?.trim() ?? "";
  const writeKey = env[WRITE_KEY_VAR]?.trim() ?? "";
  if (rawUrl === "" && writeKey === "") return null;
  if (rawUrl === "" || writeKey === "") {
    throw new Error(
      `${INGEST_URL_VAR} and ${WRITE_KEY_VAR} must be set together (one of them is empty)`,
    );
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`${INGEST_URL_VAR} is not a URL`);
  }
  if (url.protocol !== "https:" || url.href !== `${url.origin}/`) {
    throw new Error(
      `${INGEST_URL_VAR} must be a bare https origin such as https://ingest.example.com`,
    );
  }
  if (/\s/.test(writeKey)) {
    throw new Error(`${WRITE_KEY_VAR} must not contain whitespace`);
  }
  return { ingestUrl: url.origin, writeKey };
}

/**
 * Starlight component overrides. The footer that carries the page view script and the visible
 * note replaces Starlight's own only when counting is on; otherwise the build has no trace of it.
 */
export function starlightComponents(config: PageViewConfig | null): Record<string, string> {
  return {
    Hero: "./src/components/Hero.astro",
    ...(config ? { Footer: "./src/components/PageViewFooter.astro" } : {}),
  };
}

/** Where the footer note links: the README section that explains the counting. */
export const PAGE_VIEW_NOTE_HREF =
  "https://github.com/kmsbernard/hapsu/blob/main/website/README.md#visitor-counts";

/** The one visible line, shown on every page while counting is on. */
export const PAGE_VIEW_NOTE =
  "Page views are counted with Hapsu: an anonymous random ID kept in the local storage of your browser counts returning visitors. " +
  "Clicks on outbound links, copy buttons and home page buttons are counted too, and so are search queries with their result counts and the search results clicked. " +
  "No cookie, no stored IP address, no session recording, nothing read from forms other than the search box. " +
  "With Do Not Track or Global Privacy Control on, nothing is sent and the stored ID is removed.";
