/**
 * Writes get-schema-response.json: get_schema's envelope for the PoC 1 golden context
 * (namespace hapsu). The tool is static, so this needs no engine and no credentials.
 *
 *   node --experimental-transform-types --no-warnings apps/mcp/test/fixtures/snapshot-get-schema.ts
 *   pnpm format
 */

import { writeFileSync } from "node:fs";
import golden from "../../../../poc/1/golden/tools/get_schema.json" with { type: "json" };
import { toolContextFromEnv } from "../../src/mcp/context.ts";
import { createToolRegistry } from "../../src/tools/index.ts";

const ctx = {
  ...toolContextFromEnv({
    HAPSU_NAMESPACE: golden.context.namespace,
    DEFAULT_PROJECT_ID: golden.context.defaultProjectId,
  }),
  now: () => new Date(golden.now),
};
const response = await createToolRegistry().call("get_schema", {}, ctx);
writeFileSync(
  new URL("./get-schema-response.json", import.meta.url),
  `${JSON.stringify(response, null, 2)}\n`,
);
