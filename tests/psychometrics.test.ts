import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FSRS6_WEIGHTS,
  fsrs6InitialState,
  fsrs6NextState,
  fsrs6Retrievability,
  fsrs6SameDayStability,
} from '../src/engine/fsrs';
import {
  analyzeBehavior,
  computeItemRteFocus,
  computeLogTimeZScore,
  computeSignedResidualTime,
  createDefaultTelemetry,
  updatePersonalSpeedTau,
} from '../src/engine/behaviorTelemetry';
import {
  computeCalibrationMetrics,
  computeExamReadinessPrediction,
  computeKlInformation,
  createEapPriorLogPost,
  diffuseEapPosterior,
  eloToTheta,
  irt3plProb,
  optimalLearningTargetProb,
  summarizeEapPosterior,
  thetaToElo,
  updateEapPosterior,
} from '../src/engine/psychometrics';
import {
  applyAnswerToProgress,
  createInitialProgress,
  selectBoundedSessionQuestion,
} from '../src/engine/adaptiveEngine';
import type { AnswerHistoryEntry, PoolQuestion } from '../src/types/quiz';

function makeQuestion(overrides: Partial<PoolQuestion> = {}): PoolQuestion {
  return {
    id: overrides.id ?? 'q-1',
    topic: overrides.topic ?? 'Algorithms',
    conceptId: overrides.conceptId ?? 'quicksort_pivot',
    question: overrides.question ?? 'What is the worst-case time complexity of Quicksort?',
    codeSnippet: overrides.codeSnippet ?? null,
    options: overrides.options ?? ['O(n)', 'O(n log n)', 'O(n^2)', 'O(log n)'],
    correctIndices: overrides.correctIndices ?? [2],
    isMultiSelect: overrides.isMultiSelect ?? false,
    elo: overrides.elo ?? 1050,
    explanation: overrides.explanation ?? 'When pivot is always smallest/largest, partitions are unbalanced.',
  };
}

// ============================================================================
// 1. FSRS-6 (21 parameters, trainable decay w[20], same-day stability)
// ============================================================================

test('FSRS-6 weights have 21 parameters and retrievability satisfies R(S, S) = 0.90', () => {
  assert.equal(FSRS6_WEIGHTS.length, 21);
  assert.equal(fsrs6Retrievability(0, 10), 1);
  const rAtS = fsrs6Retrievability(10, 10);
  assert.ok(Math.abs(rAtS - 0.9) < 1e-6, `Expected R(S,S)=0.9, got ${rAtS}`);
  assert.ok(fsrs6Retrievability(30, 10) < fsrs6Retrievability(10, 10));
});

test('FSRS-6 same-day stability stays bounded and strictly positive', () => {
  const sSameAgain = fsrs6SameDayStability(4, 1);
  const sSameGood = fsrs6SameDayStability(4, 3);
  const sSameEasy = fsrs6SameDayStability(4, 4);
  assert.ok(sSameAgain > 0 && sSameAgain < 4);
  assert.ok(sSameGood >= 4);
  assert.ok(sSameEasy >= sSameGood);

  const nextSameDay = fsrs6NextState(5, 5, 0.98, 3, true);
  assert.ok(nextSameDay.stability >= 5);
  assert.ok(nextSameDay.difficulty >= 1 && nextSameDay.difficulty <= 10);

  const init = fsrs6InitialState(3);
  assert.ok(init.stability > 0);
  assert.ok(init.difficulty >= 1 && init.difficulty <= 10);
});

// ============================================================================
// 2. Wise & Kong (2005) × Baker (2004) Continuous RTE Focus
// ============================================================================

