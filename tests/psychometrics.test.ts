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
  getDifficultyTier,
  updatePersonalSpeedTau,
} from '../src/engine/behaviorTelemetry';
import {
  allocateExamQuotas,
  binaryEntropy,
  binomialPmf,
  clearItemCurveCache,
  computeCalibrationMetrics,
  computeConceptOffset,
  computeConceptScoreAndInfo,
  computeEdgeMass,
  computeExamBandWeights,
  computeExamReadinessPrediction,
  computeKlInformation,
  computeMaxiMinInformation,
  computeMutualInformation,
  CONCEPT_EVIDENCE,
  convolvePmfs,
  createEapPriorLogPost,
  DEFAULT_UNCALIBRATED_EXAM_OPTIONS,
  diffuseEapPosterior,
  EAP_THETA_GRID,
  eloSdToSigmaB,
  eloToTheta,
  evaluateItemCurve,
  EXAM_PREDICTION,
  fisher3plInfo,
  fsrs6IncrementalDecay,
  getItemCurve,
  guessingFloor,
  irt3plProb,
  isValidLogPosterior,
  logPostToProbs,
  marginalized3plFisherInfo,
  marginalized3plProb,
  optimalLearningTargetProb,
  posteriorCredibleIntervalIndices,
  posteriorPredictiveProb,
  PSYCHOMETRICS,
  resolveItemSigmaB,
  summarizeEapPosterior,
  thetaToElo,
  updateConceptEvidence,
  updateEapPosterior,
} from '../src/engine/psychometrics';
import {
  applyAnswerToProgress,
  computeExpectedScore,
  computeMasteryDiagnostics,
  conceptRetrievability,
  createDefaultConceptStats,
  createInitialProgress,
  selectBoundedSessionQuestion,
  shuffleQuestionForRender,
} from '../src/engine/adaptiveEngine';
import type { AnswerHistoryEntry, PoolQuestion, UserProgress } from '../src/types/quiz';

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

// ============================================================================
// 7. Regression tests for audit bug fixes
// ============================================================================

test('FSRS-6 same-day exponent, passing-grade clamp (G>=2), difficulty damping & lapse cap', () => {
  // Same-day Again at S=30: exact formula S * exp(w17*(-2 + w18)) * S^(-w19) ≈ 8.51
  const sAgain = fsrs6SameDayStability(30, 1);
  assert.ok(sAgain > 8.0 && sAgain < 9.0, `Expected ~8.51, got ${sAgain}`);

  // Same-day Hard & Good at mature S=30 must NEVER decrease stability (py-fsrs / ts-fsrs)
  assert.ok(fsrs6SameDayStability(30, 2) >= 30);
  assert.ok(fsrs6SameDayStability(30, 3) >= 30);
  assert.ok(fsrs6SameDayStability(30, 4) >= 30);

  // Difficulty linear damping at D=6 on Again: ~8.67 instead of slamming straight to 10
  const afterMiss = fsrs6NextState(10, 6, 0.85, 1, false);
  assert.ok(
    afterMiss.difficulty > 8.4 && afterMiss.difficulty < 8.9,
    `Expected damped D≈8.67, got ${afterMiss.difficulty}`
  );

  // Cross-day lapse stability respects exact cap S * exp(-w17 * w18)
  const cap = 10 * Math.exp(-FSRS6_WEIGHTS[17] * FSRS6_WEIGHTS[18]);
  assert.ok(afterMiss.stability <= cap + 1e-9);
});

test('FSRS-6 retrievability uses real wall-clock days only (no artificial question-step decay)', () => {
  const now = Date.now();
  const stat = {
    conceptId: 'c1',
    topic: 'Algorithms',
    elo: 1100,
    rd: 150,
    attempts: 1,
    correct: 1,
    streak: 1,
    stability: 2,
    lastSeenAt: 1,
    struggleCount: 0,
    avgTimeRatio: 1,
    lastSeenTimestamp: now,
  };
  // 100 unrelated answers with 0 real time elapsed must cause ~0 decay
  const r = conceptRetrievability(stat, 101);
  assert.ok(r > 0.999, `Expected no step-based decay, got R=${r}`);
});

test('personalSpeedTau converges toward true ln(2) speed (not half) when RT = 0.5 * B', () => {
  const q = makeQuestion();
  let prog = createInitialProgress(['Algorithms']);
  const baseMs = 20_000;
  for (let i = 0; i < 40; i++) {
    const rendered = {
      ...shuffleQuestionForRender(q, 'adaptive', null),
      expectedTimeMs: baseMs,
    };
    const tel = { ...createDefaultTelemetry(baseMs * 0.5), hoverCount: 3, uniqueOptionsHovered: 2 };
    prog = applyAnswerToProgress(prog, rendered, rendered.correctIndices, tel).nextProgress;
  }
  const tau = prog.personalSpeedTau ?? 0;
  assert.ok(
    tau > 0.62 && tau <= 0.7,
    `Expected tau to converge near ln(2)≈0.693 (not 0.347), got ${tau}`
  );
});

test('readiness never awards predictor-accuracy points to an always-wrong student', () => {
  const pool = Array.from({ length: 20 }, (_, i) =>
    makeQuestion({ id: `q-${i + 1}`, conceptId: `c-${i + 1}`, elo: 950 })
  );
  let prog = createInitialProgress(['Algorithms']);
  for (let i = 0; i < 20; i++) {
    const rendered = shuffleQuestionForRender(pool[i], 'adaptive', null);
    const wrongIdx = [0, 1, 2, 3].find((idx) => !rendered.correctIndices.includes(idx))!;
    const tel = { ...createDefaultTelemetry(12_000), hoverCount: 3, uniqueOptionsHovered: 2 };
    prog = applyAnswerToProgress(prog, rendered, [wrongIdx], tel).nextProgress;
  }
  const diag = computeMasteryDiagnostics(pool, prog);
  // Step 4: headline readiness = expected exam correctness (bounded below by the 0.25 guessing floor);
  // the chance-adjusted knowledge index must collapse far below a neutral-prior student's (~50%).
  // (Not exactly 0: the N(0, 1.25^2) prior + 3PL guessing floor leave the posterior near theta ~ -3.)
  const neutralDiag = computeMasteryDiagnostics(pool, createInitialProgress(['Algorithms']));
  assert.ok(diag.knowledgeIndex < 15, `Expected low knowledge index after 0/20, got ${diag.knowledgeIndex}`);
  assert.ok(diag.knowledgeIndex < neutralDiag.knowledgeIndex / 3);
  // All-single-select bank: expected correctness = c + (1 - c) * knowledge, exactly.
  assert.ok(
    Math.abs(diag.readiness - (25 + 0.75 * diag.knowledgeIndex)) < 1e-9,
    `Expected readiness = 25 + 0.75 * knowledge, got ${diag.readiness} vs ${diag.knowledgeIndex}`
  );
  assert.ok(diag.readiness < neutralDiag.readiness);
  assert.ok(
    diag.examPrediction.passProb < 0.15,
    `Expected low pass probability after 0/20, got ${diag.examPrediction.passProb}`
  );
  assert.ok(diag.examPrediction.passProb < neutralDiag.examPrediction.passProb / 4);
});

test('variance-preserving EAP diffusion injects exact interior variance for 1-day idle gap', () => {
  // Narrow interior spike at theta = 0 (index 20)
  const spike = Array.from({ length: 41 }, (_, k) => (k === 20 ? 0 : -60));
  const after1d = diffuseEapPosterior(spike, 1, 0.08);
  const summary = summarizeEapPosterior(after1d);
  const variance = summary.se * summary.se;
  assert.ok(
    Math.abs(variance - 0.0064) < 0.0005,
    `Expected interior 1-day variance ≈ 0.0064, got ${variance}`
  );
  assert.ok(Math.abs(summary.theta) < 1e-6, `Symmetric interior diffusion must preserve mean`);
});

test('3PL Fisher info, unified guessing floor, and incremental decay behave accurately', () => {
  assert.equal(guessingFloor(false), 0.25);
  assert.equal(guessingFloor(true), 0.1);
  assert.ok(Math.abs(computeExpectedScore(1000, 1000, true) - 0.55) < 1e-9);
  assert.equal(fisher3plInfo(0.25, 0.25), 0);
  // At c=0.25, P=0.90 is far more informative than near-guessing P=0.26
  assert.ok(fisher3plInfo(0.9, 0.25) > fisher3plInfo(0.26, 0.25) * 100);
  // Incremental decay equals 1.0 at daysAhead=0 and decays strictly for daysAhead>0
  assert.equal(fsrs6IncrementalDecay(5, 0, 10), 1);
  assert.ok(fsrs6IncrementalDecay(5, 7, 10) < 1);
});

// ============================================================================
// 8. Step 1 (v2) — Canonical Bayesian 3PL Core, Lazy Curve Cache & MI
// ============================================================================

