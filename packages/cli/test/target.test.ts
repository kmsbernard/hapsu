/**
 * resolveTarget's bucket decision table (#333): `--name`, `--bucket`, `HAPSU_INSTANCE` and the
 * bucket environment names, row by row. No API call is made: an instance's bucket is its name.
 */

import { describe, expect, it } from "vitest";
import { checkTargetFlags, resolveTarget } from "../src/config.ts";
import { parseIndex } from "../src/gdpr/queue.ts";

const ACCOUNT = { CLOUDFLARE_ACCOUNT_ID: "acct" };
const BASIN = { bucket: ["BASIN_BUCKET"] };

type Row = {
  name: string;
  flags: { name?: string; bucket?: string };
  env: Record<string, string>;
  extra?: { bucket: string[] };
  bucket?: string;
  error?: RegExp;
};

const ROWS: Row[] = [
  { name: "--name", flags: { name: "hapsu-prod" }, env: {}, bucket: "hapsu-prod" },
  { name: "--name is trimmed", flags: { name: " hapsu-prod " }, env: {}, bucket: "hapsu-prod" },
  {
    name: "--name with --bucket",
    flags: { name: "hapsu-prod", bucket: "b" },
    env: {},
    error: /use --name or --bucket, not both/,
  },
  { name: "invalid --name", flags: { name: "prod" }, env: {}, error: /refusing instance name/ },
  {
    name: "empty --name never falls back to the environment",
    flags: { name: "" },
    env: { HAPSU_BUCKET: "my-data", HAPSU_INSTANCE: "hapsu-dev" },
    error: /refusing instance name/,
  },
  {
    name: "whitespace --name never falls back to the environment",
    flags: { name: "  " },
    env: { HAPSU_BUCKET: "my-data" },
    error: /refusing instance name/,
  },
  {
    name: "empty --name with --bucket",
    flags: { name: "", bucket: "my-data" },
    env: {},
    error: /use --name or --bucket, not both/,
  },
  {
    name: "whitespace --name with --bucket",
    flags: { name: " ", bucket: "my-data" },
    env: {},
    error: /use --name or --bucket, not both/,
  },
  { name: "--bucket", flags: { bucket: "my-data" }, env: {}, bucket: "my-data" },
  {
    name: "blank --bucket never falls back to the environment",
    flags: { bucket: " " },
    env: { HAPSU_BUCKET: "my-data", HAPSU_INSTANCE: "hapsu-prod" },
    error: /--bucket needs a bucket name/,
  },
  { name: "HAPSU_BUCKET", flags: {}, env: { HAPSU_BUCKET: "my-data" }, bucket: "my-data" },
  {
    name: "BASIN_BUCKET (tool)",
    flags: {},
    env: { BASIN_BUCKET: "basin-data", HAPSU_BUCKET: "other" },
    extra: BASIN,
    bucket: "basin-data",
  },
  {
    name: "HAPSU_INSTANCE",
    flags: {},
    env: { HAPSU_INSTANCE: "hapsu-prod" },
    bucket: "hapsu-prod",
  },
  {
    name: "HAPSU_INSTANCE and HAPSU_BUCKET agree",
    flags: {},
    env: { HAPSU_INSTANCE: "hapsu-prod", HAPSU_BUCKET: "hapsu-prod" },
    bucket: "hapsu-prod",
  },
  {
    name: "HAPSU_BUCKET keeps its precedence over HAPSU_INSTANCE",
    flags: {},
    env: { HAPSU_INSTANCE: "hapsu-prod", HAPSU_BUCKET: "my-data" },
    bucket: "my-data",
  },
  {
    name: "BASIN_BUCKET keeps its precedence over HAPSU_INSTANCE (tool)",
    flags: {},
    env: { HAPSU_INSTANCE: "hapsu-prod", BASIN_BUCKET: "my-data" },
    extra: BASIN,
    bucket: "my-data",
  },
  {
    name: "HAPSU_INSTANCE is not checked when a bucket variable is set",
    flags: {},
    env: { HAPSU_INSTANCE: "Prod", HAPSU_BUCKET: "my-data" },
    bucket: "my-data",
  },
  {
    name: "invalid HAPSU_INSTANCE",
    flags: {},
    env: { HAPSU_INSTANCE: "Prod" },
    error: /refusing instance name/,
  },
  {
    name: "--name wins over the environment",
    flags: { name: "hapsu-prod" },
    env: { HAPSU_INSTANCE: "hapsu-dev", HAPSU_BUCKET: "my-data" },
    bucket: "hapsu-prod",
  },
  {
    name: "--bucket wins over the environment",
    flags: { bucket: "my-data" },
    env: { HAPSU_INSTANCE: "hapsu-dev", HAPSU_BUCKET: "other" },
    bucket: "my-data",
  },
];

describe("resolveTarget: bucket", () => {
  for (const row of ROWS) {
    it(row.name, () => {
      const resolve = () => resolveTarget(row.flags, { ...ACCOUNT, ...row.env }, row.extra);
      if (row.error) {
        expect(resolve).toThrow(row.error);
        return;
      }
      expect(resolve().target).toEqual({ accountId: "acct", bucket: row.bucket });
    });
  }

  it("nothing set: the missing list names every source", () => {
    expect(resolveTarget({}, ACCOUNT).missing).toEqual([
      "bucket: --name, --bucket, HAPSU_BUCKET or HAPSU_INSTANCE",
    ]);
    expect(resolveTarget({}, ACCOUNT, BASIN).missing).toEqual([
      "bucket: --name, --bucket, BASIN_BUCKET / HAPSU_BUCKET or HAPSU_INSTANCE",
    ]);
  });

  it("checkTargetFlags: refuses both flags on presence, accepts either alone", () => {
    expect(() => checkTargetFlags({ name: "", bucket: "" })).toThrow(/not both/);
    expect(() => checkTargetFlags({ name: "hapsu-prod" })).not.toThrow();
    expect(() => checkTargetFlags({ bucket: "b" })).not.toThrow();
    expect(() => checkTargetFlags({})).not.toThrow();
  });
});

describe("parseIndex: optional batch fields", () => {
  const doc = (batch: Record<string, unknown>) =>
    JSON.stringify({ format: "hapsu-gdpr-index", version: 1, open_batch: null, batches: [batch] });

  it("keeps created_at, finished_at and carry_over as the job writes them", () => {
    const parsed = parseIndex(
      doc({
        batch_id: "b1",
        status: "done",
        request_ids: ["r1"],
        created_at: "2026-12-13T18:37:00Z",
        finished_at: "2026-12-13T18:52:10Z",
        carry_over: true,
        carried_by: null,
      }),
    );
    expect(parsed.batches[0]).toEqual({
      batch_id: "b1",
      status: "done",
      request_ids: ["r1"],
      created_at: "2026-12-13T18:37:00Z",
      finished_at: "2026-12-13T18:52:10Z",
      carry_over: true,
    });
  });

  it("keeps finished_at null for an open batch, and leaves absent or mistyped fields out", () => {
    expect(
      parseIndex(doc({ batch_id: "b1", status: "open", request_ids: [], finished_at: null }))
        .batches[0],
    ).toEqual({ batch_id: "b1", status: "open", request_ids: [], finished_at: null });
    expect(
      parseIndex(doc({ batch_id: "b1", request_ids: [], created_at: 5, carry_over: "yes" }))
        .batches[0],
    ).toEqual({ batch_id: "b1", status: "unknown", request_ids: [] });
  });
});