test('RTE Focus gives ~100% for engaged thinking/hesitation and drops for guessing/distraction', () => {
  const q = makeQuestion();
  const expectedMs = 20_000;

  // Hard focused thinking (1.6x expected time, 0 distraction)
  const hardThinkTel = {
    ...createDefaultTelemetry(expectedMs * 1.6),
    hoverCount: 4,
    uniqueOptionsHovered: 3,
    selectionChanges: 2,
  };
  const hardThink = analyzeBehavior(q, hardThinkTel, false, expectedMs);
  assert.ok((hardThink.rteFocusScore ?? 0) >= 0.98, `Hard thinking should score ~1.0, got ${hardThink.rteFocusScore}`);

  // Rapid guessing (1.2s on a 20s item)
  const rushTel = {
    ...createDefaultTelemetry(1_200),
    hoverCount: 0,
    uniqueOptionsHovered: 0,
  };
  const rushed = analyzeBehavior(q, rushTel, false, expectedMs);
  assert.ok((rushed.rteFocusScore ?? 1) < 0.35, `Rushed guess should score low, got ${rushed.rteFocusScore}`);

  // Distracted away (2 tab blurs, 65s total wall time vs 20s active)
  const distractedTel = {
    ...createDefaultTelemetry(expectedMs),
    tabBlurCount: 2,
    totalWallTimeMs: 65_000,
    idleMs: 45_000,
    hoverCount: 2,
    uniqueOptionsHovered: 2,
  };
  const distracted = analyzeBehavior(q, distractedTel, true, expectedMs);
  assert.ok((distracted.rteFocusScore ?? 1) < 0.65, `Distracted item should drop focus, got ${distracted.rteFocusScore}`);

  // Direct formula check
  assert.equal(computeItemRteFocus(0, 0), 1);
  assert.ok(computeItemRteFocus(0.85, 0) < 0.25);
});

// ============================================================================
// 3. van der Linden (2006) Lognormal RT + Personal Speed Tau
// ============================================================================

test('Lognormal RT z-score and personalSpeedTau adapt only on genuine attempts', () => {
  const zFaster = computeLogTimeZScore(10_000, 20_000, 0);
  const zSlower = computeLogTimeZScore(40_000, 20_000, 0);
  assert.ok(zFaster < 0);
  assert.ok(zSlower > 0);
  assert.ok(Math.abs(zFaster + zSlower) < 1e-6);

  // Genuine fast attempt shifts tau positive (faster personal reading/working speed)
  const tau1 = updatePersonalSpeedTau(0, 10_000, 20_000, 1.0);
  assert.ok(tau1 > 0);

  // Distracted or rushed attempts (low RTE focus) must NOT corrupt personalSpeedTau
  assert.equal(updatePersonalSpeedTau(tau1, 90_000, 20_000, 0.2), tau1);
  assert.equal(updatePersonalSpeedTau(tau1, 500, 20_000, 0.1), tau1);
});

// ============================================================================
// 4. Maris & van der Maas (2012) Signed Residual Time (SRT)
// ============================================================================

test('SRT orders fast correct > slow correct > 0 > slow wrong > fast wrong', () => {
  const fastCorrect = computeSignedResidualTime(true, 5_000, 20_000);
  const slowCorrect = computeSignedResidualTime(true, 18_000, 20_000);
  const slowWrong = computeSignedResidualTime(false, 18_000, 20_000);
  const fastWrong = computeSignedResidualTime(false, 5_000, 20_000);

  assert.ok(fastCorrect > slowCorrect);
  assert.ok(slowCorrect > 0);
  assert.ok(0 > slowWrong);
  assert.ok(slowWrong > fastWrong);
  assert.ok(fastCorrect <= 1 && fastWrong >= -1);
});

// ============================================================================
// 5. 41-Node 3PL-IRT Bayesian EAP Quadrature & Chang & Ying KL Information
// ============================================================================

test('3PL-IRT EAP updates move ability accurately, shrink SE, and diffuse over idle days', () => {
  assert.ok(Math.abs(thetaToElo(eloToTheta(1150)) - 1150) < 1e-6);
  assert.ok(irt3plProb(0, 0, 1.0, 0.25) > 0.6 && irt3plProb(0, 0, 1.0, 0.25) < 0.65);

  const prior = createEapPriorLogPost(eloToTheta(1000));
  const s0 = summarizeEapPosterior(prior);
  assert.ok(Math.abs(s0.elo - 1000) < 15, `Expected prior Elo near 1000, got ${s0.elo}`);

  // 5 consecutive correct answers on 1150-Elo questions
  let post = prior;
  for (let i = 0; i < 5; i++) {
    post = updateEapPosterior(post, 1150, true, 1.0, 0.25);
  }
  const sUp = summarizeEapPosterior(post);
  assert.ok(sUp.elo > s0.elo + 80, `Expected EAP to rise, got ${sUp.elo}`);
  assert.ok(sUp.eloSe < s0.eloSe, `Expected SE to shrink, got ${sUp.eloSe} vs ${s0.eloSe}`);

  // 10/10 never diverges to Infinity/NaN
  let extreme = prior;
  for (let i = 0; i < 10; i++) {
    extreme = updateEapPosterior(extreme, 1400, true, 1.0, 0.25);
  }
  const sExt = summarizeEapPosterior(extreme);
  assert.ok(Number.isFinite(sExt.elo) && sExt.elo <= 2200);
  assert.ok(Number.isFinite(sExt.eloSe) && sExt.eloSe > 0);

  // Idle diffusion increases uncertainty
  const diffused = diffuseEapPosterior(post, 14);
  const sDiff = summarizeEapPosterior(diffused);
  assert.ok(sDiff.eloSe > sUp.eloSe, `Expected SE to inflate after 14 idle days`);
});

