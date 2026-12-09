/** Loads scenarios/scenarios.json and expands step templates. Shared by every tool here. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sdk } from "./lib.ts";

export const KIT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const REPO_DIR = dirname(dirname(dirname(KIT_DIR)));
export const SCENARIOS_PATH = join(KIT_DIR, "scenarios", "scenarios.json");

/** Maximum 32-bit signed timer delay supported by Node's `setTimeout` (~24.8 days). */
export const MAX_DELAY_MS = 2_147_483_647;

export function isValidDelayMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_DELAY_MS;
}

export interface Step {
  ko: string;
  do?: string;
  /** `hapsu_step` value this step sends. Absent when the step emits no single markable event. */
  marker?: string;
  args?: Record<string, unknown>;
  proxy?: "fail" | "recover" | "mark";
  manual?: "background" | "kill_and_relaunch" | "wait";
  wait_s?: number;
  phase?: string;
}

export interface RetrySpec {
  status?: number;
  retry_after?: number;
  drop?: boolean;
  /** Optional custom response body (JSON value or string) instead of the default error object. */
  body?: unknown;
  /** Optional delay in milliseconds before answering or dropping. */
  delay_ms?: number;
  /** Number of matching requests this plan applies to (-1 = until recovered; default -1). */
  times?: number;
  probe_events: number;
  /** Which SDK the failure applies to; default both. */
  sdk?: Sdk;
}

export type Group = "payload" | "identity" | "lifecycle" | "retry" | "retry-long";

export interface Scenario {
  id: string;
  group: Group;
  fixtures: boolean;
  minutes: number;
  sdks: Sdk[];
  title_ko: string;
  start_ko?: string;
  retry?: RetrySpec;
  steps: Step[];
  expect_ko: string;
  records: string;
}

export interface SdkInfo {
  package: string;
  version: string;
  protocol: string;
  results_name: string;
  constructed_fixtures: string;
  responses_ts_column: number;
}

export interface ScenarioFile {
  version: number;
  sdks: Record<Sdk, SdkInfo>;
  scenarios: Scenario[];
}

interface RawScenario extends Omit<Scenario, "steps" | "expect_ko" | "records"> {
  steps: Step[] | string;
  expect_ko?: string;
  records?: string;
}

export function loadScenarios(path = SCENARIOS_PATH): ScenarioFile {
  const raw = JSON.parse(readFileSync(path, "utf8")) as {
    version: number;
    sdks: Record<Sdk, SdkInfo>;
    scenarios: RawScenario[];
    templates: Record<string, Step[]>;
    retry_expect_ko: string;
    retry_records: string;
  };
  const scenarios = raw.scenarios.map((s): Scenario => {
    const steps = typeof s.steps === "string" ? raw.templates[s.steps] : s.steps;
    if (!steps) throw new Error(`scenario ${s.id}: unknown step template ${String(s.steps)}`);
    return {
      ...s,
      steps: steps.map((step) => ({ ...step })),
      expect_ko: s.expect_ko ?? raw.retry_expect_ko,
      records: s.records ?? raw.retry_records,
    };
  });
  const ids = new Set<string>();
  for (const s of scenarios) {
    if (ids.has(s.id)) throw new Error(`duplicate scenario id ${s.id}`);
    ids.add(s.id);
    if ((s.group === "retry" || s.group === "retry-long") && !s.retry) {
      throw new Error(`scenario ${s.id}: retry group without a retry spec`);
    }
    if (s.retry?.delay_ms !== undefined && !isValidDelayMs(s.retry.delay_ms)) {
      throw new Error(
        `scenario ${s.id}: retry.delay_ms must be a finite number between 0 and ${MAX_DELAY_MS}`,
      );
    }
    if (
      s.retry?.times !== undefined &&
      (!Number.isInteger(s.retry.times) || (s.retry.times !== -1 && s.retry.times <= 0))
    ) {
      throw new Error(`scenario ${s.id}: retry.times must be -1 or a positive integer`);
    }
  }
  return { version: raw.version, sdks: raw.sdks, scenarios };
}
