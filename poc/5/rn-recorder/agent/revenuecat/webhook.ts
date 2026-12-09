#!/usr/bin/env -S node --experimental-strip-types
// Create, list, and delete a RevenueCat webhook integration (REST API v2).
// Credentials come from the harness state directory's credentials.env only.
// --dry-run prints the planned request with secrets redacted and makes no call.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type ApprovalOk,
  bearerMatchesRecorder,
  blocked,
  buildCreatePlan,
  buildDeletePlan,
  buildListPlan,
  CREDENTIAL_NAME_LIST,
  CREDENTIAL_NAMES,
  clearOwnershipMarker,
  defaultWebhookName,
  evaluateApproval,
  type HttpPlan,
  isHttpsPublicUrl,
  L2_ACTIONS,
  type L2Action,
  lines,
  loadState,
  publicIntegration,
  readCredentialFile,
  readOwnershipMarker,
  redactText,
  removeCredentialKey,
  renderPlan,
  resolveStateDir,
  type ScriptResult,
  STATE_MARKER_FILENAME,
  sameOriginPage,
  secretValues,
  signingSecretOf,
  validId,
  validName,
  webhookCollectionUrl,
  writeCredentialValues,
  writeOwnershipMarker,
} from "./lib.ts";

export interface WebhookIo {
  readonly fetch: typeof fetch;
  readonly readStdin: () => Promise<string>;
  readonly now: () => Date;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly writeCredentials?: typeof writeCredentialValues | undefined;
  readonly removeCredential?: typeof removeCredentialKey | undefined;
  readonly clearMarker?: typeof clearOwnershipMarker | undefined;
}

const USAGE = `usage: webhook.ts <create|list|delete|store|check-approval> [options]

  --dry-run       create, list, delete only: print planned request with secrets redacted;
                  make no call (rejected on store and check-approval without reading stdin)
  --state-dir DIR harness state directory (default: HAPSU_HARNESS_STATE_DIR,
                  else $XDG_STATE_HOME/hapsu-harness, else ~/.local/state/hapsu-harness)
  --url URL       create: https endpoint path ${"/webhooks/revenuecat"}
  --name NAME     create: integration name (default hapsu-l2-YYYY-MM-DD)
  --id ID         delete: optional equality check against the webhook id stored in credentials.env
  --action NAME   check-approval: create_project, keys, tunnel, webhook, or test_store_purchase

store reads one credential value from stdin and writes it to credentials.env mode 0600.
It never prints the value. Live create, list, and delete require an authorized revenuecat
scratch entry in projects.json and a revenuecat_l2 approval record including webhook.
`;

function parse(argv: readonly string[]):
  | {
      readonly ok: true;
      readonly command: string;
      readonly flags: Record<string, string | boolean | undefined>;
    }
  | { readonly ok: false; readonly result: ScriptResult } {
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        "dry-run": { type: "boolean", default: false },
        "state-dir": { type: "string" },
        url: { type: "string" },
        name: { type: "string" },
        id: { type: "string" },
        action: { type: "string" },
        help: { type: "boolean", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
    const command = parsed.positionals[0] ?? "";
    if (parsed.values.help || command === "") {
      return {
        ok: false,
        result: { exitCode: command === "" && !parsed.values.help ? 2 : 0, stdout: USAGE },
      };
    }
    if (parsed.positionals.length !== 1) {
      return { ok: false, result: blocked("BLOCKED_ENV", "pass one command") };
    }
    return { ok: true, command, flags: parsed.values };
  } catch (err) {
    const message = err instanceof Error ? err.message : "bad arguments";
    return { ok: false, result: blocked("BLOCKED_ENV", message) };
  }
}

function flagString(
  flags: Record<string, string | boolean | undefined>,
  name: string,
): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function approvalFor(stateDir: string, action: L2Action): ApprovalOk | ScriptResult {
  const loaded = loadState(stateDir);
  if ("error" in loaded) return blocked(loaded.status, loaded.error, { action });
  if (loaded.approvalsDetail && loaded.approvalsRaw === undefined) {
    return blocked("BLOCKED_APPROVAL", loaded.approvalsDetail, { action });
  }
  const verdict = evaluateApproval(loaded.approvalsRaw, action);
  if (!verdict.ok) return blocked("BLOCKED_APPROVAL", verdict.detail, { action });
  return verdict;
}

