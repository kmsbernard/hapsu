export * from "./helpers.mjs";

export function runWebRecorder(options?: {
  readonly protocolFilter?: string | null;
  readonly mode?: "payloads" | "faults";
  readonly outDir?: string | null;
  readonly profiles?: readonly string[] | null;
  readonly writeCommitted?: boolean;
  readonly assetsRoot?: string | null;
  readonly sdkVersion?: string | null;
}): Promise<{ readonly outDir: string; readonly reportPath: string; readonly report: unknown }>;
