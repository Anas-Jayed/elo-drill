import type { PoolQuestion } from '../types/quiz';
import { normalizeGlossary } from '../utils/glossary';

export interface ParsePoolResult {
  questions: PoolQuestion[];
  errors: string[];
  skippedCount: number;
  /**
   * Non-fatal advisories (idea #1): e.g. an invalid `estimatedTimeSec` that
   * was ignored. Warnings NEVER fail validation and never appear in `errors`.
   */
  warnings: string[];
  chapterNotes?: Record<string, string[]>;
  /** Optional top-level subject/category declared by the JSON or AI prompt */
  category?: string;
  /**
   * Idea #8 pool linter: IDs that appeared more than once within the batch.
   * The parser keeps the LAST definition (unchanged behavior); this list lets
   * the import linter warn authors instead of failing silently. Absent when
   * there are no duplicates.
   */
  duplicateIds?: string[];
}

/**
 * Normalize an authored `estimatedTimeSec` value (idea #1). The value stays
 * in SECONDS here — only `estimateExpectedTimeMs` multiplies by 1000.
 *
 * - undefined/null (field absent): accepted silently, no value.
 * - numeric string ("1.5"): coerced via Number(), kept in seconds, WITH a
 *   "was a string; converted" warning.
 * - non-finite, <= 0, or non-number types: ignored with a warning.
 * - > 600 (likely milliseconds, not seconds): ignored with a warning.
 *
 * Never a parse error — the question is still valid without the field.
 */
export function normalizeEstimatedTimeSec(raw: unknown): { value?: number; warning?: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) {
      return { warning: 'estimatedTimeSec must be a positive number; ignored' };
    }
    if (n > 600) {
      return { warning: 'estimatedTimeSec exceeds 600 (milliseconds?); ignored' };
    }
    return { value: n, warning: 'estimatedTimeSec was a string; converted' };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return { warning: 'estimatedTimeSec must be a positive number; ignored' };
  }
  if (raw > 600) {
    return { warning: 'estimatedTimeSec exceeds 600 (milliseconds?); ignored' };
  }
  return { value: raw };
}

/**
 * Matches a candidate category string against existing user categories
 * case- and accent-insensitively. Returns the canonical existing name if
 * found, or the trimmed candidate string otherwise.
 */
export function resolveMatchingCategory(
  candidate: string | undefined | null,
  existingCategories: string[]
): string | undefined {
  if (!candidate || typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  const norm = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  const target = norm(trimmed);
  for (const existing of existingCategories) {
    if (norm(existing) === target) return existing;
  }
  return trimmed;
}

export interface MergePoolResult {
  merged: PoolQuestion[];
  added: number;
  updated: number;
}

export const SAMPLE_SCHEMA_JSON = `[
  {
    "id": "gcc-flags-01a",
    "conceptId": "gcc-include-vs-lib-flags",
    "topic": "GCC/Compilation",
    "elo": 1150,
    "isMultiSelect": false,
    "question": "Which \`gcc\` flag adds a directory to the search path for header files?",
    "codeSnippet": null,
    "options": [
      "\`-I\`",
      "\`-L\`",
      "\`-l\`",
      "\`-E\`"
    ],
    "correctIndices": [0],
    "explanation": "\`-I\` specifies an include search directory for headers. \`-L\` sets library search directories and \`-l\` links a library by name.",
    "hint": "Optional. A short Socratic nudge that never reveals the answer: name the concept (headers vs libraries vs preprocessing) and let the student map it to a flag.",
    "optionExplanations": [
      "Correct: \`-I\` appends a directory to the header search path used by the preprocessor.",
      "Trap: \`-L\` does the same job for LIBRARY search paths, not headers.",
      "Trap: lowercase \`-l\` links a library by name (\`-lm\`); it never takes a directory.",
      "Trap: \`-E\` only preprocesses and dumps the expanded source; nothing is compiled."
    ]
  }
]`;

function sanitizeRawJsonInput(raw: string): string {
  let text = raw.trim();
  // Strip optional markdown code fences anywhere around the JSON
  const fenced = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  if (fenced) {
    text = fenced[1].trim();
  } else {
    // If extra prose precedes/follows a root JSON object or array, extract the outermost container
    const firstBracket = text.indexOf('[');
    const lastBracket = text.lastIndexOf(']');
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (
      firstBrace !== -1 &&
      lastBrace > firstBrace &&
      (firstBracket === -1 || firstBrace < firstBracket)
    ) {
      text = text.slice(firstBrace, lastBrace + 1);
    } else if (firstBracket !== -1 && lastBracket > firstBracket && !text.startsWith('{')) {
      text = text.slice(firstBracket, lastBracket + 1);
    }
  }
  // Remove trailing commas before ']' or '}' (common copy-paste / LLM slip)
  text = text.replace(/,\s*([}\]])/g, '$1');
  return text.trim();
}

