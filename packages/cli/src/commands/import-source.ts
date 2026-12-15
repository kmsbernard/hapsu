/**
 * What `hapsu import <source>` needs to know about one source. `commands/import.ts` owns the flow
 * (auth, discovery, modes, plan, secret write, Workflow); a descriptor owns everything that differs
 * between PostHog and Mixpanel: flags, prompts, the credential check and the words in the output.
 */

import type { parseArgs } from "node:util";
import type { WorkerBinding, WorkflowInstanceInfo } from "../cf/api.ts";
import type { BlockerCode } from "../cf/blockers.ts";
import type { WizardUi } from "../cf/ui.ts";
import type { ObjectStore } from "../gdpr/store.ts";
import type { ImportSource } from "../import/scope.ts";
import type { AllowedDayWindow } from "../import/window.ts";
import type { ImportWorkflowOrigin } from "../import/workflow.ts";
import { type Io, type Redactor, UsageError } from "../io.ts";

/** Every flag of every source, so one parse can tell a misplaced flag from a misspelled one. */
export const IMPORT_OPTIONS = {
  name: { type: "string" },
  instance: { type: "string" },
  "account-id": { type: "string" },
  project: { type: "string", short: "p" },
  "posthog-project": { type: "string" },
  "posthog-host": { type: "string" },
  "update-posthog-key": { type: "boolean" },
  "mixpanel-project": { type: "string" },
  "mixpanel-region": { type: "string" },
  "mixpanel-timezone": { type: "string" },
  "no-profiles": { type: "boolean" },
  "update-mixpanel-credentials": { type: "boolean" },
  verify: { type: "boolean" },
  "dry-run": { type: "boolean" },
  "cleanup-secret": { type: "boolean" },
  from: { type: "string" },
  to: { type: "string" },
  "batch-days": { type: "string" },
  "export-lookback-days": { type: "string" },
  "retention-days": { type: "string" },
  "no-watermark": { type: "boolean" },
  "run-id": { type: "string" },
  now: { type: "string" },
  wait: { type: "boolean" },
  detach: { type: "boolean" },
  "workflow-timeout-minutes": { type: "string" },
  "collect-ip": { type: "boolean" },
  "no-user-agent": { type: "boolean" },
  "strip-query-string": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export type ImportFlags = ReturnType<
  typeof parseArgs<{ options: typeof IMPORT_OPTIONS }>
>["values"];
export type ImportFlagName = keyof typeof IMPORT_OPTIONS;

export type ImportMode = "import" | "verify" | "attach" | "cancel" | "cleanup-secret";

export interface SourceContext {
  readonly io: Io;
  /** Null when nobody can answer a prompt. */
  readonly ui: WizardUi | null;
  readonly redactor: Redactor;
  readonly openBrowser: (
    url: string,
    options?: { readonly allowedOrigins?: readonly string[] },
  ) => Promise<boolean>;
  readonly flags: ImportFlags;
  readonly mode: "import" | "verify";
  readonly dryRun: boolean;
  readonly accountId: string;
  readonly bucket: string;
  readonly jobsWorker: string;
  readonly window: AllowedDayWindow;
  /** Last UTC day of this run: `--to`, else the latest closed day. */
  readonly lastDay: string;
}

export interface CredentialContext extends SourceContext {
  /** Hapsu `project_id` the rows go to. */
  readonly hapsuProjectId: string;
  /** `--batch-days` of this run. */
  readonly batchDays: number;
  /** Longest batch of this run, when `--from` and `--to` fix its window. */
  readonly longestBatchDays?: number;
  /** Estimated Workflow steps of this run at another `--batch-days`, when its window is fixed. */
  readonly stepsAt?: (batchDays: number) => number;
}

/** Settings of an earlier run, so a repeat run needs no flags. */
export interface SavedSource<O> {
  readonly origin: O;
  readonly projectId: string;
  readonly batchDays?: number;
}

export interface CredentialResult<O> {
  /** The origin, which the check may have corrected. */
  readonly origin: O;
  /** The value to store after the operator confirms. Absent keeps the stored one. */
  readonly secret?: string;
  /** Replaces the plan's credential text. */
  readonly storedLabel?: string;
  /** Lines of the plan after the credential. */
  readonly planLines?: readonly string[];
  /** Plan lines that also go to stderr when the command runs without showing a plan. */
  readonly notices?: readonly string[];
  /** Shown after the plan, or on stderr. */
  readonly warnings?: readonly string[];
  /** Extra fields of the `--dry-run` report. */
  readonly report?: Readonly<Record<string, unknown>>;
}

/** Stops the command with one of the `cf/blockers.ts` remediations. */
export class SourceBlockedError extends Error {
  override name = "SourceBlockedError";
  constructor(
    readonly code: BlockerCode,
    readonly detail: string,
    readonly fixOverride?: string,
    /** The source's HTTP status, for the failure report (#295). */
    readonly httpStatus?: number,
  ) {
    super(detail);
  }
}

/** `O` is the source project: where it lives and how to read it. Methods, so `O` is bivariant. */
export interface ImportSourceDescriptor<O> {
  readonly id: ImportSource;
  readonly label: string;
  /** Worker secret on `<instance>-jobs`. */
  readonly secretName: string;
  /** What the operator pastes when storing the secret by hand, when the name does not say it. */
  readonly secretFormat?: string;
  /** Flags no other source accepts. */
  readonly ownFlags: readonly ImportFlagName[];
  readonly updateFlag: "update-posthog-key" | "update-mixpanel-credentials";
  readonly projectFlag: "posthog-project" | "mixpanel-project";

  /** Rejects bad values before any network call. */
  checkFlags(flags: ImportFlags, mode: ImportMode): void;
  /** Every string in the environment that must never be printed, with its label. */
  environmentSecrets(env: Io["env"]): readonly (readonly [string, string | undefined])[];
  /** Every form of the secret that must never be printed. */
  secretForms(secret: string): readonly string[];
  /** Why the deployed `<instance>-jobs` cannot run this import, or null. */
  unsupported(
    bindings: readonly WorkerBinding[],
    flags: ImportFlags,
    mode: "import" | "verify",
  ): string | null;

  savedFromWorkflow(info: WorkflowInstanceInfo): SavedSource<O> | null;
  savedFromStore(store: ObjectStore): Promise<SavedSource<O> | null>;
  describeSaved(origin: O): string;
  /** True when the flags name the project of the earlier run. */
  matchesSaved(flags: ImportFlags, env: Io["env"], saved: O): boolean;
  /** Source project from flags, then `inherited`, then prompts. */
  resolveOrigin(ctx: SourceContext, inherited: O | null): Promise<O>;
  /** Checks or asks for the credential. Writes nothing. */
  resolveCredential(
    ctx: CredentialContext,
    origin: O,
    stored: boolean,
  ): Promise<CredentialResult<O>>;

  describeOrigin(origin: O): string;
  readonly actionLabel: Readonly<Record<"import" | "verify", string>>;
  /** Label column of the plan's credential line. */
  readonly credentialLabel: string;
  /** Text after the batch size in the plan. */
  batchingNote(origin: O): string;
  commandFlags(origin: O): {
    readonly project: readonly string[];
    readonly options: readonly string[];
  };
  /** Params for the deployed `<instance>-jobs`, which rejects params it does not know. */
  workflowOrigin(origin: O, bindings: readonly WorkerBinding[]): ImportWorkflowOrigin;
  reportSource(origin: O): Readonly<Record<string, unknown>>;
  reportOptions(origin: O): Readonly<Record<string, unknown>>;
  /** True when the run also imports user profiles, which takes Workflow steps of its own. */
  importsProfiles(origin: O): boolean;
  readonly storedReportField: string;

  readonly emptyNote: string;
  readonly verifyStep: string;
  /** Flags every repeat run needs, from the params of the finished run. */
  repeatFlags(params: Readonly<Record<string, unknown>>): string;
  /** Last cutover step: how to withdraw the credential at the vendor. */
  retireStep(params: Readonly<Record<string, unknown>>): {
    readonly title: string;
    readonly revoke: string;
  };
  /** Printed with "already absent" and "deleted", in plain text and in `--json`. */
  readonly cleanup: {
    readonly absent: string;
    readonly absentJson: string;
    readonly deleted: string;
    readonly deletedJson: string;
    readonly outro: string;
  };
  /** Lines of the completion report that only this source has. */
  completionLines(output: Readonly<Record<string, unknown>>): readonly string[];
  readonly verify: {
    readonly kind: string;
    counts(totals: {
      readonly source: number;
      readonly exported: number;
      readonly hapsu: number;
      readonly loss: number;
    }): string;
    /** What the check does and does not prove. */
    readonly notes: readonly string[];
  };
}

/** Narrows a numeric flag that `checkFlags` has validated or is validating. */
export function parseNonNegativeInt(
  raw: string | undefined,
  defaultVal: number,
  flag: string,
): number {
  if (raw === undefined) return defaultVal;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new UsageError(`invalid ${flag} "${raw}": expected a non-negative integer`);
  }
  return n;
}
