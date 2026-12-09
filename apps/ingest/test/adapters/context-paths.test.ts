import { type ColumnDef, TABLES } from "@hapsu/schema";
import { describe, expect, it } from "vitest";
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
});
