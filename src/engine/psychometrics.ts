import type {
  AnswerHistoryEntry,
  DifficultyMode,
  DifficultyTier,
  PoolQuestion,
  TopicStats,
  UserProgress,
} from '../types/quiz';
import { getDifficultyTier } from './behaviorTelemetry';
import { FSRS6_WEIGHTS } from './fsrs';

/**
 * Client-side 3PL-IRT Bayesian psychometric core (ELO Drill v2):
 *
 * - Centralized `PSYCHOMETRICS` constants with `a = Math.LN10 / 2`, so the
 *   pointwise 3PL curve is algebraically identical to base-10 Elo
 *   `c + (1 - c) / (1 + 10^((qElo - Elo) / 400))` on latent odds.
 * - Bock & Mislevy (1982): 41-node 3PL-IRT Bayesian EAP quadrature
 * - Lazy in-memory `ItemCurve` cache with optional 3-point Gauss-Hermite
 *   difficulty-uncertainty quadrature (`sigmaB`)
 * - Posterior predictive probability, posterior Mutual Information, edge-mass
 *   diagnostics, and variance-preserving nearest-neighbor idle diffusion
 * - Murphy (1973) / Gneiting & Raftery (2007) calibration metrics
 */

export const PSYCHOMETRICS = {
  ELO_CENTER: 1200,
  ELO_SCALE: 200,

  /** Exact base-10 Elo slope: a * (theta - b) = (ln(10) / 400) * (Elo - qElo). */
  DISCRIMINATION: Math.LN10 / 2,

  /** Structural guessing-floor priors (uncalibrated format assumptions). */
  GUESS_SINGLE: 0.25,
  GUESS_MULTI: 0.1,

  THETA_MIN: -4.0,
  THETA_MAX: 4.0,
  THETA_STEP: 0.2,
  GRID_SIZE: 41,

  /** Neutral starting topic ability prior: N(0, 1.25^2) -> Elo N(1200, 250^2). */
  PRIOR_MEAN: 0,
  PRIOR_SD: 1.25,

  /**
   * Default item-difficulty uncertainty prior SD in theta units (`Elo / 200`)
   * for uncalibrated LLM-authored items (`0.50` theta = `100` Elo SD ≈ `0.576`
   * natural logits at `a = ln(10) / 2`).
   * Tempered 3-point Gauss-Hermite quadrature prevents overconfident EAP
   * updates when LLM-assigned `elo` tags underestimate or noisily rank true
   * human difficulty (Brant et al. 2026 arXiv:2602.06631; Wang et al. 2026
   * arXiv:2607.28634; Hoyl 2026 arXiv:2602.00034). Empirically calibrated
   * items use `sigmaB = 0`.
   */
  LLM_DIFFICULTY_SIGMA_B: 0.5,

  /**
   * Default shared deck-wide practice-to-exam difficulty shift SD in theta
   * units (`Elo / 200`) for uncalibrated LLM-authored decks (`0.50` theta =
   * `100` Elo SD ≈ `0.576` natural logits at `a = ln(10) / 2`).
   * Marginalized via an outermost 3-point Gauss-Hermite quadrature loop in
   * `computeExamReadinessPrediction` so correlated deck-wide bias widens the
   * `/20` prediction interval rather than cancelling across items.
   */
  LLM_DIFFICULTY_SIGMA_SHIFT: 0.5,

  /** Safety upper bound on `sigmaB` / `sigmaShift` in theta units (`Elo / 200`) for 3-point Gauss-Hermite quadrature stability. */
  MAX_DIFFICULTY_SIGMA_B: 2.0,
} as const;

export type ItemCalibrationStatus = 'calibrated' | 'llm_uncalibrated';

/**
 * ELO Drill v2 Step 3 — Regularized Concept Evidence & Separation Constants.
 * Concept offset is an exponentially discounted local Fisher-scoring residual
 * relative to the topic's canonical 3PL ability estimate (not an independent Elo).
 */
export const CONCEPT_EVIDENCE = {
  /** Provisional exponential recency discount per independent concept attempt. */
  DECAY_RHO: 0.85,
  /** Fixed regularization constant lambda (never decayed). */
  REGULARIZATION_LAMBDA: 2.0,
  /** Safety clamp on regularized concept residual offset (theta units). */
  MAX_ABS_OFFSET: 2.5,
  /** Feedback-exposure cooldown (ms): same-concept attempts within 10 minutes of
   *  seeing the solution/explanation are locally dependent, not independent. */
  FEEDBACK_COOLDOWN_MS: 10 * 60_000,
  /** Minimum elapsed separation (ms) for an independent success to qualify as
   *  delayed recovery (`recovered`) or separated retention (`retained`). */
  RECOVERY_SEPARATION_MS: 12 * 60 * 60_000,
} as const;

/**
 * ELO Drill v2 Step 4 — Blueprint-Stratified Exam Predictive PMF Constants.
 */
export const EXAM_PREDICTION = {
  /** Default representative mock exam length (independent concepts). */
  DEFAULT_EXAM_LENGTH: 20,
  /** Prior pseudo-count kappa_D for shrunk unseen-concept incremental retention. */
  RETENTION_PRIOR_STRENGTH: 4,
  /** Provisional stability prior (days) for unseen concepts: FSRS-6 S0(Good). */
  RETENTION_PRIOR_STABILITY_DAYS: FSRS6_WEIGHTS[2],
  /** Minimum valid answers in pool topics before showing measured readiness. */
  MIN_EVIDENCE_ANSWERS: 5,
  /** Minimum seen distinct concepts before showing measured readiness. */
  MIN_EVIDENCE_CONCEPTS: 3,
  /** Minimum seen distinct concepts for a non-empty +days retention projection. */
  MIN_RETENTION_CONCEPTS: 4,
  /** Minimum distinct-concept coverage fraction for a reliable +days projection. */
  MIN_RETENTION_COVERAGE: 0.15,
} as const;

/**
 * ELO Drill v2 — exam difficulty blueprint (scientific review fix, 2026-12-22).
 *
 * The predictive PMF weights each topic's questions by the 25/50/25
 * easy/medium/hard blueprint over DISTINCT concepts instead of the pool's
 * natural tier mix, so the readiness forecast stays invariant to how the
 * question bank happens to be stratified.
 */
export const EXAM_DIFFICULTY_BLUEPRINT: Readonly<Record<DifficultyTier, number>> = {
  easy: 0.25,
  medium: 0.5,
  hard: 0.25,
};

const EXAM_TIERS = ['easy', 'medium', 'hard'] as const;

/**
 * Fractional band shares of an exam quota over DISTINCT concepts per tier.
 * Blueprint-proportional (25/50/25); tiers with no concepts get 0 and their
 * share is redistributed in blueprint proportion; scarce tiers are capped at
 * count/quota and the excess is redistributed. Sums to 1 whenever
 * 0 < quota <= total distinct concepts.
 */
export function computeExamBandWeights(
  conceptCounts: Readonly<Record<DifficultyTier, number>>,
  quota: number
): Record<DifficultyTier, number> {
  const out: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  if (!(quota > 0)) return out;
  let open = EXAM_TIERS.filter((b) => conceptCounts[b] > 0);
  let remaining = 1;
  while (open.length > 0) {
    const denom = open.reduce((s, b) => s + EXAM_DIFFICULTY_BLUEPRINT[b], 0);
    const left = remaining;
    const share = (b: DifficultyTier) => (left * EXAM_DIFFICULTY_BLUEPRINT[b]) / denom;
    const capped = open.filter((b) => share(b) > conceptCounts[b] / quota + 1e-12);
    if (capped.length === 0) {
      for (const b of open) out[b] = share(b);
      break;
    }
    for (const b of capped) {
      out[b] = conceptCounts[b] / quota;
      remaining -= out[b];
    }
    open = open.filter((b) => !capped.includes(b));
  }
  return out;
}

export const EAP_GRID_SIZE = PSYCHOMETRICS.GRID_SIZE;
export const EAP_THETA_MIN = PSYCHOMETRICS.THETA_MIN;
export const EAP_THETA_MAX = PSYCHOMETRICS.THETA_MAX;
export const EAP_THETA_STEP = PSYCHOMETRICS.THETA_STEP;

/** Precomputed 41-node quadrature grid in [-4.0, +4.0]. */
export const EAP_THETA_GRID: readonly number[] = Array.from(
  { length: EAP_GRID_SIZE },
  (_, k) => Number((EAP_THETA_MIN + k * EAP_THETA_STEP).toFixed(2))
);

const ELO_CENTER = PSYCHOMETRICS.ELO_CENTER;
const ELO_SCALE = PSYCHOMETRICS.ELO_SCALE;
const ELO_MIN = Math.round(ELO_CENTER + EAP_THETA_MIN * ELO_SCALE); // 400
const ELO_MAX = Math.round(ELO_CENTER + EAP_THETA_MAX * ELO_SCALE); // 2000

const SQRT3 = Math.sqrt(3);
const MAX_CURVE_CACHE_SIZE = 2048;

/**
 * Shared structural guessing-floor prior across IRT and Elo:
 * 0.25 for 4-option single-select, 0.10 for 2-or-3-correct multi-select.
 */
export function guessingFloor(isMultiSelect: boolean): number {
  return isMultiSelect ? PSYCHOMETRICS.GUESS_MULTI : PSYCHOMETRICS.GUESS_SINGLE;
}

/**
 * Endpoint-safe binary Shannon entropy in nats:
 *   H(p) = -p ln(p) - (1 - p) ln(1 - p), with H(0) = H(1) = 0.
 */
export function binaryEntropy(p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) return 0;
  return -(p * Math.log(p) + (1 - p) * Math.log(1 - p));
}

/**
 * 3PL Fisher Information at pointwise response probability `p`:
 *   I(theta) = a^2 * (p - c)^2 * (1 - p) / (p * (1 - c)^2)
 * Valid only for the pointwise 3PL curve (do not apply blindly to marginalized curves).
 */
