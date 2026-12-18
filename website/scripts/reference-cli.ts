/**
 * Parses `hapsu --help` and `hapsu help <command>` output into readable Starlight Markdown
 * without altering or dropping any fact from packages/cli.
 */

import {
  cell,
  code,
  codeCell,
  escapeAnglesOutsideCode,
  markdownText,
  splitSentences,
  wordCount,
} from "./reference-format.ts";

export interface CliHelp {
  readonly overview: string;
  readonly commands: readonly { readonly name: string; readonly help: string }[];
}

export interface KeyValueEntry {
  readonly key: string;
  readonly paragraphs: readonly string[];
}

export type CliBlock =
  | { readonly kind: "usage"; readonly lines: readonly string[] }
  | { readonly kind: "prose"; readonly text: string }
  | { readonly kind: "caution"; readonly title?: string; readonly text: string }
  | { readonly kind: "subcommands"; readonly entries: readonly KeyValueEntry[] }
  | { readonly kind: "arguments"; readonly entries: readonly KeyValueEntry[] }
  | {
      readonly kind: "options";
      readonly title: string;
      readonly entries: readonly KeyValueEntry[];
    }
  | {
      readonly kind: "table";
      readonly title: string;
      readonly keyHeader: string;
      readonly valueHeader: string;
      readonly entries: readonly KeyValueEntry[];
    }
  | {
      readonly kind: "tokens";
      readonly heading: string;
      readonly rawBody: string;
      readonly entries: readonly KeyValueEntry[];
      readonly notes: readonly string[];
    }
  | {
      readonly kind: "instance-names";
      readonly rawBody: string;
      readonly lines: readonly string[];
    }
  | { readonly kind: "auth-note"; readonly text: string }
  | { readonly kind: "exit-status"; readonly text: string };

/** Command names from the "Commands:" block of `hapsu --help`. */
export function commandNames(overview: string): string[] {
  const block = overview.split(/\nCommands:\n/)[1]?.split(/\n\n/)[0] ?? "";
  return block
    .split("\n")
    .map((line) => /^\s{2}(\S+)\s/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

function commandSummaries(overview: string): Map<string, string> {
  const block = overview.split(/\nCommands:\n/)[1]?.split(/\n\n/)[0] ?? "";
  const map = new Map<string, string>();
  for (const line of block.split("\n")) {
    const hit = /^\s{2}(\S+)\s+(.+)$/.exec(line);
    if (hit?.[1] && hit[2]) map.set(hit[1], hit[2].trim());
  }
  return map;
}

function parseOverview(overview: string): {
  readonly tagline: string;
  readonly usage: readonly string[];
  readonly options: readonly KeyValueEntry[];
} {
  const cleaned = overview.replace(/^hapsu \S+: /, "hapsu: ").trimEnd();
  const blocks = cleaned.split(/\n\n+/);
  const tagline = blocks[0]?.trim() ?? "";
  let usage: string[] = [];
  let options: KeyValueEntry[] = [];
  for (const block of blocks.slice(1)) {
    const lines = block.split("\n");
    const head = lines[0]?.trim() ?? "";
    if (head === "Usage:") {
      usage = lines.slice(1).map((l) => l.trim());
    } else if (head === "Options:") {
      options = parseTwoColumnList(lines.slice(1), true);
    }
  }
  return { tagline, usage, options };
}

function leadingSpaces(line: string): number {
  const match = /^( *)/.exec(line);
  return match?.[1]?.length ?? 0;
}

/**
 * Parses a two-column CLI help list (Options, Subcommands, Arguments, Credentials, etc.)
 * into key + unwrapped paragraph(s). Handles both same-line (`  --flag   desc`) and next-line
 * (`  --very-long-flag\n           desc`) layouts.
 */
export function parseTwoColumnList(
  rawLines: readonly string[],
  isOptionList: boolean,
): KeyValueEntry[] {
  const lines = rawLines.filter((l) => l.trim() !== "");
  if (lines.length === 0) return [];

  const minIndent = Math.min(...lines.map(leadingSpaces));
  const entries: { key: string; descLines: { text: string; newParagraph: boolean }[] }[] = [];

  for (const line of lines) {
    const indent = leadingSpaces(line);
    const trimmed = line.trim();

    const startsNewOption = isOptionList && indent <= minIndent + 6 && /^-/.test(trimmed);
    const startsNewItem = !isOptionList && indent === minIndent;

    if (startsNewOption || startsNewItem) {
      const split = /^(.+?)\s{2,}(.+)$/.exec(trimmed);
      if (split?.[1] && split[2]) {
        entries.push({
          key: split[1].trim(),
          descLines: [{ text: split[2].trim(), newParagraph: false }],
        });
      } else {
        entries.push({ key: trimmed, descLines: [] });
      }
      continue;
    }

    const current = entries[entries.length - 1];
    if (!current) continue;
    const prev = current.descLines[current.descLines.length - 1];
    // Preserve an explicit paragraph start inside an indented block (e.g. `keys migrate`'s
    // final "On an instance that already has the variable..." line after a sentence ending).
    const looksLikeNewParagraph =
      prev !== undefined &&
      /[.)]$/.test(prev.text) &&
      !isOptionList &&
      /^(?:On an |Note:|Warning:)/.test(trimmed);
    current.descLines.push({ text: trimmed, newParagraph: looksLikeNewParagraph });
  }

  return entries.map((entry) => {
    const paragraphs: string[] = [];
    let buf: string[] = [];
    for (const part of entry.descLines) {
      if (part.newParagraph && buf.length > 0) {
        paragraphs.push(buf.join(" "));
        buf = [part.text];
      } else {
        buf.push(part.text);
      }
    }
    if (buf.length > 0) paragraphs.push(buf.join(" "));
    return { key: entry.key, paragraphs };
  });
}

function parseTokenSection(lines: readonly string[]): {
  readonly entries: readonly KeyValueEntry[];
  readonly notes: readonly string[];
} {
  const entries: { key: string; lines: string[] }[] = [];
  const notes: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    const indent = leadingSpaces(line);
    const trimmed = line.trim();
    if (indent <= 2) {
      const next = lines[i + 1];
      if (next !== undefined && leadingSpaces(next) >= 4) {
        entries.push({ key: trimmed, lines: [] });
      } else {
        notes.push(trimmed);
      }
    } else {
      const current = entries[entries.length - 1];
      if (current) current.lines.push(trimmed);
      else notes.push(trimmed);
    }
  }

  return {
    entries: entries.map((e) => ({ key: e.key, paragraphs: [e.lines.join(" ")] })),
    notes,
  };
}

