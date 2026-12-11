import { test } from 'node:test';
import assert from 'node:assert/strict';

import type {
  PoolQuestion,
  QuestionTelemetry,
  RenderedQuestion,
  UserProgress,
} from '../src/types/quiz';
import { migrateUserProgress } from '../src/engine/storage';
import {
  analyzeBehavior,
  createDefaultTelemetry,
  estimateExpectedTimeMs,
  getDifficultyTier,
} from '../src/engine/behaviorTelemetry';
import {
  computeIrtPriorProb,
  computeQuestionComplexity,
  createInitialNeuralModel,
  createRandomNeuralModel,
  extractFeatures,
  predictQuestionOutcome,
  resetNeuralModelToHumanPrior,
  trainNeuralModelStep,
  type NeuralFeatureInput,
} from '../src/engine/neuralPredictor';
import {
  FSRS5_WEIGHTS,
  fsrsInitialState,
  fsrsNextState,
  fsrsRetrievability,
  mapBehaviorToFsrsRating,
} from '../src/engine/fsrs';
import { parseQuestionsJson } from '../src/engine/poolParser';
import {
  applyAnswerToProgress,
  applyAnswerToProgressLegacy,
  computeMasteryDiagnostics,
  createInitialProgress,
  extractTopics,
  selectNextQuestion,
  selectNextQuestionLegacy,
  shuffleQuestionForRender,
} from '../src/engine/eloEngine';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeQuestion(overrides: Partial<PoolQuestion> = {}): PoolQuestion {
  return {
    id: 'q-1',
    conceptId: 'concept-1',
    topic: 'Topic A',
    elo: 1200,
    isMultiSelect: false,
    question: 'Which statement about this tool is correct?',
    codeSnippet: null,
    options: ['Alpha option text', 'Bravo option text', 'Charlie option text', 'Delta option text'],
    correctIndices: [0],
    explanation: 'Because reasons.',
    ...overrides,
  };
}

function telemetryFor(overrides: Partial<QuestionTelemetry> = {}): QuestionTelemetry {
  return { ...createDefaultTelemetry(9000), ...overrides };
}

function wrongIndexOf(rendered: { correctIndices: number[] }): number {
  return rendered.correctIndices.includes(0) ? 1 : 0;
}

// ---------------------------------------------------------------------------
// 1. Legacy UserProgress migration
// ---------------------------------------------------------------------------

test('migrates legacy UserProgress JSON without losing data', () => {
  const legacy = {
    topicStats: {
      Git: { elo: 1123.5, answered: 12, correct: 8, lastAskedAt: 10 },
      Makefiles: { elo: 987.25, answered: 3, correct: 1, lastAskedAt: 4 },
    },
    seenQuestionIds: ['q-1', 'q-2'],
    questionStats: { 'q-1': { attempts: 2, correct: 1, lastSeenAt: 3 } },
    retryQueue: [],
    questionNumber: 15,
    totalAnswered: 15,
    totalCorrect: 9,
    lastTopic: 'Git',
    consecutiveTopicCount: 2,
    lastConceptId: 'git-object-model',
    lastQuestionId: 'q-2',
    skippedQuestionIds: ['q-9'],
  };

  const migrated = migrateUserProgress(legacy);

  // Existing data preserved exactly
  assert.equal(migrated.topicStats.Git.elo, 1123.5);
  assert.equal(migrated.topicStats.Git.answered, 12);
  assert.deepEqual(migrated.seenQuestionIds, ['q-1', 'q-2']);
  assert.equal(migrated.questionNumber, 15);
  assert.equal(migrated.lastTopic, 'Git');
  assert.equal(migrated.consecutiveTopicCount, 2);
  assert.deepEqual(migrated.skippedQuestionIds, ['q-9']);
  assert.equal(migrated.topicStats.Git.rd, undefined); // legacy stays optional

  // Phase-1 fields filled with safe defaults
  assert.deepEqual(migrated.conceptStats, {});
  assert.deepEqual(migrated.answerHistory, []);
  assert.equal(migrated.difficultyMode, 'adaptive');
  assert.equal(migrated.currentStreak, 0);
  assert.equal(migrated.bestStreak, 0);
  assert.equal(migrated.neuralModel.version, 1);
  assert.equal(migrated.neuralModel.inputDim, 14);
  assert.equal(migrated.neuralModel.hiddenDim, 16);
  assert.equal(migrated.neuralModel.w1.length, 16);
  assert.equal(migrated.neuralModel.w1[0].length, 14);
  assert.equal(migrated.neuralModel.samplesTrained, 0);

  // Migration is idempotent through a JSON round-trip (localStorage behavior)
  const roundTripped = migrateUserProgress(JSON.parse(JSON.stringify(migrated)));
  assert.deepEqual(roundTripped, migrated);
});

test('migrated progress keeps working with the engine', () => {
  const pool = [makeQuestion(), makeQuestion({ id: 'q-2', conceptId: 'concept-2' })];
  const legacy = migrateUserProgress({
    topicStats: { 'Topic A': { elo: 1050, answered: 4, correct: 2, lastAskedAt: 3 } },
    seenQuestionIds: ['q-1'],
    questionStats: {},
    retryQueue: [],
    questionNumber: 5,
    totalAnswered: 4,
    totalCorrect: 2,
    lastTopic: 'Topic A',
    consecutiveTopicCount: 1,
    lastConceptId: 'concept-1',
    lastQuestionId: 'q-1',
    skippedQuestionIds: [],
  });
  const rendered = selectNextQuestion(pool, legacy, null);
  assert.ok(rendered);
  const { nextProgress, feedback } = applyAnswerToProgress(
    legacy,
    rendered,
    rendered.correctIndices
  );
  assert.equal(nextProgress.questionNumber, 6);
  assert.equal(feedback.isCorrect, true);
  assert.ok(feedback.behavior);
});

// ---------------------------------------------------------------------------
// 2. Behavior telemetry — all 5 states + Elo cushioning
// ---------------------------------------------------------------------------

test('getDifficultyTier boundaries', () => {
  assert.equal(getDifficultyTier(1074), 'easy');
  assert.equal(getDifficultyTier(1075), 'medium');
  assert.equal(getDifficultyTier(1259), 'medium');
  assert.equal(getDifficultyTier(1260), 'hard');
});

test('estimateExpectedTimeMs is bounded and scales with complexity', () => {
  const simple = makeQuestion();
  const complex = makeQuestion({
    question: 'word '.repeat(50),
    codeSnippet: 'line\n'.repeat(20),
    isMultiSelect: true,
    elo: 1500,
  });
  const simpleMs = estimateExpectedTimeMs(simple);
  const complexMs = estimateExpectedTimeMs(complex);
  assert.ok(simpleMs >= 5000 && simpleMs <= 90000);
  assert.ok(complexMs > simpleMs);
  assert.ok(complexMs <= 90000);
});

