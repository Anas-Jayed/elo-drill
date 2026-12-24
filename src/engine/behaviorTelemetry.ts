import type {
  BehavioralAnalysis,
  BehavioralState,
  DifficultyTier,
  PoolQuestion,
  QuestionTelemetry,
  RenderedQuestion,
} from '../types/quiz';

/**
 * Provisional rapid-response exclusion threshold (ms). Responses faster than
 * this are treated as invalid/accidental submissions for statistical updating;
 * kept configurable so Blitz and regular practice can be validated separately.
 */
export const MIN_VALID_RESPONSE_MS = 1200;

/**
 * Single centralized check for invalid/accidental rapid submissions.
 * Distinct from assisted reviews (`retry_twin` / `retry_shuffled` / hints),
 * which also have reduced/zero EAP weight but valid pedagogical meaning.
 */
export function isInvalidSubmission(
  activeTimeMs: number,
  explicitInvalid = false,
  minValidMs: number = MIN_VALID_RESPONSE_MS
): boolean {
  if (explicitInvalid) return true;
  return !Number.isFinite(activeTimeMs) || activeTimeMs < minValidMs;
}

/**
 * Identical-item measurement cooldown (wall-clock recency per questionId).
 * An identical item re-presented within 24h carries no independent measurement
 * signal (the learner may simply remember their own prior answer), so its EAP
 * evidence weight is 0. Between 24h and 7d the weight is partial (0.25); at or
 * beyond 7d (or when the item was never validly attempted) it counts fully (1).
 * These cutoffs are reviewer-set judgement calls, not literature-derived.
 * Deliberately NOT aligned with FEEDBACK_COOLDOWN_MS (concept-level exposure).
 */
export const ITEM_REPEAT_ZERO_MS = 24 * 60 * 60 * 1000;
export const ITEM_REPEAT_FULL_MS = 7 * ITEM_REPEAT_ZERO_MS;

/**
 * Returns the item-repeat evidence weight for an attempt on a question whose
 * previous VALID attempt happened at `lastAttemptAtMs` (null = never validly
 * attempted), being presented at `presentedAtMs`. Composes with the other
 * Stage-A rules via Math.min — never multiplied.
 */
export function itemRepeatWeight(
  lastAttemptAtMs: number | null,
  presentedAtMs: number
): 0 | 0.25 | 1 {
  if (lastAttemptAtMs === null || !Number.isFinite(lastAttemptAtMs)) return 1;
  const elapsed = presentedAtMs - lastAttemptAtMs;
  // Guard: !(elapsed >= ZERO) also covers negative elapsed (clock roll-back)
  // and a non-finite presentation timestamp, mapping both to the safest weight.
  if (!(elapsed >= ITEM_REPEAT_ZERO_MS)) return 0;
  if (elapsed < ITEM_REPEAT_FULL_MS) return 0.25;
  return 1;
}

/** Stage-A outcome-free context used to determine statistical measurement validity. */
export interface MeasurementContext {
  activeTimeMs: number;
  hintUsed?: boolean;
  deliveryMode?: RenderedQuestion['deliveryMode'];
  invalidSubmission?: boolean;
  /** True when the learner was recently exposed to this concept's solution/explanation (locally dependent). */
  recentFeedbackExposure?: boolean;
  /** v2: identical-item repeat weight in {0, 0.25, 1} from `itemRepeatWeight()`; omitted = full weight. */
  itemRepeatWeight?: number;
}

/**
 * Stage A — Outcome-Free Measurement Validity (ELO Drill v2).
 *
 * Returns a discrete EAP evidence weight in {0, 0.25, 1}:
 * - 0: invalid/accidental rapid submission (`isInvalidSubmission`),
 *      immediate feedback-assisted retry (`retry_twin` / `retry_shuffled`),
 *      recent solution/feedback exposure on the same concept (`recentFeedbackExposure`),
 *      or an identical item re-presented inside the 24h repeat cooldown.
 * - 0.25: mild Socratic hint used (`hintUsed === true`), or an identical item
 *      re-presented between 24h and 7d.
 * - 1.0: clean independent or delayed attempt.
 *
 * Rules compose via Math.min (the LOWEST applicable weight wins), never by
 * multiplication. Strictly independent of correctness and tab blurs (active
 * timer already pauses when the tab is hidden).
 */