export function fisher3plInfo(
  p: number,
  guessing: number = PSYCHOMETRICS.GUESS_SINGLE,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION
): number {
  const c = clamp(guessing, 0, 0.5);
  const a = clamp(discrimination, 0.2, 3.0);
  const x = clamp(p, c, 1 - 1e-12);
  if (x <= c) return 0;
  return (a * a * (x - c) * (x - c) * (1 - x)) / (x * (1 - c) * (1 - c));
}

export interface ConceptEvidenceAccumulator {
  scoreSum: number;
  informationSum: number;
}

/**
 * Pointwise 3PL likelihood gradient g_i and Fisher information I_i for a single
 * independent concept attempt evaluated at the topic ability reference `topicTheta`:
 *   g_i = a * (y_i - p_i) * (p_i - c_i) / (p_i * (1 - c_i))
 *   I_i = a^2 * (p_i - c_i)^2 * (1 - p_i) / (p_i * (1 - c_i)^2)
 */
export function computeConceptScoreAndInfo(
  topicTheta: number,
  itemElo: number,
  isCorrect: boolean,
  isMultiSelect: boolean,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION
): { p: number; score: number; information: number } {
  const c = guessingFloor(isMultiSelect);
  const a = clamp(discrimination, 0.2, 3.0);
  const b = eloToTheta(itemElo);
  const p = irt3plProb(topicTheta, b, a, c);
  if (p <= c || p >= 1) {
    return { p, score: 0, information: 0 };
  }
  const y = isCorrect ? 1 : 0;
  const factor = (p - c) / (p * (1 - c));
  const score = a * (y - p) * factor;
  const information = fisher3plInfo(p, c, a);
  return { p, score, information };
}

/**
 * Exponentially discounted local Fisher-scoring update for a concept's residual:
 *   G' = rho * G + w * g
 *   I' = rho * I + w * I_i
 *
 * Safeguards:
 * - Zero/non-positive weight is an exact no-op (never decays on assisted retries
 *   or invalid attempts).
 * - Regularization lambda is never stored or decayed here.
 */
export function updateConceptEvidence(
  prev: ConceptEvidenceAccumulator,
  score: number,
  information: number,
  weight: number,
  rho: number = CONCEPT_EVIDENCE.DECAY_RHO
): ConceptEvidenceAccumulator {
  const prevG = Number.isFinite(prev.scoreSum) ? prev.scoreSum : 0;
  const prevI =
    Number.isFinite(prev.informationSum) && prev.informationSum > 0
      ? prev.informationSum
      : 0;
  if (!Number.isFinite(weight) || weight <= 0) {
    return { scoreSum: prevG, informationSum: prevI };
  }
  const safeRho = clamp(rho, 0, 1);
  const safeScore = Number.isFinite(score) ? score : 0;
  const safeInfo = Number.isFinite(information) && information > 0 ? information : 0;
  return {
    scoreSum: safeRho * prevG + weight * safeScore,
    informationSum: Math.max(0, safeRho * prevI + weight * safeInfo),
  };
}

/**
 * Regularized concept residual offset delta_hat = G / (lambda + I),
 * clamped to [-MAX_ABS_OFFSET, +MAX_ABS_OFFSET] in theta units.
 * Negative values indicate historical difficulty-adjusted weakness relative to topic ability.
 */
export function computeConceptOffset(
  scoreSum: number,
  informationSum: number,
  lambda: number = CONCEPT_EVIDENCE.REGULARIZATION_LAMBDA
): number {
  const g = Number.isFinite(scoreSum) ? scoreSum : 0;
  const info = Number.isFinite(informationSum) && informationSum > 0 ? informationSum : 0;
  const safeLambda = Number.isFinite(lambda) && lambda > 0 ? lambda : CONCEPT_EVIDENCE.REGULARIZATION_LAMBDA;
  return clamp(
    g / (safeLambda + info),
    -CONCEPT_EVIDENCE.MAX_ABS_OFFSET,
    CONCEPT_EVIDENCE.MAX_ABS_OFFSET
  );
}

/**
 * FSRS-6 incremental retention multiplier over `daysAhead` without study:
 *   D(d) = R(t + d, S) / R(t, S) = (1 + f * d / (S + f * t))^(-w20)
 * Equals 1.0 exactly at daysAhead = 0 and decays monotonically for daysAhead > 0.
 */
export function fsrs6IncrementalDecay(
  elapsedDays: number,
  daysAhead: number,
  stability: number,
  decayParam: number = FSRS6_WEIGHTS[20]
): number {
  const d = Math.max(0, Number.isFinite(daysAhead) ? daysAhead : 0);
  if (d === 0) return 1;
  const t = Math.max(0, Number.isFinite(elapsedDays) ? elapsedDays : 0);
  const s = Math.max(0.1, Number.isFinite(stability) ? stability : 0.1);
  const w20 = clamp(decayParam, 0.05, 0.9);
  const factor = Math.pow(0.9, -1 / w20) - 1;
  const mult = Math.exp(-w20 * Math.log1p((factor * d) / (s + factor * t)));
  return Number.isFinite(mult) ? clamp(mult, 0.01, 1) : 0.01;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

/**
 * Convert an Elo-scale value (integer or fractional, including out-of-range
 * imported item difficulties) to the latent theta scale: (elo - 1200) / 200.
 */
export function eloToTheta(elo: number): number {
  const safe = Number.isFinite(elo) ? elo : ELO_CENTER;
  return (safe - ELO_CENTER) / ELO_SCALE;
}

/**
 * Convert a latent ability theta on the quadrature grid [-4, +4] to the
 * displayed Elo scale [400, 2000].
 */
export function thetaToElo(theta: number): number {
  const safe = Number.isFinite(theta) ? theta : 0;
  return Math.round(clamp(ELO_CENTER + safe * ELO_SCALE, ELO_MIN, ELO_MAX));
}

/**
 * Normalize a log-posterior vector with log-sum-exp so exp(logPost) sums to 1.
 */
function normalizeLogPosterior(raw: number[]): number[] {
  let maxVal = -Infinity;
  for (let k = 0; k < raw.length; k++) {
    if (Number.isFinite(raw[k]) && raw[k] > maxVal) maxVal = raw[k];
  }
  if (!Number.isFinite(maxVal)) {
    return createEapPriorLogPost();
  }
  let sumExp = 0;
  for (let k = 0; k < raw.length; k++) {
    sumExp += Math.exp(clamp(raw[k] - maxVal, -60, 0));
  }
  const logZ = maxVal + Math.log(Math.max(sumExp, 1e-30));
  return raw.map((v) => clamp(v - logZ, -60, 0));
}

/**
 * Validate that a persisted or caller-supplied log-posterior has the exact
 * grid shape and strictly finite numeric entries (rejects NaN, null, sparse arrays).
 */
export function isValidLogPosterior(logPost: unknown): logPost is number[] {
  if (!Array.isArray(logPost) || logPost.length !== EAP_GRID_SIZE) return false;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    const v = logPost[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  }
  return true;
}

/**
 * Convert a log-posterior (or neutral prior if invalid/corrupted) into a
 * normalized Float64Array summing to 1. Call once per topic per selection pass
 * and reuse across candidates via `evaluateItemCurve`.
 */
export function logPostToProbs(logPost: number[] | undefined): Float64Array {
  const lp = isValidLogPosterior(logPost) ? logPost : createEapPriorLogPost();
  const probs = new Float64Array(EAP_GRID_SIZE);
  let sumP = 0;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    const p = Math.exp(clamp(lp[k], -60, 0));
    probs[k] = p;
    sumP += p;
  }
  const invSum = sumP > 0 ? 1 / sumP : 1 / EAP_GRID_SIZE;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    probs[k] *= invSum;
  }
  return probs;
}

/**
 * Neutral Gaussian prior over the 41 quadrature nodes (log-probabilities).
 * Defaults to N(0, 1.25^2), i.e. Elo N(1200, 250^2) before grid truncation.
 */
export function createEapPriorLogPost(
  priorMeanTheta: number = PSYCHOMETRICS.PRIOR_MEAN,
  priorSd: number = PSYCHOMETRICS.PRIOR_SD
): number[] {
  const mean = Number.isFinite(priorMeanTheta) ? priorMeanTheta : PSYCHOMETRICS.PRIOR_MEAN;
  const sd = Math.max(0.25, Number.isFinite(priorSd) ? priorSd : PSYCHOMETRICS.PRIOR_SD);
  const raw = EAP_THETA_GRID.map((th) => -0.5 * Math.pow((th - mean) / sd, 2));
  return normalizeLogPosterior(raw);
}

function stableSigmoid(z: number): number {
  const clamped = clamp(z, -35, 35);
  if (clamped >= 0) return 1 / (1 + Math.exp(-clamped));
  const e = Math.exp(clamped);
  return e / (1 + e);
}

/**
 * Convert an item-difficulty standard deviation on the Elo scale (e.g. 100 Elo)
 * to latent theta units `sigmaB = eloSd / ELO_SCALE` (`Elo / 200`), clamped to
 * `[0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B]`. Non-finite or non-positive values map to `0`.
 */
export function eloSdToSigmaB(eloSd: number): number {
  if (!Number.isFinite(eloSd) || eloSd <= 0) return 0;
  return clamp(eloSd / ELO_SCALE, 0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B);
}

/**
 * Resolve the difficulty-uncertainty parameter `sigmaB` in theta units (`Elo / 200`):
 * - When a finite `explicitSigmaB` is provided (including `0`), it takes precedence
 *   and is clamped to `[0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B]`.
 * - Otherwise `'llm_uncalibrated'` maps to `PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B`
 *   (`0.50` theta = `100` Elo SD ≈ `0.576` natural logits).
 * - `'calibrated'` (the canonical pointwise 3PL baseline) maps to `0`.
 */
export function resolveItemSigmaB(
  calibration: ItemCalibrationStatus = 'calibrated',
  explicitSigmaB?: number
): number {
  if (typeof explicitSigmaB === 'number' && Number.isFinite(explicitSigmaB)) {
    return clamp(explicitSigmaB, 0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B);
  }
  return calibration === 'llm_uncalibrated' ? PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B : 0;
}