function looksLikeUnheadedSubcommands(lines: readonly string[]): boolean {
  if (lines.length === 0) return false;
  if (!lines.every((l) => leadingSpaces(l) >= 2)) return false;
  const minIndent = Math.min(...lines.map(leadingSpaces));
  const topLines = lines.filter((l) => leadingSpaces(l) === minIndent);
  return topLines.length >= 2 && topLines.every((l) => /^[a-z][a-z0-9-]*\s{2,}\S/.test(l.trim()));
}

function looksLikeOptionBlock(bodyLines: readonly string[]): boolean {
  const nonEmpty = bodyLines.filter((l) => l.trim() !== "");
  if (nonEmpty.length === 0) return false;
  const minIndent = Math.min(...nonEmpty.map(leadingSpaces));
  const top = nonEmpty.filter((l) => leadingSpaces(l) <= minIndent + 6);
  return (
    top.some((l) => /^-/.test(l.trim())) &&
    top.every((l) => /^[-]/.test(l.trim()) || leadingSpaces(l) > minIndent + 6)
  );
}

function dedentLines(lines: readonly string[]): string[] {
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  if (nonEmpty.length === 0) return [];
  const minIndent = Math.min(...nonEmpty.map(leadingSpaces));
  return lines.map((l) => l.slice(minIndent).trimEnd());
}

