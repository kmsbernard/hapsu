// spec: 6.3.segment-posthog
// spec: 6.7.requirements
// One case per cell of the Segment column of the brief's 6.3 mapping table, plus the Segment
// items of 6.2 "common adapter rules" and the identity_edges send conditions.
import { NORMALIZATION_VERSION } from "@hapsu/core";
import type { EventsRow } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  context,
  expectColumns,
  normalize,
  one,
  PYTHON_LIBRARY,
  RN_LIBRARY,
  SEOUL,
} from "./helpers.ts";

// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.3.segment-posthog#event-id",
  "6.3.segment-posthog#event-kind-event-name",
  "6.3.segment-posthog#view-name",
  "6.3.segment-posthog#page-host-page-path-referrer-host",
  "6.3.segment-posthog#distinct-id-distinct-id-kind",
  "6.3.segment-posthog#user-id-anonymous-id",
  "6.3.segment-posthog#original-at-sent-at",
  "6.3.segment-posthog#session-id",
  "6.3.segment-posthog#platform-os-name-os-version-app-version",
  "6.3.segment-posthog#country-code",
  "6.3.segment-posthog#properties-traits",
  "6.3.segment-posthog#context",
  "6.3.segment-posthog#dropped-fields",
] as const;

/** Expected columns; `undefined` means absent (NULL). */
type Columns = { [K in keyof EventsRow]?: EventsRow[K] | undefined };

const T = "2026-11-29T00:00:00.000Z";
const anon = { anonymousId: "a1" };
const track = (extra: Record<string, unknown> = {}) => ({
  type: "track",
  event: "Clicked",
  messageId: "m1",
  timestamp: T,
  ...anon,
  ...extra,
});

describe("event_id", () => {
  it("6.3.segment-posthog#event-id messageId → event_id", async () => {
    expect((await one(track({ messageId: "msg-123" }))).row.event_id).toBe("msg-123");
  });
  it("no messageId but an original time → deterministic h1:", async () => {
    const a = (await one(track({ messageId: undefined }))).row.event_id;
    const b = (await one(track({ messageId: undefined }))).row.event_id;
    expect(a).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });
  it("no messageId and no original time → random r1:", async () => {
    const { row } = await one(track({ messageId: undefined, timestamp: undefined }));
    expect(row.event_id).toMatch(/^r1:/);
  });
  it("messageId over 128 characters → c1: hash", async () => {
    expect((await one(track({ messageId: "x".repeat(129) }))).row.event_id).toMatch(/^c1:/);
  });
  it("screens differing only by name get different h1: IDs", async () => {
    const screen = (name: string) => ({ type: "screen", name, timestamp: T, ...anon });
    const a = (await one(screen("Home"))).row.event_id;
    const b = (await one(screen("Cart"))).row.event_id;
    expect(a).toMatch(/^h1:/);
    expect(a).not.toBe(b);
  });
});

describe("event_kind / event_name", () => {
  const cases: [Record<string, unknown>, EventsRow["event_kind"], string][] = [
    [{ type: "track", event: "Order Completed" }, "track", "Order Completed"],
    [{ type: "screen", name: "Home" }, "screen", "$screen"],
    [{ type: "page", name: "Pricing" }, "page", "$pageview"],
    [{ type: "identify", traits: {} }, "identify", "$identify"],
    [{ type: "group", groupId: "g1" }, "group", "$groupidentify"],
    [{ type: "alias", previousId: "a0", userId: "u1" }, "alias", "$create_alias"],
    [{ type: "Track", event: "Mixed Case" }, "track", "Mixed Case"],
  ];
  it.each(cases)(
    "6.3.segment-posthog#event-kind-event-name %j → %s / %s",
    async (message, kind, name) => {
      const { row } = await one({ ...anon, ...message });
      expect(row.event_kind).toBe(kind);
      expect(row.event_name).toBe(name);
    },
  );
});

describe("view_name", () => {
  const cases: [string, Record<string, unknown>, string | undefined][] = [
    ["screen name", { type: "screen", name: "Home" }, "Home"],
    ["page name", { type: "page", name: "Pricing" }, "Pricing"],
    ["unnamed page → NULL", { type: "page", name: null }, undefined],
    ["track → NULL", { type: "track", event: "E", name: "Ignored" }, undefined],
  ];
  it.each(cases)("6.3.segment-posthog#view-name %s", async (_, message, expected) => {
    expect((await one({ ...anon, ...message })).row.view_name).toBe(expected);
  });
});

describe("distinct_id / distinct_id_kind / user_id / anonymous_id", () => {
  const cases: [string, Record<string, unknown>, Columns][] = [
    [
      "userId and anonymousId → user",
      { userId: "u1", anonymousId: "a1" },
      { distinct_id: "u1", distinct_id_kind: "user", user_id: "u1", anonymous_id: "a1" },
    ],
    [
      "userId only → user",
      { userId: "u1", anonymousId: null },
      { distinct_id: "u1", distinct_id_kind: "user", user_id: "u1", anonymous_id: undefined },
    ],
    [
      "anonymousId only → anonymous",
      { userId: null, anonymousId: "a1" },
      { distinct_id: "a1", distinct_id_kind: "anonymous", user_id: undefined, anonymous_id: "a1" },
    ],
    [
      "numeric userId → lossless string",
      { userId: 42, anonymousId: undefined },
      { distinct_id: "42", user_id: "42" },
    ],
    [
      "case and leading zeros kept",
      { userId: "007-AbC", anonymousId: undefined },
      { distinct_id: "007-AbC", user_id: "007-AbC" },
    ],
    [
      "empty userId → falls back to anonymousId",
      { userId: "", anonymousId: "a1" },
      { distinct_id: "a1", distinct_id_kind: "anonymous", user_id: undefined },
    ],
    // #252: a value many visitors share is never one person's ID.
    [
      "shared anonymousId ($posthog_cookieless) → shared, no anonymous_id",
      { userId: null, anonymousId: "$posthog_cookieless" },
      {
        distinct_id: "$posthog_cookieless",
        distinct_id_kind: "shared",
        user_id: undefined,
        anonymous_id: undefined,
      },
    ],
    [
      "shared userId ($mp_exempt) → shared, no user_id or anonymous_id",
      { userId: "$mp_exempt", anonymousId: "a1" },
      {
        distinct_id: "$mp_exempt",
        distinct_id_kind: "shared",
        user_id: undefined,
        anonymous_id: undefined,
      },
    ],
    [
      "userId with a shared anonymousId → user, no anonymous_id",
      { userId: "u1", anonymousId: "$posthog_cookieless" },
      { distinct_id: "u1", distinct_id_kind: "user", user_id: "u1", anonymous_id: undefined },
    ],
  ];
  it.each(cases)(
    "6.3.segment-posthog#distinct-id-distinct-id-kind 6.3.segment-posthog#user-id-anonymous-id %s",
    async (_, ids, expected) => {
      const { row } = await one({ type: "track", event: "E", ...ids });
      expectColumns(row, expected);
      expect(row.distinct_id).toBe(expected.distinct_id);
      expect(row.user_id).toBe(expected.user_id);
    },
  );

  it("numeric userId and anonymousId on identify produce lossless strings and an identify edge", async () => {
    const { row, edges } = await one({
      type: "identify",
      userId: 1234567,
      anonymousId: 987,
      traits: { name: "N" },
    });
    expect(row.event_kind).toBe("identify");
    expect(row.event_name).toBe("$identify");
    expect(row.distinct_id).toBe("1234567");
    expect(row.distinct_id_kind).toBe("user");
    expect(row.user_id).toBe("1234567");
    expect(row.anonymous_id).toBe("987");
    expect(row.traits).toEqual({ name: "N" });
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      from_id: "987",
      to_id: "1234567",
      edge_type: "identify",
    });
  });
});