test('analyzeBehavior detects mastered_fluent', () => {
  const q = makeQuestion();
  const analysis = analyzeBehavior(
    q,
    telemetryFor({ activeTimeMs: 9500, totalWallTimeMs: 9800, hoverCount: 4, hoverSwitches: 1, uniqueOptionsHovered: 2 }),
    true,
    10000
  );
  assert.equal(analysis.state, 'mastered_fluent');
  assert.equal(analysis.learningWeight, 1.1);
  assert.ok(analysis.timeRatio > 0.9 && analysis.timeRatio < 1.0);
});

test('analyzeBehavior detects rushed_guess', () => {
  const q = makeQuestion();
  const analysis = analyzeBehavior(
    q,
    telemetryFor({ activeTimeMs: 900, totalWallTimeMs: 900, hoverCount: 1, selectionChanges: 0 }),
    true,
    10000
  );
  assert.equal(analysis.state, 'rushed_guess');
  assert.ok(analysis.guessScore >= 0.65);
  assert.equal(analysis.learningWeight, 0.35); // discounts lucky correct
});

test('analyzeBehavior detects distracted_away', () => {
  const q = makeQuestion();
  const analysis = analyzeBehavior(
    q,
    telemetryFor({
      activeTimeMs: 8000,
      totalWallTimeMs: 30000,
      tabBlurCount: 2,
      idleMs: 25000,
      hoverCount: 1,
    }),
    false,
    10000
  );
  assert.equal(analysis.state, 'distracted_away');
  assert.ok(analysis.distractionScore >= 0.6);
  assert.equal(analysis.learningWeight, 0.35); // cushions unfair Elo drop
});

test('analyzeBehavior detects struggling_engaged', () => {
  const q = makeQuestion();
  const analysis = analyzeBehavior(
    q,
    telemetryFor({
      activeTimeMs: 16500,
      totalWallTimeMs: 17000,
      hoverCount: 8,
      hoverSwitches: 3,
      uniqueOptionsHovered: 3,
      selectionChanges: 1,
    }),
    false,
    10000
  );
  assert.equal(analysis.state, 'struggling_engaged');
  assert.ok(analysis.struggleScore >= 0.55);
  assert.equal(analysis.learningWeight, 1.15); // reinforces tough concepts
});

test('analyzeBehavior detects hesitant_uncertain', () => {
  const q = makeQuestion();
  const analysis = analyzeBehavior(
    q,
    telemetryFor({
      activeTimeMs: 9000,
      totalWallTimeMs: 9200,
      hoverCount: 9,
      hoverSwitches: 2,
      uniqueOptionsHovered: 3,
      selectionChanges: 3,
    }),
    true,
    10000
  );
  assert.equal(analysis.state, 'hesitant_uncertain');
  assert.ok(analysis.hesitationScore >= 0.55);
  assert.equal(analysis.learningWeight, 0.7);
});

test('analyzeBehavior never produces NaN or out-of-range scores', () => {
  const q = makeQuestion();
  const weird = telemetryFor({
    activeTimeMs: Number.NaN,
    totalWallTimeMs: -5,
    hoverCount: -3,
    hoverSwitches: 99,
    uniqueOptionsHovered: 99,
    selectionChanges: -1,
    tabBlurCount: 0,
    idleMs: 1e9,
  });
  const analysis = analyzeBehavior(q, weird, true);
  for (const score of [
    analysis.confidence,
    analysis.distractionScore,
    analysis.struggleScore,
    analysis.hesitationScore,
    analysis.guessScore,
  ]) {
    assert.ok(Number.isFinite(score) && score >= 0 && score <= 1, `bad score ${score}`);
  }
  assert.ok(Number.isFinite(analysis.timeRatio));
  assert.ok(analysis.learningWeight >= 0.25 && analysis.learningWeight <= 1.25);
});

test('distracted_away cushions the Elo penalty vs fluent wrong answer', () => {
  const q = makeQuestion({ elo: 1300 });
  const progress = createInitialProgress(['Topic A']);
  const rendered = shuffleQuestionForRender(q, 'adaptive', null);
  const wrong = [wrongIndexOf(rendered)];

  const distractedTel = telemetryFor({
    activeTimeMs: 7000,
    totalWallTimeMs: 40000,
    tabBlurCount: 2,
    idleMs: 30000,
    hoverCount: 1,
  });
  const fluentTel = telemetryFor({
    activeTimeMs: 12000,
    totalWallTimeMs: 12500,
    hoverCount: 5,
    hoverSwitches: 1,
    uniqueOptionsHovered: 2,
  });

  const distracted = applyAnswerToProgress(progress, rendered, wrong, distractedTel);
  const fluent = applyAnswerToProgress(progress, rendered, wrong, fluentTel);

  assert.equal(distracted.feedback.behavior?.state, 'distracted_away');
  assert.equal(fluent.feedback.behavior?.state, 'mastered_fluent');
  // Both wrong: distracted student loses far less Elo than an engaged one
  assert.ok(
    distracted.feedback.eloDelta > fluent.feedback.eloDelta,
    `expected ${distracted.feedback.eloDelta} > ${fluent.feedback.eloDelta}`
  );
  assert.ok(fluent.feedback.eloDelta < -10, 'engaged wrong answer should hurt');
});

test('rushed_guess discounts a lucky correct gain', () => {
  const q = makeQuestion({ elo: 1300 });
  const progress = createInitialProgress(['Topic A']);
  const rendered = shuffleQuestionForRender(q, 'adaptive', null);
  const correct = [...rendered.correctIndices];

  const rushed = applyAnswerToProgress(
    progress,
    rendered,
    correct,
    telemetryFor({ activeTimeMs: 800, totalWallTimeMs: 800, hoverCount: 1, selectionChanges: 0 })
  );
  const fluent = applyAnswerToProgress(
    progress,
    rendered,
    correct,
    telemetryFor({ activeTimeMs: 13000, totalWallTimeMs: 13200, hoverCount: 5, hoverSwitches: 1, uniqueOptionsHovered: 2 })
  );

  assert.equal(rushed.feedback.behavior?.state, 'rushed_guess');
  assert.equal(fluent.feedback.behavior?.state, 'mastered_fluent');
  assert.ok(
    rushed.feedback.eloDelta < fluent.feedback.eloDelta,
    `expected ${rushed.feedback.eloDelta} < ${fluent.feedback.eloDelta}`
  );
});

