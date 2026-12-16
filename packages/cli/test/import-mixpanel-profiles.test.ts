// spec: 6.9.mixpanel-profiles
/** Fetching, staging and verifying Mixpanel user profiles, through the Workflow's own commands. */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { QueryEngine } from "@hapsu/mcp/src/sql/engine.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  profileDeadline,
  runStageCli,
  type StageCliDeps,
} from "../../../apps/jobs/container/src/stage/cli.ts";
import { FileObjectStore } from "../../../apps/jobs/container/src/stage/file-store.ts";
import {
  MAX_RATE_LIMIT_WAITS,
  type MixpanelImportParams,
  type PreparedProfiles,
  type ProfileFetchProgress,
  parsePreparedBatches,
  parseProfileProgress,
  parseProfileStageReport,
  stageAdvanceProfileMarkerCommand,
  stageAdvanceWatermarkCommand,
  stageBatchCommand,
  stageCleanupRunCommand,
  stageFetchProfilesCommand,
  stagePrepareRunCommand,
  stageProfilesCommand,
  stageVerifyCommand,
  validateImportParams,
} from "../../../apps/jobs/src/import-commands.ts";
import { classify, type JobCommand, type JobReport } from "../../../apps/jobs/src/jobs.ts";
import {
  estimateProfileFetchSeconds,
  MIXPANEL_QUERY_HOSTS,
  MixpanelClient,
  MixpanelExportError,
  PROFILE_REQUEST_INTERVAL_MS,
  type ProfilePage,
  type ProfilePageRequest,
} from "../src/import/mixpanel-client.ts";
import {
  FIRST_PROFILE_PAGE,
  fetchProfilePages,
  MAX_PROFILE_PAGE_RETRIES,
  MAX_PROFILE_PAGES_PER_STEP,
  PROFILE_IDLE_TIMEOUT_MS,
  PROFILE_STAGING_RESERVE_MS,
  PROFILE_STEP_BUDGET_MS,
  type ProfilePosition,
  profilePageRetryWaitMs,
} from "../src/import/mixpanel-profiles.ts";
import {
  planProfiles,
  profileMarkerKey,
  profilePendingKey,
  readProfileBaseline,
  readProfileMarker,
  readProfilePending,
} from "../src/import/profile-state.ts";
import { rawFetch } from "../src/import/raw-http.ts";
import { runLockKey, verifyDayKey } from "../src/import/scope.ts";
import { PROFILE_SNAPSHOT_NOTE } from "../src/import/verify.ts";
import { PROFILE_STEP_ALLOWANCE } from "../src/import/window.ts";

// The rows about what a profile becomes are covered in apps/ingest/test/adapters/mixpanel/stored-profile.test.ts.
// biome-ignore lint/suspicious/noExportsInTest: the row checker reads this literal; no test file imports it
export const COVERED_ROWS = [
  "6.9.mixpanel-profiles#deduplication-incremental-marker-and-rejects",
  "6.9.mixpanel-profiles#verification",
] as const;

const SECRET = "fake-secret-0a1b2c3d";
const PAIR = `importer.abc.mp-service-account:${SECRET}`;
const FORMS = [PAIR, SECRET, Buffer.from(PAIR).toString("base64")];
const OWNER = "wf-mp";
const NOW = "2026-06-20T12:00:00Z";
/** Last closed day at NOW. */
const S = "2026-06-17";
const SCOPE = {
  source: "mixpanel",
  mixpanelRegion: "us",
  mixpanelProjectId: "12345",
  hapsuProjectId: "default",
} as const;

type Json = Record<string, unknown>;

const profile = (id: string | undefined, props: Json = {}) => ({
  $distinct_id: id,
  $properties: { $last_seen: "2026-06-10T10:00:00", plan: "pro", ...props },
});
const many = (n: number) => Array.from({ length: n }, (_, i) => profile(`user-${i}`));

/** Mixpanel's profile API with `pageSize` results per page. `intercept` can answer instead. */
function fakeMixpanel(
  profiles: readonly unknown[],
  options: {
    readonly pageSize?: number;
    readonly intercept?: (form: URLSearchParams, request: number) => Response | Json | undefined;
  } = {},
) {
  const { pageSize = 2, intercept } = options;
  const requests: { url: URL; init: RequestInit; form: URLSearchParams }[] = [];
  let sessions = 0;
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const form = new URLSearchParams(String(init.body ?? ""));
    requests.push({ url: new URL(String(input)), init, form });
    const answer = intercept?.(form, requests.length);
    if (answer instanceof Response) return answer;
    const page = Number(form.get("page") ?? 0);
    if (page === 0) sessions++;
    // As measured live: `page_size` and `total` come with page 0 only.
    return Response.json({
      page,
      ...(page === 0 ? { page_size: pageSize, total: profiles.length } : {}),
      session_id: form.get("session_id") ?? `-session-${sessions}`,
      status: "ok",
      results: profiles.slice(page * pageSize, (page + 1) * pageSize),
      ...answer,
    });
  };
  return {
    fetch: fetchImpl,
    requests,
    forms: () => requests.map((r) => Object.fromEntries(r.form)),
  };
}

const tooMany = (retryAfter?: string) =>
  new Response("slow down", {
    status: 429,
    ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}),
  });

