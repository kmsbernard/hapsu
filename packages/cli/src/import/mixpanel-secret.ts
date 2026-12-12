/**
 * The `MIXPANEL_SERVICE_ACCOUNT` secret (`username:secret`). Free of Node and Workers imports so
 * the `hapsu-jobs` Worker and the container's stager derive the same redaction list.
 */

/**
 * Shorter strings are never redacted: replacing "e" everywhere would destroy the JSON reports the
 * redaction runs on. So a shorter secret is not accepted either.
 */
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
    throw new Error(
      `MIXPANEL_SERVICE_ACCOUNT must be "<username>:<secret>" with a secret of at least ${MIN_SECRET_LENGTH} characters`,
    );
  }
  return pair;
}

/**
 * Every form of the secret that must never be printed: the pair, the secret alone, and Base64.
 * Leaves out forms too short to redact, which only a value that cannot be used has.
 */
export function mixpanelSecretForms(raw: string | undefined): string[] {
  const pair = raw?.trim();
  if (!pair) return [];
  const secret = pair.slice(pair.indexOf(":") + 1);
  return [pair, secret, basicCredentials(pair)].filter((form) => form.length >= MIN_SECRET_LENGTH);
}

/**
 * The same for the two halves as an operator enters them. Lists the secret itself: a colon in the
 * username would make `mixpanelSecretForms` cut the pair in the wrong place.
 */
export function mixpanelEnteredSecretForms(username: string, secret: string): string[] {
  const bare = secret.trim();
  if (bare.length < MIN_SECRET_LENGTH) return [];
  return [bare, ...mixpanelSecretForms(`${username.trim()}:${bare}`)];
}

/** The environment variables an operator puts the two halves of a service account in. */
export const MIXPANEL_USERNAME_ENV = "MIXPANEL_SERVICE_ACCOUNT_USERNAME";
export const MIXPANEL_SECRET_ENV = "MIXPANEL_SERVICE_ACCOUNT_SECRET";

/**
 * Every form of the service account in the environment that must never be printed. Includes the
 * stored pair, which an operator may have exported to set it by hand.
 */
export function mixpanelEnvironmentSecrets(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  return [
    ...mixpanelEnteredSecretForms(env[MIXPANEL_USERNAME_ENV] ?? "", env[MIXPANEL_SECRET_ENV] ?? ""),
    ...mixpanelSecretForms(env.MIXPANEL_SERVICE_ACCOUNT),
  ];
}

/**
 * The `username:secret` pair from the environment: null when neither variable is set, an error
 * message when the two cannot form a pair. The message never contains any part of a value.
 */
export function mixpanelServiceAccountFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): { readonly pair: string } | { readonly problem: string } | null {
  const username = env[MIXPANEL_USERNAME_ENV]?.trim();
  const secret = env[MIXPANEL_SECRET_ENV]?.trim();
  if (!username && !secret) return null;
  if (!username || !secret) {
    return { problem: `set both ${MIXPANEL_USERNAME_ENV} and ${MIXPANEL_SECRET_ENV}` };
  }
  const problem = mixpanelUsernameProblem(username) ?? mixpanelSecretProblem(secret);
  return problem ? { problem } : { pair: `${username}:${secret}` };
}

/** Why this cannot be a service account username, or undefined. */
export function mixpanelUsernameProblem(raw: string): string | undefined {
  const username = raw.trim();
  if (!username) return "Enter the service account username";
  if (/[\s:]/.test(username)) {
    return "The service account username must not contain spaces or colons";
  }
  return undefined;
}

/** Why this cannot be a service account secret, or undefined. */
export function mixpanelSecretProblem(raw: string): string | undefined {
  const secret = raw.trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    return `Paste the full service account secret (at least ${MIN_SECRET_LENGTH} characters)`;
  }
  if (/\s/.test(secret)) return "The service account secret must not contain spaces";
  return undefined;
}