export function computeMeasurementWeight(ctx: MeasurementContext): number {
  if (isInvalidSubmission(ctx.activeTimeMs, ctx.invalidSubmission === true)) {
    return 0;
  }
  let weight = 1.0;
  if (
    ctx.deliveryMode === 'retry_twin' ||
    ctx.deliveryMode === 'retry_shuffled' ||
    ctx.recentFeedbackExposure === true
  ) {
    weight = 0;
  } else if (ctx.hintUsed === true) {
    weight = 0.25;
  }
  if (
    typeof ctx.itemRepeatWeight === 'number' &&
    Number.isFinite(ctx.itemRepeatWeight)
  ) {
    weight = Math.min(weight, ctx.itemRepeatWeight);
  }
  return weight;
}

/** Strict clamp helper — guarantees finite outputs, never NaN. */
function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Maps a question's Elo to a discrete difficulty tier.
 *   < 1075  -> 'easy'
 *   < 1260  -> 'medium'
 *   else    -> 'hard'
 */
export function getDifficultyTier(elo: number): DifficultyTier {
  const safeElo = Number.isFinite(elo) ? elo : 1000;
  if (safeElo < 1075) return 'easy';
  if (safeElo < 1260) return 'medium';
  return 'hard';
}

/**
 * Expected-time scale bounds (idea #1 recalibration). Reviewer-set judgement
 * calls, not literature-derived norms: a 30-line, 40-word item gives ~106s,
 * or ~186s as a multi-select at Elo 2000 — so the old 90s cap was too tight.
 */
export const MIN_EXPECTED_MS = 5_000;
export const MAX_EXPECTED_MS = 240_000;

/**
 * Slow-deliberation ratio threshold: a correct answer taking >= 2x the
 * expected time is deliberate deep thinking, never a time-based struggle.
 * Only slow + INCORRECT + engaged answers can reach `struggling_engaged`.
 */
export const SLOW_RATIO = 2.0;

/**
 * Estimate a realistic reading + thinking time (ms) for a question.
 *
 * Heuristic (tunable constants, NOT validated norms):
 *   4000ms base + 300ms per prose word (stem + ALL four options) +
 *   3000ms per non-empty code line, then x1.3 for multi-select, then the
 *   Elo factor 1 + ((elo - 1000) / 1000) * 0.35, then an optional neural
 *   multiplier clamped to [0.5, 2.0]; final clamp [5s, 240s].
 *
 * Authored override: an `estimatedTimeSec` value (in SECONDS) that is finite
 * and positive replaces the heuristic, clamped to 0.5–3x the (already
 * clamped) heuristic and then to the same [5s, 240s] bounds. Non-number or
 * non-positive authored values are ignored entirely.
 */
export function estimateExpectedTimeMs(
  question: PoolQuestion,
  neuralTimeMultiplier?: number
): number {
  const proseWords =
    countWords(question.question) +
    question.options.reduce((sum, opt) => sum + countWords(opt), 0);
  const codeLines = question.codeSnippet
    ? question.codeSnippet.split(/\r?\n/).filter((l) => l.trim() !== '').length
    : 0;

  let heuristicMs = 4000 + 300 * proseWords + 3000 * codeLines;
  if (question.isMultiSelect) heuristicMs *= 1.3;

  const elo = Number.isFinite(question.elo) ? question.elo : 1000;
  heuristicMs *= 1 + ((elo - 1000) / 1000) * 0.35;

  if (typeof neuralTimeMultiplier === 'number' && Number.isFinite(neuralTimeMultiplier)) {
    heuristicMs *= clamp(neuralTimeMultiplier, 0.5, 2.0);
  }
  heuristicMs = clamp(heuristicMs, MIN_EXPECTED_MS, MAX_EXPECTED_MS);

  const authored = question.estimatedTimeSec;
  if (typeof authored === 'number' && Number.isFinite(authored) && authored > 0) {
    return clamp(
      clamp(authored * 1000, heuristicMs * 0.5, heuristicMs * 3),
      MIN_EXPECTED_MS,
      MAX_EXPECTED_MS
    );
  }
  return heuristicMs;
}