describe("original_at / sent_at", () => {
  const base = { type: "track", event: "E", ...anon };
  // RECEIVED is 2026-11-29T00:00:10Z.
  const cases: [string, Record<string, unknown>, unknown, Partial<EventsRow>][] = [
    [
      "originalTimestamp wins over timestamp",
      { originalTimestamp: "2026-11-29T00:00:01Z", timestamp: "2026-11-29T00:00:05Z" },
      undefined,
      {
        original_at: "2026-11-29T00:00:01.000000Z",
        occurred_at: "2026-11-29T00:00:01.000000Z",
        time_basis: "client",
      },
    ],
    [
      "timestamp when no originalTimestamp",
      { timestamp: "2026-11-29T00:00:05Z" },
      undefined,
      { original_at: "2026-11-29T00:00:05.000000Z", time_basis: "client" },
    ],
    [
      "batch sentAt corrects the clock",
      { timestamp: "2026-11-29T00:00:05Z" },
      "2026-11-29T00:00:08Z",
      {
        sent_at: "2026-11-29T00:00:08.000000Z",
        occurred_at: "2026-11-29T00:00:07.000000Z",
        time_basis: "corrected",
      },
    ],
    [
      "event sentAt wins over batch sentAt",
      { timestamp: "2026-11-29T00:00:05Z", sentAt: "2026-11-29T00:00:06Z" },
      "2026-11-29T00:00:08Z",
      {
        sent_at: "2026-11-29T00:00:06.000000Z",
        occurred_at: "2026-11-29T00:00:09.000000Z",
        time_basis: "corrected",
      },
    ],
    [
      "no time at all → received",
      {},
      undefined,
      { occurred_at: "2026-11-29T00:00:10.000000Z", time_basis: "received" },
    ],
    [
      "unparseable timestamp → invalid, original_at NULL",
      { timestamp: "yesterday" },
      undefined,
      { occurred_at: "2026-11-29T00:00:10.000000Z", time_basis: "invalid" },
    ],
  ];
  it.each(cases)(
    "6.3.segment-posthog#original-at-sent-at %s",
    async (_, times, batchSentAt, expected) => {
      const { row } = await one({ ...base, ...times }, { batchSentAt });
      expect(row).toMatchObject({ received_at: "2026-11-29T00:00:10.000000Z", ...expected });
    },
  );
});

