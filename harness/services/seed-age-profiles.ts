/**
 * Per-service seed-age inputs (horizon assumption, measured reads, close delay). Each service owns
 * its own, so one service's evidence never moves another's horizon. `harness/import/seed-age.ts`
 * and the CLI entry stay service-neutral and look a profile up here.
 */
import { POSTHOG_SEED_AGE_PROFILE, type SeedAgeProfile } from "../import/seed-age.ts";
import { MIXPANEL_SEED_AGE_PROFILE } from "./mixpanel/import.ts";

const PROFILES: Readonly<Record<string, SeedAgeProfile>> = {
  posthog: POSTHOG_SEED_AGE_PROFILE,
  mixpanel: MIXPANEL_SEED_AGE_PROFILE,
};

export function seedAgeProfileFor(service: string): SeedAgeProfile | null {
  return Object.hasOwn(PROFILES, service) ? (PROFILES[service] ?? null) : null;
}