/**
 * Wise & Kong (2005) Response Time Effort × Baker et al. (2004) On-Task Attention.
 * Returns a continuous effortful focus score in [0, 1]:
 *   e_i = (1 - guessScore) * (1 - distractionScore)
 * Hard thinking (`struggling_engaged`, `hesitant_uncertain`) stays near 1.0;
 * rapid guessing and tab-switching/idle drop the score cleanly.
 */
export function computeItemRteFocus(guessScore: number, distractionScore: number): number {
  const g = clamp(guessScore, 0, 1);
  const d = clamp(distractionScore, 0, 1);
  return clamp((1 - g) * (1 - d), 0, 1);
}

/**
 * van der Linden (2006) Hierarchical Lognormal Response Time z-score:
 *   z_ij = (ln(RT_ij) - (ln(expectedTime_i) - tau_j)) / sigma
 * Positive tau_j means a faster personal reading/working speed.
 */
export function computeLogTimeZScore(
  activeTimeMs: number,
  expectedTimeMs: number,
  personalSpeedTau = 0,
  sigma = 0.55
): number {
  const safeRt = clamp(activeTimeMs, 250, 3_600_000);
  const safeExp = clamp(expectedTimeMs, 1000, 300_000);
  const safeTau = clamp(personalSpeedTau, -0.7, 0.7);
  const safeSigma = Math.max(0.15, Number.isFinite(sigma) ? sigma : 0.55);
  const z = (Math.log(safeRt) - (Math.log(safeExp) - safeTau)) / safeSigma;
  return clamp(z, -4, 4);
}

/**
 * Online EWMA estimator for personal reading/working speed tau_j
 * (van der Linden, 2006). Expects the UNADJUSTED nominal median time
 * `baseMedianTimeMs` (not already scaled by exp(-tau)) so the estimator
 * converges to the true speed tau* rather than tau* / 2.
 */
export function updatePersonalSpeedTau(
  prevTau: number,
  activeTimeMs: number,
  baseMedianTimeMs: number,
  rteFocusScore: number
): number {
  const safePrev = clamp(prevTau, -0.7, 0.7);
  if (rteFocusScore < 0.7 || !Number.isFinite(activeTimeMs) || activeTimeMs < 1500) {
    return safePrev;
  }
  const observedTau =
    Math.log(clamp(baseMedianTimeMs, 1000, 300_000)) -
    Math.log(clamp(activeTimeMs, 1000, 300_000));
  const innovation = clamp(observedTau - safePrev, -1, 1);
  const alpha = 0.15;
  return clamp(safePrev + alpha * innovation, -0.7, 0.7);
}

/**
 * Maris & van der Maas (2012) / Klinkenberg et al. (2011) Signed Residual Time (SRT)
 * scoring rule (Math Garden):
 *   S_ij = (2 * X_ij - 1) * max(0, 1 - t_ij / d_i)  in [-1, +1]
 * Rewards fast accurate solves and maximally penalizes fast guesses.
 */
export function computeSignedResidualTime(
  isCorrect: boolean,
  activeTimeMs: number,
  deadlineMs: number
): number {
  const safeDeadline = Math.max(1000, Number.isFinite(deadlineMs) ? deadlineMs : 25_000);
  const safeTime = clamp(activeTimeMs, 0, safeDeadline * 4);
  const residual = Math.max(0, 1 - safeTime / safeDeadline);
  return clamp((isCorrect ? 1 : -1) * residual, -1, 1);
}

/** Neutral telemetry with a given active time (defaults to 0). */
export function createDefaultTelemetry(activeTimeMs = 0): QuestionTelemetry {
  const safeActive = clamp(activeTimeMs, 0, 3_600_000);
  return {
    activeTimeMs: safeActive,
    totalWallTimeMs: safeActive,
    timeToFirstInteractionMs: null,
    hoverCount: 0,
    hoverSwitches: 0,
    uniqueOptionsHovered: 0,
    optionHoverMs: [0, 0, 0, 0],
    selectionChanges: 0,
    tabBlurCount: 0,
    idleMs: 0,
  };
}

/**
 * Analyze learner behavior from telemetry in two decoupled stages:
 * - Stage A (outcome-free): computes `measurementWeight` in {0, 0.25, 1} without
 *   consulting correctness or penalizing tab blurs (activeTimeMs already pauses
 *   while hidden).
 * - Stage B (pedagogical): classifies into one of five behavioral states for UX
 *   analytics and FSRS grade suggestions.
 */