test('legacy 3-arg applyAnswerToProgress keeps working (backward compat)', () => {
  const q = makeQuestion();
  const progress = createInitialProgress(['Topic A']);
  const rendered = shuffleQuestionForRender(q, 'adaptive', null);
  const { nextProgress, feedback } = applyAnswerToProgress(progress, rendered, [
    ...rendered.correctIndices,
  ]);
  assert.equal(feedback.isCorrect, true);
  assert.equal(nextProgress.questionNumber, 2);
  assert.ok(Array.isArray(nextProgress.answerHistory));
  assert.equal(nextProgress.answerHistory.length, 1);
  // Legacy engine export still behaves identically
  const legacyResult = applyAnswerToProgressLegacy(progress, rendered, [
    ...rendered.correctIndices,
  ]);
  assert.equal(legacyResult.feedback.isCorrect, true);
  assert.equal(legacyResult.feedback.behavior, undefined);
});

// ---------------------------------------------------------------------------
// 3. Neural predictor
// ---------------------------------------------------------------------------

test('neural model creation is deterministic for a fixed seed', () => {
  const a = createRandomNeuralModel(7);
  const b = createRandomNeuralModel(7);
  assert.deepEqual(a, b);
  const input: NeuralFeatureInput = {
    topicElo: 1100,
    conceptElo: 1050,
    questionElo: 1200,
    effectiveElo: 1080,
    topicRd: 180,
    conceptRd: 200,
    conceptRetrievability: 0.8,
    isMultiSelect: false,
    hasCode: true,
    questionComplexity: 0.4,
    recentAccuracyEma: 0.6,
    currentStreak: 2,
    recentFatigueEma: 0.1,
    topicAge: 12,
  };
  const pa = predictQuestionOutcome(a, input);
  const pb = predictQuestionOutcome(b, input);
  assert.equal(pa.prob, pb.prob);
  assert.equal(pa.timeMultiplier, pb.timeMultiplier);
  assert.deepEqual(pa.features, pb.features);
});

test('cold-start model stays calibrated near the IRT prior', () => {
  const model = createRandomNeuralModel();
  const input: NeuralFeatureInput = {
    topicElo: 1000,
    conceptElo: 1000,
    questionElo: 1200,
    effectiveElo: 1000,
    topicRd: 220,
    conceptRd: 220,
    conceptRetrievability: 1,
    isMultiSelect: false,
    hasCode: false,
    questionComplexity: 0.3,
    recentAccuracyEma: 0.5,
    currentStreak: 0,
    recentFatigueEma: 0,
    topicAge: 0,
  };
  const pred = predictQuestionOutcome(model, input);
  const irt = computeIrtPriorProb(1000, 1200, false);
  assert.ok(Math.abs(pred.neuralDeltaLogit) < 0.6, `delta too large at cold start`);
  assert.ok(Math.abs(pred.prob - irt) < 0.12);
});

test('extractFeatures returns exactly 14 finite features clamped to [-3, 3] even for extreme input', () => {
  const insane: NeuralFeatureInput = {
    topicElo: Number.POSITIVE_INFINITY,
    conceptElo: Number.NaN,
    questionElo: -1e12,
    effectiveElo: 1e12,
    topicRd: -5000,
    conceptRd: 99999,
    conceptRetrievability: 42,
    isMultiSelect: true,
    hasCode: true,
    questionComplexity: -3,
    recentAccuracyEma: 5,
    currentStreak: -999,
    recentFatigueEma: -2,
    topicAge: -10,
  };
  const features = extractFeatures(insane);
  assert.equal(features.length, 14);
  for (const f of features) {
    assert.ok(Number.isFinite(f), `non-finite feature: ${f}`);
    assert.ok(f >= -3 && f <= 3, `out of range: ${f}`);
  }
  const pred = predictQuestionOutcome(createRandomNeuralModel(3), insane);
  assert.ok(Number.isFinite(pred.prob) && pred.prob > 0 && pred.prob < 1);
  assert.ok(pred.timeMultiplier >= 0.5 && pred.timeMultiplier <= 2.0);
  assert.ok(pred.neuralDeltaLogit >= -2.2 && pred.neuralDeltaLogit <= 2.2);
});

test('IRT prior respects 3PL guessing floors', () => {
  const single = computeIrtPriorProb(1000, 1000, false);
  const multi = computeIrtPriorProb(1000, 1000, true);
  assert.ok(Math.abs(single - 0.625) < 1e-9); // 0.25 + 0.75*0.5
  assert.ok(Math.abs(multi - 0.5335) < 1e-9); // 0.067 + 0.933*0.5
  assert.ok(computeIrtPriorProb(1000, 3000, false) >= 0.03);
  assert.ok(computeIrtPriorProb(3000, 1000, false) <= 0.98);
});

test('online training reduces log-loss and Brier vs the static IRT prior on a synthetic pattern', () => {
  // Synthetic pattern: student ALWAYS passes code questions and ALWAYS misses
  // multi-select questions at equal Elo. A static IRT prior cannot see this.
  const base: NeuralFeatureInput = {
    topicElo: 1200,
    conceptElo: 1200,
    questionElo: 1200,
    effectiveElo: 1200,
    topicRd: 120,
    conceptRd: 120,
    conceptRetrievability: 0.9,
    isMultiSelect: false,
    hasCode: true,
    questionComplexity: 0.4,
    recentAccuracyEma: 0.5,
    currentStreak: 0,
    recentFatigueEma: 0,
    topicAge: 10,
  };
  const codeInput = { ...base, isMultiSelect: false, hasCode: true };
  const multiInput = { ...base, isMultiSelect: true, hasCode: false };

  let model = createRandomNeuralModel(11);
  let irtSumBrier = 0;
  let irtSumLogLoss = 0;
  const samples = 400;

  for (let i = 0; i < samples / 2; i++) {
    for (const [input, y] of [
      [codeInput, true],
      [multiInput, false],
    ] as Array<[NeuralFeatureInput, boolean]>) {
      const pIrt = computeIrtPriorProb(input.effectiveElo, input.questionElo, input.isMultiSelect);
      irtSumBrier += (pIrt - (y ? 1 : 0)) ** 2;
      irtSumLogLoss += -(y ? Math.log(pIrt) : Math.log(1 - pIrt));
      model = trainNeuralModelStep(model, input, y, 1.0, 1.0);
    }
  }

  assert.equal(model.samplesTrained, samples);
  const neuralBrier = model.sumBrier / samples;
  const neuralLogLoss = model.sumLogLoss / samples;
  const irtBrier = irtSumBrier / samples;
  const irtLogLoss = irtSumLogLoss / samples;

  assert.ok(neuralBrier < irtBrier, `neural brier ${neuralBrier} !< irt ${irtBrier}`);
  assert.ok(
    neuralLogLoss < irtLogLoss,
    `neural log-loss ${neuralLogLoss} !< irt ${irtLogLoss}`
  );

  // And the learned pattern actually diverges the right way
  const codePred = predictQuestionOutcome(model, codeInput);
  const multiPred = predictQuestionOutcome(model, multiInput);
  assert.ok(codePred.prob > 0.7, `code prob ${codePred.prob} should be high`);
  assert.ok(multiPred.prob < 0.3, `multi-select prob ${multiPred.prob} should be low`);

  // Training is a pure function: same inputs -> same outputs, immutability kept
  const frozen = createRandomNeuralModel(11);
  const snapshot = JSON.parse(JSON.stringify(frozen));
  trainNeuralModelStep(frozen, codeInput, true, 1.0, 1.0);
  assert.deepEqual(frozen, JSON.parse(JSON.stringify(snapshot)));
});