test('PSYCHOMETRICS canonical 3PL matches base-10 Elo exactly across single/multi, fractional & extreme Elos', () => {
  assert.equal(PSYCHOMETRICS.ELO_CENTER, 1200);
  assert.equal(PSYCHOMETRICS.ELO_SCALE, 200);
  assert.equal(PSYCHOMETRICS.DISCRIMINATION, Math.LN10 / 2);
  assert.equal(PSYCHOMETRICS.GUESS_SINGLE, 0.25);
  assert.equal(PSYCHOMETRICS.GUESS_MULTI, 0.1);

  const elos = [200, 400, 850, 1000.5, 1200, 1347.25, 1550, 2000, 2400];
  for (const studentElo of elos) {
    for (const qElo of elos) {
      for (const isMulti of [false, true]) {
        const c = guessingFloor(isMulti);
        const pIrt = irt3plProb(
          eloToTheta(studentElo),
          eloToTheta(qElo),
          PSYCHOMETRICS.DISCRIMINATION,
          c
        );
        const pElo = computeExpectedScore(qElo, studentElo, isMulti);
        assert.ok(
          Math.abs(pIrt - pElo) < 1e-12,
          `Mismatch at E=${studentElo}, q=${qElo}, multi=${isMulti}: irt=${pIrt} vs elo=${pElo}`
        );
      }
    }
  }
});

test('Known-point 3PL fixtures and +400 Elo 10:1 latent odds convention', () => {
  const cases: Array<[number, number, boolean, number]> = [
    [1200, 1200, false, 0.625],
    [1200, 1200, true, 0.55],
    [1600, 1200, false, 10.25 / 11], // 0.93181818...
    [800, 1200, false, 3.5 / 11], // 0.31818182...
    [1600, 1200, true, 10.1 / 11], // 0.91818182...
    [800, 1200, true, 2.0 / 11], // 0.18181818...
  ];
  for (const [studentElo, qElo, isMulti, expected] of cases) {
    const p = irt3plProb(
      eloToTheta(studentElo),
      eloToTheta(qElo),
      PSYCHOMETRICS.DISCRIMINATION,
      guessingFloor(isMulti)
    );
    assert.ok(
      Math.abs(p - expected) < 1e-12,
      `Fixture E=${studentElo}, q=${qElo}, multi=${isMulti}: got ${p}, expected ${expected}`
    );
  }

  // +400 Elo yields exact 10:1 guessing-adjusted latent odds u / (1 - u) = 10
  for (const isMulti of [false, true]) {
    const c = guessingFloor(isMulti);
    const p = irt3plProb(eloToTheta(1600), eloToTheta(1200), PSYCHOMETRICS.DISCRIMINATION, c);
    const u = (p - c) / (1 - c);
    assert.ok(Math.abs(u / (1 - u) - 10) < 1e-12);
  }
});

test('Neutral EAP prior defaults, zero-weight update no-op, and edge-mass diagnostic', () => {
  const defaultPrior = createEapPriorLogPost();
  const sDefault = summarizeEapPosterior(defaultPrior);
  const sUndefined = summarizeEapPosterior(undefined);
  assert.equal(sDefault.elo, 1200);
  assert.ok(Math.abs(sDefault.theta) < 1e-12);
  assert.ok(Math.abs(sDefault.se - 1.25) < 0.02);
  assert.deepEqual(sUndefined, sDefault);

  // Zero evidence weight must leave posterior bit-for-bit unchanged
  const updatedZero = updateEapPosterior(defaultPrior, 1550, false, 0);
  assert.deepEqual(updatedZero, defaultPrior);

  // Neutral prior has low edge mass; extreme all-correct history piles up at right edge
  assert.ok(computeEdgeMass(defaultPrior) < 0.05);
  let extreme = defaultPrior;
  for (let i = 0; i < 25; i++) {
    extreme = updateEapPosterior(extreme, 1550, true, 1.0, 0.25);
  }
  assert.ok(
    computeEdgeMass(extreme) >= 0.05,
    `Expected edge pile-up >= 0.05 after 25 wins at 1550, got ${computeEdgeMass(extreme)}`
  );
});

test('Lazy ItemCurve cache, 3-point Gauss-Hermite difficulty quadrature, posteriorPredictiveProb & MI', () => {
  clearItemCurveCache();
  const c1 = getItemCurve(1234.5, false, 0);
  const c2 = getItemCurve(1234.5, false, 0);
  assert.strictEqual(c1, c2, 'identical parameters must reuse cached ItemCurve');

  const cMulti = getItemCurve(1234.5, true, 0);
  assert.notStrictEqual(c1, cMulti);

  // 3-point Gauss-Hermite (sigmaB = 0.40) preserves symmetry at theta=b and flattens off-center
  const cExact = getItemCurve(1200, false, 0);
  const cUncertain = getItemCurve(1200, false, 0.4);
  assert.ok(Math.abs(cUncertain.p[20] - 0.625) < 1e-12);
  assert.ok(cUncertain.p[30] < cExact.p[30]);
  assert.ok(cUncertain.p[10] > cExact.p[10]);

  // Degenerate spike at theta=0: posteriorPredictiveProb === pointwise 3PL and MI === 0
  const spike = Array.from({ length: 41 }, (_, k) => (k === 20 ? 0 : -60));
  const pSpike = posteriorPredictiveProb(spike, 1400, false);
  const pPoint = irt3plProb(0, eloToTheta(1400), PSYCHOMETRICS.DISCRIMINATION, 0.25);
  assert.ok(Math.abs(pSpike - pPoint) < 1e-12);
  assert.ok(computeMutualInformation(spike, 1200, false) < 1e-12);

  // Under uncertain neutral prior, MI is bounded by ln(2) and peaks near prior ability
  const prior = createEapPriorLogPost();
  const miNear = computeMutualInformation(prior, 1200, false);
  const miEasy = computeMutualInformation(prior, 500, false);
  const miHard = computeMutualInformation(prior, 1900, false);
  assert.ok(miNear > 0 && miNear <= Math.LN2);
  assert.ok(miNear > miEasy && miNear > miHard);

  // Marginalized curve MI also works smoothly and stays in [0, ln 2]
  const miUncertain = computeMutualInformation(prior, 1200, false, 0.4);
  assert.ok(miUncertain > 0 && miUncertain < miNear);

  // Endpoint-safe binary entropy
  assert.equal(binaryEntropy(0), 0);
  assert.equal(binaryEntropy(1), 0);
  assert.ok(Math.abs(binaryEntropy(0.5) - Math.LN2) < 1e-12);

  // Fisher scaling: a = ln(10)/2 yields a^2 ≈ 1.32547x information of a = 1 at same p
  const ratio = fisher3plInfo(0.72, 0.25) / fisher3plInfo(0.72, 0.25, 1.0);
  assert.ok(Math.abs(ratio - PSYCHOMETRICS.DISCRIMINATION ** 2) < 1e-12);
});

test('Astra Step 1 remarks: corrupted posterior fallback & exact two-node MI identity', () => {
  // 1) Corrupted log-posterior (NaN, null, wrong length) falls back safely to neutral prior
  const neutralSummary = summarizeEapPosterior(createEapPriorLogPost());
  const withNaN = createEapPriorLogPost();
  withNaN[10] = Number.NaN;
  const withNull = createEapPriorLogPost() as unknown as number[];
  (withNull as unknown[])[5] = null;

  assert.equal(isValidLogPosterior(withNaN), false);
  assert.equal(isValidLogPosterior(withNull), false);
  assert.equal(isValidLogPosterior([0, 0, 0]), false);
  assert.deepEqual(summarizeEapPosterior(withNaN), neutralSummary);
  assert.deepEqual(summarizeEapPosterior(withNull), neutralSummary);

  const probsFromCorrupt = logPostToProbs(withNaN);
  let probSum = 0;
  for (let k = 0; k < probsFromCorrupt.length; k++) {
    assert.ok(Number.isFinite(probsFromCorrupt[k]) && probsFromCorrupt[k] >= 0);
    probSum += probsFromCorrupt[k];
  }
  assert.ok(Math.abs(probSum - 1) < 1e-12);

  // 2) Exact two-node equal-mass Mutual Information identity:
  //    H((p1 + p2) / 2) - (H(p1) + H(p2)) / 2 === 0.5 * KL(p1 || pbar) + 0.5 * KL(p2 || pbar)
  const idx1 = 10; // theta = -2.0
  const idx2 = 30; // theta = +2.0
  const twoNodeProbs = new Float64Array(41);
  twoNodeProbs[idx1] = 0.5;
  twoNodeProbs[idx2] = 0.5;

  const curve = getItemCurve(1250, false, 0);
  const p1 = curve.p[idx1];
  const p2 = curve.p[idx2];
  const pBar = 0.5 * (p1 + p2);

  const kl = (p: number, q: number): number =>
    p * Math.log(p / q) + (1 - p) * Math.log((1 - p) / (1 - q));
  const expectedMiFromEntropy = binaryEntropy(pBar) - 0.5 * (binaryEntropy(p1) + binaryEntropy(p2));
  const expectedMiFromKl = 0.5 * kl(p1, pBar) + 0.5 * kl(p2, pBar);

  const { meanP, mutualInformation } = evaluateItemCurve(twoNodeProbs, curve);
  assert.ok(Math.abs(meanP - pBar) < 1e-12);
  assert.ok(Math.abs(mutualInformation - expectedMiFromEntropy) < 1e-12);
  assert.ok(Math.abs(mutualInformation - expectedMiFromKl) < 1e-12);

  // Also check via log-posterior wrapper
  const twoNodeLogPost = Array.from({ length: 41 }, (_, k) =>
    k === idx1 || k === idx2 ? Math.log(0.5) : -60
  );
  const miViaWrapper = computeMutualInformation(twoNodeLogPost, 1250, false);
  assert.ok(Math.abs(miViaWrapper - expectedMiFromKl) < 1e-12);
});

