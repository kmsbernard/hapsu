import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import starlightLlmsTxt from "starlight-llms-txt";
import { REPO_URL, SIDEBAR, SITE_DESCRIPTION, SITE_TITLE } from "./scripts/pages.ts";

// The production URL is set when the docs domain is chosen (deploy step). Until then builds use a
// reserved .invalid host so nothing can mistake a preview build for the real site.
const site = process.env.DOCS_SITE_URL ?? "https://docs.hapsu.invalid";

export default defineConfig({
  site,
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
            "Every page is also available as Markdown: append `.md` to its path without the trailing slash, for example `/start/quick-start.md`. `/llms-full.txt` holds every page in one file.",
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