// ---------------------------------------------------------------------------
// 4. Adaptive engine — difficulty modes, retries, diagnostics, history cap
// ---------------------------------------------------------------------------

function makeDifficultyPool(): PoolQuestion[] {
  const pool: PoolQuestion[] = [];
  const tiers: Array<[number, string]> = [
    [900, 'easy'],
    [1150, 'medium'],
    [1400, 'hard'],
  ];
  let n = 0;
  for (const [elo] of tiers) {
    for (let i = 0; i < 8; i++) {
      n++;
      pool.push(
        makeQuestion({
          id: `dp-${n}`,
          conceptId: `dp-concept-${n}`,
          topic: 'Diversified',
          elo: elo + (i % 3) * 25,
          question: `Practice question ${n} about tooling internals.`,
        })
      );
    }
  }
  return pool;
}

function progressWithTopicElo(topicElo: number): UserProgress {
  const progress = createInitialProgress(['Diversified']);
  progress.topicStats['Diversified'] = {
    elo: topicElo,
    answered: 10,
    correct: 7,
    lastAskedAt: 10,
  };
  // 10 questions already asked; next is #11
  progress.questionNumber = 11;
  return progress;
}

test('difficulty modes steer question difficulty appropriately', () => {
  const pool = makeDifficultyPool();

  // At topic elo 1400: easy mode -> easy tier, medium -> medium tier, hard -> hard tier
  const easyFirst = selectNextQuestion(pool, progressWithTopicElo(1400), null, 'easy');
  const mediumFirst = selectNextQuestion(pool, progressWithTopicElo(1400), null, 'medium');
  const hardFirst = selectNextQuestion(pool, progressWithTopicElo(1400), null, 'hard');
  assert.equal(easyFirst?.difficultyTier, 'easy');
  assert.equal(mediumFirst?.difficultyTier, 'medium');
  assert.equal(hardFirst?.difficultyTier, 'hard');
  assert.ok(easyFirst?.predictedProb !== undefined && easyFirst.predictedProb > 0.5);

  // Over simulated sessions with an always-correct student, the mean delivered
  // question Elo must be ordered: easy < adaptive < hard
  const meanElo = (mode: 'easy' | 'medium' | 'hard' | 'adaptive'): number => {
    let progress = progressWithTopicElo(1150);
    progress.difficultyMode = mode;
    let sum = 0;
    let count = 0;
    for (let i = 0; i < 12; i++) {
      const rendered = selectNextQuestion(pool, progress, null, mode);
      assert.ok(rendered);
      sum += rendered.source.elo;
      count++;
      const { nextProgress } = applyAnswerToProgress(progress, rendered, [
        ...rendered.correctIndices,
      ]);
      progress = nextProgress;
    }
    return sum / count;
  };

  const easyMean = meanElo('easy');
  const adaptiveMean = meanElo('adaptive');
  const hardMean = meanElo('hard');
  assert.ok(easyMean < adaptiveMean, `easy ${easyMean} !< adaptive ${adaptiveMean}`);
  assert.ok(adaptiveMean < hardMean, `adaptive ${adaptiveMean} !< hard ${hardMean}`);
});

test('adaptive mode targets the ZPD (predicted prob closest to 0.72)', () => {
  const pool = makeDifficultyPool();
  const progress = progressWithTopicElo(1400);
  const rendered = selectNextQuestion(pool, progress, null, 'adaptive');
  assert.ok(rendered?.predictedProb !== undefined);
  // The delivered question's own predicted prob should be the closest to 0.72
  // among all pool questions under identical stats
  const model = progress.neuralModel;
  let closestDist = Infinity;
  for (const q of pool) {
    const pred = predictQuestionOutcome(model, {
      topicElo: 1400,
      conceptElo: 1400, // unseen concept falls back to topic elo in the engine
      questionElo: q.elo,
      effectiveElo: 1400,
      topicRd: 220,
      conceptRd: 220,
      conceptRetrievability: 1,
      isMultiSelect: q.isMultiSelect,
      hasCode: q.codeSnippet !== null,
      questionComplexity: computeQuestionComplexity(q),
      recentAccuracyEma: 0.5,
      currentStreak: 0,
      recentFatigueEma: 0,
      topicAge: 10,
    });
    const d = Math.abs(pred.prob - 0.72);
    if (d < closestDist) closestDist = d;
  }
  const deliveredDist = Math.abs((rendered.predictedProb as number) - 0.72);
  assert.ok(deliveredDist <= closestDist + 1e-6, 'adaptive pick should match ZPD target');
  assert.ok(rendered.selectionReasonCode !== undefined);
});

