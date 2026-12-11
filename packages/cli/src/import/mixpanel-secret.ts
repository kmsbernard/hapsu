/**
 * The `MIXPANEL_SERVICE_ACCOUNT` secret (`username:secret`). Free of Node and Workers imports so
 * the `hapsu-jobs` Worker and the container's stager derive the same redaction list.
 */

/** Shorter strings are not redacted (`net.ts` `redactSecrets`), so they are not accepted either. */
const MIN_SECRET_LENGTH = 8;

/** `Authorization: Basic` credentials of a `username:secret` pair. */
export function basicCredentials(pair: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(pair)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Trims and checks the stored pair. The error never contains any part of the value. */
export function parseMixpanelServiceAccount(raw: string): string {
  const pair = raw.trim();
  const sep = pair.indexOf(":");
  if (sep < 1 || pair.length - sep - 1 < MIN_SECRET_LENGTH) {
    throw new Error('MIXPANEL_SERVICE_ACCOUNT must be "<username>:<secret>"');
  }
  return pair;
}

/** Every form of the secret that must never be printed: the pair, the secret alone, and Base64. */
export function mixpanelSecretForms(raw: string | undefined): string[] {
  const pair = raw?.trim();
  if (!pair) return [];
  const secret = pair.slice(pair.indexOf(":") + 1);
  return [pair, secret, basicCredentials(pair)].filter((form) => form !== "");
}
