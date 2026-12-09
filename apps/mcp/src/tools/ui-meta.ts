/**
 * Helpers for bounded, versioned `_meta.hapsu_ui` payloads passed to the MCP Apps viewer.
 *
 * UI-only metadata never enters the model's text envelope (ToolRegistry strips it by default and
 * `toMcpResult` moves it into `CallToolResult._meta.hapsu_ui`). Capping total bytes and per-value
 * strings guarantees untrusted event payloads cannot blow up postMessage transfer or iframe memory.
 */

export const UI_META_VERSION = 1;
export const MAX_UI_META_BYTES = 512 * 1024;
export const MAX_UI_VALUE_CHARS = 32 * 1024;

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Shortens a single string value for UI display while recording how many characters were omitted. */
export function capUiString(
  value: string,
  maxChars: number = MAX_UI_VALUE_CHARS,
): {
  readonly text: string;
  readonly truncated: boolean;
} {
  if (value.length <= maxChars) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, maxChars)}…[+${value.length - maxChars} chars]`,
    truncated: true,
  };
}

/**
 * Fits an array of items in-order into `maxBytes` in a single linear pass (measuring each item
 * once rather than re-serializing the whole payload in a binary search).
 *
 * Always guarantees the returned envelope fits within `maxBytes`: if even the empty envelope
 * would exceed `maxBytes`, throws an explicit error during development/testing or falls back to
 * a minimal truncated sentinel envelope.
 */
export function fitUiArray<T>(
  items: readonly T[],
  buildEnvelope: (slice: readonly T[], truncated: boolean) => Record<string, unknown>,
  maxBytes: number = MAX_UI_META_BYTES,
): Record<string, unknown> {
  // Measure the base envelope with an empty array (both truncated=false and truncated=true).
  const emptyTruncated = buildEnvelope([], true);
  const baseBytes = utf8ByteLength(JSON.stringify(emptyTruncated));
  if (baseBytes > maxBytes) {
    return {
      v: UI_META_VERSION,
      ui_truncated: true,
      ui_budget_exceeded: true,
    };
  }

  // Reserve small headroom for metadata fields that change when truncated (e.g. `next_before`).
  const itemBudget = Math.max(0, maxBytes - baseBytes - 256);
  let used = 0;
  let take = 0;
  for (let i = 0; i < items.length; i++) {
    const itemBytes = utf8ByteLength(JSON.stringify(items[i])) + (i > 0 ? 1 : 0);
    if (used + itemBytes > itemBudget) break;
    used += itemBytes;
    take = i + 1;
  }

  // Verify the built envelope actually stays within maxBytes; trim if extra dynamic fields pushed over.
  let truncated = take < items.length;
  let candidate = buildEnvelope(items.slice(0, take), truncated);
  while (utf8ByteLength(JSON.stringify(candidate)) > maxBytes && take > 0) {
    take--;
    truncated = true;
    candidate = buildEnvelope(items.slice(0, take), true);
  }
  if (utf8ByteLength(JSON.stringify(candidate)) > maxBytes) {
    return {
      v: UI_META_VERSION,
      ui_truncated: true,
      ui_budget_exceeded: true,
    };
  }
  return candidate;
}
