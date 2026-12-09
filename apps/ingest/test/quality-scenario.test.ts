// Analysis quality check (harness/quality/README.md): one simulated app, rendered as each
// protocol's SDK traffic, replayed through the real Worker at each request's own send time.
// Every commit this asserts the checks that need no SQL engine (every call stored once, on the
// right person, at the right time); `pnpm harness quality` also takes the rows out and runs the
// documented SQL over them.
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  buildScenario,
  CI_PERSONS,
  deliver,
  QUALITY_RENDERERS,
  type QualityDump,
  runRowChecks,
  type StoredEdge,
  type StoredEvent,
} from "@hapsu/harness/quality";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clearIsolateQuotaGate } from "../src/quota/gate.ts";
import { captureLogs, fakeStreams, ORIGIN } from "./shell/helpers.ts";

interface QualityConfig {
  readonly qualityPersons?: number;
  readonly qualitySeed?: number;
  readonly qualityDump?: boolean;
  readonly qualityProtocol?: string;
}
const cfg = JSON.parse(
  (env as unknown as { HARNESS_TEST_CONFIG?: string }).HARNESS_TEST_CONFIG ?? "{}",
) as QualityConfig;

// One fake clock for the whole file, installed before the first request. The Worker's
// per-isolate quota gate keeps the `Date.now` it was created with (quota/gate.ts). With a fake
// clock per test, the gate made in the first test kept reading that test's last time, the quota
// object (on the second test's clock) answered with an hour that had "already ended", and the
// gate asked again without end: the second protocol hung (seen 2026-12-09).
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => {
  vi.useRealTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("analysis quality: the stored rows answer for what the simulated app did", () => {
  const scenario = buildScenario({
    persons: cfg.qualityPersons ?? CI_PERSONS,
    ...(cfg.qualitySeed !== undefined ? { seed: cfg.qualitySeed } : {}),
  });
  const renderers = QUALITY_RENDERERS.filter(
    (r) => !cfg.qualityProtocol || r.protocol === cfg.qualityProtocol,
  );

  it.for(renderers.map((r) => [r.protocol, r] as const))(
    "%s",
    { timeout: 600_000 },
    async ([, renderer], { task }) => {
      const batches = deliver(scenario, renderer.delivery);
      // Multiple renderers may share a write key (e.g. `posthog` and `posthog-v1`); clearing the
      // isolate gate prevents an earlier renderer's future `expiresAt` from rejecting grants once
      // the next renderer rewinds the fake clock back to `scenario.startMs`.
      clearIsolateQuotaGate();
      const streams = fakeStreams();
      const logs = captureLogs();
      // The replay sends weeks of traffic in seconds; the limiters count in real time.
      vi.spyOn(env.IP_RATE_LIMITER, "limit").mockResolvedValue({ success: true });
      vi.spyOn(env.KEY_RATE_LIMITER, "limit").mockResolvedValue({ success: true });
      vi.spyOn(env.KEY_BYTES_LIMITER, "limit").mockResolvedValue({ success: true });

      const statuses: Record<string, number> = {};
      let requestCount = 0;
      for (const batch of batches) {
        vi.setSystemTime(new Date(batch.sendAt));
        const rendered = renderer.render(batch);
        const requests = Array.isArray(rendered) ? rendered : [rendered];
        const { device } = batch;
        for (const request of requests) {
          requestCount++;
          const res = await SELF.fetch(`${ORIGIN}${request.path}`, {
            method: "POST",
            body: typeof request.body === "string" ? request.body : JSON.stringify(request.body),
            headers: { ...request.headers, "cf-connecting-ip": device.ip },
            cf:
              device.country === null
                ? { country: "US", region: "Virginia", city: "Ashburn" }
                : { country: device.country, region: "x", city: "x" },
          } as RequestInit);
          await res.arrayBuffer();
          statuses[res.status] = (statuses[res.status] ?? 0) + 1;
        }
      }

      const refused: Record<string, number> = {};
      for (const line of logs.requestLines()) {
        for (const group of [line.rejected, line.discarded]) {
          for (const [reason, count] of Object.entries(group ?? {})) {
            refused[reason] = (refused[reason] ?? 0) + (count as number);
          }
        }
      }
      const events = streams.eventRows as unknown as StoredEvent[];
      const edges = streams.edgeRows as unknown as StoredEdge[];
      const rowChecks = runRowChecks({
        scenario,
        renderer,
        batches,
        events,
        edges,
        statuses,
        refused,
      });

      const dump: QualityDump = {
        protocol: renderer.protocol,
        persons: scenario.persons.length,
        seed: scenario.seed,
        requests: requestCount,
        statuses,
        rowChecks,
        ...(cfg.qualityDump ? { events, edges } : {}),
      };
      // Read by the Node-side reporter (harness/reporters/quality-reporter.ts).
      (task.meta as { qualityDump?: QualityDump }).qualityDump = dump;

      // Issue #67: backend events with both IDs reach the edge stream as `observed` edges where
      // the server SDK has an anonymous-ID field (Segment, Mixpanel) and nowhere else, and every
      // row lands where the identity prediction says (no-reset handover included). Strict: never
      // a known gap.
      const observed = edges.filter((e) => e.edge_type === "observed").length;
      if (renderer.traits.serverAnonymousId) expect(observed).toBeGreaterThan(0);
      else expect(observed).toBe(0);
      for (const id of ["r12", "r13"]) {
        expect(rowChecks.find((c) => c.id === id)?.outcome, id).toBe("PASS");
      }

      const failed = rowChecks.filter((c) => c.outcome === "FAIL" || c.outcome === "GAP_CLOSED");
      expect(
        failed.map(
          (c) => `${c.id} ${c.title}: got ${JSON.stringify(c.got)}, want ${JSON.stringify(c.want)}`,
        ),
      ).toEqual([]);
    },
  );
});
