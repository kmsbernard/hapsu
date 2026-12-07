import { findStubResponse, fixtureToRawRequest } from "./fixture.ts";
import { matchRoutePattern } from "./registry.ts";
import type {
  Call,
  FailureItem,
  LoadedFixture,
  ProtocolHarness,
  RawRequest,
  StepKind,
} from "./types.ts";

const CORE_EVENT_KINDS = new Set<string>(["track", "identify", "page", "screen", "group", "alias"]);

/** Lifecycle steps that do not correspond to a single rendered event payload (§8). */
const LIFECYCLE_STEPS = new Set<string>([
  "reset",
  "flush",
  "background",
  "foreground",
  "restart",
  "wait",
]);

/** Normalizes trailing slash so `/batch` and `/batch/` count as one route (§6.5). */
export function normalizeRoutePath(routePath: string): string {
  if (routePath.length > 1 && routePath.endsWith("/")) {
    return routePath.slice(0, -1);
  }
  return routePath;
}

function fillRouteParams(pattern: string): string {
  return pattern.replace(/:([A-Za-z0-9_]+)/g, "sample_$1");
}

function buildSampleCallForStep(step: StepKind, index: number): Call {
  const marker = `conformance#${index + 1}`;
  switch (step) {
    case "identify":
      return {
        marker,
        kind: "identify",
        user: "conf-user-1",
        anonymousId: "conf-anon-1",
        traits: { plan: "pro" },
        edge: true,
      };
    case "page":
      return {
        marker,
        kind: "page",
        name: "Pricing",
        user: "conf-user-1",
        properties: { url: "https://example.test/pricing", path: "/pricing" },
      };
    case "screen":
      return {
        marker,
        kind: "screen",
        name: "Home",
        user: "conf-user-1",
      };
    case "group":
      return {
        marker,
        kind: "group",
        user: "conf-user-1",
        groupType: "company",
        groupId: "acme",
        traits: { name: "Acme" },
      };
    case "alias":
      return {
        marker,
        kind: "alias",
        user: "conf-user-1",
        previousId: "conf-anon-1",
      };
    default:
      return {
        marker,
        kind: step,
        name: step === "track" ? "Order Completed" : `event_${step}`,
        user: "conf-user-1",
        properties: { amount: 10 },
      };
  }
}

/**
 * Searches a request (decoded text, path, query, raw headers, and base64-decoded Basic auth)
 * for occurrences of any fake key in `fakeKeys` (§6.5 row 4).
 */
function findPresentFakeKeys(
  fakeKeys: readonly string[],
  decodedText: string | null,
  rawReq: RawRequest,
): readonly string[] {
  const haystacks: string[] = [rawReq.path, rawReq.query];
  if (decodedText !== null) haystacks.push(decodedText);
  for (const [k, v] of Object.entries(rawReq.headers)) {
    haystacks.push(v);
    if (k.toLowerCase() === "authorization" && /^basic\s+/i.test(v)) {
      try {
        haystacks.push(atob(v.replace(/^basic\s+/i, "").trim()));
      } catch {
        // ignore malformed base64
      }
    }
  }
  const combined = haystacks.join("\n");
  return fakeKeys.filter((key) => key.length > 0 && combined.includes(key));
}

/**
 * Runs all 6 manifest conformance checks (§6.5) across all registered manifests and fixtures.
 * Completely protocol-agnostic.
 */
