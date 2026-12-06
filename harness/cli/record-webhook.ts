// Webhook recorder facade backed by the unified `createRecorderProxy` (H4, H12, §5, §6.1).
// ZERO hardcoded protocol, vendor, or SDK names.
import type { ProtocolHarness, Sender } from "../core/index.ts";
import { createRecorderProxy } from "./recorder-proxy.ts";

export { runRecordCommand } from "./record.ts";

export interface WebhookRecorderHandle {
  readonly port: number;
  readonly url: string;
  readonly outDir: string;
  readonly recordedFiles: readonly string[];
  close(): Promise<void>;
}

/**
 * Starts a local manifest-driven webhook recorder on `127.0.0.1` (default port 0) (§6.1, B5)
 * by delegating to the unified `createRecorderProxy` (H4).
 */
export async function startWebhookRecorder(options: {
  readonly manifest: ProtocolHarness;
  readonly sender: Sender;
  readonly outDir: string;
  readonly port?: number | undefined;
  readonly scenario?: string | undefined;
  readonly allowAnyKey?: boolean | undefined;
}): Promise<WebhookRecorderHandle> {
  const handle = await createRecorderProxy({
    manifests: [options.manifest],
    defaultSender: options.sender,
    outDir: options.outDir,
    port: options.port,
    scenario: options.scenario,
    upstream: "stub",
    allowAnyKey: options.allowAnyKey,
  });
  return {
    port: handle.port,
    url: handle.url,
    outDir: options.outDir,
    recordedFiles: handle.recordedFiles,
    close: handle.close,
  };
}