const VALID_SIMPLE_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

function isHexDigit(ch: string | undefined): boolean {
  return ch !== undefined && /^[0-9a-fA-F]$/.test(ch);
}

/**
 * Repairs *invalid* backslash escapes inside JSON string literals.
 *
 * LLM-generated pools regularly emit regex / LaTeX / shell / Windows-path
 * snippets such as `\d+`, `\s`, `\p{L}`, `\(`, `\ ` or `C:\Users` which are not
 * legal JSON escapes and make `JSON.parse` throw "Bad escaped character".
 * This pass doubles the offending backslash (`\d` -> `\\d`) so the parsed text
 * keeps the original character, while every legal JSON escape
 * (`\" \\ \/ \b \f \n \r \t \uXXXX`) is left untouched.
 *
 * Only used as a recovery step after the initial `JSON.parse` already failed.
 */
export function repairInvalidEscapes(input: string): string {
  let out = '';
  let inString = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }

    if (ch === '\\') {
      const next = input[i + 1];
      if (next === 'u') {
        if (
          isHexDigit(input[i + 2]) &&
          isHexDigit(input[i + 3]) &&
          isHexDigit(input[i + 4]) &&
          isHexDigit(input[i + 5])
        ) {
          out += '\\u' + input.slice(i + 2, i + 6);
          i += 5;
          continue;
        }
        out += '\\\\';
        continue;
      }
      if (next !== undefined && VALID_SIMPLE_ESCAPES.has(next)) {
        out += '\\' + next;
        i += 1;
        continue;
      }
      // Invalid escape (`\d`, `\p`, `\s`, `\(`, `\ `, trailing `\`, ...) -> neutralize.
      out += '\\\\';
      continue;
    }

    if (ch === '"') {
      inString = false;
    }
    out += ch;
  }

  return out;
}