test('Chang & Ying KL Information is finite, non-negative, and peaks near student ability', () => {
  const post = createEapPriorLogPost(eloToTheta(1100));
  const klNear = computeKlInformation(post, 1100, 0.25);
  const klTooEasy = computeKlInformation(post, 600, 0.25);
  const klTooHard = computeKlInformation(post, 1650, 0.25);

  assert.ok(Number.isFinite(klNear) && klNear > 0);
  assert.ok(klNear > klTooEasy, `Expected KL near ability (${klNear}) > too easy (${klTooEasy})`);
  assert.ok(klNear > klTooHard, `Expected KL near ability (${klNear}) > too hard (${klTooHard})`);
});

test('Wilson et al. (2019) optimal learning target probability sits near 88-89% observed for 4-option MCQ', () => {
  const pOpt = optimalLearningTargetProb('adaptive', 0.25);
  // 0.25 + 0.75 * 0.85 = 0.8875
  assert.ok(pOpt >= 0.85 && pOpt <= 0.92, `Expected ~0.8875, got ${pOpt}`);
});

// ============================================================================
// 6. Poisson-Binomial /20 Exam Readiness & ECE / Murphy Brier Decomposition
// ============================================================================

test('Poisson-Binomial /20 exam readiness is bounded, monotonic with mastery, and decays over days', () => {
  const pool: PoolQuestion[] = [
    makeQuestion({ id: 'q1', conceptId: 'c1', elo: 950 }),
    makeQuestion({ id: 'q2', conceptId: 'c2', elo: 1050 }),
    makeQuestion({ id: 'q3', conceptId: 'c3', elo: 1150 }),
    makeQuestion({ id: 'q4', conceptId: 'c4', elo: 1250 }),
  ];

  let prog = createInitialProgress(['Algorithms']);
  const predInitial = computeExamReadinessPrediction(pool, prog, 0);
  assert.ok(predInitial.expectedGrade20 >= 0 && predInitial.expectedGrade20 <= 20);
  assert.ok(predInitial.ci95Low20 <= predInitial.expectedGrade20);
  assert.ok(predInitial.expectedGrade20 <= predInitial.ci95High20);

  // Answer all 4 correctly with solid focus
  for (const q of pool) {
    const rendered = selectBoundedSessionQuestion([q], prog, 'exam_sim', []);
    assert.ok(rendered);
    const { nextProgress } = applyAnswerToProgress(
      prog,
      rendered,
      rendered.correctIndices,
      { ...createDefaultTelemetry(12_000), hoverCount: 2, uniqueOptionsHovered: 2 }
    );
    prog = nextProgress;
  }

  const predAfter = computeExamReadinessPrediction(pool, prog, 0);
  const predIn14d = computeExamReadinessPrediction(pool, prog, 14);
  assert.ok(predAfter.expectedGrade20 > predInitial.expectedGrade20);
  assert.ok(predIn14d.expectedGrade20 < predAfter.expectedGrade20);
});

test('ECE and Murphy (1973) Brier decomposition satisfy Brier ≈ Rel - Res + Unc', () => {
  const entries = [
    { predictedProb: 0.9, isCorrect: true },
    { predictedProb: 0.9, isCorrect: true },
    { predictedProb: 0.9, isCorrect: true },
    { predictedProb: 0.9, isCorrect: false },
    { predictedProb: 0.2, isCorrect: false },
    { predictedProb: 0.2, isCorrect: false },
    { predictedProb: 0.2, isCorrect: false },
    { predictedProb: 0.2, isCorrect: true },
  ] as unknown as AnswerHistoryEntry[];

  const m = computeCalibrationMetrics(entries, 5);
  assert.equal(m.sampleCount, 8);
  assert.ok(m.ece >= 0 && m.ece <= 1);
  const reconstructed = m.reliability - m.resolution + m.uncertainty;
  assert.ok(
    Math.abs(m.brier - reconstructed) < 0.02,
    `Murphy identity mismatch: brier=${m.brier}, rel-res+unc=${reconstructed}`
  );
});
