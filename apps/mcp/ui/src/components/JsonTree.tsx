/**
 * Safe, lazy-expanding JSON inspector for untrusted event properties and context.
 * Caps recursion depth, children per node, and displayed string length so adversarial payloads
 * cannot freeze the iframe or inject HTML.
 */

import { useState } from "preact/hooks";

const MAX_DEPTH = 8;
const MAX_CHILDREN = 100;
const MAX_PREVIEW_STRING = 240;

interface JsonNodeProps {
  readonly label?: string;
  readonly value: unknown;
  readonly depth: number;
}

function StringLeaf({ text }: { readonly text: string }) {
  const [expanded, setExpanded] = useState(false);
  if (text.length <= MAX_PREVIEW_STRING) {
    return <span class="json-str">{JSON.stringify(text)}</span>;
  }
  return (
    <span>
      <span class="json-str">
        {expanded ? JSON.stringify(text) : JSON.stringify(`${text.slice(0, MAX_PREVIEW_STRING)}…`)}
      </span>{" "}
      <button type="button" class="btn" onClick={() => setExpanded((v) => !v)}>
        {expanded ? "Collapse" : `+${text.length - MAX_PREVIEW_STRING} chars`}
      </button>
    </span>
  );
}

function JsonNode({ label, value, depth }: JsonNodeProps) {
  const [open, setOpen] = useState(depth < 1);
  const keyPrefix = label !== undefined ? <span class="json-key">{label}: </span> : null;

  if (value === null || value === undefined) {
    return (
      <div>
        {keyPrefix}
        <span class="json-null">null</span>
      </div>
    );
  }
  if (typeof value === "string") {
    return (
      <div>
        {keyPrefix}
        <StringLeaf text={value} />
      </div>
    );
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return (
      <div>
        {keyPrefix}
        <span class="json-num">{String(value)}</span>
      </div>
    );
  }

  const isArr = Array.isArray(value);
  const entries: readonly [string, unknown][] = isArr
    ? value.map((v, i) => [String(i), v])
    : Object.entries(value as Record<string, unknown>);

  if (entries.length === 0) {
    return (
      <div>
        {keyPrefix}
        <span class="json-null">{isArr ? "[]" : "{}"}</span>
      </div>
    );
  }

  if (depth >= MAX_DEPTH) {
    return (
      <div>
        {keyPrefix}
        <span class="json-null">
          {isArr
            ? `[… ${entries.length} items, max depth]`
            : `{… ${entries.length} keys, max depth}`}
        </span>
      </div>
    );
  }

  const shown = entries.slice(0, MAX_CHILDREN);
  const omitted = entries.length - shown.length;

  return (
    <div>
      <button type="button" class="json-toggle" onClick={() => setOpen((v) => !v)}>
        {open ? "▾ " : "▸ "}
        {keyPrefix}
        <span class="json-null">
          {isArr
            ? `Array(${entries.length})`
            : `{${entries.length} ${entries.length === 1 ? "key" : "keys"}}`}
        </span>
      </button>
      {open && (
        <div class="json-node">
          {shown.map(([k, v]) => (
            <JsonNode key={k} label={k} value={v} depth={depth + 1} />
          ))}
          {omitted > 0 && <div class="json-null">… +{omitted} more entries omitted</div>}
        </div>
      )}
    </div>
  );
}

export function JsonTree({
  title,
  value,
  isJson,
}: {
  readonly title: string;
  readonly value: unknown;
  readonly isJson: boolean;
}) {
  return (
    <div>
      <div class="day-label">{title}</div>
      <div class="json-tree">
        {isJson ? <JsonNode value={value} depth={0} /> : <StringLeaf text={String(value ?? "")} />}
      </div>
    </div>
  );
}