// ============================================================================
// 9. Step 3 (v2) — Regularized Concept Evidence (rho = 0.85, lambda = 2.0)
// ============================================================================

test('Step 3: concept evidence decay matches exact numerical fixture and stays bounded', () => {
  assert.equal(CONCEPT_EVIDENCE.DECAY_RHO, 0.85);
  assert.equal(CONCEPT_EVIDENCE.REGULARIZATION_LAMBDA, 2.0);

  // Exact Astra §5.2 C fixture: G=2, I=1, rho=0.85, score=-0.5, info=0.1 -> G'=1.2, I'=0.95
  const updated = updateConceptEvidence({ scoreSum: 2, informationSum: 1 }, -0.5, 0.1, 1.0, 0.85);
  assert.ok(Math.abs(updated.scoreSum - 1.2) < 1e-12);
  assert.ok(Math.abs(updated.informationSum - 0.95) < 1e-12);

  // Regularization lambda is never decayed
  const expectedOffset = 1.2 / (2.0 + 0.95);
  assert.ok(Math.abs(computeConceptOffset(updated.scoreSum, updated.informationSum) - expectedOffset) < 1e-12);

  // Zero weight is an exact no-op (never decays on assisted retries or invalid attempts)
  const unchanged = updateConceptEvidence({ scoreSum: 2, informationSum: 1 }, -0.5, 0.1, 0, 0.85);
  assert.deepEqual(unchanged, { scoreSum: 2, informationSum: 1 });

  // Infinite-history boundedness under rho = 0.85
  let acc = { scoreSum: 0, informationSum: 0 };
  for (let i = 0; i < 200; i++) {
    const { score, information } = computeConceptScoreAndInfo(0, 1200, true, false);
    acc = updateConceptEvidence(acc, score, information, 1.0, 0.85);
  }
  const singleStep = computeConceptScoreAndInfo(0, 1200, true, false);
  const geometricLimitG = singleStep.score / (1 - 0.85);
  const geometricLimitI = singleStep.information / (1 - 0.85);
  assert.ok(Number.isFinite(acc.scoreSum) && Math.abs(acc.scoreSum - geometricLimitG) < 1e-9);
  assert.ok(Number.isFinite(acc.informationSum) && Math.abs(acc.informationSum - geometricLimitI) < 1e-9);
});

test('Step 3: pointwise 3PL concept gradient matches numerical log-likelihood derivative & E[g^2] = I', () => {
  const eps = 1e-6;
  const thetas = [-1.5, 0, 1.2];
  const itemElos = [900, 1200, 1500];

  for (const theta of thetas) {
    for (const qElo of itemElos) {
      for (const isMulti of [false, true]) {
        const c = guessingFloor(isMulti);
        const b = eloToTheta(qElo);
        const a = PSYCHOMETRICS.DISCRIMINATION;

        const res1 = computeConceptScoreAndInfo(theta, qElo, true, isMulti);
        const res0 = computeConceptScoreAndInfo(theta, qElo, false, isMulti);

        // Numerical derivative of log P(theta) and log(1 - P(theta))
        const pPlus = irt3plProb(theta + eps, b, a, c);
        const pMinus = irt3plProb(theta - eps, b, a, c);
        const numGrad1 = (Math.log(pPlus) - Math.log(pMinus)) / (2 * eps);
        const numGrad0 = (Math.log(1 - pPlus) - Math.log(1 - pMinus)) / (2 * eps);

        assert.ok(
          Math.abs(res1.score - numGrad1) < 1e-6,
          `grad(y=1) mismatch at theta=${theta}, q=${qElo}, multi=${isMulti}: ${res1.score} vs ${numGrad1}`
        );
        assert.ok(
          Math.abs(res0.score - numGrad0) < 1e-6,
          `grad(y=0) mismatch at theta=${theta}, q=${qElo}, multi=${isMulti}: ${res0.score} vs ${numGrad0}`
        );

        // Bartlett's second identity: E[g^2] = p * g(1)^2 + (1 - p) * g(0)^2 === Fisher Info I
        const expectedSq = res1.p * res1.score * res1.score + (1 - res1.p) * res0.score * res0.score;
        assert.ok(
          Math.abs(expectedSq - res1.information) < 1e-12,
          `Bartlett identity mismatch: E[g^2]=${expectedSq} vs I=${res1.information}`
        );
        assert.equal(res1.information, res0.information);
      }
    }
  }
});


// ============================================================================
// 10. Step 4 (v2) — Blueprint Quotas, Exact Exam Predictive PMF & +7d Imputation
// ============================================================================

const STEP4_NOW = Date.UTC(2026, 11, 18, 12, 0, 0);

function buildStratifiedPool(
  topicCount: number,
  conceptsPerTopic: number,
  twinsPerConcept = 2,
  eloFor: (t: number, c: number, k: number) => number = (_t, c, k) => 1000 + 100 * ((c + k) % 4)
): PoolQuestion[] {
  const pool: PoolQuestion[] = [];
  for (let t = 0; t < topicCount; t++) {
    for (let c = 0; c < conceptsPerTopic; c++) {
      for (let k = 0; k < twinsPerConcept; k++) {
        pool.push(
          makeQuestion({
            id: `t${t}-c${c}-q${k}`,
            topic: `Topic ${String(t).padStart(2, '0')}`,
            conceptId: `t${t}-c${c}`,
            elo: eloFor(t, c, k),
            isMultiSelect: (c + k) % 5 === 0,
          })
        );
      }
    }
  }
  return pool;
}

function withTopicPosterior(
  progress: UserProgress,
  topic: string,
  logPost: number[],
  answered = 10
): UserProgress {
  const s = summarizeEapPosterior(logPost);
  return {
    ...progress,
    topicStats: {
      ...progress.topicStats,
      [topic]: {
        elo: s.elo,
        rd: s.eloSe,
        answered,
        correct: Math.round(answered / 2),
        lastAskedAt: 0,
        eapLogPost: logPost,
        eapModelVersion: 2,
      },
    },
  };
}

function pmfMoments(pmf: readonly number[]): { sum: number; mean: number; variance: number } {
  let sum = 0;
  let mean = 0;
  for (let x = 0; x < pmf.length; x++) {
    sum += pmf[x];
    mean += x * pmf[x];
  }
  let variance = 0;
  for (let x = 0; x < pmf.length; x++) variance += pmf[x] * (x - mean) ** 2;
  return { sum, mean, variance };
}

test('Step 4: capacity-constrained largest-remainder quotas (6 topics, 25 topics, 16 concepts, saturation)', () => {
  // 6 equal topics with ample capacity -> [4,4,3,3,3,3]
  const six = ['A', 'B', 'C', 'D', 'E', 'F'];
  const caps6 = Object.fromEntries(six.map((t) => [t, 10]));
  const a6 = allocateExamQuotas(six, caps6, 20);
  assert.deepEqual(six.map((t) => a6.quotas[t]), [4, 4, 3, 3, 3, 3]);
  assert.equal(a6.actualN, 20);
  assert.equal(a6.isShortened, false);

  // Rotating tie-break moves the two extra seats without changing the multiset
  const a6rot = allocateExamQuotas(six, caps6, 20, { tieBreakOffset: 2 });
  assert.deepEqual(six.map((t) => a6rot.quotas[t]), [3, 3, 4, 4, 3, 3]);

  // Historically underrepresented topics win remainder ties first
  const a6exp = allocateExamQuotas(six, caps6, 20, { priorExposureCounts: { A: 3, B: 3 } });
  assert.equal(a6exp.quotas.A, 3);
  assert.equal(a6exp.quotas.B, 3);
  assert.equal(a6exp.quotas.C + a6exp.quotas.D, 8);

  // 25 equal topics -> exactly 20 distinct topics with 1 item each, no forced minimum for all 25
  const t25 = Array.from({ length: 25 }, (_, i) => `T${i}`);
  const a25 = allocateExamQuotas(t25, Object.fromEntries(t25.map((t) => [t, 3])), 20);
  const q25 = t25.map((t) => a25.quotas[t]);
  assert.equal(q25.filter((q) => q === 1).length, 20);
  assert.equal(q25.filter((q) => q === 0).length, 5);
  assert.equal(a25.actualN, 20);

  // 16 distinct concepts total -> shortened 16-item form, every concept used once
  const t4 = ['A', 'B', 'C', 'D'];
  const a16 = allocateExamQuotas(t4, { A: 4, B: 4, C: 4, D: 4 }, 20);
  assert.equal(a16.actualN, 16);
  assert.equal(a16.isShortened, true);
  assert.deepEqual(t4.map((t) => a16.quotas[t]), [4, 4, 4, 4]);

  // Capacity saturation redistributes excess: A has 1 concept, B/C share remaining 19
  const aSat = allocateExamQuotas(['A', 'B', 'C'], { A: 1, B: 30, C: 30 }, 20);
  assert.equal(aSat.quotas.A, 1);
  assert.equal(aSat.quotas.B + aSat.quotas.C, 19);
  assert.ok(Math.abs(aSat.quotas.B - aSat.quotas.C) <= 1);

  // Explicit blueprint weights are honored (2:1:1 -> 10/5/5)
  const aW = allocateExamQuotas(['A', 'B', 'C'], { A: 20, B: 20, C: 20 }, 20, {
    weights: { A: 2, B: 1, C: 1 },
  });
  assert.deepEqual([aW.quotas.A, aW.quotas.B, aW.quotas.C], [10, 5, 5]);

  // Invariants across random capacity configurations
  for (let trial = 0; trial < 50; trial++) {
    const topics = Array.from({ length: 1 + (trial % 9) }, (_, i) => `X${i}`);
    const caps = Object.fromEntries(topics.map((t, i) => [t, (trial * 7 + i * 3) % 6]));
    const alloc = allocateExamQuotas(topics, caps, 20);
    let sum = 0;
    let capSum = 0;
    for (const t of topics) {
      assert.ok(alloc.quotas[t] >= 0 && alloc.quotas[t] <= caps[t]);
      sum += alloc.quotas[t];
      capSum += caps[t];
    }
    assert.equal(sum, alloc.actualN);
    assert.equal(alloc.actualN, Math.min(20, capSum));
  }
});

