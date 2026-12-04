import { CF_HELP, cf } from "./commands/cf.ts";
import { IMPORT_HELP, importCommand } from "./commands/import.ts";
import { QUEUE_HELP, queueDeleteUser } from "./commands/queue-delete-user.ts";
import { TOOL_HELP, tool } from "./commands/tool.ts";
import { TOKEN_ENV } from "./config.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io, redacting, UsageError } from "./io.ts";

/** package.json version, set at build time (build.mjs) and in tests (vitest.config.ts). */
declare const HAPSU_VERSION: string;
export const VERSION: string = HAPSU_VERSION;

interface Command {
  readonly summary: string;
  readonly help: string;
  run(args: readonly string[], io: Io): Promise<number>;
}

/**
 * Top-level commands. Groups with their own subcommands (`tool`, later `cf init` /
 * `cf teardown`) take the rest of argv and dispatch themselves.
 */
const COMMANDS: Readonly<Record<string, Command>> = {
  cf: {
    summary: "Create, upgrade, inspect or remove a Hapsu deployment in your Cloudflare account",
    help: CF_HELP,
    run: cf,
  },
  import: {
    summary: "Import historical events (e.g. from PostHog) into an existing Hapsu instance",
    help: IMPORT_HELP,
    run: importCommand,
  },
  "queue-delete-user": {
    summary: "Queue, list or cancel a GDPR user deletion for the weekly cleanup",
    help: QUEUE_HELP,
    run: queueDeleteUser,
  },
  tool: {
    summary: "List or call the MCP tools against your data (same registry as hapsu-mcp)",
    help: TOOL_HELP,
    run: tool,
  },
};

export function mainHelp(): string {
  const names = Object.keys(COMMANDS);
  const width = Math.max(...names.map((n) => n.length));
  return `hapsu ${VERSION}: command-line tool for self-hosted Hapsu on Cloudflare

Usage:
  hapsu <command> [options]
  hapsu help <command>

Commands:
${names.map((n) => `  ${n.padEnd(width)}  ${COMMANDS[n]?.summary}`).join("\n")}

Options:
  -h, --help     Show help (also after a command).
  -v, --version  Print the version.
`;
}

/** Runs the CLI and returns the exit code. Never throws. */
export async function main(argv: readonly string[], rawIo: Io): Promise<number> {
  // Belt and braces: whatever a command prints, a token from the environment never appears.
  const secretNames = [
    ...TOKEN_ENV,
    "POSTHOG_API_KEY",
    "BASIN_SQL_TOKEN",
    "HAPSU_R2_SECRET_ACCESS_KEY",
    "HAPSU_DATA_TOKEN",
    "HAPSU_SQL_TOKEN",
  ];
  const io = redacting(rawIo, Object.fromEntries(secretNames.map((n) => [n, rawIo.env[n]])));
  const [first, ...rest] = argv;
  try {
    if (first === undefined) {
      io.stderr(mainHelp());
      return EXIT_USAGE;
    }
    if (first === "-h" || first === "--help") {
      io.stdout(mainHelp());
      return EXIT_OK;
    }
    if (first === "-v" || first === "--version") {
      io.stdout(`${VERSION}\n`);
      return EXIT_OK;
    }
    if (first === "help") {
      const target = rest[0];
      if (target === undefined) {
        io.stdout(mainHelp());
        return EXIT_OK;
      }
      const cmd = COMMANDS[target];
      if (!cmd) throw new UsageError(`unknown command "${target}"`);
      io.stdout(cmd.help);
      return EXIT_OK;
    }
    const cmd = Object.hasOwn(COMMANDS, first) ? COMMANDS[first] : undefined;
    if (!cmd) throw new UsageError(`unknown command "${first}". Run: hapsu --help`);
    return await cmd.run(rest, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`error: ${err.message}\n`);
      return EXIT_USAGE;
    }
    io.stderr(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_FAILED;
  }
}