/**
 * 3-Parameter Logistic (3PL-IRT) pointwise probability of a correct response:
 *   P(X = 1 | theta) = c + (1 - c) / (1 + exp(-a * (theta - b)))
 * With default a = Math.LN10 / 2, equals c + (1 - c) / (1 + 10^((qElo - Elo) / 400)).
 */
export function irt3plProb(
  theta: number,
  difficultyTheta: number,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION,
  guessing: number = PSYCHOMETRICS.GUESS_SINGLE
): number {
  const c = clamp(guessing, 0, 0.5);
  const a = clamp(discrimination, 0.2, 3.0);
  const th = Number.isFinite(theta) ? theta : 0;
  const b = Number.isFinite(difficultyTheta) ? difficultyTheta : 0;
  const p = c + (1 - c) * stableSigmoid(a * (th - b));
  return clamp(p, 1e-12, 1 - 1e-12);
}

/**
 * 3PL-IRT probability marginalized over Gaussian item-difficulty uncertainty
 * `b ~ N(b0, sigmaB^2)` via 3-point probabilists' Gauss-Hermite quadrature
 * (nodes `b0 ± sqrt(3) * sigmaB`, weights `1/6, 2/3, 1/6`).
 * Reduces identically to `irt3plProb` when `sigmaB <= 0`.
 */
export function marginalized3plProb(
  theta: number,
  difficultyTheta: number,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION,
  guessing: number = PSYCHOMETRICS.GUESS_SINGLE,
  sigmaB = 0
): number {
  const sb =
    Number.isFinite(sigmaB) && sigmaB > 0
      ? clamp(sigmaB, 0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B)
      : 0;
  if (sb <= 0) {
    return irt3plProb(theta, difficultyTheta, discrimination, guessing);
  }
  const c = clamp(guessing, 0, 0.5);
  const a = clamp(discrimination, 0.2, 3.0);
  const th = Number.isFinite(theta) ? theta : 0;
  const b0 = Number.isFinite(difficultyTheta) ? difficultyTheta : 0;
  const offset = SQRT3 * sb;
  const pk =
    (irt3plProb(th, b0 - offset, a, c) +
      4 * irt3plProb(th, b0, a, c) +
      irt3plProb(th, b0 + offset, a, c)) /
    6;
  return clamp(pk, 1e-12, 1 - 1e-12);
}

/**
 * Exact Bernoulli Fisher Information `I(theta) = (dP/dtheta)^2 / (P * (1 - P))`
 * for the 3-point Gauss-Hermite marginalized 3PL curve (`sigmaB >= 0`).
 * Reduces algebraically to `fisher3plInfo` when `sigmaB <= 0`.
 */
export function marginalized3plFisherInfo(
  theta: number,
  difficultyTheta: number,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION,
  guessing: number = PSYCHOMETRICS.GUESS_SINGLE,
  sigmaB = 0
): number {
  const c = clamp(guessing, 0, 0.5);
  const a = clamp(discrimination, 0.2, 3.0);
  const th = Number.isFinite(theta) ? theta : 0;
  const b0 = Number.isFinite(difficultyTheta) ? difficultyTheta : 0;
  const sb =
    Number.isFinite(sigmaB) && sigmaB > 0
      ? clamp(sigmaB, 0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B)
      : 0;

  if (sb <= 0) {
    return fisher3plInfo(irt3plProb(th, b0, a, c), c, a);
  }

  const inv1mC = 1 / (1 - c);
  const offset = SQRT3 * sb;
  const pMinus = irt3plProb(th, b0 - offset, a, c);
  const p0 = irt3plProb(th, b0, a, c);
  const pPlus = irt3plProb(th, b0 + offset, a, c);

  const dMinus = a * Math.max(0, pMinus - c) * (1 - pMinus) * inv1mC;
  const d0 = a * Math.max(0, p0 - c) * (1 - p0) * inv1mC;
  const dPlus = a * Math.max(0, pPlus - c) * (1 - pPlus) * inv1mC;

  const pMarg = clamp((pMinus + 4 * p0 + pPlus) / 6, 1e-12, 1 - 1e-12);
  const dMarg = (dMinus + 4 * d0 + dPlus) / 6;
  const info = (dMarg * dMarg) / (pMarg * (1 - pMarg));
  return Number.isFinite(info) && info > 0 ? info : 0;
}

/** Precomputed 41-node response curve for a static item configuration. */
export interface ItemCurve {
  readonly p: Float64Array;
  readonly logP: Float64Array;
  readonly log1mP: Float64Array;
  readonly entropy: Float64Array;
}

const itemCurveCache = new Map<string, ItemCurve>();

/** Clear the in-memory lazy item curve cache (for tests or parameter changes). */
export function clearItemCurveCache(): void {
  itemCurveCache.clear();
}

/**
 * Retrieve (or lazily compute and memoize) the 41-node response curve for
 * explicit `(itemElo, guessing, discrimination, sigmaB)`.
 *
 * When `sigmaB > 0`, approximates item difficulty uncertainty b ~ N(b0, sigmaB^2)
 * via a 3-point Gauss-Hermite quadrature approximation (nodes b0 ± sqrt(3)*sigmaB,
 * weights 1/6, 2/3, 1/6).
 */
export function getItemCurveByParams(
  itemElo: number,
  guessing: number = PSYCHOMETRICS.GUESS_SINGLE,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION,
  sigmaB = 0
): ItemCurve {
  const safeElo = Number.isFinite(itemElo) ? itemElo : ELO_CENTER;
  const c = clamp(guessing, 0, 0.5);
  const a = clamp(discrimination, 0.2, 3.0);
  const sb =
    Number.isFinite(sigmaB) && sigmaB > 0
      ? clamp(sigmaB, 0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B)
      : 0;
  const key = `${safeElo}:${c}:${a}:${sb}`;

  const cached = itemCurveCache.get(key);
  if (cached) return cached;

  if (itemCurveCache.size >= MAX_CURVE_CACHE_SIZE) {
    itemCurveCache.clear();
  }

  const b0 = eloToTheta(safeElo);
  const p = new Float64Array(EAP_GRID_SIZE);
  const logP = new Float64Array(EAP_GRID_SIZE);
  const log1mP = new Float64Array(EAP_GRID_SIZE);
  const entropy = new Float64Array(EAP_GRID_SIZE);

  if (sb > 0) {
    const offset = SQRT3 * sb;
    const bMinus = b0 - offset;
    const bPlus = b0 + offset;
    for (let k = 0; k < EAP_GRID_SIZE; k++) {
      const th = EAP_THETA_GRID[k];
      const pk = clamp(
        (irt3plProb(th, bMinus, a, c) +
          4 * irt3plProb(th, b0, a, c) +
          irt3plProb(th, bPlus, a, c)) /
          6,
        1e-12,
        1 - 1e-12
      );
      p[k] = pk;
      logP[k] = Math.log(pk);
      log1mP[k] = Math.log(1 - pk);
      entropy[k] = binaryEntropy(pk);
    }
  } else {
    for (let k = 0; k < EAP_GRID_SIZE; k++) {
      const pk = irt3plProb(EAP_THETA_GRID[k], b0, a, c);
      p[k] = pk;
      logP[k] = Math.log(pk);
      log1mP[k] = Math.log(1 - pk);
      entropy[k] = binaryEntropy(pk);
    }
  }

  const curve: ItemCurve = { p, logP, log1mP, entropy };
  itemCurveCache.set(key, curve);
  return curve;
}

/**
 * Convenience wrapper for the lazy item curve cache keyed by `(itemElo, isMultiSelect)`.
 */
export function getItemCurve(
  itemElo: number,
  isMultiSelect = false,
  sigmaB = 0,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION
): ItemCurve {
  return getItemCurveByParams(itemElo, guessingFloor(isMultiSelect), discrimination, sigmaB);
}

/**
 * Evaluate both posterior predictive probability and Shannon Mutual Information
 * in a single 41-node loop using a pre-normalized topic probability vector and
 * cached `ItemCurve`.
 * No per-candidate posterior-array allocations or exponential evaluations on cache hits.
 */
export function evaluateItemCurve(
  probs: Float64Array,
  curve: ItemCurve
): { meanP: number; mutualInformation: number } {
  let meanP = 0;
  let meanH = 0;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    const w = probs[k];
    meanP += w * curve.p[k];
    meanH += w * curve.entropy[k];
  }
  const clampedP = clamp(meanP, 1e-12, 1 - 1e-12);
  const mi = binaryEntropy(clampedP) - meanH;
  return {
    meanP: clampedP,
    mutualInformation: Number.isFinite(mi) ? Math.max(0, mi) : 0,
  };
}

/**
 * Posterior predictive probability of a correct response integrated over the
 * full 41-node ability posterior:
 *   p_bar_i = sum_k pi_k * P_i(theta_k)
 */
export function posteriorPredictiveProb(
  logPost: number[] | undefined,
  itemElo: number,
  isMultiSelect = false,
  sigmaB = 0,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION
): number {
  const probs = logPostToProbs(logPost);
  const curve = getItemCurve(itemElo, isMultiSelect, sigmaB, discrimination);
  return evaluateItemCurve(probs, curve).meanP;
}

/**
 * Expected reduction in posterior entropy (Shannon Mutual Information, in nats):
 *   MI_i = H(sum_k pi_k P_ik) - sum_k pi_k H(P_ik)
 * Accounts for the full posterior, guessing floors, and optional difficulty
 * uncertainty without requiring an integration window or point plug-in.
 */
export function computeMutualInformation(
  logPost: number[] | undefined,
  itemElo: number,
  isMultiSelect = false,
  sigmaB = 0,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION
): number {
  const probs = logPostToProbs(logPost);
  const curve = getItemCurve(itemElo, isMultiSelect, sigmaB, discrimination);
  return evaluateItemCurve(probs, curve).mutualInformation;
}

/**
 * Boundary pile-up diagnostic: total posterior mass on the two outermost nodes
 * at each end of the grid (pi_0 + pi_1 + pi_39 + pi_40). Values >= 0.05 warn
 * that the item bank is too easy or too hard to measure ability precisely.
 */