export async function checkManifestConformance(
  manifests: readonly ProtocolHarness[],
  fixtures: readonly LoadedFixture[],
): Promise<readonly FailureItem[]> {
  const failures: FailureItem[] = [];
  const manifestByProtocol = new Map(manifests.map((m) => [m.protocol, m]));

  const fail = (
    protocol: string,
    senderId: string,
    fixtureId: string,
    check: string,
    groupKey: string,
    detail: string,
  ): void => {
    failures.push({ fixtureId, protocol, senderId, check, groupKey, detail });
  };

  // Track which routes and call kinds were observed in the corpus.
  const hitRoutesByProtocol = new Map<string, Set<string>>();
  const hitKindsBySender = new Map<string, Set<string>>();
  const fixtureCountBySender = new Map<string, number>();

  for (const manifest of manifests) {
    hitRoutesByProtocol.set(manifest.protocol, new Set());
  }

  for (const fixture of fixtures) {
    const owner = manifestByProtocol.get(fixture.protocol);
    if (!owner) {
      fail(
        fixture.protocol,
        fixture.sender.id,
        fixture.id,
        "conformance_owner",
        `conformance_owner:${fixture.protocol}`,
        `Fixture references unknown protocol "${fixture.protocol}"`,
      );
      continue;
    }

    const rawReq = fixtureToRawRequest(fixture);

    // Check 3: Exactly one manifest claims each fixture's request, and it is the fixture's own.
    const claimants: string[] = [];
    for (const candidate of manifests) {
      if (candidate.wire.classify(rawReq).kind !== "unknown") {
        claimants.push(candidate.protocol);
      }
    }
    if (claimants.length !== 1 || claimants[0] !== fixture.protocol) {
      fail(
        fixture.protocol,
        fixture.sender.id,
        fixture.id,
        "conformance_classify",
        `conformance_classify:${fixture.request.method}:${fixture.request.path}`,
        `Expected only "${fixture.protocol}" to claim ${fixture.request.method} ${fixture.request.path}, got [${claimants.join(", ")}]`,
      );
    }

    // Check 4: Every fake key occurring anywhere in the fixture is reported by findKeys.
    const decoded = await owner.wire.decode(rawReq);
    const allFakeKeys = [...new Set(Object.values(owner.wire.fakeKeys))];
    const presentKeys = findPresentFakeKeys(allFakeKeys, decoded.text, rawReq);
    const reportedKeys = new Set(owner.wire.findKeys(decoded, rawReq));
    for (const key of presentKeys) {
      if (!reportedKeys.has(key)) {
        fail(
          fixture.protocol,
          fixture.sender.id,
          fixture.id,
          "conformance_find_keys",
          `conformance_find_keys:${fixture.request.method}:${fixture.request.path}`,
          `Fake key occurred in fixture but was not reported by wire.findKeys`,
        );
        break;
      }
    }

    // Check 5 (corpus side): Stub has a response for every classified fixture route.
    if (!findStubResponse(owner.wire, rawReq.method, rawReq.path)) {
      fail(
        fixture.protocol,
        fixture.sender.id,
        fixture.id,
        "conformance_stub",
        `conformance_stub:${rawReq.method}:${rawReq.path}`,
        `No stubResponse in manifest "${owner.protocol}" for ${rawReq.method} ${rawReq.path}`,
      );
    }

    // Record route and step coverage for checks 1 and 2.
    const senderKey = `${fixture.protocol}:${fixture.sender.id}`;
    fixtureCountBySender.set(senderKey, (fixtureCountBySender.get(senderKey) ?? 0) + 1);
    const hitRoutes = hitRoutesByProtocol.get(fixture.protocol);
    if (hitRoutes) {
      hitRoutes.add(`${rawReq.method.toUpperCase()} ${normalizeRoutePath(rawReq.path)}`);
    }
    if (owner.wire.classify(rawReq).kind === "ingest") {
      let kinds = hitKindsBySender.get(senderKey);
      if (!kinds) {
        kinds = new Set();
        hitKindsBySender.set(senderKey, kinds);
      }
      for (const ev of owner.wire.events(decoded, rawReq)) {
        if (ev.kind) kinds.add(ev.kind);
      }
    }
  }

  for (const manifest of manifests) {
    const uncoveredRoutes = new Set(
      (manifest.uncovered ?? [])
        .filter((u) => u.kind === "route")
        .map((u) => {
          const [method, ...rest] = u.target.trim().split(/\s+/);
          return `${(method ?? "").toUpperCase()} ${normalizeRoutePath(rest.join(" "))}`;
        }),
    );
    const uncoveredJourneys = new Set(
      (manifest.uncovered ?? [])
        .filter((u) => u.kind === "journey" || u.kind === "sender")
        .map((u) => u.target),
    );

    // Check 1 & Check 5 (adapter side): every adapter route is hit or listed in uncovered, and has a stub.
    if (manifest.adapter) {
      const seenNormalizedRoutes = new Set<string>();
      const allAdapterRoutes = [...manifest.adapter.ingestRoutes, ...manifest.adapter.auxRoutes];
      const hitRoutes = hitRoutesByProtocol.get(manifest.protocol) ?? new Set<string>();

      for (const route of allAdapterRoutes) {
        const method = route.method.toUpperCase();
        const normPath = normalizeRoutePath(route.path);
        const routeKey = `${method} ${normPath}`;

        // Stub check on concrete sample path
        const samplePath = fillRouteParams(route.path);
        if (!findStubResponse(manifest.wire, method, samplePath)) {
          fail(
            manifest.protocol,
            "*",
            manifest.protocol,
            "conformance_stub",
            `conformance_stub:${routeKey}`,
            `Adapter route ${routeKey} has no matching stubResponse in manifest`,
          );
        }

        if (seenNormalizedRoutes.has(routeKey)) continue;
        seenNormalizedRoutes.add(routeKey);

        // Route hit check (exact match or pattern match against recorded fixture paths).
        let wasHit = hitRoutes.has(routeKey);
        if (!wasHit && normPath.includes(":")) {
          for (const hit of hitRoutes) {
            const space = hit.indexOf(" ");
            if (space === -1) continue;
            const hitMethod = hit.slice(0, space);
            const hitPath = hit.slice(space + 1);
            if (hitMethod === method && matchRoutePattern(normPath, hitPath) !== null) {
              wasHit = true;
              break;
            }
          }
        }

        if (!wasHit && !uncoveredRoutes.has(routeKey)) {
          fail(
            manifest.protocol,
            "*",
            manifest.protocol,
            "conformance_route_coverage",
            `conformance_route_coverage:${routeKey}`,
            `Adapter route ${routeKey} is neither hit by any fixture nor listed in manifest.uncovered`,
          );
        }
      }
    }

    // Check 2: Every sender covers its declared non-lifecycle steps or lists gaps in uncovered.
    for (const sender of manifest.senders) {
      const senderKey = `${manifest.protocol}:${sender.id}`;
      const hitKinds = hitKindsBySender.get(senderKey) ?? new Set<string>();
      const unsupported = new Set((sender.unsupportedSteps ?? []).map((u) => u.step));

      if ((fixtureCountBySender.get(senderKey) ?? 0) === 0 && !uncoveredJourneys.has(sender.id)) {
        fail(
          manifest.protocol,
          sender.id,
          senderKey,
          "conformance_sender_coverage",
          `conformance_sender_coverage:${sender.id}`,
          `Sender "${sender.id}" has zero fixtures and is not listed in manifest.uncovered`,
        );
        continue;
      }

      for (const step of sender.steps) {
        if (LIFECYCLE_STEPS.has(step) || unsupported.has(step)) continue;
        if (
          !hitKinds.has(step) &&
          !uncoveredJourneys.has(`${sender.id}:${step}`) &&
          !uncoveredJourneys.has(sender.id)
        ) {
          fail(
            manifest.protocol,
            sender.id,
            senderKey,
            "conformance_journey_coverage",
            `conformance_journey_coverage:${sender.id}:${step}`,
            `Sender "${sender.id}" declares step "${step}" with no fixture and no uncovered entry "${sender.id}:${step}"`,
          );
        }
      }
    }

    // Check 6: `render` is mandatory for adapted manifests (unless waived via uncovered) and
    // must round-trip id, kind, and name through decode/events/findKeys (B5).
    const renderWaived = (manifest.uncovered ?? []).some(
      (u) => u.kind === "other" && u.target === "render",
    );
    if (!manifest.wire.render) {
      if (manifest.adapter && !renderWaived) {
        fail(
          manifest.protocol,
          "*",
          manifest.protocol,
          "conformance_render",
          "conformance_render:missing",
          `Adapted manifest "${manifest.protocol}" is missing wire.render (and not listed in uncovered)`,
        );
      }
      continue;
    }

    const defaultKey = Object.values(manifest.wire.fakeKeys)[0] ?? "FAKE_CONFORMANCE_KEY";
    const testedSteps = new Set<string>();
    let stepIdx = 0;
    for (const sender of manifest.senders) {
      const senderKey = manifest.wire.fakeKeys[sender.id] ?? defaultKey;
      for (const step of sender.steps) {
        if (LIFECYCLE_STEPS.has(step)) continue;
        const dedupKey = `${sender.id}:${step}`;
        if (testedSteps.has(dedupKey)) continue;
        testedSteps.add(dedupKey);

        const call = buildSampleCallForStep(step, stepIdx++);
        const eventId = `conf-${manifest.protocol}-${sender.id}-${step}-${stepIdx}`;
        const rendered = await manifest.wire.render([call], {
          key: senderKey,
          now: new Date("2026-12-05T00:00:00.000Z"),
          eventIds: [eventId],
          senderId: sender.id,
        });
        const classification = manifest.wire.classify(rendered);
        if (classification.kind !== "ingest") {
          fail(
            manifest.protocol,
            sender.id,
            `render:${dedupKey}`,
            "conformance_render",
            `conformance_render:classify:${step}`,
            `Rendered request for "${step}" classified as "${classification.kind}", expected "ingest"`,
          );
          continue;
        }
        const decoded = await manifest.wire.decode(rendered);
        if (decoded.parseError) {
          fail(
            manifest.protocol,
            sender.id,
            `render:${dedupKey}`,
            "conformance_render",
            `conformance_render:decode:${step}`,
            `Rendered request for "${step}" failed decode: ${decoded.parseError}`,
          );
          continue;
        }
        const evs = manifest.wire.events(decoded, rendered);
        const ev = evs[0];
        if (evs.length !== 1 || !ev || (ev.id !== undefined && ev.id !== eventId)) {
          fail(
            manifest.protocol,
            sender.id,
            `render:${dedupKey}`,
            "conformance_render",
            `conformance_render:events:${step}`,
            `Rendered request for "${step}" produced ${evs.length} events (id=${String(ev?.id)}), expected 1 event with id=${eventId}`,
          );
        } else {
          if (CORE_EVENT_KINDS.has(call.kind) && ev.kind !== undefined && ev.kind !== call.kind) {
            fail(
              manifest.protocol,
              sender.id,
              `render:${dedupKey}`,
              "conformance_render",
              `conformance_render:kind:${step}`,
              `Rendered "${step}" decoded as kind="${ev.kind}", expected "${call.kind}"`,
            );
          }
          if (
            call.kind === "track" &&
            call.name !== undefined &&
            sender.kind === "sdk" &&
            ev.name !== call.name
          ) {
            fail(
              manifest.protocol,
              sender.id,
              `render:${dedupKey}`,
              "conformance_render",
              `conformance_render:name:${step}`,
              `Rendered track "${call.name}" decoded as name="${String(ev.name)}"`,
            );
          } else if (
            call.kind === "track" &&
            sender.kind === "vendor" &&
            (!ev.name || ev.name.trim().length === 0)
          ) {
            fail(
              manifest.protocol,
              sender.id,
              `render:${dedupKey}`,
              "conformance_render",
              `conformance_render:name:${step}`,
              `Rendered vendor track decoded with empty event name`,
            );
          }
        }
        const keys = manifest.wire.findKeys(decoded, rendered);
        if (!keys.includes(senderKey)) {
          fail(
            manifest.protocol,
            sender.id,
            `render:${dedupKey}`,
            "conformance_render",
            `conformance_render:keys:${step}`,
            `Rendered request for "${step}" did not expose key via wire.findKeys`,
          );
        }
      }
    }
  }

  return failures;
}
