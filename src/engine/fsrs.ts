import type { BehavioralState } from '../types/quiz';

/**
 * FSRS-5 Human Memory Model (open-source reference implementation).
 *
 * Based on the published FSRS algorithm from the `open-spaced-repetition`
 * project (MIT license): https://github.com/open-spaced-repetition/fsrs4anki
 *
 * FSRS models human long-term memory with two state variables per item:
 * - Stability `S`: how long (in memory-time units) the memory lasts before
 *   retrievability drops to 90%.
 * - Difficulty `D`: intrinsic difficulty of the item, in [1, 10].
 *
 * Forgetting is a power law: R(t, S) = (1 + FACTOR * t / S) ^ DECAY.
 */

/**
 * The 19 published human-fitted FSRS weights (indices 0-18), exactly as
 * published by the open-spaced-repetition project.
 */
export const FSRS5_WEIGHTS: number[] = [
  0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575,
  0.1192, 1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655,
  0.6621,
];

/** FSRS rating scale: 1 = Again (forgot), 2 = Hard, 3 = Good, 4 = Easy. */
export type FsrsRating = 1 | 2 | 3 | 4;

const FACTOR = 19 / 81;
const DECAY = -0.5;
const MIN_STABILITY = 0.1;
const MAX_STABILITY = 3650;
const MIN_DIFFICULTY = 1;
const MAX_DIFFICULTY = 10;

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function safeNum(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

/**
 * Map an ExamMaster behavioral observation to a canonical FSRS rating.
 *
 * `hintUsed` is treated as scaffolding: a correct answer with a hint is a
 * Hard recall, never a fluent one.
 */
export function mapBehaviorToFsrsRating(
  isCorrect: boolean,
  behaviorState: BehavioralState,
  timeRatio: number,
  hintUsed?: boolean
): FsrsRating {
  if (!isCorrect) return 1;
  if (
    hintUsed === true ||
    behaviorState === 'struggling_engaged' ||
    behaviorState === 'hesitant_uncertain' ||
    behaviorState === 'rushed_guess'
  ) {
    return 2;
  }
  // Easy gate recalibrated for the new expected-time scale (idea #1): only a
  // genuinely fast fluent answer (0 < ratio < 0.4) earns Easy. ratio === 0
  // (no timing data) must never rate Easy. slow_deliberate falls through to
  // Good (3) — deliberate deep thinking is not a Hard recall.
  const ratio = safeNum(timeRatio);
  if (behaviorState === 'mastered_fluent' && ratio > 0 && ratio < 0.4) {
    return 4;
  }
  return 3;
}

/**
 * FSRS-5 power-law forgetting curve.
 *
 * R(t, S) = (1 + (19/81) * t / S) ^ (-0.5), clamped to [0.01, 1].
 *
 * In ExamMaster sessions `elapsedUnits` is question-steps / 6 (6 questions
 * ≈ 1 short review unit) plus wall-clock days elapsed when a
 * `lastSeenTimestamp` is available — cleanly combining intra-session and
 * cross-day forgetting.
 */
export function fsrsRetrievability(elapsedUnits: number, stability: number): number {
  const t = Math.max(0, safeNum(elapsedUnits));
  const s = Math.max(MIN_STABILITY, safeNum(stability));
  const r = Math.pow(1 + FACTOR * (t / s), DECAY);
  if (!Number.isFinite(r)) return 0.01;
  return clamp(r, 0.01, 1);
}

/**
 * Initial stability & difficulty for a first review with the given rating.
 * S0 = max(0.1, w[rating - 1]); D0 = clamp(w[4] - exp(w[5] * (rating - 1)) + 1, 1, 10).
 */
export function fsrsInitialState(rating: FsrsRating): { stability: number; difficulty: number } {
  const w = FSRS5_WEIGHTS;
  const r = clamp(Math.round(rating), 1, 4) as FsrsRating;
  const stability = Math.max(MIN_STABILITY, safeNum(w[r - 1]));
  const difficulty = clamp(safeNum(w[4]) - Math.exp(safeNum(w[5]) * (r - 1)) + 1, MIN_DIFFICULTY, MAX_DIFFICULTY);
  return { stability, difficulty };
}

/**
 * Update stability & difficulty after a review with the given retrievability.
 *
 * Difficulty (exact FSRS update with mean reversion to D0(4)):
 *   D' = w[7] * D0(4) + (1 - w[7]) * (D - w[6] * (rating - 3)), clamped [1, 10].
 *
 * Recall stability (rating >= 2):
 *   S' = S * (1 + exp(w[8]) * (11 - D) * S^(-w[9]) * (exp(w[10] * (1 - R)) - 1)
 *        * hardPenalty * easyBonus)
 *   with hardPenalty = w[15] when rating == Hard else 1,
 *   easyBonus = w[16] when rating == Easy else 1.
 *
 * Lapse stability (rating == 1):
 *   S'_lapse = w[11] * D^(-w[12]) * ((S + 1)^w[13] - 1) * exp(w[14] * (1 - R)),
 *   bounded by <= prevStability.
 *
 * All outputs strictly finite: stability clamped [0.1, 3650], difficulty [1, 10].
 */
export function fsrsNextState(
  prevStability: number,
  prevDifficulty: number,
  retrievability: number,
  rating: FsrsRating
): { stability: number; difficulty: number } {
  const w = FSRS5_WEIGHTS;
  const r = clamp(Math.round(rating), 1, 4) as FsrsRating;
  const s = Math.max(MIN_STABILITY, safeNum(prevStability));
  const d = clamp(safeNum(prevDifficulty), MIN_DIFFICULTY, MAX_DIFFICULTY);
  const ret = clamp(safeNum(retrievability), 0.01, 1);

  // --- Difficulty update with mean reversion to D0(4) ---
  const d04 = clamp(
    safeNum(w[4]) - Math.exp(safeNum(w[5]) * (4 - 1)) + 1,
    MIN_DIFFICULTY,
    MAX_DIFFICULTY
  );
  const newDifficulty = clamp(
    safeNum(w[7]) * d04 + (1 - safeNum(w[7])) * (d - safeNum(w[6]) * (r - 3)),
    MIN_DIFFICULTY,
    MAX_DIFFICULTY
  );

  // --- Stability update ---
  let newStability: number;
  if (r === 1) {
    // Lapse: bounded by the previous stability
    const lapse =
      safeNum(w[11]) *
      Math.pow(d, -safeNum(w[12])) *
      (Math.pow(s + 1, safeNum(w[13])) - 1) *
      Math.exp(safeNum(w[14]) * (1 - ret));
    newStability = Math.min(Number.isFinite(lapse) ? lapse : MIN_STABILITY, s);
  } else {
    const hardPenalty = r === 2 ? safeNum(w[15]) : 1;
    const easyBonus = r === 4 ? safeNum(w[16]) : 1;
    const recall =
      s *
      (1 +
        Math.exp(safeNum(w[8])) *
          (11 - d) *
          Math.pow(s, -safeNum(w[9])) *
          (Math.exp(safeNum(w[10]) * (1 - ret)) - 1) *
          hardPenalty *
          easyBonus);
    newStability = Number.isFinite(recall) ? recall : s;
  }

  return {
    stability: clamp(newStability, MIN_STABILITY, MAX_STABILITY),
    difficulty: newDifficulty,
  };
}

// ---------------------------------------------------------------------------
// FSRS-6 (21-parameter DSR model — open-spaced-repetition, 2025/2026)
// ---------------------------------------------------------------------------

/**
 * The 21 published default FSRS-6 weights (indices 0-20) from
 * `open-spaced-repetition`:
 * - w[0..3]: initial stability S0(1..4)
 * - w[4..7]: difficulty init & mean reversion
 * - w[8..16]: long-term stability recall/lapse updates
 * - w[17..19]: same-day short-term review stability update
 * - w[20]: forgetting curve power-law decay parameter
 */
export const FSRS6_WEIGHTS: readonly number[] = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722,
  0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425,
  0.0912, 0.0658, 0.1542,
];