/** Parses one `hapsu help <command>` stdout string into structured blocks without dropping text. */
export function parseCliHelp(raw: string): CliBlock[] {
  const chunks = raw.trim().split(/\n\n+/);
  const blocks: CliBlock[] = [];

  for (const chunk of chunks) {
    const lines = chunk.split("\n");
    const first = lines[0]?.trim() ?? "";
    const rest = lines.slice(1);

    if (first === "Usage:") {
      blocks.push({ kind: "usage", lines: dedentLines(rest) });
      continue;
    }

    if (first === "Subcommands:") {
      blocks.push({ kind: "subcommands", entries: parseTwoColumnList(rest, false) });
      continue;
    }

    if (first === "Arguments:") {
      blocks.push({ kind: "arguments", entries: parseTwoColumnList(rest, false) });
      continue;
    }

    if (first === "Options:") {
      blocks.push({ kind: "options", title: "Options", entries: parseTwoColumnList(rest, true) });
      continue;
    }

    if (first === "Environment controls:") {
      blocks.push({
        kind: "table",
        title: "Environment controls",
        keyHeader: "Variable",
        valueHeader: "Effect",
        entries: parseTwoColumnList(rest, false),
      });
      continue;
    }

    if (first.startsWith("Results for automation")) {
      blocks.push({
        kind: "table",
        title: first.replace(/:$/, ""),
        keyHeader: "Outcome",
        valueHeader: "Meaning",
        entries: parseTwoColumnList(rest, false),
      });
      continue;
    }

    if (first.startsWith("Tokens") && first.endsWith(":")) {
      const parsed = parseTokenSection(rest);
      blocks.push({
        kind: "tokens",
        heading: first.replace(/:$/, ""),
        rawBody: chunk.trim(),
        entries: parsed.entries,
        notes: parsed.notes,
      });
      continue;
    }

    if (first === "Instance names:") {
      blocks.push({
        kind: "instance-names",
        rawBody: chunk.trim(),
        lines: rest,
      });
      continue;
    }

    if (first.startsWith("Credentials") && first.endsWith(":")) {
      blocks.push({
        kind: "table",
        title: first.replace(/:$/, ""),
        keyHeader: "Variable",
        valueHeader: "Purpose",
        entries: parseTwoColumnList(rest, false),
      });
      continue;
    }

    // Named option groups (such as `Target & Discovery:`, `PostHog Source:`, etc. in `hapsu import`).
    if (first.endsWith(":") && rest.length > 0 && looksLikeOptionBlock(rest)) {
      blocks.push({
        kind: "options",
        title: first.replace(/:$/, ""),
        entries: parseTwoColumnList(rest, true),
      });
      continue;
    }

    if (looksLikeUnheadedSubcommands(lines)) {
      blocks.push({ kind: "subcommands", entries: parseTwoColumnList(lines, false) });
      continue;
    }

    const joined = lines.map((l) => l.trim()).join(" ");

    if (joined.startsWith("Exit status:")) {
      blocks.push({ kind: "exit-status", text: joined.slice("Exit status:".length).trim() });
      continue;
    }

    if (joined.startsWith("Requires the deploy token")) {
      blocks.push({ kind: "auth-note", text: joined });
      continue;
    }

    if (joined.startsWith("Credentials (")) {
      blocks.push({ kind: "auth-note", text: joined });
      continue;
    }

    if (joined.startsWith("Safety:")) {
      const body = joined.slice("Safety:".length).trim();
      blocks.push({
        kind: "caution",
        title: "Safety",
        text: body ? `${body.charAt(0).toUpperCase()}${body.slice(1)}` : body,
      });
      continue;
    }

    if (joined.startsWith("Do not run ")) {
      blocks.push({ kind: "caution", text: joined });
      continue;
    }

    blocks.push({ kind: "prose", text: joined });
  }

  return blocks;
}

/**
 * Extracts a clean default value from an option description when clearly stated inside
 * parentheses, without dropping any surrounding caveat or explanation.
 */
