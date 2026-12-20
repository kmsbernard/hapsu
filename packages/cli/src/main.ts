import { ACCESS_COMMAND } from "./cf/init-args.ts";
import { AUTH_HELP, authCommand } from "./commands/auth.ts";
import {
  ACCESS_HELP,
  accessCommand,
  DATA_TOKEN_HELP,
  DOMAINS_HELP,
  dataTokenCommand,
  domainsCommand,
  INIT_HELP,
  INSTANCES_HELP,
  initCommand,
  instancesCommand,
  KEYS_HELP,
  keysCommand,
  MCP_TOKEN_HELP,
  mcpTokenCommand,
  QUOTA_HELP,
  quotaCommand,
  SNIPPETS_HELP,
  STATUS_HELP,
  snippetsCommand,
  statusCommand,
  TEARDOWN_HELP,
  teardownCommand,
  UPGRADE_HELP,
  upgradeCommand,
  WEBHOOK_HELP,
  webhookCommand,
} from "./commands/cf.ts";
import { IMPORT_HELP, importCommand } from "./commands/import.ts";
import { QUEUE_HELP, queueDeleteUser } from "./commands/queue-delete-user.ts";
import { TOOL_HELP, tool } from "./commands/tool.ts";
import { TOKEN_ENV } from "./config.ts";
import { mixpanelEnvironmentSecrets } from "./import/mixpanel-secret.ts";
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, type Io, Redactor, UsageError } from "./io.ts";

/** package.json version, set at build time (build.mjs) and in tests (vitest.config.ts). */
declare const HAPSU_VERSION: string;
export const VERSION: string = HAPSU_VERSION;

interface Command {
  readonly summary: string;
  readonly help: string;
  run(args: readonly string[], io: Io): Promise<number>;
}

/**
 * Top-level commands. Commands with their own subcommands (`webhook`, `tool`) take the rest of
 * argv and dispatch themselves.
 */
const COMMANDS: Readonly<Record<string, Command>> = {
  auth: {
    summary: "Manage local Cloudflare deploy-token authentication (login, status, logout)",
    help: AUTH_HELP,
    run: authCommand,
  },
  init: {
    summary: "Create or resume a Hapsu deployment in your Cloudflare account",
    help: INIT_HELP,
    run: initCommand,
  },
  upgrade: {
    summary: "Redeploy Workers of an existing Hapsu deployment",
    help: UPGRADE_HELP,
    run: upgradeCommand,
  },
  status: {
    summary: "Inspect health, domains, Access, webhooks, and drop metrics",
    help: STATUS_HELP,
    run: statusCommand,
  },
  webhook: {
    summary: "Connect a third-party webhook source (e.g. webhook add revenuecat)",
    help: WEBHOOK_HELP,
    run: webhookCommand,
  },
  keys: {
    summary: "Manage the ingest Worker's write keys (list, add, remove, migrate)",
    help: KEYS_HELP,
    run: keysCommand,
  },
  "mcp-token": {
    summary: "Replace the MCP token with a new one and print it once (mcp-token rotate)",
    help: MCP_TOKEN_HELP,
    run: mcpTokenCommand,
  },
  "data-token": {
    summary: "Write a new data token into the sinks, catalog and Workers (data-token rotate)",
    help: DATA_TOKEN_HELP,
    run: dataTokenCommand,
  },
  snippets: {
    summary: "Print the SDK and MCP connection snippets of an instance again",
    help: SNIPPETS_HELP,
    run: snippetsCommand,
  },
  quota: {
    summary: "Show or change the ingest Worker's per-write-key ingest cap (show, set)",
    help: QUOTA_HELP,
    run: quotaCommand,
  },
  domains: {
    summary: "Attach Custom Domains to a complete instance (domains add)",
    help: DOMAINS_HELP,
    run: domainsCommand,
  },
  [ACCESS_COMMAND]: {
    summary: "Protect the MCP Custom Domain with Cloudflare Access (cf-access enable)",
    help: ACCESS_HELP,
    run: accessCommand,
  },
  instances: {
    summary: "List the Hapsu instances in your Cloudflare account",
    help: INSTANCES_HELP,
    run: instancesCommand,
  },
  teardown: {
    summary: "Permanently remove all Cloudflare resources for an instance",
    help: TEARDOWN_HELP,
    run: teardownCommand,
  },
  import: {
    summary: "Import stored history from PostHog or Mixpanel into an existing Hapsu instance",
    help: IMPORT_HELP,
    run: importCommand,
  },
  "queue-delete-user": {
    summary: "GDPR user deletion: add, list, cancel, or view the history of the weekly cleanup",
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
  const rootRedactor =
    rawIo.redactor ?? new Redactor(Object.fromEntries(secretNames.map((n) => [n, rawIo.env[n]])));
  for (const n of secretNames) rootRedactor.add(n, rawIo.env[n]);
  for (const value of mixpanelEnvironmentSecrets(rawIo.env)) {
    rootRedactor.add("MIXPANEL_SERVICE_ACCOUNT", value);
  }
  const io = rawIo.redactor ? rawIo : rootRedactor.wrap(rawIo);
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
      const cmd = Object.hasOwn(COMMANDS, target) ? COMMANDS[target] : undefined;
      if (!cmd) {
        if (target === "cf") {
          throw new UsageError(
            'unknown command "cf" (removed; use hapsu init, upgrade, status, webhook, or teardown)',
          );
        }
        throw new UsageError(`unknown command "${target}"`);
      }
      io.stdout(cmd.help);
      return EXIT_OK;
    }
    const cmd = Object.hasOwn(COMMANDS, first) ? COMMANDS[first] : undefined;
    if (!cmd) {
      if (first === "cf") {
        throw new UsageError(
          'unknown command "cf" (removed; use hapsu init, upgrade, status, webhook, or teardown)',
        );
      }
      throw new UsageError(`unknown command "${first}". Run: hapsu --help`);
    }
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
