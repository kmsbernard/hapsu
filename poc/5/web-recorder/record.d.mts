export * from "./helpers.mjs";

export function runWebRecorder(options?: {
  readonly protocolFilter?: string | null;
  readonly mode?: "payloads" | "faults";
  readonly outDir?: string | null;
  readonly profiles?: readonly string[] | null;
  readonly writeCommitted?: boolean;
}): Promise<{ readonly outDir: string; readonly reportPath: string; readonly report: unknown }>;