describe("page_host / page_path / referrer_host", () => {
  const JS_LIBRARY = { name: "analytics.js", version: "next-1.70.0" };
  const page = {
    url: "https://App.Example.com:8443/pricing/?plan=pro#faq",
    path: "/pricing/",
    referrer: "https://www.google.com/search?q=hapsu",
    search: "?plan=pro",
    title: "Pricing",
  };

  it("6.3.segment-posthog#page-host-page-path-referrer-host any event with context.page: host and path without port, query or fragment", async () => {
    const { row } = await one(track({ context: { library: JS_LIBRARY, page } }));
    expectColumns(row, {
      platform: "web",
      page_host: "app.example.com",
      page_path: "/pricing/",
      referrer_host: "www.google.com",
    });
    // The client's context is kept as sent, full URL included.
    expect(row.context.page).toEqual(page);
  });

  it("a page call's own properties state the page, and context.page follows them", async () => {
    const { row } = await one({
      type: "page",
      ...anon,
      properties: { url: "https://docs.example.com/guide", path: "/guide", referrer: "" },
      context: { library: JS_LIBRARY, page },
    });
    expectColumns(row, {
      page_host: "docs.example.com",
      page_path: "/guide",
      // An explicit empty referrer clears the context's.
      referrer_host: undefined,
    });
    // One page in the row: the columns and context.page agree. The context's search belonged
    // to the other URL, so it is not carried over; its title, not restated, is.
    expect(row.context.page).toEqual({
      url: "https://docs.example.com/guide",
      path: "/guide",
      title: "Pricing",
    });
  });

  it("a page call that overrides only the URL takes its path from that URL, not the context", async () => {
    const { row } = await one({
      type: "page",
      ...anon,
      properties: { url: "https://b.example.com/checkout?step=2" },
      context: { library: JS_LIBRARY, page },
    });
    expectColumns(row, {
      page_host: "b.example.com",
      page_path: "/checkout",
      referrer_host: "www.google.com",
    });
    expect(row.context.page).toMatchObject({ url: "https://b.example.com/checkout?step=2" });
    expect(row.context.page).not.toHaveProperty("path");
    expect(row.context.page).not.toHaveProperty("search");
  });

  it("a virtual page view (only the path restated) is one page: same origin, that path, no stale query", async () => {
    const { row } = await one({
      type: "page",
      ...anon,
      properties: { path: "/virtual/step-2" },
      context: { library: JS_LIBRARY, page },
    });
    expectColumns(row, { page_host: "app.example.com", page_path: "/virtual/step-2" });
    expect(row.context.page).toEqual({
      url: "https://app.example.com:8443/virtual/step-2",
      path: "/virtual/step-2",
      referrer: page.referrer,
      title: "Pricing",
    });
  });

  // [name, the page call's own properties, expected context.page, expected host, expected path]
  it.each([
    [
      "an empty search or title of its own says there is none, in the URL too",
      { search: "", title: "" },
      { ...page, url: "https://app.example.com:8443/pricing/", search: "", title: "" },
      "app.example.com",
      "/pricing/",
    ],
    [
      "values of the wrong type are ignored, not allowed to erase the context's",
      { url: false, path: 7, referrer: null, title: {}, search: 1 },
      page,
      "app.example.com",
      "/pricing/",
    ],
    [
      "an empty url or path is ignored",
      { url: "", path: "" },
      page,
      "app.example.com",
      "/pricing/",
    ],
    [
      "a path that does not start with a slash is not a path, and cannot reach the host",
      { path: "checkout" },
      page,
      "app.example.com",
      "/pricing/",
    ],
    [
      "restating the same url, path and search changes nothing, byte for byte",
      { url: page.url, path: page.path, search: page.search },
      page,
      "app.example.com",
      "/pricing/",
    ],
    [
      "a virtual path with its own search",
      { path: "/v", search: "?tab=2" },
      { ...page, url: "https://app.example.com:8443/v?tab=2", path: "/v", search: "?tab=2" },
      "app.example.com",
      "/v",
    ],
    [
      "a search without its question mark is still a query, never part of the path",
      { path: "/next", search: "account=UNIQUE" },
      {
        ...page,
        url: "https://app.example.com:8443/next?account=UNIQUE",
        path: "/next",
        search: "account=UNIQUE",
      },
      "app.example.com",
      "/next",
    ],
    [
      "only the search restated: the URL's query follows it",
      { search: "?next=1" },
      { ...page, url: "https://app.example.com:8443/pricing/?next=1", search: "?next=1" },
      "app.example.com",
      "/pricing/",
    ],
    [
      "a url and a path of its own that disagree: the path is the page, and the URL follows it",
      { url: "https://new.example.com/a?x=1", path: "/b" },
      { url: "https://new.example.com/b", path: "/b", referrer: page.referrer, title: "Pricing" },
      "new.example.com",
      "/b",
    ],
  ])("page call: %s", async (_name, properties, expected, host, path) => {
    const { row } = await one({
      type: "page",
      ...anon,
      properties,
      context: { library: JS_LIBRARY, page },
    });
    expect(row.context.page).toEqual(expected);
    expectColumns(row, { page_host: host, page_path: path });
    // One page: the stored URL, parsed on its own, says the same as the columns and as
    // context.page.search.
    const stored = row.context.page as { url: string; search?: string };
    const parsed = new URL(stored.url);
    expect([parsed.hostname, parsed.pathname]).toEqual([host, path]);
    if (stored.search !== undefined) {
      expect(parsed.search.replace(/^\?/, "")).toBe(stored.search.replace(/^\?/, ""));
    }
  });

  it.each([
    [
      "restating the path it is already on keeps the URL as sent, query included",
      { path: "/base" },
      { url: "https://site.example/base?q=1", path: "/base", search: "?q=1" },
      { url: "https://site.example/base?q=1", path: "/base", search: "?q=1" },
    ],
    [
      "a url and its matching path keep the url's query, credentials and fragment as sent",
      { url: "https://u:p@other.example/new?keep=1#top", path: "/new" },
      {},
      { url: "https://u:p@other.example/new?keep=1#top", path: "/new" },
    ],
    [
      "a URL ending in a bare '?' restated with an empty search stays as sent (analytics.js)",
      { url: "https://site.example/page?", path: "/page", search: "" },
      { url: "https://site.example/page?", path: "/page", search: "" },
      { url: "https://site.example/page?", path: "/page", search: "" },
    ],
    [
      "moving away from a URL ending in a bare '?' drops the trailing '?'",
      { path: "/new" },
      { url: "https://site.example/old?", path: "/old", search: "" },
      { url: "https://site.example/new", path: "/new" },
    ],
    [
      "an unusual spelling the call merely restates is not respelled",
      { path: "/p", search: "" },
      { url: "hTtPs://u:p@Host.example:443/p?#frag", path: "/p", search: "" },
      { url: "hTtPs://u:p@Host.example:443/p?#frag", path: "/p", search: "" },
    ],
    [
      "a query or fragment inside a path is not part of the path",
      { path: "/reset?account=PRIVATE#frag" },
      { url: "https://site.example/base" },
      { url: "https://site.example/reset", path: "/reset" },
    ],
    [
      "an encoded delimiter is path data and stays",
      { path: "/files/a%3Fb" },
      { url: "https://site.example/base" },
      { url: "https://site.example/files/a%3Fb", path: "/files/a%3Fb" },
    ],
    [
      "dot segments: the stored path is the one the URL has",
      { path: "/a/../next" },
      { url: "https://site.example/base?q=1" },
      { url: "https://site.example/next", path: "/next" },
    ],
    [
      "a path the URL already has in another spelling is not a move",
      { path: "/a/../base" },
      { url: "https://site.example/base?q=1", search: "?q=1" },
      { url: "https://site.example/base?q=1", path: "/base", search: "?q=1" },
    ],
  ])("page call: %s", async (_name, properties, contextPage, expected) => {
    const message = { type: "page", ...anon, properties, context: { page: contextPage } };
    const { row } = await one(message);
    expect(row.context.page).toEqual(expected);
    const parsed = new URL(expected.url);
    expectColumns(row, { page_host: parsed.hostname, page_path: parsed.pathname });
    expect(row.context.page).toMatchObject({ path: parsed.pathname });
    // Under strict settings nothing after a "?" or "#" survives anywhere in the row.
    const strict = await one(message, { privacy: { stripUrlQuery: true } });
    expect(JSON.stringify(strict.row)).not.toMatch(/PRIVATE|keep=1|q=1|#|\?/);
    expectColumns(strict.row, { page_host: parsed.hostname, page_path: parsed.pathname });
  });

  it("fields the call does not state stay as the SDK reported them; the columns follow the URL", async () => {
    // analytics.js can report a canonical link's URL beside the browser's own path and query.
    const reported = { url: "https://site.example/canonical", path: "/campaign", search: "?utm=x" };
    const { row } = await one({
      type: "page",
      ...anon,
      properties: { title: "New" },
      context: { page: reported },
    });
    expect(row.context.page).toEqual({ ...reported, title: "New" });
    expectColumns(row, { page_host: "site.example", page_path: "/canonical" });
  });

  it("an address that is not http(s) is never edited: a search stated beside it is stored apart", async () => {
    const { row } = await one({
      type: "page",
      ...anon,
      properties: { search: "?other=new" },
      context: { page: { url: "ftp://files.example/old?x=old", path: "/old" } },
    });
    expect(row.context.page).toEqual({
      url: "ftp://files.example/old?x=old",
      path: "/old",
      search: "?other=new",
    });
  });

  it("a rewritten URL carries no credentials or fragment, and keeps its port", async () => {
    const { row } = await one({
      type: "page",
      ...anon,
      properties: { path: "/next" },
      context: { page: { url: "https://user:secret@host.example:8443/start?q=1#top" } },
    });
    expect(row.context.page).toEqual({ url: "https://host.example:8443/next", path: "/next" });
  });

  it("with query stripping on, a virtual page's own search reaches neither the URL nor the row", async () => {
    const { row } = await one(
      {
        type: "page",
        ...anon,
        properties: { path: "/next", search: "account=UNIQUE" },
        context: { page: { url: "https://host.example/start" } },
      },
      { privacy: { stripUrlQuery: true } },
    );
    expect(JSON.stringify(row)).not.toContain("UNIQUE");
    expect(row.context.page).toEqual({ url: "https://host.example/next", path: "/next" });
    expectColumns(row, { page_host: "host.example", page_path: "/next" });
  });

  it.each([
    ["a file URL", "file:///Users/x/index.html"],
    ["an app scheme", "myapp://screen/home"],
  ])("a virtual path on %s leaves no URL rather than a wrong one", async (_name, url) => {
    const { row } = await one({
      type: "page",
      ...anon,
      properties: { path: "/v" },
      context: { page: { url } },
    });
    expect(row.context.page).toEqual({ path: "/v" });
  });

  it("a virtual path with no context URL to take the origin from has a path and no host", async () => {
    const { row } = await one({
      type: "page",
      ...anon,
      properties: { path: "/v" },
      context: { page: { url: "not a url", path: "/old", search: "?q=1" } },
    });
    expect(row.context.page).toEqual({ path: "/v" });
    expectColumns(row, { page_host: undefined, page_path: "/v" });
  });

  it("only a page call's properties state a page: a track event's are its own", async () => {
    const { row } = await one(track({ properties: { path: "/x", title: "T" }, context: { page } }));
    expect(row.context.page).toEqual(page);
  });

  it("a server's page call fills the columns too: a page is a page on any platform", async () => {
    const { row } = await one({
      type: "page",
      userId: "u1",
      properties: { url: "https://shop.example.com/cart", path: "/cart" },
      context: { library: PYTHON_LIBRARY },
    });
    expectColumns(row, { platform: "server", page_host: "shop.example.com", page_path: "/cart" });
  });

  it.each([
    ["an IPv6 host keeps its brackets", "http://[2001:DB8::1]:8080/x", "[2001:db8::1]"],
    ["a trailing dot is not a different host", "https://Example.com./x", "example.com"],
    ["an IPv4 host", "http://192.0.2.10:3000/x", "192.0.2.10"],
    [
      "an IPv6 host in its long spelling is the same host",
      "http://[2001:0db8:0:0:0:0:0:1]/x",
      "[2001:db8::1]",
    ],
    [
      "a non-ASCII name is punycode, as browsers send it",
      "https://bücher.example/x",
      "xn--bcher-kva.example",
    ],
  ])("page_host: %s", async (_name, url, expected) => {
    const { row } = await one(track({ context: { page: { url } } }));
    expectColumns(row, { page_host: expected, page_path: "/x" });
  });

  it.each([
    ["an empty label", "https://a..b/x"],
    ["a label longer than DNS allows", `https://${"a".repeat(64)}.example.com/x`],
    ["an out-of-range IPv4", "http://999.999.999.999/x"],
  ])("page_host: %s is not a host", async (_name, url) => {
    const { row } = await one(track({ context: { page: { url } } }));
    expectColumns(row, { page_host: undefined });
  });

  it("a page and its own referrer compare equal however each spells the host", async () => {
    const { row } = await one(
      track({
        context: {
          page: {
            url: "https://[2001:db8::1]/a",
            referrer: "https://[2001:0DB8:0:0:0:0:0:1]:443/b",
          },
        },
      }),
    );
    expect(row.referrer_host).toBe(row.page_host);
  });

  it("h1: IDs tell apart events that differ only by page, group or aliased ID", async () => {
    const id = async (message: Record<string, unknown>) =>
      (await one({ ...anon, timestamp: T, ...message })).row.event_id;
    const pageA = await id({ type: "page", context: { page: { url: "https://a.example.com/a" } } });
    expect(pageA).toMatch(/^h1:/);
    // A retry is the same event.
    expect(await id({ type: "page", context: { page: { url: "https://a.example.com/a" } } })).toBe(
      pageA,
    );
    expect(
      await id({ type: "page", context: { page: { url: "https://a.example.com/b" } } }),
    ).not.toBe(pageA);
    const group = (groupId: string) => id({ type: "group", userId: "u1", groupId });
    expect(await group("g1")).toBe(await group("g1"));
    expect(await group("g1")).not.toBe(await group("g2"));
    const alias = (previousId: string) => id({ type: "alias", userId: "u1", previousId });
    expect(await alias("p1")).not.toBe(await alias("p2"));
    // An application property cannot stand in for, or hide, what the event is about.
    const ctx = { page: { url: "https://a.example.com/a" } };
    const withProp = (value: unknown) =>
      id({ type: "page", properties: { "hapsu:about": value, about: value }, context: ctx });
    expect(await withProp(1)).not.toBe(await withProp(2));
    expect(await withProp(1)).not.toBe(pageA);
    // Two screens of one name at one instant in two categories are two events.
    const screen = (category: string) => id({ type: "screen", name: "Home", category });
    expect(await screen("Admin")).toBe(await screen("Admin"));
    expect(await screen("Admin")).not.toBe(await screen("Customer"));
    // Only a page or screen call's own category is about the event: a category key a client
    // keeps in its context is ambient, like the rest of the context.
    const tracked = (category: string) => id({ type: "track", event: "e", context: { category } });
    expect(await tracked("A")).toBe(await tracked("B"));
    const paged = (category: string) => id({ type: "page", name: "Home", category });
    expect(await paged("Admin")).not.toBe(await paged("Customer"));
    // Two identify calls for one user from two devices are two events (and two edges).
    const identify = (anonymousId: string) => id({ type: "identify", userId: "u1", anonymousId });
    expect(await identify("d1")).toBe(await identify("d1"));
    expect(await identify("d1")).not.toBe(await identify("d2"));
    // Device context is still not part of the ID.
    const track1 = await id({ type: "track", event: "e", context: { os: { name: "iOS" } } });
    expect(await id({ type: "track", event: "e", context: { os: { name: "Android" } } })).toBe(
      track1,
    );
  });

  it("a track event's url property is not the page", async () => {
    const { row } = await one(
      track({ properties: { url: "https://other.example.com/x" }, context: { page } }),
    );
    expectColumns(row, { page_host: "app.example.com", page_path: "/pricing/" });
  });

  it.each([
    ["path only (a server page call)", { path: "/x?y=1" }, [undefined, "/x", undefined]],
    ["URL only", { url: "https://a.example.com/x/y?z=1" }, ["a.example.com", "/x/y", undefined]],
    [
      "a direct visit",
      { url: "https://a.example.com/", referrer: "" },
      ["a.example.com", "/", undefined],
    ],
    ["an unparseable URL", { url: "nope", referrer: "nope" }, [undefined, undefined, undefined]],
    ["non-string values", { url: 1, path: {}, referrer: [] }, [undefined, undefined, undefined]],
  ])("context.page with %s", async (_name, contextPage, [host, path, referrer]) => {
    const { row } = await one(track({ context: { page: contextPage } }));
    expectColumns(row, { page_host: host, page_path: path, referrer_host: referrer });
  });

  it("a direct visit's empty referrer is not kept; the rest of context.page is", async () => {
    const direct = { ...page, referrer: "" };
    const { row } = await one(track({ context: { library: JS_LIBRARY, page: direct } }));
    const { referrer: _referrer, ...rest } = direct;
    expect(row.context.page).toEqual(rest);
    expectColumns(row, { referrer_host: undefined });
  });

  it("no page: all three are NULL", async () => {
    const { row } = await one(track({ context: { library: RN_LIBRARY } }));
    expectColumns(row, { page_host: undefined, page_path: undefined, referrer_host: undefined });
  });
});

describe("session_id", () => {
  it("6.3.segment-posthog#session-id is NULL by default: no property or other context key is read", async () => {
    const { row } = await one(
      track({ properties: { session_id: "s1", sessionId: "s2" }, context: { session_id: "s3" } }),
    );
    expect(row).not.toHaveProperty("session_id");
  });
  it.each([
    ["a string", "s2", "s2"],
    ["a number, as text", 1764400000, "1764400000"],
    ["an empty string", "", undefined],
    ["an object", { id: "s" }, undefined],
  ])("reads context.sessionId, the registered path: %s", async (_name, sessionId, expected) => {
    const { row } = await one(track({ context: { sessionId } }));
    expect(row.session_id).toBe(expected);
    // The client's context is kept as sent.
    expect(row.context.sessionId).toEqual(sessionId);
  });
});

describe("platform / os_name / os_version / app_version", () => {
  const os = (name: string) => ({ os: { name, version: "18.1" }, app: { version: "1.4.0" } });
  const cases: [string, Record<string, unknown>, Columns][] = [
    [
      "Python server → server, device columns NULL even with context.os",
      { library: PYTHON_LIBRARY, ...os("Linux") },
      { platform: "server", os_name: undefined, os_version: undefined, app_version: undefined },
    ],
    [
      "RN on iOS",
      { library: RN_LIBRARY, ...os("iOS") },
      { platform: "ios", os_name: "ios", os_version: "18.1", app_version: "1.4.0" },
    ],
    [
      "RN on iPadOS → ios platform, os_name kept",
      { library: RN_LIBRARY, ...os("iPadOS") },
      { platform: "ios", os_name: "ipados" },
    ],
    [
      "RN on Android",
      { library: RN_LIBRARY, ...os("Android") },
      { platform: "android", os_name: "android" },
    ],
    [
      "RN with empty native strings → unknown, NULL columns",
      { library: RN_LIBRARY, os: { name: "", version: "" }, app: { version: "" } },
      { platform: "unknown", os_name: undefined, os_version: undefined, app_version: undefined },
    ],
    [
      "analytics.js → web",
      { library: { name: "analytics.js", version: "2.0" } },
      { platform: "web" },
    ],
    [
      "no library (direct HTTP) → from context.os",
      { ...os("Android") },
      { platform: "android", os_name: "android", os_version: "18.1" },
    ],
    ["no library, no os → unknown", {}, { platform: "unknown" }],
  ];
  it.each(cases)(
    "6.3.segment-posthog#platform-os-name-os-version-app-version %s",
    async (_, ctx, expected) => {
      const { row } = await one(track({ context: ctx }));
      expectColumns(row, expected);
      expect(row.platform).toBe(expected.platform);
    },
  );
});

describe("country_code and context.hapsu.geo (client SDK requests only)", () => {
  const cases: [
    string,
    Record<string, unknown>,
    typeof SEOUL | null,
    string | undefined,
    unknown,
  ][] = [
    ["client + cf geo", { library: RN_LIBRARY }, SEOUL, "KR", { region: "Seoul", city: "Seoul" }],
    [
      "lowercase country is uppercased",
      { library: RN_LIBRARY },
      { country: "us", region: null, city: "Austin" },
      "US",
      { city: "Austin" },
    ],
    [
      "T1 → NULL",
      { library: RN_LIBRARY },
      { country: "T1", region: null, city: null },
      undefined,
      undefined,
    ],
    [
      "XX → NULL",
      { library: RN_LIBRARY },
      { country: "XX", region: null, city: null },
      undefined,
      undefined,
    ],
    ["client without cf geo", { library: RN_LIBRARY }, null, undefined, undefined],
    ["Python server → no geo", { library: PYTHON_LIBRARY }, SEOUL, undefined, undefined],
    ["no library → no geo", {}, SEOUL, undefined, undefined],
  ];
  it.each(cases)(
    "6.3.segment-posthog#country-code %s",
    async (_, ctx, geo, country, contextGeo) => {
      const { row } = await one(track({ context: ctx }), { geo });
      expect(row.country_code).toBe(country);
      expect(row.context.hapsu).toEqual(contextGeo && { geo: contextGeo });
    },
  );

  it("server events keep a context.geo the sender supplied, untouched", async () => {
    const { row } = await one(track({ context: { library: PYTHON_LIBRARY, geo: { city: "X" } } }), {
      geo: SEOUL,
    });
    expect(row.context.geo).toEqual({ city: "X" });
    expect(row.context).not.toHaveProperty("hapsu");
    expect(row).not.toHaveProperty("country_code");
  });

  it("cf geo goes to context.hapsu.geo and leaves a client-supplied context.geo alone", async () => {
    const { row } = await one(
      track({ context: { library: RN_LIBRARY, geo: { city: "Busan", postal: "1" } } }),
      { geo: SEOUL },
    );
    expect(row.context.geo).toEqual({ city: "Busan", postal: "1" });
    expect(row.context.hapsu).toEqual({ geo: { city: "Seoul", region: "Seoul" } });
  });

  it.each([
    ["a client SDK", RN_LIBRARY, { geo: { city: "Seoul", region: "Seoul" } }],
    ["a server SDK", PYTHON_LIBRARY, undefined],
  ])("a client cannot write context.hapsu itself: %s", async (_name, library, expected) => {
    const { row } = await one(
      track({ context: { library, hapsu: { geo: { city: "Fake" }, groups: { company: "x" } } } }),
      { geo: SEOUL },
    );
    expect(row.context.hapsu).toEqual(expected);
  });

  it("analytics-kotlin: client only on Android (no sender_inferred), unknown on JVM/non-Android", async () => {
    const android = await one(
      track({
        userId: "u1",
        anonymousId: "a1",
        context: {
          library: { name: "analytics-kotlin", version: "1.22.0" },
          os: { name: "Android", version: "14" },
        },
      }),
      { geo: SEOUL },
    );
    expectColumns(android.row, {
      platform: "android",
      os_name: "android",
      country_code: "KR",
    });
    expect(android.row.context.hapsu).toEqual({ geo: { city: "Seoul", region: "Seoul" } });
    expect(android.edges).toEqual([]);

    const jvm = await one(
      track({
        userId: "u1",
        anonymousId: "a1",
        context: {
          library: { name: "analytics-kotlin", version: "1.22.0" },
          os: { name: "Linux", version: "6.8" },
        },
      }),
      { geo: SEOUL },
    );
    expectColumns(jvm.row, {
      platform: "unknown",
      os_name: "linux",
      country_code: undefined,
    });
    expect(jvm.row.context.hapsu).toBeUndefined();
    expect(jvm.edges).toEqual([]);
  });

  it.each([
    [
      "batch Android inherited when event omits os",
      {
        library: { name: "analytics-kotlin", version: "1.22.0" },
        os: { name: "Android", version: "14" },
      },
      {},
      { platform: "android", os_name: "android", country_code: "KR", hasGeo: true, edges: 0 },
    ],
    [
      "event Linux overrides batch Android -> unknown (no Geo)",
      {
        library: { name: "analytics-kotlin", version: "1.22.0" },
        os: { name: "Android", version: "14" },
      },
      { os: { name: "Linux", version: "6.8" } },
      { platform: "unknown", os_name: "linux", country_code: undefined, hasGeo: false, edges: 0 },
    ],
    [
      "event Android overrides batch Linux -> explicit client (Geo, no sender_inferred)",
      {
        library: { name: "analytics-kotlin", version: "1.22.0" },
        os: { name: "Linux", version: "6.8" },
      },
      { os: { name: "Android", version: "15" } },
      { platform: "android", os_name: "android", country_code: "KR", hasGeo: true, edges: 0 },
    ],
    [
      "event empty os object overrides batch Android -> unknown (no Geo)",
      {
        library: { name: "analytics-kotlin", version: "1.22.0" },
        os: { name: "Android", version: "14" },
      },
      { os: {} },
      { platform: "unknown", os_name: undefined, country_code: undefined, hasGeo: false, edges: 0 },
    ],
    [
      "event server library overrides batch analytics-kotlin Android -> server + observed edge",
      {
        library: { name: "analytics-kotlin", version: "1.22.0" },
        os: { name: "Android", version: "14" },
      },
      { library: { name: "analytics-node", version: "2.0.0" } },
      { platform: "server", os_name: undefined, country_code: undefined, hasGeo: false, edges: 1 },
    ],
  ])(
    "analytics-kotlin batch vs per-event context precedence: %s",
    async (_label, batchContext, eventContext, expected) => {
      const { row, edges } = await one(
        track({ userId: "u1", anonymousId: "a1", context: eventContext }),
        { batchContext, geo: SEOUL },
      );
      expectColumns(row, {
        platform: expected.platform,
        os_name: expected.os_name,
        country_code: expected.country_code,
      });
      expect(row.context.hapsu).toEqual(
        expected.hasGeo ? { geo: { city: "Seoul", region: "Seoul" } } : undefined,
      );
      expect(edges).toHaveLength(expected.edges);
      if (expected.edges === 1) expect(edges[0]).toMatchObject({ edge_type: "observed" });
    },
  );

  it("unlisted library mobile-payload fallback stamps sender_inferred even without cf geo and cannot be spoofed", async () => {
    const withGeo = await one(
      track({
        context: {
          library: { name: "custom-mobile", version: "1.0.0" },
          os: { name: "iOS", version: "18.1" },
          device: { model: "iPhone16,2" },
          hapsu: { sender_inferred: false },
        },
      }),
      { geo: SEOUL },
    );
    expectColumns(withGeo.row, { platform: "ios", country_code: "KR" });
    expect(withGeo.row.context.hapsu).toEqual({
      geo: { city: "Seoul", region: "Seoul" },
      sender_inferred: true,
    });

    const withoutGeo = await one(
      track({
        context: {
          library: { name: "custom-mobile", version: "1.0.0" },
          os: { name: "Android", version: "15" },
          device: { id: "dev-123" },
        },
      }),
      { geo: null },
    );
    expectColumns(withoutGeo.row, { platform: "android", country_code: undefined });
    expect(withoutGeo.row.context.hapsu).toEqual({ sender_inferred: true });

    const spoofedUnknown = await one(
      track({
        context: {
          library: { name: "custom-desktop", version: "1.0.0" },
          os: { name: "Linux" },
          device: { model: "x86_64" },
          hapsu: { sender_inferred: true },
        },
      }),
      { geo: SEOUL },
    );
    expectColumns(spoofedUnknown.row, { platform: "unknown", country_code: undefined });
    expect(spoofedUnknown.row.context.hapsu).toBeUndefined();
  });

  it("known server SDK with spoofed mobile OS + device model stays server (no Geo, device columns NULL, emits observed edge)", async () => {
    const { row, edges } = await one(
      track({
        userId: "u1",
        anonymousId: "a1",
        context: {
          library: { name: "analytics-node", version: "2.0.0" },
          os: { name: "iOS", version: "18.1" },
          app: { version: "1.0.0" },
          device: { model: "iPhone16,2", id: "dev-1" },
        },
      }),
      { geo: SEOUL },
    );
    expectColumns(row, {
      platform: "server",
      os_name: undefined,
      os_version: undefined,
      app_version: undefined,
      country_code: undefined,
    });
    expect(row.context.hapsu).toBeUndefined();
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ edge_type: "observed" });
  });
});

