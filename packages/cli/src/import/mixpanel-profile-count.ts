/**
 * Stand-in for what the profile engine (#231) adds to `mixpanel-client.ts`:
 * `MixpanelClient.countProfiles()` and `estimateProfileFetchSeconds()`. The signatures are the same,
 * so this file goes away and its two imports change when that lands.
 */

import { type MixpanelClient, MixpanelExportError } from "./mixpanel-client.ts";

export interface ProfileTotals {
  readonly total: number;
  readonly pageSize: number;
}

export async function countProfiles(client: MixpanelClient): Promise<ProfileTotals> {
  const engine = client as MixpanelClient & { countProfiles?: () => Promise<ProfileTotals> };
  if (!engine.countProfiles) {
    throw new MixpanelExportError("this build cannot count Mixpanel profiles", "failed");
  }
  return engine.countProfiles();
}

/** Above 50 pages the engine sends one request every 61 seconds (60 per hour are allowed). */
export function estimateProfileFetchSeconds(total: number, pageSize: number): number {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return pages > 50 ? pages * 61 : pages * 2;
}
