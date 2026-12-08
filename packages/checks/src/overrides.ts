/**
 * A3: a filtered or golden-skipped check is a failure.
 * Workflow files must not set these. The skip guard also rejects them in the process environment.
 * `expires_when` is not used here; these are never allowlisted.
 */

export const WORKFLOW_OVERRIDE_PATTERNS: readonly {
  readonly id: string;
  readonly pattern: RegExp;
}[] = [
  { id: "HARNESS_SKIP_GOLDEN", pattern: /HARNESS_SKIP_GOLDEN/ },
  { id: "HARNESS_FILTER_*", pattern: /HARNESS_FILTER_/ },
  { id: "QUALITY_*", pattern: /QUALITY_/ },
];

export function workflowOverrideHits(text: string): string[] {
  return WORKFLOW_OVERRIDE_PATTERNS.filter((rule) => rule.pattern.test(text)).map(
    (rule) => rule.id,
  );
}

export function envOverrideKeys(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env)
    .filter(
      (key) =>
        key === "HARNESS_SKIP_GOLDEN" ||
        key.startsWith("HARNESS_FILTER_") ||
        key.startsWith("QUALITY_"),
    )
    .sort();
}
