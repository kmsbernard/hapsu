import { defineRouteMiddleware } from "@astrojs/starlight/route-data";

/** Points agents at the Markdown copy of each page (served by src/pages/[...slug].md.ts). */
export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute;
  const id = route.entry.id;
  const href = `/${id === "index" || id === "" ? "index" : id}.md`;
  route.head.push({
    tag: "link",
    attrs: { rel: "alternate", type: "text/markdown", href },
  });
});
