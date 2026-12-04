import { describe, expect, it } from "vitest";
import { parseListObjectsV2Xml, R2Store } from "../src/gdpr/store.ts";

describe("R2Store.list() & ListObjectsV2 pagination", () => {
  it("paginates truncated ListObjectsV2 responses, decodes XML entities, and strips store prefix", async () => {
    const seenUrls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      if (url.includes("continuation-token=tok%26page2")) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents><Key>import/run-1/chunks/b&amp;2.ndjson.gz</Key></Contents>
</ListBucketResult>`,
          { status: 200 },
        );
      }
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok&amp;page2</NextContinuationToken>
  <Contents><Key>import/watermarks/p1/posthog.json</Key></Contents>
  <Contents><Key>import/run-1/manifest.json</Key></Contents>
</ListBucketResult>`,
        { status: 200 },
      );
    };

    const store = new R2Store({
      accountId: "acct-1",
      bucket: "hapsu-p6-test01",
      prefix: "import/",
      credentials: { accessKeyId: "ak", secretAccessKey: "sk" },
      fetch: fetchMock,
    });

    const keys = await store.list();
    expect(seenUrls).toHaveLength(2);
    expect(seenUrls[0]).toContain("list-type=2");
    expect(seenUrls[0]).toContain("prefix=import%2F");
    expect(seenUrls[1]).toContain("continuation-token=tok%26page2");
    expect(keys).toEqual([
      "watermarks/p1/posthog.json",
      "run-1/manifest.json",
      "run-1/chunks/b&2.ndjson.gz",
    ]);
  });

  it("parseListObjectsV2Xml handles hex/decimal character references", () => {
    const parsed = parseListObjectsV2Xml(
      "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a&#x2F;b&#39;c</Key></Contents></ListBucketResult>",
    );
    expect(parsed).toEqual({ keys: ["a/b'c"], isTruncated: false });
  });
});
