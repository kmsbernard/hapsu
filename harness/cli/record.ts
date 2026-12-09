// Unified manifest-driven recorder CLI (`pnpm harness record <protocol> [sender]`) (H4, §5).
// ZERO hardcoded protocol, vendor, or SDK names — dispatches strictly by `sender.runtime`.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProtocolHarness, Sender } from "../core/index.ts";
import { BUILTIN_PROTOCOLS } from "../protocols/index.ts";
import { startWebhookRecorder } from "./record-webhook.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

export interface ParsedRecordArgs {
  readonly ok: true;
  readonly protocol: string;
  readonly sender?: string | undefined;
  readonly mode: "payloads" | "faults";
  readonly upstream: "stub" | "worker";
  readonly upstreamExplicit?: boolean | undefined;
  readonly outDir?: string | undefined;
  readonly port: number;
  readonly scenario?: string | undefined;
  readonly profiles?: string | undefined;
  readonly tls: boolean;
  readonly noTls: boolean;
  readonly interactive: boolean;
}

export type RecordDispatchPlan =
  | {
      readonly kind: "spawn";
      readonly runtime: string;
      readonly protocol: string;
      readonly sender: string;
      readonly command: string;
      readonly args: readonly string[];
    }
  | {
      readonly kind: "webhook-server";
      readonly runtime: string;
      readonly protocol: string;
      readonly sender: string;
      readonly port: number;
      readonly outDir?: string | undefined;
      readonly scenario?: string | undefined;
    }
  | {
      readonly kind: "blocked";
      readonly verdict: "BLOCKED_ENV" | "BLOCKED_NEEDS_HUMAN";
      readonly runtime: string;
      readonly protocol: string;
      readonly sender: string;
      readonly message: string;
    };

export function parseRecordArgs(
  args: readonly string[],
): ParsedRecordArgs | { readonly ok: false; readonly error: string } {
  const positionals: string[] = [];
  let mode: "payloads" | "faults" = "payloads";
  let upstream: "stub" | "worker" = "worker";
  let upstreamExplicit = false;
  let outDir: string | undefined;
  let port = 0;
  let scenario: string | undefined;
  let profiles: string | undefined;
  let tls = false;
  let noTls = false;
  let interactive = false;

  const takeValue = (arg: string, flag: string, idxRef: { i: number }): string | null => {
    const val = arg === flag ? args[++idxRef.i] : arg.slice(flag.length + 1);
    return val && !val.startsWith("-") ? val : null;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const idxRef = { i };
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const val = takeValue(arg, "--mode", idxRef);
      i = idxRef.i;
      if (val !== "payloads" && val !== "faults") {
        return { ok: false, error: `Invalid --mode "${val ?? ""}" (expected payloads or faults)` };
      }
      mode = val;
    } else if (arg === "--upstream" || arg.startsWith("--upstream=")) {
      const val = takeValue(arg, "--upstream", idxRef);
      i = idxRef.i;
      if (val !== "stub" && val !== "worker") {
        return { ok: false, error: `Invalid --upstream "${val ?? ""}" (expected stub or worker)` };
      }
      upstream = val;
      upstreamExplicit = true;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const val = takeValue(arg, "--out", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--out requires a directory path" };
      outDir = val;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const val = takeValue(arg, "--port", idxRef);
      i = idxRef.i;
      const n = Number(val);
      if (!val || !Number.isInteger(n) || n < 0 || n > 65535) {
        return { ok: false, error: `Invalid --port "${val ?? ""}"` };
      }
      port = n;
    } else if (arg === "--scenario" || arg.startsWith("--scenario=")) {
      const val = takeValue(arg, "--scenario", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--scenario requires a value" };
      scenario = val;
    } else if (arg === "--profiles" || arg.startsWith("--profiles=")) {
      const val = takeValue(arg, "--profiles", idxRef);
      i = idxRef.i;
      if (!val) return { ok: false, error: "--profiles requires a value" };
      profiles = val;
    } else if (arg === "--tls") {
      tls = true;
    } else if (arg === "--no-tls") {
      noTls = true;
    } else if (arg === "--interactive") {
      interactive = true;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown flag: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }

  const [protocol, sender] = positionals;
  if (!protocol || positionals.length > 2) {
    return {
      ok: false,
      error: `Usage: pnpm harness record <protocol> [sender] [--mode payloads|faults] [--upstream stub|worker] [--out DIR] [--tls]`,
    };
  }

  return {
    ok: true,
    protocol,
    ...(sender ? { sender } : {}),
    mode,
    upstream,
    ...(upstreamExplicit ? { upstreamExplicit: true } : {}),
    ...(outDir ? { outDir } : {}),
    port,
    ...(scenario ? { scenario } : {}),
    ...(profiles ? { profiles } : {}),
    tls,
    noTls,
    interactive,
  };
}

export function resolveRecordSender(
  manifest: ProtocolHarness,
  senderArg?: string,
): Sender | undefined {
  if (senderArg) {
    return manifest.senders.find((s) => s.id === senderArg);
  }
  return (
    manifest.senders.find((s) => s.kind === "vendor") ??
    manifest.senders.find((s) => s.automated) ??
    manifest.senders[0]
  );
}

/**
 * Pure dispatcher that maps `(manifest, sender, parsedArgs)` into a concrete execution plan
 * based strictly on `sender.runtime` (§5, §6.3).
 */
export function buildRecordDispatchPlan(
  manifest: ProtocolHarness,
  sender: Sender,
  parsed: ParsedRecordArgs,
  repoRoot: string = REPO_ROOT,
): RecordDispatchPlan {
  if (sender.runtime === "python-uv") {
    if (!sender.driverScript) {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} has no driverScript registered.`,
      };
    }
    return {
      kind: "spawn",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      command: process.execPath,
      args: [
        "--experimental-strip-types",
        path.join(repoRoot, "apps/ingest/contract/run.ts"),
        manifest.protocol,
        "--sender",
        sender.id,
        "--mode",
        parsed.mode,
        "--upstream",
        parsed.upstream,
        ...(parsed.outDir ? ["--out", parsed.outDir] : []),
        ...(parsed.tls ? ["--tls"] : []),
        ...(parsed.noTls ? ["--no-tls"] : []),
      ],
    };
  }

  if (sender.runtime === "node") {
    if (!sender.driverScript) {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} has no driverScript registered.`,
      };
    }
    if (parsed.upstreamExplicit && parsed.upstream !== "stub") {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} (${sender.runtime}) only supports --upstream stub (got --upstream ${parsed.upstream}).`,
      };
    }
    return {
      kind: "spawn",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      command: process.execPath,
      args: [
        "--experimental-strip-types",
        path.join(repoRoot, sender.driverScript),
        "--mode",
        parsed.mode,
        ...(parsed.outDir ? ["--out", parsed.outDir] : []),
      ],
    };
  }

  if (sender.runtime === "web-playwright") {
    if (!sender.webDriver) {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} has no webDriver registered.`,
      };
    }
    if (parsed.upstreamExplicit && parsed.upstream !== "stub") {
      return {
        kind: "blocked",
        verdict: "BLOCKED_ENV",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        message: `BLOCKED_ENV: ${manifest.protocol}/${sender.id} (${sender.runtime}) only supports --upstream stub (got --upstream ${parsed.upstream}).`,
      };
    }
    return {
      kind: "spawn",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      command: process.execPath,
      args: [
        "--experimental-strip-types",
        path.join(repoRoot, "poc/5/web-recorder/record.mjs"),
        "--protocol",
        manifest.protocol,
        "--mode",
        parsed.mode,
        ...(parsed.outDir ? ["--out", parsed.outDir] : []),
        ...(parsed.profiles ? ["--profiles", parsed.profiles] : []),
      ],
    };
  }

  if (sender.runtime === "rn-expo") {
    const rnArgs = [
      "--experimental-strip-types",
      path.join(repoRoot, "poc/5/rn-recorder/recorder/recorder.ts"),
      "--upstream",
      parsed.upstream,
      "--protocol",
      manifest.protocol,
      "--sender",
      sender.id,
      ...(parsed.outDir ? ["--format2-out", parsed.outDir] : []),
    ];
    if (parsed.interactive) {
      return {
        kind: "spawn",
        runtime: sender.runtime,
        protocol: manifest.protocol,
        sender: sender.id,
        command: process.execPath,
        args: rnArgs,
      };
    }
    return {
      kind: "blocked",
      verdict: "BLOCKED_NEEDS_HUMAN",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      message: `BLOCKED_NEEDS_HUMAN: ${manifest.protocol}/${sender.id} (${sender.runtime}) requires a person with a device or emulator. Re-run with \`--interactive\` or start \`node --experimental-strip-types poc/5/rn-recorder/recorder/recorder.ts --upstream ${parsed.upstream} --protocol ${manifest.protocol} --sender ${sender.id} --format2-out ${parsed.outDir ?? "fixtures"}\`.`,
    };
  }

  if (sender.kind === "vendor") {
    return {
      kind: "webhook-server",
      runtime: sender.runtime,
      protocol: manifest.protocol,
      sender: sender.id,
      port: parsed.port,
      ...(parsed.outDir ? { outDir: parsed.outDir } : {}),
      ...(parsed.scenario ? { scenario: parsed.scenario } : {}),
    };
  }

  return {
    kind: "blocked",
    verdict: "BLOCKED_ENV",
    runtime: sender.runtime,
    protocol: manifest.protocol,
    sender: sender.id,
    message: `BLOCKED_ENV: unsupported recorder runtime "${sender.runtime}" for ${manifest.protocol}/${sender.id}.`,
  };
}

