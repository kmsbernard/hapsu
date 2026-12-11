/**
 * Markdown copy of every docs page at `/<slug>.md` (`/index.md` for the home page), for agents
 * that read Markdown better than HTML. The body is the page source as the site builds it.
 */

import { getCollection } from "astro:content";
import type { APIRoute, GetStaticPaths } from "astro";

export const prerender = true;

export const getStaticPaths = (async () => {
  const entries = await getCollection("docs");
  return entries.map((entry) => ({
    params: { slug: entry.id === "" ? "index" : entry.id },
    props: { entry },
  }));
}) satisfies GetStaticPaths;

type Entry = Awaited<ReturnType<typeof getCollection<"docs">>>[number];

export const GET: APIRoute<{ entry: Entry }> = ({ props }) => {
  const { entry } = props;
  const body = (entry.body ?? "")
    .split("\n")
    .filter((line) => !/^import\s.+from\s/.test(line) && !/^<!-- Generated from /.test(line))
    .join("\n")
    .trim();
  const description = entry.data.description ? `\n\n> ${entry.data.description}` : "";
  return new Response(`# ${entry.data.title}${description}\n\n${body}\n`, {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
};
