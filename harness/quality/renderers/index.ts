import type { QualityRenderer } from "../types.ts";
import { mixpanelQualityRenderer } from "./mixpanel.ts";
import { posthogQualityRenderer } from "./posthog.ts";
import { posthogV1QualityRenderer } from "./posthog-v1.ts";
import { segmentQualityRenderer } from "./segment.ts";

/** Every protocol the analysis quality check runs. Add a protocol's renderer here. */
export const QUALITY_RENDERERS: readonly QualityRenderer[] = [
  segmentQualityRenderer,
  posthogQualityRenderer,
  posthogV1QualityRenderer,
  mixpanelQualityRenderer,
];