function validateQuestionItem(
  item: unknown,
  index: number
): { question?: PoolQuestion; error?: string; warning?: string } {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { error: `Item #${index + 1}: must be a JSON object.` };
  }

  const rec = item as Record<string, unknown>;

  const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
  const id = rawId || `q-${index + 1}`;

  const conceptId =
    typeof rec.conceptId === 'string' && rec.conceptId.trim().length > 0
      ? rec.conceptId.trim()
      : id;

  const topic =
    typeof rec.topic === 'string' && rec.topic.trim().length > 0
      ? rec.topic.trim()
      : 'General';

  const rawElo =
    rec.elo === undefined || rec.elo === null
      ? 1000
      : typeof rec.elo === 'number'
        ? rec.elo
        : Number(rec.elo);
  if (!Number.isFinite(rawElo) || rawElo < 200 || rawElo > 3000) {
    return {
      error: `Item #${index + 1} (${id}): "elo" must be a valid number (expected 200-3000).`,
    };
  }
  const elo = Math.round(rawElo);

  const rawQuestion =
    typeof rec.question === 'string'
      ? rec.question
      : typeof rec.prompt === 'string'
        ? rec.prompt
        : '';
  const questionText = rawQuestion.trim();
  if (!questionText) {
    return { error: `Item #${index + 1} (${id}): missing non-empty string "question".` };
  }

  let codeSnippet: string | null = null;
  if (rec.codeSnippet !== null && rec.codeSnippet !== undefined) {
    if (typeof rec.codeSnippet !== 'string') {
      return { error: `Item #${index + 1} (${id}): "codeSnippet" must be a string or null.` };
    }
    const cleaned = rec.codeSnippet.replace(/^```[\w-]*\n?/, '').replace(/\n?```$/, '');
    codeSnippet = cleaned.trim().length > 0 ? cleaned : null;
  }

  const rawCorrect = Array.isArray(rec.correctIndices)
    ? rec.correctIndices
    : typeof rec.correctIndex === 'number'
      ? [rec.correctIndex]
      : [];

  let rawOptions = Array.isArray(rec.options)
    ? rec.options
    : Array.isArray(rec.choices)
      ? rec.choices
      : null;

  // Forgive 5th "None of these answers are correct" option if unused
  if (
    rawOptions &&
    rawOptions.length === 5 &&
    typeof rawOptions[4] === 'string' &&
    rawOptions[4].trim().toLowerCase() === 'none of these answers are correct' &&
    !rawCorrect.includes(4)
  ) {
    rawOptions = rawOptions.slice(0, 4);
  }

  if (!rawOptions || rawOptions.length !== 4) {
    return { error: `Item #${index + 1} (${id}): "options" must be an array of exactly 4 strings.` };
  }

  const options: string[] = [];
  for (let i = 0; i < 4; i++) {
    const opt = rawOptions[i];
    if (typeof opt !== 'string' || opt.trim().length === 0) {
      return { error: `Item #${index + 1} (${id}): option ${i + 1} must be a non-empty string.` };
    }
    options.push(opt.trim());
  }

  if (rawCorrect.length === 0) {
    return {
      error: `Item #${index + 1} (${id}): "correctIndices" must be a non-empty array of indices (0–3).`,
    };
  }

  const uniqueIndices = new Set<number>();
  for (const idx of rawCorrect) {
    const num = typeof idx === 'number' ? idx : Number(idx);
    if (!Number.isInteger(num) || num < 0 || num > 3) {
      return {
        error: `Item #${index + 1} (${id}): "correctIndices" entries must be integers from 0 to 3.`,
      };
    }
    uniqueIndices.add(num);
  }
  const correctIndices = [...uniqueIndices].sort((a, b) => a - b);

  if (correctIndices.length >= 4) {
    return {
      error: `Item #${index + 1} (${id}): "correctIndices" cannot mark all 4 options as correct (use 1 for single-select, or 2–3 for multi-select).`,
    };
  }

  const isMultiSelect =
    typeof rec.isMultiSelect === 'boolean'
      ? rec.isMultiSelect || correctIndices.length > 1
      : correctIndices.length > 1;

  const explanation =
    typeof rec.explanation === 'string' && rec.explanation.trim().length > 0
      ? rec.explanation.trim()
      : 'No explanation provided in question JSON.';

  // Optional pedagogical hint (trimmed, forgiving of missing/empty/invalid)
  let hint: string | null = null;
  if (typeof rec.hint === 'string') {
    const trimmedHint = rec.hint.trim();
    if (trimmedHint.length > 0) hint = trimmedHint;
  }

  // Optional per-option explanations: exactly 4 strings aligned with options
  let optionExplanations: [string, string, string, string] | null = null;
  if (Array.isArray(rec.optionExplanations) && rec.optionExplanations.length === 4) {
    const rawExplanations = rec.optionExplanations as unknown[];
    if (rawExplanations.every((o) => typeof o === 'string')) {
      optionExplanations = rawExplanations.map(
        (o) => (o as string).trim()
      ) as [string, string, string, string];
    }
  }

  // Optional author-supplied expected solve time in seconds (idea #1).
  // Invalid values are ignored with a warning — never a parse error.
  const est = normalizeEstimatedTimeSec(rec.estimatedTimeSec);

  // Optional post-answer glossary (idea #14).
  const glossary = normalizeGlossary(rec.glossary);

  return {
    question: {
      id,
      conceptId,
      topic,
      elo,
      isMultiSelect,
      question: questionText,
      codeSnippet,
      options: options as [string, string, string, string],
      correctIndices,
      explanation,
      hint,
      optionExplanations,
      ...(est.value !== undefined ? { estimatedTimeSec: est.value } : {}),
      ...(glossary ? { glossary } : {}),
    },
    ...(est.warning ? { warning: `Item #${index + 1} (${id}): ${est.warning}` } : {}),
  };
}