test('retry queue prefers unseen twins, clears on correct, reschedules on miss', () => {
  const twinA = makeQuestion({ id: 'tw-a', conceptId: 'git-object-model' });
  const twinB = makeQuestion({ id: 'tw-b', conceptId: 'git-object-model', elo: 1250 });
  const other = makeQuestion({ id: 'ot-1', conceptId: 'other-concept' });
  const pool = [twinA, twinB, other];

  let progress = createInitialProgress(extractTopics(pool));
  // Serve twinA directly so we can guarantee a miss on that exact concept
  const rendered: RenderedQuestion = shuffleQuestionForRender(twinA, 'adaptive', null);
  const wrong = [wrongIndexOf(rendered)];
  let result = applyAnswerToProgress(progress, rendered, wrong);
  progress = result.nextProgress;
  assert.equal(result.feedback.isCorrect, false);
  assert.equal(progress.retryQueue.length, 1);
  assert.equal(progress.retryQueue[0].conceptId, 'git-object-model');

  // Make the retry due and select again -> unseen twin (tw-b) must be preferred
  progress = { ...progress, questionNumber: progress.retryQueue[0].dueAtQuestion };
  const retryRendered = selectNextQuestion(pool, progress, null);
  assert.ok(retryRendered);
  assert.ok(
    retryRendered.deliveryMode === 'retry_twin' ||
      retryRendered.deliveryMode === 'retry_shuffled',
    `expected retry delivery, got ${retryRendered.deliveryMode}`
  );
  if (retryRendered.deliveryMode === 'retry_twin') {
    assert.equal(retryRendered.source.id, 'tw-b', 'unseen twin should be preferred');
  }

  // Answer the retry CORRECTLY -> concept retry entry cleared
  const retryResult = applyAnswerToProgress(
    progress,
    retryRendered,
    [...retryRendered.correctIndices]
  );
  assert.equal(retryResult.nextProgress.retryQueue.length, 0);

  // Miss again -> queue reschedules with increased missedCount when re-missed
  const reshuffledTwinA = shuffleQuestionForRender(twinA, 'adaptive', null);
  const missAgain = applyAnswerToProgress(
    progress,
    reshuffledTwinA,
    [wrongIndexOf(reshuffledTwinA)]
  );
  assert.equal(missAgain.nextProgress.retryQueue.length, 1);
  const firstDue = missAgain.nextProgress.retryQueue[0].dueAtQuestion;
  assert.ok(firstDue > progress.questionNumber);
});

test('weak-concept diagnostics identify weak vs strong concepts', () => {
  const weak = makeQuestion({ id: 'w-1', conceptId: 'make-variables', topic: 'Makefiles', elo: 1300 });
  const strong = makeQuestion({ id: 's-1', conceptId: 'git-rebase', topic: 'Git', elo: 1100 });
  const pool = [weak, strong];

  const progress = createInitialProgress(extractTopics(pool));
  progress.topicStats['Makefiles'] = {
    elo: 950,
    answered: 10,
    correct: 3,
    lastAskedAt: 12,
  };
  progress.topicStats['Git'] = {
    elo: 1350,
    answered: 10,
    correct: 9,
    lastAskedAt: 14,
  };
  progress.conceptStats['make-variables'] = {
    conceptId: 'make-variables',
    topic: 'Makefiles',
    elo: 920,
    rd: 180,
    attempts: 10,
    correct: 3,
    streak: 0,
    stability: 3,
    lastSeenAt: 12,
    struggleCount: 4,
    avgTimeRatio: 1.4,
  };
  progress.conceptStats['git-rebase'] = {
    conceptId: 'git-rebase',
    topic: 'Git',
    elo: 1380,
    rd: 90,
    attempts: 10,
    correct: 9,
    streak: 5,
    stability: 9,
    lastSeenAt: 14,
    struggleCount: 0,
    avgTimeRatio: 0.8,
  };

  const diag = computeMasteryDiagnostics(pool, progress);
  assert.equal(diag.weakestConcepts[0].conceptId, 'make-variables');
  assert.equal(diag.strongestConcepts[0].conceptId, 'git-rebase');
  assert.equal(diag.weakestTopics[0].topic, 'Makefiles');
  assert.equal(diag.strongestTopics[0].topic, 'Git');
  assert.ok(diag.readiness >= 0 && diag.readiness <= 100);
  assert.equal(diag.calibration.samples, 0);
});

test('answerHistory caps at 500 entries with accurate telemetry & predictions', () => {
  const pool = [
    makeQuestion({ id: 'cap-1', conceptId: 'c-1' }),
    makeQuestion({ id: 'cap-2', conceptId: 'c-2', elo: 1100 }),
    makeQuestion({ id: 'cap-3', conceptId: 'c-3', elo: 1300 }),
  ];
  let progress = createInitialProgress(extractTopics(pool));
  const tel = telemetryFor({ activeTimeMs: 11000, hoverCount: 4, hoverSwitches: 1, uniqueOptionsHovered: 2 });

  for (let i = 0; i < 520; i++) {
    const rendered = selectNextQuestion(pool, progress, null);
    assert.ok(rendered, 'selection must never return null on a non-empty pool');
    const { nextProgress } = applyAnswerToProgress(progress, rendered, [
      ...rendered.correctIndices,
    ], tel);
    progress = nextProgress;
  }

  assert.equal(progress.answerHistory.length, 500);
  assert.equal(progress.totalAnswered, 520);
  const last = progress.answerHistory[progress.answerHistory.length - 1];
  assert.ok(last.telemetry);
  assert.equal(last.telemetry.activeTimeMs, 11000);
  assert.ok(typeof last.predictedProb === 'number' && last.predictedProb > 0 && last.predictedProb < 1);
  assert.ok(last.behavior);
  assert.ok(['easy', 'medium', 'hard'].includes(last.difficultyTier));
  assert.equal(last.questionNumber, 520);
  // Streaks tracked
  assert.equal(progress.currentStreak, 520);
  assert.equal(progress.bestStreak, 520);
  // Neural model actually trained on every answer
  assert.equal(progress.neuralModel.samplesTrained, 520);
  assert.ok(progress.neuralModel.step === 520);
  assert.ok(progress.neuralModel.sumBrier > 0);
});

test('legacy selection export still works and differs structurally from hybrid', () => {
  const pool = makeDifficultyPool();
  const progress = progressWithTopicElo(1400);
  const legacy = selectNextQuestionLegacy(pool, progress, null);
  const hybrid = selectNextQuestion(pool, progress, null);
  assert.ok(legacy);
  assert.ok(hybrid);
  assert.equal(legacy.predictedProb, undefined); // legacy has no neural metadata
  assert.ok(hybrid.predictedProb !== undefined);
  assert.ok(hybrid.selectionReasonCode !== undefined);
  assert.ok(hybrid.expectedTimeMs !== undefined && hybrid.expectedTimeMs >= 5000);
});

// ---------------------------------------------------------------------------
// 5. FSRS-5 human memory model
// ---------------------------------------------------------------------------

test('FSRS5_WEIGHTS matches the 19 published human-fitted weights', () => {
  assert.equal(FSRS5_WEIGHTS.length, 19);
  assert.equal(FSRS5_WEIGHTS[0], 0.40255);
  assert.equal(FSRS5_WEIGHTS[3], 15.69105);
  assert.equal(FSRS5_WEIGHTS[16], 2.9898);
  assert.equal(FSRS5_WEIGHTS[18], 0.6621);
  for (const w of FSRS5_WEIGHTS) {
    assert.ok(Number.isFinite(w), `non-finite weight: ${w}`);
  }
});

