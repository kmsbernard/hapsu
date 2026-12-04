import { EXIT_USAGE, nodeIo } from "./io.ts";
import { main } from "./main.ts";
import { configureNetworkDefaults } from "./net.ts";

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 12;

function isNodeVersionSupported(version: string): boolean {
  const [majorStr, minorStr] = version.replace(/^v/, "").split(".");
  const major = Number(majorStr);
  const minor = Number(minorStr ?? 0);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return true;
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

if (!isNodeVersionSupported(process.versions.node)) {
  process.stderr.write(
    `error: hapsu requires Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 (detected v${process.versions.node}). ` +
      "Upgrade Node.js (e.g. `nvm use 24`) and re-run.\n",
  );
  process.exitCode = EXIT_USAGE;
} else {
  configureNetworkDefaults();
  process.exitCode = await main(process.argv.slice(2), nodeIo());
}
