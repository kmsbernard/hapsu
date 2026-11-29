/** Plain-text layout helpers. Deterministic: no terminal width, no colour. */

/** Left-aligned columns separated by two spaces; trailing spaces trimmed. */
export function table(
  rows: readonly (readonly string[])[],
  options: { indent?: string } = {},
): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, [...cell].length);
    });
  }
  return rows
    .map((row) =>
      (
        (options.indent ?? "") +
        row
          .map((cell, i) =>
            i === row.length - 1 ? cell : cell + " ".repeat((widths[i] ?? 0) - [...cell].length),
          )
          .join("  ")
      ).trimEnd(),
    )
    .join("\n");
}
