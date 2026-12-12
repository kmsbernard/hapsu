import { describe, expect, it } from "vitest";
import { parseQueue, renderQueue } from "../src/gdpr/queue.ts";
import { ACCOUNT, FakeR2, TOKEN } from "./fake-r2.ts";
import { r2Env, run, runQueue } from "./helpers.ts";

const QUEUE = "hapsu-jobs/gdpr/queue.json";
const INDEX = "hapsu-jobs/gdpr/index.json";

const existing = [
  {
    request_id: "req_01JA0000000000000000000001",
    project_id: "app-prod",
    user_id: "사용자-7",
    requested_at: "2026-11-20T08:00:00Z",
  },
  {
    request_id: "req-by-hand",
    project_id: "app-prod",
    user_id: "00042",
    requested_at: "2026-11-21T09:30:00.123456+00:00",
  },
];

function index(
  batches: { batch_id: string; status: string; request_ids: string[] }[],
  open: string | null = null,
) {
  return `${JSON.stringify({
    format: "hapsu-gdpr-index",
    version: 1,
    open_batch: open,
    batches: batches.map((b) => ({
      ...b,
      created_at: "2026-11-22T18:37:00Z",
      finished_at: null,
      carry_over: false,
      carried_by: null,
    })),
  })}\n`;
}

const puts = (r2: FakeR2) => r2.log.filter((l) => l.method === "PUT");