test('Step 4: exact binomial PMF & convolution primitives', () => {
  const b = binomialPmf(20, 0.37);
  const m = pmfMoments(Array.from(b));
  assert.ok(Math.abs(m.sum - 1) < 1e-12);
  assert.ok(Math.abs(m.mean - 20 * 0.37) < 1e-10);
  assert.ok(Math.abs(m.variance - 20 * 0.37 * 0.63) < 1e-10);
  assert.deepEqual(Array.from(binomialPmf(5, 0)), [1, 0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(binomialPmf(5, 1)), [0, 0, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(binomialPmf(0, 0.4)), [1]);

  // Bin(3, p) * Bin(4, p) = Bin(7, p)
  const conv = convolvePmfs(binomialPmf(3, 0.6), binomialPmf(4, 0.6));
  const direct = binomialPmf(7, 0.6);
  for (let x = 0; x <= 7; x++) assert.ok(Math.abs(conv[x] - direct[x]) < 1e-12);
});

test('Step 4: exam PMF sums to 1, quantiles in [0, 20], moments & pass probability consistent', () => {
  const pool = buildStratifiedPool(6, 5);
  let prog = createInitialProgress(extractTopicsLocal(pool));
  prog = withTopicPosterior(prog, 'Topic 00', createEapPriorLogPost(0.8, 0.5), 12);
  prog = withTopicPosterior(prog, 'Topic 03', createEapPriorLogPost(-0.6, 0.7), 9);

  const pred = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });
  assert.equal(pred.examLength, 20);
  assert.equal(pred.pmf.length, 21);
  const m = pmfMoments(pred.pmf);
  assert.ok(Math.abs(m.sum - 1) < 1e-9, `PMF mass ${m.sum}`);
  assert.ok(Math.abs(pred.expectedGrade20 - Number(m.mean.toFixed(1))) < 0.051);
  assert.ok(Math.abs(pred.std20 - Number(Math.sqrt(m.variance).toFixed(2))) < 0.006);
  assert.ok(pred.rangeLow20 >= 0 && pred.rangeHigh20 <= 20);
  assert.ok(pred.rangeLow20 <= pred.median20 && pred.median20 <= pred.rangeHigh20);
  assert.equal(pred.ci95Low20, pred.rangeLow20);
  assert.equal(pred.ci95High20, pred.rangeHigh20);

  let pass = 0;
  for (let x = 10; x <= 20; x++) pass += pred.pmf[x];
  assert.ok(Math.abs(pred.passProb - pass) < 1e-12);
  assert.ok(pred.knowledgeIndexPct <= pred.estimatedScorePct + 1e-9);
  assert.deepEqual(Object.values(pred.topicQuotas).sort(), [3, 3, 3, 3, 4, 4]);
});

test('Step 4: single-topic PMF reproduces law of total variance over the 41-node posterior', () => {
  const pool = buildStratifiedPool(1, 25, 1);
  const logPost = createEapPriorLogPost(0.3, 0.9);
  let prog = createInitialProgress(['Topic 00']);
  prog = withTopicPosterior(prog, 'Topic 00', logPost);
  const pred = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });
  assert.equal(pred.examLength, 20);

  // Reference: X | theta_k ~ Bin(20, q_k), q_k = blueprint-weighted mean of the
  // 25 distinct concepts' 3PL curves (25/50/25 over easy/medium/hard bands; the
  // quota of 20 leaves all bands — 7 easy / 12 medium / 6 hard concepts — uncapped).
  const probs = logPostToProbs(logPost);
  const byBand: Record<'easy' | 'medium' | 'hard', PoolQuestion[]> = {
    easy: [],
    medium: [],
    hard: [],
  };
  for (const q of pool) byBand[getDifficultyTier(q.elo)].push(q);
  assert.equal(byBand.easy.length, 7);
  assert.equal(byBand.medium.length, 12);
  assert.equal(byBand.hard.length, 6);
  const bandShare = { easy: 0.25, medium: 0.5, hard: 0.25 } as const;
  let mu = 0;
  let second = 0;
  for (let k = 0; k < 41; k++) {
    let qk = 0;
    for (const band of ['easy', 'medium', 'hard'] as const) {
      const items = byBand[band];
      qk +=
        (bandShare[band] *
          items.reduce((s, q) => s + getItemCurve(q.elo, q.isMultiSelect).p[k], 0)) /
        items.length;
    }
    const muK = 20 * qk;
    const vK = 20 * qk * (1 - qk);
    mu += probs[k] * muK;
    second += probs[k] * (vK + muK * muK);
  }
  const V = second - mu * mu;
  const m = pmfMoments(pred.pmf);
  assert.ok(Math.abs(m.mean - mu) < 1e-9);
  assert.ok(Math.abs(m.variance - V) < 1e-9);

  // Shared ability uncertainty strictly widens the distribution vs a plug-in binomial
  const pBar = mu / 20;
  assert.ok(V > 20 * pBar * (1 - pBar));
});

test('Step 4: duplicating every question in the bank does NOT change or narrow the forecast', () => {
  const pool = buildStratifiedPool(5, 6, 2);
  const duplicated = [
    ...pool,
    ...pool.map((q) => ({ ...q, id: `${q.id}-dup` })),
    ...pool.map((q) => ({ ...q, id: `${q.id}-dup2` })),
  ];
  let prog = createInitialProgress(extractTopicsLocal(pool));
  prog = withTopicPosterior(prog, 'Topic 01', createEapPriorLogPost(0.5, 0.6));

  const base = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });
  const dup = computeExamReadinessPrediction(duplicated, prog, 0, { nowMs: STEP4_NOW });
  assert.equal(dup.examLength, base.examLength);
  assert.equal(dup.expectedGrade20, base.expectedGrade20);
  assert.equal(dup.rangeLow20, base.rangeLow20);
  assert.equal(dup.rangeHigh20, base.rangeHigh20);
  assert.equal(dup.std20, base.std20);
  for (let x = 0; x < base.pmf.length; x++) {
    assert.ok(Math.abs(dup.pmf[x] - base.pmf[x]) < 1e-12);
  }

  // Bank size no longer drives the interval: a 10x larger bank of the same item mix keeps N = 20
  const bigPool = buildStratifiedPool(5, 60, 2);
  const big = computeExamReadinessPrediction(bigPool, createInitialProgress(extractTopicsLocal(bigPool)), 0, {
    nowMs: STEP4_NOW,
  });
  assert.equal(big.examLength, 20);
  assert.ok(big.rangeHigh20 - big.rangeLow20 >= 4, 'A 20-item exam cannot become near-deterministic');
});

test('Step 4: certain all-correct probabilities give exactly 20.0/20 with zero variance', () => {
  const pool = buildStratifiedPool(2, 12, 1, () => -6000);
  const spikeTop = Array.from({ length: 41 }, (_, k) => (k === 40 ? 0 : -60));
  let prog = createInitialProgress(extractTopicsLocal(pool));
  prog = withTopicPosterior(prog, 'Topic 00', spikeTop);
  prog = withTopicPosterior(prog, 'Topic 01', spikeTop);
  const pred = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });
  assert.equal(pred.expectedGrade20, 20);
  assert.equal(pred.std20, 0);
  assert.equal(pred.rangeLow20, 20);
  assert.equal(pred.rangeHigh20, 20);
  assert.ok(Math.abs(pred.passProb - 1) < 1e-9);
  assert.ok(pred.pmf[20] > 1 - 1e-9);
});

test('Step 4: 16-concept bank yields a 16-item short form scored out of 20', () => {
  const pool = buildStratifiedPool(4, 4, 3);
  const pred = computeExamReadinessPrediction(pool, createInitialProgress(extractTopicsLocal(pool)), 0, {
    nowMs: STEP4_NOW,
  });
  assert.equal(pred.examLength, 16);
  assert.equal(pred.isShortened, true);
  assert.equal(pred.pmf.length, 17);
  assert.ok(pred.rangeHigh20 <= 20 && pred.rangeLow20 >= 0);
});

