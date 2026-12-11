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