export function computeEdgeMass(logPost: number[] | undefined): number {
  const probs = logPostToProbs(logPost);
  const last = EAP_GRID_SIZE - 1;
  return clamp(probs[0] + probs[1] + probs[last - 1] + probs[last], 0, 1);
}

/**
 * Generalized Bayesian online update on the 41-node 3PL-IRT log-posterior
 * (exact unit-weight Bayesian update when `effortWeight = 1`; fractional
 * weights implement power-likelihood updating). When `effortWeight = 0`
 * (e.g. immediate feedback-assisted retry or spam), returns `base` unchanged.
 */
export function updateEapPosterior(
  prevLogPost: number[] | undefined,
  itemElo: number,
  isCorrect: boolean,
  effortWeight = 1.0,
  guessing: number = PSYCHOMETRICS.GUESS_SINGLE,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION,
  sigmaB = 0
): number[] {
  const base = isValidLogPosterior(prevLogPost) ? prevLogPost : createEapPriorLogPost();
  const w = clamp(effortWeight, 0, 1);
  if (w === 0) return base;

  const curve = getItemCurveByParams(itemElo, guessing, discrimination, sigmaB);
  const llVec = isCorrect ? curve.logP : curve.log1mP;

  const next = new Array<number>(EAP_GRID_SIZE);
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    next[k] = base[k] + w * llVec[k];
  }
  return normalizeLogPosterior(next);
}

/**
 * Variance-preserving discrete heat-equation diffusion across idle days.
 * Uses multi-step nearest-neighbor diffusion with reflecting boundaries so
 * small intervals (even < 1 day) inject the exact target interior variance
 * sigma^2 = min((volatility * sqrt(days))^2, 1.2^2) without grid under-resolution.
 */
export function diffuseEapPosterior(
  logPost: number[],
  daysElapsed: number,
  volatilityPerSqrtDay = 0.08
): number[] {
  if (!isValidLogPosterior(logPost)) {
    return createEapPriorLogPost();
  }
  const days = Math.max(0, Number.isFinite(daysElapsed) ? daysElapsed : 0);
  if (days <= 0) return logPost;

  const vol = Math.max(0, Number.isFinite(volatilityPerSqrtDay) ? volatilityPerSqrtDay : 0.08);
  const variance = Math.min(vol * vol * days, 1.2 * 1.2);
  if (variance <= 1e-12) return logPost;

  const h = EAP_THETA_STEP;
  const steps = Math.max(1, Math.ceil(variance / (0.5 * h * h)));
  const lambda = variance / (2 * h * h * steps);

  let curr = new Float64Array(EAP_GRID_SIZE);
  let sumP = 0;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    const p = Math.exp(clamp(logPost[k], -60, 0));
    curr[k] = p;
    sumP += p;
  }
  const invSum = sumP > 0 ? 1 / sumP : 1 / EAP_GRID_SIZE;
  for (let k = 0; k < EAP_GRID_SIZE; k++) curr[k] *= invSum;

  let next = new Float64Array(EAP_GRID_SIZE);
  const last = EAP_GRID_SIZE - 1;
  for (let s = 0; s < steps; s++) {
    next[0] = (1 - lambda) * curr[0] + lambda * curr[1];
    for (let k = 1; k < last; k++) {
      next[k] = lambda * curr[k - 1] + (1 - 2 * lambda) * curr[k] + lambda * curr[k + 1];
    }
    next[last] = (1 - lambda) * curr[last] + lambda * curr[last - 1];
    const tmp = curr;
    curr = next;
    next = tmp;
  }

  const diffused = new Array<number>(EAP_GRID_SIZE);
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    diffused[k] = Math.log(Math.max(curr[k], 1e-30));
  }
  return normalizeLogPosterior(diffused);
}

/**
 * Retrieve a topic's valid 41-node EAP log-posterior, or build a neutral/Elo-centered
 * prior when no valid posterior is stored yet. Pure & non-mutating.
 */
export function getTopicLogPost(topicStat: TopicStats | undefined): number[] {
  if (isValidLogPosterior(topicStat?.eapLogPost)) {
    return topicStat.eapLogPost;
  }
  if (topicStat && typeof topicStat.elo === 'number' && Number.isFinite(topicStat.elo)) {
    return createEapPriorLogPost(eloToTheta(topicStat.elo), PSYCHOMETRICS.PRIOR_SD);
  }
  return createEapPriorLogPost();
}

/**
 * Retrieve a topic's diffusion anchor timestamp (ms), falling back to legacy
 * `lastAnsweredTimestamp`, or 0 if no prior observation timestamp exists.
 */
export function getTopicDiffusionAnchorMs(topicStat: TopicStats | undefined): number {
  if (!topicStat) return 0;
  if (
    typeof topicStat.lastDiffusionAt === 'number' &&
    Number.isFinite(topicStat.lastDiffusionAt) &&
    topicStat.lastDiffusionAt > 0
  ) {
    return topicStat.lastDiffusionAt;
  }
  if (
    typeof topicStat.lastAnsweredTimestamp === 'number' &&
    Number.isFinite(topicStat.lastAnsweredTimestamp) &&
    topicStat.lastAnsweredTimestamp > 0
  ) {
    return topicStat.lastAnsweredTimestamp;
  }
  return 0;
}

/**
 * Pure, non-mutating helper returning a topic's 41-node EAP log-posterior
 * time-adjusted (diffused) to `nowMs`. Shared across question selection, frozen
 * predictions, submission updates, and exam readiness forecasting.
 */
export function getTopicPosteriorAt(
  topicStat: TopicStats | undefined,
  nowMs: number
): number[] {
  const base = getTopicLogPost(topicStat);
  const anchorMs = getTopicDiffusionAnchorMs(topicStat);
  if (anchorMs <= 0 || !Number.isFinite(nowMs) || nowMs <= anchorMs) {
    return base;
  }
  const elapsedDays = (nowMs - anchorMs) / 86_400_000;
  return elapsedDays > 0 ? diffuseEapPosterior(base, elapsedDays) : base;
}

export interface EapSummary {
  theta: number;
  se: number;
  elo: number;
  eloSe: number;
  ci95LowElo: number;
  ci95HighElo: number;
}

/**
 * Compute exact posterior mean, standard error, and 95% credible interval from
 * the 41-node EAP log-posterior.
 */
export function summarizeEapPosterior(logPost: number[] | undefined): EapSummary {
  const probs = logPostToProbs(logPost);
  let mean = 0;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    mean += probs[k] * EAP_THETA_GRID[k];
  }

  let variance = 0;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    const d = EAP_THETA_GRID[k] - mean;
    variance += probs[k] * d * d;
  }
  const se = Math.sqrt(Math.max(variance, 1e-6));
  const elo = thetaToElo(mean);
  const eloSe = Math.round(se * ELO_SCALE);
  return {
    theta: mean,
    se,
    elo,
    eloSe,
    ci95LowElo: Math.max(ELO_MIN, Math.round(elo - 1.96 * eloSe)),
    ci95HighElo: Math.min(ELO_MAX, Math.round(elo + 1.96 * eloSe)),
  };
}

/**
 * Chang & Ying (1996) Global Kullback-Leibler (KL) Information integrated over
 * the current EAP posterior:
 *   KL_i(theta_hat) = sum_k pi(theta_k) * D_KL(P_i(theta_hat) || P_i(theta_k))
 * Retained for compatibility; prefer `computeMutualInformation` for new selection code.
 */
export function computeKlInformation(
  logPost: number[] | undefined,
  itemElo: number,
  guessing: number = PSYCHOMETRICS.GUESS_SINGLE,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION,
  sigmaB = 0
): number {
  const probs = logPostToProbs(logPost);
  const { theta: thetaHat } = summarizeEapPosterior(logPost);
  const b = eloToTheta(itemElo);
  const sb =
    Number.isFinite(sigmaB) && sigmaB > 0
      ? clamp(sigmaB, 0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B)
      : 0;
  const pHat = marginalized3plProb(thetaHat, b, discrimination, guessing, sb);
  const curve = getItemCurveByParams(itemElo, guessing, discrimination, sb);

  let kl = 0;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    const weight = probs[k];
    if (weight < 1e-9) continue;
    const pk = curve.p[k];
    kl +=
      weight *
      (pHat * Math.log(pHat / pk) + (1 - pHat) * Math.log((1 - pHat) / (1 - pk)));
  }
  return Number.isFinite(kl) ? Math.max(0, kl) : 0;
}

/**
 * Discrete `(1 - alpha)` equal-tailed credible interval node bounds `[lowIdx, highIdx]`
 * on the 41-node EAP quadrature grid (`alpha = 0.05` -> 95% credible interval,
 * 2.5th to 97.5th CDF percentiles).
 */
export function posteriorCredibleIntervalIndices(
  probs: Float64Array,
  alpha = 0.05
): { lowIdx: number; highIdx: number } {
  const safeAlpha = Number.isFinite(alpha) ? clamp(alpha, 1e-6, 0.99) : 0.05;
  const lowerTarget = safeAlpha / 2;
  const upperTarget = 1 - safeAlpha / 2;

  let cdf = 0;
  let lowIdx = -1;
  let highIdx = EAP_GRID_SIZE - 1;
  for (let k = 0; k < EAP_GRID_SIZE; k++) {
    cdf += probs[k];
    if (lowIdx === -1 && cdf >= lowerTarget - 1e-12) {
      lowIdx = k;
    }
    if (cdf >= upperTarget - 1e-12) {
      highIdx = k;
      break;
    }
  }
  if (lowIdx === -1) lowIdx = 0;
  if (highIdx < lowIdx) highIdx = lowIdx;
  return { lowIdx, highIdx };
}

/**
 * Chen (2025, Behavior Research Methods, 57:13428) MaxiMin Information (MMI)
 * CAT item-selection criterion over the student's `(1 - alpha)` credible interval:
 *   MMI_i = min_{theta in CI_{1-alpha}} I_i(theta)
 *
 * When posterior uncertainty is wide (early in a session), MMI favors items
 * that retain solid Fisher information across the entire credible interval; as
 * the posterior narrows, MMI smoothly converges to Maximum Fisher Information
 * (MFI) at `theta_hat`. Supports both pointwise (`sigmaB = 0`) and marginalized
 * (`sigmaB > 0`) 3PL item curves.
 */
