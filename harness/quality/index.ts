export {
  attributedPersonIds,
  attributedScenario,
  type LimitationCounts,
  limitationCounts,
  limitationReasons,
  NO_RESET_HANDOVER_REASON,
  UNLINKED_SERVER_SIGNUP_REASON,
} from "./identity-limitation.ts";
export {
  actionsInMixpanelScope,
  type ExpectedWebUntimedRecord,
  expectedMixpanelWebUntimedDeliveries,
  firstSendAtByMid,
  isMixpanelUntimedPrimaryAction,
  type PredictedActionTime,
  predictedMixpanelActionTime,
} from "./mixpanel-limitation.ts";
export { QUESTIONS, type Question, type QuestionContext, type Row, sameRows } from "./questions.ts";
export { QUALITY_RENDERERS } from "./renderers/index.ts";
export {
  expectedDistinctEventCount,
  firstEdges,
  type RowCheckInput,
  rowsByAction,
  runRowChecks,
} from "./row-checks.ts";
export { buildScenario, deliver, isoMs, Rng, type ScenarioOptions } from "./scenario.ts";
export type * from "./types.ts";

/** Persons simulated in every-commit CI; `pnpm harness quality` defaults to `FULL_PERSONS`. */
export const CI_PERSONS = 120;
export const FULL_PERSONS = 400;

/** What the replay test hands to the reporter for one protocol (`task.meta.qualityDump`). */
export interface QualityDump {
  readonly protocol: string;
  readonly persons: number;
  readonly seed: number;
  readonly requests: number;
  readonly statuses: Readonly<Record<string, number>>;
  readonly rowChecks: readonly import("./types.ts").CheckResult[];
  /** Present only when the run was asked to dump rows (`QUALITY_OUT_DIR`). */
  readonly events?: readonly unknown[];
  readonly edges?: readonly unknown[];
}
