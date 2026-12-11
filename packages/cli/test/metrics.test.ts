// spec: 6.7.requirements
import { describe, expect, it } from "vitest";
import {
  CF_GRAPHQL,
  fetchPipelineDrops,
  formatPipelineDrops,
  PIPELINE_DROPS_QUERY,
  pipelineDropsJson,
  SAMPLED_COUNTS_NOTE,
} from "../src/cf/metrics.ts";
import { ANALYTICS_TOKEN, CF_ACCOUNT } from "./fake-cloudflare.ts";

const NOW = new Date("2026-11-29T12:00:00.000Z");
const PIPELINES = {
  events: { id: "pipe-events-id", name: "hapsu_t1_abc123_events_pipeline" },
  identity_edges: { id: "pipe-edges-id", name: "hapsu_t1_abc123_identity_edges_pipeline" },
};

/**
 * Exact response example from Cloudflare's Basin Pipelines Metrics & Analytics documentation:
 * https://developers.cloudflare.com/basin-pipelines/observability/metrics/
 * (pinned because live verification waits for an Account Analytics: Read token in M2).
 */
const DOCS_USER_ERRORS_EXAMPLE = [
  {
    count: 679,
    dimensions: {
      date: "2026-02-19",
      errorFamily: "deserialization",
      errorType: "missing_field",
    },
  },
  {
    count: 392,
    dimensions: {
      date: "2026-02-19",
      errorFamily: "deserialization",
      errorType: "type_mismatch",
    },
  },
  {
    count: 363,
    dimensions: {
      date: "2026-02-19",
      errorFamily: "deserialization",
      errorType: "parse_failure",
    },
  },
  {
    count: 44,
    dimensions: {
      date: "2026-02-19",
      errorFamily: "deserialization",
      errorType: "null_value",
    },
  },
];

