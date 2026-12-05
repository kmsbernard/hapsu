import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  bytesToBase64,
  type Format2FixtureFile,
  findStubResponse,
  type ProtocolHarness,
  type RawRequest,
  type Sender,
} from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

/** Allowlisted headers persisted in Format 2 fixtures (never cookies, §7.1). */
const HEADER_ALLOWLIST = new Set([
  "authorization",
  "content-type",
  "content-encoding",
  "user-agent",
  "origin",
  "access-control-request-method",
  "access-control-request-headers",
]);

function filterHeaders(
  raw: http.IncomingHttpHeaders,
  extraAllowed?: readonly string[],
): Record<string, string> {
  const allowed =
    extraAllowed && extraAllowed.length > 0
      ? new Set([...HEADER_ALLOWLIST, ...extraAllowed.map((h) => h.toLowerCase())])
      : HEADER_ALLOWLIST;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase();
    if (!allowed.has(lower)) continue;
    if (typeof v === "string") out[lower] = v;
    else if (Array.isArray(v)) out[lower] = v.join(", ");
  }
  return out;
}

export interface WebhookRecorderHandle {
  readonly port: number;
  readonly url: string;
  readonly outDir: string;
  readonly recordedFiles: readonly string[];
  close(): Promise<void>;
}

/**
 * Starts a local manifest-driven webhook recorder on `127.0.0.1` (default port 0) (§6.1, B5).
 *
 * - Classifies each delivery via `manifest.wire.classify` (unknown requests are still recorded
 *   and reported, never silently dropped — §3 rule 7).
 * - Decodes via `manifest.wire.decode` and enforces fail-closed fake-key verification via
 *   `manifest.wire.findKeys` against `manifest.wire.fakeKeys` (§6.1).
 * - Answers using `findStubResponse(manifest.wire, ...)` and writes Format 2 fixtures into `outDir`.
 */
export async function startWebhookRecorder(options: {
  readonly manifest: ProtocolHarness;
  readonly sender: Sender;
  readonly outDir: string;
  readonly port?: number | undefined;
  readonly scenario?: string | undefined;
  readonly allowAnyKey?: boolean | undefined;
}): Promise<WebhookRecorderHandle> {
  fs.mkdirSync(options.outDir, { recursive: true });
  const allowedFakeKeys = new Set(Object.values(options.manifest.wire.fakeKeys));
  const recordedFiles: string[] = [];
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks);
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = (req.method ?? "POST").toUpperCase();
    const headers = filterHeaders(req.headers, options.manifest.wire.recordedHeaders);

    const rawReq: RawRequest = {
      method,
      path: parsedUrl.pathname,
      query: parsedUrl.search.startsWith("?") ? parsedUrl.search.slice(1) : "",
      headers,
      body: rawBody.length > 0 ? new Uint8Array(rawBody) : null,
    };

    const classification = options.manifest.wire.classify(rawReq);
    const decoded = await options.manifest.wire.decode(rawReq);

    // Fail-closed key check (§6.1): refuse to write a fixture containing any real/unlisted key.
    if (!options.allowAnyKey) {
      const foundKeys = options.manifest.wire.findKeys(decoded, rawReq);
      const unknownKeys = foundKeys.filter((k) => !allowedFakeKeys.has(k));
      if (unknownKeys.length > 0) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "refused_non_fake_key",
            detail:
              "Webhook recorder refused to write a delivery carrying a token not listed in manifest fakeKeys. Configure the vendor webhook with the fake token from harness/credentials.json.",
          }),
        );
        return;
      }
    }

    const stub = findStubResponse(options.manifest.wire, method, rawReq.path) ?? {
      status: 200,
      body: { ok: true },
    };

    seq++;
    const scenario =
      options.scenario ?? (classification.kind === "unknown" ? "unknown" : "recorded-delivery");
    const receivedAt = new Date().toISOString();
    const fixture: Format2FixtureFile = {
      format: 2,
      scenario,
      seq,
      origin: "recorded",
      upstream: "stub",
      sender: { id: options.sender.id, version: options.sender.version },
      received_at: receivedAt,
      client_ip: "192.0.2.10",
      request: {
        method,
        path: rawReq.path,
        query: rawReq.query,
        headers,
        body_base64: bytesToBase64(new Uint8Array(rawBody)),
        body_text: decoded.text,
      },
      response: stub,
    };

    const fileName = `${scenario}-${String(seq).padStart(2, "0")}.json`;
    const filePath = path.join(options.outDir, fileName);
    fs.writeFileSync(filePath, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
    recordedFiles.push(filePath);

    res.writeHead(stub.status, {
      "content-type": "application/json",
      ...(stub.headers ?? {}),
    });
    res.end(stub.status === 204 ? undefined : JSON.stringify(stub.body));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind webhook recorder TCP port");
  }

  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    outDir: options.outDir,
    recordedFiles,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function parseFlag(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i]?.startsWith(`${name}=`)) return args[i]?.slice(name.length + 1);
  }
  return undefined;
}

/**
 * CLI entry for `pnpm harness record <protocol> [sender] [--mode payloads|faults] [--upstream stub|worker] [--port N] [--out DIR] [--scenario NAME] [--tls]`.
 * Routes by sender runtime from the manifest (zero hardcoded protocol names):
 * - `vendor-webhook`: local Format 2 webhook recorder + human tunnel checklist.
 * - `python-uv`: delegates to `apps/ingest/contract/run.ts`.
 * - `web-playwright`: delegates to `poc/5/web-recorder/record.mjs`.
 * - `rn-expo`: prints `BLOCKED_NEEDS_HUMAN` with the local RN recorder command.
 */
