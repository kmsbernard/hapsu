/**
 * Structured logs: one JSON object per line, which Workers Logs indexes by field.
 * Callers pass only values that are safe to keep: job reports are redacted before they get
 * here, and nothing from the Worker environment is ever logged.
 */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ service: "hapsu-cleanup", event, ...fields }));
}
