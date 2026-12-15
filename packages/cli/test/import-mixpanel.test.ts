// spec: 6.9.mixpanel
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import { MixpanelProjectTimezone } from "@hapsu/ingest/src/adapters/mixpanel/stored.ts";
import { afterEach, describe, expect, it } from "vitest";
import type { ObjectStore, StoredObject } from "../src/gdpr/store.ts";
import {
  MIXPANEL_EXPORT_HOSTS,
  MixpanelClient,
  MixpanelExportError,
  validateMixpanelProjectId,
} from "../src/import/mixpanel-client.ts";
import {
  basicCredentials,
  mixpanelSecretForms,
  parseMixpanelServiceAccount,
} from "../src/import/mixpanel-secret.ts";
import {
  MIXPANEL_STREAM_OPTIONS,
  mixpanelStageSource,
  TimezoneMismatchError,
} from "../src/import/mixpanel-source.ts";
import { rawFetch } from "../src/import/raw-http.ts";
import {
  listImportProfiles,
  type MixpanelImportScope,
  profileKey,
  readImportProfile,
  scopeHash,
  verifyDayKey,
  writeImportProfile,
  writeMixpanelImportProfile,
} from "../src/import/scope.ts";
import { ImportStager } from "../src/import/stage.ts";
import {
  advanceWatermark,
  parseWatermark,
  readWatermark,
  WATERMARK_FORMAT,
  WATERMARK_VERSION,
  watermarkKey,
} from "../src/import/watermark.ts";
import { newImportRunId } from "../src/import/window.ts";

const SECRET = "fake-secret-0a1b2c3d";
const PAIR = `importer.abc.mp-service-account:${SECRET}`;
const BASE64 = Buffer.from(PAIR).toString("base64");

class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, Buffer>();
  puts = 0;
  describe(key: string): string {
    return `mem:${key}`;
  }
  async get(key: string): Promise<StoredObject | null> {
    const data = this.objects.get(key);
    return data ? { data, etag: "e" } : null;
  }
  async put(key: string, data: string | Uint8Array): Promise<string> {
    this.puts++;
    this.objects.set(key, Buffer.from(data as Uint8Array));
    return "e";
  }
  async list(prefix = ""): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A client whose requests for the Mixpanel host reach `handler` over a real socket. */
