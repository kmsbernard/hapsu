import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Format2FixtureFile } from "@hapsu/harness/core";
import { type EventsRow, eventsRowSchema } from "@hapsu/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LIMITS } from "../../src/pipeline/limits.ts";
import { checkRow } from "../../src/pipeline/validate.ts";
import { captureLogs, fakeStreams, ORIGIN, SEOUL_CF, WRITE_KEYS } from "./helpers.ts";

type Fields = Record<string, unknown>;
interface SegmentEvent {
  messageId: string;
  type: string;
  name?: string;
  properties?: Fields;
  context: {
    library: { name: string; version: string };
    page: { url: string; referrer: string; title: string; path: string; search: string };
    campaign?: Fields;
    sessionId?: string;
    userAgent: string;
    userAgentData?: Fields;
  };
}
interface PostHogEvent {
  uuid: string;
  event: string;
  properties: Fields & {
    $current_url: string;
    $referrer: string;
    $lib_version: string;
    $session_id: string;
  };
}
interface WireRequest {
  scenario: string;
  seq: number;
  method: string;
  path: string;
  query: string;
  headers: Readonly<Record<string, string>>;
  raw_body_base64: string;
  decoded: unknown;
}
interface Recording {
  recorded: { profile: string; mode: string; version: string; sdk: string };
  requests: WireRequest[];
  pages: Record<string, { url: string; title: string; referrer: string }>;
}

interface JourneyMeta {
  readonly mode: string;
  readonly profile: string;
  readonly sdk: string;
  readonly version: string;
  readonly pages: Record<string, { url: string; title: string; referrer: string }>;
  readonly checkpoints: Readonly<Record<string, string>>;
}

const rawMetaFiles = import.meta.glob<JourneyMeta>(
  [
    "../../../../fixtures/posthog/web/*/recorded/*.meta.json",
    "../../../../fixtures/segment/web/*/recorded/*.meta.json",
  ],
  {
    eager: true,
    import: "default",
  },
);

const rawFormat2Files = import.meta.glob<Format2FixtureFile>(
  [
    "../../../../fixtures/posthog/web/*/recorded/*.json",
    "../../../../fixtures/segment/web/*/recorded/*.json",
    "!../../../../fixtures/posthog/web/*/recorded/*.rows.json",
    "!../../../../fixtures/posthog/web/*/recorded/*.calls.json",
    "!../../../../fixtures/posthog/web/*/recorded/*.meta.json",
    "!../../../../fixtures/segment/web/*/recorded/*.rows.json",
    "!../../../../fixtures/segment/web/*/recorded/*.calls.json",
    "!../../../../fixtures/segment/web/*/recorded/*.meta.json",
  ],
  {
    eager: true,
    import: "default",
  },
);