describe("queue-delete-user: queueing", () => {
  it("creates the queue file with If-None-Match: * and echoes what was queued", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["u-1", "--project", "app-prod", "--yes"]);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    const queued = parseQueue(r2.text(QUEUE) as string);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      project_id: "app-prod",
      user_id: "u-1",
      requested_at: "2026-11-29T10:00:00Z",
    });
    expect(queued[0]?.request_id).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(puts(r2)).toHaveLength(1);
    expect(puts(r2)[0]?.headers["if-none-match"]).toBe("*");
    expect(puts(r2)[0]?.headers["if-match"]).toBeUndefined();
    expect(res.stdout).toContain(`user_id       "u-1"`);
    expect(res.stdout).toContain(queued[0]?.request_id);
    expect(res.stdout).toContain("r2://data-bucket/hapsu-jobs/gdpr/queue.json");
  });

  it("says when the weekly job acts and that the app must stop ingestion", async () => {
    const res = await runQueue(new FakeR2(), ["u-1", "-p", "app-prod", "-y"]);
    expect(res.stdout).toContain("next run 2026-11-29T18:37:00Z");
    expect(res.stdout).toContain("partitions through 2026-11-26");
    expect(res.stdout).toContain("must\n  stop sending events for this user ID");
  });

  it("appends after the existing requests, unchanged and in order, with If-Match on the strong ETag", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const before = FakeR2.etagOf(r2.objects.get(QUEUE) as Uint8Array);
    const res = await runQueue(r2, ["u-2", "--project", "app-prod", "--yes", "--json"]);
    expect(res.code).toBe(0);
    const queued = parseQueue(r2.text(QUEUE) as string);
    expect(queued.slice(0, 2)).toEqual(existing);
    expect(queued[2]).toMatchObject({ user_id: "u-2" });
    expect(puts(r2)[0]?.headers["if-match"]).toBe(before);
    expect(
      r2.log
        .filter((l) => l.method === "GET")
        .every((l) => l.headers["accept-encoding"] === "identity"),
    ).toBe(true);
    const out = JSON.parse(res.stdout);
    expect(out).toMatchObject({
      ok: true,
      status: "queued",
      attempts: 1,
      next_run: "2026-11-29T18:37:00Z",
    });
    expect(out.request).toEqual(queued[2]);
  });

  it("concurrent writers: the one that loses gets 412, re-reads and retries; both requests are kept", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    let second: Promise<unknown> | undefined;
    r2.beforePut = async (_key, n) => {
      // First PUT (from invocation A) waits while invocation B runs to completion.
      if (n === 1) {
        second = runQueue(r2, ["u-B", "--project", "app-prod", "--yes"]);
        await second;
      }
    };
    const a = await runQueue(r2, ["u-A", "--project", "app-prod", "--yes", "--json"]);
    expect(a.code).toBe(0);
    expect(((await second) as { code: number }).code).toBe(0);
    expect(puts(r2).map((p) => p.status)).toEqual([200, 412, 200]);
    expect(JSON.parse(a.stdout).attempts).toBe(2);
    const users = parseQueue(r2.text(QUEUE) as string).map((r) => r.user_id);
    expect(users).toEqual(["사용자-7", "00042", "u-B", "u-A"]);
  });

  it("concurrent first writers: both creating the file still end with both requests", async () => {
    const r2 = new FakeR2();
    r2.beforePut = async (_key, n) => {
      if (n === 1) await runQueue(r2, ["u-B", "--project", "p", "--yes"]);
    };
    const a = await runQueue(r2, ["u-A", "--project", "p", "--yes"]);
    expect(a.code).toBe(0);
    const p = puts(r2);
    expect(
      p.map((x) => [x.status, x.headers["if-none-match"] ?? x.headers["if-match"]?.slice(0, 1)]),
    ).toEqual([
      [200, "*"],
      [412, "*"],
      [200, '"'],
    ]);
    expect(parseQueue(r2.text(QUEUE) as string).map((r) => r.user_id)).toEqual(["u-B", "u-A"]);
  });

  it("re-checks for duplicates after a 412: a concurrent request for the same user wins alone", async () => {
    const r2 = new FakeR2();
    r2.beforePut = async (_key, n) => {
      if (n === 1) await runQueue(r2, ["same", "--project", "p", "--yes"]);
    };
    const a = await runQueue(r2, ["same", "--project", "p", "--yes"]);
    expect(a.code).toBe(1);
    expect(a.stderr).toContain("already queued");
    expect(parseQueue(r2.text(QUEUE) as string)).toHaveLength(1);
  });

  it("gives up after 8 lost writes without queueing", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue([]));
    let k = 0;
    r2.beforePut = async () => {
      k += 1;
      r2.set(
        QUEUE,
        renderQueue([{ ...existing[0], request_id: `other-${k}` } as (typeof existing)[0]]),
      );
    };
    const res = await runQueue(r2, ["u-1", "--project", "p", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("gave up after 8 attempts");
    expect(puts(r2).every((p) => p.status === 412)).toBe(true);
  });

  it("refuses a (project, user) pair already queued, without writing", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const res = await runQueue(r2, ["00042", "--project", "app-prod", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("already queued");
    expect(res.stderr).toContain("req-by-hand");
    expect(puts(r2)).toHaveLength(0);
  });

  it("the same user in another project is a different request", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    expect((await runQueue(r2, ["00042", "--project", "app-staging", "--yes"])).code).toBe(0);
    expect(parseQueue(r2.text(QUEUE) as string)).toHaveLength(3);
  });

  it("refuses to rewrite a queue file the job would refuse", async () => {
    const r2 = new FakeR2();
    const bad = JSON.stringify({
      format: "hapsu-gdpr-queue",
      version: 1,
      requests: [{ ...existing[0], scope: "all" }],
    });
    r2.set(QUEUE, bad);
    const res = await runQueue(r2, ["u-1", "--project", "p", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("unknown fields");
    expect(r2.text(QUEUE)).toBe(bad);
  });

  it("stops on a weak ETag instead of stripping it", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    r2.alwaysWeakEtag = true;
    const res = await runQueue(r2, ["u-1", "--project", "p", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("weak ETag");
    expect(puts(r2)).toHaveLength(0);
  });
});

describe("queue-delete-user: user ID validation", () => {
  const invalid: [string, string, string][] = [
    ["empty", "", "empty"],
    ["whitespace only", "   ", "only whitespace"],
    ["leading space", " 123", "leading or trailing whitespace"],
    ["trailing space", "123 ", "leading or trailing whitespace"],
    ["trailing newline", "123\n", "leading or trailing whitespace"],
    ["no-break space edge", "123 ", "leading or trailing whitespace"],
    ["inner newline", "a\nb", "control character"],
    ["NUL", "a\u0000b", "NUL"],
    ["lone surrogate", "a\ud800b", "unpaired surrogate"],
    ["zero-width space", "a​b", "invisible"],
    ["BOM", "﻿123", "invisible"],
    ["right-to-left override", "ab‮c", "invisible"],
    ["too long", "x".repeat(201), "longer than 200"],
    ["placeholder anonymous", "anonymous", "placeholder"],
    ["placeholder null", "NULL", "placeholder"],
    ["placeholder 0", "0", "placeholder"],
    ["placeholder [object Object]", "[object Object]", "placeholder"],
    ["PostHog cookieless sentinel", "$posthog_cookieless", "shared by many visitors"],
    ["Mixpanel exempt constant", "$mp_exempt", "shared by many visitors"],
  ];
  it.each(invalid)("rejects %s before any request", async (_name, id, message) => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["--project", "p", "--yes", "--", id]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(message);
    expect(r2.log).toHaveLength(0);
  });

  it.each([
    ["00123"],
    ["User-42"],
    ["사용자"],
    ["a b"],
    ["-starts-with-dash"],
    ["x".repeat(200)],
    ["😀".repeat(200)],
    ["$posthog_cookieless_2"],
    ["$MP_EXEMPT"],
  ])("accepts %s exactly as typed", async (id) => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["--project", "p", "--yes", "--json", "--", id]);
    expect(res.code).toBe(0);
    expect(parseQueue(r2.text(QUEUE) as string)[0]?.user_id).toBe(id);
    expect(JSON.parse(res.stdout).request.user_id).toBe(id);
  });

  it.each([["$posthog_cookieless"], ["$mp_exempt"]])(
    "accepts a project named %s (only a user ID must name one person)",
    async (project) => {
      const r2 = new FakeR2();
      const res = await runQueue(r2, ["--project", project, "--yes", "--json", "--", "alice"]);
      expect(res.code, res.stderr).toBe(0);
      expect(parseQueue(r2.text(QUEUE) as string)[0]).toMatchObject({
        project_id: project,
        user_id: "alice",
      });
    },
  );

  it("validates the project ID with the same rules", async () => {
    const res = await runQueue(new FakeR2(), ["u-1", "--project", "app ", "--yes"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("project ID has leading or trailing whitespace");
  });

  it("requires --project", async () => {
    const res = await runQueue(new FakeR2(), ["u-1", "--yes"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("missing --project");
  });
});

describe("queue-delete-user: confirmation", () => {
  it("refuses without --yes when there is no terminal, before touching R2", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["u-1", "--project", "p"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("pass --yes");
    expect(r2.log).toHaveLength(0);
  });

  it("asks on a terminal and queues when the user ID is typed again", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["u-1", "--project", "p"], {
      interactive: true,
      answers: ["u-1"],
    });
    expect(res.code).toBe(0);
    expect(res.prompts).toHaveLength(1);
    expect(res.stderr).toContain("irreversible deletion");
    expect(parseQueue(r2.text(QUEUE) as string)).toHaveLength(1);
  });

  it("writes nothing when the answer does not match", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["u-1", "--project", "p"], {
      interactive: true,
      answers: ["y"],
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("nothing was queued");
    expect(puts(r2)).toHaveLength(0);
  });

  it("asks once even when the write is retried", async () => {
    const r2 = new FakeR2();
    r2.beforePut = async (_k, n) => {
      if (n === 1) await runQueue(r2, ["u-B", "--project", "p", "--yes"]);
    };
    const res = await runQueue(r2, ["u-1", "--project", "p"], {
      interactive: true,
      answers: ["u-1", "u-1"],
    });
    expect(res.code).toBe(0);
    expect(res.prompts).toHaveLength(1);
  });
});

