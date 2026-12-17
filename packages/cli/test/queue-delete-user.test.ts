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
    const res = await runQueue(r2, ["add", "u-1", "--project", "app-prod", "--yes"]);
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
    const res = await runQueue(new FakeR2(), ["add", "u-1", "-p", "app-prod", "-y"]);
    expect(res.stdout).toContain("next run 2026-11-29T18:37:00Z");
    expect(res.stdout).toContain("partitions through 2026-11-26");
    expect(res.stdout).toContain("must\n  stop sending events for this user ID");
  });

  it("appends after the existing requests, unchanged and in order, with If-Match on the strong ETag", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const before = FakeR2.etagOf(r2.objects.get(QUEUE) as Uint8Array);
    const res = await runQueue(r2, ["add", "u-2", "--project", "app-prod", "--yes", "--json"]);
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
        second = runQueue(r2, ["add", "u-B", "--project", "app-prod", "--yes"]);
        await second;
      }
    };
    const a = await runQueue(r2, ["add", "u-A", "--project", "app-prod", "--yes", "--json"]);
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
      if (n === 1) await runQueue(r2, ["add", "u-B", "--project", "p", "--yes"]);
    };
    const a = await runQueue(r2, ["add", "u-A", "--project", "p", "--yes"]);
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
      if (n === 1) await runQueue(r2, ["add", "same", "--project", "p", "--yes"]);
    };
    const a = await runQueue(r2, ["add", "same", "--project", "p", "--yes"]);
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
    const res = await runQueue(r2, ["add", "u-1", "--project", "p", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("gave up after 8 attempts");
    expect(puts(r2).every((p) => p.status === 412)).toBe(true);
  });

  it("refuses a (project, user) pair already queued, without writing", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const res = await runQueue(r2, ["add", "00042", "--project", "app-prod", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("already queued");
    expect(res.stderr).toContain("req-by-hand");
    expect(puts(r2)).toHaveLength(0);
  });

  it("the same user in another project is a different request", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    expect((await runQueue(r2, ["add", "00042", "--project", "app-staging", "--yes"])).code).toBe(
      0,
    );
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
    const res = await runQueue(r2, ["add", "u-1", "--project", "p", "--yes"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("unknown fields");
    expect(r2.text(QUEUE)).toBe(bad);
  });

  it("stops on a weak ETag instead of stripping it", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    r2.alwaysWeakEtag = true;
    const res = await runQueue(r2, ["add", "u-1", "--project", "p", "--yes"]);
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
    const res = await runQueue(r2, ["add", "--project", "p", "--yes", "--", id]);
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
    const res = await runQueue(r2, ["add", "--project", "p", "--yes", "--json", "--", id]);
    expect(res.code).toBe(0);
    expect(parseQueue(r2.text(QUEUE) as string)[0]?.user_id).toBe(id);
    expect(JSON.parse(res.stdout).request.user_id).toBe(id);
  });

  it.each([["$posthog_cookieless"], ["$mp_exempt"]])(
    "accepts a project named %s (only a user ID must name one person)",
    async (project) => {
      const r2 = new FakeR2();
      const res = await runQueue(r2, [
        "add",
        "--project",
        project,
        "--yes",
        "--json",
        "--",
        "alice",
      ]);
      expect(res.code, res.stderr).toBe(0);
      expect(parseQueue(r2.text(QUEUE) as string)[0]).toMatchObject({
        project_id: project,
        user_id: "alice",
      });
    },
  );

  it("validates the project ID with the same rules", async () => {
    const res = await runQueue(new FakeR2(), ["add", "u-1", "--project", "app ", "--yes"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("project ID has leading or trailing whitespace");
  });

  it("requires --project", async () => {
    const res = await runQueue(new FakeR2(), ["add", "u-1", "--yes"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("missing --project");
  });
});

describe("queue-delete-user: confirmation", () => {
  it("refuses without --yes when there is no terminal, before touching R2", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["add", "u-1", "--project", "p"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("pass --yes");
    expect(r2.log).toHaveLength(0);
  });

  it("asks on a terminal and queues when the user ID is typed again", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["add", "u-1", "--project", "p"], {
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
    const res = await runQueue(r2, ["add", "u-1", "--project", "p"], {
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
      if (n === 1) await runQueue(r2, ["add", "u-B", "--project", "p", "--yes"]);
    };
    const res = await runQueue(r2, ["add", "u-1", "--project", "p"], {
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
    const res = await runQueue(r2, ["add", "u-9", "--project", "app-prod", "--dry-run", "--json"]);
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
    const res = await runQueue(r2, ["add", "u-9", "--project", "p", "--dry-run"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Dry run: nothing was written");
    expect(res.stdout).toContain('"format": "hapsu-gdpr-queue"');
    expect(r2.objects.size).toBe(0);
  });
});

describe("queue-delete-user list", () => {
  it("lists queued requests, marks claimed ones and the open batch", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    r2.set(
      INDEX,
      index([{ batch_id: "B1", status: "open", request_ids: ["req-by-hand", "gone"] }], "B1"),
    );
    const res = await runQueue(r2, ["list"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toMatchInlineSnapshot(`
      "REQUEST_ID                      PROJECT     USER     REQUESTED_AT                      STATE
      req_01JA0000000000000000000001  "app-prod"  "사용자-7"  2026-11-20T08:00:00Z              pending
      req-by-hand                     "app-prod"  "00042"  2026-11-21T09:30:00.123456+00:00  claimed by B1
      The job is running batch B1 (2 claimed requests).
      "
    `);
    const json = JSON.parse(
      (await runQueue(r2, ["list", "--json", "--project", "app-prod"])).stdout,
    );
    expect(json.requests.map((r: { claimed_by: string | null }) => r.claimed_by)).toEqual([
      null,
      "B1",
    ]);
    expect(json.open_batch).toEqual({ batch_id: "B1", request_ids: ["req-by-hand", "gone"] });
    expect(puts(r2)).toHaveLength(0);
  });

  it("an empty or missing queue lists nothing", async () => {
    const res = await runQueue(new FakeR2(), ["list"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("No queued deletion requests");
  });

  it("filters by project", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const json = JSON.parse((await runQueue(r2, ["list", "--json", "--project", "other"])).stdout);
    expect(json.requests).toEqual([]);
  });
});

describe("queue-delete-user cancel", () => {
  it("removes a pending request with If-Match and keeps the others", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const before = FakeR2.etagOf(r2.objects.get(QUEUE) as Uint8Array);
    const res = await runQueue(r2, ["cancel", "req-by-hand"]);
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
      const res = await runQueue(r2, ["cancel", "req-by-hand"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("already claimed by batch B1");
      expect(puts(r2)).toHaveLength(0);
    },
  );

  it("--json for a claimed request prints the batch exactly as before (#335)", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    r2.set(INDEX, index([{ batch_id: "B1", status: "open", request_ids: ["req-by-hand"] }], "B1"));
    const res = await runQueue(r2, ["cancel", "req-by-hand", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: false,
      request_id: "req-by-hand",
      status: "claimed",
      batch: { batch_id: "B1", status: "open", request_ids: ["req-by-hand"] },
    });
  });

  it("refuses a request a finished batch processed (gone from the queue)", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue([existing[0] as (typeof existing)[0]]));
    r2.set(INDEX, index([{ batch_id: "B0", status: "done", request_ids: ["req-by-hand"] }]));
    const res = await runQueue(r2, ["cancel", "req-by-hand"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("B0 (done)");
  });

  it("an unknown request ID cannot be cancelled", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const res = await runQueue(r2, ["cancel", "req-nope"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("not in the queue");
    expect(puts(r2)).toHaveLength(0);
  });

  it("retries after 412 and keeps a request appended concurrently", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    r2.beforePut = async (_k, n) => {
      if (n === 1) await runQueue(r2, ["add", "u-new", "--project", "p", "--yes"]);
    };
    const res = await runQueue(r2, ["cancel", "req-by-hand", "--json"]);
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
    const res = await runQueue(r2, ["cancel", "req-by-hand", "--json"]);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toEqual({
      ok: false,
      request_id: "req-by-hand",
      status: "claimed_during_cancel",
      request: existing[1],
      batch: { batch_id: "B2", status, request_ids: ["req-by-hand"] },
    });
  });

  it("--dry-run shows the result and writes nothing", async () => {
    const r2 = new FakeR2();
    r2.set(QUEUE, renderQueue(existing));
    const res = await runQueue(r2, ["cancel", "req-by-hand", "--dry-run", "--json"]);
    expect(res.code).toBe(0);
    expect(parseQueue(JSON.parse(res.stdout).queue)).toEqual([existing[0]]);
    expect(puts(r2)).toHaveLength(0);
  });
});

describe("queue-delete-user: configuration and secrets", () => {
  it("names every missing setting", async () => {
    const res = await run(["queue-delete-user", "list"], { env: {} });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("--account-id or CLOUDFLARE_ACCOUNT_ID / CF_ACCOUNT_ID");
    expect(res.stderr).toContain("bucket: --name, --bucket, HAPSU_BUCKET or HAPSU_INSTANCE");
    expect(res.stderr).toContain("CLOUDFLARE_API_TOKEN / CF_API_TOKEN");
  });

  it("accepts the repo's CF_* names and flags", async () => {
    const r2 = new FakeR2();
    const res = await run(
      ["queue-delete-user", "list", "--account-id", ACCOUNT, "--bucket", "data-bucket"],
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
    const res = await run(["queue-delete-user", "list"], {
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
    const res = await run(["queue-delete-user", "list"], { env: r2Env(), fetch: leaky });
    expect(res.code).toBe(1);
    expect(res.stdout + res.stderr).not.toContain(TOKEN);
    expect(res.stdout + res.stderr).not.toContain(ACCOUNT);
  });

  it("explicit S3 keys skip the token", async () => {
    const r2 = new FakeR2();
    const res = await run(["queue-delete-user", "list"], {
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
    await runQueue(r2, ["add", "u", "--project", "p", "--yes", "--prefix", "custom/q"]);
    expect(r2.text("custom/q/queue.json")).toBeDefined();
  });

  it("rejects conflicting modes", async () => {
    const res = await runQueue(new FakeR2(), ["list", "--cancel", "x"]);
    expect(res.code).toBe(2);
    expect((await runQueue(new FakeR2(), ["add", "u", "--list"])).code).toBe(2);
    expect((await runQueue(new FakeR2(), ["cancel", "x", "--yes"])).code).toBe(2);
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

describe("queue-delete-user: --name and the bucket marker (#333)", () => {
  const INSTANCE = "hapsu-prod";
  const MARKER = "_hapsu/instance.json";
  const marker = (instance: string) =>
    `${JSON.stringify({ hapsu: 1, instance, disposable: false, created_at: "2026-12-01T00:00:00Z" })}\n`;
  const envNoBucket = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN };
  /** A fetch that counts every request, token verification included. */
  const counting = (r2: FakeR2) => {
    const calls: string[] = [];
    const f: typeof fetch = (input, init) => {
      calls.push(new Request(input, init).url);
      return r2.fetch(input, init);
    };
    return { calls, fetch: f };
  };

  it("--name targets the instance's bucket, with no API call to find it", async () => {
    const r2 = new FakeR2(INSTANCE);
    r2.set(MARKER, marker(INSTANCE));
    const res = await run(
      ["queue-delete-user", "add", "u-1", "-p", "app-prod", "-y", "--name", INSTANCE],
      {
        env: envNoBucket,
        fetch: r2.fetch,
      },
    );
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`r2://${INSTANCE}/hapsu-jobs/gdpr/queue.json`);
    expect(parseQueue(r2.text(QUEUE) as string)[0]).toMatchObject({ user_id: "u-1" });
  });

  it("HAPSU_INSTANCE from the environment counts; --name wins over it", async () => {
    const r2 = new FakeR2(INSTANCE);
    const viaEnv = await run(["queue-delete-user", "list"], {
      env: { ...envNoBucket, HAPSU_INSTANCE: INSTANCE },
      fetch: r2.fetch,
    });
    expect(viaEnv.code).toBe(0);
    expect(viaEnv.stdout).toContain(`r2://${INSTANCE}/`);
    const flagWins = await run(["queue-delete-user", "list", "--name", INSTANCE], {
      env: { ...envNoBucket, HAPSU_INSTANCE: "hapsu-other" },
      fetch: r2.fetch,
    });
    expect(flagWins.code).toBe(0);
    expect(flagWins.stdout).toContain(`r2://${INSTANCE}/`);
  });

  it.each([
    [["list", "--name", INSTANCE, "--bucket", "x"], "use --name or --bucket, not both"],
    [["add", "u-1", "-p", "app-prod", "-y", "--name", " ", "--bucket", INSTANCE], "not both"],
    [["list", "--name", "Prod"], "refusing instance name"],
    [["add", "u-1", "-p", "app-prod", "-y", "--name", ""], "refusing instance name"],
    [["add", "u-1", "-p", "app-prod", "-y", "--name", "  "], "refusing instance name"],
  ])(
    "%j is a usage error before any request, with a bucket in the environment",
    async (argv, message) => {
      const r2 = new FakeR2();
      const spy = counting(r2);
      const res = await run(["queue-delete-user", ...argv], {
        env: r2Env({ HAPSU_INSTANCE: INSTANCE }),
        fetch: spy.fetch,
      });
      expect(res.code).toBe(2);
      expect(res.stderr).toContain(message);
      expect(spy.calls).toEqual([]);
      expect(r2.text(QUEUE)).toBeUndefined();
    },
  );

  it.each([
    ["with", true],
    ["without", false],
  ])(
    "a blank --bucket with HAPSU_INSTANCE set is a usage error before any request, %s a matching marker",
    async (_label, withMarker) => {
      const r2 = new FakeR2(INSTANCE);
      if (withMarker) r2.set(MARKER, marker(INSTANCE));
      const spy = counting(r2);
      for (const blank of ["", "  "]) {
        const res = await run(
          ["queue-delete-user", "add", "u-1", "-p", "app-prod", "-y", "--bucket", blank],
          {
            env: { ...envNoBucket, HAPSU_INSTANCE: INSTANCE },
            fetch: spy.fetch,
          },
        );
        expect(res.code).toBe(2);
        expect(res.stderr).toContain("--bucket needs a bucket name");
      }
      expect(spy.calls).toEqual([]);
      expect(r2.text(QUEUE)).toBeUndefined();
    },
  );

  it("HAPSU_BUCKET keeps its precedence over HAPSU_INSTANCE", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["list"], { env: r2Env({ HAPSU_INSTANCE: INSTANCE }) });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("r2://data-bucket/");
  });

  it("refuses a bucket whose marker names another instance, and writes nothing", async () => {
    const r2 = new FakeR2(INSTANCE);
    r2.set(MARKER, marker("hapsu-other"));
    const res = await run(
      ["queue-delete-user", "add", "u-1", "-p", "app-prod", "-y", "--name", INSTANCE],
      {
        env: envNoBucket,
        fetch: r2.fetch,
      },
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `refusing bucket "${INSTANCE}": its _hapsu/instance.json names instance "hapsu-other"`,
    );
    expect(puts(r2)).toHaveLength(0);
    expect(r2.text(QUEUE)).toBeUndefined();
  });

  it("refuses a bucket whose marker is not a valid instance marker", async () => {
    const r2 = new FakeR2(INSTANCE);
    r2.set(MARKER, "{not json");
    const res = await run(["queue-delete-user", "list", "--name", INSTANCE], {
      env: envNoBucket,
      fetch: r2.fetch,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("is not a valid Hapsu instance marker");
  });

  it("the marker check also applies to HAPSU_BUCKET", async () => {
    const r2 = new FakeR2();
    r2.set(MARKER, marker("hapsu-other"));
    const res = await runQueue(r2, ["list"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('refusing bucket "data-bucket"');
  });

  it("the marker check applies to an explicit --bucket over another environment target", async () => {
    const r2 = new FakeR2(INSTANCE);
    r2.set(MARKER, marker("hapsu-other"));
    const argv = ["queue-delete-user", "add", "u-1", "-p", "app-prod", "-y", "--bucket", INSTANCE];
    const env = r2Env({ HAPSU_INSTANCE: "hapsu-dev" });
    const refused = await run(argv, { env, fetch: r2.fetch });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`refusing bucket "${INSTANCE}"`);
    expect(puts(r2)).toHaveLength(0);
    r2.set(MARKER, marker(INSTANCE));
    const ok = await run(argv, { env, fetch: r2.fetch });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain(`r2://${INSTANCE}/hapsu-jobs/gdpr/queue.json`);
  });

  it("the marker is read at the bucket root, whatever HAPSU_GDPR_PREFIX says", async () => {
    const r2 = new FakeR2(INSTANCE);
    r2.set(MARKER, marker(INSTANCE));
    const res = await run(
      ["queue-delete-user", "add", "u-1", "-p", "app-prod", "-y", "--name", INSTANCE],
      {
        env: { ...envNoBucket, HAPSU_GDPR_PREFIX: "custom/gdpr" },
        fetch: r2.fetch,
      },
    );
    expect(res.code).toBe(0);
    expect(r2.text("custom/gdpr/queue.json")).toBeDefined();
    expect(r2.log.find((l) => l.method === "GET")?.key).toBe(MARKER);
  });

  it("help names --name and history", async () => {
    const res = await run(["queue-delete-user", "--help"]);
    expect(res.stdout).toContain(
      "--name <instance>  Hapsu instance whose bucket holds the queue (or --bucket / HAPSU_BUCKET;",
    );
    expect(res.stdout).toContain("hapsu queue-delete-user history [--json]");
  });
});

describe("queue-delete-user history (#335)", () => {
  const report = (batch_id: string, events: number, edges: number, carry_over = false) =>
    `${JSON.stringify({
      batch_id,
      created_at: "2026-12-13T18:37:00Z",
      requests: [
        { request_id: "r", anonymous_ids_deleted: 1, conflicts: [], linked_user_ids_skipped: 0 },
      ],
      tables: {
        events: { rows_deleted: events, rows_tombstoned: 0 },
        identity_edges: { rows_deleted: edges, rows_tombstoned: 1 },
      },
      carry_over,
    })}\n`;
  const historyIndex = (
    batches: {
      batch_id: string;
      status: string;
      request_ids: string[];
      finished_at: string | null;
      carry_over: boolean;
    }[],
    open: string | null = null,
  ) =>
    `${JSON.stringify({
      format: "hapsu-gdpr-index",
      version: 1,
      open_batch: open,
      batches: batches.map((b) => ({ ...b, created_at: "2026-12-13T18:37:00Z", carried_by: null })),
    })}\n`;

  function seeded(): FakeR2 {
    const r2 = new FakeR2();
    r2.set(
      INDEX,
      historyIndex(
        [
          {
            batch_id: "b_1",
            status: "done",
            request_ids: ["r1", "r2"],
            finished_at: "2026-12-06T18:52:10Z",
            carry_over: true,
          },
          {
            batch_id: "b_2",
            status: "done",
            request_ids: ["r3"],
            finished_at: "2026-12-13T18:52:10Z",
            carry_over: false,
          },
          {
            batch_id: "b_3",
            status: "open",
            request_ids: ["r4"],
            finished_at: null,
            carry_over: false,
          },
        ],
        "b_3",
      ),
    );
    r2.set("hapsu-jobs/gdpr/batches/b_1/report.json", report("b_1", 1204, 6, true));
    return r2;
  }

  it("no batches yet", async () => {
    const res = await runQueue(new FakeR2(), ["history"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("No GDPR batches in r2://data-bucket/hapsu-jobs/gdpr/index.json.\n");
    const j = await runQueue(new FakeR2(), ["history", "--json"]);
    expect(JSON.parse(j.stdout)).toEqual({ ok: true, batches: [] });
  });

  it("text: newest first, counts from report.json, (no report) and (running)", async () => {
    const res = await runQueue(seeded(), ["history"]);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    const lines = res.stdout.trimEnd().split("\n");
    expect(lines[0]?.split(/\s+/)).toEqual([
      "BATCH_ID",
      "FINISHED_AT",
      "REQUESTS",
      "EVENTS_DELETED",
      "EDGES_DELETED",
      "CARRY_OVER",
    ]);
    expect(lines[1]?.split(/\s{2,}/)).toEqual(["b_3", "(running)", "1", "(no report)", "-", "no"]);
    expect(lines[2]?.split(/\s{2,}/)).toEqual([
      "b_2",
      "2026-12-13T18:52:10Z",
      "1",
      "(no report)",
      "-",
      "no",
    ]);
    expect(lines[3]?.split(/\s{2,}/)).toEqual([
      "b_1",
      "2026-12-06T18:52:10Z",
      "2",
      "1,204",
      "6",
      "yes",
    ]);
    expect(lines[4]).toBe(
      "Requests of a batch: hapsu queue-delete-user history --json (request_ids per batch).",
    );
  });

  it("JSON: every batch with its index fields and the stored report, or null", async () => {
    const r2 = seeded();
    const res = await runQueue(r2, ["history", "--json"]);
    expect(res.code).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(Object.keys(out)).toEqual(["ok", "batches"]);
    expect(out.ok).toBe(true);
    expect(out.batches.map((b: { batch_id: string }) => b.batch_id)).toEqual(["b_3", "b_2", "b_1"]);
    expect(out.batches[2]).toEqual({
      batch_id: "b_1",
      status: "done",
      created_at: "2026-12-13T18:37:00Z",
      finished_at: "2026-12-06T18:52:10Z",
      carry_over: true,
      request_ids: ["r1", "r2"],
      report: JSON.parse(r2.text("hapsu-jobs/gdpr/batches/b_1/report.json") as string),
    });
    expect(out.batches[0]).toMatchObject({ status: "open", finished_at: null, report: null });
    expect(puts(r2)).toHaveLength(0);
  });

  it("--json keeps 64-bit snapshot IDs digit for digit", async () => {
    const r2 = new FakeR2();
    r2.set(
      INDEX,
      historyIndex([
        {
          batch_id: "b_1",
          status: "done",
          request_ids: ["r1"],
          finished_at: null,
          carry_over: false,
        },
      ]),
    );
    // snapshot_id from docs/evidence/poc-3.json (beyond 2^53).
    r2.set(
      "hapsu-jobs/gdpr/batches/b_1/report.json",
      '{"batch_id": "b_1", "tables": {"events": {"rows_deleted": 3, "commit": {"snapshot_id": 5710138199425313569, "commit_ms": 516749.1}}}}\n',
    );
    const res = await runQueue(r2, ["history", "--json"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('"snapshot_id": 5710138199425313569,');
    expect(res.stdout).toContain('"commit_ms": 516749.1');
    expect(res.stdout).toContain('"rows_deleted": 3,');
  });

  it("a batch the job is claiming shows as running", async () => {
    const r2 = new FakeR2();
    r2.set(
      INDEX,
      historyIndex([
        {
          batch_id: "b_1",
          status: "claiming",
          request_ids: ["r1"],
          finished_at: null,
          carry_over: false,
        },
      ]),
    );
    const res = await runQueue(r2, ["history"]);
    expect(res.stdout.split("\n")[1]?.split(/\s{2,}/)).toEqual([
      "b_1",
      "(running)",
      "1",
      "(no report)",
      "-",
      "no",
    ]);
  });

  it("shows the latest 20 of more batches", async () => {
    const r2 = new FakeR2();
    const batches = Array.from({ length: 25 }, (_, i) => ({
      batch_id: `b_${String(i + 1).padStart(2, "0")}`,
      status: "done",
      request_ids: [`r${i}`],
      finished_at: "2026-12-13T18:52:10Z",
      carry_over: false,
    }));
    r2.set(INDEX, historyIndex(batches));
    const res = await runQueue(r2, ["history"]);
    expect(res.code).toBe(0);
    const lines = res.stdout.trimEnd().split("\n");
    expect(lines[1]?.startsWith("b_25 ")).toBe(true);
    expect(lines[20]?.startsWith("b_06 ")).toBe(true);
    expect(lines[21]).toBe("Showing the latest 20 of 25 batches.");
    const j = JSON.parse((await runQueue(r2, ["history", "--json"])).stdout);
    expect(j.batches).toHaveLength(20);
  });

  it("an index written before created_at/finished_at/carry_over were read still shows", async () => {
    const r2 = new FakeR2();
    r2.set(
      INDEX,
      `${JSON.stringify({
        format: "hapsu-gdpr-index",
        version: 1,
        open_batch: null,
        batches: [{ batch_id: "b_old", status: "done", request_ids: ["r1"] }],
      })}\n`,
    );
    const out = JSON.parse((await runQueue(r2, ["history", "--json"])).stdout);
    expect(out.batches[0]).toMatchObject({ created_at: null, finished_at: null, carry_over: null });
    const text = await runQueue(r2, ["history"]);
    expect(text.stdout.split("\n")[1]?.split(/\s{2,}/)).toEqual([
      "b_old",
      "-",
      "1",
      "(no report)",
      "-",
      "-",
    ]);
  });

  it("a report that is not JSON fails the command", async () => {
    const r2 = seeded();
    r2.set("hapsu-jobs/gdpr/batches/b_2/report.json", "{oops");
    const res = await runQueue(r2, ["history"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("batches/b_2/report.json is not JSON");
  });

  it("an invalid index.json fails with the queue-file message", async () => {
    const r2 = new FakeR2();
    r2.set(INDEX, "not json");
    const res = await runQueue(r2, ["history"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("is not a valid queue file");
  });

  it.each([
    [["history", "list"], 'unexpected argument "list" with history'],
    [["history", "--project", "app-prod"], "--project does not apply to history"],
    [["history", "--dry-run"], "--dry-run does not apply to history"],
    [["history", "--yes"], "--yes applies only to add, not to history"],
    [["history", "u-1"], 'unexpected argument "u-1" with history'],
  ])("%j is a usage error", async (argv, message) => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, argv);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(message);
    expect(r2.log).toHaveLength(0);
  });
});

describe("queue-delete-user: subcommands (#346)", () => {
  /** A fetch that counts every request, token verification included. */
  const counting = () => {
    let calls = 0;
    const f: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 599 }));
    };
    return { fetch: f, calls: () => calls };
  };

  it.each([
    [
      ["u-1", "--project", "p", "--yes"],
      "hapsu queue-delete-user add <user-id> --project <project-id>",
    ],
    [["list-me", "--project", "p", "--yes"], "hapsu queue-delete-user add <user-id>"],
    [["--list"], "--list was removed; use hapsu queue-delete-user list"],
    [
      ["--list", "--project", "p", "--json"],
      "--list was removed; use hapsu queue-delete-user list",
    ],
    [
      ["--cancel", "req_1"],
      "--cancel was removed; use hapsu queue-delete-user cancel <request-id>",
    ],
    [["--cancel=req_1"], "--cancel was removed; use hapsu queue-delete-user cancel <request-id>"],
    [["--history", "--json"], "--history was removed; use hapsu queue-delete-user history"],
    [["add", "u-1", "-p", "p", "-y", "--list"], "--list was removed"],
    [[], "missing subcommand: add, list, cancel or history"],
  ])(
    "old or missing form %j is a usage error naming the new form, before any request",
    async (argv, message) => {
      const spy = counting();
      const res = await run(["queue-delete-user", ...argv], { env: r2Env(), fetch: spy.fetch });
      expect(res.code).toBe(2);
      expect(res.stderr).toContain(message);
      expect(spy.calls()).toBe(0);
    },
  );

  it("a bare user ID is never echoed in the error", async () => {
    const res = await run(["queue-delete-user", "secret-user-77", "-p", "p", "-y"], {
      env: r2Env(),
      fetch: counting().fetch,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).not.toContain("secret-user-77");
  });

  it("add takes a user ID that is a subcommand name, or starts with -, after --", async () => {
    const r2 = new FakeR2();
    expect((await runQueue(r2, ["add", "list", "-p", "p", "-y"])).code).toBe(0);
    expect((await runQueue(r2, ["add", "-p", "p", "-y", "--", "--history"])).code).toBe(0);
    expect(parseQueue(r2.text(QUEUE) as string).map((r) => r.user_id)).toEqual([
      "list",
      "--history",
    ]);
  });

  it("add, list, cancel and history each run", async () => {
    const r2 = new FakeR2();
    const added = await runQueue(r2, ["add", "u-1", "-p", "p", "-y", "--json"]);
    expect(added.code).toBe(0);
    const id = JSON.parse(added.stdout).request.request_id as string;
    expect(added.stdout).not.toContain("--cancel");
    const listed = JSON.parse((await runQueue(r2, ["list", "--json"])).stdout);
    expect(listed.requests.map((r: { request_id: string }) => r.request_id)).toEqual([id]);
    const cancelled = await runQueue(r2, ["cancel", id, "--json"]);
    expect(JSON.parse(cancelled.stdout)).toMatchObject({ ok: true, status: "cancelled" });
    const history = await runQueue(r2, ["history", "--json"]);
    expect(JSON.parse(history.stdout)).toEqual({ ok: true, batches: [] });
  });

  it("the text hints name the subcommands", async () => {
    const r2 = new FakeR2();
    const added = await runQueue(r2, ["add", "u-1", "-p", "p", "-y"]);
    expect(added.stdout).toContain(
      "Cancel (until the job claims it): hapsu queue-delete-user cancel req_",
    );
    const missing = await runQueue(r2, ["cancel", "req_missing"]);
    expect(missing.stderr).toContain("See: hapsu queue-delete-user list");
  });

  it.each([
    [["cancel"], "cancel needs a <request-id>"],
    [["cancel", "r1", "r2"], 'unexpected argument "r2" with cancel'],
    [["list", "extra"], 'unexpected argument "extra" with list'],
    [["list", "--dry-run"], "--dry-run does not apply to list"],
    [["add"], "missing <user-id>"],
  ])("%j is a usage error", async (argv, message) => {
    const res = await run(["queue-delete-user", ...argv], {
      env: r2Env(),
      fetch: counting().fetch,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(message);
  });
});

describe("queue-delete-user: subcommand parsing edge cases (#346 review)", () => {
  const counting = () => {
    let calls = 0;
    const f: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 599 }));
    };
    return { fetch: f, calls: () => calls };
  };

  it.each(["constructor", "toString", "__proto__", "valueOf=abc", "hasOwnProperty"])(
    "add accepts the user ID %j (no inherited-key lookups)",
    async (id) => {
      const r2 = new FakeR2();
      const res = await runQueue(r2, ["add", id, "-p", "p", "-y"]);
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(parseQueue(r2.text(QUEUE) as string).map((r) => r.user_id)).toEqual([id]);
    },
  );

  it("add accepts a project named constructor", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["add", "u-1", "-p", "constructor", "-y"]);
    expect(res.code).toBe(0);
    expect(parseQueue(r2.text(QUEUE) as string)[0]?.project_id).toBe("constructor");
  });

  it.each(["constructor", "toString", "__proto__"])(
    "the legacy bare ID %j is refused without echoing it",
    async (id) => {
      const spy = counting();
      const res = await run(["queue-delete-user", id, "-p", "p", "-y"], {
        env: r2Env(),
        fetch: spy.fetch,
      });
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("hapsu queue-delete-user add <user-id> --project <project-id>");
      expect(res.stderr).not.toContain(id);
      expect(res.stderr).not.toContain("native code");
      expect(spy.calls()).toBe(0);
    },
  );

  it.each([["list"], ["history"], ["secret-user-77"]])(
    "the legacy `--project p -- %s` form is refused before any request, without echoing the ID",
    async (id) => {
      const spy = counting();
      const res = await run(["queue-delete-user", "--project", "p", "--json", "--", id], {
        env: r2Env(),
        fetch: spy.fetch,
      });
      expect(res.code).toBe(2);
      expect(res.stdout).toBe("");
      // The same redacted message for every ID: nothing of the argument is echoed.
      expect(res.stderr).toBe(
        'error: a subcommand must come before "--" (a bare user ID was removed); ' +
          "to queue a deletion use hapsu queue-delete-user add <user-id> --project <project-id>\n",
      );
      expect(res.stderr).not.toContain(id);
      expect(spy.calls()).toBe(0);
    },
  );

  it("the runbook order for a leading-dash ID queues it", async () => {
    const r2 = new FakeR2();
    const res = await runQueue(r2, ["add", "--project", "app-prod", "--yes", "--", "-legacy-id-9"]);
    expect(res.code).toBe(0);
    expect(parseQueue(r2.text(QUEUE) as string)[0]?.user_id).toBe("-legacy-id-9");
  });

  it("list --project p and add list still work", async () => {
    const r2 = new FakeR2();
    expect((await runQueue(r2, ["add", "list", "-p", "p", "-y"])).code).toBe(0);
    expect((await runQueue(r2, ["list", "--project", "p"])).code).toBe(0);
  });
});