export function analyzeBehavior(
  question: PoolQuestion,
  telemetry: QuestionTelemetry,
  isCorrect: boolean,
  predictedTimeMs?: number,
  personalSpeedTau = 0,
  deliveryMode?: RenderedQuestion['deliveryMode'],
  recentFeedbackExposure = false,
  itemRepeat?: number
): BehavioralAnalysis {
  const baseExpectedTimeMs =
    typeof predictedTimeMs === 'number' && Number.isFinite(predictedTimeMs) && predictedTimeMs > 0
      ? clamp(predictedTimeMs, 1000, 300_000)
      : estimateExpectedTimeMs(question);
  // Adjust nominal median time by van der Linden personal speed tau_j (exp(-tau_j))
  const safeTau = clamp(personalSpeedTau, -0.7, 0.7);
  const expectedTimeMs = clamp(baseExpectedTimeMs * Math.exp(-safeTau), 1000, 300_000);

  const rawActiveValid = Number.isFinite(telemetry.activeTimeMs);
  // hasTiming=false (missing/NaN/non-positive active time) means no inference
  // from active time: no guess flag, no struggle, no tau learning, capped
  // confidence (idle-based distraction can still apply). A correct zero-time
  // answer lands mastered_fluent and rates Good (never Easy: the FSRS Easy
  // gate requires ratio > 0).
  const hasTiming = rawActiveValid && telemetry.activeTimeMs > 0;
  const activeTimeMs = hasTiming ? clamp(telemetry.activeTimeMs, 0, 3_600_000) : 0;
  const timeRatio = clamp(activeTimeMs / expectedTimeMs, 0, 10);
  const logTimeZ = computeLogTimeZScore(activeTimeMs, baseExpectedTimeMs, safeTau);

  const tabBlurCount = Math.max(0, Math.floor(telemetry.tabBlurCount) || 0);
  const interrupted = tabBlurCount >= 1;
  const idleMs = clamp(telemetry.idleMs, 0, 3_600_000);
  const hoverCount = Math.max(0, Math.floor(telemetry.hoverCount) || 0);
  const hoverSwitches = Math.max(0, Math.floor(telemetry.hoverSwitches) || 0);
  const uniqueOptionsHovered = clamp(Math.floor(telemetry.uniqueOptionsHovered) || 0, 0, 4);
  const selectionChanges = Math.max(0, Math.floor(telemetry.selectionChanges) || 0);

  // --- Stage A: Outcome-free statistical measurement validity ---
  const measurementWeight = computeMeasurementWeight({
    activeTimeMs: rawActiveValid ? activeTimeMs : Number.NaN,
    hintUsed: telemetry.hintUsed,
    deliveryMode,
    recentFeedbackExposure,
    itemRepeatWeight: itemRepeat,
  });

  // --- Stage B: Pedagogical behavioral classification ---
  // Distraction: prolonged in-tab idle gap with low hover activity.
  // Tab blur pauses activeTimeMs in useQuestionTelemetry and is recorded as
  // `interrupted` rather than automatically imposing a distraction penalty.
  const isTouch = telemetry.inputMode === 'touch';
  const hoverPerMinute = (hoverCount / Math.max(1, activeTimeMs, idleMs)) * 60_000;
  let distractionScore = 0;
  const idleOverrun = idleMs > Math.max(isTouch ? 30_000 : 18_000, expectedTimeMs * (isTouch ? 0.8 : 0.6));
  const lowHoverDuringIdle = isTouch || hoverCount <= 2 || hoverPerMinute < 2.0;
  if (idleOverrun && lowHoverDuringIdle) {
    distractionScore = Math.max(
      distractionScore,
      0.7 + clamp((idleMs - (isTouch ? 30_000 : 18_000)) / 60_000, 0, 0.25)
    );
  } else if (idleOverrun) {
    // Idle gap but student was actively hovering — partial distraction signal
    distractionScore = Math.max(distractionScore, 0.35);
  }
  distractionScore = clamp(distractionScore, 0, 1);

  // --- Rushed guess: near-instant answer with almost no exploration.
  // Recalibrated at the source for the larger expected-time scale, with an
  // asymmetry: CORRECT answers are only guess-flagged below ratio 0.12,
  // incorrect ones below 0.2 (correct answers are better protected).
  const rushThreshold = Math.max(2200, expectedTimeMs * (isCorrect ? 0.12 : 0.2));
  let guessScore = 0;
  const lowHoverOrTouch = isTouch ? activeTimeMs < Math.max(1800, expectedTimeMs * 0.16) : hoverCount <= 2;
  if (hasTiming && activeTimeMs < rushThreshold && lowHoverOrTouch && selectionChanges === 0) {
    guessScore = 0.7 + clamp((rushThreshold - activeTimeMs) / rushThreshold, 0, 0.1) * 0.5;
    guessScore = clamp(guessScore, 0, 1);
  } else if (hasTiming && activeTimeMs < rushThreshold * 1.5 && lowHoverOrTouch && selectionChanges === 0) {
    guessScore = 0.3;
  }
  guessScore = clamp(guessScore, 0, 1);

  // --- Hesitation: repeated selection changes + option hopping.
  let hesitationScore =
    clamp(selectionChanges * 0.28, 0, 0.6) +
    clamp(hoverSwitches * 0.12, 0, 0.36) +
    clamp((uniqueOptionsHovered - 1) * 0.14, 0, 0.42);
  hesitationScore = clamp(hesitationScore, 0, 1);

  // --- Slow deliberation vs struggle. Time ALONE must never produce
  //     struggling_engaged: only slow (ratio >= SLOW_RATIO) + INCORRECT +
  //     real interaction + low distraction can reach it. Slow + correct is
  //     deliberate deep thinking (`slow_deliberate`), not struggle.
  const isSlow = timeRatio >= SLOW_RATIO;
  const hasActiveInteraction = isTouch || hoverSwitches >= 2 || selectionChanges >= 1;
  const struggleScore =
    isSlow && !isCorrect && hasActiveInteraction && distractionScore < 0.5
      ? 0.7 + clamp((timeRatio - SLOW_RATIO) * 0.4, 0, 0.3)
      : 0;

  // --- Pedagogical state classification (priority order) ---
  let state: BehavioralState;
  if (distractionScore >= 0.6) {
    state = 'distracted_away';
  } else if (guessScore >= 0.65) {
    state = 'rushed_guess';
  } else if (struggleScore >= 0.55) {
    state = 'struggling_engaged';
  } else if (isCorrect && isSlow && selectionChanges < 2) {
    // Hovering alone does not block slow_deliberate. Two or more selection
    // changes signal real uncertainty and fall through to hesitant_uncertain.
    state = 'slow_deliberate';
  } else if (hesitationScore >= 0.55 || !isCorrect) {
    // Incorrect answers default to hesitant_uncertain (never mastered_fluent);
    // FSRS rates incorrect = Again regardless of behavior state.
    state = 'hesitant_uncertain';
  } else {
    state = 'mastered_fluent';
  }

  // --- Confidence: dominance of the winning score over the runner-up ---
  const scores = [distractionScore, guessScore, struggleScore, hesitationScore].sort(
    (a, b) => b - a
  );
  const margin = scores[0] - scores[1];
  let confidence =
    state === 'mastered_fluent'
      ? clamp(0.55 + (1 - scores[0]) * 0.4, 0, 1) // clean run = confident fluency
      : state === 'slow_deliberate'
        ? clamp(0.6 + (timeRatio - SLOW_RATIO) * 0.15, 0.6, 0.9)
        : clamp(0.45 + scores[0] * 0.35 + margin * 0.3, 0, 1);
  // No timing data: nothing time-based may be asserted with confidence.
  if (!hasTiming) confidence = Math.min(confidence, 0.5);

  const rteFocusScore = hasTiming ? computeItemRteFocus(guessScore, distractionScore) : 0;
  const srtScore = hasTiming
    ? computeSignedResidualTime(isCorrect, activeTimeMs, expectedTimeMs * 1.5)
    : 0;

  return {
    state,
    confidence,
    expectedTimeMs,
    timeRatio,
    distractionScore,
    struggleScore,
    hesitationScore,
    guessScore,
    measurementWeight,
    interrupted,
    learningWeight: measurementWeight,
    summaryKey: state,
    rteFocusScore,
    // logTimeZ has no consumers (verified 2026-12-24) but stays honest:
    // 0 when no timing data, never a fabricated residual.
    logTimeZ: hasTiming ? logTimeZ : 0,
    srtScore,
  };
}