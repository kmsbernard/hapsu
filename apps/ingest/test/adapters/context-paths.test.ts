import { type ColumnDef, TABLES } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
import {
  CONTEXT_KEY_PATHS as MIXPANEL_CONTEXT_KEY_PATHS,
  DEVICE_ID_PATH as MIXPANEL_DEVICE_ID_PATH,
  EVENT_CONTEXT_KEY_PATHS as MIXPANEL_EVENT_CONTEXT_KEY_PATHS,
  GEO_PATH as MIXPANEL_GEO_PATH,
  GROUP_ID_PATH as MIXPANEL_GROUP_ID_PATH,
  GROUP_TYPE_PATH as MIXPANEL_GROUP_TYPE_PATH,
  IP_PATH as MIXPANEL_IP_PATH,
  PAGE_TITLE_PATH as MIXPANEL_PAGE_TITLE_PATH,
} from "../../src/adapters/mixpanel/context-keys.ts";
import {
  CONTEXT_KEY_PATHS,
  CURRENT_VIEW_NAME_PATH,
  EVENT_CONTEXT_KEY_PATHS,
  GEO_PATH,
  GROUP_ID_PATH,
  GROUP_TYPE_PATH,
  IP_PATH,
  PAGE_TITLE_PATH,
  SENDER_INFERRED_PATH,
} from "../../src/adapters/posthog/context-keys.ts";

// The context paths @hapsu/schema documents (and get_schema shows agents) are the ones the
// PostHog adapter actually writes.
const fields: readonly ColumnDef[] = TABLES.events.fields;
const documented = fields.find((c) => c.name === "context")?.paths ?? [];
const byPath = new Map(documented.map((p) => [p.path, p]));

const MOVED = [...CONTEXT_KEY_PATHS, ...EVENT_CONTEXT_KEY_PATHS];

/** PostHog keys a documented path names as its source. */
function posthogKeys(source: string | null): string[] {
  return source?.match(/\$[a-z_]+|\butm_[a-z]+/g) ?? [];
}

describe("documented context paths", () => {
  it.each(MOVED.map(([key, path]) => [key, path.join(".")]))(
    "%s is documented as a source of %s",
    (key, path) => {
      expect(posthogKeys(byPath.get(path)?.posthog ?? null)).toContain(key);
    },
  );

  it("documents the keys in the adapter's precedence order", () => {
    // Two keys can share a path; the first one present wins (context-keys.ts).
    const order = new Map<string, string[]>();
    for (const [key, path] of MOVED) {
      const joined = path.join(".");
      order.set(joined, [...(order.get(joined) ?? []), key]);
    }
    for (const [path, keys] of order) {
      expect(posthogKeys(byPath.get(path)?.posthog ?? null)).toEqual(keys);
    }
  });

  it("documents the paths normalize.ts fills by its own rules", () => {
    // "<key> on <event>": the key, then the event it is read from.
    expect(posthogKeys(byPath.get(CURRENT_VIEW_NAME_PATH.join("."))?.posthog ?? null)).toEqual([
      "$screen_name",
      "$screen",
    ]);
    expect(posthogKeys(byPath.get(GROUP_ID_PATH.join("."))?.posthog ?? null)).toEqual([
      "$group_key",
      "$groupidentify",
    ]);
    expect(posthogKeys(byPath.get(GROUP_TYPE_PATH.join("."))?.posthog ?? null)).toEqual([
      "$group_type",
      "$groupidentify",
    ]);
    // Un-prefixed, so named in words: only the event it is read from is a $-key.
    const title = byPath.get(PAGE_TITLE_PATH.join("."))?.posthog ?? null;
    expect(title).toBe("title on $pageview");
    expect(posthogKeys(byPath.get(IP_PATH.join("."))?.posthog ?? null)).toEqual(["$ip"]);
    for (const leaf of ["region", "city"]) {
      const geo = byPath.get([...GEO_PATH, leaf].join("."));
      expect(geo?.posthog).toBe("added by Hapsu");
      expect(geo?.segment).toBe("added by Hapsu");
    }
    const senderInferred = byPath.get(SENDER_INFERRED_PATH.join("."));
    expect(senderInferred?.type).toBe("boolean");
    expect(senderInferred?.posthog).toBe("added by Hapsu");
    expect(senderInferred?.segment).toBe("added by Hapsu");
    expect(senderInferred?.mixpanel).toBeNull();
    expect(senderInferred?.pii).toBe("none");
  });

  it("documents no PostHog source the adapter does not write", () => {
    const written = new Set([
      ...MOVED.map(([, path]) => path.join(".")),
      CURRENT_VIEW_NAME_PATH.join("."),
      GROUP_ID_PATH.join("."),
      GROUP_TYPE_PATH.join("."),
      PAGE_TITLE_PATH.join("."),
      IP_PATH.join("."),
      SENDER_INFERRED_PATH.join("."),
      ...["region", "city"].map((leaf) => [...GEO_PATH, leaf].join(".")),
    ]);
    for (const p of documented) {
      if (p.posthog !== null) expect(written.has(p.path), p.path).toBe(true);
    }
  });

  const MIXPANEL_MOVED = [...MIXPANEL_CONTEXT_KEY_PATHS, ...MIXPANEL_EVENT_CONTEXT_KEY_PATHS];

  it.each(MIXPANEL_MOVED.map(([key, path]) => [key, path.join(".")]))(
    "Mixpanel %s is documented as a source of %s",
    (key, path) => {
      expect(byPath.get(path)?.mixpanel).toBe(key);
    },
  );

  it("documents Mixpanel paths filled by route-specific rules and no extra Mixpanel sources", () => {
    expect(byPath.get(MIXPANEL_DEVICE_ID_PATH.join("."))?.mixpanel).toBe("$device_id");
    expect(byPath.get(MIXPANEL_GROUP_ID_PATH.join("."))?.mixpanel).toBe("$group_id on /groups");
    expect(byPath.get(MIXPANEL_GROUP_TYPE_PATH.join("."))?.mixpanel).toBe("$group_key on /groups");
    expect(byPath.get(MIXPANEL_PAGE_TITLE_PATH.join("."))?.mixpanel).toBe(
      "current_page_title on $mp_web_page_view",
    );
    expect(byPath.get(MIXPANEL_IP_PATH.join("."))?.mixpanel).toContain("ip (/track)");
    for (const leaf of ["region", "city"]) {
      expect(byPath.get([...MIXPANEL_GEO_PATH, leaf].join("."))?.mixpanel).toBe("added by Hapsu");
    }

    const written = new Set([
      ...MIXPANEL_MOVED.map(([, path]) => path.join(".")),
      MIXPANEL_DEVICE_ID_PATH.join("."),
      MIXPANEL_GROUP_ID_PATH.join("."),
      MIXPANEL_GROUP_TYPE_PATH.join("."),
      MIXPANEL_PAGE_TITLE_PATH.join("."),
      MIXPANEL_IP_PATH.join("."),
      ...["region", "city"].map((leaf) => [...MIXPANEL_GEO_PATH, leaf].join(".")),
    ]);
    for (const p of documented) {
      if (p.mixpanel !== null) expect(written.has(p.path), p.path).toBe(true);
    }
  });
});