/**
 * FSRS-6 forgetting curve with trainable decay w[20]:
 *   factor = 0.9^(-1 / w[20]) - 1
 *   R(t, S) = (1 + factor * t / S) ^ (-w[20])
 * Guarantees R(S, S) = 0.90 exactly while matching human long-tail retention.
 */
export function fsrs6Retrievability(
  elapsedUnits: number,
  stability: number,
  decayParam: number = FSRS6_WEIGHTS[20]
): number {
  const t = Math.max(0, safeNum(elapsedUnits));
  const s = Math.max(MIN_STABILITY, safeNum(stability));
  const w20 = clamp(safeNum(decayParam), 0.05, 0.9);
  const factor = Math.pow(0.9, -1 / w20) - 1;
  const r = Math.pow(1 + factor * (t / s), -w20);
  if (!Number.isFinite(r)) return 0.01;
  return clamp(r, 0.01, 1);
}

/**
 * FSRS-6 initial stability & difficulty for a first review.
 */
export function fsrs6InitialState(rating: FsrsRating): { stability: number; difficulty: number } {
  const w = FSRS6_WEIGHTS;
  const r = clamp(Math.round(rating), 1, 4) as FsrsRating;
  const stability = Math.max(MIN_STABILITY, safeNum(w[r - 1]));
  const difficulty = clamp(
    safeNum(w[4]) - Math.exp(safeNum(w[5]) * (r - 1)) + 1,
    MIN_DIFFICULTY,
    MAX_DIFFICULTY
  );
  return { stability, difficulty };
}