async function runCreate(
  stateDir: string,
  flags: Record<string, string | boolean | undefined>,
  dryRun: boolean,
  io: WebhookIo,
): Promise<ScriptResult> {
  const loaded = loadState(stateDir);
  if ("error" in loaded) return blocked(loaded.status, loaded.error, { action: "webhook" });
  const verdict = evaluateApproval(loaded.approvalsRaw, "webhook");
  const approvalLabel = verdict.ok ? "ok" : "missing";
  const values = loaded.credentials.privateOk ? loaded.credentials.values : {};
  const rawProjectId = values[CREDENTIAL_NAMES.projectId];
  const rawSecret = values[CREDENTIAL_NAMES.secretApiKey];
  const rawAuthorization = values[CREDENTIAL_NAMES.webhookAuthorization];
  const projectId = rawProjectId ?? "<missing>";
  const secret = rawSecret ?? "";
  const authorization = rawAuthorization ?? "";
  const webhookUrl = flagString(flags, "url") ?? "<missing>";
  const name = flagString(flags, "name") ?? defaultWebhookName(io.now());
  const secrets = secretValues(values);
  const plan = buildCreatePlan({
    projectId: rawProjectId ?? "missing",
    secretApiKey: secret.length > 0 ? secret : "missing",
    webhookUrl,
    authorizationHeader: authorization.length > 0 ? authorization : "missing",
    name,
  });
  const urlCheck =
    webhookUrl === "<missing>"
      ? { ok: false as const, detail: "webhook url is missing" }
      : isHttpsPublicUrl(webhookUrl);
  const header = [
    lines({
      status: dryRun ? "dry-run" : "create",
      approval: approvalLabel,
      project_authorized: loaded.projectAuth.ok ? "yes" : "no",
      authorization_matches_recorder_fake:
        authorization.length > 0 && bearerMatchesRecorder(authorization) ? "yes" : "no",
      url_ok: urlCheck.ok ? "yes" : "no",
      network: "none",
    }),
    renderPlan(
      plan,
      [...secrets, secret, authorization, projectId].filter((item) => item.length >= 8),
    ),
  ].join("");

  if (dryRun) {
    if (!verdict.ok) {
      return {
        exitCode: 2,
        stdout: `${header}${lines({ blocked: "BLOCKED_APPROVAL", detail: verdict.detail })}`,
      };
    }
    return { exitCode: 0, stdout: header };
  }

  if (!verdict.ok) return blocked("BLOCKED_APPROVAL", verdict.detail, { action: "webhook" });
  const ready = readySecrets(loaded, rawProjectId, rawSecret);
  if (ready) return ready;
  if (!bearerMatchesRecorder(authorization)) {
    return blocked(
      "BLOCKED_CREDENTIALS",
      "webhook authorization does not match the recorder fake bearer",
      { action: "webhook" },
    );
  }
  if (!validName(name))
    return blocked("BLOCKED_ENV", "webhook name has unsupported characters", { action: "webhook" });
  if (!urlCheck.ok) return blocked("BLOCKED_ENV", urlCheck.detail, { action: "webhook" });

  // Durable ownership guard: refuse a second create while an outstanding webhook or
  // unresolved uncertain-create marker exists so cleanup ownership can never be overwritten.
  const existingWebhookId = values[CREDENTIAL_NAMES.webhookId];
  if (existingWebhookId && existingWebhookId.length > 0) {
    return blocked(
      "BLOCKED_ENV",
      "an outstanding webhook id is already stored in credentials.env; delete it before creating another",
      { action: "webhook" },
    );
  }
  const marker = readOwnershipMarker(stateDir);
  if (marker.kind === "corrupt") {
    return blocked("BLOCKED_NEEDS_HUMAN", marker.detail, {
      action: "webhook",
      cleanup_required: "yes",
      do_not_revoke_secret_key: "yes",
    });
  }
  if (marker.kind === "ok" && marker.marker.status === "active") {
    return blocked(
      "BLOCKED_NEEDS_HUMAN",
      `an active webhook ownership marker (${marker.marker.name}) exists without a stored webhook id in credentials.env; inspect via list or the RevenueCat dashboard to delete the remote webhook or restore its id before clearing the marker`,
      {
        action: "webhook",
        cleanup_required: "yes",
        do_not_revoke_secret_key: "yes",
      },
    );
  }
  if (marker.kind === "ok" && marker.marker.status === "uncertain_create") {
    return blocked(
      "BLOCKED_NEEDS_HUMAN",
      `an unresolved uncertain webhook create is recorded (${marker.marker.detail ?? marker.marker.name}); inspect via list or dashboard and delete any remote webhook before creating another`,
      {
        action: "webhook",
        cleanup_required: "yes",
        do_not_revoke_secret_key: "yes",
      },
    );
  }

  const createdAt = io.now().toISOString();
  const preMark = writeOwnershipMarker(stateDir, {
    version: 1,
    status: "uncertain_create",
    name,
    created_at: createdAt,
    detail: "POST webhook create in flight",
  });
  if (!preMark.ok) {
    return blocked("BLOCKED_ENV", preMark.detail, { action: "webhook" });
  }

  const response = await callApi(io, plan, secrets);
  if (response.httpStatus === undefined) {
    writeOwnershipMarker(stateDir, {
      version: 1,
      status: "uncertain_create",
      name,
      created_at: createdAt,
      detail: `network failure after POST dispatch: ${response.detail}`,
    });
    return {
      exitCode: 2,
      stdout: lines({
        status: "BLOCKED_NEEDS_HUMAN",
        detail: `${response.detail}; remote creation is uncertain — inspect via list or the RevenueCat dashboard and delete any created webhook before revoking the secret key`,
        cleanup_required: "yes",
        do_not_revoke_secret_key: "yes",
        network: "1",
        action: "webhook",
      }),
    };
  }
  if (response.httpStatus === 429) {
    clearOwnershipMarker(stateDir);
    return {
      exitCode: 2,
      stdout: lines({
        status: "BLOCKED_RATE_LIMIT",
        http_status: 429,
        detail: response.detail,
        network: "1",
        action: "webhook",
      }),
    };
  }
  if (response.httpStatus >= 400 && response.httpStatus < 500) {
    clearOwnershipMarker(stateDir);
    return {
      exitCode: 2,
      stdout: lines({
        status: "BLOCKED_ENV",
        http_status: response.httpStatus,
        detail: response.detail,
        network: "1",
        action: "webhook",
      }),
    };
  }
  if (response.httpStatus !== 201 || response.json === undefined) {
    writeOwnershipMarker(stateDir, {
      version: 1,
      status: "uncertain_create",
      name,
      created_at: createdAt,
      detail: `unexpected response after POST (${response.detail})`,
    });
    return {
      exitCode: 2,
      stdout: lines({
        status: "BLOCKED_NEEDS_HUMAN",
        http_status: response.httpStatus,
        detail: `${response.detail}; remote creation is uncertain — inspect via list or the RevenueCat dashboard and delete any created webhook before revoking the secret key`,
        cleanup_required: "yes",
        do_not_revoke_secret_key: "yes",
        network: "1",
        action: "webhook",
      }),
    };
  }
  const id = typeof response.json.id === "string" ? response.json.id : "";
  const signing = signingSecretOf(response.json);
  if (!validId(id)) {
    writeOwnershipMarker(stateDir, {
      version: 1,
      status: "uncertain_create",
      name,
      created_at: createdAt,
      detail: "POST returned 201 without a usable webhook id",
    });
    return {
      exitCode: 2,
      stdout: lines({
        status: "BLOCKED_NEEDS_HUMAN",
        http_status: 201,
        webhook_id_stored: "no",
        signing_secret_present: signing ? "yes" : "no",
        signing_secret_stored: "no",
        cleanup_required: "yes",
        do_not_revoke_secret_key: "yes",
        detail:
          "POST returned 201 without a usable webhook id; inspect via list or the RevenueCat dashboard and delete the remote webhook before revoking the secret key",
        network: "1",
        action: "webhook",
      }),
    };
  }
  const updates: Record<string, string> = { [CREDENTIAL_NAMES.webhookId]: id };
  const signingStorable = signing !== undefined && /^[A-Za-z0-9._~+/=-]{1,5000}$/.test(signing);
  if (signingStorable && signing !== undefined) updates[CREDENTIAL_NAMES.signingSecret] = signing;
  const persist = io.writeCredentials ?? writeCredentialValues;
  let wrote: { readonly ok: true } | { readonly ok: false; readonly detail: string };
  try {
    wrote = persist(loaded.credentials.path, updates);
  } catch (err) {
    wrote = {
      ok: false,
      detail: err instanceof Error ? err.message : "failed to persist credentials.env",
    };
  }
  if (!wrote.ok) {
    writeOwnershipMarker(stateDir, {
      version: 1,
      status: "uncertain_create",
      name,
      created_at: createdAt,
      detail: `webhook created (HTTP 201) but failed to persist webhook id: ${redactText(wrote.detail, secrets)}`,
    });
    return {
      exitCode: 2,
      stdout: lines({
        status: "BLOCKED_NEEDS_HUMAN",
        http_status: 201,
        webhook_id_stored: "no",
        signing_secret_present: signing ? "yes" : "no",
        signing_secret_stored: "no",
        cleanup_required: "yes",
        do_not_revoke_secret_key: "yes",
        detail: `webhook created (HTTP 201) but failed to persist credentials.env (${redactText(wrote.detail, secrets)}); inspect via list or the RevenueCat dashboard and delete the remote webhook before revoking the secret key`,
        network: "1",
        action: "webhook",
      }),
    };
  }
  writeOwnershipMarker(stateDir, {
    version: 1,
    status: "active",
    name,
    created_at: createdAt,
  });
  return {
    exitCode: 0,
    stdout: lines({
      status: "ok",
      http_status: 201,
      webhook_id_stored: "yes",
      signing_secret_present: signing ? "yes" : "no",
      signing_secret_stored: signingStorable ? "yes" : "no",
      network: "1",
      action: "webhook",
    }),
  };
}