/** `<protocol>` and `<version>` directory names of a `fixtures/<protocol>/web/<version>/recorded/` path. */
function versionDirOf(fixturePath: string): { protocol: string; version: string } {
  const parts = fixturePath.split("/");
  const recordedIdx = parts.lastIndexOf("recorded");
  return { protocol: parts[recordedIdx - 3] ?? "", version: parts[recordedIdx - 1] ?? "" };
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// Older recordings stay committed as evidence after a pin bump; this suite replays the newest
// recorded version per protocol (the current pin).
const newestVersion = new Map<string, string>();
for (const metaPath of Object.keys(rawMetaFiles)) {
  const { protocol, version } = versionDirOf(metaPath);
  const current = newestVersion.get(protocol);
  if (current === undefined || compareVersions(version, current) > 0) {
    newestVersion.set(protocol, version);
  }
}
function isNewest(fixturePath: string): boolean {
  const { protocol, version } = versionDirOf(fixturePath);
  return newestVersion.get(protocol) === version;
}

const fixtures: Record<string, Recording> = (() => {
  const metaByScenario = new Map<string, JourneyMeta>();
  for (const [metaPath, meta] of Object.entries(rawMetaFiles)) {
    if (!isNewest(metaPath)) continue;
    const fileName = metaPath.slice(metaPath.lastIndexOf("/") + 1);
    const slug = fileName.slice(0, -".meta.json".length);
    metaByScenario.set(slug, meta);
  }

  const grouped = new Map<string, Recording>();
  for (const [slug, meta] of metaByScenario.entries()) {
    grouped.set(slug, {
      recorded: {
        mode: meta.mode,
        profile: meta.profile,
        version: meta.version,
        sdk: meta.sdk,
      },
      requests: [],
      pages: meta.pages,
    });
  }

  for (const [f2Path, f2] of Object.entries(rawFormat2Files)) {
    if (!isNewest(f2Path)) continue;
    const slug = f2.scenario;
    const meta = metaByScenario.get(slug);
    const rec = grouped.get(slug);
    if (!meta || !rec) {
      throw new Error(`Missing companion ${slug}.meta.json for web Format 2 fixture ${slug}`);
    }
    const seqPadded = String(f2.seq).padStart(2, "0");
    const checkpoint = meta.checkpoints[seqPadded] ?? meta.checkpoints[String(f2.seq)];
    if (!checkpoint) {
      throw new Error(`Missing checkpoint entry for ${slug}#${seqPadded} in ${slug}.meta.json`);
    }
    rec.requests.push({
      scenario: checkpoint,
      seq: f2.seq,
      method: f2.request.method,
      path: f2.request.path,
      query: f2.request.query,
      headers: f2.request.headers,
      raw_body_base64: f2.request.body_base64,
      decoded: f2.request.body_text !== null ? JSON.parse(f2.request.body_text) : null,
    });
  }
  for (const rec of grouped.values()) {
    rec.requests.sort((a, b) => a.seq - b.seq);
  }
  return Object.fromEntries(grouped.entries());
})();
const checkpoints = [
  "direct",
  "campaign",
  "campaign-identify",
  "cross-origin",
  "spa",
  "anonymous-track",
  "identify",
  "group",
  "identified-track",
  "same-site",
];
const shortRoutes: Record<string, string> = {
  "/v1/p": "/v1/page",
  "/v1/t": "/v1/track",
  "/v1/i": "/v1/identify",
  "/v1/g": "/v1/group",
};
const campaignKeys = {
  source: "utm_source",
  medium: "utm_medium",
  name: "utm_campaign",
  term: "utm_term",
  content: "utm_content",
};
const posthogKinds: Record<string, string> = {
  $pageview: "page",
  $identify: "identify",
  $groupidentify: "group",
  $create_alias: "alias",
};

afterEach(() => vi.restoreAllMocks());

function isUpload(req: WireRequest) {
  return req.method === "POST" && req.path !== "/flags/";
}
function wireBytes(req: WireRequest) {
  return Uint8Array.from(atob(req.raw_body_base64), (c) => c.charCodeAt(0));
}
async function verifyDecoded(req: WireRequest) {
  const bytes = wireBytes(req);
  if (!bytes.length) return expect(req.decoded).toBeNull();
  const stream = new Blob([bytes]).stream();
  const body =
    bytes[0] === 0x1f && bytes[1] === 0x8b
      ? stream.pipeThrough(new DecompressionStream("gzip"))
      : stream;
  expect(await new Response(body).json()).toEqual(req.decoded);
}
function replay(req: WireRequest, path = req.path, headers = req.headers) {
  return SELF.fetch(ORIGIN + path + (req.query ? `?${req.query}` : ""), {
    method: req.method,
    headers,
    body: req.raw_body_base64 ? wireBytes(req) : null,
    cf: SEOUL_CF,
  } as RequestInit);
}

// Mapping diagnostic for unsupported transports. Keep the bytes, key and all events intact.
function mappingReplay(req: WireRequest) {
  if (req.path === "/e/")
    return replay(req, "/batch/", { ...req.headers, "content-encoding": "gzip" });
  return replay(req, shortRoutes[req.path] ?? req.path);
}

function segmentEvents(req: WireRequest): SegmentEvent[] {
  return req.path === "/v1/b"
    ? (req.decoded as { batch: SegmentEvent[] }).batch
    : [req.decoded as SegmentEvent];
}
function posthogEvents(req: WireRequest): PostHogEvent[] {
  return (req.decoded as { batch: PostHogEvent[] }).batch;
}
function expectSegment(row: EventsRow, event: SegmentEvent) {
  const { page, library } = event.context;
  const source = event.type === "page" ? { ...page, ...event.properties } : page;
  expect(row.platform).toBe("web");
  expect(row.sdk_name).toBe(library.name);
  expect(row.sdk_version).toBe(library.version);
  expect(row.event_id).toBe(event.messageId);
  expect(row.event_kind).toBe(event.type);
  expect(row.view_name).toBe(event.type === "page" ? event.name : undefined);
  expect(row.page_host).toBe(new URL(source.url).hostname);
  expect(row.page_path).toBe(source.path);
  expect(row.referrer_host).toBe(source.referrer ? new URL(source.referrer).hostname : undefined);
  expect(row.session_id).toBe(event.context.sessionId);
  const { referrer, ...pageFields } = page;
  expect(row.context.page).toMatchObject(pageFields);
  if (referrer) expect(row.context.page).toHaveProperty("referrer", referrer);
  expect(row.context.campaign).toEqual(event.context.campaign);
  expect(row.context.userAgent).toBe(event.context.userAgent);
  expect(row.context.userAgentData).toEqual(event.context.userAgentData);
}

function expectPosthog(row: EventsRow, event: PostHogEvent, scenario: string) {
  const p = event.properties;
  const referrer = p.$referrer === "$direct" ? undefined : p.$referrer;
  expect(row.platform).toBe("web");
  expect(row.event_id).toBe(event.uuid);
  expect(row.sdk_name).toBe(p.$lib);
  expect(row.sdk_version).toBe(p.$lib_version);
  expect(row.event_kind).toBe(posthogKinds[event.event] ?? "track");
  expect(row.view_name).toBeUndefined();
  expect(row.session_id).toBe(p.$session_id);
  expect(row.page_host).toBe(new URL(p.$current_url).hostname);
  expect(row.page_path).toBe(new URL(p.$current_url).pathname);
  if (scenario !== "same-site")
    expect(row.referrer_host).toBe(referrer ? new URL(referrer).hostname : undefined);
  expect(row.context.page).toMatchObject({ url: p.$current_url, path: p.$pathname });
  const page = row.context.page as Fields;
  if (scenario !== "same-site") expect(page.referrer).toBe(referrer);
  expect(page.search).toBeUndefined(); // No separate PostHog search field in these events.
  if (!Object.hasOwn(p, "title")) expect(page.title).toBeUndefined();
  const campaign = Object.fromEntries(
    Object.entries(campaignKeys)
      .filter(([, source]) => Object.hasOwn(p, source))
      .map(([target, source]) => [target, p[source]]),
  );
  expect(row.context.campaign).toEqual(Object.keys(campaign).length ? campaign : undefined);
  expect(row.distinct_id_kind).toBe(p.$is_identified ? "user" : "anonymous");
  const hapsu = row.context.hapsu as Fields;
  expect(hapsu.groups).toEqual(p.$groups);
}

it("covers every SDK mode on every browser profile", () => {
  const modes = ["posthog", "posthog-batching", "segment", "segment-batching"];
  const names = modes.flatMap((mode) =>
    ["android", "desktop", "iphone"].map((profile) => `${mode}-${profile}`),
  );
  expect(
    Object.values(fixtures)
      .map((f) => `${f.recorded.mode}-${f.recorded.profile}`)
      .sort(),
  ).toEqual(names.sort());
});

for (const f of Object.values(fixtures)) {
  const ph = f.recorded.sdk === "posthog-js";
  const uploads = f.requests.filter(isUpload);
  describe(`${f.recorded.mode} / ${f.recorded.profile}`, () => {
    it("has every checkpoint and its independently captured browser location", () => {
      const directUrl = new URL(f.pages.direct?.url ?? "");
      const recordedOrigin = directUrl.origin;
      const crossOriginHost = `http://localhost:${directUrl.port}/`;
      const baseExpected =
        f.recorded.mode === "posthog" ? ["automatic", ...checkpoints] : [...checkpoints];
      const actualCheckpoints = uploads.map((r) => r.scenario);
      const expected = actualCheckpoints.includes("direct-alias")
        ? baseExpected.flatMap((c) => (c === "direct" ? ["direct", "direct-alias"] : [c]))
        : baseExpected;
      expect(actualCheckpoints).toEqual(expected);
      expect(f.pages.direct?.referrer).toBe("");
      expect(f.pages.campaign?.url).toMatch(/extra=keep#fragment$/);
      expect(f.pages["cross-origin"]?.referrer).toBe(crossOriginHost);
      expect(f.pages["same-site"]?.referrer).toBe(`${recordedOrigin}/spa?step=2`);
    });
    it("ties the SDK page, identity and session evidence to the browser checkpoints", () => {
      const visitSessions = new Set();
      for (const req of uploads) {
        const dom = f.pages[req.scenario];
        if (!dom) throw new Error(`Missing browser observation for ${req.scenario}`);
        const url = new URL(dom.url);
        if (ph) {
          for (const { event, properties: p } of posthogEvents(req)) {
            expect(p.$lib).toBe("web");
            expect(p.$lib_version).toBe(f.recorded.version);
            expect(p.$current_url).toBe(dom.url);
            expect(p.$host).toBe(url.host);
            expect(p.$pathname).toBe(url.pathname);
            expect(p.$session_id).toEqual(expect.any(String));
            if (checkpoints.indexOf(req.scenario) >= checkpoints.indexOf("cross-origin"))
              visitSessions.add(p.$session_id);
            if (!dom.referrer)
              expect([p.$referrer, p.$referring_domain]).toEqual(["$direct", "$direct"]);
            if (event === "$pageview") expect(p.title).toBe(dom.title);
            if (req.scenario === "anonymous-track") expect(p.$is_identified).toBe(false);
            if (req.scenario === "identified-track") {
              expect(p.$is_identified).toBe(true);
              expect(p.$groups).toEqual({ company: "synthetic-web-group" });
            }
            if (req.scenario === "campaign") {
              for (const key of Object.values(campaignKeys))
                expect(p[key]).toBe(url.searchParams.get(key));
            }
          }
        } else {
          for (const event of segmentEvents(req)) {
            const { page, library, sessionId } = event.context;
            expect(library).toEqual({
              name: "analytics.js",
              version: `next-${f.recorded.version}`,
            });
            url.hash = "";
            expect(page).toEqual({
              url: url.href,
              path: url.pathname,
              referrer: dom.referrer,
              title: dom.title,
              search: url.search,
            });
            if (event.type === "page") expect(event.properties).toMatchObject(page);
            expect(sessionId).toBeUndefined();
            if (req.scenario === "campaign") {
              for (const [key, param] of Object.entries(campaignKeys))
                expect(event.context.campaign?.[key]).toBe(url.searchParams.get(param));
            }
          }
        }
      }
      if (ph) expect(visitSessions.size).toBe(1);
    });
    it("replays every exact request and checks every event against the wire bytes", async () => {
      const streams = fakeStreams();
      const logs = captureLogs();
      for (const req of f.requests) {
        await verifyDecoded(req);
        const before = streams.eventRows.length;
        const response = await replay(req);
        if (!isUpload(req)) {
          if (req.method === "OPTIONS") {
            expect(response.status).toBe(204);
          } else {
            expect(response.status).toBe(200);
            const json = await response.json();
            if (req.path.endsWith("/settings"))
              expect(json).toMatchObject({ integrations: { "Segment.io": {} } });
            else if (req.path.endsWith("/config"))
              expect(json).toMatchObject({ hasFeatureFlags: false });
            else {
              expect(req.path).toBe("/flags/");
              expect(json).toMatchObject({ flags: {} });
            }
          }
          expect(streams.eventRows).toHaveLength(before);
          continue;
        }
        // Every upload is accepted exactly as the browser sent it.
        expect(response.status).toBe(200);
        const rows = streams.eventRows.slice(before).map((raw) => {
          expect(checkRow("events", raw, DEFAULT_LIMITS).ok).toBe(true);
          return eventsRowSchema.parse(raw);
        });
        if (ph) {
          const events = posthogEvents(req);
          expect(rows).toHaveLength(events.length);
          for (const [i, event] of events.entries())
            expectPosthog(rows[i] as EventsRow, event, req.scenario);
        } else {
          const events = segmentEvents(req);
          expect(rows).toHaveLength(events.length);
          for (const [i, event] of events.entries()) expectSegment(rows[i] as EventsRow, event);
        }
      }
      for (const key of Object.keys(WRITE_KEYS)) {
        expect(JSON.stringify([streams.eventRows, streams.edgeRows, logs.text()])).not.toContain(
          key,
        );
      }
    });
    it("with the strictest privacy vars, no query string or User-Agent of the recording is stored", async () => {
      // The same uploads under the default settings: what must still arrive, ID for ID.
      const loose = fakeStreams();
      captureLogs();
      for (const req of uploads) expect((await replay(req)).status).toBe(200);
      const expectedIds = loose.eventRows.map((row) => row.event_id);
      const expectedEdges = loose.edgeRows.length;
      vi.restoreAllMocks();

      const streams = fakeStreams();
      const logs = captureLogs();
      const vars = {
        PRIVACY_COLLECT_USER_AGENT: "false",
        PRIVACY_STRIP_URL_QUERY: "true",
      } as const;
      const original = Object.fromEntries(
        Object.keys(vars).map((k) => [k, env[k as keyof typeof vars]]),
      );
      try {
        Object.assign(env, vars);
        for (const req of uploads) expect((await replay(req)).status).toBe(200);
      } finally {
        Object.assign(env, original);
      }
      // No event is lost, quarantined or renamed by the settings.
      expect(expectedIds.length).toBeGreaterThan(0);
      expect(streams.eventRows.map((row) => row.event_id)).toEqual(expectedIds);
      expect(streams.edgeRows).toHaveLength(expectedEdges);
      // The recorder's pages carry these markers in their query strings and fragments. If a
      // new SDK field carries a URL the adapters do not know, this fails.
      const recordedText = JSON.stringify(uploads.map((r) => r.decoded));
      expect(recordedText).toMatch(/extra=keep/);
      expect(recordedText).toMatch(/Mozilla/);
      const stored = JSON.stringify([streams.eventRows, streams.edgeRows, logs.text()]);
      expect(stored).not.toMatch(/extra=keep|utm_source=|step=2|#fragment|Mozilla/);
      // UTM values are still there, extracted.
      if (/utm_source/.test(recordedText)) expect(stored).toContain("campaign");
    });
    if (!f.recorded.mode.endsWith("-batching")) {
      it("accepts default event URLs unchanged", async () => {
        fakeStreams();
        captureLogs();
        const statuses = [];
        for (const req of uploads) statuses.push((await replay(req)).status);
        expect(statuses.every((status) => status === 200)).toBe(true);
      });
    }
    it("allows the site's origin to read the SDK settings", async () => {
      const req = f.requests.find((r) => r.method === "GET") as WireRequest;
      const res = await replay(req);
      const recordedOrigin = new URL(f.pages.direct?.url ?? "").origin;
      expect(["*", recordedOrigin]).toContain(res.headers.get("access-control-allow-origin"));
    });
    const preflights = f.requests.filter((r) => r.method === "OPTIONS");
    if (preflights.length) {
      it("accepts recorded browser preflights", async () => {
        for (const req of preflights) {
          const res = await replay(req);
          expect(res.ok).toBe(true);
          expect(res.headers.get("access-control-allow-methods")).toContain(
            req.headers["access-control-request-method"],
          );
          expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
            req.headers["access-control-request-headers"],
          );
        }
      });
    }
    if (ph) {
      if (f.recorded.mode === "posthog") {
        // The SDK omits Content-Encoding and the compression query parameter even on gzip bytes.
        it("accepts the original gzip bytes on /batch/ too", async () => {
          fakeStreams();
          captureLogs();
          expect((await replay(uploads[0] as WireRequest, "/batch/")).status).toBe(200);
        });
      }
      it("maps a PostHog pageview title to context.page.title, out of properties", async () => {
        const streams = fakeStreams();
        captureLogs();
        let pageviews = 0;
        for (const req of uploads) {
          const event = posthogEvents(req)[0] as PostHogEvent;
          if (event.event !== "$pageview") continue;
          pageviews++;
          await mappingReplay(req);
          const row = streams.eventRows.at(-1);
          expect(row).toHaveProperty("context.page.title", event.properties.title);
          expect(row).not.toHaveProperty("properties.title");
        }
        expect(pageviews).toBeGreaterThan(0);
      });
      // The documented contract: referrer_host is the referrer as the SDK reports it. posthog-js
      // reports the referrer the visit arrived with on every event of the visit, so on a second
      // document it is NOT the document the browser came from (which Segment does report).
      it("keeps the visit's referrer on a second page, as posthog-js reports it", async () => {
        const streams = fakeStreams();
        captureLogs();
        const req = uploads.find((r) => r.scenario === "same-site") as WireRequest;
        const event = posthogEvents(req)[0] as PostHogEvent;
        await mappingReplay(req);
        const browserReferrer = (f.pages["same-site"] as { referrer: string }).referrer;
        expect(event.properties.$referrer).not.toBe(browserReferrer);
        const reported = new URL(event.properties.$referrer as string).hostname;
        expect(streams.eventRows[0]?.referrer_host).toBe(reported);
        expect(reported).not.toBe(new URL(browserReferrer).hostname);
        expect(streams.eventRows[0]).toHaveProperty(
          "context.page.referrer",
          event.properties.$referrer,
        );
      });
    } else {
      it("omits the canonical referrer on a direct visit", async () => {
        const streams = fakeStreams();
        captureLogs();
        for (const req of uploads) {
          if (!segmentEvents(req).some((e) => e.context.page.referrer === "")) continue;
          await mappingReplay(req);
          expect(streams.eventRows.at(-1)).not.toHaveProperty("context.page.referrer");
        }
      });
    }
  });
}
