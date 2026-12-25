/**
 * Approved Engagement Features (Opus Round 4):
 * - (c) Post-submit Redemption callout ONLY (strictly hidden pre-submit, strictly
 *       non-rushed correct answers only, never claims mastery, only says "confidently wrong"
 *       when the learner explicitly rated high confidence on that prior miss, disabled in
 *       exam simulations and calibration blocks, zero EAP/FSRS/telemetry side effects).
 * - (a) Optional rare post-answer `mnemonic` normalization (capped at 140 chars, hidden
 *       until submit, omitted on reasoning items, disabled in exam_sim & calibration).
 */

import { questionKey, type MistakeStore } from '../engine/mistakeNotebook';
import type { BehavioralState, ConceptStats, PoolQuestion } from '../types/quiz';
import type { Lang } from './i18n';

export const MAX_MNEMONIC_LENGTH = 140;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Normalize an optional authored post-answer `mnemonic` (capped at 140 chars).
 * Returns `{}` when omitted, `{ value: null }` when empty/null, or `{ value, warning? }`.
 */
export function normalizeMnemonic(raw: unknown): { value?: string | null; warning?: string } {
  if (raw === undefined) return {};
  if (raw === null) return { value: null };
  if (typeof raw !== 'string') {
    return { warning: 'mnemonic must be a string or null; ignored' };
  }
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length === 0) return { value: null };
  if (clean.length > MAX_MNEMONIC_LENGTH) {
    return {
      value: clean.slice(0, MAX_MNEMONIC_LENGTH).trimEnd(),
      warning: `mnemonic exceeded ${MAX_MNEMONIC_LENGTH} characters; truncated`,
    };
  }
  return { value: clean };
}

export interface PriorMissContext {
  readonly lastMissedAtMs: number;
  readonly missCount: number;
  /** True ONLY if the student explicitly rated `high` confidence on that prior miss. */
  readonly wasConfidentlyWrong?: boolean;
}

export type RedemptionElapsed =
  | { readonly kind: 'session' }
  | { readonly kind: 'hours'; readonly count: number }
  | { readonly kind: 'days'; readonly count: number };

export interface RedemptionCallout {
  readonly priorMissedAtMs: number;
  readonly elapsed: RedemptionElapsed;
  readonly wasConfidentlyWrong: boolean;
}

/**
 * Look up whether the student previously missed this exact question or concept
 * BEFORE the current submission mutates `mistakeStore` / `conceptStats`.
 */
export function findPriorMissContext(params: {
  readonly question: PoolQuestion;
  readonly mistakeStore: MistakeStore;
  readonly conceptStats: Record<string, ConceptStats>;
  readonly nowMs: number;
  readonly priorConfidentlyWrong?: boolean;
}): PriorMissContext | null {
  const { question, mistakeStore, conceptStats, nowMs } = params;
  const qKey = questionKey(question.question, question.options, question.codeSnippet ?? undefined);

  // 1. Exact question match in permanent Mistake Notebook (unresolved only so already-resolved items don't loop)
  const exact = mistakeStore.entries.find(
    (e) =>
      e.questionKey === qKey &&
      e.resolvedAtMs === undefined &&
      e.lastMissedAtMs < nowMs
  );
  if (exact) {
    return {
      lastMissedAtMs: exact.lastMissedAtMs,
      missCount: exact.missCount,
      wasConfidentlyWrong: params.priorConfidentlyWrong === true,
    };
  }

  // 2. Same-concept match in Mistake Notebook (e.g. spaced twin — unresolved only)
  let bestConceptEntry: { lastMissedAtMs: number; missCount: number } | null = null;
  for (const e of mistakeStore.entries) {
    if (
      e.conceptId === question.conceptId &&
      e.resolvedAtMs === undefined &&
      e.lastMissedAtMs < nowMs
    ) {
      if (!bestConceptEntry || e.lastMissedAtMs > bestConceptEntry.lastMissedAtMs) {
        bestConceptEntry = { lastMissedAtMs: e.lastMissedAtMs, missCount: e.missCount };
      }
    }
  }
  if (bestConceptEntry) {
    return {
      lastMissedAtMs: bestConceptEntry.lastMissedAtMs,
      missCount: bestConceptEntry.missCount,
      wasConfidentlyWrong: params.priorConfidentlyWrong === true,
    };
  }

  // 3. Fallback to conceptStats.lastFailureAtMs (survives notebook clear, only if not already recovered after that failure)
  const cs = conceptStats[question.conceptId];
  const alreadyRecoveredAfterFailure =
    typeof cs?.lastIndependentSuccessAtMs === 'number' &&
    typeof cs?.lastFailureAtMs === 'number' &&
    cs.lastIndependentSuccessAtMs > cs.lastFailureAtMs;
  if (
    cs &&
    !alreadyRecoveredAfterFailure &&
    typeof cs.lastFailureAtMs === 'number' &&
    Number.isFinite(cs.lastFailureAtMs) &&
    cs.lastFailureAtMs > 0 &&
    cs.lastFailureAtMs < nowMs
  ) {
    return {
      lastMissedAtMs: cs.lastFailureAtMs,
      missCount: Math.max(1, cs.consecutiveFailures ?? 1),
      wasConfidentlyWrong: params.priorConfidentlyWrong === true,
    };
  }

  return null;
}

