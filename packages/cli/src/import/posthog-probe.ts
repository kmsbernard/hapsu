/**
 * PostHog project URL parsing and read-only Personal API Key validation probes for
 * `hapsu import posthog` (docs/designs/remote-posthog-import.md §3.7 & §5.3).
 *
 * Probes ONLY endpoints covered by the real required import/verify scopes
 * (`GET /file_download_batch_exports/?limit=1` and `POST /query/` `SELECT 1`) — never
 * `GET /api/projects/{id}/`, which would demand an extra `project:read` scope.
 * On HTTP 401 against US/EU PostHog Cloud, automatically checks the opposite Cloud region
 * so operators who picked the wrong region get an immediate one-click fix.
 */

import { UsageError } from "../io.ts";
import { fetchWithRetry, NetworkRetryError, redactSecrets } from "../net.ts";
import {
  assertPublicPostHogHost,
  normalizePostHogHost,
  PostHogHostUnreachableError,
  validatePostHogProjectId,
} from "./posthog-client.ts";

export const POSTHOG_CLOUD_US_HOST = "https://us.posthog.com";
export const POSTHOG_CLOUD_EU_HOST = "https://eu.posthog.com";
export const POSTHOG_REQUIRED_SCOPES = [
  "batch_export:read",
  "batch_export:write",
  "query:read",
] as const;

export function oppositePostHogCloudHost(host: string): string | null {
  try {
    const hostname = new URL(host).hostname.toLowerCase();
    if (hostname === "us.posthog.com" || hostname === "app.posthog.com") {
      return POSTHOG_CLOUD_EU_HOST;
    }
    if (hostname === "eu.posthog.com") {
      return POSTHOG_CLOUD_US_HOST;
    }
    return null;
  } catch {
    return null;
  }
}

export interface ParsedPostHogProjectInput {
  readonly projectId: string;
  /** Extracted normalized host when the user pasted a full PostHog URL. */
  readonly host?: string;
}

/**
 * Parses either a bare PostHog project ID (`"12345"`) or a pasted PostHog project URL
 * (`"https://eu.posthog.com/project/12345/settings/..."`).
 */
export function parsePostHogProjectInput(raw: string): ParsedPostHogProjectInput {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new UsageError("PostHog project ID is required");
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new UsageError(`invalid PostHog URL "${trimmed}"`);
    }
    const match = /^\/(?:api\/)?projects?\/([^/]+)/i.exec(parsed.pathname);
    if (!match?.[1]) {
      throw new UsageError(
        `could not find a PostHog project ID in URL "${parsed.origin}${parsed.pathname}" (expected /project/<id>)`,
      );
    }
    const host = normalizePostHogHost(parsed.origin);
    const projectId = validatePostHogProjectId(decodeURIComponent(match[1]));
    return { host, projectId };
  }
  return { projectId: validatePostHogProjectId(trimmed) };
}

/** Prompt validator for a pasted PostHog Personal API Key (never logs or echoes the key). */
export function validatePostHogKeyInput(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 10) {
    return "Paste the full PostHog Personal API Key (usually starts with phx_)";
  }
  if (/\s/.test(trimmed)) {
    return "PostHog API key must not contain spaces or line breaks";
  }
  if (trimmed.startsWith("phc_")) {
    return "That looks like a PostHog Project API Key (phc_...) — create a Personal API Key (phx_...) under Settings > Personal API Keys";
  }
  return undefined;
}

export type PostHogKeyValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "host_unreachable"
        | "wrong_region"
        | "unauthorized"
        | "project_not_found"
        | "missing_scope"
        | "api_error";
      readonly detail: string;
      /** PostHog's HTTP status, for the failure report (#295). */
      readonly httpStatus?: number;
      readonly suggestedHost?: string;
      readonly missingScopes?: readonly string[];
    };

