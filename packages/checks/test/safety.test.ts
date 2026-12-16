// spec: 6.7.requirements
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fallbackTeardownTarget, teardownNameDecision } from "../../cli/src/cf/instance-guard.ts";
import { assertInstanceOperationAllowed, assertTeardownAllowed } from "../../cli/src/cf/naming.ts";
import {
  allowlistProblems,
  cacheTtlProblems,
  fallbackScriptWired,
  fallbackWorkflowWired,
  hardcodedInstanceNames,
  INSTANCE_GUARD_SITES,
  type InstanceGuardSources,
  instanceGuardProblems,
  isTokenShaped,
  maskSecret,
  privacyDefaultProblems,
  r2TokenBindings,
  type SecretAllowEntry,
  scanSecrets,
  streamHttpProblems,
  stripSourceComments,
  teardownGuardWired,
  trackedTextFiles,
} from "../src/safety.ts";
import { repoRoot } from "./repo.ts";

function read(rel: string): string {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

/** Built at runtime so the test source does not itself contain a token-shaped literal. */
function shapedToken(prefix: string): string {
  const alphabet = "AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUuVvWwXxYyZz0123456789";
  let body = "";
  for (let i = 0; i < 36; i++) body += alphabet[i] ?? "";
  return prefix + body;
}

/** Synthetic protected names: the current form, the older form, and both CI fallback forms. */
const PROTECTED = ["hapsu-prod", "hapsu-d1-k3x9qa", "hapsu-e2eabc123", "hapsu-importabc123"];
const UNPROTECTED = { HAPSU_CONFIG_DIR: "/nonexistent/hapsu-test-config" };

function fallbackPrinted(
  kind: "e2e" | "import",
  instance: string,
  protection: Record<string, string> = UNPROTECTED,
): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hapsu-fallback-"));
  const file = path.join(dir, "state.json");
  writeFileSync(file, JSON.stringify({ instance }));
  try {
    return execFileSync(process.execPath, ["e2e/src/print-fallback-instance.ts", kind, file], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HAPSU_PROTECTED_INSTANCES: "", ...protection },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("G-13 autonomous-operation safety", () => {
  it("ingest wrangler has no R2 token binding", () => {
    const wrangler = read("apps/ingest/wrangler.jsonc");
    expect(r2TokenBindings(wrangler)).toEqual([]);
    const withBucket = wrangler.replace(
      '"pipelines": [',
      '"r2_buckets": [{ "binding": "EVENTS_BUCKET", "bucket_name": "example" }],\n  "pipelines": [',
    );
    expect(r2TokenBindings(withBucket).length).toBeGreaterThan(0);
    const withToken = wrangler.replace(
      '"vars": {',
      '"secrets": { "required": ["HAPSU_CATALOG_TOKEN"] },\n  "vars": {',
    );
    expect(r2TokenBindings(withToken).join("\n")).toContain("HAPSU_CATALOG_TOKEN");
  });

  it("stream HTTP endpoint stays off", () => {
    const init = read("packages/cli/src/cf/init.ts");
    const provision = read("harness/tools/provision/provision.py");
    expect(streamHttpProblems(init, provision)).toEqual([]);
    const enabled = init.replace(/"--http-enabled",\s*"false"/, '"--http-enabled", "true"');
    expect(streamHttpProblems(enabled, provision).length).toBeGreaterThan(0);
    const provisionOn = provision.replace(
      '"true" if http_ingest else "false"',
      '"true" if http_ingest else "true"',
    );
    expect(streamHttpProblems(init, provisionOn).length).toBeGreaterThan(0);
  });

  it("teardown, the e2e fallback, init, and upgrade refuse protected and invalid names", () => {
    const guard = read("packages/cli/src/cf/instance-guard.ts");
    expect(guard).not.toContain("TODO(N1)");
    expect(guard).toContain("issue #57");

    const context = { env: UNPROTECTED };
    const configDir = mkdtempSync(path.join(tmpdir(), "hapsu-protected-"));
    const file = path.join(configDir, "protected-instances.json");
    writeFileSync(file, JSON.stringify({ protectedInstances: PROTECTED }), { mode: 0o600 });
    try {
      const sources: [Record<string, string>, string][] = [
        [
          { ...UNPROTECTED, HAPSU_PROTECTED_INSTANCES: PROTECTED.join(", ") },
          "HAPSU_PROTECTED_INSTANCES",
        ],
        [{ HAPSU_CONFIG_DIR: configDir }, file],
      ];
      for (const [env, source] of sources) {
        for (const name of PROTECTED) {
          expect(teardownNameDecision(name, { env })).toMatchObject({
            ok: false,
            reason: "protected",
          });
          expect(() => assertTeardownAllowed(name, { env })).toThrow(`listed in ${source}`);
          for (const operation of ["init", "upgrade"] as const) {
            expect(() => assertInstanceOperationAllowed(name, operation, { env })).toThrow(
              `listed in ${source}`,
            );
          }
          for (const kind of ["e2e", "import"] as const) {
            expect(fallbackTeardownTarget(name, kind, { env })).toBeNull();
          }
        }
        expect(fallbackPrinted("e2e", "hapsu-e2eabc123", env)).toBe("");
        expect(fallbackPrinted("import", "hapsu-importabc123", env)).toBe("");
      }
      // A list that cannot be read refuses names it would not have listed.
      writeFileSync(file, "{");
      const broken = { env: { HAPSU_CONFIG_DIR: configDir } };
      expect(() => assertTeardownAllowed("hapsu-demo", broken)).toThrow("could not be checked");
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
    expect(teardownNameDecision("events_stream", context).ok).toBe(false);
    expect(teardownNameDecision("hapsu-ingest", context).ok).toBe(false);
    expect(teardownNameDecision("hapsu-mcp", context).ok).toBe(false);
    expect(teardownNameDecision("hapsu-jobs", context).ok).toBe(false);
    expect(teardownNameDecision("hapsu-d1-k3x9qa", context).ok).toBe(false);
    expect(teardownNameDecision("hapsu-prod", context)).toEqual({ ok: true, name: "hapsu-prod" });
    expect(fallbackPrinted("e2e", "events_stream")).toBe("");
    expect(fallbackPrinted("e2e", "hapsu-e2e-abc123")).toBe("");
    expect(fallbackPrinted("e2e", "hapsu-e2eabc123")).toBe("hapsu-e2eabc123");
    expect(fallbackPrinted("import", "hapsu-importabc123")).toBe("hapsu-importabc123");
    expect(fallbackPrinted("e2e", "hapsu-d1k3x9qa")).toBe("");
    expect(fallbackTeardownTarget("hapsu-d1k3x9qa", "e2e", context)).toBeNull();

    const teardown = read("packages/cli/src/cf/teardown.ts");
    const command = read("packages/cli/src/commands/cf.ts");
    const script = read("e2e/src/print-fallback-instance.ts");
    const nightly = read(".github/workflows/nightly-e2e.yml");
    const checkD = read(".github/workflows/import-verify.yml");
    expect(teardownGuardWired(teardown)).toBe(true);
    expect(teardownGuardWired(command)).toBe(true);
    expect(fallbackScriptWired(script)).toBe(true);
    expect(fallbackWorkflowWired(nightly, "e2e")).toBe(true);
    expect(fallbackWorkflowWired(checkD, "import")).toBe(true);
    expect(teardownGuardWired(teardown.replaceAll("assertTeardownAllowed(", "note("))).toBe(false);
    expect(
      teardownGuardWired(
        teardown.replaceAll("assertTeardownAllowed(", "// assertTeardownAllowed("),
      ),
    ).toBe(false);
    expect(fallbackScriptWired(script.replaceAll("fallbackTeardownTarget(", "note("))).toBe(false);
    expect(
      fallbackScriptWired(
        script.replaceAll("fallbackTeardownTarget(", "// fallbackTeardownTarget("),
      ),
    ).toBe(false);

    expect(() => assertInstanceOperationAllowed("events_stream", "init", context)).toThrow(
      /refusing instance name/,
    );
    expect(() => assertInstanceOperationAllowed("hapsu-ingest", "upgrade", context)).toThrow(
      /refusing instance name/,
    );
    expect(() => assertInstanceOperationAllowed("hapsu-d1-k3x9qa", "init", context)).toThrow(
      /refusing instance name/,
    );
    expect(assertInstanceOperationAllowed("hapsu-prod", "init", context)).toBe("hapsu-prod");
    expect(assertInstanceOperationAllowed("hapsu-prod", "upgrade", context)).toBe("hapsu-prod");

    const naming = read("packages/cli/src/cf/naming.ts");
    const wizard = read("packages/cli/src/cf/init-wizard.ts");
    const guards: InstanceGuardSources = {
      command,
      wizard,
      naming,
      teardown,
      fallback: script,
    };
    expect(instanceGuardProblems(guards)).toEqual([]);
    for (const site of INSTANCE_GUARD_SITES) {
      const key = site.file;
      const removed = {
        ...guards,
        [key]: guards[key].replace(site.snippet, "/* guard removed */"),
      };
      expect(removed[key]).not.toBe(guards[key]);
      expect(instanceGuardProblems(removed).some((problem) => problem.includes(site.label))).toBe(
        true,
      );
      const commented = {
        ...guards,
        [key]: guards[key].replace(site.snippet, `// ${site.snippet}`),
      };
      expect(instanceGuardProblems(commented).some((problem) => problem.includes(site.label))).toBe(
        true,
      );
    }
    const decisionRemoved = naming.replace(
      "teardownNameDecision(name, context)",
      "unchecked(name)",
    );
    expect(
      instanceGuardProblems({ ...guards, naming: decisionRemoved }).some((problem) =>
        problem.includes("teardownNameDecision"),
      ),
    ).toBe(true);
    expect(
      fallbackWorkflowWired(
        nightly.replaceAll(
          "e2e/src/print-fallback-instance.ts e2e",
          "node -e 'process.stdout.write(data.instance)'",
        ),
        "e2e",
      ),
    ).toBe(false);
  });

  it("the published CLI source names no deployed instance", () => {
    const sources = [...trackedTextFiles(repoRoot)].filter(([file]) =>
      file.startsWith("packages/cli/src/"),
    );
    expect(sources.map(([file]) => file)).toContain("packages/cli/src/cf/instance-guard.ts");
    const hits = sources.flatMap(([file, text]) =>
      hardcodedInstanceNames(text).map((name) => `${file}: ${name}`),
    );
    expect(hits).toEqual([]);

    for (const name of ["hapsu-d1-k3x9qa", "hapsu-aa-bb-c12345", "hapsu_d1_k3x9qa"]) {
      expect(hardcodedInstanceNames(`const x = ["${name}"];`)).toEqual([name]);
    }
    expect(hardcodedInstanceNames("hapsu_d1_k3x9qa_events_stream")).toEqual(["hapsu_d1_k3x9qa"]);
    expect(hardcodedInstanceNames("hapsu-prod hapsu-jobs-import hapsu-ingest-staging")).toEqual([]);
    // The guard itself holds no name at all, in any form.
    const guard = stripSourceComments(read("packages/cli/src/cf/instance-guard.ts"));
    expect(guard.match(/["'`]hapsu-[a-z0-9-]+["'`]/g)).toBeNull();
  });

  it("tracked files have no token-shaped secret outside the allowlist", () => {
    const files = trackedTextFiles(repoRoot);
    const allowlist = JSON.parse(
      read("packages/checks/secret-allowlist.json"),
    ) as SecretAllowEntry[];
    expect(allowlistProblems(allowlist, files)).toEqual([]);
    expect(scanSecrets(files, allowlist)).toEqual([]);
    const fixture = allowlist.find((entry) => entry.file === "apps/mcp/test/mcp/helpers.ts");
    expect(fixture).toBeDefined();
    const withoutFixture = allowlist.filter((entry) => entry !== fixture);
    // The full corpus is checked above. Mutations only need the affected files;
    // rescanning every fixture for each mutation exceeds CI's per-test timeout.
    const unlisted = scanSecrets(
      new Map([["apps/mcp/test/mcp/helpers.ts", files.get("apps/mcp/test/mcp/helpers.ts") ?? ""]]),
      withoutFixture,
    );
    expect(unlisted.some((hit) => hit.file === "apps/mcp/test/mcp/helpers.ts")).toBe(true);
    expect(JSON.stringify(unlisted)).not.toContain(fixture?.text ?? "");

    const labeled = new Map<string, string>();
    labeled.set("README.md", 'export const WEBHOOK_TOKEN = "wh_tok_secret_value_001";\n');
    expect(scanSecrets(labeled, allowlist).some((hit) => hit.file === "README.md")).toBe(false);

    const token = shapedToken("phc_");
    expect(isTokenShaped(token)).toBe(true);
    const mutated = new Map<string, string>();
    mutated.set("README.md", `${files.get("README.md") ?? ""}\n${token}\n`);
    const hits = scanSecrets(mutated, allowlist);
    expect(hits.some((hit) => hit.file === "README.md" && hit.rule === "posthog")).toBe(true);
    expect(JSON.stringify(hits)).not.toContain(token);
    expect(hits.every((hit) => hit.masked === maskSecret(token) || hit.file !== "README.md")).toBe(
      true,
    );

    const suppressed = scanSecrets(mutated, [
      ...allowlist,
      { file: "README.md", text: token, reason: "in-memory fixture" },
    ]);
    expect(suppressed.some((hit) => hit.file === "README.md")).toBe(false);
    const wrongFile = scanSecrets(mutated, [
      ...allowlist,
      { file: "docs/guides/sdks.md", text: token, reason: "wrong file" },
    ]);
    expect(wrongFile.some((hit) => hit.file === "README.md")).toBe(true);

    const assigned = shapedToken("");
    mutated.set("README.md", `${files.get("README.md") ?? ""}\nCF_API_TOKEN=${assigned}\n`);
    const cloudflare = scanSecrets(mutated, allowlist);
    expect(cloudflare.some((hit) => hit.rule === "cloudflare-assigned")).toBe(true);
    expect(JSON.stringify(cloudflare)).not.toContain(assigned);
  });

  it("guide privacy defaults and cache TTLs match the parser constants", () => {
    const hygiene = read("apps/ingest/src/adapters/hygiene.ts");
    const config = read("apps/ingest/src/shell/config.ts");
    const privacy = read("docs/guides/privacy-security-gdpr.md");
    const operations = read("docs/guides/operations.md");
    expect(privacyDefaultProblems(hygiene, config, privacy, operations)).toEqual([]);
    const flipped = hygiene.replace("collectIp: false", "collectIp: true");
    expect(privacyDefaultProblems(flipped, config, privacy, operations).length).toBeGreaterThan(0);

    const toolDir = path.join(repoRoot, "apps/mcp/src/tools");
    const sources = readdirSync(toolDir)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => readFileSync(path.join(toolDir, name), "utf8"));
    expect(cacheTtlProblems(operations, sources)).toEqual([]);
    const slower = operations.replace("`get_status` (5 min)", "`get_status` (6 min)");
    expect(cacheTtlProblems(slower, sources).length).toBeGreaterThan(0);
  });
});
