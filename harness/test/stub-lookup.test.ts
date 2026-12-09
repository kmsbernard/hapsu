import { describe, expect, it, vi } from "vitest";
import { createRecorderProxy, waitForPlannedDelay } from "../cli/recorder-proxy.ts";
import {
  type FixtureResponse,
  findStubResponse,
  findStubResponseFor,
  matchRoutePattern,
  type RawRequest,
  type StubResponse,
  utf8ToBytes,
  type WireSpec,
} from "../core/index.ts";
import { BUILTIN_PROTOCOLS, mixpanelManifest } from "../protocols/index.ts";

const VERBOSE_BODY = { status: 1, error: null };
const INGEST_ROUTES = ["/track", "/track/", "/engage", "/engage/", "/groups", "/groups/"] as const;

function request(partial: Partial<RawRequest> & Pick<RawRequest, "path">): RawRequest {
  return {
    method: partial.method ?? "POST",
    path: partial.path,
    query: partial.query ?? "",
    headers: partial.headers ?? {},
    body: partial.body === undefined ? null : partial.body,
  };
}

function concretePath(pattern: string): string {
  if (pattern === "*") return "/any";
  return pattern.replace(/:([A-Za-z0-9_]+)/g, "sample");
}

/** The pre-H17 lookup: first method and path hit, `match` ignored. */
function legacyFirst(wire: WireSpec, method: string, path: string): FixtureResponse | undefined {
  const upper = method.toUpperCase();
  for (const stub of wire.stubResponses) {
    if (stub.method.toUpperCase() !== upper) continue;
    if (stub.path === "*" || stub.path === path || matchRoutePattern(stub.path, path) !== null) {
      return {
        status: stub.status,
        ...(stub.headers !== undefined ? { headers: stub.headers } : {}),
        body: stub.body,
      };
    }
  }
  return undefined;
}

function wireOf(stubResponses: readonly StubResponse[]): WireSpec {
  return { stubResponses } as WireSpec;
}

function verboseSplitHolds(wire: WireSpec, path: string): boolean {
  const verboseQuery = findStubResponseFor(wire, request({ path, query: "ip=1&verbose=1" }));
  const verboseForm = findStubResponseFor(
    wire,
    request({ path, body: utf8ToBytes("data=%7B%7D&verbose=1&ip=0") }),
  );
  const quiet = findStubResponseFor(wire, request({ path, query: "ip=1" }));
  const quietForm = findStubResponseFor(
    wire,
    request({ path, body: utf8ToBytes("data=%7B%7D&ip=1") }),
  );
  return (
    verboseQuery?.status === 200 &&
    JSON.stringify(verboseQuery.body) === JSON.stringify(VERBOSE_BODY) &&
    verboseForm?.status === 200 &&
    JSON.stringify(verboseForm.body) === JSON.stringify(VERBOSE_BODY) &&
    quiet?.status === 200 &&
    quiet.body === 1 &&
    quietForm?.status === 200 &&
    quietForm.body === 1
  );
}

function plainEntryFirst(stubs: readonly StubResponse[]): StubResponse[] {
  const groups = new Map<string, StubResponse[]>();
  const order: string[] = [];
  for (const stub of stubs) {
    const key = `${stub.method}\0${stub.path}`;
    const group = groups.get(key);
    if (group) group.push(stub);
    else {
      groups.set(key, [stub]);
      order.push(key);
    }
  }
  const out: StubResponse[] = [];
  for (const key of order) {
    const group = groups.get(key) ?? [];
    out.push(
      ...group.filter((stub) => stub.match === undefined),
      ...group.filter((stub) => stub.match !== undefined),
    );
  }
  return out;
}

function withoutMatch(stubs: readonly StubResponse[]): StubResponse[] {
  return stubs.map((stub) => {
    const { match: _match, ...rest } = stub;
    return rest;
  });
}

