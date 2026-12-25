import { MAX_GLOSSARY_TERM_LEN, MAX_GLOSSARY_TERMS } from '../utils/glossary';
import { MAX_MNEMONIC_LENGTH } from '../utils/redemption';

const FORBIDDEN_GLOSSARY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Canonical PoolQuestion record rules — single source of truth (idea #8 pool
 * linter, Opus 5.6 GO 2026-12-24/25).
 *
 * Shared by the backup validator (`backup.ts` → `isValidBackupQuestion`) and
 * the import pool linter (`utils/poolLinter.ts`) so the BLOCKING rules can
 * never drift apart: a question the linter accepts is a question `buildBackup`
 * keeps in exports. Mirrors poolParser's `validateQuestionItem` ERROR rules
 * (exactly 4 non-empty string options, unique integer correctIndices 0–3 with
 * fewer than 4 marked, elo 200–3000, non-empty question text, string
 * codeSnippet/explanation) but requires the canonical field names (no
 * import-time `prompt`/`choices` aliases), so a restored pool always matches
 * what the renderer consumes. The app's own exports always pass: questions
 * only enter state through the import validator, which enforces the same
 * rules.
 *
 * Returns `null` when the record is valid, otherwise a short English reason.
 */
export function validateQuestionRecord(q: unknown): string | null {
  if (!isPlainObject(q)) return 'value is not a plain object';
  const rec = q as Record<string, unknown>;
  if (typeof rec.id !== 'string' || rec.id.trim().length === 0) {
    return '"id" must be a non-empty string';
  }
  if (typeof rec.question !== 'string' || rec.question.trim().length === 0) {
    return '"question" must be a non-empty string';
  }
  if (typeof rec.conceptId !== 'string' || rec.conceptId.trim().length === 0) {
    return '"conceptId" must be a non-empty string';
  }
  if (typeof rec.topic !== 'string' || rec.topic.trim().length === 0) {
    return '"topic" must be a non-empty string';
  }
  if (
    typeof rec.elo !== 'number' ||
    !Number.isFinite(rec.elo) ||
    rec.elo < 200 ||
    rec.elo > 3000
  ) {
    return '"elo" must be a finite number between 200 and 3000';
  }
  if (typeof rec.isMultiSelect !== 'boolean') return '"isMultiSelect" must be a boolean';
  if (!(rec.codeSnippet === null || typeof rec.codeSnippet === 'string')) {
    return '"codeSnippet" must be a string or null';
  }
  if (typeof rec.explanation !== 'string') return '"explanation" must be a string';
  const options = rec.options;
  if (!Array.isArray(options) || options.length !== 4) {
    return '"options" must be an array of exactly 4 strings';
  }
  if (!options.every((o) => typeof o === 'string' && (o as string).trim().length > 0)) {
    return 'every option must be a non-empty string';
  }
  const ci = rec.correctIndices;
  if (!Array.isArray(ci) || ci.length === 0) {
    return '"correctIndices" must be a non-empty array of indices (0–3)';
  }
  const unique = new Set<number>();
  for (const idx of ci) {
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx > 3) {
      return '"correctIndices" entries must be integers from 0 to 3';
    }
    unique.add(idx);
  }
  // duplicates: the parser dedupes, canonical state is unique
  if (unique.size !== ci.length) return '"correctIndices" contains duplicate entries';
  // never all 4 correct (parser rule)
  if (unique.size >= 4) return '"correctIndices" cannot mark all 4 options as correct';
  // Canonical consistency (reviewer 2026-12-24 minor): a multi-answer
  // question MUST be marked isMultiSelect. The parser normalizes this
  // (isMultiSelect = explicit || >1 correct), so stored questions can never
  // violate it and the app's own exports are unaffected.
  if (!rec.isMultiSelect && unique.size > 1) {
    return 'a multi-answer question must set "isMultiSelect": true';
  }
  // Optional fields, validated only when present.
  if (rec.hint !== undefined && rec.hint !== null && typeof rec.hint !== 'string') {
    return '"hint" must be a string, null, or absent';
  }
  if (rec.optionExplanations !== undefined && rec.optionExplanations !== null) {
    if (
      !Array.isArray(rec.optionExplanations) ||
      rec.optionExplanations.length !== 4 ||
      !rec.optionExplanations.every((o) => typeof o === 'string')
    ) {
      return '"optionExplanations" must be 4 strings, null, or absent';
    }
  }
  if (
    rec.estimatedTimeSec !== undefined &&
    (typeof rec.estimatedTimeSec !== 'number' || !Number.isFinite(rec.estimatedTimeSec))
  ) {
    return '"estimatedTimeSec" must be a finite number, or absent';
  }
  if (rec.glossary !== undefined && rec.glossary !== null) {
    if (!isPlainObject(rec.glossary)) {
      return '"glossary" must be a plain object mapping terms to definitions, null, or absent';
    }
    const entries = Object.entries(rec.glossary);
    if (entries.length > MAX_GLOSSARY_TERMS) {
      return `"glossary" exceeds maximum of ${MAX_GLOSSARY_TERMS} entries`;
    }
    for (const [term, definition] of entries) {
      const cleanTerm = term.trim();
      if (
        cleanTerm.length === 0 ||
        cleanTerm.length > MAX_GLOSSARY_TERM_LEN ||
        FORBIDDEN_GLOSSARY_KEYS.has(cleanTerm)
      ) {
        return '"glossary" contains an invalid or empty term key';
      }
      if (typeof definition !== 'string' || definition.trim().length === 0) {
        return '"glossary" definitions must be non-empty strings';
      }
    }
  }
  if (rec.mnemonic !== undefined && rec.mnemonic !== null) {
    if (typeof rec.mnemonic !== 'string') {
      return '"mnemonic" must be a string, null, or absent';
    }
    if (rec.mnemonic.trim().length > MAX_MNEMONIC_LENGTH) {
      return `"mnemonic" exceeds maximum of ${MAX_MNEMONIC_LENGTH} characters`;
    }
  }
  return null;
}

/** Boolean wrapper kept for call sites that only need accept/reject. */
export function isValidQuestionRecord(q: unknown): boolean {
  return validateQuestionRecord(q) === null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
