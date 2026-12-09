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
  credentialValueOk,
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
  redactText,
  renderPlan,
  resolveStateDir,
  type ScriptResult,
  sameOriginPage,
  secretValues,
  signingSecretOf,
  validId,
  validName,
  webhookCollectionUrl,
  writeCredentialValues,
} from "./lib.ts";

export interface WebhookIo {
  readonly fetch: typeof fetch;
  readonly readStdin: () => Promise<string>;
  readonly now: () => Date;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
}

const USAGE = `usage: webhook.ts <create|list|delete|store|check-approval> [options]

  --dry-run       print the planned request with secrets redacted; make no call
  --state-dir DIR harness state directory (default: HAPSU_HARNESS_STATE_DIR,
                  else $XDG_STATE_HOME/hapsu-harness, else ~/.local/state/hapsu-harness)
  --url URL       create: https endpoint path ${"/webhooks/revenuecat"}
  --name NAME     create: integration name (default hapsu-l2-YYYY-MM-DD)
  --id ID         delete: webhook id (default: the id stored in credentials.env)
  --action NAME   check-approval: create_project, keys, tunnel, webhook, or test_store_purchase

store reads one credential value from stdin and writes it to credentials.env mode 0600.
It never prints the value. Live create, list, and delete refuse when the revenuecat_l2
approval record does not include the webhook action.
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
  if (!loaded.credentials.exists)
    return blocked("BLOCKED_CREDENTIALS", "credentials.env is missing", { action: "webhook" });
  if (!loaded.credentials.privateOk) {
    return blocked(
      "BLOCKED_CREDENTIALS",
      loaded.credentials.error ?? "credentials.env is not mode 0600",
      { action: "webhook" },
    );
  }
  if (loaded.projectsDetail)
    return blocked("BLOCKED_ENV", loaded.projectsDetail, { action: "webhook" });
  if (loaded.projectRole) {
    return blocked(
      "BLOCKED_CREDENTIALS",
      `project id is listed in projects.json as ${loaded.projectRole}`,
      { action: "webhook" },
    );
  }
  if (!rawProjectId || !validId(rawProjectId))
    return blocked("BLOCKED_CREDENTIALS", "project id is missing or not an id", {
      action: "webhook",
    });
  if (!rawSecret || rawSecret.length === 0)
    return blocked("BLOCKED_CREDENTIALS", `${CREDENTIAL_NAMES.secretApiKey} is missing`, {
      action: "webhook",
    });
  if (!rawSecret.startsWith("sk_"))
    return blocked(
      "BLOCKED_CREDENTIALS",
      `${CREDENTIAL_NAMES.secretApiKey} must be a project secret API key prefixed sk_`,
      { action: "webhook" },
    );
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

  const response = await callApi(io, plan, secrets);
  if (response.httpStatus === undefined)
    return blocked("BLOCKED_ENV", response.detail, { action: "webhook" });
  if (response.httpStatus !== 201 || response.json === undefined) {
    return {
      exitCode: 2,
      stdout: lines({
        status: response.httpStatus === 429 ? "BLOCKED_RATE_LIMIT" : "BLOCKED_ENV",
        http_status: response.httpStatus ?? 0,
        detail: response.detail,
        network: "1",
        action: "webhook",
      }),
    };
  }
  const id = typeof response.json.id === "string" ? response.json.id : "";
  const signing = signingSecretOf(response.json);
  const signingStorable =
    signing !== undefined && credentialValueOk(CREDENTIAL_NAMES.signingSecret, signing);
  const updates: Record<string, string> = {};
  if (validId(id)) updates[CREDENTIAL_NAMES.webhookId] = id;
  if (signingStorable && signing !== undefined) updates[CREDENTIAL_NAMES.signingSecret] = signing;
  if (Object.keys(updates).length > 0) {
    const wrote = writeCredentialValues(loaded.credentials.path, updates);
    if (!wrote.ok) return blocked("BLOCKED_CREDENTIALS", wrote.detail, { action: "webhook" });
  }
  return {
    exitCode: validId(id) ? 0 : 2,
    stdout: lines({
      status: validId(id) ? "ok" : "BLOCKED_ENV",
      http_status: 201,
      webhook_id_stored: validId(id) ? "yes" : "no",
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
    const stdout = `${lines({ status: "dry-run", approval: verdict.ok ? "ok" : "missing", network: "none" })}${renderPlan(plan, secrets)}`;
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
  const rawWebhookId = fromFlag ?? fromFile;
  const secrets = secretValues(values);
  const drySecrets = fromFlag && fromFlag.length >= 8 ? [...secrets, fromFlag] : secrets;
  const dryPlan = buildDeletePlan(
    rawProjectId ?? "missing",
    rawWebhookId ?? "missing",
    rawSecret ?? "missing",
  );
  if (dryRun) {
    const stdout = `${lines({ status: "dry-run", approval: verdict.ok ? "ok" : "missing", network: "none" })}${renderPlan(dryPlan, drySecrets)}`;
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
  if (fromFlag && fromFile && fromFlag !== fromFile) {
    return blocked("BLOCKED_ENV", "delete id does not match the id stored in credentials.env", {
      action: "webhook",
    });
  }
  if (!rawWebhookId || !validId(rawWebhookId))
    return blocked("BLOCKED_CREDENTIALS", "webhook id is missing or not an id", {
      action: "webhook",
    });
  const plan = buildDeletePlan(rawProjectId as string, rawWebhookId, rawSecret as string);
  const response = await callApi(io, plan, drySecrets);
  if (response.httpStatus === 429)
    return blocked("BLOCKED_RATE_LIMIT", response.detail, { action: "webhook", network: "1" });
  if (response.httpStatus !== 200 && response.httpStatus !== 204) {
    return blocked("BLOCKED_ENV", response.detail, {
      action: "webhook",
      http_status: String(response.httpStatus ?? 0),
      network: "1",
    });
  }
  return {
    exitCode: 0,
    stdout: lines({
      status: "ok",
      http_status: response.httpStatus,
      deleted: "yes",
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
  if (loaded.projectsDetail)
    return blocked("BLOCKED_ENV", loaded.projectsDetail, { action: "webhook" });
  if (loaded.projectRole) {
    return blocked(
      "BLOCKED_CREDENTIALS",
      `project id is listed in projects.json as ${loaded.projectRole}`,
      { action: "webhook" },
    );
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
  const text = await response.text();
  const retry = response.headers.get("retry-after");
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
  if (parsed.command === "check-approval") return runCheck(stateDir, parsed.flags);
  if (parsed.command === "store") return runStore(stateDir, parsed.flags, io);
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
