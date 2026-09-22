/**
 * Core edit semantics aligned with pi's dist/core/tools/edit-diff.js.
 *
 * Key details that are easy to get wrong:
 *   1. Every edits[].oldText is matched against the original file, not content produced by an earlier replacement.
 *   2. If exact matching fails, fall back to fuzzy matching (NFKC + per-line trailing-whitespace trim + smart quote/dash/space normalization).
 *   3. If any edit requires fuzzy matching, all edits are matched in the normalized shadow space.
 *   4. oldText must be unique; multiple matches are an error.
 */
import { normalizeToLF, splitBom, detectLineEnding, restoreLineEndings } from "./text.ts";

export interface TextEdit {
  oldText: string;
  newText: string;
}


/**
 * Fuzzy normalization lets visually identical text with different bytes still match.
 * Models commonly reproduce smart quotes, NBSPs, or dashes with different code points.
 */
interface FuzzyShadow {
  text: string;
  /** Original-text start/end positions for each UTF-16 code unit in the shadow. */
  starts: number[];
  ends: number[];
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function normalizeChunk(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

/**
 * Build a fuzzy shadow used only for matching and keep a shadow-to-original position map.
 * The fuzzy shadow must never become the write-back base, otherwise trimEnd and smart-quote normalization would modify unrelated text.
 */
function buildFuzzyShadow(text: string): FuzzyShadow {
  let out = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let lineStart = 0;
  const lines = text.split("\n");

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo]!;
    let lineOut = "";
    const lineStarts: number[] = [];
    const lineEnds: number[] = [];

    // Normalize whole grapheme clusters so NFKC can compose/decompose across code points
    // (for example `e` + combining acute ↔ `é`) while retaining a precise map back
    // to the original source range for replacement.
    for (const part of graphemeSegmenter.segment(line)) {
      const raw = part.segment;
      const start = part.index;
      const end = start + raw.length;
      const normalized = normalizeChunk(raw);
      for (let j = 0; j < normalized.length; j++) {
        lineOut += normalized[j]!;
        lineStarts.push(lineStart + start);
        lineEnds.push(lineStart + end);
      }
    }

    const trimmedLength = lineOut.trimEnd().length;
    out += lineOut.slice(0, trimmedLength);
    starts.push(...lineStarts.slice(0, trimmedLength));
    ends.push(...lineEnds.slice(0, trimmedLength));

    if (lineNo < lines.length - 1) {
      const newlineIndex = lineStart + line.length;
      out += "\n";
      starts.push(newlineIndex);
      ends.push(newlineIndex + 1);
      lineStart = newlineIndex + 1;
    }
  }

  return { text: out, starts, ends };
}

export function normalizeForFuzzyMatch(text: string): string {
  return buildFuzzyShadow(text).text;
}

function countOccurrences(content: string, text: string): number {
  if (text.length === 0) return 0;
  let count = 0;
  let idx = content.indexOf(text);
  while (idx !== -1) {
    count++;
    idx = content.indexOf(text, idx + text.length);
  }
  return count;
}

// ---- Error messages kept byte-for-byte compatible with pi ----
function emptyOldTextError(path: string, editIndex: number, total: number): Error {
  return total === 1
    ? new Error(`oldText must not be empty in ${path}.`)
    : new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}
function notFoundError(path: string, editIndex: number, total: number): Error {
  return total === 1
    ? new Error(`Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`)
    : new Error(`Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`);
}
function duplicateError(path: string, editIndex: number, total: number, occurrences: number): Error {
  return total === 1
    ? new Error(
        `Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
      )
    : new Error(
        `Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
      );
}
function noChangeError(path: string, total: number): Error {
  return total === 1
    ? new Error(
        `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
      )
    : new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

/**
 * Apply one or more exact replacements to a file's complete contents.
 * Returns the modified content with the original BOM and line-ending style restored.
 */
export function applyEdits(rawContent: string, edits: TextEdit[], path: string): { content: string; usedFuzzy: boolean } {
  const { bom, content: withoutBom } = splitBom(rawContent);
  const lineEnding = detectLineEnding(withoutBom);
  const base = normalizeToLF(withoutBom);

  const normalized = edits.map((e) => ({
    oldText: normalizeToLF(String(e?.oldText ?? "")),
    newText: normalizeToLF(String(e?.newText ?? "")),
  }));

  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i]!.oldText.length === 0) throw emptyOldTextError(path, i, normalized.length);
  }

  // First detect whether any edit requires fuzzy matching. If one does, keep pi's semantics:
  // perform uniqueness/overlap checks in one normalized shadow, then map replacements back to the original base.
  const shadow = buildFuzzyShadow(base);
  const fuzzyOld = normalized.map((e) => normalizeForFuzzyMatch(e.oldText));
  const exactFound = normalized.map((e) => base.indexOf(e.oldText) !== -1);
  for (let i = 0; i < normalized.length; i++) {
    if (!exactFound[i] && (!fuzzyOld[i] || shadow.text.indexOf(fuzzyOld[i]!) === -1)) {
      throw notFoundError(path, i, normalized.length);
    }
  }
  const usedFuzzy = exactFound.some((found) => !found);

  const matches: Array<{ index: number; length: number; newText: string }> = [];
  for (let i = 0; i < normalized.length; i++) {
    const edit = normalized[i]!;

    if (!usedFuzzy) {
      const index = base.indexOf(edit.oldText);
      if (index === -1) throw notFoundError(path, i, normalized.length);
      const occurrences = countOccurrences(base, edit.oldText);
      if (occurrences > 1) throw duplicateError(path, i, normalized.length, occurrences);
      matches.push({ index, length: edit.oldText.length, newText: edit.newText });
      continue;
    }

    const needle = fuzzyOld[i]!;
    if (!needle) throw notFoundError(path, i, normalized.length);
    const shadowIndex = shadow.text.indexOf(needle);
    if (shadowIndex === -1) throw notFoundError(path, i, normalized.length);
    const occurrences = countOccurrences(shadow.text, needle);
    if (occurrences > 1) throw duplicateError(path, i, normalized.length, occurrences);

    const originalStart = shadow.starts[shadowIndex];
    const originalEnd = shadow.ends[shadowIndex + needle.length - 1];
    if (originalStart === undefined || originalEnd === undefined) throw notFoundError(path, i, normalized.length);
    matches.push({ index: originalStart, length: originalEnd - originalStart, newText: edit.newText });
  }

  matches.sort((a, b) => a.index - b.index);
  for (let i = 1; i < matches.length; i++) {
    if (matches[i]!.index < matches[i - 1]!.index + matches[i - 1]!.length) {
      throw new Error(
        `Overlapping edits in ${path}: edits must not overlap or be nested. Merge nearby changes into one edit instead.`,
      );
    }
  }

  let out = "";
  let cursor = 0;
  for (const m of matches) {
    out += base.slice(cursor, m.index) + m.newText;
    cursor = m.index + m.length;
  }
  out += base.slice(cursor);

  if (out === base) throw noChangeError(path, normalized.length);

  return { content: bom + restoreLineEndings(out, lineEnding), usedFuzzy };
}
