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
  /** Drop the opening `from` heading line (since Starlight renders `title` as H1). */
  readonly dropFirstHeading?: boolean;
  /** Promote `###`..`######` headings by one level so Starlight's table of contents stays flat. */
  readonly promoteHeadings?: boolean;
}

const GS = "docs/guides/getting-started.md";
const GS_AGENT = "## Connect your agent";
const GS_MANUAL = "## Manual and CI setup";

const SDKS = "docs/guides/sdks.md";
const SDKS_VERSIONS = "## 1. Supported SDK versions";
const SDKS_SEGMENT = "## 2. Segment SDKs";
const SDKS_POSTHOG = "## PostHog SDKs";
const SDKS_MIXPANEL = "## Mixpanel SDKs";
const SDKS_REVENUECAT = "## RevenueCat webhooks";
const SDKS_REF = "## Ingest reference";

const SQL = "docs/guides/sql-guide.md";
const SQL_RULES = "## Mandatory query rules";
const SQL_RECIPES = "## SQL recipes";
const SQL_PERF = "## Query performance, limits, and DuckDB";

const OPS = "docs/guides/operations.md";
const OPS_UPGRADE = "## 2. Upgrading Workers and CI/CD";
const OPS_MONITOR = "## 4. Monitoring, troubleshooting, and teardown";