export async function runRecordCommand(args: readonly string[]): Promise<number> {
  const parsed = parseRecordArgs(args);
  if (!parsed.ok) {
    console.error(
      `${parsed.error}\nAvailable protocols: ${BUILTIN_PROTOCOLS.map((p) => p.protocol).join(", ")}`,
    );
    return 1;
  }

  const manifest = BUILTIN_PROTOCOLS.find((p) => p.protocol === parsed.protocol);
  if (!manifest) {
    console.error(
      `Unknown protocol "${parsed.protocol}". Available: ${BUILTIN_PROTOCOLS.map((p) => p.protocol).join(", ")}`,
    );
    return 1;
  }

  const sender = resolveRecordSender(manifest, parsed.sender);
  if (!sender) {
    console.error(
      `Unknown sender "${parsed.sender ?? ""}" for "${manifest.protocol}". Available: ${manifest.senders.map((s) => s.id).join(", ")}`,
    );
    return 1;
  }

  const plan = buildRecordDispatchPlan(manifest, sender, parsed);
  if (plan.kind === "blocked") {
    console.log(plan.message);
    return 2;
  }
  if (plan.kind === "spawn") {
    const res = spawnSync(plan.command, [...plan.args], { cwd: REPO_ROOT, stdio: "inherit" });
    return res.status ?? 1;
  }

  const outDir =
    plan.outDir ?? fs.mkdtempSync(path.join(os.tmpdir(), `hapsu-record-${manifest.protocol}-`));
  const handle = await startWebhookRecorder({
    manifest,
    sender,
    outDir,
    port: plan.port,
    scenario: plan.scenario,
  });

  const fakeToken = manifest.wire.fakeKeys[sender.id] ?? "<fake-token>";
  console.log(`=== Webhook Recorder Ready: ${manifest.protocol} ===`);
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
