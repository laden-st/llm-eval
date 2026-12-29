import type { Redact } from "../redact.ts";
import type { Report, ReportSection } from "./content.ts";
import { visible } from "./terminal.ts";

/** GitHub-flavoured Markdown that can be pasted into another document. Every text in it is redacted and escaped. */
export function toMarkdown(report: Report, redact: Redact): string {
  const clean = (text: string) => escapeMarkdown(redact(text));
  return report.map((section, index) => textOf(section, index === 0 ? "##" : "###", clean)).join("\n");
}

function textOf({ title, table, notes = [] }: ReportSection, level: string, clean: (text: string) => string): string {
  const row = (cells: string[]) => `| ${cells.map(clean).join(" | ")} |`;
  const blocks = [`${level} ${clean(title)}`];
  if (table)
    blocks.push([row(table.head), `|${" --- |".repeat(table.head.length)}`, ...table.rows.map(row)].join("\n"));
  if (notes.length > 0) blocks.push(notes.map((note) => `- ${clean(note)}`).join("\n"));
  return `${blocks.join("\n\n")}\n`;
}

const NO_SPACE = "&#8203;";
const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

/**
 * The text of a model stays a text: no new cell or row, no link, picture or tag. GitHub also makes links of a bare `https://` or
 * `www.`, and in a comment of `@name`, `a@b.c` and `#12`, whatever stands before them: there, a space without a width breaks the
 * word. Our own `recall@5` stays as it is.
 */
export function escapeMarkdown(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) =>
      visible(line)
        .replace(/[\\`*_~|[\]!#$]/g, String.raw`\$&`)
        .replace(/[&<>]/g, (character) => ENTITIES[character] ?? character)
        .replace(/(?<=:)(?=\/\/)|(?<=www)(?=\.)|(?<=(?<!\w)@)|(?<=@)(?!\d+(?![\w.-]))|(?<=#)(?=\d)/gi, NO_SPACE),
    )
    .join("<br>");
}