const PRIVACY = "docs/guides/privacy-security-gdpr.md";
const PRIVACY_GDPR = "## GDPR user deletion runbook";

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
      "Connect Claude Code, Cursor, or Claude Desktop to Hapsu, run a first query, and see charts in the chat.",
    source: GS,
    from: GS_AGENT,
    until: GS_MANUAL,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "start/manual-and-ci-setup",
    title: "Manual & CI setup",
    description:
      "Non-interactive deployment, Cloudflare API token permissions, instance naming, failure recovery, and local checkout deploys.",
    source: GS,
    from: GS_MANUAL,
    dropFirstHeading: true,
    promoteHeadings: true,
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
    title: "SDK overview & write keys",
    description: "Choose your SDK or webhook, manage write keys, and verify events end-to-end.",
    source: SDKS,
    until: SDKS_VERSIONS,
  },
  {
    slug: "send/supported-versions",
    title: "Supported SDK versions",
    description:
      "Contract-tested v0 versions for Segment, PostHog, and Mixpanel SDKs across mobile, web, and server.",
    source: SDKS,
    from: SDKS_VERSIONS,
    until: SDKS_SEGMENT,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "send/segment",
    title: "Segment SDKs",
    description: "Point Segment React Native, Web, Python, and /v1/import SDKs at Hapsu.",
    source: SDKS,
    from: SDKS_SEGMENT,
    until: SDKS_POSTHOG,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "send/posthog",
    title: "PostHog SDKs",
    description:
      "Point PostHog React Native, Web, Python, and Node SDKs (legacy v0 and Capture v1) at Hapsu.",
    source: SDKS,
    from: SDKS_POSTHOG,
    until: SDKS_MIXPANEL,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "send/mixpanel",
    title: "Mixpanel SDKs",
    description:
      "Point Mixpanel React Native (native and Expo Go), Web, Python, and Swift/Android SDKs at Hapsu.",
    source: SDKS,
    from: SDKS_MIXPANEL,
    until: SDKS_REVENUECAT,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "send/revenuecat",
    title: "RevenueCat webhooks",
    description:
      "Connect RevenueCat subscription and purchase webhooks to Hapsu with a dedicated webhook secret and optional HMAC.",
    source: SDKS,
    from: SDKS_REVENUECAT,
    until: SDKS_REF,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "send/ingest-reference",
    title: "Ingest reference",
    description:
      "Instrumentation checklist, sender classification, cookieless modes, HTTP routes, normalization, payload limits, and retry matrices.",
    source: SDKS,
    from: SDKS_REF,
    dropFirstHeading: true,
    promoteHeadings: true,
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
      "How AI agents explore Hapsu over MCP: four-step workflow, example prompts, and a CLAUDE.md template.",
    source: SQL,
    until: SQL_RULES,
  },
  {
    slug: "analyze/query-rules",
    title: "Query rules & identity merging",
    description:
      "Mandatory Basin SQL rules: __ingest_ts pruning, distinct_id and person rows, deduplication, first_edge identity merging, and typed JSON getters.",
    source: SQL,
    from: SQL_RULES,
    until: SQL_RECIPES,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "analyze/sql-recipes",
    title: "SQL recipes",
    description:
      "Ready-to-run Basin SQL queries for DAU/MAU, funnels, cohort retention, web traffic, attribution, sessions, traits, RevenueCat, and Mixpanel.",
    source: SQL,
    from: SQL_RECIPES,
    until: SQL_PERF,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "analyze/cost-and-duckdb",
    title: "Performance, limits & DuckDB",
    description:
      "Basin SQL cost optimization, MCP server guardrails, and querying Iceberg tables directly with DuckDB.",
    source: SQL,
    from: SQL_PERF,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "operate/operations",
    title: "Production hardening",
    description:
      "Attach Custom Domains, protect hapsu-mcp with Cloudflare Access, disable workers.dev, and tune production settings.",
    source: OPS,
    until: OPS_UPGRADE,
  },
  {
    slug: "operate/upgrades-and-rotation",
    title: "Upgrades & credential rotation",
    description:
      "Upgrade Workers with hapsu upgrade, automate ops in CI, and rotate write keys, MCP tokens, and Cloudflare API tokens.",
    source: OPS,
    from: OPS_UPGRADE,
    until: OPS_MONITOR,
  },
  {
    slug: "operate/monitoring-and-teardown",
    title: "Monitoring, troubleshooting & teardown",
    description:
      "Check instance health and drop metrics, understand MCP caching, diagnose common errors, and safely tear down an instance.",
    source: OPS,
    from: OPS_MONITOR,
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
    title: "Privacy, security & retention",
    description:
      "IP and geolocation defaults, PII hygiene, Worker isolation boundaries, and 365-day automatic retention.",
    source: PRIVACY,
    until: PRIVACY_GDPR,
  },
  {
    slug: "operate/gdpr-deletion",
    title: "GDPR user deletion",
    description:
      "Queue, monitor, and verify weekly GDPR user erasures, physical R2 removal timelines, and shared-device tombstone rules.",
    source: PRIVACY,
    from: PRIVACY_GDPR,
    dropFirstHeading: true,
    promoteHeadings: true,
  },
  {
    slug: "operate/migrating-overview",
    title: "Migrating to Hapsu",
    description:
      "Shared migration cutover sequence, why not to dual-send, closed-partition windows, GDPR ordering, and import management.",
    source: "docs/guides/migrating.md",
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
    items: [
      page("start/quick-start"),
      page("start/connect-agent"),
      page("start/manual-and-ci-setup"),
      page("start/how-it-works"),
    ],
  },
  {
    label: "Send data",
    items: [
      page("send/sdks"),
      page("send/supported-versions"),
      page("send/segment"),
      page("send/posthog"),
      page("send/mixpanel"),
      page("send/revenuecat"),
      page("send/ingest-reference"),
    ],
  },
  {
    label: "Analyze",
    items: [
      page("analyze/visualizations"),
      page("analyze/sql-guide"),
      page("analyze/query-rules"),
      page("analyze/sql-recipes"),
      page("analyze/cost-and-duckdb"),
    ],
  },
  {
    label: "Operate",
    items: [
      page("operate/operations"),
      page("operate/upgrades-and-rotation"),
      page("operate/monitoring-and-teardown"),
      page("operate/costs-and-quotas"),
      page("operate/privacy-security-gdpr"),
      page("operate/gdpr-deletion"),
      page("operate/migrating-overview"),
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