export function computeMaxiMinInformation(
  logPost: number[] | undefined,
  itemElo: number,
  isMultiSelect = false,
  sigmaB = 0,
  discrimination: number = PSYCHOMETRICS.DISCRIMINATION,
  alpha = 0.05
): number {
  const probs = logPostToProbs(logPost);
  const { lowIdx, highIdx } = posteriorCredibleIntervalIndices(probs, alpha);
  const c = guessingFloor(isMultiSelect);
  const a = clamp(discrimination, 0.2, 3.0);
  const b0 = eloToTheta(itemElo);
  const sb =
    Number.isFinite(sigmaB) && sigmaB > 0
      ? clamp(sigmaB, 0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B)
      : 0;

  let minInfo = Infinity;
  if (sb <= 0) {
    const curve = getItemCurveByParams(itemElo, c, a, 0);
    for (let k = lowIdx; k <= highIdx; k++) {
      const info = fisher3plInfo(curve.p[k], c, a);
      if (info < minInfo) minInfo = info;
    }
  } else {
    for (let k = lowIdx; k <= highIdx; k++) {
      const info = marginalized3plFisherInfo(EAP_THETA_GRID[k], b0, a, c, sb);
      if (info < minInfo) minInfo = info;
    }
  }
  return Number.isFinite(minInfo) && minInfo > 0 ? minInfo : 0;
}

/**
 * Wilson et al. (2019, Nature Communications) — The 85% Rule for Optimal Learning,
 * adjusted for a 4-option MCQ guessing floor c:
 *   P_obs = c + (1 - c) * P_latent
 */
export function optimalLearningTargetProb(
  mode: DifficultyMode,
  guessing = 0.25
): number {
  const c = clamp(guessing, 0, 0.5);
  const latentTarget =
    mode === 'easy'
      ? 0.9
      : mode === 'medium'
        ? 0.78
        : mode === 'hard'
          ? 0.55
          : 0.85; // Wilson et al. (2019) optimal ~85% latent mastery
  return clamp(c + (1 - c) * latentTarget, c + 0.05, 0.96);
}

// ============================================================================
// Step 4 (v2): Blueprint Quota Apportionment & Exact Exam Predictive PMF
// ============================================================================

export interface ExamQuotaOptions {
  /** Optional explicit blueprint topic weights (positive numbers; defaults to equal across eligible topics, never raw twin count). */
  weights?: Record<string, number>;
  /** Optional deterministic rotation offset for breaking remainder ties across exams. */
  tieBreakOffset?: number;
  /** Optional historical topic exposure counts across completed exams (underrepresented topics win ties first). */
  priorExposureCounts?: Record<string, number>;
}

export interface ExamQuotaAllocation {
  quotas: Record<string, number>;
  actualN: number;
  targetN: number;
  totalDistinctConcepts: number;
  isShortened: boolean;
  /** Effective normalized topic weights (quotas[t] / actualN when actualN > 0, else 0). */
  effectiveWeights: Record<string, number>;
}

/**
 * Capacity-constrained largest-remainder apportionment for stratified mock exams.
 *
 * Guarantees:
 * - Every topic satisfies 0 <= quotas[t] <= conceptCounts[t] (at most 1 item per distinct concept).
 * - Sum of quotas equals actualN = min(targetN, eligible distinct concept capacity).
 * - Handles > targetN topics cleanly without forcing a minimum of 1 for every topic.
 * - Shortens actualN gracefully when total distinct concepts < targetN.
 * - Uses equal topic weights by default (or explicit blueprint weights), never raw twin counts.
 * - Breaks remainder ties by ascending historical exposure count, then rotating index order.
 */
export function allocateExamQuotas(
  topics: readonly string[],
  conceptCounts: Record<string, number>,
  targetN: number = EXAM_PREDICTION.DEFAULT_EXAM_LENGTH,
  options?: ExamQuotaOptions
): ExamQuotaAllocation {
  const uniqueTopics: string[] = [];
  const seenTopicSet = new Set<string>();
  for (const t of topics) {
    if (!seenTopicSet.has(t)) {
      seenTopicSet.add(t);
      uniqueTopics.push(t);
    }
  }

  const safeTargetN = Math.max(
    0,
    Math.floor(Number.isFinite(targetN) ? targetN : EXAM_PREDICTION.DEFAULT_EXAM_LENGTH)
  );
  const quotas: Record<string, number> = {};
  const effectiveWeights: Record<string, number> = {};
  const capMap = new Map<string, number>();
  let totalDistinctConcepts = 0;

  for (const t of uniqueTopics) {
    const rawCap = conceptCounts[t];
    const cap =
      typeof rawCap === 'number' && Number.isFinite(rawCap) ? Math.max(0, Math.floor(rawCap)) : 0;
    capMap.set(t, cap);
    totalDistinctConcepts += cap;
    quotas[t] = 0;
    effectiveWeights[t] = 0;
  }

  const weightMap = new Map<string, number>();
  let customWeightSum = 0;
  if (options?.weights) {
    for (const t of uniqueTopics) {
      if ((capMap.get(t) ?? 0) <= 0) continue;
      const w = options.weights[t];
      if (typeof w === 'number' && Number.isFinite(w) && w > 0) {
        weightMap.set(t, w);
        customWeightSum += w;
      }
    }
  }
  if (customWeightSum <= 0) {
    weightMap.clear();
    for (const t of uniqueTopics) {
      if ((capMap.get(t) ?? 0) > 0) {
        weightMap.set(t, 1);
      }
    }
  }

  const eligible = uniqueTopics.filter(
    (t) => (capMap.get(t) ?? 0) > 0 && (weightMap.get(t) ?? 0) > 0
  );
  let eligibleCapacity = 0;
  for (const t of eligible) eligibleCapacity += capMap.get(t) ?? 0;

  const actualN = Math.min(safeTargetN, eligibleCapacity);
  const isShortened = actualN < safeTargetN;

  if (actualN === 0 || eligible.length === 0) {
    return {
      quotas,
      actualN: 0,
      targetN: safeTargetN,
      totalDistinctConcepts,
      isShortened,
      effectiveWeights,
    };
  }

  // Iterative water-filling: lock any topic whose ideal quota reaches its concept capacity,
  // then apportion the remaining seats via largest remainders among strictly unsaturated topics.
  let active = [...eligible];
  let remainingN = actualN;
  const indexMap = new Map<string, number>();
  uniqueTopics.forEach((t, idx) => indexMap.set(t, idx));

  while (remainingN > 0 && active.length > 0) {
    let weightSum = 0;
    for (const t of active) weightSum += weightMap.get(t) ?? 0;

    const ideals = new Map<string, number>();
    const saturated: string[] = [];
    for (const t of active) {
      const rawIdeal = (remainingN * (weightMap.get(t) ?? 0)) / weightSum;
      const snapped =
        Math.abs(rawIdeal - Math.round(rawIdeal)) < 1e-12 ? Math.round(rawIdeal) : rawIdeal;
      ideals.set(t, snapped);
      if (snapped >= (capMap.get(t) ?? 0)) {
        saturated.push(t);
      }
    }

    if (saturated.length > 0) {
      const satSet = new Set(saturated);
      for (const t of saturated) {
        const cap = capMap.get(t) ?? 0;
        quotas[t] = cap;
        remainingN -= cap;
      }
      active = active.filter((t) => !satSet.has(t));
      continue;
    }

    let assigned = 0;
    const remainders = new Map<string, number>();
    for (const t of active) {
      const ideal = ideals.get(t) ?? 0;
      const fl = Math.floor(ideal);
      quotas[t] = fl;
      assigned += fl;
      remainders.set(t, ideal - fl);
    }

    const leftover = remainingN - assigned;
    if (leftover > 0) {
      const m = uniqueTopics.length;
      const rawOffset =
        typeof options?.tieBreakOffset === 'number' && Number.isFinite(options.tieBreakOffset)
          ? Math.trunc(options.tieBreakOffset)
          : 0;
      const normOffset = m > 0 ? ((rawOffset % m) + m) % m : 0;

      const ranked = [...active].sort((a, b) => {
        const ra = remainders.get(a) ?? 0;
        const rb = remainders.get(b) ?? 0;
        if (Math.abs(rb - ra) > 1e-12) return rb - ra;

        const rawExpA = options?.priorExposureCounts?.[a];
        const rawExpB = options?.priorExposureCounts?.[b];
        const expA = typeof rawExpA === 'number' && Number.isFinite(rawExpA) ? rawExpA : 0;
        const expB = typeof rawExpB === 'number' && Number.isFinite(rawExpB) ? rawExpB : 0;
        if (expA !== expB) return expA - expB;

        const rotA = ((indexMap.get(a) ?? 0) - normOffset + m) % m;
        const rotB = ((indexMap.get(b) ?? 0) - normOffset + m) % m;
        return rotA - rotB;
      });

      for (let i = 0; i < leftover && i < ranked.length; i++) {
        quotas[ranked[i]] += 1;
      }
    }
    remainingN = 0;
  }

  for (const t of uniqueTopics) {
    effectiveWeights[t] = quotas[t] / actualN;
  }

  return {
    quotas,
    actualN,
    targetN: safeTargetN,
    totalDistinctConcepts,
    isShortened,
    effectiveWeights,
  };
}

const LOG_FACTORIAL_CACHE: number[] = [0, 0];

function logFactorial(n: number): number {
  if (n <= 1) return 0;
  while (LOG_FACTORIAL_CACHE.length <= n) {
    const k = LOG_FACTORIAL_CACHE.length;
    LOG_FACTORIAL_CACHE.push(LOG_FACTORIAL_CACHE[k - 1] + Math.log(k));
  }
  return LOG_FACTORIAL_CACHE[n];
}

/**
 * Exact discrete Binomial(n, p) probability mass function over x in {0, ..., n}.
 * Safe across boundary probabilities p = 0 and p = 1 as well as arbitrary n >= 0.
 */
