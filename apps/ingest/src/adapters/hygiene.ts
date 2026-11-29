import { cleanString } from "@hapsu/core";
import type { Geo } from "./types.ts";

/** ISO alpha-2 uppercase, excluding Cloudflare's Tor and unknown markers. */
export function countryCode(value: string | null): string | null {
  const code = value?.trim().toUpperCase() ?? "";
  return /^[A-Z]{2}$/.test(code) && code !== "T1" && code !== "XX" ? code : null;
}

export function geoContext(geo: Geo): Record<string, string> | null {
  const out: Record<string, string> = {};
  const region = cleanString(geo.region);
  const city = cleanString(geo.city);
  if (region !== null) out.region = region;
  if (city !== null) out.city = city;
  return Object.keys(out).length > 0 ? out : null;
}

/** Pipelines stores absent optional columns as NULL without billing explicit nulls. */
export function compact<Row extends object>(row: Row): Row {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as Row;
}
