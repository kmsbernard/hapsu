/**
 * Which repository Markdown becomes which docs-site page.
 *
 * docs/guides/*.md stays the single source. `sync-guides.ts` copies the parts listed here into
 * `src/content/docs/synced/` (gitignored) at build time. A page is a whole file, or the part of a
 * file from one heading up to (not including) another, so one guide can become several pages and
 * a README section can become a page without being copied by hand.
 *
 * Everything else in the repository (spec, contributing, reviews, harness) stays on GitHub only;
 * links to it are rewritten to github.com.
 */

export const REPO_URL = "https://github.com/kmsbernard/hapsu";
/** The site is served by GitHub Pages as a project site: https://kmsbernard.github.io/hapsu/ */
export const SITE_URL = "https://kmsbernard.github.io";
/** Path prefix of every page (Astro `base`). Links written into pages must include it. */
export const BASE = "/hapsu";
export const SITE_TITLE = "Hapsu";
/** The command the home page hero offers to copy. Drop `@next` once 0.1.0 is on npm `latest`. */
export const INSTALL_COMMAND = "npx @hapsu/cli@next init";
export const SITE_DESCRIPTION =
  "Serverless, self-hosted product analytics built for AI agents. Segment, PostHog, Mixpanel and RevenueCat events land in Apache Iceberg on Cloudflare R2 and are queried over Remote MCP.";

/** Directory under src/content/docs/ that the sync script owns and empties on every run. */
export const SYNCED_DIR = "synced";

export interface SyncedPage {
  /** Site path without leading or trailing slash, e.g. `start/quick-start`. */
  readonly slug: string;
  /** Page title (the source's `# H1` is dropped). Also the sidebar label. */
  readonly title: string;
  readonly description: string;
  /** Repository-relative Markdown source. */
  readonly source: string;
  /** First line of the part to take, exactly as written in the source (a heading). Default: after the H1. */
  readonly from?: string;
  /** First line after the part (a heading), exactly as written. Default: end of file. */
  readonly until?: string;
}

const GS = "docs/guides/getting-started.md";
const GS_AGENT = "## 5. Connect Your MCP Client & Run Your First Query";

export const SYNCED_PAGES: readonly SyncedPage[] = [
  {
    slug: "start/quick-start",
    title: "Quick start",
    description:
      "Deploy Hapsu into your Cloudflare account with hapsu init and send a first test event.",
    source: GS,
    until: GS_AGENT,
  },
  {
    slug: "start/connect-agent",
    title: "Connect your agent",
    description:
      "Connect Claude Code, Cursor or any MCP client to Hapsu, run a first query and see charts in the chat.",
    source: GS,
    from: GS_AGENT,
  },
  {
    slug: "start/how-it-works",
    title: "How it works",
    description:
      "Hapsu's architecture, ingestion lag, delivery guarantees and the trade-offs it makes.",
    source: "README.md",
    from: "## Architecture",
    until: "## Documentation",
  },
  {
    slug: "send/sdks",
    title: "Connect SDKs & webhooks",
    description:
      "Point Segment, PostHog and Mixpanel SDKs and RevenueCat webhooks at Hapsu: pinned versions, setup snippets, routes, limits and errors.",
    source: "docs/guides/sdks.md",
  },
  {
    slug: "analyze/visualizations",
    title: "Charts in the chat",
    description:
      "The four MCP Apps views Hapsu draws in the conversation: time series, funnels, user timelines and custom charts.",
    source: "README.md",
    from: "## Visualizations Without a Dashboard",
    until: "## 5-Minute Quickstart",
  },
  {
    slug: "analyze/sql-guide",
    title: "Agent & SQL guide",
    description:
      "How agents analyze Hapsu data: MCP tools, canonical tables, mandatory query rules, SQL recipes, cost optimization and DuckDB.",
    source: "docs/guides/sql-guide.md",
  },
  {
    slug: "operate/operations",
    title: "Production operations",
    description:
      "Custom domains, Cloudflare Access, upgrades and CI/CD, credential rotation, monitoring, troubleshooting and teardown.",
    source: "docs/guides/operations.md",
  },
  {
    slug: "operate/costs-and-quotas",
    title: "Costs & quotas",
    description:
      "Monthly cost model, per-write-key ingest quota, query scan ceiling and when to scale beyond v0.",
    source: "docs/guides/costs-and-quotas.md",
  },
  {
    slug: "operate/privacy-security-gdpr",
    title: "Privacy, TTL & GDPR",
    description:
      "IP and geolocation policy, PII hygiene, isolation boundaries, the 365-day TTL and the GDPR deletion runbook.",
    source: "docs/guides/privacy-security-gdpr.md",
  },
  {
    slug: "operate/migrating-from-posthog",
    title: "Migrating from PostHog",
    description:
      "Import PostHog history with hapsu import posthog and cut SDKs over without losing or double-counting events.",
    source: "docs/guides/migrating-from-posthog.md",
  },
  {
    slug: "operate/migrating-from-mixpanel",
    title: "Migrating from Mixpanel",
    description:
      "Import Mixpanel events and user profiles with hapsu import mixpanel and cut SDKs over without losing events.",
    source: "docs/guides/migrating-from-mixpanel.md",
  },
];

/** Committed pages generated by `generate-reference.ts` (checked with `--check`). */
export const REFERENCE_PAGES = [
  { slug: "reference/cli", title: "CLI" },
  { slug: "reference/mcp-tools", title: "MCP tools" },
  { slug: "reference/schema", title: "Tables" },
] as const;

export interface SidebarGroup {
  readonly label: string;
  readonly items: readonly (
    | { readonly slug: string }
    | { readonly label: string; readonly link: string }
  )[];
}

const page = (slug: string) => ({ slug });

export const SIDEBAR: readonly SidebarGroup[] = [
  {
    label: "Start here",
    items: [page("start/quick-start"), page("start/connect-agent"), page("start/how-it-works")],
  },
  { label: "Send data", items: [page("send/sdks")] },
  { label: "Analyze", items: [page("analyze/visualizations"), page("analyze/sql-guide")] },
  {
    label: "Operate",
    items: [
      page("operate/operations"),
      page("operate/costs-and-quotas"),
      page("operate/privacy-security-gdpr"),
      page("operate/migrating-from-posthog"),
      page("operate/migrating-from-mixpanel"),
    ],
  },
  { label: "Reference", items: REFERENCE_PAGES.map((p) => page(p.slug)) },
  {
    label: "Project",
    items: [
      { label: "Contributing", link: `${REPO_URL}/blob/main/CONTRIBUTING.md` },
      { label: "Specifications", link: `${REPO_URL}/tree/main/docs/spec` },
      { label: "Releases", link: `${REPO_URL}/releases` },
    ],
  },
];
