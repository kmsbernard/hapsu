// Single test-credentials file helpers (§6.1).
// Used by apps/ingest/vitest.config.ts, manifests, replay tests, and recorders.

export interface WebhookCredentialEntry {
  readonly project: string;
  readonly token: string;
  readonly signing_secret?: string | undefined;
}

export interface ContractFaultKeyEntry {
  readonly project: string;
  readonly mode: string;
}

export interface TestCredentials {
  readonly writeKeys: Readonly<Record<string, string>>;
  readonly webhooks: Readonly<Record<string, readonly WebhookCredentialEntry[]>>;
  readonly personalKeys?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly contractFaultKeys?: Readonly<Record<string, ContractFaultKeyEntry>> | undefined;
  readonly revokedTestKeys?: Readonly<Record<string, readonly string[]>> | undefined;
}

/** Env binding name for a webhook source secret, matching `apps/ingest/src/shell/keys.ts`. */
export function webhookBindingName(source: string): string {
  return `INGEST_WEBHOOK_${source.toUpperCase()}`;
}

/**
 * Combines normal write keys and contract fault-injection keys for live contract Worker bindings.
 * Keeps `writeKeys` identical to `apps/ingest/test/write-keys.json` while giving recorders a
 * single source of truth for fault-injection project IDs (§6.1).
 */
export function contractWriteKeysFromCredentials(creds: TestCredentials): {
  readonly writeKeys: Record<string, string>;
  readonly failProjects: readonly string[];
  readonly failOnceProjects: readonly string[];
} {
  const writeKeys: Record<string, string> = { ...creds.writeKeys };
  const failProjects: string[] = [];
  const failOnceProjects: string[] = [];
  if (creds.contractFaultKeys) {
    for (const [key, entry] of Object.entries(creds.contractFaultKeys)) {
      writeKeys[key] = entry.project;
      if (entry.mode === "always") failProjects.push(entry.project);
      else if (entry.mode === "once") failOnceProjects.push(entry.project);
    }
  }
  return { writeKeys, failProjects, failOnceProjects };
}

/**
 * Converts the unified test-credentials file into the Miniflare secret bindings expected by
 * `hapsu-ingest` (`INGEST_WRITE_KEYS` plus one `INGEST_WEBHOOK_<SOURCE>` per webhook source).
 */
export function miniflareBindingsFromCredentials(creds: TestCredentials): Record<string, string> {
  const bindings: Record<string, string> = {
    INGEST_WRITE_KEYS: JSON.stringify(creds.writeKeys),
  };
  for (const [source, entries] of Object.entries(creds.webhooks)) {
    bindings[webhookBindingName(source)] = JSON.stringify(entries);
  }
  return bindings;
}

/**
 * Returns every credential string in the test-credentials file (write keys, fault keys,
 * webhook tokens, webhook signing secrets, personal keys, and revoked test keys) for
 * credential-leak and fail-closed recorder checks.
 */
export function allCredentialValues(creds: TestCredentials): readonly string[] {
  const values = new Set<string>();
  for (const key of Object.keys(creds.writeKeys)) {
    if (key.length > 0) values.add(key);
  }
  if (creds.contractFaultKeys) {
    for (const key of Object.keys(creds.contractFaultKeys)) {
      if (key.length > 0) values.add(key);
    }
  }
  if (creds.revokedTestKeys) {
    for (const list of Object.values(creds.revokedTestKeys)) {
      for (const key of list) {
        if (key.length > 0) values.add(key);
      }
    }
  }
  for (const entries of Object.values(creds.webhooks)) {
    for (const entry of entries) {
      if (entry.token.length > 0) values.add(entry.token);
      if (entry.signing_secret && entry.signing_secret.length > 0) {
        values.add(entry.signing_secret);
      }
    }
  }
  if (creds.personalKeys) {
    for (const list of Object.values(creds.personalKeys)) {
      for (const key of list) {
        if (key.length > 0) values.add(key);
      }
    }
  }
  return [...values];
}