async function runList(stateDir: string, dryRun: boolean, io: WebhookIo): Promise<ScriptResult> {
  const loaded = loadState(stateDir);
  if ("error" in loaded) return blocked(loaded.status, loaded.error, { action: "webhook" });
  const verdict = evaluateApproval(loaded.approvalsRaw, "webhook");
  const values = loaded.credentials.privateOk ? loaded.credentials.values : {};
  const rawProjectId = values[CREDENTIAL_NAMES.projectId];
  const rawSecret = values[CREDENTIAL_NAMES.secretApiKey];
  const secrets = secretValues(values);
  const plan = buildListPlan(rawProjectId ?? "missing", rawSecret ?? "missing");
  if (dryRun) {
    const stdout = `${lines({ status: "dry-run", approval: verdict.ok ? "ok" : "missing", project_authorized: loaded.projectAuth.ok ? "yes" : "no", network: "none" })}${renderPlan(plan, secrets)}`;
    if (!verdict.ok)
      return {
        exitCode: 2,
        stdout: `${stdout}${lines({ blocked: "BLOCKED_APPROVAL", detail: verdict.detail })}`,
      };
    return { exitCode: 0, stdout };
  }
  if (!verdict.ok) return blocked("BLOCKED_APPROVAL", verdict.detail, { action: "webhook" });
  const ready = readySecrets(loaded, rawProjectId, rawSecret);
  if (ready) return ready;
  const projectId = rawProjectId as string;
  const secret = rawSecret as string;
  const items: Record<string, unknown>[] = [];
  let page: string | undefined = webhookCollectionUrl(projectId);
  let calls = 0;
  while (page && calls < 5) {
    const response = await callApi(io, buildListPlan(projectId, secret, page), secrets);
    calls += 1;
    if (response.httpStatus === 429) {
      return blocked("BLOCKED_RATE_LIMIT", response.detail, {
        action: "webhook",
        network: String(calls),
      });
    }
    if (response.httpStatus !== 200 || response.json === undefined) {
      return blocked("BLOCKED_ENV", response.detail, {
        action: "webhook",
        http_status: String(response.httpStatus ?? 0),
      });
    }
    const rows = Array.isArray(response.json.items) ? response.json.items : [];
    for (const row of rows) {
      const pub = publicIntegration(row);
      if (pub) items.push(pub);
    }
    const next =
      typeof response.json.next_page === "string"
        ? sameOriginPage(response.json.next_page, projectId)
        : undefined;
    if (
      typeof response.json.next_page === "string" &&
      response.json.next_page.length > 0 &&
      next === undefined
    ) {
      return blocked("BLOCKED_ENV", "list next_page is not on the RevenueCat API origin", {
        action: "webhook",
      });
    }
    page = next;
    if (calls === 5 && page) {
      return {
        exitCode: 2,
        stdout: `${lines({ status: "BLOCKED_ENV", detail: "list truncated", network: String(calls) })}${redactText(JSON.stringify(items), secrets)}\n`,
      };
    }
  }
  return {
    exitCode: 0,
    stdout: `${lines({ status: "ok", count: items.length, network: String(calls), action: "webhook" })}${redactText(JSON.stringify(items), secrets)}\n`,
  };
}

