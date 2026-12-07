import { resolve } from "node:path";
import { BUILTIN_PROTOCOLS } from "../../../harness/protocols/index.ts";

export function parseWebRecorderArgs(argv) {
  let protocolFilter = null;
  let mode = "payloads";
  let outDir = null;
  let profiles = null;
  let writeCommitted = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--protocol" || arg.startsWith("--protocol=")) {
      protocolFilter = arg === "--protocol" ? argv[++i] : arg.slice("--protocol=".length);
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = arg === "--mode" ? argv[++i] : arg.slice("--mode=".length);
      if (val !== "payloads" && val !== "faults") {
        throw new Error(`Invalid --mode "${val ?? ""}" (expected: payloads | faults)`);
      }
      mode = val;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const val = arg === "--out" ? argv[++i] : arg.slice("--out=".length);
      if (!val) throw new Error("--out requires a directory path");
      outDir = resolve(val);
    } else if (arg === "--profiles" || arg.startsWith("--profiles=")) {
      const val = arg === "--profiles" ? argv[++i] : arg.slice("--profiles=".length);
      profiles = (val ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--write-committed") {
      writeCommitted = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!protocolFilter) {
      protocolFilter = arg;
    }
  }
  return { protocolFilter, mode, outDir, profiles, writeCommitted };
}

export function discoverWebSenders(manifests = BUILTIN_PROTOCOLS) {
  const found = [];
  for (const manifest of manifests) {
    for (const sender of manifest.senders) {
      if (sender.runtime === "web-playwright" && sender.webDriver) {
        found.push({ manifest, sender, driver: sender.webDriver });
      }
    }
  }
  return found;
}

/**
 * Takes the next matching planned fault step for a request classification.
 * Exported for unit testing.
 */
export function takePlannedFault(planQueue, routeKind) {
  for (let i = 0; i < planQueue.length; i++) {
    const step = planQueue[i];
    if (step.times === 0) continue;
    if (step.routes === "ingest" && routeKind !== "ingest") continue;
    if (step.times > 0) step.times -= 1;
    if (step.times === 0) planQueue.splice(i, 1);
    return { ...step };
  }
  return null;
}