test('Step 4: equal retention gives coverage-invariant +7d decline (no low-coverage paradox)', () => {
  const pool = buildStratifiedPool(3, 10, 2);
  const topics = extractTopicsLocal(pool);
  const conceptIds = [...new Set(pool.map((q) => q.conceptId))];
  const S = EXAM_PREDICTION.RETENTION_PRIOR_STABILITY_DAYS;

  const withCoverage = (fraction: number): UserProgress => {
    let prog = createInitialProgress(topics);
    for (const t of topics) prog = withTopicPosterior(prog, t, createEapPriorLogPost(0.4, 0.6), 20);
    const conceptStats = { ...prog.conceptStats };
    // Seen concepts spread evenly across topics, identical stability & review time
    const seen = conceptIds.filter((_, i) => i % 10 < Math.round(fraction * 10));
    for (const cid of seen) {
      const topic = pool.find((q) => q.conceptId === cid)!.topic;
      conceptStats[cid] = {
        ...createDefaultConceptStats(cid, topic),
        attempts: 1,
        correct: 1,
        stability: S,
        lastSeenTimestamp: STEP4_NOW,
        status: 'promising',
      };
    }
    return { ...prog, conceptStats };
  };

  const results = [0.2, 0.5, 1.0].map((f) => {
    const prog = withCoverage(f);
    return {
      today: computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW }),
      in7d: computeExamReadinessPrediction(pool, prog, 7, { nowMs: STEP4_NOW }),
    };
  });

  for (const r of results) {
    assert.ok(r.in7d.meanProb < r.today.meanProb, '+7d forecast must decline without study');
  }
  const declines = results.map((r) => r.today.meanProb - r.in7d.meanProb);
  assert.ok(Math.abs(declines[0] - declines[1]) < 1e-12, `declines ${declines}`);
  assert.ok(Math.abs(declines[1] - declines[2]) < 1e-12, `declines ${declines}`);

  // Today's forecast is unaffected by the retention model
  assert.ok(Math.abs(results[0].today.meanProb - results[2].today.meanProb) < 1e-12);
  assert.equal(results[0].today.insufficientRetentionData, false);
});

// ============================================================================
// 10b. Scientific fix (2026-12-22) — blueprint-weighted exam PMF (Fix A)
// ============================================================================

function buildBandPool(easyCount: number, mediumCount: number, hardCount: number): PoolQuestion[] {
  const pool: PoolQuestion[] = [];
  const add = (prefix: string, elo: number, n: number) => {
    for (let c = 0; c < n; c++) {
      pool.push(
        makeQuestion({
          id: `${prefix}-${c}`,
          topic: 'Topic 00',
          conceptId: `${prefix}-c${c}`,
          elo,
        })
      );
    }
  };
  add('e', 1000, easyCount);
  add('m', 1150, mediumCount);
  add('h', 1300, hardCount);
  return pool;
}

test('computeExamBandWeights: blueprint, empty and capped tiers', () => {
  const full = computeExamBandWeights({ easy: 10, medium: 10, hard: 10 }, 5);
  assert.ok(Math.abs(full.easy - 0.25) < 1e-12);
  assert.ok(Math.abs(full.medium - 0.5) < 1e-12);
  assert.ok(Math.abs(full.hard - 0.25) < 1e-12);

  const noHard = computeExamBandWeights({ easy: 10, medium: 10, hard: 0 }, 5);
  assert.ok(Math.abs(noHard.easy - 1 / 3) < 1e-12);
  assert.ok(Math.abs(noHard.medium - 2 / 3) < 1e-12);
  assert.equal(noHard.hard, 0);

  // Scarce hard tier capped at 1/5; excess redistributed in blueprint proportion
  const scarceHard = computeExamBandWeights({ easy: 8, medium: 8, hard: 1 }, 5);
  assert.ok(Math.abs(scarceHard.easy - 4 / 15) < 1e-12);
  assert.ok(Math.abs(scarceHard.medium - 8 / 15) < 1e-12);
  assert.ok(Math.abs(scarceHard.hard - 0.2) < 1e-12);

  const tiny = computeExamBandWeights({ easy: 1, medium: 1, hard: 1 }, 3);
  assert.ok(Math.abs(tiny.easy - 1 / 3) < 1e-12);
  assert.ok(Math.abs(tiny.medium - 1 / 3) < 1e-12);
  assert.ok(Math.abs(tiny.hard - 1 / 3) < 1e-12);

  const zero = computeExamBandWeights({ easy: 10, medium: 10, hard: 10 }, 0);
  assert.deepEqual(zero, { easy: 0, medium: 0, hard: 0 });

  for (const w of [full, noHard, scarceHard, tiny]) {
    assert.ok(Math.abs(w.easy + w.medium + w.hard - 1) < 1e-12);
  }
});

test('Fix A: exam PMF ignores pool tier mix (blueprint weighting)', () => {
  const small = buildBandPool(20, 20, 20);
  const big = buildBandPool(40, 20, 20);
  const prog = createInitialProgress(['Topic 00']);
  const predSmall = computeExamReadinessPrediction(small, prog, 0, { nowMs: STEP4_NOW });
  const predBig = computeExamReadinessPrediction(big, prog, 0, { nowMs: STEP4_NOW });
  assert.equal(predSmall.examLength, 20);
  assert.equal(predBig.examLength, 20);
  assert.equal(predBig.pmf.length, predSmall.pmf.length);
  for (let x = 0; x < predSmall.pmf.length; x++) {
    assert.ok(Math.abs(predBig.pmf[x] - predSmall.pmf[x]) < 1e-10, `pmf[${x}]`);
  }
  assert.equal(predBig.expectedGrade20, predSmall.expectedGrade20);
  assert.equal(predBig.std20, predSmall.std20);

  // The +7d retention branch must be tier-mix invariant too
  const small7 = computeExamReadinessPrediction(small, prog, 7, { nowMs: STEP4_NOW });
  const big7 = computeExamReadinessPrediction(big, prog, 7, { nowMs: STEP4_NOW });
  for (let x = 0; x < small7.pmf.length; x++) {
    assert.ok(Math.abs(big7.pmf[x] - small7.pmf[x]) < 1e-10, `+7d pmf[${x}]`);
  }
});

test('Fix A: exam PMF ignores same-Elo twins within a concept', () => {
  const pool = buildBandPool(20, 20, 20);
  const firstEasy = pool.find((q) => q.conceptId === 'e-c0')!;
  const extended = [...pool, { ...firstEasy, id: 'e-c0-twin2' }];
  const prog = createInitialProgress(['Topic 00']);
  const base = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });
  const dup = computeExamReadinessPrediction(extended, prog, 0, { nowMs: STEP4_NOW });
  assert.equal(dup.examLength, base.examLength);
  for (let x = 0; x < base.pmf.length; x++) {
    assert.ok(Math.abs(dup.pmf[x] - base.pmf[x]) < 1e-10, `pmf[${x}]`);
  }
});

test('Fix A: expected meanProb matches the 25/50/25 blueprint mean of the 3PL curves', () => {
  const pool = buildBandPool(20, 20, 20);
  const logPost = createEapPriorLogPost(0.4, 0.7);
  const prog = withTopicPosterior(createInitialProgress(['Topic 00']), 'Topic 00', logPost);
  const pred = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });

  // Independent derivation: E[X] = sum_k pi_k * 20 * q_k with
  // q_k = 0.25*P(1000) + 0.5*P(1150) + 0.25*P(1300) under the single-select
  // 3PL curve P(theta) = c + (1-c)/(1+exp(-a*(theta - (elo-1200)/200))), c = 0.25.
  const probs = logPostToProbs(logPost);
  const a = Math.LN10 / 2;
  const c = 0.25;
  const pAt = (elo: number, th: number) =>
    c + (1 - c) / (1 + Math.exp(-a * (th - (elo - 1200) / 200)));
  let meanX = 0;
  for (let k = 0; k < EAP_THETA_GRID.length; k++) {
    const th = EAP_THETA_GRID[k];
    const qk = 0.25 * pAt(1000, th) + 0.5 * pAt(1150, th) + 0.25 * pAt(1300, th);
    meanX += probs[k] * 20 * qk;
  }
  assert.equal(pred.examLength, 20);
  assert.ok(
    Math.abs(pred.meanProb - meanX / 20) < 1e-9,
    `meanProb ${pred.meanProb} vs blueprint mean ${meanX / 20}`
  );
  assert.ok(
    Math.abs(pred.expectedGrade20 - meanX) < 0.051,
    `expectedGrade20 ${pred.expectedGrade20} vs blueprint mean ${meanX}`
  );
});

test('Fix A: single-tier (all-medium) exam PMF is unchanged by blueprint weighting', () => {
  const pool: PoolQuestion[] = [];
  for (let c = 0; c < 10; c++) {
    pool.push(makeQuestion({ id: `m-c${c}`, topic: 'Topic 00', conceptId: `mc${c}`, elo: 1150 }));
  }
  let prog = createInitialProgress(['Topic 00']);
  prog = withTopicPosterior(prog, 'Topic 00', createEapPriorLogPost(0.4, 0.7));
  const pred = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });

  // Pre-fix regression fixture captured 2026-12-22. In a single-tier pool the
  // blueprint collapses onto the old concept-uniform weights (as it does for
  // some mixed pools too), so the PMF must be equal within 1e-11 to the
  // captured values.
  const captured = [
    0.00015580931, 0.001371612739, 0.006103670278, 0.018429105073, 0.042697679872,
    0.08113129975, 0.131163027458, 0.182796473167, 0.216175009905, 0.202188733073,
    0.117787579375,
  ];
  assert.equal(pred.examLength, 10);
  assert.equal(pred.pmf.length, captured.length);
  for (let x = 0; x < captured.length; x++) {
    assert.ok(Math.abs(pred.pmf[x] - captured[x]) < 1e-11, `pmf[${x}]`);
  }
  assert.equal(pred.expectedGrade20, 14.9);
  assert.equal(pred.std20, 3.6);
});

