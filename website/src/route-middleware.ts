import { getCollection } from "astro:content";
import { defineRouteMiddleware } from "@astrojs/starlight/route-data";

/**
 * Points agents at the Markdown copy of each page (served by src/pages/[...slug].md.ts).
 * Only docs collection entries have a copy; Starlight's built-in 404 page is not one of them.
 */
export const onRequest = defineRouteMiddleware(async (context) => {
  const route = context.locals.starlightRoute;
  const id = route.entry.id || "index";
  const entries = await getCollection("docs");
  if (!entries.some((entry) => (entry.id || "index") === id)) return;
  // BASE_URL is the Astro `base` with a trailing slash ("/hapsu/").
  const href = `${import.meta.env.BASE_URL}${id}.md`;
  route.head.push({
    tag: "link",
    attrs: { rel: "alternate", type: "text/markdown", href },
  });
});
