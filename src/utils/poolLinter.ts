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
 *   correct" bias, same-concept twin quality per idea #13c) are WARN ONLY and
 *   never fail an import.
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

/**
 * Idea #13(c) — same-concept twin quality (Opus 5.6 ruling 2026-12-25):
 * warn-only checks INSIDE each conceptId group. The blocking tier stays the
 * canonical-drift guard alone; these findings never fail an import.
 * Thresholds are documented design choices:
 * - TWIN_STEM_JACCARD_MIN 0.85 — normalized token-set overlap above which two
 *   stems count as "near-identical" (same question reworded trivially).
 * - TWIN_ELO_GAP_MIN 150 — same concept rated this far apart in Elo is a
 *   difficulty-calibration smell (twins should cluster).
 * - Identical normalized option SETS always warn (duplicate-item signal).
 * Per-kind warnings are capped so a pathological pool cannot explode the
 * report; an "... N more" suffix keeps the count honest.
 */
export const TWIN_STEM_JACCARD_MIN = 0.85;
export const TWIN_ELO_GAP_MIN = 150;
const MAX_TWIN_FINDINGS_PER_KIND = 10;

function twinStemTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((t) => t.length > 0);
}

function twinStemJaccard(a: string, b: string): number {
  const ta = twinStemTokens(a);
  const tb = twinStemTokens(b);
  if (ta.length === 0 && tb.length === 0) return 1;
  const setB = new Set(tb);
  const union = new Set(ta);
  let intersection = 0;
  for (const t of ta) {
    if (setB.has(t)) intersection += 1;
  }
  for (const t of tb) union.add(t);
  return union.size === 0 ? 0 : intersection / union.size;
}

function twinOptionSetKey(options: readonly string[]): string {
  return [...options]
    .map((o) => o.toLowerCase().replace(/\s+/g, ' ').trim())
    .sort()
    .join('\u0000');
}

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

  // 5. QUALITY — same-concept twin quality (idea #13c, warn-only): near-identical
  //    stems, identical normalized option sets, and large Elo gaps within each
  //    conceptId group. Pairwise within (usually small) concept groups.
  const byConcept = new Map<string, PoolQuestion[]>();
  for (const q of result.questions) {
    const group = byConcept.get(q.conceptId);
    if (group) group.push(q);
    else byConcept.set(q.conceptId, [q]);
  }
  let stemFinds = 0;
  let optionFinds = 0;
  let eloFinds = 0;
  for (const [conceptId, group] of byConcept) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        const overlap = twinStemJaccard(a.question, b.question);
        if (overlap >= TWIN_STEM_JACCARD_MIN) {
          if (stemFinds < MAX_TWIN_FINDINGS_PER_KIND) {
            warnings.push(
              `Near-identical twin stems (concept "${conceptId}"): "${a.id}" \u2248 "${b.id}" (token overlap ${overlap.toFixed(2)})`
            );
          }
          stemFinds += 1;
        }
        if (twinOptionSetKey(a.options) === twinOptionSetKey(b.options)) {
          if (optionFinds < MAX_TWIN_FINDINGS_PER_KIND) {
            warnings.push(
              `Identical option sets within concept "${conceptId}": "${a.id}" and "${b.id}"`
            );
          }
          optionFinds += 1;
        }
        const eloGap = Math.abs(a.elo - b.elo);
        if (eloGap >= TWIN_ELO_GAP_MIN) {
          if (eloFinds < MAX_TWIN_FINDINGS_PER_KIND) {
            warnings.push(
              `Elo gap within concept "${conceptId}": "${a.id}" (${a.elo}) vs "${b.id}" (${b.elo}) \u2014 ${eloGap} apart`
            );
          }
          eloFinds += 1;
        }
      }
    }
  }
  if (stemFinds > MAX_TWIN_FINDINGS_PER_KIND) {
    warnings.push(`Near-identical twin stems: ... ${stemFinds - MAX_TWIN_FINDINGS_PER_KIND} more pair(s)`);
  }
  if (optionFinds > MAX_TWIN_FINDINGS_PER_KIND) {
    warnings.push(`Identical option sets: ... ${optionFinds - MAX_TWIN_FINDINGS_PER_KIND} more pair(s)`);
  }
  if (eloFinds > MAX_TWIN_FINDINGS_PER_KIND) {
    warnings.push(`Twin Elo gaps: ... ${eloFinds - MAX_TWIN_FINDINGS_PER_KIND} more pair(s)`);
  }

  return { blocking, warnings };
}

/** Convenience: lint an already-extracted question array (no dup-id info). */
export function lintQuestions(questions: PoolQuestion[]): PoolLintReport {
  return lintParsedPool({ questions, errors: [], skippedCount: 0, warnings: [] });
}
