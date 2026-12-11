/**
 * `pnpm harness measure <name>`: one-off live measurements that a design asks for before its spec
 * rows freeze. Each entry lives beside its service; this table is the only place that names them,
 * so `harness/cli/index.ts` stays free of protocol names (§15 H2a/H2b).
 */
import { runMeasureCommand as runMixpanelImportMeasure } from "./measure-mixpanel.ts";

interface Measurement {
  readonly usage: readonly string[];
  readonly run: (argv: readonly string[]) => Promise<number>;
}

const MEASUREMENTS: Readonly<Record<string, Measurement>> = {
  "mixpanel-import": {
    usage: [
      "  measure mixpanel-import [--confirm-live] [--only STEPS] [--out PATH] [--markdown]",
      "      Mixpanel import measurements on mixpanel/scratch (design remote-mixpanel-import §3.8).",
      "      Prints the plan unless --confirm-live. Exit: 0=observed, 1=usage, 2=not run or blocked",
    ],
    run: (argv) => runMixpanelImportMeasure(argv),
  },
};

export const MEASURE_USAGE: readonly string[] = Object.values(MEASUREMENTS).flatMap((m) => m.usage);

/** `argv` is everything after `measure`: the measurement name, then its own flags (passed on whole). */
export async function runMeasure(argv: readonly string[]): Promise<number> {
  const name = argv[0];
  const entry = name === undefined ? undefined : MEASUREMENTS[name];
  if (!entry) {
    console.error(`usage: pnpm harness measure <${Object.keys(MEASUREMENTS).join("|")}> [flags]`);
    return 1;
  }
  return await entry.run(argv);
}