describe("request-aware stub lookup (H17)", () => {
  it("legacy three-argument lookup returns the pre-match result for every stub", () => {
    for (const manifest of BUILTIN_PROTOCOLS) {
      expect(manifest.wire.stubResponses.length, manifest.protocol).toBeGreaterThan(0);
      for (const stub of manifest.wire.stubResponses) {
        const path = concretePath(stub.path);
        const got = findStubResponse(manifest.wire, stub.method, path);
        expect(got, `${manifest.protocol} ${stub.method} ${path}`).toEqual(
          legacyFirst(manifest.wire, stub.method, path),
        );
      }
    }

    // The historical Mixpanel ingest answer, still what method-and-path callers receive.
    for (const path of INGEST_ROUTES) {
      expect(findStubResponse(mixpanelManifest.wire, "POST", path)).toEqual({
        status: 200,
        headers: { "content-type": "application/json" },
        body: VERBOSE_BODY,
      });
    }
    expect(findStubResponse(mixpanelManifest.wire, "GET", "/flags")?.body).toEqual({
      code: 200,
      flags: {},
    });
  });

  it("ignores match when only method and path are supplied", () => {
    const wire = wireOf([
      {
        method: "POST",
        path: "/track",
        status: 200,
        match: { query: { verbose: "1" } },
        body: VERBOSE_BODY,
      },
      { method: "POST", path: "/track", status: 200, body: 1 },
    ]);
    expect(findStubResponse(wire, "post", "/track")?.body).toEqual(VERBOSE_BODY);
    expect(findStubResponseFor(wire, request({ path: "/track" }))?.body).toBe(1);
  });

  it("answers the verbose object or 1 on every Mixpanel ingest route", () => {
    for (const path of INGEST_ROUTES) {
      expect(verboseSplitHolds(mixpanelManifest.wire, path), path).toBe(true);
      expect(
        findStubResponseFor(mixpanelManifest.wire, request({ path, query: "verbose=0" }))?.body,
      ).toBe(1);
      expect(
        findStubResponseFor(mixpanelManifest.wire, request({ path, query: "Verbose=1" }))?.body,
      ).toBe(1);
    }
  });

  it("fails the verbose split when Mixpanel entries are reordered or the match is dropped", () => {
    const stubs = mixpanelManifest.wire.stubResponses;
    const reordered = { ...mixpanelManifest.wire, stubResponses: plainEntryFirst(stubs) };
    const dropped = { ...mixpanelManifest.wire, stubResponses: withoutMatch(stubs) };
    for (const path of ["/track", "/engage", "/groups"] as const) {
      expect(verboseSplitHolds(mixpanelManifest.wire, path)).toBe(true);
      expect(verboseSplitHolds(reordered, path)).toBe(false);
      expect(verboseSplitHolds(dropped, path)).toBe(false);
    }
  });

  it("lets the first matching entry win, including a header match", () => {
    const wire = wireOf([
      {
        method: "POST",
        path: "/v1/projects/:writeKey/settings",
        status: 200,
        match: { headers: { "X-Mode": "extra" } },
        body: { picked: "header" },
      },
      {
        method: "POST",
        path: "/v1/projects/:writeKey/settings",
        status: 200,
        body: { picked: "plain" },
      },
    ]);
    expect(
      findStubResponseFor(
        wire,
        request({
          path: "/v1/projects/sample/settings",
          headers: { "x-mode": "extra" },
        }),
      )?.body,
    ).toEqual({ picked: "header" });
    expect(
      findStubResponseFor(wire, request({ path: "/v1/projects/sample/settings" }))?.body,
    ).toEqual({ picked: "plain" });
  });

  it("returns undefined for an unknown route", () => {
    expect(
      findStubResponseFor(mixpanelManifest.wire, request({ path: "/not-a-mixpanel-route" })),
    ).toBeUndefined();
    expect(
      findStubResponse(mixpanelManifest.wire, "POST", "/not-a-mixpanel-route"),
    ).toBeUndefined();
  });
});

describe("recorder proxy body control (H17)", () => {
  it("answers an unknown route with 404 stub_unknown_route", async () => {
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
    });
    try {
      const res = await fetch(`${proxy.url}/not-a-mixpanel-route`, { method: "POST" });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "stub_unknown_route" });
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("stub");
    } finally {
      await proxy.close();
    }
  });

  it("answers a planned fault body and status exactly once", async () => {
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
      initialPlan: [
        {
          status: 200,
          body: { status: 0, error: "invalid token" },
          routes: "ingest",
        },
      ],
    });
    try {
      const first = await fetch(`${proxy.url}/track`, { method: "POST" });
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toContain("application/json");
      expect(await first.json()).toEqual({ status: 0, error: "invalid token" });
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("plan");

      const second = await fetch(`${proxy.url}/engage`, { method: "POST" });
      expect(second.status).toBe(200);
      expect(await second.json()).toBe(1);
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("stub");
    } finally {
      await proxy.close();
    }
  });

  it("serves the verbose and quiet Mixpanel bodies from the stub upstream", async () => {
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
    });
    try {
      for (const path of ["/track", "/engage", "/groups"] as const) {
        const verbose = await fetch(`${proxy.url}${path}?verbose=1`, { method: "POST" });
        expect(verbose.status, path).toBe(200);
        expect(await verbose.json()).toEqual(VERBOSE_BODY);

        const form = await fetch(`${proxy.url}${path}`, {
          method: "POST",
          body: "verbose=1&ip=0",
        });
        expect(form.status, path).toBe(200);
        expect(await form.json()).toEqual(VERBOSE_BODY);

        const quiet = await fetch(`${proxy.url}${path}`, { method: "POST" });
        expect(quiet.status, path).toBe(200);
        expect(await quiet.json()).toBe(1);
      }
    } finally {
      await proxy.close();
    }
  });

  it("delayMs waits before resolving and ignores a non-positive delay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const order: string[] = [];
      const pending = waitForPlannedDelay(40).then(() => {
        order.push("done");
      });
      order.push("started");
      await vi.advanceTimersByTimeAsync(39);
      expect(order).toEqual(["started"]);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(order).toEqual(["started", "done"]);

      await expect(waitForPlannedDelay(undefined)).resolves.toBeUndefined();
      await expect(waitForPlannedDelay(0)).resolves.toBeUndefined();
      await expect(waitForPlannedDelay(-5)).resolves.toBeUndefined();
      await expect(waitForPlannedDelay(Number.NaN)).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delayMs delays the proxy answer", async () => {
    const proxy = await createRecorderProxy({
      manifests: [mixpanelManifest],
      upstream: "stub",
      allowAnyKey: true,
      initialPlan: [
        {
          status: 200,
          body: { status: 0, error: "held" },
          routes: "ingest",
          delayMs: 200,
        },
      ],
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let answered = false;
      const pending = fetch(`${proxy.url}/track`, { method: "POST" }).then(async (res) => {
        answered = true;
        return { status: res.status, body: await res.json() };
      });
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(199);
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({
        status: 200,
        body: { status: 0, error: "held" },
      });
      expect(proxy.exchanges.at(-1)?.answeredBy).toBe("plan");
    } finally {
      vi.useRealTimers();
      await proxy.close();
    }
  });
});