describe("privacy: IP addresses (PRIVACY_COLLECT_IP, off by default)", () => {
  it("6.3.segment-posthog#dropped-fields off: context.ip is never stored, from the event, the batch or the request", async () => {
    const { row } = await one(track({ context: { library: RN_LIBRARY, ip: "203.0.113.7" } }), {
      batchContext: { ip: "203.0.113.8" },
      clientIp: "198.51.100.9",
    });
    expect(row.context).toEqual({ library: RN_LIBRARY });
  });

  const on = { privacy: { collectIp: true }, clientIp: "198.51.100.9" };
  it.each([
    ["a client SDK: the request's address", { library: RN_LIBRARY }, "198.51.100.9"],
    ["the payload's context.ip wins", { library: RN_LIBRARY, ip: "203.0.113.7" }, "203.0.113.7"],
    [
      "a server forwarding its user's address",
      { library: PYTHON_LIBRARY, ip: "2001:db8::1" },
      "2001:db8::1",
    ],
    ["a server SDK's own address is never used", { library: PYTHON_LIBRARY }, undefined],
    ["an unknown sender's address is never used", {}, undefined],
    ["a context.ip that is not an address is dropped", { ip: "<script>" }, undefined],
    ["a context.ip that is not text is dropped", { ip: 2130706433 }, undefined],
  ])("on: %s", async (_name, ctx, expected) => {
    const { row } = await one(track({ context: ctx }), on);
    expect(row.context.ip).toBe(expected);
  });
});

