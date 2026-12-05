import { runStageCli } from "./cli.ts";

process.exitCode = await runStageCli(process.argv.slice(2), process.env);
