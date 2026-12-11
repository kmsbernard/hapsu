import { describe, expect, it } from "vitest";
import { createToolRegistry } from "../../src/tools/index.ts";
import {
  inferKeys,
  isSensitiveKey,
  keyWords,
  MAX_KEYS,
  sensitiveValueKind,
} from "../../src/tools/property-keys.ts";
import { context, expectSuccess, fakeEngine, rowsResult } from "./helpers.ts";

const byKey = (values: unknown[], column: "properties" | "traits" | "context" = "properties") =>
  Object.fromEntries(inferKeys(values, column).keys.map((k) => [k.key, k]));

describe("type inference", () => {
  const keys = byKey([
    JSON.stringify({ plan: "pro", qty: 2, price: 9.5, trial: true, tags: ["a"], meta: { v: 1 } }),
    JSON.stringify({ plan: "free", qty: 3, price: 10, trial: false, tags: [], meta: {} }),
    JSON.stringify({ plan: null, qty: 4, price: 1.25 }),
    JSON.stringify({ mixed: "x" }),
  ]);

  it("recommends the getter for the observed type", () => {
    expect(keys.plan).toMatchObject({
      types: "string:2,null:1",
      getter: "json_get_str(properties, 'plan')",
    });
    expect(keys.qty).toMatchObject({
      types: "integer:3",
      getter: "json_get_int(properties, 'qty')",
    });
    expect(keys.trial).toMatchObject({
      types: "boolean:2",
      getter: "json_get_bool(properties, 'trial')",
    });
  });

  it("reads integers and decimals together as float", () => {
    expect(keys.price).toMatchObject({
      types: "float:2,integer:1",
      getter: "json_get_float(properties, 'price')",
    });
  });

  it("reports nested keys as paths with multi-argument getters", () => {
    expect(keys["meta.v"]).toMatchObject({
      path: ["meta", "v"],
      getter: "json_get_int(properties, 'meta', 'v')",
    });
    // An empty object is reported as the object itself, with no scalar getter.
    expect(keys.meta).toMatchObject({ types: "object:1", getter: null });
  });

  it("gives arrays no getter and hides their contents", () => {
    expect(keys.tags).toMatchObject({
      types: "array:2",
      getter: null,
      examples: ["[1 items]", "[0 items]"],
    });
  });

  it("computes fill rate over parsed rows, ignoring nulls", () => {
    expect(keys.qty?.fill_rate).toBe(0.75);
    expect(keys.plan?.fill_rate).toBe(0.5);
    expect(keys.mixed?.fill_rate).toBe(0.25);
  });

  it("sorts by fill rate, then key", () => {
    const order = inferKeys(
      [JSON.stringify({ b: 1, a: 1 }), JSON.stringify({ a: 2 })],
      "properties",
    ).keys.map((k) => k.key);
    expect(order).toEqual(["a", "b"]);
  });

  it("uses the most frequent type for mixed scalars and shows the mix", () => {
    const k = byKey([{ v: "1" }, { v: "2" }, { v: 3 }]).v;
    expect(k).toMatchObject({
      types: "string:2,integer:1",
      getter: "json_get_str(properties, 'v')",
    });
  });

  it("counts unparseable, non-object and NULL values separately", () => {
    const inf = inferKeys(["{bad", "[1,2]", "7", null, JSON.stringify({ a: 1 })], "traits");
    expect(inf).toMatchObject({ sampledRows: 5, unparseableRows: 3, nullRows: 1 });
    expect(inf.keys[0]).toMatchObject({ key: "a", fill_rate: 1 });
  });

  it("accepts already-parsed objects from the engine", () => {
    expect(byKey([{ a: "x" }]).a?.getter).toBe("json_get_str(properties, 'a')");
  });

  it("escapes quotes in key names and omits getters for unsafe keys", () => {
    const keys2 = byKey([{ "it's": 1, "a\\b": 2 }]);
    expect(keys2["it's"]?.getter).toBe("json_get_int(properties, 'it''s')");
    expect(keys2["a\\b"]?.getter).toBeNull();
  });

  it("stops at MAX_KEYS paths and says so", () => {
    const wide = Object.fromEntries(Array.from({ length: MAX_KEYS + 5 }, (_, i) => [`k${i}`, i]));
    const inf = inferKeys([wide], "properties");
    expect(inf.keys).toHaveLength(MAX_KEYS);
    expect(inf.keyLimitReached).toBe(true);
  });

  it("keeps at most three distinct examples", () => {
    const k = byKey([{ c: "a" }, { c: "a" }, { c: "b" }, { c: "c" }, { c: "d" }]).c;
    expect(k?.examples).toEqual(["a", "b", "c"]);
  });
});

