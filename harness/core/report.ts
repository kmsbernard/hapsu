import type {
  FailureItem,
  GroupedFailure,
  Level1Report,
  LoadedFixture,
  ProtocolHarness,
  SenderCoverage,
  WaiverEntry,
} from "./types.ts";

/** Groups individual fixture failures by `(protocol, check, groupKey)` (§4.2, §7.4). */
export function groupFailures(items: readonly FailureItem[]): readonly GroupedFailure[] {
  const map = new Map<
    string,
    {
      groupKey: string;
      check: string;
      protocol: string;
      senders: Set<string>;
      count: number;
      sampleFixture: string;
      detail: string;
    }
  >();

  for (const item of items) {
    const key = `${item.protocol}|${item.check}|${item.groupKey}`;
    const existing = map.get(key);
    if (existing) {
      existing.count++;
      existing.senders.add(item.senderId);
    } else {
      map.set(key, {
        groupKey: item.groupKey,
        check: item.check,
        protocol: item.protocol,
        senders: new Set([item.senderId]),
        count: 1,
        sampleFixture: item.fixtureId,
        detail: item.detail,
      });
    }
  }

  return [...map.values()]
    .map((g) => ({
      groupKey: g.groupKey,
      check: g.check,
      protocol: g.protocol,
      senders: [...g.senders].sort(),
      count: g.count,
      sampleFixture: g.sampleFixture,
      detail: g.detail,
    }))
    .sort((a, b) => b.count - a.count || a.groupKey.localeCompare(b.groupKey));
}

export interface FixtureOutcome {
  readonly fixture: LoadedFixture;
  readonly routeKind: "ingest" | "aux" | "unknown";
  readonly adapted: boolean;
  readonly hasCallFacts: boolean;
  readonly failures: readonly FailureItem[];
  readonly skipped?: boolean | undefined;
  readonly skipReason?: string | undefined;
}

/** Collects static waivers declared on manifests and fixtures (§7.5). */
export function collectDeclaredWaivers(
  manifests: readonly ProtocolHarness[],
  fixtures: readonly LoadedFixture[],
): readonly WaiverEntry[] {
  const waivers: WaiverEntry[] = [];
  for (const manifest of manifests) {
    for (const item of manifest.uncovered ?? []) {
      waivers.push({
        kind: "uncovered",
        protocol: manifest.protocol,
        target: `${item.kind}:${item.target}`,
        reason: item.reason,
      });
    }
    for (const sender of manifest.senders) {
      for (const u of sender.unsupportedSteps ?? []) {
        waivers.push({
          kind: "unsupported_step",
          protocol: manifest.protocol,
          target: `${sender.id}:${u.step}`,
          reason: u.reason,
        });
      }
      if (sender.noBrowserPrivacyMarkersReason) {
        waivers.push({
          kind: "uncovered",
          protocol: manifest.protocol,
          target: `privacy_markers:${sender.id}`,
          reason: sender.noBrowserPrivacyMarkersReason,
        });
      }
    }
  }
  for (const fixture of fixtures) {
    const hasCustomExpect =
      fixture.expect.rejected.length > 0 ||
      Object.keys(fixture.expect.discarded).length > 0 ||
      fixture.expect.geo === false ||
      fixture.expect.sdk_name_nullable === true ||
      fixture.expect.time_basis.join(",") !== "client,corrected";
    if (hasCustomExpect) {
      waivers.push({
        kind: "fixture_expect",
        protocol: fixture.protocol,
        target: fixture.id,
        reason: JSON.stringify(fixture.expect),
      });
    }
  }
  return waivers;
}

/** Builds the structured Level 1 report (§4.2). */
export function buildLevel1Report(args: {
  readonly manifests: readonly ProtocolHarness[];
  readonly outcomes: readonly FixtureOutcome[];
  readonly extraFailures?: readonly FailureItem[] | undefined;
  readonly unclaimedBySender?: Readonly<Record<string, number>> | undefined;
  readonly partial?: boolean | undefined;
  readonly partialReason?: string | undefined;
  readonly now?: Date | undefined;
}): Level1Report {
  const byKey = new Map<
    string,
    {
      protocol: string;
      senderId: string;
      total: number;
      ingest: number;
      aux: number;
      recorded: number;
      constructed: number;
      legacy: number;
      format2: number;
      withCallFacts: number;
      unadapted: number;
      passed: number;
      failed: number;
      skipped: number;
      skipReason?: string | undefined;
    }
  >();

  // Seed entries for every declared sender so zero-fixture senders stay visible.
  for (const manifest of args.manifests) {
    for (const sender of manifest.senders) {
      const k = `${manifest.protocol}:${sender.id}`;
      byKey.set(k, {
        protocol: manifest.protocol,
        senderId: sender.id,
        total: 0,
        ingest: 0,
        aux: 0,
        recorded: 0,
        constructed: 0,
        legacy: 0,
        format2: 0,
        withCallFacts: 0,
        unadapted: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
      });
    }
  }

  const allFailures: FailureItem[] = [...(args.extraFailures ?? [])];

  for (const o of args.outcomes) {
    const k = `${o.fixture.protocol}:${o.fixture.sender.id}`;
    let entry = byKey.get(k);
    if (!entry) {
      entry = {
        protocol: o.fixture.protocol,
        senderId: o.fixture.sender.id,
        total: 0,
        ingest: 0,
        aux: 0,
        recorded: 0,
        constructed: 0,
        legacy: 0,
        format2: 0,
        withCallFacts: 0,
        unadapted: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
      };
      byKey.set(k, entry);
    }

    entry.total++;
    if (o.routeKind === "ingest") entry.ingest++;
    if (o.routeKind === "aux") entry.aux++;
    if (o.fixture.origin === "recorded") entry.recorded++;
    else entry.constructed++;
    if (o.fixture.legacy) entry.legacy++;
    else entry.format2++;
    if (o.hasCallFacts) entry.withCallFacts++;

    if (!o.adapted) {
      entry.unadapted++;
    } else if (o.skipped) {
      entry.skipped++;
      if (o.skipReason) entry.skipReason = o.skipReason;
    } else if (o.failures.length > 0) {
      entry.failed++;
    } else {
      entry.passed++;
    }

    allFailures.push(...o.failures);
  }

  const coverage: SenderCoverage[] = [...byKey.values()]
    .map((entry) => {
      const unclaimed = args.unclaimedBySender?.[`${entry.protocol}:${entry.senderId}`];
      return unclaimed !== undefined ? { ...entry, unclaimedRows: unclaimed } : entry;
    })
    .sort((a, b) => a.protocol.localeCompare(b.protocol) || a.senderId.localeCompare(b.senderId));
  const grouped = groupFailures(allFailures);
  const waivers = collectDeclaredWaivers(
    args.manifests,
    args.outcomes.map((o) => o.fixture),
  );

  return {
    version: 1,
    level: 1,
    verdict: grouped.length === 0 ? "PASS" : "FAIL",
    ...(args.partial ? { partial: true } : {}),
    ...(args.partialReason ? { partialReason: args.partialReason } : {}),
    timestamp: (args.now ?? new Date()).toISOString(),
    coverage,
    waivers,
    failures: grouped,
  };
}