test('Fix A: knowledgeIndexPct stays concept-uniform under blueprint weighting', () => {
  const pool = buildBandPool(40, 20, 20);
  const pred = computeExamReadinessPrediction(pool, createInitialProgress(['Topic 00']), 0, {
    nowMs: STEP4_NOW,
  });
  // Pre-fix captured value 2026-12-22: the knowledge index measures pool
  // knowledge (concept-uniform weights), never the frozen exam form's blueprint.
  assert.ok(Math.abs(pred.knowledgeIndexPct - 58.629869269601244) < 1e-9);
});

test('Step 4: insufficient evidence gating, sparse retention flag & honest readiness', () => {
  const pool = buildStratifiedPool(3, 6, 2);
  const fresh = createInitialProgress(extractTopicsLocal(pool));
  const predFresh = computeExamReadinessPrediction(pool, fresh, 7, { nowMs: STEP4_NOW });
  assert.equal(predFresh.evidenceQuality, 'insufficient');
  assert.equal(predFresh.insufficientRetentionData, true);

  const diagFresh = computeMasteryDiagnostics(pool, fresh);
  assert.equal(diagFresh.readinessAvailable, false);
  assert.ok(Math.abs(diagFresh.readiness - diagFresh.examPrediction.estimatedScorePct) < 1e-12);

  // Empty pool is safe
  const empty = computeExamReadinessPrediction([], fresh, 0);
  assert.equal(empty.examLength, 0);
  assert.deepEqual(empty.pmf, [1]);
});

// ============================================================================
// 11. LLM Difficulty Uncertainty Quadrature (sigmaB) & Chen (2025) MMI CAT
// ============================================================================

test('sigmaB constants, eloSdToSigmaB conversion, and resolveItemSigmaB precedence & clamping', () => {
  assert.equal(PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B, 0.5);
  assert.equal(PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B, 2.0);

  // Elo SD -> logit sigmaB conversion and edge cases
  assert.equal(eloSdToSigmaB(100), 0.5);
  assert.equal(eloSdToSigmaB(0), 0);
  assert.equal(eloSdToSigmaB(-50), 0);
  assert.equal(eloSdToSigmaB(Number.NaN), 0);
  assert.equal(eloSdToSigmaB(Number.POSITIVE_INFINITY), 0);
  assert.equal(eloSdToSigmaB(1000), PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B);

  // Calibration-status resolution & explicit override precedence
  assert.equal(resolveItemSigmaB(), 0);
  assert.equal(resolveItemSigmaB('calibrated'), 0);
  assert.equal(resolveItemSigmaB('llm_uncalibrated'), PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B);
  // Explicit 0 overrides 'llm_uncalibrated' (per-item empirical calibration)
  assert.equal(resolveItemSigmaB('llm_uncalibrated', 0), 0);
  assert.equal(resolveItemSigmaB('calibrated', 0.6), 0.6);
  // Negative explicit sigmaB clamps to 0; non-finite falls back to calibration default
  assert.equal(resolveItemSigmaB('llm_uncalibrated', -0.5), 0);
  assert.equal(resolveItemSigmaB('llm_uncalibrated', Number.NaN), PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B);
  assert.equal(resolveItemSigmaB('calibrated', 10), PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B);
});

test('sigmaB 3-point Gauss-Hermite quadrature: accuracy vs exact Gaussian integral, symmetry, monotonicity & clamping', () => {
  const a = PSYCHOMETRICS.DISCRIMINATION;

  // Exact numerical reference integral over b ~ N(b0, sigmaB^2) via 400-step trapezoid over [-8, +8] SDs
  const exactGaussianMarg = (th: number, b0: number, c: number, sb: number): number => {
    const N = 400;
    const L = 8;
    const h = (2 * L) / N;
    let sum = 0;
    for (let i = 0; i <= N; i++) {
      const z = -L + i * h;
      const w = i === 0 || i === N ? 0.5 : 1;
      const phi = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
      sum += w * phi * irt3plProb(th, b0 + z * sb, a, c) * h;
    }
    return sum;
  };

  for (const isMulti of [false, true]) {
    const c = guessingFloor(isMulti);
    const sb = PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B; // 0.50 logit (100 Elo SD)

    // 1) Reduces identically to pointwise irt3plProb for sigmaB <= 0 or NaN
    for (const badSb of [0, -0.5, Number.NaN]) {
      assert.equal(
        marginalized3plProb(0.8, -0.2, a, c, badSb),
        irt3plProb(0.8, -0.2, a, c)
      );
    }

    // 2) Matches 400-point exact Gaussian integral within 1e-4 across the full [-4, +4] grid
    let maxErr = 0;
    let prevP = 0;
    const curve = getItemCurve(1200, isMulti, sb);
    for (let k = 0; k < EAP_THETA_GRID.length; k++) {
      const th = EAP_THETA_GRID[k];
      const pMarg = marginalized3plProb(th, 0, a, c, sb);
      assert.ok(Math.abs(pMarg - curve.p[k]) < 1e-12, 'getItemCurve must match marginalized3plProb');
      assert.ok(pMarg > c && pMarg < 1, `probability must stay strictly in (${c}, 1)`);
      assert.ok(pMarg >= prevP, 'marginalized curve must be monotonically non-decreasing in theta');
      prevP = pMarg;
      const ref = exactGaussianMarg(th, 0, c, sb);
      maxErr = Math.max(maxErr, Math.abs(pMarg - ref));
    }
    assert.ok(maxErr < 1e-4, `3-pt GH max error at sigmaB=0.50 (multi=${isMulti}): ${maxErr}`);

    // 3) Exact center symmetry: at theta = b0, P_marg = c + (1 - c) * 0.5 for ALL sigmaB
    const midExpected = c + 0.5 * (1 - c);
    for (const testSb of [0, 0.25, 0.5, 1.0, 2.0]) {
      assert.ok(Math.abs(marginalized3plProb(0.4, 0.4, a, c, testSb) - midExpected) < 1e-12);
    }

    // 4) Increasing sigmaB strictly flattens off-center response curves
    const sbs = [0, 0.25, 0.5, 1.0];
    const pAbove = sbs.map((s) => marginalized3plProb(1.5, 0, a, c, s));
    const pBelow = sbs.map((s) => marginalized3plProb(-1.5, 0, a, c, s));
    for (let i = 1; i < sbs.length; i++) {
      assert.ok(pAbove[i] < pAbove[i - 1], 'above b0: larger sigmaB must lower probability');
      assert.ok(pBelow[i] > pBelow[i - 1], 'below b0: larger sigmaB must raise probability');
    }
  }

  // 5) Extreme sigmaB values clamp to MAX_DIFFICULTY_SIGMA_B and share cache entry
  clearItemCurveCache();
  const cMax = getItemCurve(1200, false, PSYCHOMETRICS.MAX_DIFFICULTY_SIGMA_B);
  const cHuge = getItemCurve(1200, false, 999);
  assert.strictEqual(cHuge, cMax, 'clamped sigmaB should reuse MAX_DIFFICULTY_SIGMA_B cache entry');
});

test('sigmaB tempers EAP overconfidence on miscalibrated LLM items and reduces MI/KL monotonically', () => {
  const prior = createEapPriorLogPost(eloToTheta(1200), 0.75);

  // Suppose a true 1200-Elo student misses an item mislabeled by an LLM as Easy (900 Elo)
  const postExact = updateEapPosterior(prior, 900, false, 1.0, 0.25, PSYCHOMETRICS.DISCRIMINATION, 0);
  const postUncert = updateEapPosterior(
    prior,
    900,
    false,
    1.0,
    0.25,
    PSYCHOMETRICS.DISCRIMINATION,
    PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B
  );
  const sExact = summarizeEapPosterior(postExact);
  const sUncert = summarizeEapPosterior(postUncert);

  assert.ok(
    sUncert.elo > sExact.elo,
    `sigmaB=0.50 should pull ability down less on mislabeled miss (${sUncert.elo} vs ${sExact.elo})`
  );
  assert.ok(
    sUncert.se > sExact.se,
    `sigmaB=0.50 should retain larger posterior SE (${sUncert.se} vs ${sExact.se})`
  );

  // Over 6 consecutive correct answers, sigmaB > 0 avoids shrinking SE as aggressively
  let p0 = createEapPriorLogPost();
  let p50 = createEapPriorLogPost();
  for (let i = 0; i < 6; i++) {
    p0 = updateEapPosterior(p0, 1200, true, 1.0, 0.25, PSYCHOMETRICS.DISCRIMINATION, 0);
    p50 = updateEapPosterior(
      p50,
      1200,
      true,
      1.0,
      0.25,
      PSYCHOMETRICS.DISCRIMINATION,
      PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B
    );
  }
  assert.ok(summarizeEapPosterior(p50).se > summarizeEapPosterior(p0).se);

  // Zero-weight update remains an exact no-op under sigmaB > 0
  assert.deepEqual(
    updateEapPosterior(prior, 900, false, 0, 0.25, PSYCHOMETRICS.DISCRIMINATION, 0.5),
    prior
  );

  // MI and KL information decrease monotonically as difficulty uncertainty sigmaB rises
  const mi0 = computeMutualInformation(prior, 1200, false, 0);
  const mi25 = computeMutualInformation(prior, 1200, false, 0.25);
  const mi50 = computeMutualInformation(prior, 1200, false, 0.5);
  const mi100 = computeMutualInformation(prior, 1200, false, 1.0);
  assert.ok(mi0 > mi25 && mi25 > mi50 && mi50 > mi100 && mi100 > 0);

  const kl0 = computeKlInformation(prior, 1200, 0.25, PSYCHOMETRICS.DISCRIMINATION, 0);
  const kl50 = computeKlInformation(prior, 1200, 0.25, PSYCHOMETRICS.DISCRIMINATION, 0.5);
  assert.ok(kl50 > 0 && kl50 < kl0, `Expected 0 < kl50 (${kl50}) < kl0 (${kl0})`);

  // Spike posterior gives zero KL even when sigmaB > 0
  const spike = Array.from({ length: 41 }, (_, k) => (k === 20 ? 0 : -60));
  assert.ok(computeKlInformation(spike, 1200, 0.25, PSYCHOMETRICS.DISCRIMINATION, 0.5) < 1e-12);
});

