import type { ParsePoolResult } from '../engine/poolParser';
import { validateQuestionRecord } from '../engine/questionRules';
import type { PoolQuestion } from '../types/quiz';
import { analyzePoolQuestions } from './poolQuality';

/**
 * Idea #8 — pool linter at import (Opus 5.6 GO 2026-12-24, reaffirmed
 * 2026-12-25). Design ruling honored here:
 *
 * - BLOCKING findings come ONLY from the shared canonical record rules
 *   (`engine/questionRules.ts`), the same code `backup.ts` uses to filter
 *   questions in/out of exports. The linter can therefore never accept a
 *   question that buildBackup later drops. Parser output always passes these
 *   rules by construction, so in practice the blocking list is a drift guard
 *   (pinned by tests) — if it ever fires, parser and backup rules diverged.
 * - QUALITY findings (duplicate IDs, answer-position bias, "longest option is
 *   correct" bias) are WARN ONLY and never fail an import.
 */

/**
 * Minimum number of single-answer questions before a position share is
 * meaningful (same scale as poolQuality's twin-coverage warning threshold).
 */
export const MIN_QUESTIONS_FOR_POSITION_BIAS = 10;

/**
 * Warn when any single option position holds MORE than this share of the
 * correct answers among single-answer questions (uniform authoring ≈ 25%).
 */
export const POSITION_BIAS_MAX_SHARE_PCT = 50;

export interface PoolLintReport {
  /**
   * Blocking findings — the pool must not be imported as-is. Derived from the
   * shared canonical rules so they match `isValidBackupQuestion` exactly.
   */
  blocking: string[];
  /** Quality findings — informational only; NEVER block an import. */
  warnings: string[];
}

/**
 * Lints one parsed pool (the result of `parseQuestionsJson`). Pure and
 * browser-safe; shared by the file-import, paste-import and community-pool
 * flows so their findings cannot drift apart.
 */
export function lintParsedPool(result: ParsePoolResult): PoolLintReport {
  const blocking: string[] = [];
  const warnings: string[] = [];

  // 1. BLOCKING — canonical record rules shared with backup.ts (drift guard).
  for (const q of result.questions) {
    const reason = validateQuestionRecord(q);
    if (reason) blocking.push(`Question "${q.id}": ${reason}`);
  }

  // 2. QUALITY — duplicate IDs within the batch. The parser keeps the LAST
  //    definition (unchanged behavior); the author only learns about it here.
  if (result.duplicateIds && result.duplicateIds.length > 0) {
    warnings.push(
      `Duplicate IDs (${result.duplicateIds.length}): ${result.duplicateIds.slice(0, 8).join(', ')}`
    );
  }

  // 3. QUALITY — answer-position bias among single-answer questions.
  const singleAnswer = result.questions.filter((q) => q.correctIndices.length === 1);
  if (singleAnswer.length >= MIN_QUESTIONS_FOR_POSITION_BIAS) {
    const counts = [0, 0, 0, 0];
    for (const q of singleAnswer) {
      const idx = q.correctIndices[0];
      // Out-of-range indices are already caught by the blocking check above;
      // skip them here so a malformed pool can never crash the linter.
      if (Number.isInteger(idx) && idx >= 0 && idx <= 3) counts[idx] += 1;
    }
    const max = Math.max(...counts);
    const sharePct = Math.round((max / singleAnswer.length) * 100);
    if (sharePct > POSITION_BIAS_MAX_SHARE_PCT) {
      const pos = counts.indexOf(max);
      warnings.push(
        `Answer-position bias: ${sharePct}% of single-answer questions have the correct answer at option ${pos + 1}`
      );
    }
  }

  // 4. QUALITY — "longest option is correct" bias. Reuses poolQuality's
  //    shared thresholds (LENGTH_BIAS_RATIO / LENGTH_BIAS_MIN_AVG_WRONG) so
  //    the import badges and the linter can never drift apart.
  const metrics = analyzePoolQuestions(result.questions);
  if (metrics.lengthBiasedCount > 0) {
    warnings.push(`Length bias (${metrics.lengthBiasedCount} question(s))`);
  }

  return { blocking, warnings };
}

/** Convenience: lint an already-extracted question array (no dup-id info). */
export function lintQuestions(questions: PoolQuestion[]): PoolLintReport {
  return lintParsedPool({ questions, errors: [], skippedCount: 0, warnings: [] });
}