describe("queue-delete-user: dry run", () => {
  it("prints the file that would be written and writes nothing", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const res = await runQueue(r2, ["u-9", "--project", "app-prod", "--dry-run", "--json"]);
    expect(res.code).toBe(0);
    expect(puts(r2)).toHaveLength(0);
    const out = JSON.parse(res.stdout);
    expect(out.status).toBe("dry_run");
    const file = parseQueue(out.queue_file);
    expect(file.slice(0, 2)).toEqual(existing);
    expect(file[2]).toEqual(out.request);
  });

  it("text form shows the whole file", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["u-9", "--project", "p", "--dry-run"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Dry run: nothing was written");
    expect(res.stdout).toContain('"format": "hapsu-gdpr-queue"');
    expect(r2.objects.size).toBe(0);
  });
});

describe("queue-delete-user --list", () => {
  it("lists queued requests, marks claimed ones and the open batch", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    r2.set(
      INDEX,
      index([{ batch_id: "B1", status: "open", request_ids: ["req-by-hand", "gone"] }], "B1"),
    );
    const res = await runQueue(r2, ["--list"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toMatchInlineSnapshot(`
      "REQUEST_ID                      PROJECT     USER     REQUESTED_AT                      STATE
      req_01JA0000000000000000000001  "app-prod"  "사용자-7"  2026-11-20T08:00:00Z              pending
      req-by-hand                     "app-prod"  "00042"  2026-11-21T09:30:00.123456+00:00  claimed by B1
      The job is running batch B1 (2 claimed requests).
      "
    `);
    const json = JSON.parse(
      (await runQueue(r2, ["--list", "--json", "--project", "app-prod"])).stdout,
    );
    expect(json.requests.map((r: { claimed_by: string | null }) => r.claimed_by)).toEqual([
      null,
      "B1",
    ]);
    expect(json.open_batch).toEqual({ batch_id: "B1", request_ids: ["req-by-hand", "gone"] });
    expect(puts(r2)).toHaveLength(0);
  });

  it("an empty or missing queue lists nothing", async () => {
    const res = await runQueue(new FakeR2(), ["--list"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("No queued deletion requests");
  });

  it("filters by project", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const json = JSON.parse(
      (await runQueue(r2, ["--list", "--json", "--project", "other"])).stdout,
    );
    expect(json.requests).toEqual([]);
  });
});

describe("queue-delete-user --cancel", () => {
  it("removes a pending request with If-Match and keeps the others", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const before = FakeR2.etagOf(r2.objects.get(QUEUE) as Uint8Array);
    const res = await runQueue(r2, ["--cancel", "req-by-hand"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Cancelled");
    expect(parseQueue(r2.text(QUEUE) as string)).toEqual([existing[0]]);
    expect(puts(r2)[0]?.headers["if-match"]).toBe(before);
  });

  it.each(["open", "claiming"])(
    "refuses a request in a %s batch, even while it is still queued",
    async (status) => {
      const r2 = new FakeR2();
      r2.set(QUEUE, renderQueue(existing));
      r2.set(INDEX, index([{ batch_id: "B1", status, request_ids: ["req-by-hand"] }], "B1"));
      const res = await runQueue(r2, ["--cancel", "req-by-hand"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("already claimed by batch B1");
      expect(puts(r2)).toHaveLength(0);
    },
  );

  it("refuses a request a finished batch processed (gone from the queue)", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue([existing[0] as (typeof existing)[0]]));
    r2.set(INDEX, index([{ batch_id: "B0", status: "done", request_ids: ["req-by-hand"] }]));
    const res = await runQueue(r2, ["--cancel", "req-by-hand"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("B0 (done)");
  });

  it("an unknown request ID cannot be cancelled", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const res = await runQueue(r2, ["--cancel", "req-nope"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("not in the queue");
    expect(puts(r2)).toHaveLength(0);
  });

  it("retries after 412 and keeps a request appended concurrently", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    r2.beforePut = async (_k, n) => {
      if (n === 1) await runQueue(r2, ["u-new", "--project", "p", "--yes"]);
    };
    const res = await runQueue(r2, ["--cancel", "req-by-hand", "--json"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, status: "cancelled", attempts: 2 });
    expect(parseQueue(r2.text(QUEUE) as string).map((r) => r.user_id)).toEqual([
      "사용자-7",
      "u-new",
    ]);
  });

  it.each(["open", "claiming"])("reports a %s claim that raced the cancel", async (status) => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    r2.beforePut = async () => {
      r2.set(INDEX, index([{ batch_id: "B2", status, request_ids: ["req-by-hand"] }], "B2"));
    };
    const res = await runQueue(r2, ["--cancel", "req-by-hand", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({
      status: "claimed_during_cancel",
      batch: { status },
    });
  });

  it("--dry-run shows the result and writes nothing", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const res = await runQueue(r2, ["--cancel", "req-by-hand", "--dry-run", "--json"]);
    expect(res.code).toBe(0);
    expect(parseQueue(JSON.parse(res.stdout).queue)).toEqual([existing[0]]);
    expect(puts(r2)).toHaveLength(0);
  });
});

describe("queue-delete-user: configuration and secrets", () => {
  it("names every missing setting", async () => {
    const res = await run(["queue-delete-user", "--list"], { env: {} });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--account-id or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID");
    expect(res.stderr).toContain("--bucket or HAPSU_BUCKET");
    expect(res.stderr).toContain("CLOUDFLARE_API_TOKEN / CF_API_TOKEN");
  });

  it("accepts the repo's CF_* names and flags", async () => {
    const r2 = new FakeR2();
    const res = await run(
      ["queue-delete-user", "--list", "--account-id", ACCOUNT, "--bucket", "data-bucket"],
      {
        env: { CF_API_TOKEN: TOKEN },
        fetch: r2.fetch,
      },
    );
    expect(res.code).toBe(0);
  });

  it("a refused token is a configuration error and is never printed", async () => {
    const r2 = new FakeR2();
    const wrong = "wrong-token-value-abcdefgh";
    const res = await run(["queue-delete-user", "--list"], {
      env: r2Env({ CLOUDFLARE_API_TOKEN: wrong }),
      fetch: r2.fetch,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("could not be verified");
    expect(res.stdout + res.stderr).not.toContain(wrong);
  });

  it("never prints the token or the account ID, even in an upstream error", async () => {
    const leaky: typeof fetch = async (input) => {
      const url = new Request(input).url;
      if (url.includes("tokens/verify")) return Response.json({ result: { id: "tid-12345678" } });
      throw new Error(`boom ${TOKEN} ${ACCOUNT}`);
    };
    const res = await run(["queue-delete-user", "--list"], { env: r2Env(), fetch: leaky });
    expect(res.code).toBe(1);
    expect(res.stdout + res.stderr).not.toContain(TOKEN);
    expect(res.stdout + res.stderr).not.toContain(ACCOUNT);
  });

  it("explicit S3 keys skip the token", async () => {
    const r2 = new FakeR2();
    const res = await run(["queue-delete-user", "--list"], {
      env: {
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
        HAPSU_BUCKET: "data-bucket",
        HAPSU_R2_ACCESS_KEY_ID: "tokid0123456789abcdef",
        HAPSU_R2_SECRET_ACCESS_KEY: "s".repeat(64),
      },
      fetch: r2.fetch,
    });
    expect(res.code).toBe(0);
  });

  it("--prefix moves the queue", async () => {
    const r2 = new FakeR2();
    await runQueue(r2, ["u", "--project", "p", "--yes", "--prefix", "custom/q"]);
    expect(r2.text("custom/q/queue.json")).toBeDefined();
  });

  it("rejects conflicting modes", async () => {
    const res = await runQueue(new FakeR2(), ["--list", "--cancel", "x"]);
    expect(res.code).toBe(2);
    expect((await runQueue(new FakeR2(), ["u", "--list"])).code).toBe(2);
    expect((await runQueue(new FakeR2(), ["--cancel", "x", "--yes"])).code).toBe(2);
  });
});

describe("fake R2 semantics", () => {
  it("a weak ETag from a gzip read never satisfies If-Match", async () => {
    const r2 = new FakeR2();
    r2.set("k", "v");
    const sign = (h: Record<string, string>) => ({
      ...h,
      authorization: "AWS4-HMAC-SHA256 Credential=tokid0123456789abcdef/x",
    });
    const url = `https://${ACCOUNT}.r2.cloudflarestorage.com/data-bucket/k`;
    const gz = await r2.fetch(url, { headers: sign({ "accept-encoding": "gzip" }) });
    const weak = gz.headers.get("etag") as string;
    expect(weak.startsWith('W/"')).toBe(true);
    const put = await r2.fetch(url, {
      method: "PUT",
      body: "w",
      headers: sign({ "if-match": weak }),
    });
    expect(put.status).toBe(412);
    const put2 = await r2.fetch(url, {
      method: "PUT",
      body: "w",
      headers: sign({ "if-match": weak.slice(2) }),
    });
    expect(put2.status).toBe(200);
  });
});
