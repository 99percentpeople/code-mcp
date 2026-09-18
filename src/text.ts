/**
 * Text helpers corresponding to pi's dist/utils/text.js.
 */

/** Split off a BOM so it can be restored on write. */
export function splitBom(text: string): { bom: string; content: string } {
  if (text.charCodeAt(0) === 0xfeff) return { bom: "\uFEFF", content: text.slice(1) };
  return { bom: "", content: text };
}

export type LineEnding = "\n" | "\r\n" | "\r";

/** Detect the file's dominant line-ending style. */
export function detectLineEnding(text: string): LineEnding {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  if (crlf > lf) return "\r\n";
  if (lf > 0) return "\n";
  return text.includes("\r") ? "\r" : "\n";
}

/** Normalize to LF before matching so CRLF files still match. */
export function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Restore LF content to the file's original line-ending style. */
export function restoreLineEndings(text: string, ending: LineEnding): string {
  if (ending === "\n") return text;
  if (ending === "\r\n") return text.replace(/\n/g, "\r\n");
  return text.replace(/\n/g, "\r");
}