async function runDelete(
  stateDir: string,
  flags: Record<string, string | boolean | undefined>,
  dryRun: boolean,
  io: WebhookIo,
): Promise<ScriptResult> {
  const loaded = loadState(stateDir);
  if ("error" in loaded) return blocked(loaded.status, loaded.error, { action: "webhook" });
  const verdict = evaluateApproval(loaded.approvalsRaw, "webhook");
  const values = loaded.credentials.privateOk ? loaded.credentials.values : {};
  const rawProjectId = values[CREDENTIAL_NAMES.projectId];
  const rawSecret = values[CREDENTIAL_NAMES.secretApiKey];
  const fromFlag = flagString(flags, "id");
  const fromFile = values[CREDENTIAL_NAMES.webhookId];
  const secrets = secretValues(values);
  const drySecrets = fromFlag && fromFlag.length >= 8 ? [...secrets, fromFlag] : secrets;
  const dryPlan = buildDeletePlan(
    rawProjectId ?? "missing",
    fromFile ?? "missing",
    rawSecret ?? "missing",
  );
  if (dryRun) {
    const stdout = `${lines({
      status: "dry-run",
      approval: verdict.ok ? "ok" : "missing",
      project_authorized: loaded.projectAuth.ok ? "yes" : "no",
      stored_webhook_id_present: fromFile && validId(fromFile) ? "yes" : "no",
      network: "none",
    })}${renderPlan(dryPlan, drySecrets)}`;
    if (!verdict.ok)
      return {
        exitCode: 2,
        stdout: `${stdout}${lines({ blocked: "BLOCKED_APPROVAL", detail: verdict.detail })}`,
      };
    return { exitCode: 0, stdout };
  }
  if (!verdict.ok) return blocked("BLOCKED_APPROVAL", verdict.detail, { action: "webhook" });
  const ready = readySecrets(loaded, rawProjectId, rawSecret);
  if (ready) return ready;
  if (!fromFile || !validId(fromFile)) {
    return blocked(
      "BLOCKED_CREDENTIALS",
      "no stored webhook id in credentials.env; delete only removes a webhook recorded by create",
      { action: "webhook" },
    );
  }
  if (fromFlag !== undefined && fromFlag !== fromFile) {
    return blocked(
      "BLOCKED_ENV",
      "delete --id does not match the webhook id stored in credentials.env",
      {
        action: "webhook",
      },
    );
  }
  const plan = buildDeletePlan(rawProjectId as string, fromFile, rawSecret as string);
  const response = await callApi(io, plan, drySecrets);
  if (response.httpStatus === 429) {
    return blocked("BLOCKED_RATE_LIMIT", response.detail, {
      action: "webhook",
      cleanup_required: "yes",
      do_not_revoke_secret_key: "yes",
      network: "1",
    });
  }
  if (response.httpStatus !== 200 && response.httpStatus !== 204) {
    return blocked("BLOCKED_ENV", response.detail, {
      action: "webhook",
      http_status: String(response.httpStatus ?? 0),
      cleanup_required: "yes",
      do_not_revoke_secret_key: "yes",
      network: "1",
    });
  }
  const removeCred = io.removeCredential ?? removeCredentialKey;
  let credRemoved: { readonly ok: true } | { readonly ok: false; readonly detail: string };
  try {
    credRemoved = removeCred(loaded.credentials.path, CREDENTIAL_NAMES.webhookId);
  } catch (err) {
    credRemoved = {
      ok: false,
      detail: err instanceof Error ? err.message : "failed to update credentials.env",
    };
  }
  const clearMarker = io.clearMarker ?? clearOwnershipMarker;
  let markerCleared: { readonly ok: true } | { readonly ok: false; readonly detail: string };
  try {
    markerCleared = clearMarker(stateDir);
  } catch (err) {
    markerCleared = {
      ok: false,
      detail: err instanceof Error ? err.message : `failed to remove ${STATE_MARKER_FILENAME}`,
    };
  }
  if (!credRemoved.ok || !markerCleared.ok) {
    const failures = [
      !credRemoved.ok ? `credentials.env: ${redactText(credRemoved.detail, drySecrets)}` : "",
      !markerCleared.ok
        ? `${STATE_MARKER_FILENAME}: ${redactText(markerCleared.detail, drySecrets)}`
        : "",
    ]
      .filter((part) => part.length > 0)
      .join("; ");
    return {
      exitCode: 2,
      stdout: lines({
        status: "BLOCKED_ENV",
        http_status: response.httpStatus,
        remote_deleted: "yes",
        deleted: "yes",
        local_cleanup_complete: "no",
        webhook_id_removed: credRemoved.ok ? "yes" : "no",
        ownership_marker_cleared: markerCleared.ok ? "yes" : "no",
        ...(response.bodyReadError ? { body_unreadable: "yes" } : {}),
        detail: `remote webhook deletion succeeded (HTTP ${response.httpStatus}) but local cleanup failed (${failures}); do NOT repeat remote DELETE — fix the local filesystem issue and remove stale ${CREDENTIAL_NAMES.webhookId} / ${STATE_MARKER_FILENAME} locally`,
        network: "1",
        action: "webhook",
      }),
    };
  }
  return {
    exitCode: 0,
    stdout: lines({
      status: "ok",
      http_status: response.httpStatus,
      remote_deleted: "yes",
      deleted: "yes",
      local_cleanup_complete: "yes",
      webhook_id_removed: "yes",
      webhook_id_cleared: "yes",
      ownership_marker_cleared: "yes",
      ...(response.bodyReadError ? { body_unreadable: "yes" } : {}),
      network: "1",
      action: "webhook",
    }),
  };
}

