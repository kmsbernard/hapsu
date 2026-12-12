// spec: 6.9.mixpanel
/**
 * Pins the bytes the PostHog import writes to R2. The values were recorded from the code as it was
 * before the import core learned about a second source (#230). Changing one orphans the watermarks,
 * profiles and chunk ledger entries of existing installations, so never update them to match new
 * output. The one exception is a deliberate `NORMALIZATION_VERSION` bump: that version is a column of
 * every staged row, so it changes the chunk IDs.
 */
import { describe, expect, it } from "vitest";
import type { ObjectStore, StoredObject } from "../src/gdpr/store.ts";
import {
  type PostHogImportScope,
  profileKey,
  runLockKey,
  scopeHash,
  verifyDayKey,
  verifyReportKey,
  writeImportProfile,
  writeVerifyDayBaseline,
} from "../src/import/scope.ts";
import { ImportStager } from "../src/import/stage.ts";
import { advanceWatermark, watermarkKey } from "../src/import/watermark.ts";

const SCOPE = {
  posthogHost: "https://us.posthog.com",
  posthogProjectId: "12345",
  hapsuProjectId: "my-app",
} as const;
const NOW = new Date("2026-06-20T12:00:00.000Z");
const PRIVACY = { collectIp: false, collectUserAgent: true, stripUrlQuery: false } as const;

class RecordingStore implements ObjectStore {
  readonly objects = new Map<string, Buffer>();
  describe(key: string): string {
    return `mem:${key}`;
  }
  async get(key: string): Promise<StoredObject | null> {
    const data = this.objects.get(key);
    return data ? { data, etag: "e" } : null;
  }
  async put(key: string, data: string | Uint8Array): Promise<string> {
    this.objects.set(key, Buffer.from(data as Uint8Array));
    return "e";
  }
  text(key: string): string {
    return this.objects.get(key)?.toString("utf-8") ?? "";
  }
}

function event(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uuid: `018f0000-0000-7000-8000-00000000000${n}`,
    event: "Order Completed",
    distinct_id: "user-1",
    timestamp: `2026-06-1${n}T10:00:00.000Z`,
    created_at: `2026-06-1${n}T10:00:01.000Z`,
    properties: JSON.stringify({ $lib: "web", amount: n, $geoip_country_code: "KR" }),
    ...extra,
  };
}

describe.each<[string, PostHogImportScope]>([
  ["a scope without source", SCOPE],
  ["source: posthog", { source: "posthog", ...SCOPE }],
])("PostHog bytes in R2, %s", (_label, scope) => {
  it("keeps the scope hash and every R2 key", () => {
    expect({
      hash: scopeHash(scope),
      verifyDay: verifyDayKey(scope, "2026-06-10"),
      profile: profileKey(scope),
      watermark: watermarkKey(scope),
      lock: runLockKey(),
      report: verifyReportKey("run-1"),
    }).toEqual({
      hash: "de065dc3b715c388e994",
      verifyDay: "verify/de065dc3b715c388e994/2026-06-10.json",
      profile: "profiles/de065dc3b715c388e994.json",
      watermark: "watermarks/posthog-12345-my_app-de065dc3b715c388e994.json",
      lock: "locks/active-run.json",
      report: "reports/run-1-verify.json",
    });
  });

  it("keeps the profile, watermark and baseline JSON byte for byte", async () => {
    const store = new RecordingStore();
    await writeImportProfile(store, scope, {
      privacy: PRIVACY,
      batch_days: 5,
      export_lookback_days: 1,
      last_run_id: "run-1",
      updated_at: NOW.toISOString(),
    });
    await advanceWatermark(store, {
      ...scope,
      coveredFromDay: "2026-06-10",
      completedThroughDay: "2026-06-14",
      runId: "run-1",
      now: NOW,
    });
    await writeVerifyDayBaseline(store, scope, {
      day: "2026-06-10",
      run_id: "run-1-b001",
      staged_at: NOW.toISOString(),
      normalizer_version: 2,
      privacy: PRIVACY,
      source_counts: { a: 2 },
      explained_loss: { a: 1 },
      expected_distinct: { a: 1 },
    });
    expect(store.text(profileKey(scope))).toBe(`{
  "format": "hapsu-import-profile",
  "version": 1,
  "source": "posthog",
  "posthog_host": "https://us.posthog.com",
  "posthog_project_id": "12345",
  "project_id": "my-app",
  "privacy": {
    "collectIp": false,
    "collectUserAgent": true,
    "stripUrlQuery": false
  },
  "batch_days": 5,
  "export_lookback_days": 1,
  "last_run_id": "run-1",
  "updated_at": "2026-06-20T12:00:00.000Z"
}
`);
    expect(store.text(watermarkKey(scope))).toBe(`{
  "format": "hapsu-import-watermark",
  "version": 1,
  "source": "posthog",
  "posthog_project_id": "12345",
  "posthog_host": "https://us.posthog.com",
  "project_id": "my-app",
  "last_completed_day": "2026-06-14",
  "last_run_id": "run-1",
  "updated_at": "2026-06-20T12:00:00.000Z"
}
`);
    expect(store.text(verifyDayKey(scope, "2026-06-10"))).toBe(`{
  "format": "hapsu-verify-day",
  "version": 1,
  "day": "2026-06-10",
  "run_id": "run-1-b001",
  "staged_at": "2026-06-20T12:00:00.000Z",
  "normalizer_version": 2,
  "privacy": {
    "collectIp": false,
    "collectUserAgent": true,
    "stripUrlQuery": false
  },
  "source_counts": {
    "a": 2
  },
  "explained_loss": {
    "a": 1
  },
  "expected_distinct": {
    "a": 1
  }
}
`);
  });
});

// A chunk ID is the SHA-256 of the uncompressed rows, so this pins the staged bytes as well.
it("keeps PostHog chunk IDs and the manifest JSON", async () => {
  const store = new RecordingStore();
  const stager = new ImportStager({
    runId: "run-1-b001",
    projectId: "my-app",
    allowedWindow: { earliestDay: "2025-06-20", latestClosedDay: "2026-06-17" },
    privacy: PRIVACY,
    store,
  });
  for (const e of [
    event(2),
    event(1),
    event(1, {
      uuid: "018f0000-0000-7000-8000-000000000009",
      event: "$identify",
      properties: JSON.stringify({ $lib: "web", $anon_distinct_id: "anon-1" }),
    }),
  ]) {
    await stager.addEvent(e);
  }
  await stager.finalize();
  expect(store.text("run-1-b001/manifest.json")).toBe(`{
  "format": "hapsu-import-manifest",
  "version": 1,
  "run_id": "run-1-b001",
  "source": "posthog",
  "project_id": "my-app",
  "days": {
    "2026-06-11": {
      "events": [
        {
          "chunk_id": "20260611-ev-cd9d729bdcc72708",
          "key": "run-1-b001/chunks/20260611-ev-cd9d729bdcc72708.jsonl.gz",
          "rows": 2
        }
      ],
      "identity_edges": [
        {
          "chunk_id": "20260611-ed-988780b9f557f505",
          "key": "run-1-b001/chunks/20260611-ed-988780b9f557f505.jsonl.gz",
          "rows": 1
        }
      ]
    },
    "2026-06-12": {
      "events": [
        {
          "chunk_id": "20260612-ev-8249815342b58792",
          "key": "run-1-b001/chunks/20260612-ev-8249815342b58792.jsonl.gz",
          "rows": 1
        }
      ]
    }
  }
}
`);
});