export interface ValidatePostHogKeyOptions {
  readonly host: string;
  readonly projectId: string;
  readonly apiKey: string;
  readonly fetch: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

interface ProbeResponse {
  readonly status: number;
  readonly detail: string;
  readonly networkError?: boolean;
}

async function runPostHogProbe(
  url: string,
  method: "GET" | "POST",
  apiKey: string,
  fetchImpl: typeof fetch,
  sleep: ((ms: number) => Promise<void>) | undefined,
  body?: unknown,
): Promise<ProbeResponse> {
  const secrets = [apiKey];
  try {
    const { response } = await fetchWithRetry(
      (signal) =>
        fetchImpl(url, {
          signal,
          method,
          headers: {
            authorization: `Bearer ${apiKey}`,
            accept: "application/json",
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      {
        idempotent: true,
        maxAttempts: 2,
        maxElapsedMs: 15_000,
        secrets,
        ...(sleep ? { sleep } : {}),
      },
    );
    const rawText = await response.text().catch(() => "");
    let detail = "";
    try {
      const parsed = rawText ? (JSON.parse(rawText) as { detail?: unknown; attr?: unknown }) : null;
      if (parsed && typeof parsed.detail === "string" && parsed.detail.trim()) {
        detail = parsed.detail.trim();
      }
    } catch {
      detail = rawText.trim().slice(0, 200);
    }
    return { status: response.status, detail: redactSecrets(detail, secrets) };
  } catch (err) {
    const msg =
      err instanceof NetworkRetryError
        ? err.message
        : redactSecrets(err instanceof Error ? err.message : "network error", secrets);
    return { status: 0, detail: msg, networkError: true };
  }
}

/**
 * Validates a PostHog Personal API Key against the target host and project ID using read-only
 * endpoints covered by `batch_export:read` and `query:read` (never requiring `project:read`).
 */
export async function validatePostHogKey(
  options: ValidatePostHogKeyOptions,
): Promise<PostHogKeyValidationResult> {
  let host: string;
  try {
    host = assertPublicPostHogHost(options.host);
  } catch (err) {
    if (err instanceof PostHogHostUnreachableError) {
      return { ok: false, reason: "host_unreachable", detail: err.message };
    }
    return {
      ok: false,
      reason: "host_unreachable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const encodedProject = encodeURIComponent(options.projectId);
  const exportsUrl = `${host}/api/projects/${encodedProject}/file_download_batch_exports/?limit=1`;
  const queryUrl = `${host}/api/projects/${encodedProject}/query/`;

  const exportProbe = await runPostHogProbe(
    exportsUrl,
    "GET",
    options.apiKey,
    options.fetch,
    options.sleep,
  );
  if (exportProbe.networkError) {
    return {
      ok: false,
      reason: "host_unreachable",
      detail: `Could not reach ${host}: ${exportProbe.detail}`,
    };
  }

  if (exportProbe.status === 401) {
    const opposite = oppositePostHogCloudHost(host);
    if (opposite) {
      const altProbe = await runPostHogProbe(
        `${opposite}/api/projects/${encodedProject}/file_download_batch_exports/?limit=1`,
        "GET",
        options.apiKey,
        options.fetch,
        options.sleep,
      );
      if (altProbe.status === 200 || altProbe.status === 403 || altProbe.status === 404) {
        return {
          ok: false,
          reason: "wrong_region",
          httpStatus: 401,
          suggestedHost: opposite,
          detail: `This PostHog Personal API Key belongs to ${opposite}, not ${host}.`,
        };
      }
    }
    return {
      ok: false,
      reason: "unauthorized",
      httpStatus: 401,
      // Never PostHog's own text: it can name projects, users or keys (#295).
      detail: `PostHog rejected the API key (HTTP 401) at ${host}. Check that the key is active and matches your PostHog Cloud region.`,
    };
  }

  if (exportProbe.status === 404) {
    return {
      ok: false,
      reason: "project_not_found",
      httpStatus: 404,
      detail: `The PostHog project was not found at ${host} (HTTP 404). Check your project ID and PostHog host.`,
    };
  }

  const queryProbe = await runPostHogProbe(
    queryUrl,
    "POST",
    options.apiKey,
    options.fetch,
    options.sleep,
    { query: { kind: "HogQLQuery", query: "SELECT 1" } },
  );
  if (queryProbe.networkError) {
    return {
      ok: false,
      reason: "host_unreachable",
      detail: `Could not reach ${host}: ${queryProbe.detail}`,
    };
  }
  if (queryProbe.status === 401) {
    return {
      ok: false,
      reason: "unauthorized",
      httpStatus: 401,
      detail: `PostHog rejected the API key (HTTP 401) at ${host}.`,
    };
  }
  if (queryProbe.status === 404) {
    return {
      ok: false,
      reason: "project_not_found",
      httpStatus: 404,
      detail: `The PostHog project was not found at ${host} (HTTP 404).`,
    };
  }

  const missingScopes: string[] = [];
  if (exportProbe.status === 403) missingScopes.push("batch_export:read");
  if (queryProbe.status === 403) missingScopes.push("query:read");
  if (missingScopes.length > 0) {
    return {
      ok: false,
      reason: "missing_scope",
      httpStatus: 403,
      missingScopes,
      detail: `PostHog Personal API Key is missing required scope(s): ${missingScopes.join(", ")} (also ensure batch_export:write is enabled).`,
    };
  }

  if (
    exportProbe.status >= 200 &&
    exportProbe.status < 300 &&
    queryProbe.status >= 200 &&
    queryProbe.status < 300
  ) {
    return { ok: true };
  }

  const bad = exportProbe.status >= 300 ? exportProbe : queryProbe;
  return {
    ok: false,
    reason: "api_error",
    httpStatus: bad.status,
    detail: `PostHog returned HTTP ${bad.status}`,
  };
}