async function runStore(
  stateDir: string,
  flags: Record<string, string | boolean | undefined>,
  io: WebhookIo,
): Promise<ScriptResult> {
  const name = flagString(flags, "name");
  if (!name || !(CREDENTIAL_NAME_LIST as readonly string[]).includes(name)) {
    return blocked("BLOCKED_ENV", "store --name must be a RevenueCat L2 credential name");
  }
  const loaded = loadState(stateDir);
  if ("error" in loaded) return blocked(loaded.status, loaded.error);
  const verdict = evaluateApproval(loaded.approvalsRaw, "keys");
  if (!verdict.ok) return blocked("BLOCKED_APPROVAL", verdict.detail, { action: "keys" });
  const raw = (await io.readStdin()).replace(/\r?\n$/, "");
  if (raw.includes("\n") || raw.length === 0)
    return blocked("BLOCKED_CREDENTIALS", "stdin must be one non-empty line");
  const wrote = writeCredentialValues(path.join(stateDir, "credentials.env"), { [name]: raw });
  if (!wrote.ok) return blocked("BLOCKED_CREDENTIALS", wrote.detail);
  const mode = readCredentialFile(path.join(stateDir, "credentials.env")).mode;
  return {
    exitCode: 0,
    stdout: lines({
      status: "ok",
      stored: name,
      bytes: raw.length,
      mode: mode === undefined ? "missing" : mode.toString(8).padStart(3, "0"),
      network: "none",
    }),
  };
}