export function binomialPmf(n: number, p: number): Float64Array {
  const safeN = Math.max(0, Math.floor(Number.isFinite(n) ? n : 0));
  const out = new Float64Array(safeN + 1);
  if (safeN === 0) {
    out[0] = 1;
    return out;
  }
  const q = clamp(p, 0, 1);
  if (q <= 0) {
    out[0] = 1;
    return out;
  }
  if (q >= 1) {
    out[safeN] = 1;
    return out;
  }

  const logN = logFactorial(safeN);
  const logQ = Math.log(q);
  const log1mQ = Math.log1p(-q);
  let sum = 0;
  for (let x = 0; x <= safeN; x++) {
    const logProb =
      logN - logFactorial(x) - logFactorial(safeN - x) + x * logQ + (safeN - x) * log1mQ;
    const prob = Math.exp(logProb);
    out[x] = prob;
    sum += prob;
  }
  if (sum > 0 && Math.abs(sum - 1) > 1e-14) {
    const inv = 1 / sum;
    for (let x = 0; x <= safeN; x++) out[x] *= inv;
  }
  return out;
}

/**
 * Exact discrete convolution of two independent non-negative integer PMFs.
 */
export function convolvePmfs(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(a.length + b.length - 1);
  for (let i = 0; i < a.length; i++) {
    const ai = a[i];
    if (ai === 0) continue;
    for (let j = 0; j < b.length; j++) {
      out[i + j] += ai * b[j];
    }
  }
  return out;
}

/**
 * Exact discrete lower quantile index: smallest x in {0, ..., N} with CDF(x) >= alpha.
 */
function discreteQuantileIndex(pmf: Float64Array, alpha: number): number {
  const target = clamp(alpha, 0, 1);
  let cdf = 0;
  for (let x = 0; x < pmf.length; x++) {
    cdf += pmf[x];
    if (cdf >= target - 1e-12) return x;
  }
  return pmf.length - 1;
}

export type EvidenceQuality = 'insufficient' | 'low' | 'moderate' | 'high';

export interface ExamReadinessOptions {
  /** Target exam length (default 20; shortened automatically if distinct concepts < targetN). */
  targetN?: number;
  /** Optional explicit blueprint topic weights (default equal across topics). */
  topicWeights?: Record<string, number>;
  /** Optional pre-allocated integer topic quotas (overrides automatic apportionment). */
  quotas?: Record<string, number>;
  /** Optional item difficulty uncertainty sigmaB (overrides `calibration`; default 0 baseline). */
  sigmaB?: number;
  /**
   * Optional shared deck-wide practice-to-exam difficulty shift SD in theta units
   * (`Elo / 200`; e.g. `PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_SHIFT = 0.5` = `100` Elo SD;
   * default `0` baseline). Integrated in an outermost 21-node Gaussian quadrature
   * loop across the entire exam PMF (see `buildExamShiftQuadrature`).
   */
  sigmaShift?: number;
  /**
   * Optional node count for the outermost shift quadrature (default 21). Only
   * raised for convergence testing; 21 nodes on [-4, 4] sigma are converged to
   * well below 1e-3 on the readiness PMF for any realistic sigmaShift.
   */
  shiftQuadratureNodes?: number;
  /** Optional pool calibration provenance (`'llm_uncalibrated'` applies `PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B`). */
  calibration?: ItemCalibrationStatus;
  /** Optional wall-clock timestamp (ms) for deterministic time alignment and testing. */
  nowMs?: number;
  /** Optional deterministic tie-break offset for quota apportionment. */
  tieBreakOffset?: number;
}

/**
 * Default exam-readiness prediction options for uncalibrated LLM-authored decks
 * displayed in the live UI: applies per-item difficulty uncertainty (`sigmaB = 0.5`
 * theta = `100` Elo SD) and shared deck-wide shift (`sigmaShift = 0.5` theta =
 * `100` Elo SD) so `/20` prediction intervals honestly reflect uncalibrated LLM tags.
 */
export const DEFAULT_UNCALIBRATED_EXAM_OPTIONS: Readonly<
  Pick<ExamReadinessOptions, 'calibration' | 'sigmaShift'>
> = Object.freeze({
  calibration: 'llm_uncalibrated',
  sigmaShift: PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_SHIFT,
});

export interface ExamReadinessPrediction {
  /** Expected score on the /20 scale: 20 * E[X] / N. */
  expectedGrade20: number;
  /** Exact posterior predictive median on the /20 scale. */
  median20: number;
  /** Exact posterior predictive SD on the /20 scale (ability uncertainty + exam sampling). */
  std20: number;
  /** Exact discrete 2.5th percentile on /20 (model-based estimated score range lower bound). */
  rangeLow20: number;
  /** Exact discrete 97.5th percentile on /20 (model-based estimated score range upper bound). */
  rangeHigh20: number;
  /** @deprecated Alias for `rangeLow20` (model-based predictive interval, not a frequentist 95% CI). */
  ci95Low20: number;
  /** @deprecated Alias for `rangeHigh20` (model-based predictive interval, not a frequentist 95% CI). */
  ci95High20: number;
  /** Exact discrete probability of passing: Pr(20 * X / N >= 10) = Pr(2 * X >= N). */
  passProb: number;
  /** Blueprint-standardized expected correctness percentage (0..100, includes guessing floors). */
  estimatedScorePct: number;
  /** Chance-adjusted latent knowledge index (0..100): 100 * sum_i omega_i * (p_bar_i - c_i) / (1 - c_i). */
  knowledgeIndexPct: number;
  /** Mean blueprint-standardized expected correctness probability (0..1). */
  meanProb: number;
  /** Distinct-concept coverage ratio across the active pool (0..1). */
  coveredRatio: number;
  /** Modeled exam length N = min(targetN, distinctConcepts). */
  examLength: number;
  /** True when distinct concept capacity is smaller than targetN. */
  isShortened: boolean;
  /** Allocated integer question quota per topic. */
  topicQuotas: Record<string, number>;
  /** Exact discrete posterior predictive PMF over X in {0, ..., examLength} (sums to 1). */
  pmf: readonly number[];
  /** Qualitative indicator of evidence strength behind this estimate. */
  evidenceQuality: EvidenceQuality;
  /** True when daysAhead > 0 and seen concepts are too sparse for a reliable retention projection. */
  insufficientRetentionData: boolean;
  /** Count of valid answers across the active pool's topics. */
  answeredInPool: number;
  /** Count of distinct concepts in the active pool with at least one valid attempt. */
  seenConcepts: number;
  /** Total distinct concepts in the active pool. */
  totalConcepts: number;
}

/**
 * Outermost deck-wide shift quadrature nodes for `computeExamReadinessPrediction`
 * (NB-19 fix).
 *
 * The previous 3-point probabilists' Gauss-Hermite rule (nodes at -√3, 0, +√3
 * sigma with weights 1/6, 2/3, 1/6) integrated Z ~ N(0, sigmaShift^2) with
 * only three atoms, which left visible TRIMODAL ARTIFACTS in the readiness
 * PMF: three discrete spikes at ±√3·sigmaShift·ELO_SCALE Elo (≈ ±173 Elo for
 * sigmaShift = 0.5) instead of one smooth distribution, and a mean-preserving
 * but variance-distorted spread. This builder replaces it with a 21-node
 * equally-spaced grid on [-4, 4] sigma carrying normalized Gaussian weights:
 *
 *   z_k = -4 + 8k/20,  w_k ∝ exp(-z_k²/2),  Σ w_k = 1,
 *   deltaElo_k = z_k · sigmaShift · ELO_SCALE.
 *
 * 21 nodes integrate the shift convolution accurately for any realistic
 * sigmaShift: the PMF delta versus a 41-node grid is < 1e-3 per bin, while
 * the PMF is visibly smooth/unimodal. With sigmaShift = 0.5 theta and the
 * per-item calibration sd sigmaB = 0.5 theta, the combined readiness
 * uncertainty is sqrt(0.5² + 0.5²) ≈ 0.707 theta ≈ 141 Elo.
 */
export function buildExamShiftQuadrature(
  sigmaShift: number,
  nodeCount = 21
): readonly { deltaElo: number; weight: number }[] {
  if (!Number.isFinite(sigmaShift) || sigmaShift <= 0) {
    return [{ deltaElo: 0, weight: 1 }];
  }
  const n = Math.max(3, Math.floor(nodeCount));
  const zs: number[] = [];
  const ws: number[] = [];
  let wSum = 0;
  for (let k = 0; k < n; k++) {
    const z = -4 + (8 * k) / (n - 1);
    const w = Math.exp(-0.5 * z * z);
    zs.push(z);
    ws.push(w);
    wSum += w;
  }
  return zs.map((z, k) => ({
    deltaElo: z * sigmaShift * ELO_SCALE,
    weight: ws[k] / wSum,
  }));
}

/**
 * Topic-stratified Bayesian 3PL-IRT posterior predictive exam grade distribution.
 *
 * Models a fixed-length blueprint exam of N = min(targetN, distinctConcepts) questions:
 * 1. Allocates integer topic quotas n_t via capacity-constrained largest-remainder
 *    apportionment (never driven by raw twin count).
 * 2. Within each topic, weights every distinct concept equally (averaging across
 *    a concept's twins) so duplicating questions never alters the forecast or narrows
 *    its predictive interval.
 * 3. Integrates over each topic's time-adjusted 41-node EAP posterior (`getTopicPosteriorAt`)
 *    by averaging exact `Binomial(n_t, q_tk(d))` distributions across nodes k = 0..40,
 *    then convolving independent topics into an exact discrete PMF over {0, ..., N}.
 * 4. For `daysAhead > 0`, applies FSRS-6 incremental decay D_j(d) to seen concepts and
 *    smoothly shrunk hierarchical retention D_bar_t(d) (kappa_D = 4, over distinct concepts,
 *    leaving topic t out of the deck anchor to avoid double-counting) to unseen concepts.
 */