describe("MixpanelClient.fetchProfilePage", () => {
  const client = (fetchImpl: typeof fetch) =>
    new MixpanelClient({
      region: "eu",
      projectId: "12345",
      serviceAccount: PAIR,
      fetch: fetchImpl,
    });
  const failure = async (pending: Promise<unknown>) => {
    const err = await pending.then(
      () => new Error("no failure"),
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(MixpanelExportError);
    for (const form of FORMS) expect(err.message).not.toContain(form);
    return err as MixpanelExportError;
  };

  it("posts a form to the region's query host and continues a session", async () => {
    const api = fakeMixpanel(many(3));
    const first = await client(api.fetch).fetchProfilePage({ page: 0, sinceDay: "2026-06-08" });
    expect(first).toMatchObject({ sessionId: "-session-1", pageSize: 2, total: 3 });
    const second = await client(api.fetch).fetchProfilePage({ page: 1, sessionId: "-session-1" });
    expect(second.profiles).toEqual([profile("user-2")]);

    const { url, init } = api.requests[0] as (typeof api.requests)[number];
    expect(url.href).toBe("https://eu.mixpanel.com/api/query/engage?project_id=12345");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(init.headers).get("authorization")).toMatch(/^Basic /);
    expect(new Headers(init.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(api.forms()).toEqual([
      { where: 'properties["$last_seen"] >= "2026-06-08T00:00:00"' },
      { session_id: "-session-1", page: "1" },
    ]);
    expect(MIXPANEL_QUERY_HOSTS).toEqual({
      us: "mixpanel.com",
      eu: "eu.mixpanel.com",
      in: "in.mixpanel.com",
    });
  });

  it("reads total and page_size from page 0 only, as Mixpanel sends them", async () => {
    // Live answer shape (design §3.8.1): page 1 has neither `total` nor `page_size`.
    const api = fakeMixpanel(many(3));
    const first = await client(api.fetch).fetchProfilePage({ page: 0 });
    expect(first).toMatchObject({ pageSize: 2, total: 3 });
    const later = await client(api.fetch).fetchProfilePage({ page: 1, sessionId: "-session-1" });
    expect(later).toMatchObject({ pageSize: null, total: null, profiles: [profile("user-2")] });
    // Page 0 without either is still refused.
    for (const missing of [{ total: undefined }, { page_size: undefined }]) {
      const refuse = fakeMixpanel(many(3), { intercept: () => missing });
      const err = await failure(client(refuse.fetch).fetchProfilePage({ page: 0 }));
      expect(err.kind).toBe("failed");
    }
  });

  it("sends the form over a real connection and reads a compressed answer", async () => {
    const seen: { method: string | undefined; length: string | undefined; body: string }[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      seen.push({ method: req.method, length: req.headers["content-length"], body });
      const page = { page: 1, page_size: 2, session_id: "s 1", results: [profile("사용자")] };
      res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(JSON.stringify(page)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const overSocket: typeof fetch = (input, init) =>
        rawFetch(String(input).replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${port}`), init);
      const page = await client(overSocket).fetchProfilePage({ page: 1, sessionId: "s 1" });
      expect(page.profiles).toEqual([profile("사용자")]);
      expect(seen).toEqual([{ method: "POST", length: "21", body: "session_id=s+1&page=1" }]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("tells a lost session from a request that cannot work", async () => {
    const at = (page: number, answer: () => Response | Json) =>
      failure(
        client(fakeMixpanel(many(5), { intercept: answer }).fetch).fetchProfilePage({
          page,
          sessionId: page === 0 ? null : "-session-1",
        }),
      );
    for (const [answer, onFirst] of [
      [() => new Response(`bad ${PAIR}`, { status: 400 }), "failed"],
      [() => new Response("gone", { status: 404 }), "failed"],
      [() => ({ results: null }), "failed"],
      [() => ({ page: 7 }), "failed"],
    ] as const) {
      expect((await at(0, answer)).kind).toBe(onFirst);
      expect((await at(1, answer)).kind).toBe("session_lost");
    }
    expect((await at(1, () => ({ session_id: "another" }))).kind).toBe("session_lost");
    expect((await at(0, () => ({ total: undefined }))).kind).toBe("failed");
    for (const page of [0, 1]) {
      expect((await at(page, () => tooMany("5"))).kind).toBe("rate_limited");
      expect((await at(page, () => new Response("", { status: 401 }))).kind).toBe("auth");
      expect((await at(page, () => new Response("", { status: 503 }))).kind).toBe("transient");
      const cut = await at(
        page,
        () => new Response('{"results":[{"$distinct_id":"ada@example.com'),
      );
      expect(cut.kind).toBe("transient");
      expect(cut.message).not.toContain("ada@example.com");
    }
  });

  it("ends a whole request at timeoutMs, even when every chunk meets the idle timeout (#292)", async () => {
    let sent = 0;
    const trickle: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            sent++;
            controller.enqueue(new TextEncoder().encode(sent === 1 ? '{"results":[' : " "));
          },
        }),
      );
    const slow = new MixpanelClient({
      region: "eu",
      projectId: "12345",
      serviceAccount: PAIR,
      fetch: trickle,
      idleTimeoutMs: 100,
    });
    const started = Date.now();
    const err = await failure(slow.fetchProfilePage({ page: 0, timeoutMs: 200 }));
    expect(err.kind).toBe("transient");
    expect(err.message).toMatch(/no complete answer within/);
    expect(Date.now() - started).toBeLessThan(1_000);
    // Each chunk came well inside the idle timeout, so only the request limit ended it.
    expect(sent).toBeGreaterThan(3);
  });

  it("ends a slow error body at timeoutMs and keeps the status outcome (#292)", async () => {
    for (const [status, kind] of [
      [503, "transient"],
      [401, "auth"],
      [403, "auth"],
      [429, "rate_limited"],
    ] as const) {
      const trickle: typeof fetch = async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await new Promise((resolve) => setTimeout(resolve, 20));
              controller.enqueue(new TextEncoder().encode("x "));
            },
          }),
          { status },
        );
      const slow = new MixpanelClient({
        region: "eu",
        projectId: "12345",
        serviceAccount: PAIR,
        fetch: trickle,
        idleTimeoutMs: 100,
      });
      const started = Date.now();
      const err = await failure(
        slow.fetchProfilePage({ page: 1, sessionId: "-s", timeoutMs: 200 }),
      );
      expect(Date.now() - started).toBeLessThan(1_000);
      expect({ status: err.status, kind: err.kind }).toEqual({ status, kind });
    }
  });

  it("counts profiles with one request and estimates the time a full fetch takes", async () => {
    const api = fakeMixpanel(many(5));
    expect(await client(api.fetch).countProfiles()).toEqual({ total: 5, pageSize: 2 });
    expect(api.requests).toHaveLength(1);
    for (const pageSize of [0, -1, Number.NaN]) {
      expect(estimateProfileFetchSeconds(100_000, pageSize)).toBe(
        estimateProfileFetchSeconds(100_000, 1_000),
      );
    }
    expect(estimateProfileFetchSeconds(50_000, 1_000)).toBeLessThan(5 * 60);
    expect(estimateProfileFetchSeconds(100_000, 1_000) / 3_600).toBeCloseTo(1.7, 1);
    expect(estimateProfileFetchSeconds(1_000_000, 1_000) / 3_600).toBeCloseTo(17, 0);
  });
});

describe("fetchProfilePages", () => {
  /** Runs one step against `total` profiles on pages of 10. Sleeping moves the clock. */
  async function step(
    total: number,
    options: {
      readonly from?: Partial<ProfilePosition>;
      readonly respond?: (
        request: number,
        page: number,
      ) => Partial<ProfilePage> | Error | undefined;
      readonly requestMs?: number;
      /** Clock at the start of paging: container startup before the stager ran. */
      readonly startMs?: number;
      readonly deadline?: number;
    } = {},
  ) {
    let clock = options.startMs ?? 0;
    const sleeps: number[] = [];
    const asked: number[] = [];
    let fetched = 0;
    const result = await fetchProfilePages({
      client: {
        fetchProfilePage: async ({ page, timeoutMs }: ProfilePageRequest) => {
          const ms = options.requestMs ?? 1_000;
          asked.push(page);
          // Like the client: the request ends at its limit, however its chunks arrive.
          if (timeoutMs !== undefined && ms > timeoutMs) {
            clock += timeoutMs;
            throw new MixpanelExportError("no complete answer", "transient");
          }
          clock += ms;
          const answer = options.respond?.(asked.length, page);
          if (answer instanceof Error) throw answer;
          return {
            sessionId: "s1",
            pageSize: 10,
            total: page === 0 ? total : null,
            profiles: new Array(Math.max(0, Math.min(10, total - page * 10))).fill({}),
            ...answer,
          };
        },
      },
      from: { ...FIRST_PROFILE_PAGE, ...options.from },
      sinceDay: null,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      onPage: async (profiles) => {
        fetched += profiles.length;
      },
      ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    }).catch((err: unknown) => err as MixpanelExportError);
    return { result, sleeps, asked, fetched, clock };
  }
  const limited = (retryAfterMs?: number) =>
    new MixpanelExportError("HTTP 429", "rate_limited", { retryAfterMs });

  it("reads a small result in one step, without pacing or an extra request", async () => {
    const res = await step(20);
    expect(res).toMatchObject({ asked: [0, 1], sleeps: [], fetched: 20 });
    expect(res.result).toMatchObject({ done: true, position: { fetched: 20, total: 20 } });
    expect((await step(0)).result).toMatchObject({ done: true, position: { fetched: 0 } });
  });

  it("stops after 5 pages and continues from the reported position (#299)", async () => {
    expect(MAX_PROFILE_PAGES_PER_STEP).toBe(5);
    const first = await step(70);
    expect(first.asked).toEqual([0, 1, 2, 3, 4]);
    expect(first.sleeps).toEqual([]);
    const { position, done } = first.result as Exclude<typeof first.result, Error>;
    expect({ position, done }).toEqual({
      position: { page: 5, sessionId: "s1", pageSize: 10, total: 70, fetched: 50 },
      done: false,
    });
    const second = await step(70, { from: position });
    expect(second.asked).toEqual([5, 6]);
    expect(second.result).toMatchObject({ done: true, position: { fetched: 70 } });
  });

  it("paces more than 50 pages, and a paced step takes about 5 minutes (#299)", async () => {
    const at = { page: 25, sessionId: "s1", pageSize: 10, total: 510, fetched: 250 };
    const paced = await step(510, { from: at });
    // The first page of a later step waits too, so a step boundary never shortens the gap.
    expect(paced.sleeps).toEqual(Array(MAX_PROFILE_PAGES_PER_STEP).fill(61_000));
    expect(paced.result).toMatchObject({ done: false, position: { page: 30 } });
    // 5 x (61 s + 1 s): one call to the container lasts about 5 minutes, not 26.
    expect(paced.clock).toBe(5 * 62_000);
    // The first page tells how many there are, so pacing starts with the second.
    expect((await step(510)).sleeps).toHaveLength(MAX_PROFILE_PAGES_PER_STEP - 1);
    expect((await step(500)).sleeps).toEqual([]);

    // Even with every page at the 2-minute request limit, a paced step ends far inside the budget.
    const slow = await step(510, { from: at, requestMs: PROFILE_IDLE_TIMEOUT_MS });
    expect(slow.asked).toHaveLength(MAX_PROFILE_PAGES_PER_STEP);
    expect(slow.clock).toBe(5 * (61_000 + PROFILE_IDLE_TIMEOUT_MS));
    expect(slow.clock).toBeLessThan(16 * 60_000);
    expect(PROFILE_STEP_BUDGET_MS + PROFILE_IDLE_TIMEOUT_MS).toBeLessThan(29.5 * 60_000);
  });

  it("keeps one request per 61 seconds across consecutive steps (#299)", async () => {
    // Several steps on one clock, as when the Workflow runs them back to back with no gap.
    let clock = 0;
    const requests: number[] = [];
    let from: ProfilePosition = {
      page: 0,
      sessionId: null,
      pageSize: null,
      total: null,
      fetched: 0,
    };
    for (let steps = 0; steps < 50; steps++) {
      const result = await fetchProfilePages({
        client: {
          fetchProfilePage: async ({ page }: ProfilePageRequest) => {
            requests.push(clock);
            clock += 500;
            return {
              sessionId: "s1",
              pageSize: 10,
              total: page === 0 ? 1_200 : null,
              profiles: new Array(10).fill({}),
            };
          },
        },
        from,
        sinceDay: null,
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
        onPage: async () => {},
      });
      from = result.position;
      if (result.done) break;
    }
    expect(requests).toHaveLength(120);
    const gaps = requests.slice(1).map((at, i) => at - (requests[i] as number));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(PROFILE_REQUEST_INTERVAL_MS);
    // Hapsu's pacing policy: fewer than 60 requests an hour (Mixpanel's Query API allows 200).
    const perHour = requests.filter((at) => at < 3_600_000).length;
    expect(perHour).toBeLessThan(60);
  });

  it("stops a step whose pages are slow at the paging budget", async () => {
    // Unpaced (25 pages in all): 420 s a page, so the fourth page ends past the budget.
    const slow = await step(250, { requestMs: 420_000 });
    expect(slow.sleeps).toEqual([]);
    expect(slow.asked).toEqual([0, 1, 2, 3]);
    expect(slow.clock).toBeLessThanOrEqual(PROFILE_STEP_BUDGET_MS + 420_000);
    expect(slow.result).toMatchObject({ done: false, position: { page: 4 } });
  });

  it("waits out a 429 on the same session, three times at most", async () => {
    const brief = await step(30, { respond: (n) => (n === 2 || n === 3 ? limited() : undefined) });
    expect(brief).toMatchObject({ asked: [0, 1, 1, 1, 2], sleeps: [60_000, 60_000], fetched: 30 });
    expect(brief.result).toMatchObject({ done: true });

    const long = await step(30, { respond: (n) => (n > 1 ? limited(1) : undefined) });
    expect(long.sleeps).toEqual([60_000, 60_000, 60_000]);
    expect(long.result).toMatchObject({
      done: false,
      rateLimited: { kind: "rate_limited" },
      position: { page: 1, sessionId: "s1", fetched: 10 },
    });
    // Waiting a minute is pointless when Mixpanel asks for more.
    const asked = await step(30, { respond: () => limited(600_000) });
    expect(asked).toMatchObject({ sleeps: [], asked: [0] });
    expect(asked.result).toMatchObject({ rateLimited: {}, position: FIRST_PROFILE_PAGE });
  });

  it("treats a page that ends early as a lost session", async () => {
    const short = await step(30, {
      respond: (n) => (n === 2 ? { profiles: [{}, {}] } : undefined),
    });
    expect(short.result).toMatchObject({
      kind: "session_lost",
      message: expect.stringMatching(/12 of 30/),
    });
    const empty = await step(30, { respond: (n) => (n === 3 ? { profiles: [] } : undefined) });
    expect(empty.result).toMatchObject({ kind: "session_lost" });
  });

  it("asks a page that failed transiently again, after one interval and then two (#292)", async () => {
    const outage = new MixpanelExportError("HTTP 503", "transient");
    const once = await step(30, { respond: (n) => (n === 3 ? outage : undefined) });
    expect(once).toMatchObject({ asked: [0, 1, 2, 2], sleeps: [61_000], fetched: 30 });
    expect(once.result).toMatchObject({ done: true, position: { fetched: 30 } });

    const twice = await step(30, { respond: (n) => (n === 2 || n === 3 ? outage : undefined) });
    expect(twice).toMatchObject({ asked: [0, 1, 1, 1, 2], sleeps: [61_000, 122_000] });
    expect(twice.result).toMatchObject({ done: true });
    expect([1, 2].map(profilePageRetryWaitMs)).toEqual([
      PROFILE_REQUEST_INTERVAL_MS,
      2 * PROFILE_REQUEST_INTERVAL_MS,
    ]);

    // The count starts again after a page that worked.
    const apart = await step(40, {
      respond: (n) => (n === 2 || n === 3 || n === 5 || n === 6 ? outage : undefined),
    });
    expect(apart).toMatchObject({ asked: [0, 1, 1, 1, 2, 2, 2, 3], fetched: 40 });
    expect(apart.result).toMatchObject({ done: true });
  });

  it("keeps the pages before a page that keeps failing, and fails when it has none", async () => {
    const outage = new MixpanelExportError("HTTP 503", "transient");
    const later = await step(30, { respond: (n) => (n >= 3 ? outage : undefined) });
    expect(later.asked).toEqual([0, 1, 2, 2, 2]);
    expect(later.sleeps).toHaveLength(MAX_PROFILE_PAGE_RETRIES);
    expect(later.result).toMatchObject({ done: false, position: { page: 2, fetched: 20 } });
    const none = await step(30, { respond: () => outage });
    expect(none.asked).toEqual([0, 0, 0]);
    expect(none.result).toBe(outage);
    // A retry that would end past the step's time is not started.
    const late = await step(30, {
      from: { page: 1, sessionId: "s1", pageSize: 10, total: 30, fetched: 10 },
      requestMs: PROFILE_STEP_BUDGET_MS - 30_000,
      respond: (n) => (n === 2 ? outage : undefined),
    });
    expect(late).toMatchObject({ asked: [1, 2], sleeps: [] });
    expect(late.result).toMatchObject({ done: false, position: { page: 2 } });
  });

  describe("the attempt deadline (#292)", () => {
    // The container kills the job 30 s before the 30-minute step timeout, counted from the start
    // of the attempt; the stager keeps the staging reserve free before that.
    const DEADLINE = 30 * 60_000 - 30_000 - PROFILE_STAGING_RESERVE_MS;
    const at100 = { page: 100, sessionId: "s1", pageSize: 10, total: 1_860, fetched: 1_000 };
    const outage = new MixpanelExportError("HTTP 503", "transient");

    it("keeps the pages of a slow start when a late page fails, instead of retrying past the deadline", async () => {
      // 90 s of startup and pages of 5 minutes each (61 s pacing + 300 s request): after page
      // 103 fails at 1,534 s, a retry (61 s + 2 min) no longer fits before the deadline.
      const slow = { from: at100, startMs: 90_000, deadline: DEADLINE, requestMs: 300_000 };
      const res = await step(1_860, { ...slow, respond: (n) => (n === 4 ? outage : undefined) });
      expect(res.asked).toEqual([100, 101, 102, 103]);
      expect(res.result).toMatchObject({ done: false, position: { page: 103, fetched: 1_030 } });
      expect(res.fetched).toBe(30);
      expect(res.clock).toBeLessThanOrEqual(DEADLINE);
      // A failure one page earlier still has time for one retry, and nothing starts after it.
      const earlier = await step(1_860, {
        ...slow,
        respond: (n) => (n === 3 ? outage : undefined),
      });
      expect(earlier.asked).toEqual([100, 101, 102, 102]);
      expect(earlier.result).toMatchObject({
        done: false,
        position: { page: 103, fetched: 1_030 },
      });
      expect(earlier.clock).toBeLessThanOrEqual(DEADLINE);
    });

    it("starts a retry only when its wait and a whole request still fit", async () => {
      const from = { page: 1, sessionId: "s1", pageSize: 10, total: 30, fetched: 10 };
      const fits = 61_000 + PROFILE_IDLE_TIMEOUT_MS;
      // The page fails with exactly enough time for one retry left, then too little.
      for (const [spare, retried] of [
        [fits, true],
        [fits - 1, false],
      ] as const) {
        const res = await step(30, {
          from,
          deadline: 1_000 + spare,
          respond: (n) => (n === 1 ? outage : undefined),
        });
        expect(res.asked.slice(0, 2)).toEqual(retried ? [1, 1] : [1]);
        expect(res.clock).toBeLessThanOrEqual(1_000 + spare);
      }
    });

    it("cuts a slow request at the deadline and keeps the pages read before it", async () => {
      const from = { page: 1, sessionId: "s1", pageSize: 10, total: 40, fetched: 10 };
      // Page 1 ends at 130 s; page 2 starts with exactly one request's time left and is cut.
      const res = await step(40, { from, requestMs: 130_000, deadline: 250_000 });
      expect(res.asked).toEqual([1, 2]);
      expect(res.result).toMatchObject({ done: false, position: { page: 2, fetched: 20 } });
      expect(res.clock).toBe(250_000);
      // A step that has no page yet fails as transient, which the Workflow retries.
      const none = await step(40, { from, requestMs: 130_000, deadline: 50_000 });
      expect(none.result).toMatchObject({ kind: "transient" });
      expect(none.clock).toBe(50_000);
    });

    it("fails a paced step as transient when not even its first page fits", async () => {
      // Too little left for the pacing wait and one request: no progress, so no partial result,
      // which the Workflow would refuse to retry.
      const res = await step(1_860, {
        from: at100,
        deadline: 61_000 + PROFILE_IDLE_TIMEOUT_MS - 1,
      });
      expect(res.asked).toEqual([]);
      expect(res.sleeps).toEqual([]);
      expect(res.result).toMatchObject({ kind: "transient" });
      // With exactly enough time, it reads the page.
      const ok = await step(1_860, { from: at100, deadline: 61_000 + PROFILE_IDLE_TIMEOUT_MS });
      expect(ok.asked).toEqual([100]);
    });

    it("comes from what the container says is left of the attempt", () => {
      expect(profileDeadline({ HAPSU_JOB_TIME_LEFT_MS: "1740000" }, 5_000)).toEqual({
        deadline: 5_000 + 1_740_000 - PROFILE_STAGING_RESERVE_MS,
      });
      for (const env of [
        {},
        { HAPSU_JOB_TIME_LEFT_MS: "soon" },
        { HAPSU_JOB_TIME_LEFT_MS: "-1" },
      ]) {
        expect(profileDeadline(env, 5_000)).toEqual({});
      }
    });
  });

  it("starts a retry only when its wait and a whole request fit the paging budget", async () => {
    const outage = new MixpanelExportError("HTTP 503", "transient");
    const from = { page: 1, sessionId: "s1", pageSize: 10, total: 30, fetched: 10 };
    // First retry: the failure ends at R; R + 61 s + 2 min must fit the 27 minutes.
    const first = PROFILE_STEP_BUDGET_MS - 61_000 - PROFILE_IDLE_TIMEOUT_MS;
    for (const [requestMs, asked] of [
      [first, [1, 1]],
      [first + 1, [1]],
    ] as const) {
      const res = await step(30, {
        from,
        requestMs,
        respond: (n) => (n === 1 ? outage : undefined),
      });
      expect(res.asked.slice(0, 2)).toEqual(asked);
    }
    // Second retry: two failures end at 2R + 61 s; that + 122 s + 2 min must fit.
    const second = (PROFILE_STEP_BUDGET_MS - 61_000 - 122_000 - PROFILE_IDLE_TIMEOUT_MS) / 2;
    for (const [requestMs, asked] of [
      [second, [1, 1, 1]],
      [second + 1, [1, 1]],
    ] as const) {
      const res = await step(30, {
        from,
        requestMs,
        respond: (n) => (n <= 2 ? outage : undefined),
      });
      expect(res.asked.slice(0, 3)).toEqual(asked);
    }
  });

  it("does not retry 401, 403 or other failures as transient", async () => {
    for (const kind of ["auth", "failed", "unreachable"] as const) {
      const error = new MixpanelExportError(`simulated ${kind}`, kind);
      const res = await step(30, { respond: (n) => (n === 2 ? error : undefined) });
      expect(res).toMatchObject({ asked: [0, 1], sleeps: [] });
      expect(res.result).toBe(error);
    }
  });
});

it("plans which profiles a run fetches", () => {
  const marker = { snapshot_day: "2026-06-10" };
  const all = { sinceDay: null };
  const recent = { sinceDay: "2026-06-08" };
  const plan = (input: Partial<Parameters<typeof planProfiles>[0]>) =>
    planProfiles({ marker, pending: null, hasEventDays: true, everything: false, ...input });
  expect(plan({ marker: null })).toEqual(all);
  expect(plan({ marker: null, hasEventDays: false })).toEqual(all);
  expect(plan({ everything: true })).toEqual(all);
  expect(plan({})).toEqual(recent);
  expect(plan({ hasEventDays: false })).toBeNull();
  expect(plan({ hasEventDays: false, pending: { full: false } })).toEqual(recent);
  expect(plan({ hasEventDays: false, pending: { full: true } })).toEqual(all);
});

/** The container's clock. */
let clock: string;
let baseDir: string;
let root: FileObjectStore;
beforeEach(async () => {
  clock = NOW;
  baseDir = await mkdtemp(join(tmpdir(), "hapsu-mp-profiles-"));
  root = new FileObjectStore(baseDir);
});
afterEach(async () => {
  await rm(baseDir, { recursive: true, force: true });
});
const staging = () => new FileObjectStore(join(baseDir, "staging"));

async function run(command: Pick<JobCommand, "job" | "args">, deps: StageCliDeps = {}) {
  let out = "";
  const code = await runStageCli(
    [command.job, ...command.args],
    { HAPSU_IMPORT_BASE_DIR: baseDir, MIXPANEL_SERVICE_ACCOUNT: PAIR },
    {
      sleep: async () => {},
      now: () => new Date(clock),
      fetch: async () => {
        throw new Error("unexpected request");
      },
      ...deps,
      stdout: (text) => {
        out += text;
      },
    },
  );
  for (const form of FORMS) expect(out).not.toContain(form);
  const outcome = classify({
    exitCode: code,
    stdout: out,
    stderrTail: "",
    durationMs: 1,
    timedOut: false,
    reusedContainer: true,
  });
  return { code, kind: outcome.kind, json: JSON.parse(out) as JobReport };
}

const validated = (extra: Partial<MixpanelImportParams> = {}) =>
  validateImportParams(
    {
      source: "mixpanel",
      runId: "mp-1",
      mixpanelRegion: "us",
      mixpanelProjectId: "12345",
      projectId: "default",
      now: NOW,
      ...extra,
    },
    new Date(NOW),
  );

/** Starts a run and returns what the Workflow reads from the report. */
async function prepare(extra: Partial<MixpanelImportParams> = {}) {
  const params = validated(extra);
  const { json } = await run(stagePrepareRunCommand(params, OWNER));
  expect(json).toMatchObject({ ok: true });
  const { profiles, ...prepared } = parsePreparedBatches(json);
  return { params, prepared, profiles };
}
/** Same, for a run that imports profiles. */
async function prepareProfiles(extra: Partial<MixpanelImportParams> = {}) {
  const { profiles, ...rest } = await prepare(extra);
  if (!profiles) throw new Error("the run has no profile phase");
  return { ...rest, profiles };
}

/** Pretends the events through `day` are loaded. */
async function eventsThrough(params: ReturnType<typeof validated>, day: string) {
  const res = await run(stageAdvanceWatermarkCommand(params, "2026-06-10", day, OWNER));
  expect(res.json).toMatchObject({ ok: true });
}
const cleanUp = (runId = "mp-1") =>
  run(stageCleanupRunCommand(runId, OWNER, { source: "mixpanel" }));

const fetchStep = (
  params: ReturnType<typeof validated>,
  profiles: PreparedProfiles,
  from: ProfileFetchProgress | null,
  api: { readonly fetch: typeof fetch },
) => run(stageFetchProfilesCommand(params, profiles, from, OWNER), { fetch: api.fetch });

async function fetchAndStage(
  params: ReturnType<typeof validated>,
  profiles: PreparedProfiles,
  api: { readonly fetch: typeof fetch },
) {
  const fetched = await fetchStep(params, profiles, null, api);
  expect(fetched.json).toMatchObject({ ok: true, status: "complete" });
  const progress = parseProfileProgress(fetched.json) as ProfileFetchProgress;
  return run(stageProfilesCommand(params, profiles, progress.fetched, OWNER));
}

async function stagedRows(profiles: PreparedProfiles): Promise<Json[]> {
  const rows: Json[] = [];
  for (const key of await staging().list(`${profiles.batchRunId}/`)) {
    if (!key.includes("/chunks/")) continue;
    const object = await staging().get(key);
    const lines = gunzipSync(object?.data ?? Buffer.alloc(0))
      .toString("utf-8")
      .trim()
      .split("\n");
    rows.push(...lines.map((line) => JSON.parse(line) as Json));
  }
  return rows;
}

/**
 * Answers the event count, profile count and copies queries, and records them. A copies row
 * `[day, physical, distinct]` is returned only when the query's `__ingest_ts` range covers its day.
 */
function engineWith(events: unknown[][], profiles: unknown[][], copies: unknown[][] = []) {
  const queries: string[] = [];
  const engine: QueryEngine = {
    explain: async () => ({ ok: true, value: { estimatedBytes: 0, plan: {}, elapsedMs: 1 } }),
    query: async (sql) => {
      queries.push(sql);
      const forProfiles = sql.includes("AS profiles");
      const forCopies = sql.includes("physical_rows");
      const names = forCopies
        ? ["day", "physical_rows", "distinct_ids"]
        : forProfiles
          ? ["day", "profiles"]
          : ["day", "event_name", "events"];
      return {
        ok: true,
        value: {
          columns: names.map((name) => ({ name, type: "VARCHAR" })),
          rows: forCopies
            ? copies.filter((row) => coversDay(sql, String(row[0])))
            : forProfiles
              ? profiles
              : events,
          metrics: { bytesScanned: 0, filesScanned: 0, storageRequests: 0, cacheHits: 0 },
          elapsedMs: 1,
        },
      };
    },
  };
  return { createQueryEngine: () => engine, queries };
}

function coversDay(sql: string, day: string): boolean {
  const from = sql.match(/__ingest_ts >= TIMESTAMP '(\d{4}-\d{2}-\d{2})/)?.[1];
  const before = sql.match(/__ingest_ts < TIMESTAMP '(\d{4}-\d{2}-\d{2})/)?.[1];
  return from !== undefined && before !== undefined && from <= day && day < before;
}

const ROW_TESTS: Record<(typeof COVERED_ROWS)[number], () => Promise<void>> = {
  "6.9.mixpanel-profiles#deduplication-incremental-marker-and-rejects": async () => {
    // First run: everything. Repeats collapse to the latest version; the rest is counted.
    const first = await prepareProfiles({ fromDay: "2026-06-10" });
    expect(first.profiles).toEqual({
      index: 3,
      batchRunId: "mp-1-b003",
      snapshotDay: S,
      sinceDay: null,
    });
    // Recorded as owed before the first request.
    expect(await readProfilePending(root, SCOPE)).toMatchObject({ full: true, snapshot_day: S });
    const api = fakeMixpanel([
      profile("user-1", { plan: "old", $last_seen: "2026-06-09T00:00:00" }),
      profile("user-2"),
      profile("user-1", { plan: "new", $last_seen: "2026-06-11T00:00:00" }),
      profile(undefined),
      profile("user-3", { bio: "x".repeat(300 * 1024) }),
      { $distinct_id: "user-4", $properties: {} },
      profile("user-1", { plan: "older", $last_seen: "2026-06-08T00:00:00" }),
    ]);
    const staged = await fetchAndStage(first.params, first.profiles, api);
    expect(staged.json).toMatchObject({
      ok: true,
      status: "staged",
      total_input_rows: 7,
      accepted_events: 2,
      rejected: { "mixpanel.missing_distinct_id": 1 },
      discarded: { "mixpanel.empty_profile": 1 },
      duplicate_profiles: 2,
    });
    const counts = parseProfileStageReport({ report: staged.json, reportTruncated: false });
    expect(Object.values(counts.rejected).reduce((a, b) => a + b, 0)).toBe(2);
    const rows = await stagedRows(first.profiles);
    expect(rows.map((r) => [r.distinct_id, (JSON.parse(String(r.traits)) as Json).plan])).toEqual([
      ["user-1", "new"],
      ["user-2", "pro"],
    ]);
    await run(stageAdvanceProfileMarkerCommand(first.params, first.profiles, OWNER));
    expect(await readProfileMarker(root, SCOPE)).toMatchObject({ snapshot_day: S });
    expect(await readProfilePending(root, SCOPE)).toBeNull();
    await eventsThrough(first.params, S);
    await cleanUp();

    // Nothing new: no profiles either, and no lock.
    const idle = await prepare({ runId: "mp-2" });
    expect(idle).toMatchObject({ prepared: { status: "up_to_date" }, profiles: undefined });
    expect(await root.get(runLockKey())).toBeNull();

    // New days: only profiles seen since 2 days before the last snapshot.
    clock = "2026-06-25T12:00:00Z";
    const later = { now: clock };
    const second = await prepareProfiles({ runId: "mp-3", ...later });
    expect(second.profiles).toMatchObject({ snapshotDay: "2026-06-22", sinceDay: "2026-06-15" });
    const filtered = fakeMixpanel(many(1));
    await fetchStep(second.params, second.profiles, null, filtered);
    expect(filtered.forms()[0]?.where).toBe('properties["$last_seen"] >= "2026-06-15T00:00:00"');
    await run(stageAdvanceProfileMarkerCommand(second.params, second.profiles, OWNER));
    await cleanUp("mp-3");

    // Asked for explicitly, or without a marker: everything again.
    for (const extra of [{ fromDay: "2026-06-12" }, { noWatermark: true }]) {
      const again = await prepareProfiles({ runId: "mp-4", ...later, ...extra });
      expect(again.profiles.sinceDay).toBeNull();
      await run(stageAdvanceProfileMarkerCommand(again.params, again.profiles, OWNER));
      await cleanUp("mp-4");
    }
    await root.delete(profileMarkerKey(SCOPE));
    expect((await prepareProfiles({ runId: "mp-5", ...later })).profiles.sinceDay).toBeNull();
  },

  "6.9.mixpanel-profiles#verification": async () => {
    const { params, profiles } = await prepareProfiles({ fromDay: S });
    // One event, and the event baseline of the same day.
    const at = Date.parse(`${S}T10:00:00Z`);
    const event = JSON.stringify({
      event: "Order",
      properties: { time: at, distinct_id: "u", $insert_id: "e1", $mp_api_timestamp_ms: at },
    });
    const stage = stageBatchCommand(
      params,
      { batchRunId: "mp-1-b001", fromDay: S, toDay: S },
      [],
      OWNER,
    );
    expect((await run(stage, { fetch: async () => new Response(event) })).json).toMatchObject({
      ok: true,
      accepted_events: 1,
    });
    await fetchAndStage(params, profiles, fakeMixpanel(many(3)));
    expect(await readProfileBaseline(root, SCOPE, S)).toMatchObject({
      day: S,
      expected_distinct: { $identify: 3 },
    });
    const eventBaseline = await root.get(verifyDayKey(SCOPE, S));
    expect(eventBaseline?.data.toString()).not.toContain("$identify");

    const verify = async (events: unknown[][], counted: unknown[][]) => {
      const engine = engineWith(events, counted);
      const command = stageVerifyCommand({ ...params, action: "verify" }, OWNER);
      return { ...(await run(command, engine)), queries: engine.queries };
    };
    // Live `$identify` rows of day S neither fail the events nor stand in for missing profiles.
    const live = [
      [S, "Order", 1],
      [S, "$identify", 40],
    ];
    const good = await verify(live, [[S, 3]]);
    expect(good.json).toMatchObject({
      ok: true,
      status: "verified",
      total_hapsu_events: 1,
      profiles: { ok: true, total_expected: 3, total_hapsu: 3, note: PROFILE_SNAPSHOT_NOTE },
    });
    const sql = good.queries.find((q) => q.includes("AS profiles")) ?? "";
    expect(sql).toContain("COUNT(DISTINCT event_id)");
    expect(sql).toContain("source_protocol = 'mixpanel'");
    expect(sql).toContain("event_name = '$identify'");
    expect(sql).toContain(`__ingest_ts IN (TIMESTAMP '${S} 00:00:00')`);
    // Both bounds, so that only these partitions are read.
    expect(sql).toContain(`__ingest_ts >= TIMESTAMP '${S} 00:00:00'`);
    expect(sql).toContain(`__ingest_ts <= TIMESTAMP '${S} 00:00:00'`);

    expect((await verify(live, [[S, 2]])).json).toMatchObject({
      ok: false,
      error_code: "verify_failed",
      profiles: { ok: false, missing_sample: [{ day: S, expected: 3, hapsuCount: 2 }] },
    });
    expect((await verify(live, [])).json).toMatchObject({ ok: false });
    expect((await verify(live, [[S, 5]])).json).toMatchObject({
      ok: true,
      profiles: { surplus_count: 1 },
    });
  },
};

describe("Mixpanel profiles through the Workflow's own commands", () => {
  it.each(COVERED_ROWS)("%s", async (id) => {
    expect(ROW_TESTS[id]).toBeTypeOf("function");
    await ROW_TESTS[id]();
  });

  it("verifies a snapshot newer than the event watermark by default", async () => {
    const { params, profiles } = await prepareProfiles({ fromDay: "2026-06-10" });
    // Events stop on 2026-06-11: later days have no baseline and never moved the watermark.
    const batch = { batchRunId: "mp-1-b001", fromDay: "2026-06-10", toDay: "2026-06-11" };
    await run(stageBatchCommand(params, batch, [], OWNER), {
      fetch: async () => new Response("", { headers: { "content-length": "0" } }),
    });
    await eventsThrough(params, "2026-06-11");
    await fetchAndStage(params, profiles, fakeMixpanel(many(3)));

    const verify = (
      extra: Partial<MixpanelImportParams>,
      loaded: number,
      copies: unknown[][] = [],
    ) =>
      run(
        stageVerifyCommand(validated({ action: "verify", ...extra }), OWNER),
        engineWith([], [[S, loaded]], copies),
      );
    const events = { from_day: "2026-06-10", to_day: "2026-06-11" };
    expect((await verify({}, 3)).json).toMatchObject({
      ok: true,
      ...events,
      profiles: { days_checked: 1, latest_day: S, total_expected: 3 },
    });
    expect((await verify({}, 2)).json).toMatchObject({ ok: false, error_code: "verify_failed" });
    // A range the operator asked for stays as asked.
    const asked = await verify({ toDay: "2026-06-11" }, 0);
    expect(asked.json).toMatchObject({ ok: true, ...events });
    expect(asked.json).not.toHaveProperty("profiles");
    // An imported profile ID stored twice on the snapshot day fails the default run (#306), which
    // checks that day for copies too; an explicit end before the snapshot leaves it out.
    const twice = [[S, 4, 3]];
    expect((await verify({}, 3, twice)).json).toMatchObject({
      ok: false,
      error_code: "verify_failed",
      copies_count: 1,
      copies_sample: [{ day: S, physical: 4, distinct: 3 }],
      profiles: { ok: true, latest_day: S },
    });
    expect((await verify({ toDay: "2026-06-11" }, 0, twice)).json).toMatchObject({
      ok: true,
      copies_count: 0,
    });
  });

  it("stores finished rows only, and continues with a session ID that starts with a dash", async () => {
    const { params, profiles } = await prepareProfiles({ fromDay: S });
    const secretProps = { $ip: "203.0.113.7", $ios_devices: ["apns-token"] };
    const api = fakeMixpanel(
      Array.from({ length: 14 }, (_, i) => profile(`user-${i}`, secretProps)),
    );
    const first = await fetchStep(params, profiles, null, api);
    expect(first.json).toMatchObject({
      status: "partial",
      next_page: 5,
      session_id: "-session-1",
      fetched: 10,
      total: 14,
    });
    const second = await fetchStep(params, profiles, parseProfileProgress(first.json), api);
    expect(second.json).toMatchObject({ status: "complete", next_page: 7, fetched: 14 });

    const files = await staging().list("mp-1-b002/profiles/");
    expect(files).toEqual([
      "mp-1-b002/profiles/p000000.jsonl.gz",
      "mp-1-b002/profiles/p000005.jsonl.gz",
    ]);
    for (const key of files) {
      const text = gunzipSync((await staging().get(key))?.data ?? Buffer.alloc(0)).toString();
      expect(text).toContain('"event_kind":"identify"');
      expect(text).not.toMatch(/203\.0\.113|apns-token|\$properties/);
    }
    expect((await run(stageProfilesCommand(params, profiles, 14, OWNER))).json).toMatchObject({
      status: "staged",
      accepted_events: 14,
    });
    await cleanUp();
    expect(await staging().list("")).toEqual([]);
  });

  it("stages the same chunks whatever the page order", async () => {
    const keys: string[][] = [];
    for (const profiles of [many(9), many(9).reverse()]) {
      const prepared = await prepareProfiles({ fromDay: S });
      await fetchAndStage(prepared.params, prepared.profiles, fakeMixpanel(profiles));
      const all = await staging().list("mp-1-b002/");
      keys.push(all.filter((key) => key.includes("/chunks/")));
      await cleanUp();
    }
    expect(keys[0]).toHaveLength(1);
    expect(keys[1]).toEqual(keys[0]);
  });

  it("asks for a restart on an expired session, and the restart replaces the old pages", async () => {
    const { params, profiles } = await prepareProfiles({ fromDay: S });
    let expired = true;
    const api = fakeMixpanel(many(60), {
      intercept: (form) =>
        expired && form.get("page") === "5" ? new Response("expired", { status: 400 }) : undefined,
    });
    const position = parseProfileProgress((await fetchStep(params, profiles, null, api)).json);
    const lost = await fetchStep(params, profiles, position, api);
    expect(lost).toMatchObject({ kind: "terminal", json: { error_code: "profiles_restart" } });

    expired = false;
    const smaller = fakeMixpanel(many(3));
    const staged = await fetchAndStage(params, profiles, smaller);
    expect(staged.json).toMatchObject({ ok: true, total_input_rows: 3, accepted_events: 3 });
  });

  it("reports a 429 with the pages it has, and continues the same session later", async () => {
    const { params, profiles } = await prepareProfiles({ fromDay: S });
    let limited = true;
    const api = fakeMixpanel(many(6), {
      intercept: (form) => (limited && form.get("page") === "1" ? tooMany("1800") : undefined),
    });
    const stopped = await fetchStep(params, profiles, null, api);
    expect(stopped.json).toMatchObject({
      ok: false,
      error_code: "rate_limited",
      retry_after_seconds: 1_800,
      next_page: 1,
      fetched: 2,
    });
    limited = false;
    const rest = await fetchStep(params, profiles, parseProfileProgress(stopped.json), api);
    expect(rest.json).toMatchObject({ status: "complete", fetched: 6 });
    expect(new Set(api.forms().map((f) => f.session_id))).toEqual(
      new Set([undefined, "-session-1"]),
    );
    expect((await run(stageProfilesCommand(params, profiles, 6, OWNER))).json).toMatchObject({
      accepted_events: 6,
    });
  });

  describe("a page file written by an orphaned attempt (#299)", () => {
    // 30 profiles on pages of 2: 15 pages, read 5 per step.
    const all = () => many(30);
    const progress = (res: Awaited<ReturnType<typeof fetchStep>>) =>
      parseProfileProgress(res.json) as ProfileFetchProgress;

    it("replaces the retry's file, or is replaced by it, under the same key", async () => {
      const { params, profiles } = await prepareProfiles({ fromDay: S });
      const api = fakeMixpanel(all());
      const at5 = progress(await fetchStep(params, profiles, null, api));
      // The retry of the step at page 5 and its orphaned attempt both read pages 5 to 9. The
      // orphan writes last here; the other order is the plain retry.
      const retry = await fetchStep(params, profiles, at5, api);
      const orphan = await fetchStep(params, profiles, at5, api);
      expect(orphan.json).toEqual(retry.json);
      const done = await fetchStep(params, profiles, progress(retry), api);
      expect(done.json).toMatchObject({ status: "complete", fetched: 30 });
      expect(await staging().list(`${profiles.batchRunId}/profiles/`)).toEqual([
        `${profiles.batchRunId}/profiles/p000000.jsonl.gz`,
        `${profiles.batchRunId}/profiles/p000005.jsonl.gz`,
        `${profiles.batchRunId}/profiles/p000010.jsonl.gz`,
      ]);
      const staged = await run(stageProfilesCommand(params, profiles, 30, OWNER));
      expect(staged.json).toMatchObject({
        ok: true,
        total_input_rows: 30,
        accepted_events: 30,
        duplicate_profiles: 0,
      });
      expect(new Set((await stagedRows(profiles)).map((r) => r.distinct_id)).size).toBe(30);
    });

    it("stops the snapshot instead of storing pages twice when it overlaps the next file", async () => {
      const { params, profiles } = await prepareProfiles({ fromDay: S });
      const api = fakeMixpanel(all());
      const at5 = progress(await fetchStep(params, profiles, null, api));
      // The recorded attempt at page 5 stops after one page on a 429: its file holds page 5 only,
      // and the next step writes pages 6 to 10 under p000006.
      let limited = true;
      const slowed = fakeMixpanel(all(), {
        intercept: (form) => (limited && form.get("page") === "6" ? tooMany("1800") : undefined),
      });
      const short = await fetchStep(params, profiles, at5, slowed);
      expect(short.json).toMatchObject({ error_code: "rate_limited", next_page: 6, fetched: 12 });
      limited = false;
      const at11 = progress(await fetchStep(params, profiles, progress(short), api));
      expect((await fetchStep(params, profiles, at11, api)).json).toMatchObject({
        status: "complete",
        fetched: 30,
      });
      // Its orphaned attempt was not limited, read pages 5 to 9, and wrote p000005 last.
      await fetchStep(params, profiles, at5, api);

      const staged = await run(stageProfilesCommand(params, profiles, 30, OWNER));
      expect(staged).toMatchObject({
        kind: "terminal",
        json: { error_code: "profiles_incomplete" },
      });
      expect(String(staged.json.error)).toContain("found 38 staged profiles, expected 30");
      expect(await readProfileBaseline(root, SCOPE, S)).toBeNull();
      expect(
        (await staging().list(`${profiles.batchRunId}/`)).some((k) => k.includes("/chunks/")),
      ).toBe(false);
    });
  });

  it("retries an outage and refuses to stage fewer profiles than were fetched", async () => {
    const { params, profiles } = await prepareProfiles({ fromDay: S });
    const down = fakeMixpanel([], { intercept: () => new Response("", { status: 503 }) });
    expect((await fetchStep(params, profiles, null, down)).kind).toBe("retryable");
    await fetchStep(params, profiles, null, fakeMixpanel(many(3)));
    const res = await run(stageProfilesCommand(params, profiles, 4, OWNER));
    expect(res).toMatchObject({ kind: "terminal", json: { error_code: "profiles_incomplete" } });
    expect(await readProfileBaseline(root, SCOPE, S)).toBeNull();
  });

  it("leaves profiles out on request", async () => {
    const { profiles } = await prepare({ fromDay: S, noProfiles: true });
    expect(profiles).toBeUndefined();
    expect(await readProfilePending(root, SCOPE)).toBeNull();
    const posthog = validateImportParams(
      {
        runId: "ph-1",
        posthogHost: "https://us.posthog.com",
        posthogProjectId: "1",
        projectId: "default",
        now: NOW,
      },
      new Date(NOW),
    );
    const { args } = stagePrepareRunCommand(posthog, OWNER);
    const refused = await run({ job: "prepare-run", args: [...args, "--no-profiles"] });
    expect(refused.json.error_code).toBe("config_error");
  });
});

describe("a snapshot that did not finish", () => {
  it.each([
    ["full", {}, null],
    ["incremental", { marker: "2026-06-12" }, "2026-06-10"],
  ] as const)(
    "is fetched again (%s) although every event day is loaded",
    async (_name, setup, since) => {
      if ("marker" in setup) {
        const params = validated();
        const earlier = {
          index: 1,
          batchRunId: "mp-0-b001",
          snapshotDay: setup.marker,
          sinceDay: null,
        };
        await prepare({ fromDay: "2026-06-10", toDay: setup.marker });
        await run(stageAdvanceProfileMarkerCommand(params, earlier, OWNER));
        await eventsThrough(params, setup.marker);
        await cleanUp();
      }
      // The events of this run load and its profiles stop halfway: staged, but never loaded.
      const failed = await prepareProfiles("marker" in setup ? {} : { fromDay: "2026-06-10" });
      expect(failed.profiles.sinceDay).toBe(since);
      await fetchAndStage(failed.params, failed.profiles, fakeMixpanel(many(3)));
      await eventsThrough(failed.params, S);
      await cleanUp();
      expect(await readProfileBaseline(root, SCOPE, S)).not.toBeNull();

      // The same day: no event days, so a run for the profiles alone.
      const retry = await prepareProfiles({ runId: "mp-2" });
      expect(retry.prepared).toMatchObject({
        status: "ready",
        fromDay: null,
        toDay: null,
        batches: [],
      });
      expect(retry.profiles).toEqual({
        index: 1,
        batchRunId: "mp-2-b001",
        snapshotDay: S,
        sinceDay: since,
      });
      // What the failed run staged is no longer expected in Hapsu.
      expect(await readProfileBaseline(root, SCOPE, S)).toBeNull();
      const staged = await fetchAndStage(retry.params, retry.profiles, fakeMixpanel(many(3)));
      expect(staged.json).toMatchObject({ ok: true, accepted_events: 3 });
      await run(stageAdvanceProfileMarkerCommand(retry.params, retry.profiles, OWNER));
      await cleanUp("mp-2");
      expect(await prepare({ runId: "mp-3" })).toMatchObject({
        prepared: { status: "up_to_date" },
        profiles: undefined,
      });
    },
  );

  it("is fetched completely when its record is unreadable, and an unreadable marker stops the run", async () => {
    const { params, profiles } = await prepareProfiles({ fromDay: S });
    await run(stageAdvanceProfileMarkerCommand(params, profiles, OWNER));
    await eventsThrough(params, S);
    await cleanUp();
    await root.put(profilePendingKey(SCOPE), "{");
    expect((await prepareProfiles({ runId: "mp-2" })).profiles.sinceDay).toBeNull();
    await cleanUp("mp-2");
    await root.put(profileMarkerKey(SCOPE), "{}");
    const broken = await run(stagePrepareRunCommand(validated({ runId: "mp-3" }), OWNER));
    expect(broken.json).toMatchObject({ ok: false });
    expect(await root.get(runLockKey())).toBeNull();
  });
});

it("sets aside workflow steps for a million profiles with restarts and rate limits", () => {
  const fetches = 1_000_000 / 1_000 / MAX_PROFILE_PAGES_PER_STEP;
  expect(PROFILE_STEP_ALLOWANCE).toBe(3 * (fetches + 2 * MAX_RATE_LIMIT_WAITS) + 5);
});
