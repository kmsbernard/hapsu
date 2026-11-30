import { cleanString } from "@hapsu/core";
import type { Geo, PrivacySettings } from "./types.ts";

export const DEFAULT_PRIVACY: Readonly<PrivacySettings> = Object.freeze({
  collectIp: false,
  collectUserAgent: true,
  stripUrlQuery: false,
});

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function isIpv6(text: string): boolean {
  if (!/^[0-9a-fA-F:.]{2,45}$/.test(text) || !text.includes(":")) return false;
  try {
    // The URL parser is the platform's own IPv6 validator.
    return new URL(`http://[${text}]/`).hostname.startsWith("[");
  } catch {
    return false;
  }
}

/** A syntactically valid IPv4 or IPv6 address as text, else null. */
export function ipAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ip = value.trim();
  return IPV4.test(ip) || isIpv6(ip) ? ip : null;
}

/** A URL without its query string and fragment. Values that are not strings pass through. */
export function withoutQuery(value: unknown): unknown {
  return typeof value === "string" ? value.replace(/[?#].*$/s, "") : value;
}

/**
 * Removes the query string and fragment from the named keys of one object, in place. A value
 * that is not a string cannot be a URL, so under this setting it is removed rather than kept
 * unexamined. Not recursive on purpose: privacy settings name the SDK fields they cover, key
 * by key and container by container, and leave an app's own properties alone.
 */
export function stripUrlKeys(target: unknown, keys: Iterable<string>): void {
  if (typeof target !== "object" || target === null || Array.isArray(target)) return;
  const record = target as Record<string, unknown>;
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue;
    if (typeof record[key] === "string") record[key] = withoutQuery(record[key]);
    else delete record[key];
  }
}

/** Deletes the named keys of one object, in place. Not recursive (see `stripUrlKeys`). */
export function dropKeys(target: unknown, keys: Iterable<string>): void {
  if (typeof target !== "object" || target === null || Array.isArray(target)) return;
  for (const key of keys) delete (target as Record<string, unknown>)[key];
}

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

/** Longest DNS hostname. Longer values are not hostnames. */
const HOST_MAX_LENGTH = 253;

function parseUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * A host as a `page_host` / `referrer_host` value, in one canonical spelling whichever way it
 * arrived (a URL's hostname, a bare host, a host with a port): the URL parser lowercases it,
 * drops the port, encodes non-ASCII names as punycode and compresses an IPv6 address, which
 * is written in brackets. A trailing dot is removed. Null for anything that is not a DNS
 * name or an IP address (PostHog's "$direct", "a..b", "999.1.1.1", "").
 */
export function cleanHost(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  // Only an authority: nothing that would make the parser read a path, a query or a user.
  if (text === "" || /[\s/\\?#@]/.test(text)) return null;
  let host: string;
  try {
    host = new URL(`http://${text}`).hostname;
  } catch {
    return null;
  }
  if (host.startsWith("[")) return host;
  host = host.replace(/\.$/, "");
  if (host.length === 0 || host.length > HOST_MAX_LENGTH) return null;
  // Every label present, at most 63 characters, and made of DNS characters (the parser has
  // already punycoded names). Underscores are allowed: real hosts use them.
  return host
    .split(".")
    .every((label) => label.length <= 63 && /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/.test(label))
    ? host
    : null;
}

/** A path as a `page_path` value: starts with "/", query string and fragment removed. */
export function cleanPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/")) return null;
  return cleanString(value.replace(/[?#].*$/s, ""));
}

/** The source values the page columns are derived from. Any of them may be absent. */
export interface PageSource {
  /** Full page URL. */
  readonly url: unknown;
  /** Page host, used when the URL has none (PostHog `$host`). */
  readonly host?: unknown;
  /** Page path as the SDK states it; used when there is no URL to take it from. */
  readonly path: unknown;
  /** Full referrer URL. */
  readonly referrer: unknown;
  /** Referrer host as the SDK states it (PostHog `$referring_domain`); preferred. */
  readonly referrerHost?: unknown;
}

/**
 * The promoted web columns. Hosts and paths only: no query string or fragment reaches a
 * column, so tokens and e-mail addresses in a URL's query stay out of them.
 *
 * The URL is the page's address: when it parses, host and path both come from it, in the
 * parser's one spelling (`/a/../b` and `/b` are one page). A separately stated path or host
 * is used only when there is no URL to take it from.
 */
export function pageColumns(source: PageSource): {
  page_host: string | null;
  page_path: string | null;
  referrer_host: string | null;
} {
  const url = parseUrl(source.url);
  const referrer = parseUrl(source.referrer);
  return {
    page_host: (url && cleanHost(url.hostname)) ?? cleanHost(source.host),
    page_path: (url && cleanPath(url.pathname)) ?? cleanPath(source.path),
    referrer_host: cleanHost(source.referrerHost) ?? (referrer && cleanHost(referrer.hostname)),
  };
}

/** Pipelines stores absent optional columns as NULL without billing explicit nulls. */
export function compact<Row extends object>(row: Row): Row {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as Row;
}