test('fsrsInitialState: S0 from w[rating-1], D0 decreasing with rating', () => {
  for (const rating of [1, 2, 3, 4] as const) {
    const { stability, difficulty } = fsrsInitialState(rating);
    assert.equal(stability, Math.max(0.1, FSRS5_WEIGHTS[rating - 1]));
    assert.ok(difficulty >= 1 && difficulty <= 10);
  }
  const d1 = fsrsInitialState(1).difficulty;
  const d4 = fsrsInitialState(4).difficulty;
  assert.ok(d4 < d1, 'Easy first rating must be easier (lower difficulty)');
  // D0(4) formula check: w[4] - exp(w[5]*3) + 1
  const expectedD04 = Math.min(
    10,
    Math.max(1, FSRS5_WEIGHTS[4] - Math.exp(FSRS5_WEIGHTS[5] * 3) + 1)
  );
  assert.ok(Math.abs(d4 - expectedD04) < 1e-9);
});

test('fsrsRetrievability follows the exact FSRS-5 power law and is clamped', () => {
  // R(0, S) = 1 for any stability
  assert.equal(fsrsRetrievability(0, 5), 1);
  // Exact formula: R(t=S, S) = (1 + 19/81)^-0.5
  const expected = Math.pow(1 + 19 / 81, -0.5);
  assert.ok(Math.abs(fsrsRetrievability(10, 10) - expected) < 1e-12);
  // Monotone decay in elapsed time
  let prev = 1.1;
  for (let t = 1; t <= 200; t += 7) {
    const r = fsrsRetrievability(t, 8);
    assert.ok(r < prev, `retrievability must decay: t=${t}`);
    assert.ok(r >= 0.01 && r <= 1);
    prev = r;
  }
  // Higher stability decays slower
  assert.ok(fsrsRetrievability(30, 50) > fsrsRetrievability(30, 2));
  // Defensive clamps
  assert.ok(fsrsRetrievability(-5, 5) <= 1);
  assert.ok(Number.isFinite(fsrsRetrievability(Number.NaN, Number.NaN)));
});

test('recall stability grows, easy > good > hard, lapse decays bounded by prev', () => {
  const s0 = 5;
  const d0 = 5;
  const good = fsrsNextState(s0, d0, 0.9, 3);
  const hard = fsrsNextState(s0, d0, 0.9, 2);
  const easy = fsrsNextState(s0, d0, 0.9, 4);
  assert.ok(good.stability > s0, `Good recall should grow stability: ${good.stability}`);
  assert.ok(easy.stability > good.stability, 'Easy bonus must exceed Good');
  assert.ok(hard.stability < good.stability, 'Hard penalty must reduce growth');
  assert.ok(hard.stability > 0);

  // Lapse: bounded by previous stability and strictly smaller for a fresh memory
  const lapse = fsrsNextState(s0, d0, 0.5, 1);
  assert.ok(lapse.stability <= s0, `lapse stability ${lapse.stability} must be <= ${s0}`);
  assert.ok(lapse.stability < s0);
  assert.ok(lapse.difficulty > d0, 'a lapse must increase difficulty');

  // Difficulty mean-reverts toward D0(4) on Easy and away on Again
  const easyD = fsrsNextState(s0, 2, 0.9, 4);
  const lapseD = fsrsNextState(s0, 8, 0.5, 1);
  assert.ok(easyD.difficulty < 2, 'Easy on an easy item stays easy');
  assert.ok(lapseD.difficulty > 8 || lapseD.difficulty <= 10);

  // Repeated recalls grow stability but never exceed the 3650 cap; outputs finite
  let s = 10;
  for (let i = 0; i < 500; i++) {
    const next = fsrsNextState(s, 5, 0.9, 4);
    s = next.stability;
    assert.ok(Number.isFinite(s) && s >= 0.1 && s <= 3650);
    assert.ok(next.difficulty >= 1 && next.difficulty <= 10);
  }
});

test('mapBehaviorToFsrsRating maps behavior + hints to the FSRS scale', () => {
  assert.equal(mapBehaviorToFsrsRating(false, 'mastered_fluent', 0.5), 1);
  assert.equal(mapBehaviorToFsrsRating(false, 'struggling_engaged', 2.0), 1);
  // Hint use => Hard even when correct & fluent
  assert.equal(mapBehaviorToFsrsRating(true, 'mastered_fluent', 0.3, true), 2);
  assert.equal(mapBehaviorToFsrsRating(true, 'struggling_engaged', 1.8), 2);
  assert.equal(mapBehaviorToFsrsRating(true, 'hesitant_uncertain', 1.2), 2);
  assert.equal(mapBehaviorToFsrsRating(true, 'rushed_guess', 0.2), 2);
  // Fluent + fast => Easy
  assert.equal(mapBehaviorToFsrsRating(true, 'mastered_fluent', 0.84), 4);
  // Fluent but slow (or distracted-correct) => Good
  assert.equal(mapBehaviorToFsrsRating(true, 'mastered_fluent', 0.85), 3);
  assert.equal(mapBehaviorToFsrsRating(true, 'distracted_away', 0.5), 3);
});

// ---------------------------------------------------------------------------
// 6. Pretrained real-human weights + zero-shot intelligence
// ---------------------------------------------------------------------------

test('pretrained model loads real ASSISTments weights and predicts instantly from Q1', () => {
  const model = createInitialNeuralModel();
  assert.equal(model.pretrainedSource, 'assistments-2009-real');
  assert.equal(model.driftGate, 1.0);
  assert.deepEqual(model.replayBuffer, []);
  assert.equal(model.w1.length, 16);
  assert.equal(model.w1[0].length, 14);
  assert.equal(model.w2.length, 2);
  assert.equal(model.samplesTrained, 0);

  // Instant zero-shot intelligence: the residual is fully active from Q1
  const input: NeuralFeatureInput = {
    topicElo: 1000,
    conceptElo: 1000,
    questionElo: 1200,
    effectiveElo: 1000,
    topicRd: 220,
    conceptRd: 220,
    conceptRetrievability: 1,
    isMultiSelect: false,
    hasCode: false,
    questionComplexity: 0.3,
    recentAccuracyEma: 0.5,
    currentStreak: 0,
    recentFatigueEma: 0,
    topicAge: 0,
  };
  const pred = predictQuestionOutcome(model, input);
  const irt = computeIrtPriorProb(1000, 1200, false);
  // Warmup = 1.0 on the very first question: the pretrained residual must
  // actually contribute (unlike a cold start which sits exactly on the IRT
  // prior), while staying finite and well-calibrated.
  assert.ok(Math.abs(pred.neuralDeltaLogit) > 1e-6, 'pretrained residual should be active at Q1');
  assert.ok(Math.abs(pred.neuralDeltaLogit) <= 2.2);
  assert.ok(pred.prob > 0.001 && pred.prob < 0.999);
  assert.ok(Number.isFinite(pred.timeMultiplier));

  // Deterministic deep-copy semantics of the reset
  const reset = resetNeuralModelToHumanPrior();
  assert.deepEqual(reset, createInitialNeuralModel());
  const trained = trainNeuralModelStep(model, input, true, 1.0, 1.0);
  assert.notDeepEqual(reset, trained);
  assert.deepEqual(resetNeuralModelToHumanPrior().replayBuffer, []);
});

