import type { Geo } from "../adapters/types.ts";

/**
 * Geo for `NormalizeContext` from `request.cf`. The adapters decide whether to apply it
 * (client SDK events only) and normalize the country code (`T1` / `XX` → null). Only country,
 * region and city are read; the IP and coordinates are not.
 */
export function geoFromCf(cf: IncomingRequestCfProperties | undefined): Geo | null {
  if (cf === undefined || cf === null) return null;
  const text = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const geo: Geo = { country: text(cf.country), region: text(cf.region), city: text(cf.city) };
  return geo.country === null && geo.region === null && geo.city === null ? null : geo;
}
