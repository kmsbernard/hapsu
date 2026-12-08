import { base64ToBytes, bytesToUtf8 } from "../../core/index.ts";

type Json = Record<string, unknown>;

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
  const body = JSON.parse(bytesToUtf8(base64ToBytes(request.body_base64))) as Json;
  const events = Array.isArray(body.batch) ? (body.batch as Json[]) : [body];
  const found = events.find(pick);
  if (!found) throw new Error("fixture holds no event matching the template predicate");
  return found;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}