export function extractOptionDefault(description: string): {
  readonly defaultValue: string | null;
  readonly cleaned: string;
} {
  // Match parentheticals that state a default value (excluding prose like "default in interactive TTY").
  const match = /\(([^()]*?)\bdefault(?::\s*|\s+(?!in\b))([^()]+)\)/i.exec(description);
  if (!match || match.index === undefined) {
    return { defaultValue: null, cleaned: description };
  }

  const beforeDefault = (match[1] ?? "").trim();
  const afterDefault = (match[2] ?? "").trim();

  // If the clause after "default" has trailing explanation after `, ` or `; `, keep that explanation
  // in the description and extract only the default value itself (unless the default is an "or" /
  // "when found, else" expression).
  let defaultRaw = afterDefault;
  let trailingNote = "";
  const isCompoundDefault =
    /^(?:checkout when found, else |day after watermark, else |the only account )/i.test(
      afterDefault,
    );
  if (!isCompoundDefault) {
    const split = /^([^,;]+?)\s*([,;])\s*(.+)$/.exec(afterDefault);
    if (split?.[1] && split[3]) {
      defaultRaw = split[1].trim();
      trailingNote = split[3].trim();
    }
  }

  // Keep overly long prose defaults in the Description column so the Default column stays compact.
  if (defaultRaw.length > 42 || wordCount(defaultRaw) > 6) {
    return { defaultValue: null, cleaned: description };
  }

  // Build any remaining parenthetical notes cleanly.
  const keptBefore = beforeDefault.replace(/[,;]\s*$/, "").trim();
  const keptParts = [keptBefore, trailingNote].filter(Boolean);
  const replacement = keptParts.length > 0 ? `(${keptParts.join("; ")})` : "";

  const cleaned = (
    description.slice(0, match.index) +
    replacement +
    description.slice(match.index + match[0].length)
  )
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();

  return { defaultValue: defaultRaw, cleaned };
}

function formatDefaultCell(value: string | null): string {
  if (value === null) return "—";
  // Single token or simple unit like `100GB`, `200 GB`, `UTC`, `https://us.posthog.com`, `hapsu-jobs/gdpr/`.
  if (/^[A-Za-z0-9._:/-]+(?:\s+[A-Z]{1,3})?$/.test(value)) {
    return codeCell(value);
  }
  return cell(value);
}

function renderOptionsTable(entries: readonly KeyValueEntry[]): string[] {
  const parsed = entries.map((entry) => {
    const fullDesc = entry.paragraphs.join(" ");
    const extracted = extractOptionDefault(fullDesc);
    return { key: entry.key, ...extracted };
  });
  const hasAnyDefault = parsed.some((row) => row.defaultValue !== null);
  if (hasAnyDefault) {
    return [
      "| Option | Default | Description |",
      "|---|---|---|",
      ...parsed.map(
        (row) =>
          `| ${codeCell(row.key)} | ${formatDefaultCell(row.defaultValue)} | ${cell(row.cleaned)} |`,
      ),
    ];
  }
  return [
    "| Option | Description |",
    "|---|---|",
    ...parsed.map((row) => `| ${codeCell(row.key)} | ${cell(row.cleaned)} |`),
  ];
}

function renderKeyValueTable(
  keyHeader: string,
  valueHeader: string,
  entries: readonly KeyValueEntry[],
): string[] {
  return [
    `| ${keyHeader} | ${valueHeader} |`,
    "|---|---|",
    ...entries.map((entry) => `| ${codeCell(entry.key)} | ${cell(entry.paragraphs.join(" "))} |`),
  ];
}

const LONG_SUBCOMMAND_WORDS = 85;

function renderSubcommands(cmdName: string, entries: readonly KeyValueEntry[]): string[] {
  const out: string[] = ["| Subcommand | Description |", "|---|---|"];
  const expanded: { readonly entry: KeyValueEntry; readonly rest: readonly string[] }[] = [];

  for (const entry of entries) {
    const full = entry.paragraphs.join(" ");
    if (wordCount(full) > LONG_SUBCOMMAND_WORDS) {
      const firstParaSentences = splitSentences(entry.paragraphs[0] ?? "");
      const summary = firstParaSentences[0] ?? full;
      const remainingFirst = firstParaSentences.slice(1).join(" ");
      const restParagraphs = [
        ...(remainingFirst ? [remainingFirst] : []),
        ...entry.paragraphs.slice(1),
      ];
      out.push(`| ${codeCell(entry.key)} | ${cell(summary)} *(details below)* |`);
      expanded.push({ entry, rest: restParagraphs });
    } else {
      out.push(`| ${codeCell(entry.key)} | ${cell(full)} |`);
    }
  }

  for (const item of expanded) {
    out.push(
      "",
      "<details>",
      `<summary><code>hapsu ${cmdName} ${item.entry.key}</code> — full details</summary>`,
      "",
      ...item.rest.flatMap((p, idx) => (idx === 0 ? [markdownText(p)] : ["", markdownText(p)])),
      "",
      "</details>",
    );
  }

  return out;
}