describe("privacy: User-Agent (PRIVACY_COLLECT_USER_AGENT, on by default)", () => {
  const ua = {
    userAgent: "Mozilla/5.0 (X11)",
    userAgentData: { brands: [{ brand: "Chromium", version: "159" }], mobile: false },
    locale: "en-US",
  };
  it("on: kept as the SDK sent it", async () => {
    const { row } = await one(track({ context: ua }));
    expect(row.context).toEqual(ua);
  });
  it("off: the string and the client hints are both dropped", async () => {
    const { row } = await one(track({ context: ua }), { privacy: { collectUserAgent: false } });
    expect(row.context).toEqual({ locale: "en-US" });
  });
});

describe("privacy: URL query strings (PRIVACY_STRIP_URL_QUERY, off by default)", () => {
  const url = "https://a.example.com/reset?token=SECRET#frag";
  const page = {
    url,
    path: "/reset",
    referrer: "https://r.example.com/o?email=SECRET",
    search: "?token=SECRET",
    title: "Reset",
  };
  const message = {
    type: "page",
    ...anon,
    timestamp: T,
    properties: { ...page, plan: "pro" },
    context: { page, campaign: { source: "mail" } },
  };
  const strip = { privacy: { stripUrlQuery: true } };

  it("off: URLs are kept whole", async () => {
    const { row } = await one(message);
    expect(row.context.page).toEqual(page);
  });

  it("on: a query carried in through a path is cut too", async () => {
    const dirty = {
      type: "page",
      ...anon,
      properties: { path: "/p?token=SECRET" },
      context: { page: { path: "/q?token=SECRET" } },
    };
    const { row } = await one(dirty, strip);
    expect(JSON.stringify(row)).not.toMatch(/SECRET|\?/);
    expect(row.context.page).toEqual({ path: "/p" });
    expect(row.properties).toEqual({ path: "/p" });
  });

  it("on: context.page and the page call's own properties lose query and fragment", async () => {
    const { row } = await one(message, strip);
    const clean = {
      url: "https://a.example.com/reset",
      path: "/reset",
      referrer: "https://r.example.com/o",
      title: "Reset",
    };
    expect(JSON.stringify(row)).not.toMatch(/SECRET|#frag|\?/);
    expect(row.context).toEqual({ page: clean, campaign: { source: "mail" } });
    expect(row.properties).toEqual({ ...clean, plan: "pro" });
    expectColumns(row, {
      page_host: "a.example.com",
      page_path: "/reset",
      referrer_host: "r.example.com",
    });
  });

  it("the setting never changes an event ID", async () => {
    const kept = await one(message);
    const stripped = await one(message, strip);
    expect(kept.row.event_id).toMatch(/^h1:/);
    expect(stripped.row.event_id).toBe(kept.row.event_id);
  });

  it("a track event's own url property is not touched", async () => {
    const { row } = await one(track({ properties: { url } }), strip);
    expect(row.properties).toEqual({ url });
  });
});

describe("properties / traits", () => {
  it("6.3.segment-posthog#properties-traits properties pass through", async () => {
    expect((await one(track({ properties: { a: 1 } }))).row.properties).toEqual({ a: 1 });
  });
  it("missing properties → {}", async () => {
    expect((await one(track({ properties: undefined }))).row.properties).toEqual({});
  });
  it("array properties → wrapped as {value}", async () => {
    expect((await one(track({ properties: [1, 2] }))).row.properties).toEqual({ value: [1, 2] });
  });
  it("identify traits → traits", async () => {
    const { row } = await one({ type: "identify", userId: "u1", traits: { plan: "pro" } });
    expect(row.traits).toEqual({ plan: "pro" });
  });
  it("group traits → traits", async () => {
    const { row } = await one({ type: "group", userId: "u1", groupId: "g", traits: { n: 1 } });
    expect(row.traits).toEqual({ n: 1 });
  });
  it("identify without traits → NULL traits", async () => {
    expect((await one({ type: "identify", userId: "u1" })).row).not.toHaveProperty("traits");
  });
  it("top-level traits on a track are not stored", async () => {
    expect((await one(track({ traits: { x: 1 } }))).row).not.toHaveProperty("traits");
  });
  it("invalid characters in strings are replaced", async () => {
    const { row } = await one(track({ event: "a\u0000b", properties: { k: "\uD800" } }));
    expect(row.event_name).toBe("a�b");
    expect(row.properties).toEqual({ k: "�" });
  });
});

describe("context", () => {
  it("6.3.segment-posthog#context 6.3.segment-posthog#dropped-fields repeated context.traits is dropped (every event kind)", async () => {
    for (const message of [
      track({ context: { traits: { email: "e" }, locale: "ko-KR" } }),
      { type: "identify", userId: "u1", traits: { t: 1 }, context: { traits: { t: 1 } } },
    ]) {
      const { row } = await one(message);
      expect(row.context).not.toHaveProperty("traits");
    }
  });
  it("groupId, previousId and category move into context as given IDs / text", async () => {
    const { row } = await one({
      type: "page",
      userId: "u1",
      name: "P",
      category: "Docs",
      groupId: 9,
      previousId: "p0",
    });
    expect(row.context).toEqual({ category: "Docs", groupId: "9", previousId: "p0" });
    expect(row).not.toHaveProperty("groupId");
  });
  it("null category / groupId / previousId are not added", async () => {
    const { row } = await one(track({ category: null, groupId: null, previousId: null }));
    expect(row.context).toEqual({});
  });
  it("batch-level context is merged under the event's own", async () => {
    const { row } = await one(track({ context: { locale: "en-US" } }), {
      batchContext: { locale: "ko-KR", device: { type: "server" } },
    });
    expect(row.context).toEqual({ locale: "en-US", device: { type: "server" } });
  });
  it("missing context → {}", async () => {
    expect((await one(track())).row.context).toEqual({});
  });
  it("scalar context → wrapped as {value}", async () => {
    expect((await one(track({ context: "x" }))).row.context).toEqual({ value: "x" });
  });
});

describe("discarded fields", () => {
  it("6.3.segment-posthog#dropped-fields _metadata, per-event integrations and body writeKey never reach the row", async () => {
    const { row } = await one(
      track({
        _metadata: { bundled: ["X"] },
        integrations: { All: false },
        writeKey: "SECRET_KEY",
        context: { library: RN_LIBRARY },
      }),
    );
    const json = JSON.stringify(row);
    expect(json).not.toContain("_metadata");
    expect(json).not.toContain("integrations");
    expect(json).not.toContain("SECRET_KEY");
  });
});

describe("sdk_name / sdk_version / source_protocol / normalization_version / project_id", () => {
  it("from context.library", async () => {
    const { row } = await one(track({ context: { library: PYTHON_LIBRARY } }));
    expect(row).toMatchObject({
      sdk_name: "analytics-python",
      sdk_version: "2.4.0",
      source_protocol: "segment",
      normalization_version: NORMALIZATION_VERSION,
      project_id: context().projectId,
    });
  });
  it("direct HTTP call without library → NULL", async () => {
    const { row } = await one(track());
    expect(row).not.toHaveProperty("sdk_name");
    expect(row).not.toHaveProperty("sdk_version");
  });
});

describe("identity_edges", () => {
  const ids = { userId: "u1", anonymousId: "a1" };
  const cases: [string, Record<string, unknown>, string | null][] = [
    [
      "① identify, client SDK",
      { type: "identify", ...ids, context: { library: RN_LIBRARY } },
      "identify",
    ],
    [
      "① identify, server SDK",
      { type: "identify", ...ids, context: { library: PYTHON_LIBRARY } },
      "identify",
    ],
    [
      "② server SDK track with both IDs → observed",
      { ...track(ids), context: { library: PYTHON_LIBRARY } },
      "observed",
    ],
    ["② not for a client SDK track", { ...track(ids), context: { library: RN_LIBRARY } }, null],
    ["② not for an unknown sender", track(ids), null],
    [
      "② not without anonymousId",
      { ...track({ userId: "u1", anonymousId: null }), context: { library: PYTHON_LIBRARY } },
      null,
    ],
    ["④ alias → alias edge", { type: "alias", userId: "u2", previousId: "u1" }, "alias"],
    [
      "identify with placeholder anonymousId → none",
      { type: "identify", userId: "u1", anonymousId: "undefined" },
      null,
    ],
    [
      "identify with a shared anonymousId → none (#252)",
      { type: "identify", userId: "u1", anonymousId: "$posthog_cookieless" },
      null,
    ],
    [
      "identify with a shared userId → none (#252)",
      { type: "identify", userId: "$mp_exempt", anonymousId: "a1" },
      null,
    ],
    [
      "alias to a shared ID → none (#252)",
      { type: "alias", userId: "$posthog_cookieless", previousId: "u1" },
      null,
    ],
    [
      "server SDK track with a shared anonymousId → none (#252)",
      {
        ...track({ userId: "u1", anonymousId: "$posthog_cookieless" }),
        context: { library: PYTHON_LIBRARY },
      },
      null,
    ],
    [
      "identify with userId = anonymousId → none",
      { type: "identify", userId: "x", anonymousId: "x" },
      null,
    ],
  ];
  it.each(cases)("%s", async (_, message, edgeType) => {
    const { row, edges } = await one(message);
    if (edgeType === null) {
      expect(edges).toEqual([]);
      return;
    }
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ edge_type: edgeType, event_id: row.event_id });
  });

  it("alias edge goes previousId → userId", async () => {
    const { edges } = await one({ type: "alias", userId: "u2", previousId: "u1" });
    expect(edges[0]).toMatchObject({ from_id: "u1", to_id: "u2" });
  });

  it("rows and edges keep request order across a batch", async () => {
    const result = await normalize([
      { type: "identify", userId: "u1", anonymousId: "a1" },
      track(),
      { type: "identify", userId: "u2", anonymousId: "a2" },
    ]);
    expect(result.events.map((r) => r.event_kind)).toEqual(["identify", "track", "identify"]);
    expect(result.identityEdges.map((e) => e.to_id)).toEqual(["u1", "u2"]);
  });
});
