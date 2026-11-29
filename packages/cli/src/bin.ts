import { nodeIo } from "./io.ts";
import { main } from "./main.ts";
import { configureNetworkDefaults } from "./net.ts";

configureNetworkDefaults();
process.exitCode = await main(process.argv.slice(2), nodeIo());