export function computeExamReadinessPrediction(
  pool: PoolQuestion[],
  progress: UserProgress,
  daysAhead = 0,
  options?: ExamReadinessOptions
): ExamReadinessPrediction {
  const targetN = Math.max(
    1,
    Math.floor(
      typeof options?.targetN === 'number' && Number.isFinite(options.targetN)
        ? options.targetN
        : EXAM_PREDICTION.DEFAULT_EXAM_LENGTH
    )
  );
  const extraDays = Math.max(0, Number.isFinite(daysAhead) ? daysAhead : 0);

  if (pool.length === 0) {
    return {
      expectedGrade20: 0,
      median20: 0,
      std20: 0,
      rangeLow20: 0,
      rangeHigh20: 0,
      ci95Low20: 0,
      ci95High20: 0,
      passProb: 0,
      estimatedScorePct: 0,
      knowledgeIndexPct: 0,
      meanProb: 0,
      coveredRatio: 0,
      examLength: 0,
      isShortened: true,
      topicQuotas: {},
      pmf: [1],
      evidenceQuality: 'insufficient',
      insufficientRetentionData: extraDays > 0,
      answeredInPool: 0,
      seenConcepts: 0,
      totalConcepts: 0,
    };
  }

  const now =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : Date.now();
  const sigmaB = resolveItemSigmaB(options?.calibration, options?.sigmaB);
  const sigmaShift =
    typeof options?.sigmaShift === 'number' &&
    Number.isFinite(options.sigmaShift) &&
    options.sigmaShift > 0
      ? clamp(options.sigmaShift, 0, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B)
      : 0;
  const topicStats = progress.topicStats ?? {};
  const conceptStats = progress.conceptStats ?? {};

  // Group pool by topic -> distinct conceptId -> twin questions (preserving pool order)
  const topics: string[] = [];
  const topicConceptMap = new Map<string, Map<string, PoolQuestion[]>>();
  const allConceptIds = new Set<string>();

  for (const q of pool) {
    let conceptMap = topicConceptMap.get(q.topic);
    if (!conceptMap) {
      conceptMap = new Map<string, PoolQuestion[]>();
      topicConceptMap.set(q.topic, conceptMap);
      topics.push(q.topic);
    }
    let twins = conceptMap.get(q.conceptId);
    if (!twins) {
      twins = [];
      conceptMap.set(q.conceptId, twins);
    }
    twins.push(q);
    allConceptIds.add(q.conceptId);
  }

  const conceptCounts: Record<string, number> = {};
  for (const t of topics) {
    conceptCounts[t] = topicConceptMap.get(t)!.size;
  }

  // Allocate integer quotas per topic
  let topicQuotas: Record<string, number>;
  let examLength: number;
  let isShortened: boolean;
  if (options?.quotas) {
    topicQuotas = {};
    examLength = 0;
    for (const t of topics) {
      const rawQ = options.quotas[t];
      const qVal =
        typeof rawQ === 'number' && Number.isFinite(rawQ) ? Math.max(0, Math.floor(rawQ)) : 0;
      topicQuotas[t] = qVal;
      examLength += qVal;
    }
    isShortened = examLength < targetN;
  } else {
    const alloc = allocateExamQuotas(topics, conceptCounts, targetN, {
      weights: options?.topicWeights,
      tieBreakOffset: options?.tieBreakOffset,
    });
    topicQuotas = alloc.quotas;
    examLength = alloc.actualN;
    isShortened = alloc.isShortened;
  }

  const totalConcepts = allConceptIds.size;
  let answeredInPool = 0;
  for (const t of topics) {
    const ans = topicStats[t]?.answered;
    if (typeof ans === 'number' && Number.isFinite(ans) && ans > 0) {
      answeredInPool += ans;
    }
  }

  // Compute exact incremental decay D_j(d) once per seen distinct concept
  const seenConceptDecay = new Map<string, number>();
  const topicSeenDecaySum = new Map<string, number>();
  const topicSeenCount = new Map<string, number>();
  let deckSeenDecaySum = 0;

  for (const cid of allConceptIds) {
    const cStat = conceptStats[cid];
    if (
      cStat &&
      cStat.attempts > 0 &&
      typeof cStat.stability === 'number' &&
      Number.isFinite(cStat.stability) &&
      cStat.stability > 0
    ) {
      let decay = 1;
      if (extraDays > 0) {
        const wallDays =
          typeof cStat.lastSeenTimestamp === 'number' && cStat.lastSeenTimestamp > 0
            ? Math.max(0, (now - cStat.lastSeenTimestamp) / 86_400_000)
            : 0;
        decay = fsrs6IncrementalDecay(wallDays, extraDays, cStat.stability);
      }
      seenConceptDecay.set(cid, decay);
      deckSeenDecaySum += decay;
    }
  }

  const seenConcepts = seenConceptDecay.size;
  const coveredRatio = totalConcepts > 0 ? seenConcepts / totalConcepts : 0;

  if (extraDays > 0) {
    for (const t of topics) {
      let sumD = 0;
      let countD = 0;
      for (const cid of topicConceptMap.get(t)!.keys()) {
        const d = seenConceptDecay.get(cid);
        if (d !== undefined) {
          sumD += d;
          countD += 1;
        }
      }
      topicSeenDecaySum.set(t, sumD);
      topicSeenCount.set(t, countD);
    }
  }

  const insufficientRetentionData =
    extraDays > 0 &&
    (seenConcepts < Math.min(EXAM_PREDICTION.MIN_RETENTION_CONCEPTS, totalConcepts) ||
      coveredRatio < EXAM_PREDICTION.MIN_RETENTION_COVERAGE);

  if (examLength <= 0) {
    return {
      expectedGrade20: 0,
      median20: 0,
      std20: 0,
      rangeLow20: 0,
      rangeHigh20: 0,
      ci95Low20: 0,
      ci95High20: 0,
      passProb: 0,
      estimatedScorePct: 0,
      knowledgeIndexPct: 0,
      meanProb: 0,
      coveredRatio,
      examLength: 0,
      isShortened: true,
      topicQuotas,
      pmf: [1],
      evidenceQuality: 'insufficient',
      insufficientRetentionData,
      answeredInPool,
      seenConcepts,
      totalConcepts,
    };
  }

  // Provisional prior decay over `extraDays` for unseen concepts
  const dPrior =
    extraDays > 0
      ? fsrs6IncrementalDecay(0, extraDays, EXAM_PREDICTION.RETENTION_PRIOR_STABILITY_DAYS)
      : 1;
  const kappaD = EXAM_PREDICTION.RETENTION_PRIOR_STRENGTH;

  // Precompute per-topic blueprint & posterior structures once (independent of outer shift node)
  interface PreparedTopic {
    nT: number;
    conceptMap: Map<string, PoolQuestion[]>;
    cCount: number;
    topicUnseenDecay: number;
    probs: Float64Array;
    twinsInBand: Record<DifficultyTier, Map<string, number>>;
    bandWeights: Record<DifficultyTier, number>;
  }

  const preparedTopics: PreparedTopic[] = [];
  let allocatedTopicsCount = 0;
  let answeredAllocatedTopics = 0;

  for (const t of topics) {
    const nT = topicQuotas[t] ?? 0;
    if (nT <= 0) continue;

    allocatedTopicsCount += 1;
    if ((topicStats[t]?.answered ?? 0) > 0) {
      answeredAllocatedTopics += 1;
    }

    const conceptMap = topicConceptMap.get(t)!;
    const cCount = conceptMap.size;
    if (cCount === 0) continue;

    // Smooth hierarchical shrunk retention for unseen concepts in topic t:
    // anchor excludes topic t's own concepts to avoid double-counting.
    let topicUnseenDecay = 1;
    if (extraDays > 0) {
      const nSeenT = topicSeenCount.get(t) ?? 0;
      const sumSeenT = topicSeenDecaySum.get(t) ?? 0;
      const nOther = Math.max(0, seenConcepts - nSeenT);
      const sumOther = Math.max(0, deckSeenDecaySum - sumSeenT);
      const deckAnchorD = (kappaD * dPrior + sumOther) / (kappaD + nOther);
      topicUnseenDecay = (kappaD * deckAnchorD + sumSeenT) / (kappaD + nSeenT);
    }

    // Time-adjusted 41-node EAP posterior probabilities for topic t (non-mutating)
    const probs = logPostToProbs(getTopicPosteriorAt(topicStats[t], now));

    // Distinct concepts & twins per difficulty band within this topic (anchored on authored Elo)
    const twinsInBand: Record<DifficultyTier, Map<string, number>> = {
      easy: new Map(),
      medium: new Map(),
      hard: new Map(),
    };
    for (const [cid, twins] of conceptMap.entries()) {
      for (const q of twins) {
        const bandMap = twinsInBand[getDifficultyTier(q.elo)];
        bandMap.set(cid, (bandMap.get(cid) ?? 0) + 1);
      }
    }
    const bandWeights = computeExamBandWeights(
      {
        easy: twinsInBand.easy.size,
        medium: twinsInBand.medium.size,
        hard: twinsInBand.hard.size,
      },
      Math.max(1, nT)
    );

    preparedTopics.push({
      nT,
      conceptMap,
      cCount,
      topicUnseenDecay,
      probs,
      twinsInBand,
      bandWeights,
    });
  }

  // Outermost Gaussian shift quadrature over the shared deck-wide shift
  // Z ~ N(0, sigmaShift^2): preserves cross-topic correlation when an entire
  // uncalibrated deck systematically under- or over-estimates real exam
  // difficulty. 21-node normalized Gaussian grid on [-4, 4] sigma (replaces
  // the 3-point Gauss-Hermite rule whose three atoms produced trimodal PMF
  // artifacts — see `buildExamShiftQuadrature`).
  const shiftNodes = buildExamShiftQuadrature(
    sigmaShift,
    typeof options?.shiftQuadratureNodes === 'number' &&
      Number.isFinite(options.shiftQuadratureNodes) &&
      options.shiftQuadratureNodes > 0
      ? options.shiftQuadratureNodes
      : 21
  );

  const totalPmf = new Float64Array(examLength + 1);
  let weightedKnowledgeSum = 0;

  for (const shiftNode of shiftNodes) {
    let shiftPmf: Float64Array = new Float64Array([1]);
    let shiftKnowledgeSum = 0;

    for (const pt of preparedTopics) {
      const { nT, conceptMap, cCount, topicUnseenDecay, probs, twinsInBand, bandWeights } = pt;

      // Per-node blueprint-weighted response probability q_tk(d) and chance-adjusted
      // latent u_tk(d). q_tk follows the 25/50/25 exam difficulty blueprint over
      // DISTINCT concepts per tier (scarce tiers capped & redistributed), so the
      // forecast ignores the pool's natural tier mix; u_tk stays concept-uniform
      // because it measures pool knowledge, not the frozen exam form.
      const qTopic = new Float64Array(EAP_GRID_SIZE);
      const uTopic = new Float64Array(EAP_GRID_SIZE);

      for (const [cid, twins] of conceptMap.entries()) {
        const decayMult = extraDays > 0 ? (seenConceptDecay.get(cid) ?? topicUnseenDecay) : 1;
        const itemWeight = 1 / (cCount * twins.length);

        for (const q of twins) {
          const c = guessingFloor(q.isMultiSelect);
          const inv1mC = 1 / (1 - c);
          const curve = getItemCurve(q.elo + shiftNode.deltaElo, q.isMultiSelect, sigmaB);
          const band = getDifficultyTier(q.elo);
          // Blueprint exam weight: band share split equally over the tier's distinct
          // concepts, then over that concept's twins within the tier.
          const examWeight =
            bandWeights[band] / (twinsInBand[band].size * (twinsInBand[band].get(cid) ?? 1));

          if (extraDays > 0) {
            for (let k = 0; k < EAP_GRID_SIZE; k++) {
              const u0 = clamp((curve.p[k] - c) * inv1mC, 0, 1);
              const uD = u0 * decayMult;
              const pD = c + (1 - c) * uD;
              qTopic[k] += examWeight * pD;
              uTopic[k] += itemWeight * uD;
            }
          } else {
            for (let k = 0; k < EAP_GRID_SIZE; k++) {
              const pk = curve.p[k];
              qTopic[k] += examWeight * pk;
              uTopic[k] += itemWeight * clamp((pk - c) * inv1mC, 0, 1);
            }
          }
        }
      }

      // Exact posterior-integrated topic score PMF: Pr(X_t = x) = sum_k pi_tk * Bin(x; n_t, q_tk)
      const topicPmf = new Float64Array(nT + 1);
      let topicLatentMean = 0;
      for (let k = 0; k < EAP_GRID_SIZE; k++) {
        const w = probs[k];
        if (w <= 0) continue;
        topicLatentMean += w * uTopic[k];
        const bin = binomialPmf(nT, clamp(qTopic[k], 0, 1));
        for (let x = 0; x <= nT; x++) {
          topicPmf[x] += w * bin[x];
        }
      }

      shiftKnowledgeSum += (nT / examLength) * topicLatentMean;
      shiftPmf = convolvePmfs(shiftPmf, topicPmf);
    }

    for (let x = 0; x < shiftPmf.length && x < totalPmf.length; x++) {
      totalPmf[x] += shiftNode.weight * shiftPmf[x];
    }
    weightedKnowledgeSum += shiftNode.weight * shiftKnowledgeSum;
  }

  // Normalize final PMF for exact unit mass
  let pmfSum = 0;
  for (let x = 0; x < totalPmf.length; x++) pmfSum += totalPmf[x];
  if (pmfSum > 0) {
    const invSum = 1 / pmfSum;
    for (let x = 0; x < totalPmf.length; x++) totalPmf[x] *= invSum;
  }

  // Exact moments, discrete quantiles, and passing probability from the discrete PMF
  let meanX = 0;
  let passProbSum = 0;
  for (let x = 0; x <= examLength; x++) {
    const px = totalPmf[x];
    meanX += x * px;
    if (2 * x >= examLength) {
      passProbSum += px;
    }
  }

  let varX = 0;
  for (let x = 0; x <= examLength; x++) {
    const diff = x - meanX;
    varX += totalPmf[x] * diff * diff;
  }

  const meanProb = clamp(meanX / examLength, 0, 1);
  const expectedGrade20 = Number(((20 * meanX) / examLength).toFixed(1));
  const std20 = Number(((20 * Math.sqrt(Math.max(varX, 0))) / examLength).toFixed(2));
  const qLowIdx = discreteQuantileIndex(totalPmf, 0.025);
  const qMedIdx = discreteQuantileIndex(totalPmf, 0.5);
  const qHighIdx = discreteQuantileIndex(totalPmf, 0.975);
  const rangeLow20 = Number(((20 * qLowIdx) / examLength).toFixed(1));
  const median20 = Number(((20 * qMedIdx) / examLength).toFixed(1));
  const rangeHigh20 = Number(((20 * qHighIdx) / examLength).toFixed(1));

  // Qualitative evidence sufficiency indicator
  const minAnswers = Math.min(EXAM_PREDICTION.MIN_EVIDENCE_ANSWERS, Math.max(1, totalConcepts));
  const minConcepts = Math.min(EXAM_PREDICTION.MIN_EVIDENCE_CONCEPTS, totalConcepts);
  const coveredTopicRatio =
    allocatedTopicsCount > 0 ? answeredAllocatedTopics / allocatedTopicsCount : 0;

  let evidenceQuality: EvidenceQuality;
  if (answeredInPool < minAnswers || seenConcepts < minConcepts) {
    evidenceQuality = 'insufficient';
  } else if (answeredInPool >= 30 && coveredRatio >= 0.6 && coveredTopicRatio >= 0.85) {
    evidenceQuality = 'high';
  } else if (answeredInPool >= 15 && coveredRatio >= 0.25 && coveredTopicRatio >= 0.5) {
    evidenceQuality = 'moderate';
  } else {
    evidenceQuality = 'low';
  }

  return {
    expectedGrade20,
    median20,
    std20,
    rangeLow20,
    rangeHigh20,
    ci95Low20: rangeLow20,
    ci95High20: rangeHigh20,
    passProb: clamp(passProbSum, 0, 1),
    estimatedScorePct: clamp(meanProb * 100, 0, 100),
    knowledgeIndexPct: clamp(weightedKnowledgeSum * 100, 0, 100),
    meanProb,
    coveredRatio,
    examLength,
    isShortened,
    topicQuotas,
    pmf: Array.from(totalPmf),
    evidenceQuality,
    insufficientRetentionData,
    answeredInPool,
    seenConcepts,
    totalConcepts,
  };
}