function runCheck(
  stateDir: string,
  flags: Record<string, string | boolean | undefined>,
): ScriptResult {
  const action = flagString(flags, "action");
  if (!action || !L2_ACTIONS.includes(action as L2Action)) {
    return blocked("BLOCKED_ENV", "check-approval --action must name one L2 action");
  }
  const verdict = approvalFor(stateDir, action as L2Action);
  if ("exitCode" in verdict) return verdict;
  return {
    exitCode: 0,
    stdout: lines({
      status: "ok",
      action,
      approved_by: verdict.approvedBy,
      max_cost_usd_per_month: verdict.maxCost,
      running_total_usd_per_month: verdict.runningTotal,
      network: "none",
    }),
  };
}

function readySecrets(
  loaded: Exclude<ReturnType<typeof loadState>, { error: string }>,
  projectId: string | undefined,
  secret: string | undefined,
): ScriptResult | undefined {
  if (!loaded.credentials.exists)
    return blocked("BLOCKED_CREDENTIALS", "credentials.env is missing", { action: "webhook" });
  if (!loaded.credentials.privateOk) {
    return blocked(
      "BLOCKED_CREDENTIALS",
      loaded.credentials.error ?? "credentials.env is not mode 0600",
      { action: "webhook" },
    );
  }
  if (!loaded.projectAuth.ok) {
    return blocked(loaded.projectAuth.status, loaded.projectAuth.detail, { action: "webhook" });
  }
  if (!projectId || !validId(projectId))
    return blocked("BLOCKED_CREDENTIALS", "project id is missing or not an id", {
      action: "webhook",
    });
  if (!secret || secret.length === 0) {
    return blocked("BLOCKED_CREDENTIALS", `${CREDENTIAL_NAMES.secretApiKey} is missing`, {
      action: "webhook",
    });
  }
  if (!secret.startsWith("sk_")) {
    return blocked(
      "BLOCKED_CREDENTIALS",
      `${CREDENTIAL_NAMES.secretApiKey} must be a project secret API key prefixed sk_`,
      { action: "webhook" },
    );
  }
  return undefined;
}