/**
 * FSRS-6 same-day short-term stability update (w[17], w[18], w[19]):
 *   S'(S, G) = S * exp(w[17] * (G - 3 + w[18])) * S^(-w[19])
 * Per current reference FSRS-6 implementations (py-fsrs / ts-fsrs / fsrs-rs),
 * passing grades (Hard=2, Good=3, Easy=4) never decrease stability on a
 * same-day review (growth >= 1).
 */
export function fsrs6SameDayStability(prevStability: number, rating: FsrsRating): number {
  const w = FSRS6_WEIGHTS;
  const s = Math.max(MIN_STABILITY, safeNum(prevStability));
  const r = clamp(Math.round(rating), 1, 4) as FsrsRating;
  const expArg = clamp(safeNum(w[17]) * (r - 3 + safeNum(w[18])), -10, 10);
  let growth = Math.exp(expArg) * Math.pow(s, -safeNum(w[19]));
  if (r >= 2) {
    growth = Math.max(1, growth);
  }
  const next = s * growth;
  if (!Number.isFinite(next)) return s;
  return clamp(r === 1 ? Math.min(next, s) : next, MIN_STABILITY, MAX_STABILITY);
}

/**
 * FSRS-6 full state update. When `isSameDay` is true (elapsed < 1 day),
 * uses the dedicated FSRS-6 same-day stability formula (w[17..19]); otherwise
 * uses the long-term spacing/lapse equations with FSRS-6 weights.
 *
 * Difficulty uses FSRS-6 linear damping `(10 - D) / 9` and mean reversion to
 * unclamped D0(4). Stability is computed from the previous difficulty `d`.
 */
export function fsrs6NextState(
  prevStability: number,
  prevDifficulty: number,
  retrievability: number,
  rating: FsrsRating,
  isSameDay = false
): { stability: number; difficulty: number } {
  const w = FSRS6_WEIGHTS;
  const r = clamp(Math.round(rating), 1, 4) as FsrsRating;
  const s = Math.max(MIN_STABILITY, safeNum(prevStability));
  const d = clamp(safeNum(prevDifficulty), MIN_DIFFICULTY, MAX_DIFFICULTY);
  const ret = clamp(safeNum(retrievability), 0.01, 1);

  const deltaD = -safeNum(w[6]) * (r - 3);
  const dampedD = d + (deltaD * (10 - d)) / 9;
  const d04 = safeNum(w[4]) - Math.exp(safeNum(w[5]) * (4 - 1)) + 1;
  const newDifficulty = clamp(
    safeNum(w[7]) * d04 + (1 - safeNum(w[7])) * dampedD,
    MIN_DIFFICULTY,
    MAX_DIFFICULTY
  );

  let newStability: number;
  if (isSameDay) {
    newStability = fsrs6SameDayStability(s, r);
  } else if (r === 1) {
    const lapse =
      safeNum(w[11]) *
      Math.pow(d, -safeNum(w[12])) *
      (Math.pow(s + 1, safeNum(w[13])) - 1) *
      Math.exp(safeNum(w[14]) * (1 - ret));
    const lapseCap = s * Math.exp(-safeNum(w[17]) * safeNum(w[18]));
    newStability = Math.min(Number.isFinite(lapse) ? lapse : MIN_STABILITY, lapseCap);
  } else {
    const hardPenalty = r === 2 ? safeNum(w[15]) : 1;
    const easyBonus = r === 4 ? safeNum(w[16]) : 1;
    const recall =
      s *
      (1 +
        Math.exp(safeNum(w[8])) *
          (11 - d) *
          Math.pow(s, -safeNum(w[9])) *
          (Math.exp(safeNum(w[10]) * (1 - ret)) - 1) *
          hardPenalty *
          easyBonus);
    newStability = Number.isFinite(recall) ? recall : s;
  }

  return {
    stability: clamp(newStability, MIN_STABILITY, MAX_STABILITY),
    difficulty: newDifficulty,
  };
}