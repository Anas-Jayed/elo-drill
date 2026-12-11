import type {
  BehavioralAnalysis,
  BehavioralState,
  DifficultyTier,
  PoolQuestion,
  QuestionTelemetry,
} from '../types/quiz';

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
 * Estimate a realistic reading + thinking time (ms) for a question based on
 * its word count, option length, code snippet size, multi-select complexity,
 * and intrinsic Elo difficulty. Bounded to [5000, 90000] ms.
 */
export function estimateExpectedTimeMs(
  question: PoolQuestion,
  neuralTimeMultiplier?: number
): number {
  const questionWords = countWords(question.question);
  const maxOptionWords = question.options.reduce(
    (max, opt) => Math.max(max, countWords(opt)),
    0
  );
  const codeLines = question.codeSnippet
    ? question.codeSnippet.split('\n').length
    : 0;

  // ~230ms per question word, ~110ms per option word (scanning 4 options),
  // ~380ms per code line, plus a 2500ms base for comprehension/planning.
  let expectedMs =
    2500 + questionWords * 230 + maxOptionWords * 110 + codeLines * 380;

  if (question.isMultiSelect) {
    expectedMs *= 1.3;
  }

  // Harder questions take longer to reason about (Elo 800 -> 0.93x, 1600 -> 1.07x)
  const elo = Number.isFinite(question.elo) ? question.elo : 1000;
  const eloFactor = 1 + ((elo - 1000) / 1000) * 0.35;
  expectedMs *= eloFactor;

  const multiplier =
    typeof neuralTimeMultiplier === 'number' && Number.isFinite(neuralTimeMultiplier)
      ? clamp(neuralTimeMultiplier, 0.5, 2.0)
      : 1;
  expectedMs *= multiplier;

  return clamp(expectedMs, 5000, 90000);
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
 * Analyze learner behavior from telemetry and classify into one of five
 * behavioral states. All scores are strictly clamped to [0, 1] and never NaN.
 *
 * The classification drives `learningWeight`, which cushions Elo/neural
 * updates against unfair signals (distraction, lucky guesses) and reinforces
 * genuine effort (struggling engagement).
 */
export function analyzeBehavior(
  question: PoolQuestion,
  telemetry: QuestionTelemetry,
  isCorrect: boolean,
  predictedTimeMs?: number
): BehavioralAnalysis {
  const expectedTimeMs =
    typeof predictedTimeMs === 'number' && Number.isFinite(predictedTimeMs) && predictedTimeMs > 0
      ? clamp(predictedTimeMs, 1000, 300_000)
      : estimateExpectedTimeMs(question);

  const activeTimeMs = clamp(telemetry.activeTimeMs, 0, 3_600_000);
  const totalWallTimeMs = clamp(
    Math.max(telemetry.totalWallTimeMs, activeTimeMs),
    0,
    7_200_000
  );
  const timeRatio = clamp(activeTimeMs / expectedTimeMs, 0, 10);

  const tabBlurCount = Math.max(0, Math.floor(telemetry.tabBlurCount) || 0);
  const idleMs = clamp(telemetry.idleMs, 0, 3_600_000);
  const hoverCount = Math.max(0, Math.floor(telemetry.hoverCount) || 0);
  const hoverSwitches = Math.max(0, Math.floor(telemetry.hoverSwitches) || 0);
  const uniqueOptionsHovered = clamp(Math.floor(telemetry.uniqueOptionsHovered) || 0, 0, 4);
  const selectionChanges = Math.max(0, Math.floor(telemetry.selectionChanges) || 0);

  // --- Distraction: tab blur with heavy wall-time overrun, or long idle gap
  //     with low hover activity per minute (student walked away).
  //     Touch devices never emit mouse hover events, so we don't treat 0 hovers
  //     as distraction on mobile/tablets unless there's a long idle gap (>30s).
  const isTouch = telemetry.inputMode === 'touch';
  const hoverPerMinute = (hoverCount / Math.max(1, activeTimeMs)) * 60_000;
  let distractionScore = 0;
  const blurOverrun = tabBlurCount >= 1 && totalWallTimeMs > expectedTimeMs * 1.4;
  if (blurOverrun) {
    distractionScore = 0.75 + clamp((tabBlurCount - 1) * 0.1, 0, 0.15);
  }
  const idleOverrun = idleMs > Math.max(isTouch ? 30_000 : 18_000, expectedTimeMs * (isTouch ? 1.6 : 1.2));
  if (idleOverrun && (isTouch || hoverPerMinute < 1.5)) {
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
  const rushThreshold = Math.max(2200, expectedTimeMs * 0.22);
  let guessScore = 0;
  const lowHoverOrTouch = isTouch ? activeTimeMs < Math.max(1800, expectedTimeMs * 0.16) : hoverCount <= 2;
  if (activeTimeMs < rushThreshold && lowHoverOrTouch && selectionChanges === 0) {
    guessScore = 0.7 + clamp((rushThreshold - activeTimeMs) / rushThreshold, 0, 0.1) * 0.5;
    guessScore = clamp(guessScore, 0, 1);
  } else if (activeTimeMs < rushThreshold * 1.5 && lowHoverOrTouch && selectionChanges === 0) {
    guessScore = 0.3;
  }
  guessScore = clamp(guessScore, 0, 1);

  // --- Hesitation: repeated selection changes + option hopping.
  let hesitationScore =
    clamp(selectionChanges * 0.28, 0, 0.6) +
    clamp(hoverSwitches * 0.12, 0, 0.36) +
    clamp((uniqueOptionsHovered - 1) * 0.14, 0, 0.42);
  hesitationScore = clamp(hesitationScore, 0, 1);

  // --- Struggle: long active engagement with real interaction and little
  //     distraction, or a wrong answer despite prolonged active work.
  const hasActiveInteraction = isTouch
    ? selectionChanges >= 1 || !isCorrect || timeRatio > 1.5
    : hoverSwitches >= 2 || selectionChanges >= 1;
  let struggleScore = 0;
  if (timeRatio > 1.35 && hasActiveInteraction && distractionScore < 0.5) {
    struggleScore = 0.7 + clamp((timeRatio - 1.35) * 0.4, 0, 0.3);
  } else if (!isCorrect && timeRatio > 1.0 && hasActiveInteraction && distractionScore < 0.5) {
    struggleScore = 0.55 + clamp((timeRatio - 1.0) * 0.3, 0, 0.2);
  } else if (timeRatio > 1.6 && distractionScore < 0.4) {
    // Long but less interactive — mild struggle signal
    struggleScore = 0.4;
  }
  struggleScore = clamp(struggleScore, 0, 1);

  // --- Clean state classification (priority order per spec) ---
  let state: BehavioralState;
  let learningWeight: number;
  if (distractionScore >= 0.6) {
    state = 'distracted_away';
    // Cushions unfair Elo drops when distracted (and cushions lucky saves too)
    learningWeight = isCorrect ? 0.85 : 0.35;
  } else if (guessScore >= 0.65) {
    state = 'rushed_guess';
    // Discounts lucky guesses, but a fast wrong answer is still a real miss
    learningWeight = isCorrect ? 0.35 : 0.65;
  } else if (struggleScore >= 0.55) {
    state = 'struggling_engaged';
    // Reinforces genuinely tough concepts
    learningWeight = isCorrect ? 0.75 : 1.15;
  } else if (hesitationScore >= 0.55) {
    state = 'hesitant_uncertain';
    learningWeight = isCorrect ? 0.7 : 0.95;
  } else {
    state = 'mastered_fluent';
    learningWeight = isCorrect ? 1.1 : 1.0;
  }
  learningWeight = clamp(learningWeight, 0.25, 1.25);

  // --- Confidence: dominance of the winning score over the runner-up ---
  const scores = [distractionScore, guessScore, struggleScore, hesitationScore].sort(
    (a, b) => b - a
  );
  const margin = scores[0] - scores[1];
  const confidence =
    state === 'mastered_fluent'
      ? clamp(0.55 + (1 - scores[0]) * 0.4, 0, 1) // clean run = confident fluency
      : clamp(0.45 + scores[0] * 0.35 + margin * 0.3, 0, 1);

  return {
    state,
    confidence,
    expectedTimeMs,
    timeRatio,
    distractionScore,
    struggleScore,
    hesitationScore,
    guessScore,
    learningWeight,
    summaryKey: state,
  };
}