export interface CalibrationMetrics {
  ece: number;
  brier: number;
  reliability: number;
  resolution: number;
  uncertainty: number;
  sampleCount: number;
}

/**
 * Single authoritative calibration eligibility policy for ELO Drill v2.
 * Includes only frozen, selection-time, independent, unhinted, non-retry v2
 * forecasts with full measurement weight (measurementWeight === 1).
 * Excludes legacy predictions without snapshots, legacy neural snapshots,
 * wrong model versions, submit-time fallbacks, hints, retries, and spam clicks.
 */
export function isCalibrationEligible(h: AnswerHistoryEntry): boolean {
  if (h.isValidAttempt === false) return false;
  const snapshot = h.prediction;
  if (!snapshot) return false;
  if (
    snapshot.modelKind !== 'irt-v2' ||
    snapshot.modelVersion !== 2 ||
    snapshot.forecastOrigin !== 'selection'
  ) {
    return false;
  }
  if (h.behavior?.measurementWeight !== 1) return false;
  if (h.telemetry?.hintUsed === true) return false;
  if (h.deliveryMode === 'retry_twin' || h.deliveryMode === 'retry_shuffled') {
    return false;
  }
  return (
    Number.isFinite(snapshot.predictedProb) &&
    snapshot.predictedProb >= 0 &&
    snapshot.predictedProb <= 1
  );
}

/**
 * Expected Calibration Error (ECE) + Murphy (1973) Brier Score Decomposition
 * computed exclusively over the canonical v2 calibration cohort (`isCalibrationEligible`).
 * Guaranteed to match `computeMasteryDiagnostics().calibration.samples` identically.
 */
export function computeEligibleCalibrationMetrics(
  history: AnswerHistoryEntry[],
  numBins = 10
): CalibrationMetrics {
  const eligible = history.filter(isCalibrationEligible);
  return computeCalibrationMetrics(eligible, numBins);
}

/**
 * Expected Calibration Error (ECE) + Murphy (1973) Brier Score Decomposition:
 *   Brier = Reliability - Resolution + Uncertainty
 */
export function computeCalibrationMetrics(
  history: AnswerHistoryEntry[],
  numBins = 10
): CalibrationMetrics {
  const n = history.length;
  if (n === 0) {
    return {
      ece: 0,
      brier: 0,
      reliability: 0,
      resolution: 0,
      uncertainty: 0,
      sampleCount: 0,
    };
  }

  const bins = Array.from({ length: numBins }, () => ({
    count: 0,
    sumPred: 0,
    sumOutcome: 0,
  }));

  let totalOutcome = 0;
  let sumBrier = 0;
  for (const h of history) {
    const p = clamp(h.prediction?.predictedProb ?? h.predictedProb, 0, 1);
    const y = h.isCorrect ? 1 : 0;
    totalOutcome += y;
    sumBrier += (p - y) * (p - y);
    const idx = Math.min(numBins - 1, Math.floor(p * numBins));
    bins[idx].count++;
    bins[idx].sumPred += p;
    bins[idx].sumOutcome += y;
  }

  const baseRate = totalOutcome / n;
  let ece = 0;
  let reliability = 0;
  let resolution = 0;
  for (const b of bins) {
    if (b.count === 0) continue;
    const avgP = b.sumPred / b.count;
    const avgY = b.sumOutcome / b.count;
    const weight = b.count / n;
    ece += weight * Math.abs(avgY - avgP);
    reliability += weight * (avgP - avgY) * (avgP - avgY);
    resolution += weight * (avgY - baseRate) * (avgY - baseRate);
  }

  return {
    ece: Number(ece.toFixed(4)),
    brier: Number((sumBrier / n).toFixed(4)),
    reliability: Number(reliability.toFixed(4)),
    resolution: Number(resolution.toFixed(4)),
    uncertainty: Number((baseRate * (1 - baseRate)).toFixed(4)),
    sampleCount: n,
  };
}