/**
 * Evaluate whether a post-submit Redemption callout should be displayed.
 *
 * Strict invariants (Opus Round 4):
 * - NEVER shown before submit (`submitted === false` -> `null`).
 * - NEVER shown on wrong answers (`isCorrect === false` -> `null`).
 * - NEVER shown on rushed/invalid guesses (`rushed_guess` or `isValidAttempt === false` -> `null`).
 * - NEVER shown in exam simulations or calibration blocks (`disabledInMode === true` -> `null`).
 * - Zero EAP/FSRS/telemetry side effects.
 */
export function evaluatePostSubmitRedemption(params: {
  readonly submitted: boolean;
  readonly isCorrect: boolean;
  readonly behaviorState?: BehavioralState;
  readonly isValidAttempt?: boolean;
  readonly priorMiss: PriorMissContext | null;
  readonly nowMs: number;
  readonly disabledInMode: boolean;
}): RedemptionCallout | null {
  if (!params.submitted) return null;
  if (params.disabledInMode) return null;
  if (!params.isCorrect) return null;
  if (params.isValidAttempt === false) return null;
  if (params.behaviorState === 'rushed_guess') return null;
  if (!params.priorMiss) return null;

  const deltaMs = params.nowMs - params.priorMiss.lastMissedAtMs;
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return null;

  let elapsed: RedemptionElapsed;
  if (deltaMs >= DAY_MS) {
    elapsed = { kind: 'days', count: Math.max(1, Math.round(deltaMs / DAY_MS)) };
  } else if (deltaMs >= HOUR_MS) {
    elapsed = { kind: 'hours', count: Math.max(1, Math.round(deltaMs / HOUR_MS)) };
  } else {
    elapsed = { kind: 'session' };
  }

  return {
    priorMissedAtMs: params.priorMiss.lastMissedAtMs,
    elapsed,
    wasConfidentlyWrong: params.priorMiss.wasConfidentlyWrong === true,
  };
}

/**
 * Format an honest, non-mastery-claiming post-submit redemption line in EN or FR.
 * Only mentions "confidently wrong" when `callout.wasConfidentlyWrong === true`.
 */
export function formatRedemptionMessage(callout: RedemptionCallout, lang: Lang): string {
  const { elapsed, wasConfidentlyWrong } = callout;

  if (lang === 'fr') {
    const when =
      elapsed.kind === 'days'
        ? `il y a ${elapsed.count} jour${elapsed.count === 1 ? '' : 's'}`
        : elapsed.kind === 'hours'
          ? `il y a ${elapsed.count} heure${elapsed.count === 1 ? '' : 's'}`
          : 'plus tôt dans cette session';
    if (wasConfidentlyWrong) {
      return `Vous étiez sûr de vous mais faux sur cette notion ${when}. Cette fois, vous l’avez réussie.`;
    }
    return `Vous aviez manqué cette notion ${when}. Cette fois, vous l’avez réussie.`;
  }

  const when =
    elapsed.kind === 'days'
      ? `${elapsed.count} day${elapsed.count === 1 ? '' : 's'} ago`
      : elapsed.kind === 'hours'
        ? `${elapsed.count} hour${elapsed.count === 1 ? '' : 's'} ago`
        : 'earlier this session';
  if (wasConfidentlyWrong) {
    return `You were confidently wrong on this idea ${when}. This time you got it.`;
  }
  return `You missed this idea ${when}. This time you got it.`;
}
