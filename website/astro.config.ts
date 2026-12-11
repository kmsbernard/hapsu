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

// GitHub Pages project site: https://kmsbernard.github.io/hapsu/ (deployed by .github/workflows/docs.yml).
export default defineConfig({
  site: SITE_URL,
  base: BASE,
  trailingSlash: "always",
  integrations: [
    starlight({
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
      logo: { src: "../assets/brand/hapsu-mark.svg", alt: "Hapsu" },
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
