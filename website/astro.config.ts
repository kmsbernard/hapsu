import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import starlightLlmsTxt from "starlight-llms-txt";
import {
  BASE,
  REPO_URL,
  SIDEBAR,
  SITE_DESCRIPTION,
  SITE_TITLE,
  SITE_URL,
} from "./scripts/pages.ts";
import { pageViewConfig, starlightComponents } from "./src/page-views/config.ts";

// Page views are counted only when the Pages deploy build sets both variables (issue #250).
const pageViews = pageViewConfig(process.env);

// GitHub Pages project site: https://kmsbernard.github.io/hapsu/ (deployed by .github/workflows/docs.yml).
export default defineConfig({
  site: SITE_URL,
  base: BASE,
  trailingSlash: "always",
  markdown: {
    // Keep CLI flags (--yes), JSON ("key"), and SQL ('value') literal in built HTML.
    smartypants: false,
  },
  integrations: [
    starlight({
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
      logo: {
        light: "../assets/brand/hapsu-logo.svg",
        dark: "../assets/brand/hapsu-logo-dark.svg",
        alt: "Hapsu",
        replacesTitle: true,
      },
      customCss: [
        "@fontsource-variable/inter",
        "@fontsource-variable/jetbrains-mono",
        "./src/styles/theme.css",
      ],
      components: starlightComponents(pageViews),
      expressiveCode: {
        themes: ["vitesse-dark", "vitesse-light"],
        styleOverrides: {
          borderRadius: "0.75rem",
          borderColor: "var(--hp-border)",
          codeFontFamily: "var(--__sl-font-mono)",
          codeFontSize: "0.8125rem",
          codeLineHeight: "1.7",
          uiFontFamily: "var(--__sl-font)",
          frames: {
            frameBoxShadowCssValue: "none",
            editorActiveTabIndicatorTopColor: "var(--hp-brand)",
            terminalTitlebarDotsOpacity: "0.35",
          },
        },
      },
      social: [{ icon: "github", label: "GitHub", href: REPO_URL }],
      sidebar: SIDEBAR.map((group) => ({ label: group.label, items: [...group.items] })),
      lastUpdated: false,
      routeMiddleware: "./src/route-middleware.ts",
      plugins: [
        starlightLinksValidator({ errorOnLocalLinks: true }),
        starlightLlmsTxt({
          details:
            "Every page is also available as Markdown: append `.md` to its path without the trailing slash, for example `/hapsu/start/quick-start.md`. `/hapsu/llms-full.txt` holds every page in one file.",
          optionalLinks: [
            { label: "Source code", url: REPO_URL, description: "Repository, issues and releases" },
          ],
          promote: ["index*", "start/**"],
          demote: ["reference/**"],
        }),
      ],
    }),
  ],
});