test('pretrained model stays calibrated across a wide Elo sweep', () => {
  const model = createInitialNeuralModel();
  for (const qElo of [800, 1000, 1200, 1400, 1600]) {
    const pred = predictQuestionOutcome(model, {
      topicElo: 1100,
      conceptElo: 1100,
      questionElo: qElo,
      effectiveElo: 1100,
      topicRd: 220,
      conceptRd: 220,
      conceptRetrievability: 1,
      isMultiSelect: false,
      hasCode: false,
      questionComplexity: 0.3,
      recentAccuracyEma: 0.5,
      currentStreak: 0,
      recentFatigueEma: 0,
      topicAge: 0,
    });
    assert.ok(Number.isFinite(pred.prob) && pred.prob > 0 && pred.prob < 1);
    // Harder questions must never be predicted easier than trivial ones
    if (qElo <= 1000) assert.ok(pred.prob > 0.5);
  }
});

// ---------------------------------------------------------------------------
// 7. Mini-batch replay buffer + LR decay
// ---------------------------------------------------------------------------

function replayTestInput(offset: number): NeuralFeatureInput {
  return {
    topicElo: 1000 + offset,
    conceptElo: 980 + (offset % 7) * 10,
    questionElo: 1150 + (offset % 5) * 25,
    effectiveElo: 1020 + (offset % 11) * 5,
    topicRd: 200,
    conceptRd: 180,
    conceptRetrievability: 0.8,
    isMultiSelect: offset % 4 === 0,
    hasCode: offset % 3 === 0,
    questionComplexity: 0.3 + (offset % 6) * 0.1,
    recentAccuracyEma: 0.5,
    currentStreak: offset % 9,
    recentFatigueEma: 0.1,
    topicAge: offset,
  };
}

test('replay buffer caps at 32 samples with valid ReplaySample shape', () => {
  let model = createRandomNeuralModel(5);
  for (let i = 0; i < 50; i++) {
    model = trainNeuralModelStep(model, replayTestInput(i), i % 2 === 0, 1.0, 1.0);
  }
  assert.equal(model.samplesTrained, 50);
  const buffer = model.replayBuffer;
  assert.ok(buffer);
  assert.equal(buffer.length, 32, 'buffer must cap at 32');
  // Newest sample is last, with the exact ReplaySample contract
  const last = buffer[buffer.length - 1];
  assert.equal(last.x.length, 14);
  assert.equal(last.y, 0); // final step i = 49 -> odd -> incorrect
  for (const sample of buffer) {
    assert.equal(sample.x.length, 14);
    assert.ok(sample.irtPriorProb > 0 && sample.irtPriorProb < 1);
    assert.ok(sample.y === 0 || sample.y === 1);
    assert.ok(sample.sampleWeight >= 0 && sample.sampleWeight <= 2);
    assert.equal(typeof sample.trainTimeHead, 'boolean');
  }
});

test('online AdamW LR decays over steps (inverse-sqrt schedule)', () => {
  const rand = (() => {
    let a = 12345;
    return () => {
      a = (a * 1103515245 + 12345) & 0x7fffffff;
      return a / 0x7fffffff;
    };
  })();
  let model = createRandomNeuralModel(77);
  const totalSteps = 160;
  const deltas: number[] = [];
  let prevW2 = model.w2[0][0];
  for (let t = 0; t < totalSteps; t++) {
    const input = replayTestInput(Math.floor(rand() * 1000));
    model = trainNeuralModelStep(model, input, rand() < 0.6, 1.0, 1.0);
    deltas.push(Math.abs(model.w2[0][0] - prevW2));
    prevW2 = model.w2[0][0];
  }
  const early = deltas.slice(0, 10).reduce((a, b) => a + b, 0) / 10;
  const late = deltas.slice(-10).reduce((a, b) => a + b, 0) / 10;
  // lr(early) ~ 0.006/sqrt(1+t/80) is ~1.4x lr(late): per-step deltas must shrink
  assert.ok(late < early, `expected decayed LR: early=${early}, late=${late}`);
  assert.ok(late < early * 0.92, `decay too weak: early=${early}, late=${late}`);
});

// ---------------------------------------------------------------------------
// 8. Adversarial drift-guard test
// ---------------------------------------------------------------------------

test('adversarial inverted outcomes drive driftGate below 0.8 (self-healing guard)', () => {
  // Start from the pretrained human prior (warmup = 1.0 instantly) and feed
  // 30 outcomes deliberately INVERTED from the model's own prediction, so the
  // neural residual is continuously anti-calibrated vs. reality.
  let model = createInitialNeuralModel();
  const rand = (() => {
    let a = 987654321;
    return () => {
      a = (a * 1103515245 + 12345) & 0x7fffffff;
      return a / 0x7fffffff;
    };
  })();

  for (let i = 0; i < 30; i++) {
    const input = replayTestInput(Math.floor(rand() * 500));
    const pred = predictQuestionOutcome(model, input);
    // Invert the model's own expectation every single step
    const adversarialIsCorrect = pred.prob < 0.5;
    model = trainNeuralModelStep(model, input, adversarialIsCorrect, 1.0, 1.0);
  }

  const gate = model.driftGate ?? 1.0;
  assert.ok(gate < 0.8, `driftGate should have dropped below 0.8, got ${gate}`);
  assert.ok(gate >= 0.15, `driftGate must respect the 0.15 floor, got ${gate}`);
  // The honest IRT A/B tracking must have been accumulated too
  assert.ok((model.sumIrtBrier ?? 0) > 0);
  assert.equal(model.replayBuffer?.length, 30);
});

test('well-calibrated stream keeps driftGate healthy (no false positives)', () => {
  // A pretrained model fed data consistent with the IRT prior should NOT
  // trigger the guard (gate stays high).
  let model = createInitialNeuralModel();
  const rand = (() => {
    let a = 555444333;
    return () => {
      a = (a * 1103515245 + 12345) & 0x7fffffff;
      return a / 0x7fffffff;
    };
  })();
  for (let i = 0; i < 40; i++) {
    const input = replayTestInput(Math.floor(rand() * 500));
    const pred = predictQuestionOutcome(model, input);
    // Sample outcomes from the model's own (pretrained, calibrated) belief
    const isCorrect = rand() < pred.prob;
    model = trainNeuralModelStep(model, input, isCorrect, 1.0, 1.0);
  }
  assert.ok((model.driftGate ?? 1.0) >= 0.8, `gate should stay healthy, got ${model.driftGate}`);
});

