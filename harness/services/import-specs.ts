// Pure Web-Standard registry of ImportSpecs for every-commit Check C inside Workers Vitest.
import type { CheckableImportSpec } from "../import/check-types.ts";
import { createPureMixpanelImportSpec } from "./mixpanel/import-spec.ts";
import { createPurePostHogImportSpec } from "./posthog/import-spec.ts";

export const PURE_IMPORT_SPECS: readonly Pick<
  CheckableImportSpec,
  | "service"
  | "protocol"
  | "stagingPrefix"
  | "currentGeneratorVersion"
  | "supportedGeneratorVersions"
  | "liveParityWaivers"
  | "cli"
  | "normalizeStored"
  | "checkTimes"
  | "computeExpectedSlice"
  | "readableDays"
  | "profiles"
>[] = [createPurePostHogImportSpec(), createPureMixpanelImportSpec()];