async function clientFor(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  options: { readonly idleTimeoutMs?: number } = {},
) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address() as AddressInfo;
  const urls: string[] = [];
  const client = new MixpanelClient({
    region: "eu",
    projectId: "12345",
    serviceAccount: PAIR,
    now: () => Date.UTC(2026, 5, 20, 12),
    ...options,
    fetch: (input, init) => {
      const url = String(input);
      urls.push(url);
      return rawFetch(url.replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${port}`), init);
    },
  });
  return { client, urls };
}

async function read(client: MixpanelClient): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of client.exportEvents("2026-06-04", "2026-06-11")) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

async function failure(client: MixpanelClient): Promise<MixpanelExportError> {
  const err = await read(client).then(
    (body) => new Error(`export ended cleanly with ${body.length} characters`),
    (e: unknown) => e as Error,
  );
  expect(err).toBeInstanceOf(MixpanelExportError);
  for (const form of [PAIR, SECRET, BASE64]) expect(err.message).not.toContain(form);
  return err as MixpanelExportError;
}

// Incompressible enough that a cut in the middle lands inside the deflate data.
const BODY = Array.from({ length: 4_000 }, (_, i) =>
  JSON.stringify({ event: "e", properties: { n: i, x: Math.sin(i + 1) } }),
).join("\n");
const GZ = gzipSync(BODY);

describe("MixpanelClient", () => {
  it("sends one authenticated request and streams the decompressed body", async () => {
    const seen: IncomingMessage[] = [];
    const { client, urls } = await clientFor((req, res) => {
      seen.push(req);
      res.writeHead(200, { "content-encoding": "gzip" }).end(GZ);
    });
    expect(await read(client)).toBe(BODY);
    expect(urls).toEqual([
      "https://data-eu.mixpanel.com/api/2.0/export?project_id=12345&from_date=2026-06-04&to_date=2026-06-11&time_in_ms=true",
    ]);
    expect(urls[0]).not.toContain("limit");
    expect(seen[0]?.headers.authorization).toBe(`Basic ${BASE64}`);
    expect(seen[0]?.headers["accept-encoding"]).toBe("gzip");
  });

  it("reads an uncompressed body and an empty export", async () => {
    const plain = await clientFor((_req, res) => res.writeHead(200).end(BODY));
    expect(await read(plain.client)).toBe(BODY);
    const empty = await clientFor((_req, res) =>
      res.writeHead(200, { "content-length": "0", "content-encoding": "gzip" }).end(),
    );
    expect(await read(empty.client)).toBe("");
    const emptyGzip = await clientFor((_req, res) =>
      res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync("")),
    );
    expect(await read(emptyGzip.client)).toBe("");
  });

  it.each([
    ["half of the body", GZ.subarray(0, GZ.length / 2)],
    ["everything but the trailer", GZ.subarray(0, GZ.length - 8)],
    ["only the gzip header", GZ.subarray(0, 10)],
    ["nothing", GZ.subarray(0, 0)],
    ["a corrupt block", Buffer.concat([GZ.subarray(0, 2_000), Buffer.alloc(500, 0xff)])],
  ])("never takes a gzip body cut to %s for a complete export", async (_label, body) => {
    const { client } = await clientFor((_req, res) => {
      // The HTTP response itself is well-formed. Only the gzip data shows the cut.
      res.writeHead(200, { "content-encoding": "gzip", "transfer-encoding": "chunked" });
      res.end(body);
    });
    expect((await failure(client)).kind).toBe("transient");
  });

  it.each(["gzip", "plain"])(
    "reports a connection reset mid-body as transient (%s)",
    async (as) => {
      const body = as === "gzip" ? GZ : Buffer.from(BODY);
      const { client } = await clientFor((_req, res) => {
        res.writeHead(200, {
          "content-length": String(body.length),
          ...(as === "gzip" ? { "content-encoding": "gzip" } : {}),
        });
        res.write(body.subarray(0, body.length / 2), () => res.socket?.destroy());
      });
      expect((await failure(client)).kind).toBe("transient");
    },
  );

  it("gives up on a silent connection, before and during the body", async () => {
    const before = await clientFor(() => {}, { idleTimeoutMs: 50 });
    expect(await failure(before.client)).toMatchObject({ kind: "transient" });
    const during = await clientFor(
      (_req, res) => {
        res.writeHead(200, { "content-encoding": "gzip" });
        res.write(GZ.subarray(0, GZ.length / 2));
      },
      { idleTimeoutMs: 50 },
    );
    expect((await failure(during.client)).message).toMatch(/no data for/);
  });

  it.each([
    [400, "failed"],
    [401, "auth"],
    [403, "auth"],
    [408, "transient"],
    [429, "rate_limited"],
    [500, "transient"],
    [503, "transient"],
  ] as const)("classifies HTTP %i as %s and redacts the body", async (status, kind) => {
    const { client } = await clientFor((_req, res) =>
      res.writeHead(status).end(`denied ${PAIR} | ${SECRET} | ${BASE64}`),
    );
    const err = await failure(client);
    expect(err).toMatchObject({ kind, status });
    expect(err.message).toContain("denied");
  });

  it("reads Retry-After in seconds and as a date", async () => {
    const at = async (value?: string) => {
      const { client } = await clientFor((_req, res) =>
        res.writeHead(429, value ? { "retry-after": value } : {}).end("slow down"),
      );
      return (await failure(client)).retryAfterMs;
    };
    expect(await at("1800")).toBe(1_800_000);
    expect(await at("Sat, 20 Jun 2026 12:20:00 GMT")).toBe(1_200_000);
    expect(await at()).toBeUndefined();
  });

  it("cancels a body it stops reading, even if the fetch ignores the abort signal", async () => {
    const gz = new Uint8Array(gzipSync(Buffer.from(Array.from({ length: 50_000 }, Math.random))));
    const plain = new TextEncoder().encode("x".repeat(5_000));
    for (const [status, chunk] of [
      [500, plain],
      [200, plain],
      [200, gz],
    ] as const) {
      let cancelled = false;
      const body = new ReadableStream({
        start: (controller) => controller.enqueue(chunk),
        cancel: () => {
          cancelled = true;
        },
      });
      const client = new MixpanelClient({
        region: "us",
        projectId: "1",
        serviceAccount: PAIR,
        fetch: async () => new Response(body, { status }),
      });
      const stopEarly = async () => {
        for await (const _chunk of client.exportEvents("2026-06-04", "2026-06-11")) break;
      };
      if (status === 500) await expect(stopEarly()).rejects.toMatchObject({ kind: "transient" });
      else await stopEarly();
      await new Promise((resolve) => setImmediate(resolve));
      expect(cancelled, `status ${status}, ${chunk.length} bytes`).toBe(true);
    }
  });

  it("never follows a redirect, which would carry the credential elsewhere", async () => {
    let requests = 0;
    const { client } = await clientFor((_req, res) => {
      requests++;
      res.writeHead(302, { location: "/elsewhere" }).end();
    });
    expect((await failure(client)).kind).toBe("failed");
    expect(requests).toBe(1);
  });

  it("separates an outage from a certificate failure", async () => {
    const failing = (code: string) =>
      new MixpanelClient({
        region: "us",
        projectId: "1",
        serviceAccount: PAIR,
        fetch: async () => {
          throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
        },
      });
    expect((await failure(failing("ECONNREFUSED"))).kind).toBe("transient");
    expect((await failure(failing("ENOTFOUND"))).kind).toBe("transient");
    expect((await failure(failing("CERT_HAS_EXPIRED"))).kind).toBe("unreachable");
  });

  it("has one fixed host per region and accepts only numeric project IDs", () => {
    expect(MIXPANEL_EXPORT_HOSTS).toEqual({
      us: "data.mixpanel.com",
      eu: "data-eu.mixpanel.com",
      in: "data-in.mixpanel.com",
    });
    expect(validateMixpanelProjectId(" 123 ")).toBe("123");
    for (const bad of ["", "abc", "1&limit=1", "1/2"]) {
      expect(() => validateMixpanelProjectId(bad)).toThrow(/numeric/);
    }
  });
});

describe("MIXPANEL_SERVICE_ACCOUNT", () => {
  it("lists the pair, the secret alone and the Base64 form for redaction", () => {
    expect(mixpanelSecretForms(` ${PAIR}\n`)).toEqual([PAIR, SECRET, BASE64]);
    expect(mixpanelSecretForms(undefined)).toEqual([]);
    expect(basicCredentials("usér:sécret-value")).toBe(
      Buffer.from("usér:sécret-value").toString("base64"),
    );
  });

  it.each(["user:e", "user:1", "e", ":", "user:", "user:seven77"])(
    "never offers a short form of %s for redaction",
    (raw) => {
      for (const form of mixpanelSecretForms(raw)) expect(form.length).toBeGreaterThanOrEqual(8);
      expect(mixpanelSecretForms(raw)).not.toContain(raw.slice(raw.indexOf(":") + 1));
    },
  );

  it("rejects a malformed pair without quoting it", () => {
    expect(parseMixpanelServiceAccount(` ${PAIR} `)).toBe(PAIR);
    for (const bad of ["only-a-secret-value", ":no-username", "user:", "user:short"]) {
      const err = (() => {
        try {
          parseMixpanelServiceAccount(bad);
        } catch (e) {
          return e as Error;
        }
        return null;
      })();
      expect(err?.message).toBe(
        'MIXPANEL_SERVICE_ACCOUNT must be "<username>:<secret>" with a secret of at least 8 characters',
      );
    }
  });
});

const HOUR = 3_600_000;
const T = Date.UTC(2026, 5, 10, 10);

function event(id: string, props: Record<string, unknown> = {}, name = "Order Completed") {
  return {
    event: name,
    properties: {
      time: T,
      distinct_id: "user-1",
      $user_id: "user-1",
      $device_id: "device-1",
      $insert_id: id,
      mp_lib: "react-native",
      $mp_api_timestamp_ms: T + 1_000,
      ...props,
    },
  };
}

const ndjson = (events: readonly unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");

function stagerFor(store: ObjectStore, zone = "UTC") {
  return new ImportStager({
    runId: "imp-1-b001",
    projectId: "my-app",
    source: mixpanelStageSource(zone, new MixpanelProjectTimezone(zone)),
    allowedWindow: { earliestDay: "2025-06-21", latestClosedDay: "2026-06-17" },
    filterRange: { fromDay: "2026-06-10", toDay: "2026-06-11" },
    store,
    trackVerifyCounts: true,
  });
}

async function* stream(text: string): AsyncGenerator<Buffer> {
  yield Buffer.from(text);
}

async function stage(events: readonly unknown[], zone?: string) {
  const store = new MemoryStore();
  const stager = stagerFor(store, zone);
  await stager.addStream(stream(ndjson(events)), MIXPANEL_STREAM_OPTIONS);
  const result = await stager.finalize();
  const rows = (table: "events" | "identity_edges") =>
    Object.values(result.manifest.days).flatMap((day) =>
      (day[table] ?? []).flatMap((chunk) =>
        gunzipSync(
          store.objects.get(chunk.key) ??
            store.objects.get(`${result.runId}/${chunk.key}`) ??
            Buffer.alloc(0),
        )
          .toString("utf-8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      ),
    );
  return { store, result, rows };
}

describe("staging Mixpanel events", () => {
  it("writes a Mixpanel manifest with rows on their receive day", async () => {
    const { result, rows } = await stage([
      event("a"),
      event("b", { $mp_api_timestamp_ms: T + 24 * HOUR }),
    ]);
    expect(result.manifest).toMatchObject({ source: "mixpanel", project_id: "my-app" });
    expect(result.days).toEqual(["2026-06-10", "2026-06-11"]);
    expect(rows("events").map((r) => [r.event_id, r.source_protocol, r.received_at])).toEqual([
      ["a", "mixpanel", "2026-06-10T10:00:01.000000Z"],
      ["b", "mixpanel", "2026-06-11T10:00:00.000000Z"],
    ]);
  });

  it("keeps the earliest observed edge per (from, to) and UTC day, and every alias edge", async () => {
    const at = (ms: number) => ({ time: T + ms, $mp_api_timestamp_ms: T + ms });
    const alias = { distinct_id: "user-1", alias: "nick" };
    const { result, rows } = await stage([
      event("late", at(2 * HOUR)),
      event("first", at(0)),
      event("middle", at(HOUR)),
      event("other-device", { ...at(HOUR), $device_id: "device-2" }),
      event("next-day", at(24 * HOUR)),
      event("alias-1", { ...at(0), ...alias }, "$create_alias"),
      event("alias-2", { ...at(HOUR), ...alias }, "$create_alias"),
    ]);
    const edges = rows("identity_edges").map((r) => r.event_id);
    expect(edges.sort()).toEqual(["alias-1", "alias-2", "first", "next-day", "other-device"]);
    expect(result.counts.deduplicatedEdges).toBe(2);
    expect(result.counts.acceptedEvents).toBe(7);
  });

  it("stages the same chunks whatever the export order", async () => {
    const events = Array.from({ length: 20 }, (_, i) => event(`id-${i}`, { time: T + i * 1_000 }));
    // Without `$insert_id` and `time` live ingest would pick a random ID.
    events.push(event("", { $insert_id: undefined, time: undefined }));
    const a = await stage(events);
    const b = await stage([...events].reverse());
    expect(b.result.manifest).toEqual(a.result.manifest);
  });

  describe("repeated rows inside a batch (#265)", () => {
    const at = (ms: number) => ({ time: T + ms, $mp_api_timestamp_ms: T + ms });
    const day10 = [event("a", at(0)), event("b", at(HOUR)), event("c", at(2 * HOUR))];
    const day11 = [event("d", at(24 * HOUR)), event("e", at(25 * HOUR))];
    const alias = event(
      "alias-1",
      { ...at(3 * HOUR), distinct_id: "user-1", alias: "nick" },
      "$create_alias",
    );
    const distinct = [...day10, ...day11, alias];
    /** Like the sample project: a 2-day export sends every event twice, byte for byte. */
    const repeatedExport = (copies: number) =>
      Array.from({ length: copies }, () => distinct).flat();

    async function stageWith(events: readonly unknown[], maxInMemorySortBytes?: number) {
      const store = new MemoryStore();
      const stager = new ImportStager({
        runId: "imp-1-b001",
        projectId: "my-app",
        source: mixpanelStageSource("UTC", new MixpanelProjectTimezone("UTC")),
        allowedWindow: { earliestDay: "2025-06-21", latestClosedDay: "2026-06-17" },
        filterRange: { fromDay: "2026-06-10", toDay: "2026-06-11" },
        store,
        maxChunkRows: 2,
        ...(maxInMemorySortBytes ? { maxInMemorySortBytes } : {}),
        trackVerifyCounts: true,
      });
      await stager.addStream(stream(ndjson(events)), MIXPANEL_STREAM_OPTIONS);
      const result = await stager.finalize();
      const rows = (table: "events" | "identity_edges") =>
        Object.values(result.manifest.days).flatMap((day) =>
          (day[table] ?? []).flatMap((chunk) =>
            gunzipSync(store.objects.get(chunk.key) ?? Buffer.alloc(0))
              .toString("utf-8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as Record<string, unknown>),
          ),
        );
      return { result, rows };
    }

    it("stores each event once across a multi-day batch, with a residual repeat inside one day", async () => {
      // Every event twice (one copy per day of the range), and `a` once more within its own day.
      const input = [...repeatedExport(2), event("a", at(0))];
      for (const budget of [undefined, 256]) {
        const { result, rows } = await stageWith(input, budget);
        const events = rows("events").map((r) => r.event_id);
        expect(events.sort()).toEqual(["a", "alias-1", "b", "c", "d", "e"]);
        expect(rows("identity_edges").map((r) => [r.event_id, r.edge_type])).toEqual(
          expect.arrayContaining([["alias-1", "alias"]]),
        );
        expect(rows("identity_edges").filter((r) => r.event_id === "alias-1")).toHaveLength(1);
        expect(result.counts).toMatchObject({
          totalInputRows: 13,
          acceptedEvents: 6,
          repeatedRows: 7,
        });
        expect(Object.fromEntries(result.expectedDistinctByDayEvent)).toEqual({
          "2026-06-10\0Order Completed": 3,
          "2026-06-10\0$create_alias": 1,
          "2026-06-11\0Order Completed": 2,
        });
        // Raw lines still count as source rows; `--verify` compares the distinct counts.
        expect(Object.fromEntries(result.sourceCountsByDayEvent)).toEqual({
          "2026-06-10\0Order Completed": 7,
          "2026-06-10\0$create_alias": 2,
          "2026-06-11\0Order Completed": 4,
        });
      }
    });

    it("stages the same chunk_ids whatever the number of repeats", async () => {
      const once = await stageWith(distinct);
      expect(once.result.counts.repeatedRows).toBe(0);
      for (const input of [
        repeatedExport(5),
        [...repeatedExport(4), ...day10],
        [...repeatedExport(2)].reverse(),
      ]) {
        const { result } = await stageWith(input, 256);
        expect(result.manifest).toEqual(once.result.manifest);
      }
    });

    it("keeps both rows when one $insert_id carries two different events (spec 6.3)", async () => {
      const { result, rows } = await stageWith([
        event("shared", at(0)),
        event("shared", { ...at(0), amount: 2 }),
        event("shared", at(0)),
      ]);
      expect(rows("events").map((r) => r.event_id)).toEqual(["shared", "shared"]);
      expect(result.counts).toMatchObject({ acceptedEvents: 2, repeatedRows: 1 });
      expect(result.expectedDistinctByDayEvent.get("2026-06-10\0Order Completed")).toBe(1);
    });
  });

  it("counts every loss per reason and leaves out rows of other batches", async () => {
    const noIds = { distinct_id: undefined, $user_id: undefined, $device_id: undefined };
    const { result } = await stage([
      event("ok"),
      event("", { $insert_id: undefined }),
      event("bad", noIds),
      event("never", { time: undefined, $mp_api_timestamp_ms: undefined }),
      event("before", { time: T - 48 * HOUR, $mp_api_timestamp_ms: T - 48 * HOUR }),
    ]);
    expect(result.counts).toMatchObject({
      totalInputRows: 5,
      acceptedEvents: 2,
      notes: { insert_id_missing: 1 },
    });
    expect(result.counts.rejected).toEqual({
      "mixpanel.missing_distinct_id": 1,
      "mixpanel.import_time_unusable": 1,
    });
    expect(Object.values(result.counts.outOfWindow)).toEqual([1]);
    expect(Object.fromEntries(result.explainedLossByDayEvent)).toEqual({
      "2026-06-10\0Order Completed": 1,
    });
    expect(Object.fromEntries(result.sourceCountsByDayEvent)).toEqual({
      "2026-06-10\0Order Completed": 3,
    });
  });

  it.each([
    ["an error object", '{"error":"export failed"}'],
    ["a cut-off line", '{"event":"e","properties":{"distinct_id":"user-9"'],
    ["plain text", "terminated early"],
    ["an array", "[]"],
  ])("fails the attempt as transient on %s, with nothing uploaded", async (_label, line) => {
    const store = new MemoryStore();
    const stager = stagerFor(store);
    const body = `${ndjson([event("a")])}\n${line}\n`;
    const err = await stager.addStream(stream(body), MIXPANEL_STREAM_OPTIONS).catch((e) => e);
    await stager.disposeSpool();
    expect(err).toMatchObject({ name: "MixpanelExportError", kind: "transient" });
    expect(err.message).toContain("line 2");
    expect(err.message).not.toContain("user-9");
    expect(store.puts).toBe(0);
  });

  it("uploads nothing when the export breaks off after good rows", async () => {
    const good = gzipSync(ndjson(Array.from({ length: 500 }, (_, i) => event(`id-${i}`))));
    const { client } = await clientFor((_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" }).end(good.subarray(0, good.length - 4));
    });
    const store = new MemoryStore();
    const stager = stagerFor(store);
    const err = await stager
      .addStream(client.exportEvents("2026-06-04", "2026-06-11"), MIXPANEL_STREAM_OPTIONS)
      .catch((e) => e);
    await stager.disposeSpool();
    expect(err).toMatchObject({ kind: "transient" });
    expect(store.puts).toBe(0);
  });

  it("fails the batch before any upload when the timezone is wrong", async () => {
    // A Seoul project's wall clock read as UTC is 9 hours ahead of the receive stamp.
    const events = Array.from({ length: 10 }, (_, i) =>
      event(`id-${i}`, { time: T + 9 * HOUR, $mp_api_timestamp_ms: T }),
    );
    const store = new MemoryStore();
    const stager = stagerFor(store);
    await stager.addStream(stream(ndjson(events)), MIXPANEL_STREAM_OPTIONS);
    const err = await stager.finalize().catch((e) => e);
    expect(err).toBeInstanceOf(TimezoneMismatchError);
    expect(err).toMatchObject({ rowsAhead: 10, rowsWithBothStamps: 10 });
    expect(err.message).toContain("check --mixpanel-timezone");
    expect(store.puts).toBe(0);

    const { rows } = await stage(events, "Asia/Seoul");
    expect(new Set(rows("events").map((r) => r.occurred_at))).toEqual(
      new Set(["2026-06-10T10:00:00.000000Z"]),
    );
  });
});

describe("Mixpanel import scope", () => {
  const SCOPE: MixpanelImportScope = {
    source: "mixpanel",
    mixpanelRegion: "us",
    mixpanelProjectId: "12345",
    hapsuProjectId: "my-app",
  };
  const PRIVACY = { collectIp: false, collectUserAgent: true, stripUrlQuery: false };
  const RUN = { privacy: PRIVACY, batch_days: 5, last_run_id: "r", updated_at: "2026-06-20" };

  it("keeps every object under its own prefix, with one scope per region and project", () => {
    const keys = [profileKey(SCOPE), verifyDayKey(SCOPE, "2026-06-10"), watermarkKey(SCOPE)];
    for (const key of keys) expect(key).toMatch(/^mixpanel\//);
    const hashes = [
      SCOPE,
      { ...SCOPE, mixpanelRegion: "eu" as const },
      { ...SCOPE, mixpanelProjectId: "12346" },
      { ...SCOPE, hapsuProjectId: "other" },
    ].map(scopeHash);
    expect(new Set(hashes).size).toBe(4);
    expect(newImportRunId(new Date(0), "mixpanel")).not.toBe(newImportRunId(new Date(0)));
  });

  it("filters saved profiles by source", async () => {
    const store = new MemoryStore();
    const posthog = {
      posthogHost: "https://us.posthog.com",
      posthogProjectId: "12345",
      hapsuProjectId: "my-app",
    };
    await writeImportProfile(store, posthog, { ...RUN, export_lookback_days: 1 });
    await writeMixpanelImportProfile(store, SCOPE, { ...RUN, mixpanel_timezone: "Asia/Seoul" });
    expect((await listImportProfiles(store)).map((p) => p.source)).toEqual(["posthog"]);
    expect(await listImportProfiles(store, "mixpanel")).toEqual([
      await readImportProfile(store, SCOPE),
    ]);
    expect(await readImportProfile(store, SCOPE)).toMatchObject({
      source: "mixpanel",
      mixpanel_region: "us",
      mixpanel_project_id: "12345",
      mixpanel_timezone: "Asia/Seoul",
    });
  });

  it("rejects a watermark of an unknown source, and reads one without a source as PostHog", () => {
    const parse = (extra: Record<string, unknown>) =>
      parseWatermark(
        Buffer.from(
          JSON.stringify({
            format: WATERMARK_FORMAT,
            version: WATERMARK_VERSION,
            last_completed_day: "2026-06-11",
            posthog_host: "https://us.posthog.com",
            posthog_project_id: "1",
            project_id: "my-app",
            ...extra,
          }),
        ),
        "mem:w",
      );
    expect(() => parse({ source: "segment" })).toThrow('mem:w: unknown import source "segment"');
    expect(parse({}).source).toBe("posthog");
    expect(parse({ source: "posthog" })).toEqual(parse({}));
  });

  it("advances its own watermark", async () => {
    const store = new MemoryStore();
    const advanced = await advanceWatermark(store, {
      ...SCOPE,
      coveredFromDay: "2026-06-10",
      completedThroughDay: "2026-06-11",
      runId: "r",
      now: new Date("2026-06-20T12:00:00Z"),
    });
    expect(advanced.advanced).toBe(true);
    expect((await readWatermark(store, SCOPE))?.watermark).toMatchObject({
      source: "mixpanel",
      mixpanel_project_id: "12345",
      last_completed_day: "2026-06-11",
    });
    expect(await store.list()).toEqual([watermarkKey(SCOPE)]);
  });
});