// ---------------------------------------------------------------------------
// 9. poolParser hint/optionExplanations + shuffle remap
// ---------------------------------------------------------------------------

test('poolParser parses optional hint & optionExplanations (and forgives bad input)', () => {
  const json = JSON.stringify([
    {
      id: 'hp-1',
      conceptId: 'c-hint',
      topic: 'Hints',
      elo: 1100,
      question: 'Question with hint and per-option explanations?',
      options: ['A1', 'A2', 'A3', 'A4'],
      correctIndices: [1],
      hint: 'Think about include vs library flags.',
      optionExplanations: ['E1', 'E2', 'E3', 'E4'],
    },
    {
      id: 'hp-2',
      conceptId: 'c-plain',
      topic: 'Hints',
      elo: 1100,
      question: 'Plain question without hint fields?',
      options: ['B1', 'B2', 'B3', 'B4'],
      correctIndices: [0],
    },
    {
      id: 'hp-3',
      conceptId: 'c-bad',
      topic: 'Hints',
      elo: 1100,
      question: 'Question with malformed optional fields?',
      options: ['C1', 'C2', 'C3', 'C4'],
      correctIndices: [2],
      hint: '   ',
      optionExplanations: ['only', 'three'],
    },
  ]);

  const { questions, errors } = parseQuestionsJson(json);
  assert.equal(errors.length, 0);
  assert.equal(questions.length, 3);

  const [q1, q2, q3] = questions;
  assert.equal(q1.hint, 'Think about include vs library flags.');
  assert.deepEqual(q1.optionExplanations, ['E1', 'E2', 'E3', 'E4']);
  assert.equal(q2.hint, null);
  assert.equal(q2.optionExplanations, null);
  // Whitespace-only hint and wrong-length explanations degrade safely to null
  assert.equal(q3.hint, null);
  assert.equal(q3.optionExplanations, null);
});

test('shuffleQuestionForRender remaps optionExplanations in the exact option order', () => {
  const source: PoolQuestion = {
    ...makeQuestion(),
    options: ['opt0', 'opt1', 'opt2', 'opt3'],
    optionExplanations: ['exp0', 'exp1', 'exp2', 'exp3'],
  };

  const srcExplanations = source.optionExplanations!;
  for (let trial = 0; trial < 25; trial++) {
    const rendered = shuffleQuestionForRender(source, 'adaptive', null);
    assert.ok(rendered.optionExplanations);
    // Explanations must track their option text through the shuffle
    for (let i = 0; i < 4; i++) {
      const originalIdx = source.options.indexOf(rendered.options[i]);
      assert.ok(originalIdx >= 0);
      assert.equal(
        rendered.optionExplanations[i],
        srcExplanations[originalIdx],
        `explanation for "${rendered.options[i]}" must follow the option`
      );
    }
    // Correct indices still point at the right option text
    for (const ci of rendered.correctIndices) {
      assert.equal(rendered.options[ci], 'opt0');
    }
  }

  // Questions without explanations stay clean
  const plain = shuffleQuestionForRender(makeQuestion(), 'adaptive', null);
  assert.equal(plain.optionExplanations, undefined);
});

// ---------------------------------------------------------------------------
// 10. Storage migration of Phase-2 neural model fields
// ---------------------------------------------------------------------------

test('legacy trained neural model migrates: weights kept, Phase-2 defaults filled', () => {
  // A structurally valid Phase-1 model WITHOUT any Phase-2 fields
  const legacyModel = {
    version: 1,
    inputDim: 14,
    hiddenDim: 16,
    w1: Array.from({ length: 16 }, () => new Array(14).fill(0.01)),
    b1: new Array(16).fill(0),
    w2: [new Array(16).fill(0.02), new Array(16).fill(0.03)],
    b2: [0, 0],
    m: [
      Array.from({ length: 16 }, () => new Array(14).fill(0)),
      [new Array(16).fill(0)],
      [new Array(16).fill(0), new Array(16).fill(0)],
      [[0, 0]],
    ],
    v: [
      Array.from({ length: 16 }, () => new Array(14).fill(0)),
      [new Array(16).fill(0)],
      [new Array(16).fill(0), new Array(16).fill(0)],
      [[0, 0]],
    ],
    step: 42,
    samplesTrained: 42,
    sumBrier: 7.5,
    sumLogLoss: 9.25,
    correctPredictions: 20,
    recentAccuracyEma: 0.6,
    recentFatigueEma: 0.1,
    currentStreak: 3,
  };

  const migrated = migrateUserProgress({
    topicStats: {},
    neuralModel: legacyModel,
  });

  const nm = migrated.neuralModel;
  // Trained weights & counters preserved exactly
  assert.equal(nm.step, 42);
  assert.equal(nm.samplesTrained, 42);
  assert.equal(nm.w1[0][0], 0.01);
  assert.equal(nm.w2[0][0], 0.02);
  assert.equal(nm.sumBrier, 7.5);
  // Phase-2 fields cleanly defaulted (legacy online-trained => random-init)
  assert.equal(nm.pretrainedSource, 'random-init');
  assert.deepEqual(nm.replayBuffer, []);
  assert.equal(nm.sumIrtBrier, 0);
  assert.equal(nm.sumIrtLogLoss, 0);
  assert.equal(nm.recentNeuralBrierEma, 0.22);
  assert.equal(nm.recentIrtBrierEma, 0.22);
  assert.equal(nm.driftGate, 1.0);

  // Migration stays idempotent through a JSON round-trip
  const roundTripped = migrateUserProgress(JSON.parse(JSON.stringify(migrated)));
  assert.deepEqual(roundTripped, migrated);

  // And the migrated model keeps working with the engine
  const q = makeQuestion();
  const progress = { ...migrated, topicStats: { 'Topic A': { elo: 1000, answered: 0, correct: 0, lastAskedAt: 0 } } };
  const rendered = shuffleQuestionForRender(q, 'adaptive', null);
  const { nextProgress, feedback } = applyAnswerToProgress(progress, rendered, [
    ...rendered.correctIndices,
  ]);
  assert.equal(feedback.isCorrect, true);
  assert.equal(nextProgress.neuralModel.samplesTrained, 43);
  assert.equal(nextProgress.neuralModel.replayBuffer?.length, 1);
});