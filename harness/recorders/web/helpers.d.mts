import type { ProtocolHarness, Sender, WebDriverSpec } from "../../../harness/core/index.ts";

export interface ParsedWebRecorderArgs {
  readonly protocolFilter: string | null;
  readonly mode: "payloads" | "faults";
  readonly outDir: string | null;
  readonly profiles: readonly string[] | null;
  readonly writeCommitted: boolean;
  readonly assetsRoot?: string | undefined;
  readonly sdkVersion?: string | undefined;
}

export interface DiscoveredWebSender {
  readonly manifest: ProtocolHarness;
  readonly sender: Sender;
  readonly driver: WebDriverSpec;
}

export interface WebPlannedFault {
  status?: number;
  retryAfter?: number;
  body?: unknown;
  times: number;
  action?: "answer" | "drop";
  routes: "ingest" | "all";
}

export function parseWebRecorderArgs(argv: readonly string[]): ParsedWebRecorderArgs;
export function discoverWebSenders(
  manifests?: readonly ProtocolHarness[],
): readonly DiscoveredWebSender[];
export interface ReconcileWebJourneyResult {
  readonly writtenFiles: readonly string[];
  readonly removedStaleFixtures: readonly string[];
  readonly staleRowsFiles: readonly string[];
}

export function takePlannedFault(
  planQueue: WebPlannedFault[],
  routeKind: "ingest" | "aux" | "unknown",
): WebPlannedFault | null;
export function reconcileWebJourneyFiles(
  targetDir: string,
  scenarioSlug: string,
  files: Readonly<Record<string, string>>,
): Promise<ReconcileWebJourneyResult>;
