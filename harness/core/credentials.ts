// Single test-credentials file helpers (§6.1).
// Used by apps/ingest/vitest.config.ts, manifests, replay tests, and recorders.

export interface WebhookCredentialEntry {
  readonly project: string;
  readonly token: string;
  readonly signing_secret?: string | undefined;
}

export interface TestCredentials {
  readonly writeKeys: Readonly<Record<string, string>>;
  readonly webhooks: Readonly<Record<string, readonly WebhookCredentialEntry[]>>;
  readonly personalKeys?: Readonly<Record<string, readonly string[]>> | undefined;
}

/** Env binding name for a webhook source secret, matching `apps/ingest/src/shell/keys.ts`. */
export function webhookBindingName(source: string): string {
  return `INGEST_WEBHOOK_${source.toUpperCase()}`;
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
 * Returns every credential string in the test-credentials file (write keys, webhook tokens,
 * webhook signing secrets, and personal keys) for credential-leak checks.
 */
export function allCredentialValues(creds: TestCredentials): readonly string[] {
  const values = new Set<string>();
  for (const key of Object.keys(creds.writeKeys)) {
    if (key.length > 0) values.add(key);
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
