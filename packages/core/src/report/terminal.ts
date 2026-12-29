import type { Redact } from "../redact.ts";
import type { Report, ReportSection } from "./content.ts";

/**
 * C0, DEL and C1, line separators, and the characters that turn the direction of a line. A terminal obeys them: an answer could
 * clear the screen, or write over a line that says "regression".
 */
const CONTROL = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;
/** A cell can be longer. Then only its own line is shifted, and not every line of the table. */
const MAX_WIDTH = 60;
const SHORT: Record<string, string> = { "\n": String.raw`\n`, "\r": String.raw`\r`, "\t": String.raw`\t` };

/**
 * Makes control characters visible, as `\n` or `\u001b`. They are not taken out: what stood on both sides of one would come
 * together, and could be a key that `redact()` has not seen.
 */
export function visible(text: string): string {
  return text.replace(CONTROL, (character) => SHORT[character] ?? asEscape(character));
}

/** As in JSON. */
export function asEscape(character: string): string {
  return String.raw`\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** Plain text with aligned columns. Every text in it is redacted, and its control characters are visible. */
export function toTerminal(report: Report, redact: Redact): string {
  const clean = (text: string) => visible(redact(text));
  return report.map((section) => `${linesOf(section, clean).join("\n")}\n`).join("\n");
}

function linesOf({ title, table, notes = [] }: ReportSection, clean: (text: string) => string): string[] {
  const heading = clean(title);
  const lines = [heading, "-".repeat(heading.length)];
  if (table) {
    const rows = [table.head, ...table.rows].map((row) => row.map(clean));
    const widths = table.head.map((_, column) =>
      rows.reduce((width, row) => Math.max(width, Math.min(row[column]?.length ?? 0, MAX_WIDTH)), 0),
    );
    lines.push(
      ...rows.map((row) =>
        row
          .map((cell, column) => cell.padEnd(widths[column] ?? 0))
          .join("  ")
          .trimEnd(),
      ),
    );
  }
  return [...lines, ...notes.map((note) => `* ${clean(note)}`)];
}