export async function runRecordCommand(args: readonly string[]): Promise<number> {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (
      a === "--mode" ||
      a === "--upstream" ||
      a === "--port" ||
      a === "--out" ||
      a === "--scenario" ||
      a === "--profiles"
    ) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    positionals.push(a);
  }

  const [protocol, senderArg] = positionals;
  if (!protocol) {
    console.error(
      `Usage: pnpm harness record <protocol> [sender] [--mode payloads|faults] [--upstream stub|worker] [--out DIR] [--tls]\nAvailable: ${BUILTIN_PROTOCOLS.map((p) => p.protocol).join(", ")}`,
    );
    return 1;
  }
  const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === protocol);
  if (!manifest) {
    console.error(`Unknown protocol "${protocol}".`);
    return 1;
  }

  const sender = senderArg
    ? manifest.senders.find((s) => s.id === senderArg)
    : (manifest.senders.find((s) => s.kind === "vendor") ??
      manifest.senders.find((s) => s.automated) ??
      manifest.senders[0]);

  if (!sender) {
    console.error(
      `Unknown sender "${senderArg ?? ""}" for "${protocol}". Available: ${manifest.senders.map((s) => s.id).join(", ")}`,
    );
    return 1;
  }

  if (sender.runtime === "python-uv") {
    if (!sender.driverScript) {
      console.log(`BLOCKED_ENV: ${protocol}/${sender.id} has no driverScript registered.`);
      return 2;
    }
    const mode = parseFlag(args, "--mode") ?? "payloads";
    const upstream = parseFlag(args, "--upstream") ?? "worker";
    const outDir = parseFlag(args, "--out");
    const runArgs = [
      "--experimental-strip-types",
      path.join(REPO_ROOT, "apps/ingest/contract/run.ts"),
      protocol,
      "--mode",
      mode,
      "--upstream",
      upstream,
      ...(outDir ? ["--out", outDir] : []),
      ...(args.includes("--tls") ? ["--tls"] : []),
      ...(args.includes("--no-tls") ? ["--no-tls"] : []),
    ];
    const res = spawnSync(process.execPath, runArgs, { cwd: REPO_ROOT, stdio: "inherit" });
    return res.status ?? 1;
  }

  if (sender.runtime === "web-playwright") {
    if (!sender.webDriver) {
      console.log(`BLOCKED_ENV: ${protocol}/${sender.id} has no webDriver registered.`);
      return 2;
    }
    const mode = parseFlag(args, "--mode") ?? "payloads";
    const outDir = parseFlag(args, "--out");
    const profiles = parseFlag(args, "--profiles");
    const runArgs = [
      "--experimental-strip-types",
      path.join(REPO_ROOT, "poc/5/web-recorder/record.mjs"),
      "--protocol",
      protocol,
      "--mode",
      mode,
      ...(outDir ? ["--out", outDir] : []),
      ...(profiles ? ["--profiles", profiles] : []),
    ];
    const res = spawnSync(process.execPath, runArgs, { cwd: REPO_ROOT, stdio: "inherit" });
    return res.status ?? 1;
  }

  if (sender.kind !== "vendor") {
    console.log(
      `BLOCKED_NEEDS_HUMAN: ${protocol}/${sender.id} (${sender.runtime}) requires a person with a device or emulator. Start \`node --experimental-strip-types poc/5/rn-recorder/recorder/recorder.ts --upstream ${parseFlag(args, "--upstream") ?? "worker"}\`.`,
    );
    return 2;
  }

  const vendorSender = sender;

  const portRaw = parseFlag(args, "--port");
  const port = portRaw !== undefined ? Number(portRaw) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid --port: ${portRaw}`);
    return 1;
  }

  const outDir =
    parseFlag(args, "--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), `hapsu-record-${protocol}-`));
  const scenario = parseFlag(args, "--scenario");

  const handle = await startWebhookRecorder({
    manifest,
    sender: vendorSender,
    outDir,
    port,
    scenario,
  });

  const fakeToken = manifest.wire.fakeKeys[vendorSender.id] ?? "<fake-token>";
  console.log(`=== Webhook Recorder Ready: ${protocol} ===`);
  console.log(`Listening on:   ${handle.url}`);
  console.log(`Output scratch: ${handle.outDir}`);
  console.log(`Expected token: Authorization: Bearer ${fakeToken}`);
  console.log("\nHuman checklist (brief §8 #8, design §6.1):");
  console.log("  1. Expose the listening URL via a tunnel (e.g. cloudflared tunnel --url ...)");
  console.log(
    "  2. In a throwaway vendor project, set the webhook URL and Authorization token above.",
  );
  console.log(
    "  3. Trigger: dashboard test event, sandbox purchase, trial, and one signed delivery.",
  );
  console.log("  4. Delete or rotate the throwaway webhook immediately after recording.");
  console.log(
    "  5. Put the throwaway signing secret in harness/credentials.json so signed deliveries verify in Level 1.",
  );
  console.log("  6. Press Ctrl+C to finish, then move verified Format 2 files into fixtures/.");

  await new Promise<void>((resolve) => {
    const stop = () => {
      handle.close().finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  console.log(`\nRecorded ${handle.recordedFiles.length} fixture(s) into ${handle.outDir}.`);
  return 0;
}
