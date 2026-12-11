import { describe, expect, it } from "vitest";
import { markdownFiles } from "./repo.ts";

describe("markdownFiles", () => {
  const files = markdownFiles({ skipPoc: true });

  it("covers .md and .mdx docs", () => {
    expect(files).toContain("README.md");
    expect(files).toContain("website/src/content/docs/index.mdx");
  });

  it("leaves out the docs site's build output and synced copies", () => {
    expect(
      files.filter((rel) => /^website\/(?:\.astro|dist|src\/content\/docs\/synced)\//.test(rel)),
    ).toEqual([]);
  });
});