describe("Basin Pipelines GraphQL drop metrics", () => {
  it("aggregates 30 days by error type without a date dimension", async () => {
    const metrics = await fetchPipelineDrops({
      accountId: CF_ACCOUNT,
      token: ANALYTICS_TOKEN,
      pipelines: { events: PIPELINES.events },
      now: NOW,
      hours: 720,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        expect(body.query).not.toMatch(/\bdate\b/);
        return Response.json({
          data: {
            viewer: {
              accounts: [
                {
                  pipelinesOperatorAdaptiveGroups: [{ sum: { recordsIn: 120, decodeErrors: 120 } }],
                  pipelinesUserErrorsAdaptiveGroups: ["missing", "type", "parse", "null"].map(
                    (errorType) => ({
                      count: 30,
                      dimensions: { errorFamily: "decode", errorType },
                    }),
                  ),
                },
              ],
            },
          },
        });
      },
    });
    expect(metrics?.pipelines.events).toMatchObject({ dropped: 120, truncated: false });
  });

  it("flags a breakdown that reaches its limit", async () => {
    const metrics = await fetchPipelineDrops({
      accountId: CF_ACCOUNT,
      token: ANALYTICS_TOKEN,
      pipelines: { events: PIPELINES.events },
      now: NOW,
      fetchImpl: async () =>
        Response.json({
          data: {
            viewer: {
              accounts: [
                {
                  pipelinesOperatorAdaptiveGroups: [],
                  pipelinesUserErrorsAdaptiveGroups: Array.from({ length: 100 }, (_, i) => ({
                    count: 1,
                    dimensions: { errorType: `error-${i}` },
                  })),
                },
              ],
            },
          },
        }),
    });
    expect(metrics?.pipelines.events?.truncated).toBe(true);
    expect(pipelineDropsJson(metrics)).toMatchObject({
      pipelines: { events: { truncated: true } },
    });
    if (!metrics) throw new Error("missing metrics");
    expect(formatPipelineDrops(metrics)).toContain("lower bounds");
  });
  it("parses the documented GraphQL response shape for both pipelines and formats output", async () => {
    const requests: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const body = (await req.json()) as { query: string; variables: Record<string, unknown> };
      requests.push({ url: req.url, auth: req.headers.get("authorization"), body });
      const pid = body.variables.pipelineId;
      if (pid === "pipe-events-id") {
        return Response.json({
          data: {
            viewer: {
              accounts: [
                {
                  pipelinesOperatorAdaptiveGroups: [
                    { sum: { bytesIn: 500_000, recordsIn: 5000, decodeErrors: 1478 } },
                  ],
                  pipelinesUserErrorsAdaptiveGroups: DOCS_USER_ERRORS_EXAMPLE,
                },
              ],
            },
          },
          errors: null,
        });
      }
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                pipelinesOperatorAdaptiveGroups: [
                  { sum: { bytesIn: 2400, recordsIn: 12, decodeErrors: 0 } },
                ],
                pipelinesUserErrorsAdaptiveGroups: [],
              },
            ],
          },
        },
        errors: null,
      });
    };

    const metrics = await fetchPipelineDrops({
      accountId: CF_ACCOUNT,
      token: ANALYTICS_TOKEN,
      pipelines: PIPELINES,
      now: NOW,
      hours: 24,
      fetchImpl,
    });

    expect(requests).toHaveLength(2);
    for (const r of requests) {
      expect(r.url).toBe(CF_GRAPHQL);
      expect(r.auth).toBe(`Bearer ${ANALYTICS_TOKEN}`);
      expect(r.body.query).toBe(PIPELINE_DROPS_QUERY);
      expect(r.body.variables).toMatchObject({
        accountTag: CF_ACCOUNT,
        datetimeStart: "2026-11-28T12:00:00.000Z",
        datetimeEnd: "2026-11-29T12:00:00.000Z",
      });
    }

    expect(metrics).toEqual({
      windowHours: 24,
      start: "2026-11-28T12:00:00.000Z",
      end: "2026-11-29T12:00:00.000Z",
      available: true,
      pipelines: {
        events: {
          pipelineId: "pipe-events-id",
          available: true,
          truncated: false,
          dropped: 1478,
          decodeErrors: 1478,
          recordsIn: 5000,
          byError: {
            "deserialization/missing_field": 679,
            "deserialization/type_mismatch": 392,
            "deserialization/parse_failure": 363,
            "deserialization/null_value": 44,
          },
        },
        identity_edges: {
          pipelineId: "pipe-edges-id",
          available: true,
          truncated: false,
          dropped: 0,
          decodeErrors: 0,
          recordsIn: 12,
          byError: {},
        },
      },
    });

    if (!metrics) throw new Error("expected metrics");
    expect(formatPipelineDrops(metrics)).toBe(
      "Pipeline drops (24h): events 1478 (deserialization/missing_field=679, deserialization/type_mismatch=392, deserialization/parse_failure=363, deserialization/null_value=44; records_in 5000, decode_errors 1478); identity_edges 0 (records_in 12, decode_errors 0)\n" +
        SAMPLED_COUNTS_NOTE,
    );
    expect(SAMPLED_COUNTS_NOTE).toMatch(/sampled estimates and may read 0 at low volume/);
    expect(pipelineDropsJson(metrics)).toMatchObject({
      window_hours: 24,
      available: true,
      pipelines: {
        events: { dropped: 1478, decode_errors: 1478, records_in: 5000 },
        identity_edges: { dropped: 0, decode_errors: 0, records_in: 12 },
      },
    });
  });

  it("sums repeated (errorFamily, errorType) rows across multiple dates in the window", async () => {
    const fetchImpl: typeof fetch = async () =>
      Response.json({
        data: {
          viewer: {
            accounts: [
              {
                pipelinesOperatorAdaptiveGroups: [
                  { sum: { recordsIn: 100, decodeErrors: 2 } },
                  { sum: { recordsIn: 200, decodeErrors: 3 } },
                ],
                pipelinesUserErrorsAdaptiveGroups: [
                  {
                    count: 2,
                    dimensions: {
                      date: "2026-11-28",
                      errorFamily: "deserialization",
                      errorType: "missing_field",
                    },
                  },
                  {
                    count: 3,
                    dimensions: {
                      date: "2026-11-29",
                      errorFamily: "deserialization",
                      errorType: "missing_field",
                    },
                  },
                ],
              },
            ],
          },
        },
        errors: null,
      });

    const metrics = await fetchPipelineDrops({
      accountId: CF_ACCOUNT,
      token: ANALYTICS_TOKEN,
      pipelines: { events: PIPELINES.events },
      now: NOW,
      hours: 48,
      fetchImpl,
    });

    expect(metrics?.pipelines.events).toMatchObject({
      available: true,
      dropped: 5,
      decodeErrors: 5,
      recordsIn: 300,
      byError: { "deserialization/missing_field": 5 },
    });
  });

  it("treats empty viewer.accounts as unavailable, never as zero drops", async () => {
    const fetchImpl: typeof fetch = async () =>
      Response.json({ data: { viewer: { accounts: [] } }, errors: null });

    const metrics = await fetchPipelineDrops({
      accountId: CF_ACCOUNT,
      token: ANALYTICS_TOKEN,
      pipelines: PIPELINES,
      now: NOW,
      fetchImpl,
    });

    if (!metrics) throw new Error("expected metrics");
    expect(metrics.available).toBe(false);
    expect(pipelineDropsJson(metrics)).toMatchObject({
      pipelines: {
        events: { available: false, dropped: null, decode_errors: null, records_in: null },
        identity_edges: { available: false, dropped: null, decode_errors: null, records_in: null },
      },
    });
    expect(metrics.reason).toContain("Account > Account Analytics > Read");
    expect(formatPipelineDrops(metrics)).toContain("unavailable");
    expect(formatPipelineDrops(metrics)).toContain("HAPSU_ANALYTICS_TOKEN");
  });

  it("reports HTTP 403, GraphQL errors and network errors cleanly without leaking token or account", async () => {
    const cases: [string, typeof fetch][] = [
      ["HTTP 403", async () => new Response("forbidden", { status: 403 })],
      [
        "GraphQL authorization error",
        async () =>
          Response.json({
            data: null,
            errors: [
              {
                message: `account ${CF_ACCOUNT} token ${ANALYTICS_TOKEN} does not have access to the path`,
              },
            ],
          }),
      ],
      [
        "network error",
        async () => {
          throw new Error(`connect failed for ${ANALYTICS_TOKEN} on ${CF_ACCOUNT}`);
        },
      ],
    ];

    for (const [, fetchImpl] of cases) {
      const metrics = await fetchPipelineDrops({
        accountId: CF_ACCOUNT,
        token: ANALYTICS_TOKEN,
        pipelines: { events: PIPELINES.events },
        now: NOW,
        fetchImpl,
        retry: { sleep: async () => {} },
      });
      if (!metrics) throw new Error("expected metrics");
      expect(metrics.available).toBe(false);
      const formatted = formatPipelineDrops(metrics);
      expect(formatted).toContain("unavailable");
      expect(formatted).not.toContain(ANALYTICS_TOKEN);
      expect(formatted).not.toContain(CF_ACCOUNT);
    }
  });

  it("returns null without calling GraphQL when the instance has no pipelines", async () => {
    let called = false;
    const metrics = await fetchPipelineDrops({
      accountId: CF_ACCOUNT,
      token: ANALYTICS_TOKEN,
      pipelines: {},
      now: NOW,
      fetchImpl: async () => {
        called = true;
        return new Response();
      },
    });
    expect(metrics).toBeNull();
    expect(called).toBe(false);
  });
});