test('computeExamReadinessPrediction supports calibration: llm_uncalibrated and explicit sigmaB override', () => {
  const pool = buildBandPool(10, 10, 10);
  const prog = withTopicPosterior(
    createInitialProgress(['Topic 00']),
    'Topic 00',
    createEapPriorLogPost(1.2, 0.4),
    15
  );

  const calibrated = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });
  const llmByFlag = computeExamReadinessPrediction(pool, prog, 0, {
    nowMs: STEP4_NOW,
    calibration: 'llm_uncalibrated',
  });
  const llmByExplicit = computeExamReadinessPrediction(pool, prog, 0, {
    nowMs: STEP4_NOW,
    sigmaB: PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B,
  });
  const explicitZeroOverride = computeExamReadinessPrediction(pool, prog, 0, {
    nowMs: STEP4_NOW,
    calibration: 'llm_uncalibrated',
    sigmaB: 0,
  });

  // calibration: 'llm_uncalibrated' === explicit sigmaB = 0.50 bit-for-bit
  assert.deepEqual(llmByFlag.pmf, llmByExplicit.pmf);
  assert.equal(llmByFlag.expectedGrade20, llmByExplicit.expectedGrade20);
  // Explicit sigmaB: 0 overrides calibration flag back to canonical calibrated baseline
  assert.deepEqual(explicitZeroOverride.pmf, calibrated.pmf);
  // For a strong student (theta = +1.2 > pool difficulties), difficulty uncertainty tempers expected score slightly
  assert.ok(llmByFlag.meanProb < calibrated.meanProb);
  assert.ok(Math.abs(pmfMoments(llmByFlag.pmf).sum - 1) < 1e-12);
});

test('Chen (2025) MaxiMin Information (MMI) & marginalized Fisher info match analytic derivatives and MFI convergence', () => {
  const a = PSYCHOMETRICS.DISCRIMINATION;
  const eps = 1e-6;

  // 1) Marginalized Fisher information matches finite-difference (dP/dtheta)^2 / (P*(1-P))
  for (const sb of [0, 0.5, 1.0]) {
    for (const isMulti of [false, true]) {
      const c = guessingFloor(isMulti);
      for (const th of [-1.2, 0, 1.4]) {
        const analytic = marginalized3plFisherInfo(th, 0.2, a, c, sb);
        const pMid = marginalized3plProb(th, 0.2, a, c, sb);
        const dpNum =
          (marginalized3plProb(th + eps, 0.2, a, c, sb) -
            marginalized3plProb(th - eps, 0.2, a, c, sb)) /
          (2 * eps);
        const numeric = (dpNum * dpNum) / (pMid * (1 - pMid));
        assert.ok(
          Math.abs(analytic - numeric) < 1e-6,
          `Fisher info mismatch at sb=${sb}, multi=${isMulti}, th=${th}: ${analytic} vs ${numeric}`
        );
      }
    }
  }

  // 2) Spike posterior collapses 95% CI to a single node: MMI === exact Fisher Information (MFI)
  const spikeIdx = 25; // theta = +1.0
  const spikeLogPost = Array.from({ length: 41 }, (_, k) => (k === spikeIdx ? 0 : -60));
  const ciSpike = posteriorCredibleIntervalIndices(logPostToProbs(spikeLogPost), 0.05);
  assert.deepEqual(ciSpike, { lowIdx: spikeIdx, highIdx: spikeIdx });

  const mmiSpike0 = computeMaxiMinInformation(spikeLogPost, 1300, false, 0);
  const mfiSpike0 = fisher3plInfo(
    irt3plProb(EAP_THETA_GRID[spikeIdx], eloToTheta(1300), a, 0.25),
    0.25,
    a
  );
  assert.ok(Math.abs(mmiSpike0 - mfiSpike0) < 1e-12);

  const mmiSpike50 = computeMaxiMinInformation(spikeLogPost, 1300, false, 0.5);
  const mfiSpike50 = marginalized3plFisherInfo(EAP_THETA_GRID[spikeIdx], eloToTheta(1300), a, 0.25, 0.5);
  assert.ok(Math.abs(mmiSpike50 - mfiSpike50) < 1e-12);
  assert.ok(mmiSpike50 < mmiSpike0, 'difficulty uncertainty reduces Fisher information');

  // 3) Wide neutral prior N(0, 1.25^2): 95% CI spans roughly [-2.4, +2.4], MMI penalizes extreme items
  const prior = createEapPriorLogPost();
  const ciPrior = posteriorCredibleIntervalIndices(logPostToProbs(prior), 0.05);
  assert.ok(ciPrior.lowIdx <= 10 && ciPrior.highIdx >= 30);
  assert.equal(ciPrior.lowIdx + ciPrior.highIdx, 40, 'symmetric prior must produce symmetric CI indices');

  const mmiMid = computeMaxiMinInformation(prior, 1150, false);
  const mmiTooEasy = computeMaxiMinInformation(prior, 500, false);
  const mmiTooHard = computeMaxiMinInformation(prior, 1900, false);
  assert.ok(mmiMid > mmiTooEasy && mmiMid > mmiTooHard && mmiMid > 0);

  // 4) Corrupted posterior falls back cleanly to neutral prior without NaN
  const corrupt = createEapPriorLogPost();
  corrupt[3] = Number.NaN;
  assert.equal(
    computeMaxiMinInformation(corrupt, 1200, false),
    computeMaxiMinInformation(prior, 1200, false)
  );
});

test('computeExamReadinessPrediction outermost sigmaShift quadrature widens /20 interval for shared deck-wide bias', () => {
  assert.equal(PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_SHIFT, 0.5);

  // Two balanced topics, 10 items each (20-question exam), spike posteriors at theta = 0 (Elo 1200)
  const pool: PoolQuestion[] = [
    ...Array.from({ length: 10 }, (_, i): PoolQuestion => ({
      id: `t1-${i}`,
      conceptId: `c1-${i}`,
      topic: 'Topic A',
      elo: 1200,
      isMultiSelect: false,
      question: `Q1-${i}`,
      codeSnippet: null,
      options: ['a', 'b', 'c', 'd'],
      correctIndices: [0],
      explanation: 'e',
    })),
    ...Array.from({ length: 10 }, (_, i): PoolQuestion => ({
      id: `t2-${i}`,
      conceptId: `c2-${i}`,
      topic: 'Topic B',
      elo: 1200,
      isMultiSelect: false,
      question: `Q2-${i}`,
      codeSnippet: null,
      options: ['a', 'b', 'c', 'd'],
      correctIndices: [0],
      explanation: 'e',
    })),
  ];

  const spike0 = Array.from({ length: 41 }, (_, k) => (k === 20 ? 0 : -60));
  let prog = createInitialProgress(['Topic A', 'Topic B']);
  prog = withTopicPosterior(prog, 'Topic A', spike0, 15);
  prog = withTopicPosterior(prog, 'Topic B', spike0, 15);

  const baseline = computeExamReadinessPrediction(pool, prog, 0, { nowMs: STEP4_NOW });
  const explicitZero = computeExamReadinessPrediction(pool, prog, 0, {
    nowMs: STEP4_NOW,
    sigmaShift: 0,
  });
  const badShift = computeExamReadinessPrediction(pool, prog, 0, {
    nowMs: STEP4_NOW,
    sigmaShift: Number.NaN,
  });
  const indepOnly = computeExamReadinessPrediction(pool, prog, 0, {
    nowMs: STEP4_NOW,
    sigmaB: 0.6,
  });
  const withShift = computeExamReadinessPrediction(pool, prog, 0, {
    nowMs: STEP4_NOW,
    sigmaB: 0.6,
    sigmaShift: PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_SHIFT,
  });

  // Zero / NaN sigmaShift reduces bit-for-bit to baseline
  assert.deepEqual(explicitZero.pmf, baseline.pmf);
  assert.deepEqual(badShift.pmf, baseline.pmf);

  // Unit mass & valid evidence classification (allocatedTopicsCount must not be triple-counted)
  assert.ok(Math.abs(pmfMoments(withShift.pmf).sum - 1) < 1e-12);
  assert.equal(withShift.evidenceQuality, baseline.evidenceQuality);

  // Independent sigmaB alone at symmetric theta = b does NOT widen std20, whereas
  // correlated outermost sigmaShift strictly widens std20 and the /20 prediction range.
  assert.ok(
    withShift.std20 > indepOnly.std20 + 0.3,
    `Expected sigmaShift std20 (${withShift.std20}) > indepOnly std20 (${indepOnly.std20})`
  );
  assert.ok(
    withShift.rangeHigh20 - withShift.rangeLow20 > indepOnly.rangeHigh20 - indepOnly.rangeLow20,
    `Expected sigmaShift range [${withShift.rangeLow20}, ${withShift.rangeHigh20}] wider than [${indepOnly.rangeLow20}, ${indepOnly.rangeHigh20}]`
  );

  // B-04 UI preset parity: CourseMapPanel and AnalyticsPanel (via computeMasteryDiagnostics)
  // share DEFAULT_UNCALIBRATED_EXAM_OPTIONS so both UI panels display identical /20 forecasts.
  assert.deepEqual(DEFAULT_UNCALIBRATED_EXAM_OPTIONS, {
    calibration: 'llm_uncalibrated',
    sigmaShift: PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_SHIFT,
  });
  const directUi = computeExamReadinessPrediction(pool, prog, 0, {
    ...DEFAULT_UNCALIBRATED_EXAM_OPTIONS,
    nowMs: STEP4_NOW,
  });
  const diagUi = computeMasteryDiagnostics(pool, prog, {
    ...DEFAULT_UNCALIBRATED_EXAM_OPTIONS,
    nowMs: STEP4_NOW,
  });
  assert.deepEqual(diagUi.examPrediction.pmf, directUi.pmf);
  assert.equal(diagUi.examPrediction.expectedGrade20, directUi.expectedGrade20);
  assert.equal(diagUi.examPrediction.rangeLow20, directUi.rangeLow20);
  assert.equal(diagUi.examPrediction.rangeHigh20, directUi.rangeHigh20);
  assert.ok(directUi.std20 > baseline.std20 + 0.3);
});

