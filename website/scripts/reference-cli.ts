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
  | { readonly kind: "options"; readonly title: string; readonly entries: readonly KeyValueEntry[] }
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
  | { readonly kind: "instance-names"; readonly rawBody: string; readonly lines: readonly string[] }
  | { readonly kind: "auth-note"; readonly text: string }
  | { readonly kind: "exit-status"; readonly text: string };

const LONG_SUBCOMMAND_WORDS = 85;
const leadingSpaces = (line: string) => /^( *)/.exec(line)?.[1]?.length ?? 0;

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

function parseOverview(overview: string) {
  const blocks = overview
    .replace(/^hapsu \S+: /, "hapsu: ")
    .trimEnd()
    .split(/\n\n+/);
  let usage: string[] = [];
  let options: KeyValueEntry[] = [];
  for (const block of blocks.slice(1)) {
    const [head = "", ...rest] = block.split("\n");
    if (head.trim() === "Usage:") usage = rest.map((l) => l.trim());
    else if (head.trim() === "Options:") options = parseTwoColumnList(rest, true);
  }
  return { tagline: blocks[0]?.trim() ?? "", usage, options };
}

/** Parses two-column CLI lists (same-line and wrapped next-line descriptions). */
export function parseTwoColumnList(
  rawLines: readonly string[],
  isOptionList: boolean,
): KeyValueEntry[] {
  const lines = rawLines.filter((l) => l.trim() !== "");
  if (lines.length === 0) return [];
  const minIndent = Math.min(...lines.map(leadingSpaces));
  const entries: { key: string; descLines: { text: string; breakBefore: boolean }[] }[] = [];

  for (const line of lines) {
    const indent = leadingSpaces(line);
    const trimmed = line.trim();
    const isNew = isOptionList
      ? indent <= minIndent + 6 && /^-/.test(trimmed)
      : indent === minIndent;
    if (isNew) {
      const split = /^(.+?)\s{2,}(.+)$/.exec(trimmed);
      entries.push(
        split?.[1] && split[2]
          ? { key: split[1].trim(), descLines: [{ text: split[2].trim(), breakBefore: false }] }
          : { key: trimmed, descLines: [] },
      );
      continue;
    }
    const current = entries[entries.length - 1];
    if (!current) continue;
    const prev = current.descLines[current.descLines.length - 1];
    const breakBefore =
      prev !== undefined &&
      /[.)]$/.test(prev.text) &&
      !isOptionList &&
      /^(?:On an |Note:|Warning:)/.test(trimmed);
    current.descLines.push({ text: trimmed, breakBefore });
  }

  return entries.map(({ key, descLines }) => {
    const paragraphs: string[] = [];
    let buf: string[] = [];
    for (const part of descLines) {
      if (part.breakBefore && buf.length > 0) {
        paragraphs.push(buf.join(" "));
        buf = [part.text];
      } else {
        buf.push(part.text);
      }
    }
    if (buf.length > 0) paragraphs.push(buf.join(" "));
    return { key, paragraphs };
  });
}