describe("PII protection for examples", () => {
  it.each([
    ["email", true],
    ["userEmail", true],
    ["$email", true],
    ["phone_number", true],
    ["first_name", true],
    ["firstName", true],
    ["name", true],
    ["user_id", true],
    ["userId", true],
    ["deviceId", true],
    ["advertisingId", true],
    ["ip", true],
    ["$ip", true],
    ["latitude", true],
    ["password", true],
    ["accessToken", true],
    ["session_id", true],
    ["product_id", true],
    ["plan", false],
    ["price", false],
    ["$screen_name", false],
    ["product_name", false],
    ["currency", false],
    ["model", false],
  ])("key %s sensitive=%s", (key, expected) => {
    expect(isSensitiveKey(key)).toBe(expected);
  });

  it("splits key names into words", () => {
    expect(keyWords("$userEmailAddress")).toEqual(["user", "email", "address"]);
    expect(keyWords("HTTPServerIPAddress")).toEqual(["http", "server", "ip", "address"]);
    expect(keyWords("HTTPReferrer")).toEqual(["http", "referrer"]);
    expect(keyWords("os-version_2")).toEqual(["os", "version", "2"]);
  });

  it.each([
    ["kim@example.com", "email"],
    ["contact: kim@example.co.kr", "email"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", "jwt"],
    ["123e4567-e89b-12d3-a456-426614174000", "uuid"],
    ["203.0.113.7", "ip"],
    ["2001:db8::1", "ip"],
    ["+82 10-1234-5678", "number"],
    ["010-1234-5678", "number"],
    ["4111 1111 1111 1111", "number"],
    ["555-1234", "phone"],
    ["sk_live_51HxYzAbCdEfGhIjKlMnOp", "token"],
    ["pro", null],
    ["2026-11-29", null],
    ["10:00:00", null],
    ["1.2.3", null],
    ["Purchase Completed", null],
    ["결제 완료", null],
  ])("value %j -> %s", (value, kind) => {
    expect(sensitiveValueKind(value)).toBe(kind);
  });

  it("redacts every example of a sensitive key but keeps its type and getter", () => {
    const k = byKey([{ email: "a@b.co" }, { email: "c@d.co" }]).email;
    expect(k).toMatchObject({
      examples: [],
      examples_redacted: "key",
      types: "string:2",
      getter: "json_get_str(properties, 'email')",
      fill_rate: 1,
    });
  });

  it.each(["properties", "context", "traits"] as const)(
    "propagates sensitive ancestors in %s",
    (column) => {
      const keys = byKey(
        [
          {
            address: { line1: "42 Secret Lane" },
            password: { value: "hunter2" },
            user: { first: "Alice", device: { model: "Alice's phone" } },
            meta: { secret: { nested: { payload: { value: "hidden" } } } },
            device: { model: { owner: "Alice" }, name: "Alice's phone" },
          },
        ],
        column,
      );
      for (const key of Object.values(keys)) {
        expect(key.examples, key.key).toEqual([]);
        expect(key.examples_redacted, key.key).toBe("key");
        expect(key.fill_rate).toBe(1);
        expect(key.types).toBe("string:1");
      }
    },
  );

  it("keeps exact non-personal context paths without allowing sensitive descendants", () => {
    const keys = byKey(
      [
        {
          device: { model: "Pixel", manufacturer: "Google", type: "Mobile", id: "hidden" },
          os: { name: "Android" },
          app: { name: "Demo" },
          library: { name: "analytics" },
        },
      ],
      "context",
    );
    for (const path of [
      "device.model",
      "device.manufacturer",
      "device.type",
      "os.name",
      "app.name",
      "library.name",
    ]) {
      expect(keys[path]?.examples_redacted).toBeNull();
      expect(keys[path]?.examples).toHaveLength(1);
    }
    expect(keys["device.id"]?.examples).toEqual([]);
  });

  it("redacts sensitive values under harmless keys", () => {
    const keys = byKey([
      {
        note: "mail me at kim@example.com",
        big: 821012345678,
        small: 42,
        url: "https://x.io/p?email=a@b.c#t",
      },
    ]);
    expect(keys.note?.examples).toEqual(["<redacted:email>"]);
    expect(keys.big?.examples).toEqual(["<redacted:number>"]);
    expect(keys.small?.examples).toEqual([42]);
    expect(keys.url?.examples).toEqual(["https://x.io/p?…"]);
  });

  it("redacts all string examples in traits, keeping numbers and booleans", () => {
    const keys = byKey([{ plan: "pro", seats: 3, vip: true }], "traits");
    expect(keys.plan?.examples).toEqual(["<redacted:traits>"]);
    expect(keys.seats?.examples).toEqual([3]);
    expect(keys.vip?.examples).toEqual([true]);
  });

  it("cuts long strings", () => {
    const k = byKey([{ text: "a b ".repeat(30) }]).text;
    expect(k?.examples[0]).toBe(`${"a b ".repeat(10)}…`);
  });

  it("stays fast on a 250,000-character unbroken value and key", async () => {
    const started = Date.now();
    const keys = inferKeys(
      [{ blob: "a".repeat(250_000), jwt: "-eyJ".repeat(62_500), ["A".repeat(250_000)]: 1 }],
      "properties",
    ).keys;
    // The Workers clock only advances across I/O.
    await new Promise((resolve) => setTimeout(resolve, 1));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(keys.find((k) => k.key === "blob")?.examples).toEqual([`${"a".repeat(40)}…`]);
  });

  it("inspects only the start of a long value", () => {
    // workerd runs the email regex fast even when it sees the whole string, so this is the check
    // that the cut happens. Nothing past the first 40 characters is ever shown.
    const keys = byKey([
      {
        late: `${"a".repeat(250_000)} kim@example.com`,
        early: `kim@example.com ${"a".repeat(250_000)}`,
      },
    ]);
    expect(keys.late?.examples).toEqual([`${"a".repeat(40)}…`]);
    expect(keys.early?.examples).toEqual(["<redacted:email>"]);
  });
});

describe("list_property_keys tool", () => {
  it("parses the sampled column and returns one row per key path", async () => {
    const engine = fakeEngine({
      query: rowsResult(
        ["properties"],
        [[JSON.stringify({ amount: 19, email: "a@b.co" })], [JSON.stringify({ amount: 21 })]],
      ),
    });
    const res = expectSuccess(
      await createToolRegistry().call(
        "list_property_keys",
        { event_name: "Purchase" },
        context(engine),
      ),
    );
    expect(res.columns).toEqual([
      "key",
      "types",
      "getter",
      "fill_rate",
      "examples",
      "examples_redacted",
    ]);
    expect(res.rows).toEqual([
      ["amount", "integer:2", "json_get_int(properties, 'amount')", 1, [19, 21], null],
      ["email", "string:1", "json_get_str(properties, 'email')", 0.5, [], "key"],
    ]);
    expect(res.data).toMatchObject({ sampled_rows: 2, unparseable_rows: 0, column: "properties" });
    expect(res.truncated).toBe(false);
    expect(res.query?.sql).toBe(engine.queried[0]);
  });

  it("tells the agent when no rows were sampled", async () => {
    const res = expectSuccess(
      await createToolRegistry().call(
        "list_property_keys",
        { event_name: "Nope" },
        context(fakeEngine({ query: rowsResult(["properties"], []) })),
      ),
    );
    expect(res.rows).toEqual([]);
    expect(res.notes?.[0]).toContain("list_events");
  });
});
