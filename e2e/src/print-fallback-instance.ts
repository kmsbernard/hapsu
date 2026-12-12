/**
 * Prints the instance name a CI fallback may tear down, or nothing.
 * Nightly E2E passes `e2e`; Check D passes `import`. A protected name, a name
 * that fails the instance pattern, and a name this job did not create print nothing,
 * so the workflow does not call teardown. Unreadable protection configuration prints nothing
 * and fails with the reason on stderr.
 */
import { readFileSync } from "node:fs";
import { fallbackTeardownTarget } from "@hapsu/cli/src/cf/instance-guard.ts";

const kind = process.argv[2];
const file = process.argv[3];
if ((kind !== "e2e" && kind !== "import") || file === undefined) {
  process.exit(2);
}

let instance: unknown;
try {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (parsed !== null && typeof parsed === "object" && "instance" in parsed) {
    instance = parsed.instance;
  }
} catch {
  process.exit(0);
}

const name = fallbackTeardownTarget(instance, kind, { env: process.env });
if (name !== null) process.stdout.write(name);