interface CallOut {
  readonly exitCode: number;
  readonly httpStatus?: number | undefined;
  readonly bodyReadError?: boolean | undefined;
  readonly detail: string;
  readonly json?: Record<string, unknown> | undefined;
}

async function callApi(
  io: WebhookIo,
  plan: HttpPlan,
  secrets: readonly string[],
): Promise<CallOut & ScriptResult> {
  let response: Response;
  try {
    response = await io.fetch(plan.url, {
      method: plan.method,
      headers: { ...plan.headers },
      redirect: "error",
      ...(plan.body !== undefined ? { body: JSON.stringify(plan.body) } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "request failed";
    return { exitCode: 2, detail: redactText(message, secrets), stdout: "" };
  }
  const retry = response.headers.get("retry-after");
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    const message = err instanceof Error ? err.message : "response body read failed";
    const detail = [
      `http ${response.status}`,
      retry ? `retry_after ${retry}` : "",
      `body read failed: ${redactText(message, secrets).slice(0, 180)}`,
    ]
      .filter((part) => part.length > 0)
      .join("; ");
    return {
      exitCode: 2,
      httpStatus: response.status,
      bodyReadError: true,
      detail,
      stdout: "",
    };
  }
  let json: Record<string, unknown> | undefined;
  if (text.length > 0) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
        json = parsed as Record<string, unknown>;
    } catch {
      json = undefined;
    }
  }
  const message =
    json && typeof json.message === "string" ? redactText(json.message, secrets).slice(0, 180) : "";
  const detail = [
    `http ${response.status}`,
    retry ? `retry_after ${retry}` : "",
    message,
    json ? "" : redactText(text.slice(0, 180), secrets),
  ]
    .filter((part) => part.length > 0)
    .join("; ");
  return { exitCode: response.ok ? 0 : 2, httpStatus: response.status, detail, json, stdout: "" };
}

export async function runWebhook(argv: readonly string[], io: WebhookIo): Promise<ScriptResult> {
  const parsed = parse(argv);
  if (!parsed.ok) return parsed.result;
  const stateDir = resolveStateDir({
    ...(flagString(parsed.flags, "state-dir") !== undefined
      ? { flag: flagString(parsed.flags, "state-dir") }
      : {}),
    env: io.env,
    home: io.home,
  });
  const dryRun = parsed.flags["dry-run"] === true;
  if (parsed.command === "check-approval") {
    if (dryRun) {
      return blocked(
        "BLOCKED_ENV",
        "--dry-run is not supported for check-approval (supported subcommands: create, list, delete)",
      );
    }
    return runCheck(stateDir, parsed.flags);
  }
  if (parsed.command === "store") {
    if (dryRun) {
      return blocked(
        "BLOCKED_ENV",
        "--dry-run is not supported for store (supported subcommands: create, list, delete)",
      );
    }
    return runStore(stateDir, parsed.flags, io);
  }
  if (parsed.command === "create") return runCreate(stateDir, parsed.flags, dryRun, io);
  if (parsed.command === "list") return runList(stateDir, dryRun, io);
  if (parsed.command === "delete") return runDelete(stateDir, parsed.flags, dryRun, io);
  return blocked("BLOCKED_ENV", `unknown command ${parsed.command}`);
}

function defaultIo(): WebhookIo {
  return {
    fetch: globalThis.fetch,
    readStdin: async () => readFileSync(0, "utf8"),
    now: () => new Date(),
    env: process.env,
    home: homedir(),
  };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const result = await runWebhook(process.argv.slice(2), defaultIo());
  process.stdout.write(result.stdout);
  process.exit(result.exitCode);
}

export const webhookScriptPath = path.join(import.meta.dirname, "webhook.ts");
