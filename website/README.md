# Hapsu docs site

The public documentation site, built with [Starlight](https://starlight.astro.build/).

Pages come from three places:

- **Copied from the repository:** [`scripts/pages.ts`](./scripts/pages.ts) lists which parts of `docs/guides/*.md` and `README.md` become which page. `pnpm sync` copies them into `src/content/docs/synced/` (gitignored) and rewrites their links for the site. Edit the guides, not the copies.
- **Generated from the code:** `src/content/docs/reference/` (CLI, MCP tools, tables) is written by [`scripts/generate-reference.ts`](./scripts/generate-reference.ts). Run `pnpm generate` after changing a command's help, a tool, or `packages/schema/tables/*.json`. `pnpm test` fails when a page is out of date.
- **Written for the site:** the home page, [`src/content/docs/index.mdx`](./src/content/docs/index.mdx).

Contributor documents (spec, reviews, contributing) stay on GitHub and are linked from the sidebar.

## Commands

Run from the repository root with Node 24:

| Command | What it does |
|---|---|
| `pnpm --filter @hapsu/website dev` | Copies the guides and serves the site locally |
| `pnpm --filter @hapsu/website build` | Copies the guides and builds to `website/dist/`, failing on a broken internal link |
| `pnpm --filter @hapsu/website generate` | Rewrites the reference pages from the code |
| `pnpm --filter @hapsu/website test` | Checks the reference pages are current and runs the unit tests |

The site is published to GitHub Pages at https://kmsbernard.github.io/hapsu/ by [`docs.yml`](../.github/workflows/docs.yml) on every push to `main`. It lives under the `/hapsu` base path, so a link written by hand into a page starts with `/hapsu/`; the copied guides get the prefix from `scripts/sync-lib.ts`, and the build fails on a link without it.

## For agents

The build also writes `/hapsu/llms.txt`, `/hapsu/llms-full.txt` and `/hapsu/llms-small.txt` ([starlight-llms-txt](https://github.com/delucis/starlight-llms-txt)), and a Markdown copy of every page at its path plus `.md` (for example `/hapsu/start/quick-start.md`), linked from each page's `<head>`.

## Visitor counts

The published site counts its own page views with Hapsu: each page load sends one `$pageview` through the unmodified PostHog web SDK ([`posthog-js`](https://www.npmjs.com/package/posthog-js)) to `hapsu-docs`, a standing Hapsu instance kept for this site (label `docs`, project `docs`; see [Standing Instances](../docs/guides/operations.md#standing-instances), [#250](https://github.com/kmsbernard/hapsu/issues/250)). There is no dashboard. The numbers are read by asking an agent connected to that instance's Remote MCP.

- **Only the Pages deploy counts.** Counting is on only when the build sets both `HAPSU_DOCS_INGEST_URL` (the instance's `hapsu-ingest` origin) and `HAPSU_DOCS_WRITE_KEY` (its ingest-only write key, public by design). Local `dev`, `preview` and the pull request build in CI set neither, so they keep Starlight's own footer and ship no analytics code. `scripts/check-page-views.ts` checks the built site for exactly that after every build.
- **What is sent:** the page URL and title, the referrer, the browser's user agent, language, time zone and screen size, and a random ID made for that page load only. Hapsu adds the country from the request and stores no IP address (its default).
- **What is not:** no cookies and nothing in localStorage or sessionStorage (`persistence: 'memory'`; posthog-js only probes that localStorage works and removes the probe at once), no clicks, form input, scrolling or page-leave events, no session recording, no feature-flag or remote-config request, and no script loaded from anywhere else. With Do Not Track or Global Privacy Control on, the SDK is never even downloaded. The setup is in [`src/page-views/client.ts`](./src/page-views/client.ts); the footer note in [`src/components/PageViewFooter.astro`](./src/components/PageViewFooter.astro).

Because nothing links one page load to the next, Hapsu can count page views and visits that arrive from outside the site, but not unique visitors: every page load has its own `distinct_id`, so `active_users` from `metric_timeseries` equals page views here. A question that works:

> How many page views did the docs site get per day over the last 30 days, how many of them arrived from outside the site, and which pages and referrers were the most common?

An agent answers it with `run_sql` along these lines:

```sql
SELECT DATE_TRUNC('day', occurred_at) AS utc_day,
       COUNT(DISTINCT event_id) AS page_views,
       COUNT(DISTINCT CASE WHEN referrer_host IS NULL OR referrer_host <> page_host
                           THEN event_id END) AS entrances
FROM hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '30 days'
  AND event_kind = 'page'
  AND page_host = 'kmsbernard.github.io'
GROUP BY 1
ORDER BY 1
```
