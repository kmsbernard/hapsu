import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUILTIN_PROTOCOLS } from "../../../harness/protocols/index.ts";

export function parseWebRecorderArgs(argv) {
  let protocolFilter = null;
  let mode = "payloads";
  let outDir = null;
  let profiles = null;
  let writeCommitted = false;
  let assetsRoot = null;
  let sdkVersion = null;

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
    } else if (arg === "--assets-root" || arg.startsWith("--assets-root=")) {
      const val = arg === "--assets-root" ? argv[++i] : arg.slice("--assets-root=".length);
      if (!val) throw new Error("--assets-root requires a directory path");
      assetsRoot = resolve(val);
    } else if (arg === "--sdk-version" || arg.startsWith("--sdk-version=")) {
      const val = arg === "--sdk-version" ? argv[++i] : arg.slice("--sdk-version=".length);
      if (!val) throw new Error("--sdk-version requires a version string");
      sdkVersion = val.trim();
    } else if (arg === "--write-committed") {
      writeCommitted = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!protocolFilter) {
      protocolFilter = arg;
    }
  }
  return {
    protocolFilter,
    mode,
    outDir,
    profiles,
    writeCommitted,
    ...(assetsRoot ? { assetsRoot } : {}),
    ...(sdkVersion ? { sdkVersion } : {}),
  };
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

/**
 * Stages a single web journey's files (`<slug>-NN.json`, `<slug>.calls.json`, `<slug>.meta.json`)
 * in a temporary directory first, then reconciles ONLY that journey into `targetDir`:
 * - Writes all newly staged files into `targetDir`.
 * - Removes stale numbered `<slug>-NN.json` tail files from an earlier longer recording.
 * - Never touches files belonging to other profiles or scenarios in `targetDir`.
 * - Reports any stale `<slug>-NN.rows.json` whose companion fixture was removed so golden-row
 *   cleanup stays explicit for review (§7.4–7.5).
 */
export async function reconcileWebJourneyFiles(targetDir, scenarioSlug, files) {
  const stageDir = await mkdtemp(join(tmpdir(), "hapsu-web-stage-"));
  const writtenFiles = [];
  const removedStaleFixtures = [];
  const staleRowsFiles = [];
  const escapedSlug = scenarioSlug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fixturePattern = new RegExp(`^${escapedSlug}-(\\d+)\\.json$`);
  const rowsPattern = new RegExp(`^${escapedSlug}-(\\d+)\\.rows\\.json$`);

  try {
    // 1. Write the complete journey into stageDir first so partial failures never corrupt targetDir.
    const stagedNames = new Set();
    for (const [name, content] of Object.entries(files)) {
      stagedNames.add(name);
      await writeFile(join(stageDir, name), content, "utf8");
    }

    // 2. Back up any existing files that will be replaced or pruned, then publish staged files
    //    and prune stale tails. If ANY step fails (e.g. EISDIR/EACCES), roll back everything so
    //    the existing journey stays intact.
    const backups = new Map();
    const created = [];
    try {
      for (const name of stagedNames) {
        const src = join(stageDir, name);
        const dst = join(targetDir, name);
        try {
          const prev = await readFile(dst);
          backups.set(dst, prev);
        } catch (err) {
          if (!(err && typeof err === "object" && "code" in err && err.code === "ENOENT")) {
            throw err;
          }
        }
        try {
          await rename(src, dst);
        } catch (err) {
          if (err && typeof err === "object" && "code" in err && err.code === "EXDEV") {
            await writeFile(dst, files[name], "utf8");
            await rm(src, { force: true });
          } else {
            throw err;
          }
        }
        if (!backups.has(dst)) created.push(dst);
        writtenFiles.push(dst);
      }

      // 3. Prune stale tail fixtures for THIS journey only; flag stale golden rows explicitly.
      const entries = await readdir(targetDir);
      for (const name of entries) {
        if (fixturePattern.test(name) && !stagedNames.has(name)) {
          const full = join(targetDir, name);
          // Read before unlinking so directories fail loudly (EISDIR) and removed files can roll back.
          const prev = await readFile(full);
          backups.set(full, prev);
          await rm(full, { force: true });
          removedStaleFixtures.push(full);
        } else {
          const rowsMatch = rowsPattern.exec(name);
          if (rowsMatch) {
            const companionFixture = `${scenarioSlug}-${rowsMatch[1]}.json`;
            if (!stagedNames.has(companionFixture)) {
              staleRowsFiles.push(join(targetDir, name));
            }
          }
        }
      }
    } catch (publishErr) {
      for (const [dst, prev] of backups.entries()) {
        try {
          await writeFile(dst, prev);
        } catch {
          // best-effort rollback
        }
      }
      for (const dst of created) {
        try {
          await rm(dst, { force: true });
        } catch {
          // best-effort rollback
        }
      }
      throw publishErr;
    }

    return { writtenFiles, removedStaleFixtures, staleRowsFiles };
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}
