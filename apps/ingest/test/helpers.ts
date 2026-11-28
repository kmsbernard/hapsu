import type { Pipeline, PipelineRecord } from "cloudflare:pipelines";
import type { EventsRow, IdentityEdgesRow } from "@hapsu/schema";

export function eventRow(overrides: Partial<EventsRow> = {}): EventsRow {
  return {
    project_id: "proj_1",
    event_id: "evt-1",
    received_at: "2026-11-29T00:00:00.000Z",
    occurred_at: "2026-11-29T00:00:00.000Z",
    time_basis: "received",
    event_kind: "track",
    event_name: "Order Completed",
    distinct_id: "user-1",
    distinct_id_kind: "user",
    platform: "server",
    properties: {},
    context: {},
    source_protocol: "segment",
    normalization_version: 1,
    ...overrides,
  };
}

export function edgeRow(overrides: Partial<IdentityEdgesRow> = {}): IdentityEdgesRow {
  return {
    project_id: "proj_1",
    from_id: "anon-1",
    to_id: "user-1",
    received_at: "2026-11-29T00:00:00.000Z",
    occurred_at: "2026-11-29T00:00:00.000Z",
    event_id: "evt-1",
    edge_type: "identify",
    source_protocol: "segment",
    normalization_version: 1,
    ...overrides,
  };
}

/** Records every `send()` call; fails the calls whose 0-based numbers are in `failOn`. */
export class FakeStream implements Pipeline {
  readonly calls: PipelineRecord[][] = [];
  constructor(readonly failOn: ReadonlySet<number> = new Set()) {}

  async send(records: PipelineRecord[]): Promise<void> {
    const call = this.calls.length;
    this.calls.push(records);
    if (this.failOn.has(call)) throw new Error(`stream unavailable (call ${call})`);
  }

  get records(): PipelineRecord[] {
    return this.calls.flat();
  }
}

export function utf8(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