function renderTokensBody(
  heading: string,
  entries: readonly KeyValueEntry[],
  notes: readonly string[],
): string[] {
  const out: string[] = [];
  const subtitle = /\((.+)\)$/.exec(heading)?.[1];
  if (subtitle)
    out.push(markdownText(`${subtitle.charAt(0).toUpperCase()}${subtitle.slice(1)}.`), "");
  out.push("| Token | Scope & usage |", "|---|---|");
  for (const entry of entries) {
    out.push(`| ${codeCell(entry.key)} | ${cell(entry.paragraphs.join(" "))} |`);
  }
  for (const note of notes) {
    out.push("", `:::note\n${markdownText(note)}\n:::`);
  }
  return out;
}

function renderInstanceNamesBody(rawLines: readonly string[]): string[] {
  const out: string[] = [];
  const paragraphs: { readonly indent: number; readonly lines: string[] }[] = [];
  for (const line of rawLines) {
    if (line.trim() === "") continue;
    const indent = leadingSpaces(line);
    const trimmed = line.trim();
    const prev = paragraphs[paragraphs.length - 1];
    const startsNew =
      prev === undefined ||
      indent !== prev.indent ||
      /^(?:init\s|Every\s|Commands\s)/.test(trimmed);
    if (startsNew) {
      paragraphs.push({ indent, lines: [trimmed] });
    } else {
      prev.lines.push(trimmed);
    }
  }

  for (const item of paragraphs) {
    const text = markdownText(item.lines.join(" "));
    if (item.indent >= 4) {
      if (out.length > 0 && !out[out.length - 1]?.startsWith("- ")) out.push("");
      out.push(`- ${text}`);
    } else if (out.length === 0) {
      out.push(text);
    } else {
      out.push("", text);
    }
  }
  return out;
}

function formatAuthNote(text: string, hasSharedTokens: boolean): string {
  const escaped = markdownText(text);
  if (hasSharedTokens && escaped.includes("see `hapsu init --help`")) {
    return escaped.replace("see `hapsu init --help`", "see [Tokens](#tokens)");
  }
  return escaped;
}