function extractTopicsLocal(pool: PoolQuestion[]): string[] {
  return [...new Set(pool.map((q) => q.topic))];
}

// ---------------------------------------------------------------------------
// B-11: 21-node Gaussian shift quadrature (Track 2, Task 3)
// ---------------------------------------------------------------------------

import { buildExamShiftQuadrature } from '../src/engine/psychometrics';

function makeShiftTestPool(itemCount: number, elo: number, sd: number): PoolQuestion[] {
  // Single-topic pool with `itemCount` twins spread around `elo` so the
  // per-item posterior has the requested difficulty uncertainty sd.
  return Array.from({ length: itemCount }, (_, i): PoolQuestion => ({
    id: `t1-${i}`,
    conceptId: `c1-${i}`,
    topic: 'Topic A',
    elo: elo + (i - (itemCount - 1) / 2) * sd * 10,
    isMultiSelect: false,
    question: `Q-${i}`,
    codeSnippet: null,
    options: ['a', 'b', 'c', 'd'],
    correctIndices: [0],
    explanation: 'e',
  }));
}

test('buildExamShiftQuadrature: 21 nodes normalize to weights summing to 1 within 1e-9', () => {
  const nodes21 = buildExamShiftQuadrature(0.5);
  assert.equal(nodes21.length, 21);
  const wSum = nodes21.reduce((s, n) => s + n.weight, 0);
  assert.ok(Math.abs(wSum - 1) < 1e-9, `weight sum ${wSum}`);

  // Symmetric grid on [-4, 4] sigma scaled to Elo: z_k * 0.5 * 200 = z_k * 100.
  assert.ok(Math.abs(nodes21[0]!.deltaElo - -400) < 1e-9);
  assert.ok(Math.abs(nodes21[10]!.deltaElo) < 1e-9); // center node at z=0
  assert.ok(Math.abs(nodes21[20]!.deltaElo - 400) < 1e-9);
  // Center node carries the largest weight (Gaussian kernel peak).
  const wMax = Math.max(...nodes21.map((n) => n.weight));
  assert.equal(nodes21[10]!.weight, wMax);

  // Moment convergence: the normalized discrete measure must reproduce the
  // standard normal moments E[Z]=0 and E[Z^2]=1. This catches truncation and
  // weight-normalization errors that a 21-vs-41 node comparison (both grids
  // span the same ±4 sigma window) structurally cannot see.
  const m1 = nodes21.reduce((s, n) => s + (n.deltaElo / 100) * n.weight, 0);
  const m2 = nodes21.reduce((s, n) => s + ((n.deltaElo / 100) ** 2) * n.weight, 0);
  assert.ok(Math.abs(m1) < 1e-12, `first moment ${m1}`);
  assert.ok(Math.abs(m2 - 1) < 1e-3, `second moment ${m2}`);

  // Degenerate sigmaShift keeps the single-node exact path.
  const zero = buildExamShiftQuadrature(0);
  assert.equal(zero.length, 1);
  assert.equal(zero[0]!.deltaElo, 0);
  assert.equal(zero[0]!.weight, 1);
});

test('computeExamReadinessPrediction: PMF sums to 1 and 21-node matches 41-node within 1e-3', () => {
  const pool = makeShiftTestPool(20, 1200, 0.15);
  const prog = createInitialProgress(['Topic A']);
  const base = { sigmaShift: 0.5, sigmaB: 0.15, nowMs: STEP4_NOW };

  const r21 = computeExamReadinessPrediction(pool, prog, 0, base);
  const r41 = computeExamReadinessPrediction(pool, prog, 0, {
    ...base,
    shiftQuadratureNodes: 41,
  });

  // PMF is a proper distribution.
  const sum = r21.pmf.reduce((s, p) => s + p, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `pmf sum ${sum}`);

  // 21-node vs 41-node convergence: per-bin delta < 1e-3.
  assert.equal(r21.pmf.length, r41.pmf.length);
  let maxDelta = 0;
  for (let k = 0; k < r21.pmf.length; k++) {
    maxDelta = Math.max(maxDelta, Math.abs(r21.pmf[k]! - r41.pmf[k]!));
  }
  assert.ok(maxDelta < 1e-3, `21 vs 41 node max delta ${maxDelta}`);
});

test('computeExamReadinessPrediction: 40-item exam with sigmaShift=0.5 PMF is smooth, spike-free', () => {
  // The old 3-point Gauss-Hermite rule left three ISOLATED spikes at
  // ±√3·σ·200 Elo (±173): side spikes at ~1/4 of the center height with
  // near-zero neighbors. The 21-node grid must produce a smooth PMF whose
  // modes are broad plateau shoulders, never isolated atoms.
  const pool = makeShiftTestPool(40, 1200, 0.15);
  const pred = computeExamReadinessPrediction(pool, createInitialProgress(['Topic A']), 0, {
    nowMs: STEP4_NOW,
    targetN: 40,
    sigmaShift: 0.5,
    sigmaB: 0.15,
  });
  const pmf = pred.pmf;
  const maxP = Math.max(...pmf);
  assert.ok(maxP > 0);
  assert.ok(Math.abs(pmf.reduce((s, p) => s + p, 0) - 1) < 1e-9);

  // Collect interior local maxima with non-negligible mass (> 1% of peak).
  const peaks: number[] = [];
  for (let k = 0; k < pmf.length; k++) {
    const p = pmf[k]!;
    if (p < 0.01 * maxP) continue;
    const prev = k > 0 ? pmf[k - 1]! : -1;
    const next = k < pmf.length - 1 ? pmf[k + 1]! : -1;
    if (p >= prev && p > next) peaks.push(k);
  }
  assert.ok(peaks.length >= 1 && peaks.length <= 2, `expected 1-2 modes, got ${peaks.length}`);

  // No mode is a spike: both neighbours of every mode carry >= 50% of its mass.
  for (const k of peaks) {
    const p = pmf[k]!;
    const prev = k > 0 ? pmf[k - 1]! : 0;
    const next = k < pmf.length - 1 ? pmf[k + 1]! : 0;
    assert.ok(Math.min(prev, next) >= 0.5 * p, `spike at bin ${k}: ${prev} < ${next} vs ${p}`);
  }

  // All significant modes are broad shoulders of one distribution: the second
  // mode (if any) reaches >= 90% of the tallest (isolated GH side-spikes sat
  // at ~25% of the center because of the 1/6 vs 2/3 weight split).
  const peakMasses = peaks.map((k) => pmf[k]!);
  assert.ok(Math.min(...peakMasses) >= 0.9 * maxP);

  // Bulk smoothness: inside the 5%-of-peak mass region no interior adjacent-bin
  // jump exceeds 20% of the peak (a quadrature atom would punch a much bigger
  // hole; boundary bins are excluded — support edges thin naturally).
  for (let k = 1; k < pmf.length - 1; k++) {
    if (pmf[k]! < 0.05 * maxP && pmf[k - 1]! < 0.05 * maxP) continue;
    assert.ok(
      Math.abs(pmf[k]! - pmf[k - 1]!) < 0.2 * maxP,
      `adjacent jump at bin ${k}: ${Math.abs(pmf[k]! - pmf[k - 1]!)}`
    );
  }
});
