import { base64ToBytes, bytesToUtf8 } from "../../core/index.ts";

type Json = Record<string, unknown>;

function decodeFixtureRecords(rawText: string): Json[] {
  const trimmed = rawText.trimStart();
  let parsed: unknown;
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    parsed = JSON.parse(trimmed);
  } else {
    const dataField = new URLSearchParams(rawText).get("data");
    if (dataField === null) throw new Error("fixture body is neither JSON nor form data=");
    const dataTrimmed = dataField.trim();
    const jsonText =
      dataTrimmed.startsWith("[") || dataTrimmed.startsWith("{")
        ? dataTrimmed
        : bytesToUtf8(base64ToBytes(dataTrimmed));
    parsed = JSON.parse(jsonText);
  }
  if (Array.isArray(parsed)) return parsed as Json[];
  const obj = parsed as Json;
  return Array.isArray(obj.batch) ? (obj.batch as Json[]) : [obj];
}

/**
 * Takes one event out of a recorded fixture, to be used as the shape of rendered events: the
 * renderer overwrites what the scenario decides (IDs, times, names, properties) and keeps
 * everything else exactly as the real SDK sent it. Importing the fixture file ties a renderer
 * to a recording: when the SDK is re-recorded under a new version directory, the import breaks
 * and the renderer has to be looked at again, which is the point.
 */
export function recordedEvent(fixture: unknown, pick: (event: Json) => boolean): Json {
  const request = (fixture as { request?: { body_base64?: string } }).request;
  if (!request?.body_base64) throw new Error("fixture has no request body");
  const events = decodeFixtureRecords(bytesToUtf8(base64ToBytes(request.body_base64)));
  const found = events.find(pick);
  if (!found) throw new Error("fixture holds no event matching the template predicate");
  return found;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}
