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

The published site counts its own page views with Hapsu: each page load sends one `$pageview`, and a few clicks and searches send the named events listed under [Events](#events), through the unmodified PostHog web SDK ([`posthog-js`](https://www.npmjs.com/package/posthog-js)) to `hapsu-docs`, a standing Hapsu instance kept for this site (label `docs`, project `docs`, [#250](https://github.com/kmsbernard/hapsu/issues/250); kept on the maintainer's [protected instances list](../docs/guides/operations.md#protecting-an-instance-from-teardown) — temporarily remove it from that list to run `hapsu upgrade --name hapsu-docs`, then add it back). There is no dashboard. The numbers are read by asking an agent connected to that instance's Remote MCP.

- **Only the Pages deploy counts.** Counting is on only when the build sets both `HAPSU_DOCS_INGEST_URL` (the instance's `hapsu-ingest` origin) and `HAPSU_DOCS_WRITE_KEY` (its ingest-only write key, public by design). Local `dev`, `preview` and the pull request build in CI set neither, so they keep Starlight's own footer and ship no analytics code. `scripts/check-page-views.ts` checks the built site for exactly that after every build.
- **What is sent:** with the page view and with each named event, the full page URL, including its query string and fragment, and the page title; the referrer as the browser makes it available; the browser's user agent (raw and parsed), language, time zone, and screen and viewport size; the anonymous random ID; session, window, page view and event IDs; the session's entry URL and referrer, campaign parameters (`utm_*`) and ad click IDs; and SDK metadata (version, start-up and rate-limit state, the configured host and the public write key). Hapsu adds the country from the request. Like any request, it reaches Cloudflare with the visitor's IP address, but the instance does not store it: that is the instance default, `PRIVACY_COLLECT_IP` `"false"` in the ingest Worker's tracked configuration (`apps/ingest/wrangler.jsonc`; see [Privacy, Security & GDPR](../docs/guides/privacy-security-gdpr.md)), and it is not turned on for `hapsu-docs`.
- **What is kept in the browser:** `persistence: 'localStorage'`, so no cookie is set. The SDK's default cookie would be scoped to `.kmsbernard.github.io` with path `/` and sent to every GitHub Pages site of the account. posthog-js still falls back to that cookie (one year, with the visitor ID and the landing URL) when its localStorage probe fails, for example when localStorage is blocked or the origin's quota is used up, which another Pages site of the account can do. So before it downloads the SDK, and again just before it starts it, the site runs the SDK's own probe (it writes `__mplssupport__` = `"xyz"` and removes it at once); if that fails, the SDK is not started and the visit is not counted. Analytics storage, for this site's write key:
  - localStorage `ph_<key>_posthog`, kept until the visitor clears site data or turns on Do Not Track or Global Privacy Control: the anonymous `distinct_id` (also `$device_id`), `$user_state: "anonymous"`, the start-up time and session timeout, rate-limit state, the session ID and its timestamps, and `$initial_person_info` / `$client_session_props`, which hold the first landing URL (with its query string and fragment) and the first referrer URL.
  - sessionStorage, gone when the tab closes: `ph_<key>_posthog` (this session's referrer and its domain, campaign parameters and ad click IDs, and SDK start-up debug fields), `ph_<key>_window_id` (a random window ID), `ph_<key>_primary_window_exists` (`true`) and `ph_<key>_session_registered_properties` (the names of the SDK's session properties).
  - localStorage `_postHogToolbarParams`, only after someone opens the site through a PostHog toolbar authorization link (`#__posthog=` with this site's write key): `token` (the public write key), `action` and `apiURL`, plus any other field its link carried (for example `desiredHash`); the SDK adds no visitor ID to it. It stays until site data is cleared or Do Not Track or Global Privacy Control is turned on. The toolbar is part of the SDK build used, and no option turns it off; it cannot load here, since no external code is loaded.
  - Probes removed at once: `__mplssupport__` (the site's and the SDK's) and `test` (the toolbar's) in localStorage, `__support__` in sessionStorage.
  - Cookies: none.

  localStorage belongs to the origin `https://kmsbernard.github.io`, so other GitHub Pages sites of the same account can read these entries. Starlight's own `starlight-theme` (localStorage) and `sl-sidebar-state` (sessionStorage) are site preferences, not analytics, and are left alone.
- **What is not collected:** no clicks other than the named events below, no form input other than the search box, no scrolling or page-leave events, no autocapture, no session recording, no feature-flag or remote-config request, no `identify` call, and no script loaded from anywhere else.
- **Do Not Track and Global Privacy Control:** with either on, the visitor is not counted and the SDK is never downloaded. The site first removes what an earlier visit left for this write key: every `ph_<key>_` entry in localStorage and sessionStorage, the `_postHogToolbarParams` entry when its `token` is this site's write key (another Pages site's entry on the shared origin carries its own key and is left alone), and any `ph_<key>_` cookie, host-only and on `.kmsbernard.github.io`, path `/` (none is set in this setup; this covers one left by an older setup). The setup is in [`src/page-views/client.ts`](./src/page-views/client.ts), and the footer note is in [`src/components/PageViewFooter.astro`](./src/components/PageViewFooter.astro).

A visitor is a browser: the same person in two browsers, or after clearing site data, counts again, and visitors with Do Not Track or Global Privacy Control on, or with localStorage unusable, are not counted at all. posthog-js also drops events from browsers that look automated (`navigator.webdriver`, a bot user agent, or a `HeadlessChrome` brand in `navigator.userAgentData`), so crawlers and headless test runs are not counted either. A question to ask an agent connected to the instance:

> How many unique visitors and page views did the docs site get per day over the last 30 days?

An agent answers it with `run_sql` along these lines:

```sql
SELECT DATE_TRUNC('day', occurred_at) AS utc_day,
       COUNT(DISTINCT distinct_id) AS unique_visitors,
       COUNT(DISTINCT event_id) AS page_views
FROM hapsu.events
WHERE __ingest_ts >= now() - INTERVAL '30 days' - INTERVAL '5 minutes'
  AND occurred_at >= now() - INTERVAL '30 days'
  AND event_kind = 'page'
  AND event_name = '$pageview'
  AND page_host = 'kmsbernard.github.io'
GROUP BY 1
ORDER BY 1
```

### Events

Besides `$pageview`, the site captures five events by name from [`src/page-views/events.ts`](./src/page-views/events.ts) ([#273](https://github.com/kmsbernard/hapsu/issues/273)). They start only after the page view's SDK has started, so the Do Not Track, Global Privacy Control and localStorage rules above apply to them too, and PostHog autocapture stays off. Every event carries `page_path`, the page's path without query string or fragment, next to the SDK's own properties listed above.

| Event | When | Properties |
|---|---|---|
| `outbound_link_click` | A link to another site, or to a path outside `/hapsu/`, is clicked (also with the middle button) | `link_host`, `link_path` (no query string or fragment), `link_text` (the visible text, at most 100 characters) |
| `code_copy` | The copy button of a code block, or of the home page install command, is clicked | `code_language` (the block's language, for example `sh`), `command_group` (for a shell block that starts with a known command, its program and package or subcommand, for example `npx @hapsu/cli` or `hapsu import`; otherwise null). The copied code itself is never sent. |
| `cta_click` | On the home page, a hero button or link card to a page of this site is clicked (Get started, How it works, Quick start, Connect your agent, and the other cards) | `target_path`, `label` |
| `search_run` | A search is run: typing in the search box stopped for one second and the box still holds that text (text removed with Clear or Escape is dropped), or a result was clicked first, which sends the query whose results are on screen. Not sent per keystroke, and not twice in a row for the same query | `query` (the search box text, trimmed, at most 200 characters), `result_count` (as Pagefind counts it; null if it could not) |
| `search_result_click` | A search result is clicked | `query` (the query whose results were on screen, not text typed since), `target_path` (path and fragment of the result), `position` (1-based position of the result in the list; a sub-result reports its page's position) |

The search box is the only form field read. Search queries are what visitors type, so they are stored as typed, like the page URL's query string.