export function renderCliPage(cli: CliHelp): string {
  const overview = parseOverview(cli.overview);
  const summaries = commandSummaries(cli.overview);
  const parsedCommands = cli.commands.map((cmd) => ({
    name: cmd.name,
    blocks: parseCliHelp(cmd.help),
  }));

  // Deduplicate exact-matching Tokens and Instance names blocks shared across >= 2 commands.
  const tokenCounts = new Map<
    string,
    { block: Extract<CliBlock, { kind: "tokens" }>; commands: string[] }
  >();
  const instanceCounts = new Map<
    string,
    { block: Extract<CliBlock, { kind: "instance-names" }>; commands: string[] }
  >();

  for (const cmd of parsedCommands) {
    for (const block of cmd.blocks) {
      if (block.kind === "tokens") {
        const existing = tokenCounts.get(block.rawBody);
        if (existing) existing.commands.push(cmd.name);
        else tokenCounts.set(block.rawBody, { block, commands: [cmd.name] });
      } else if (block.kind === "instance-names") {
        const existing = instanceCounts.get(block.rawBody);
        if (existing) existing.commands.push(cmd.name);
        else instanceCounts.set(block.rawBody, { block, commands: [cmd.name] });
      }
    }
  }

  const sharedTokens = [...tokenCounts.values()].find((v) => v.commands.length >= 2) ?? null;
  const sharedInstances = [...instanceCounts.values()].find((v) => v.commands.length >= 2) ?? null;

  const out: string[] = [
    "---",
    'title: "CLI"',
    'description: "Every hapsu command, subcommand, option and default, generated from hapsu help."',
    "editUrl: false",
    "---",
    "",
    "<!-- Generated from packages/cli/src by website/scripts/generate-reference.ts. Do not edit; run `pnpm --filter @hapsu/website generate`. -->",
    "",
    "Run commands without installing using `npx @hapsu/cli@next <command>`, or install globally with `npm install -g @hapsu/cli@next` and run `hapsu <command>`. Every section below is generated directly from `hapsu help <command>`.",
    "",
  ];

  if (overview.tagline) {
    out.push(markdownText(overview.tagline), "");
  }

  if (overview.usage.length > 0) {
    out.push("```sh", ...overview.usage, "```", "");
  }

  if (overview.options.length > 0) {
    out.push(
      "**Global options:** " +
        overview.options
          .map((opt) => `${code(opt.key)} — ${escapeAnglesOutsideCode(opt.paragraphs.join(" "))}`)
          .join(" · "),
      "",
    );
  }

  out.push(
    "| Command | Purpose |",
    "|---|---|",
    ...cli.commands.map(
      (c) => `| [\`hapsu ${c.name}\`](#hapsu-${c.name}) | ${cell(summaries.get(c.name) ?? "")} |`,
    ),
  );

  for (const cmd of parsedCommands) {
    out.push("", `## hapsu ${cmd.name}`);

    const hasOptionGroups = cmd.blocks.filter((b) => b.kind === "options").length > 1;
    let sawOptionGroupHeader = false;
    const footerNotes: string[] = [];

    for (const block of cmd.blocks) {
      switch (block.kind) {
        case "usage":
          out.push("", "```sh", ...block.lines, "```");
          break;
        case "prose":
          out.push("", markdownText(block.text));
          break;
        case "caution":
          out.push(
            "",
            block.title ? `:::caution[${block.title}]` : ":::caution",
            markdownText(block.text),
            ":::",
          );
          break;
        case "subcommands":
          out.push("", "### Subcommands", "", ...renderSubcommands(cmd.name, block.entries));
          break;
        case "arguments":
          out.push(
            "",
            "### Arguments",
            "",
            ...renderKeyValueTable("Argument", "Description", block.entries),
          );
          break;
        case "options":
          if (hasOptionGroups) {
            if (!sawOptionGroupHeader) {
              out.push("", "### Options");
              sawOptionGroupHeader = true;
            }
            out.push(
              "",
              `#### ${markdownText(block.title)}`,
              "",
              ...renderOptionsTable(block.entries),
            );
          } else {
            out.push("", "### Options", "", ...renderOptionsTable(block.entries));
          }
          break;
        case "table":
          out.push(
            "",
            `### ${markdownText(block.title)}`,
            "",
            ...renderKeyValueTable(block.keyHeader, block.valueHeader, block.entries),
          );
          break;
        case "tokens":
          if (sharedTokens && block.rawBody === sharedTokens.block.rawBody) {
            footerNotes.push(
              "**Tokens:** Uses the shared Cloudflare tokens — see [Tokens](#tokens).",
            );
          } else {
            out.push(
              "",
              `### ${markdownText(block.heading)}`,
              "",
              ...renderTokensBody(block.heading, block.entries, block.notes),
            );
          }
          break;
        case "instance-names":
          if (sharedInstances && block.rawBody === sharedInstances.block.rawBody) {
            footerNotes.push(
              "**Instance names:** Follows the shared naming and protection rules — see [Instance names](#instance-names).",
            );
          } else {
            out.push("", "### Instance names", "", ...renderInstanceNamesBody(block.lines));
          }
          break;
        case "auth-note":
          footerNotes.push(
            `**Authentication:** ${formatAuthNote(block.text, sharedTokens !== null)}`,
          );
          break;
        case "exit-status":
          footerNotes.push(`**Exit status:** ${markdownText(block.text)}`);
          break;
      }
    }

    if (footerNotes.length > 0) {
      out.push(
        "",
        ...footerNotes.map((line) => `${line}  `).slice(0, -1),
        footerNotes[footerNotes.length - 1] ?? "",
      );
    }
  }

  if (sharedTokens || sharedInstances) {
    out.push("", "## Shared concepts");
    if (sharedTokens) {
      const cmdLinks = sharedTokens.commands.map((c) => `[\`hapsu ${c}\`](#hapsu-${c})`).join(", ");
      out.push(
        "",
        "### Tokens",
        "",
        `Shared verbatim by ${cmdLinks} (and referenced by commands that require the deploy token).`,
        "",
        ...renderTokensBody(
          sharedTokens.block.heading,
          sharedTokens.block.entries,
          sharedTokens.block.notes,
        ),
      );
    }
    if (sharedInstances) {
      const cmdLinks = sharedInstances.commands
        .map((c) => `[\`hapsu ${c}\`](#hapsu-${c})`)
        .join(", ");
      out.push(
        "",
        "### Instance names",
        "",
        `Shared verbatim by ${cmdLinks}.`,
        "",
        ...renderInstanceNamesBody(sharedInstances.block.lines),
      );
    }
  }

  return `${out.join("\n")}\n`;
}
