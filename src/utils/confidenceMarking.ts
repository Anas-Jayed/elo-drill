/**
 * Optional Certainty-Based Marking (CBM) & Hypercorrection feedback helper.
 *
 * Pure UI-layer metacognitive evaluator (Butterfield & Metcalfe hypercorrection
 * effect; Gardner-Medwin CBM). Strictly display-only — never modifies 3PL-IRT
 * EAP posteriors, FSRS-6 scheduling, or pre-answer behavioral telemetry.
 */

export type ConfidenceLevel = 'low' | 'medium' | 'high';

export type ConfidenceOutcome =
  | 'confidently_wrong'
  | 'calibrated_high'
  | 'calibrated_medium'
  | 'low_confidence_hit'
  | 'moderate_miss'
  | 'calibrated_doubt';

export interface ConfidenceEvaluation {
  level: ConfidenceLevel;
  isCorrect: boolean;
  outcome: ConfidenceOutcome;
  isHypercorrection: boolean;
  isCalibratedCorrect: boolean;
}

export const CONFIDENCE_LEVELS: readonly ConfidenceLevel[] = [
  'low',
  'medium',
  'high',
] as const;

/**
 * Toggle a pre-submit confidence selection.
 * Clicking the currently active level resets back to `null` (neutral/unselected).
 */
export function toggleConfidenceSelection(
  current: ConfidenceLevel | null,
  clicked: ConfidenceLevel
): ConfidenceLevel | null {
  return current === clicked ? null : clicked;
}

/**
 * Evaluate the metacognitive verdict after submission.
 * Returns `null` when the student left confidence unselected (zero-friction default).
 */
export function evaluateConfidenceOutcome(
  confidence: ConfidenceLevel | null,
  isCorrect: boolean
): ConfidenceEvaluation | null {
  if (confidence === null) return null;

  if (confidence === 'high' && !isCorrect) {
    return {
      level: confidence,
      isCorrect,
      outcome: 'confidently_wrong',
      isHypercorrection: true,
      isCalibratedCorrect: false,
    };
  }
  if (confidence === 'high' && isCorrect) {
    return {
      level: confidence,
      isCorrect,
      outcome: 'calibrated_high',
      isHypercorrection: false,
      isCalibratedCorrect: true,
    };
  }
  if (confidence === 'medium' && isCorrect) {
    return {
      level: confidence,
      isCorrect,
      outcome: 'calibrated_medium',
      isHypercorrection: false,
      isCalibratedCorrect: true,
    };
  }
  if (confidence === 'low' && isCorrect) {
    return {
      level: confidence,
      isCorrect,
      outcome: 'low_confidence_hit',
      isHypercorrection: false,
      isCalibratedCorrect: false,
    };
  }
  if (confidence === 'medium' && !isCorrect) {
    return {
      level: confidence,
      isCorrect,
      outcome: 'moderate_miss',
      isHypercorrection: false,
      isCalibratedCorrect: false,
    };
  }
  return {
    level: confidence,
    isCorrect,
    outcome: 'calibrated_doubt',
    isHypercorrection: false,
    isCalibratedCorrect: false,
  };
}