export function parseQuestionsJson(rawText: string): ParsePoolResult {
  const cleaned = sanitizeRawJsonInput(rawText);
  if (!cleaned) {
    return { questions: [], errors: ['Input JSON is empty.'], skippedCount: 0, warnings: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    // Recovery path: messy LLM JSON usually only fails on illegal backslash
    // escapes (`grep \d+`, `\alpha`, `C:\Users`). Repair and retry once.
    try {
      parsed = JSON.parse(repairInvalidEscapes(cleaned));
    } catch {
      const msg = err instanceof Error ? err.message : 'Invalid JSON syntax.';
      return { questions: [], errors: [`JSON syntax error: ${msg}`], skippedCount: 0, warnings: [] };
    }
  }

  let items: unknown[];
  let chapterNotes: Record<string, string[]> | undefined;
  let category: string | undefined;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as Record<string, unknown>).questions)
  ) {
    const rec = parsed as Record<string, unknown>;
    items = rec.questions as unknown[];
    const rawCat =
      typeof rec.category === 'string'
        ? rec.category
        : typeof rec.subject === 'string'
          ? rec.subject
          : undefined;
    if (rawCat && rawCat.trim().length > 0) {
      category = rawCat.trim().slice(0, 60);
    }
    if (rec.chapterNotes && typeof rec.chapterNotes === 'object' && !Array.isArray(rec.chapterNotes)) {
      const cleanedNotes: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(rec.chapterNotes as Record<string, unknown>)) {
        if (Array.isArray(v)) {
          const validBullets = v
            .filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
            .map((b) => b.trim());
          if (validBullets.length > 0) cleanedNotes[k.trim()] = validBullets;
        }
      }
      if (Object.keys(cleanedNotes).length > 0) chapterNotes = cleanedNotes;
    }
  } else {
    return {
      questions: [],
      errors: ['Root JSON value must be an array of question objects (or { "questions": [...] }).'],
      skippedCount: 0,
      warnings: [],
    };
  }

  if (items.length === 0) {
    return { questions: [], errors: ['Question array is empty.'], skippedCount: 0, warnings: [] };
  }

  const questions: PoolQuestion[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const seenIdsInBatch = new Set<string>();
  const duplicateIds: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const result = validateQuestionItem(items[i], i);
    if (result.error) {
      errors.push(result.error);
      continue;
    }
    if (result.warning) warnings.push(result.warning);
    if (result.question) {
      if (seenIdsInBatch.has(result.question.id)) {
        // Keep latest definition if duplicate id exists within the same file
        // (idea #8: record the duplicate so the import linter can warn about it)
        if (!duplicateIds.includes(result.question.id)) {
          duplicateIds.push(result.question.id);
        }
        const existingIdx = questions.findIndex((q) => q.id === result.question!.id);
        if (existingIdx >= 0) {
          questions[existingIdx] = result.question;
        }
      } else {
        seenIdsInBatch.add(result.question.id);
        questions.push(result.question);
      }
    }
  }

  return {
    questions,
    errors,
    skippedCount: errors.length,
    warnings,
    ...(duplicateIds.length > 0 ? { duplicateIds } : {}),
    ...(chapterNotes ? { chapterNotes } : {}),
    ...(category ? { category } : {}),
  };
}

export function mergeQuestionPools(
  existing: PoolQuestion[],
  incoming: PoolQuestion[]
): MergePoolResult {
  const map = new Map<string, PoolQuestion>();
  for (const q of existing) {
    map.set(q.id, q);
  }

  let added = 0;
  let updated = 0;

  for (const q of incoming) {
    if (map.has(q.id)) {
      updated += 1;
    } else {
      added += 1;
    }
    map.set(q.id, q);
  }

  return {
    merged: [...map.values()],
    added,
    updated,
  };
}
