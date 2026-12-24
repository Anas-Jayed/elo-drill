/**
 * Idea #6 — Question count control (Opus 5.6 ruling, 2026-12-24).
 *
 * Pure, UI-free helpers so tests never import the modal. The prompt wording
 * lives exclusively in the ?raw .txt templates (standing invariant); this
 * module only computes the NUMBERS and substitutes them into placeholders.
 */

/** Slider bounds + default (ruling (a)): questions per batch, step 2. */
export const BATCH_COUNT_MIN = 2;
export const BATCH_COUNT_MAX = 30;
export const BATCH_COUNT_DEFAULT = 8;
export const BATCH_COUNT_STEP = 2;
/** Above this count, the UI warns that some AIs truncate long JSON replies. */
export const BATCH_TRUNCATION_HINT_ABOVE = 20;

/**
 * Tier mix for a batch of N concept pairs (ruling (b), verbatim formula).
 * Matches the historical 1:2:1 ratio for 1-5 pairs (8 questions = 4 pairs →
 * 1 easy / 2 medium / 1 hard) and no tier ever shrinks as the count grows:
 * 6 pairs → 2/3/1, 8 pairs → 2/4/2, 15 pairs → 4/7/4.
 */
export function tierMix(pairs: number): {
  easy: number;
  medium: number;
  hard: number;
} {
  const easy = Math.floor((pairs + 2) / 4);
  const hard = Math.floor((pairs + 1) / 4);
  return { easy, medium: pairs - easy - hard, hard };
}

/**
 * Normalize a raw user input to a valid batch count: odd numbers round UP,
 * the result is clamped to [BATCH_COUNT_MIN, BATCH_COUNT_MAX], and anything
 * non-finite (empty, NaN, ...) returns null so the caller can revert to the
 * last valid value (ruling (a)).
 */
export function normalizeQuestionCount(raw: unknown): number | null {
  const s = String(raw ?? '').trim();
  // Number('') is 0 in JS — an empty/whitespace input is invalid, not zero.
  if (s === '') return null;
  const n = typeof raw === 'number' ? raw : Number(s);
  if (!Number.isFinite(n)) return null;
  const roundedUpToEven = Math.ceil(n / 2) * 2;
  return Math.min(BATCH_COUNT_MAX, Math.max(BATCH_COUNT_MIN, roundedUpToEven));
}

/** Numeric placeholder values for one batch count (ruling (c)).
 *  Type alias (not interface) so it satisfies Record<string, string|number>. */
export type BatchValues = {
  questionCount: number;
  pairCount: number;
  easyPairs: number;
  mediumPairs: number;
  hardPairs: number;
};

export function buildBatchValues(questionCount: number): BatchValues {
  const pairs = Math.max(1, Math.round(questionCount / 2));
  const mix = tierMix(pairs);
  return {
    questionCount: pairs * 2,
    pairCount: pairs,
    easyPairs: mix.easy,
    mediumPairs: mix.medium,
    hardPairs: mix.hard,
  };
}

/**
 * Shared substitution helper for the authoring AND follow-up builders
 * (ruling (c) + pre-commit hardening). SINGLE PASS over the original
 * template: a substituted value (e.g. a poolSeed that literally contains
 * "${questionCount}") is inserted verbatim and never rescanned by a later
 * key. The replacer is a FUNCTION so `$&`-style patterns inside values are
 * never interpreted as replacement patterns; unknown keys are left alone.
 */
export function substitutePlaceholders(
  template: string,
  values: Record<string, string | number>
): string {
  return template.replace(/\$\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match
  );
}