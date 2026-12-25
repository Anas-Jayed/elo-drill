/**
 * Idea #14: Post-answer glossary tooltips (Anas #5, Opus 5.6 ruling).
 *
 * Pure sanitizer & tokenizer for optional `glossary?: Record<string, string>`
 * maps. Tooltips are rendered ONLY AFTER the student submits an answer, so
 * definitions can never leak answers or pollute pre-answer hover telemetry.
 */

export const MAX_GLOSSARY_TERMS = 24;
export const MAX_GLOSSARY_TERM_LEN = 48;
export const MAX_GLOSSARY_DEF_LEN = 260;

export type GlossaryMap = Record<string, string>;

export type GlossarySegment =
  | { type: 'text'; value: string }
  | { type: 'term'; value: string; term: string; definition: string };

/**
 * Validate and normalize an arbitrary glossary object from question/pool JSON.
 * Returns `null` when empty or invalid — never throws.
 */
export function normalizeGlossary(raw: unknown): GlossaryMap | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: GlossaryMap = {};
  let count = 0;

  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_GLOSSARY_TERMS) break;
    if (typeof rawKey !== 'string' || typeof rawVal !== 'string') continue;
    const key = rawKey.trim();
    const val = rawVal.replace(/\s+/g, ' ').trim();
    if (key.length === 0 || key.length > MAX_GLOSSARY_TERM_LEN || val.length === 0) {
      continue;
    }
    out[key] =
      val.length <= MAX_GLOSSARY_DEF_LEN
        ? val
        : `${val.slice(0, MAX_GLOSSARY_DEF_LEN - 1)}…`;
    count += 1;
  }

  return count > 0 ? out : null;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_\u00C0-\u024F]/.test(ch));
}

/**
 * Split a text string into plain text and glossary-matched term segments.
 *
 * Matches longest terms first (case-sensitive for exact symbol fidelity, e.g.
 * `ENS0`, `SIGCHLD`, `MVCC`, `3FN`, `AVL`), requiring non-identifier boundaries
 * whenever a term starts or ends with an alphanumeric/underscore character so
 * short abbreviations never hijack unrelated substrings (e.g. `C` inside `Code`).
 */
export function splitTextWithGlossary(
  text: string,
  glossary: GlossaryMap | null | undefined
): GlossarySegment[] {
  if (!text || !glossary) return [{ type: 'text', value: text }];
  const entries = Object.entries(glossary).filter(([k, v]) => k.length > 0 && v.length > 0);
  if (entries.length === 0) return [{ type: 'text', value: text }];

  // Longest terms first so e.g. "LEFT JOIN" matches before "JOIN"
  entries.sort((a, b) => b[0].length - a[0].length);
  const defByTerm = new Map(entries);
  const pattern = new RegExp(entries.map(([k]) => escapeRegExp(k)).join('|'), 'g');

  const segments: GlossarySegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const matchedText = match[0];
    const start = match.index;
    const end = start + matchedText.length;

    const firstChar = matchedText[0];
    const lastChar = matchedText[matchedText.length - 1];
    const prevChar = start > 0 ? text[start - 1] : undefined;
    const nextChar = end < text.length ? text[end] : undefined;

    // Enforce identifier boundaries on alphanumeric edges
    const leftBlocked = isWordChar(firstChar) && isWordChar(prevChar);
    const rightBlocked = isWordChar(lastChar) && isWordChar(nextChar);
    if (leftBlocked || rightBlocked) {
      continue;
    }

    if (start > cursor) {
      segments.push({ type: 'text', value: text.slice(cursor, start) });
    }
    segments.push({
      type: 'term',
      value: matchedText,
      term: matchedText,
      definition: defByTerm.get(matchedText)!,
    });
    cursor = end;
  }

  if (cursor < text.length) {
    segments.push({ type: 'text', value: text.slice(cursor) });
  }

  return segments.length > 0 ? segments : [{ type: 'text', value: text }];
}