function parseTokenSection(lines: readonly string[]) {
  const entries: { key: string; lines: string[] }[] = [];
  const notes: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (leadingSpaces(line) <= 2) {
      const next = lines[i + 1];
      if (next !== undefined && leadingSpaces(next) >= 4) entries.push({ key: trimmed, lines: [] });
      else notes.push(trimmed);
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
  if (lines.length === 0 || !lines.every((l) => leadingSpaces(l) >= 2)) return false;
  const minIndent = Math.min(...lines.map(leadingSpaces));
  const top = lines.filter((l) => leadingSpaces(l) === minIndent);
  return top.length >= 2 && top.every((l) => /^[a-z][a-z0-9-]*\s{2,}\S/.test(l.trim()));
}

function looksLikeOptionBlock(bodyLines: readonly string[]): boolean {
  const nonEmpty = bodyLines.filter((l) => l.trim() !== "");
  if (nonEmpty.length === 0) return false;
  const minIndent = Math.min(...nonEmpty.map(leadingSpaces));
  const top = nonEmpty.filter((l) => leadingSpaces(l) <= minIndent + 6);
  return (
    top.some((l) => /^-/.test(l.trim())) &&
    top.every((l) => /^-/.test(l.trim()) || leadingSpaces(l) > minIndent + 6)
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
  const blocks: CliBlock[] = [];
  for (const chunk of raw.trim().split(/\n\n+/)) {
    const lines = chunk.split("\n");
    const first = lines[0]?.trim() ?? "";
    const rest = lines.slice(1);
    const title = first.replace(/:$/, "");

    if (first === "Usage:") blocks.push({ kind: "usage", lines: dedentLines(rest) });
    else if (first === "Subcommands:")
      blocks.push({ kind: "subcommands", entries: parseTwoColumnList(rest, false) });
    else if (first === "Arguments:")
      blocks.push({ kind: "arguments", entries: parseTwoColumnList(rest, false) });
    else if (first === "Options:")
      blocks.push({ kind: "options", title: "Options", entries: parseTwoColumnList(rest, true) });
    else if (first === "Environment controls:")
      blocks.push({
        kind: "table",
        title,
        keyHeader: "Variable",
        valueHeader: "Effect",
        entries: parseTwoColumnList(rest, false),
      });
    else if (first.startsWith("Results for automation"))
      blocks.push({
        kind: "table",
        title,
        keyHeader: "Outcome",
        valueHeader: "Meaning",
        entries: parseTwoColumnList(rest, false),
      });
    else if (first.startsWith("Tokens") && first.endsWith(":")) {
      const { entries, notes } = parseTokenSection(rest);
      blocks.push({ kind: "tokens", heading: title, rawBody: chunk.trim(), entries, notes });
    } else if (first === "Instance names:")
      blocks.push({ kind: "instance-names", rawBody: chunk.trim(), lines: rest });
    else if (first.startsWith("Credentials") && first.endsWith(":"))
      blocks.push({
        kind: "table",
        title,
        keyHeader: "Variable",
        valueHeader: "Purpose",
        entries: parseTwoColumnList(rest, false),
      });
    else if (first.endsWith(":") && rest.length > 0 && looksLikeOptionBlock(rest))
      blocks.push({ kind: "options", title, entries: parseTwoColumnList(rest, true) });
    else if (looksLikeUnheadedSubcommands(lines))
      blocks.push({ kind: "subcommands", entries: parseTwoColumnList(lines, false) });
    else {
      const joined = lines.map((l) => l.trim()).join(" ");
      if (joined.startsWith("Exit status:"))
        blocks.push({ kind: "exit-status", text: joined.slice("Exit status:".length).trim() });
      else if (joined.startsWith("Requires the deploy token") || joined.startsWith("Credentials ("))
        blocks.push({ kind: "auth-note", text: joined });
      else if (joined.startsWith("Safety:")) {
        const body = joined.slice("Safety:".length).trim();
        blocks.push({
          kind: "caution",
          title: "Safety",
          text: body ? `${body.charAt(0).toUpperCase()}${body.slice(1)}` : body,
        });
      } else if (joined.startsWith("Do not run ")) blocks.push({ kind: "caution", text: joined });
      else blocks.push({ kind: "prose", text: joined });
    }
  }
  return blocks;
}

/** Extracts a concise parenthetical default without dropping surrounding caveats. */
export function extractOptionDefault(description: string): {
  readonly defaultValue: string | null;
  readonly cleaned: string;
} {
  const match = /\(([^()]*?)\bdefault(?::\s*|\s+(?!in\b))([^()]+)\)/i.exec(description);
  if (!match || match.index === undefined) return { defaultValue: null, cleaned: description };

  const beforeDefault = (match[1] ?? "").trim();
  const afterDefault = (match[2] ?? "").trim();
  let defaultRaw = afterDefault;
  let trailingNote = "";
  if (
    !/^(?:checkout when found, else |day after watermark, else |the only account )/i.test(
      afterDefault,
    )
  ) {
    const split = /^([^,;]+?)\s*([,;])\s*(.+)$/.exec(afterDefault);
    if (split?.[1] && split[3]) {
      defaultRaw = split[1].trim();
      trailingNote = split[3].trim();
    }
  }
  if (defaultRaw.length > 42 || wordCount(defaultRaw) > 6) {
    return { defaultValue: null, cleaned: description };
  }

  const kept = [beforeDefault.replace(/[,;]\s*$/, "").trim(), trailingNote].filter(Boolean);
  const cleaned = (
    description.slice(0, match.index) +
    (kept.length > 0 ? `(${kept.join("; ")})` : "") +
    description.slice(match.index + match[0].length)
  )
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
  return { defaultValue: defaultRaw, cleaned };
}

function formatDefaultCell(value: string | null): string {
  if (value === null) return "—";
  return /^[A-Za-z0-9._:/-]+(?:\s+[A-Z]{1,3})?$/.test(value) ? codeCell(value) : cell(value);
}

function renderOptionsTable(entries: readonly KeyValueEntry[]): string[] {
  const parsed = entries.map((e) => ({
    key: e.key,
    ...extractOptionDefault(e.paragraphs.join(" ")),
  }));
  if (parsed.some((r) => r.defaultValue !== null)) {
    return [
      "| Option | Default | Description |",
      "|---|---|---|",
      ...parsed.map(
        (r) => `| ${codeCell(r.key)} | ${formatDefaultCell(r.defaultValue)} | ${cell(r.cleaned)} |`,
      ),
    ];
  }
  return [
    "| Option | Description |",
    "|---|---|",
    ...parsed.map((r) => `| ${codeCell(r.key)} | ${cell(r.cleaned)} |`),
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
    ...entries.map((e) => `| ${codeCell(e.key)} | ${cell(e.paragraphs.join(" "))} |`),
  ];
}

/** Renders subcommands in a table, keeping long subcommand details visible (never collapsed). */
function renderSubcommands(cmdName: string, entries: readonly KeyValueEntry[]): string[] {
  const out: string[] = ["| Subcommand | Description |", "|---|---|"];
  const expanded: { readonly key: string; readonly rest: readonly string[] }[] = [];

  for (const entry of entries) {
    const full = entry.paragraphs.join(" ");
    if (wordCount(full) > LONG_SUBCOMMAND_WORDS) {
      const [summary = full, ...restFirst] = splitSentences(entry.paragraphs[0] ?? "");
      const rest = [
        ...(restFirst.length > 0 ? [restFirst.join(" ")] : []),
        ...entry.paragraphs.slice(1),
      ];
      out.push(`| ${codeCell(entry.key)} | ${cell(summary)} *(full details below)* |`);
      expanded.push({ key: entry.key, rest });
    } else {
      out.push(`| ${codeCell(entry.key)} | ${cell(full)} |`);
    }
  }

  for (const item of expanded) {
    out.push("", `#### ${code(`hapsu ${cmdName} ${item.key}`)}`);
    for (const p of item.rest) out.push("", markdownText(p));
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
  out.push(
    "| Token | Scope & usage |",
    "|---|---|",
    ...entries.map((e) => `| ${codeCell(e.key)} | ${cell(e.paragraphs.join(" "))} |`),
  );
  for (const note of notes) out.push("", `:::note\n${markdownText(note)}\n:::`);
  return out;
}

function renderInstanceNamesBody(rawLines: readonly string[]): string[] {
  const paragraphs: { readonly indent: number; readonly lines: string[] }[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const indent = leadingSpaces(line);
    const prev = paragraphs[paragraphs.length - 1];
    if (!prev || indent !== prev.indent || /^(?:init\s|Every\s|Commands\s)/.test(trimmed)) {
      paragraphs.push({ indent, lines: [trimmed] });
    } else {
      prev.lines.push(trimmed);
    }
  }
  const out: string[] = [];
  for (const item of paragraphs) {
    const text = markdownText(item.lines.join(" "));
    if (item.indent >= 4) {
      if (out.length > 0 && !out[out.length - 1]?.startsWith("- ")) out.push("");
      out.push(`- ${text}`);
    } else {
      if (out.length > 0) out.push("");
      out.push(text);
    }
  }
  return out;
}

function findSharedBlock<T extends { readonly rawBody: string }>(
  commands: readonly { readonly name: string; readonly blocks: readonly CliBlock[] }[],
  pick: (block: CliBlock) => T | null,
): { readonly block: T; readonly commands: readonly string[] } | null {
  const groups = new Map<string, { block: T; commands: string[] }>();
  for (const cmd of commands) {
    for (const block of cmd.blocks) {
      const hit = pick(block);
      if (!hit) continue;
      const existing = groups.get(hit.rawBody);
      if (existing) existing.commands.push(cmd.name);
      else groups.set(hit.rawBody, { block: hit, commands: [cmd.name] });
    }
  }
  return [...groups.values()].find((v) => v.commands.length >= 2) ?? null;
}

export function renderCliPage(cli: CliHelp): string {
  const overview = parseOverview(cli.overview);
  const summaries = commandSummaries(cli.overview);
  const parsedCommands = cli.commands.map((c) => ({ name: c.name, blocks: parseCliHelp(c.help) }));
  const sharedTokens = findSharedBlock(parsedCommands, (b) => (b.kind === "tokens" ? b : null));
  const sharedInstances = findSharedBlock(parsedCommands, (b) =>
    b.kind === "instance-names" ? b : null,
  );
  const initUsesSharedTokens = sharedTokens?.commands.includes("init") ?? false;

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
  if (overview.tagline) out.push(markdownText(overview.tagline), "");
  if (overview.usage.length > 0) out.push("```sh", ...overview.usage, "```", "");
  if (overview.options.length > 0) {
    out.push(
      `**Global options:** ${overview.options.map((o) => `${code(o.key)} — ${escapeAnglesOutsideCode(o.paragraphs.join(" "))}`).join(" · ")}`,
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
      if (block.kind === "usage") out.push("", "```sh", ...block.lines, "```");
      else if (block.kind === "prose") out.push("", markdownText(block.text));
      else if (block.kind === "caution")
        out.push(
          "",
          block.title ? `:::caution[${block.title}]` : ":::caution",
          markdownText(block.text),
          ":::",
        );
      else if (block.kind === "subcommands")
        out.push("", "### Subcommands", "", ...renderSubcommands(cmd.name, block.entries));
      else if (block.kind === "arguments")
        out.push(
          "",
          "### Arguments",
          "",
          ...renderKeyValueTable("Argument", "Description", block.entries),
        );
      else if (block.kind === "options") {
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
      } else if (block.kind === "table")
        out.push(
          "",
          `### ${markdownText(block.title)}`,
          "",
          ...renderKeyValueTable(block.keyHeader, block.valueHeader, block.entries),
        );
      else if (block.kind === "tokens") {
        if (sharedTokens && block.rawBody === sharedTokens.block.rawBody)
          footerNotes.push("**Tokens:** See [Shared tokens](#shared-tokens).");
        else
          out.push(
            "",
            `### ${markdownText(block.heading)}`,
            "",
            ...renderTokensBody(block.heading, block.entries, block.notes),
          );
      } else if (block.kind === "instance-names") {
        if (sharedInstances && block.rawBody === sharedInstances.block.rawBody)
          footerNotes.push(
            "**Instance names:** See [Shared instance names](#shared-instance-names).",
          );
        else out.push("", "### Instance names", "", ...renderInstanceNamesBody(block.lines));
      } else if (block.kind === "auth-note") {
        const escaped = markdownText(block.text);
        const linked =
          initUsesSharedTokens && escaped.includes("see `hapsu init --help`")
            ? escaped.replace("see `hapsu init --help`", "see [Shared tokens](#shared-tokens)")
            : escaped;
        footerNotes.push(`**Authentication:** ${linked}`);
      } else if (block.kind === "exit-status") {
        footerNotes.push(`**Exit status:** ${markdownText(block.text)}`);
      }
    }

    if (footerNotes.length > 0) {
      out.push(
        "",
        ...footerNotes.slice(0, -1).map((line) => `${line}  `),
        footerNotes[footerNotes.length - 1] ?? "",
      );
    }
  }

  if (sharedTokens || sharedInstances) {
    out.push("", "## Shared concepts");
    if (sharedTokens) {
      const links = sharedTokens.commands.map((c) => `[\`hapsu ${c}\`](#hapsu-${c})`).join(", ");
      out.push(
        "",
        "### Shared tokens",
        "",
        `Shared verbatim by ${links}.`,
        "",
        ...renderTokensBody(
          sharedTokens.block.heading,
          sharedTokens.block.entries,
          sharedTokens.block.notes,
        ),
      );
    }
    if (sharedInstances) {
      const links = sharedInstances.commands.map((c) => `[\`hapsu ${c}\`](#hapsu-${c})`).join(", ");
      out.push(
        "",
        "### Shared instance names",
        "",
        `Shared verbatim by ${links}.`,
        "",
        ...renderInstanceNamesBody(sharedInstances.block.lines),
      );
    }
  }

  return `${out.join("\n")}\n`;
}
