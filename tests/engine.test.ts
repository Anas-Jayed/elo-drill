import { test } from 'node:test';
import assert from 'node:assert/strict';

import type {
  AnswerHistoryEntry,
  PoolQuestion,
  QuestionTelemetry,
  RenderedQuestion,
  UserProgress,
} from '../src/types/quiz';
import { TIMING_SCALE_VERSION } from '../src/types/quiz';
import { migrateUserProgress } from '../src/engine/storage';
import {
  analyzeBehavior,
  computeMeasurementWeight,
  createDefaultTelemetry,
  estimateExpectedTimeMs,
  getDifficultyTier,
  isInvalidSubmission,
  itemRepeatWeight,
  ITEM_REPEAT_FULL_MS,
  ITEM_REPEAT_ZERO_MS,
  MIN_VALID_RESPONSE_MS,
} from '../src/engine/behaviorTelemetry';
import {
  FSRS5_WEIGHTS,
  fsrsInitialState,
  fsrsNextState,
  fsrsRetrievability,
  mapBehaviorToFsrsRating,
} from '../src/engine/fsrs';
import {
  computeEligibleCalibrationMetrics,
  createEapPriorLogPost,
  eloToTheta,
  isCalibrationEligible,
  posteriorPredictiveProb,
  summarizeEapPosterior,
  updateEapPosterior,
} from '../src/engine/psychometrics';
import {
  computeConceptRemediationPriority,
  getConceptLastFeedbackMs,
  getConceptStatus,
  getTopicDiffusionAnchorMs,
  getTopicPosteriorAt,
  hasRecentFeedbackExposure,
  recordConceptFeedbackExposure,
} from '../src/engine/adaptiveEngine';
import { CONCEPT_EVIDENCE } from '../src/engine/psychometrics';
import { parseQuestionsJson } from '../src/engine/poolParser';
import {
  applyAnswerToProgress,
  applyAnswerToProgressLegacy,
  computeChapterOverviews,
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

  // Phase-1 / v2 fields filled with safe defaults (no disabled neural buffers initialized)
  assert.deepEqual(migrated.conceptStats, {});
  assert.deepEqual(migrated.answerHistory, []);
  assert.equal(migrated.difficultyMode, 'adaptive');
  assert.equal(migrated.currentStreak, 0);
  assert.equal(migrated.bestStreak, 0);
  assert.equal(migrated.neuralModel, undefined);

  // Migration is idempotent through a JSON round-trip (localStorage behavior)
  const roundTripped = migrateUserProgress(JSON.parse(JSON.stringify(migrated)));
  assert.deepEqual(roundTripped, migrated);
});

test('migrateUserProgress preserves v2 EAP posterior, derives Elo/RD from EAP, and keeps diffusion timestamp', () => {
  const prior = createEapPriorLogPost(eloToTheta(1350));
  const expectedSummary = summarizeEapPosterior(prior);
  const now = Date.now();
  const v2State: Partial<UserProgress> = {
    topicStats: {
      Algorithms: {
        // Deliberately inconsistent stored Elo/RD: v2 hydration must restore EAP-derived truth
        elo: 900,
        rd: 50,
        answered: 8,
        correct: 6,
        lastAskedAt: 8,
        eapLogPost: prior,
        lastAnsweredTimestamp: now - 1000,
        lastDiffusionAt: now - 500,
      },
    },
    personalSpeedTau: 0.32,
    engineStateVersion: 2,
    // Current writes stamp the timing-scale marker, so this v2 state keeps
    // its learned tau (only pre-marker / old-scale states are reset).
    timingScaleVersion: TIMING_SCALE_VERSION,
  };
  const roundTripped = migrateUserProgress(JSON.parse(JSON.stringify(v2State)));
  assert.deepEqual(roundTripped.topicStats.Algorithms.eapLogPost, prior);
  assert.equal(roundTripped.topicStats.Algorithms.elo, expectedSummary.elo);
  assert.equal(roundTripped.topicStats.Algorithms.rd, expectedSummary.eloSe);
  assert.equal(roundTripped.topicStats.Algorithms.lastAnsweredTimestamp, now - 1000);
  assert.equal(roundTripped.topicStats.Algorithms.lastDiffusionAt, now - 500);
  assert.equal(roundTripped.personalSpeedTau, 0.32);
  assert.equal(roundTripped.engineStateVersion, 2);
  assert.equal(roundTripped.timingScaleVersion, TIMING_SCALE_VERSION);
});

test('timing-scale migration resets old-scale personalSpeedTau exactly once (idea #1)', () => {
  // A stored state WITHOUT the marker (legacy user) learned its tau under the
  // old expected-time scale -> reset to 0 and stamp the marker.
  const oldScale = migrateUserProgress({
    personalSpeedTau: 0.32,
    engineStateVersion: 2,
  });
  assert.equal(oldScale.personalSpeedTau, 0);
  assert.equal(oldScale.timingScaleVersion, TIMING_SCALE_VERSION);

  // Re-learned tau under the new scale survives a second migration run.
  const relearned = migrateUserProgress({ ...oldScale, personalSpeedTau: 0.41 });
  assert.equal(relearned.personalSpeedTau, 0.41);
  assert.equal(relearned.timingScaleVersion, TIMING_SCALE_VERSION);

  // And is idempotent through a JSON round-trip.
  assert.deepEqual(migrateUserProgress(JSON.parse(JSON.stringify(relearned))), relearned);

  // A state with no tau at all simply gains the marker (nothing to reset).
  const noTau = migrateUserProgress({ engineStateVersion: 2 });
  assert.equal(noTau.personalSpeedTau, undefined);
  assert.equal(noTau.timingScaleVersion, TIMING_SCALE_VERSION);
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
  assert.ok(simpleMs >= 5000 && simpleMs <= 240000);
  assert.ok(complexMs > simpleMs);
  // Idea #1 recalibration: cap raised 90s -> 240s (a 30-line/40-word item
  // legitimately needs ~106s+, so the old cap was too tight).
  assert.ok(complexMs <= 240000);
});

test('estimateExpectedTimeMs: 40 prose words + 6 code lines @Elo 1000 = 34s; monotone in words/lines; authored overrides clamp 0.5-3x then [5s, 240s]', () => {
  // 24 stem words + 4x4 option words = 40 prose words; 6 non-empty code lines;
  // Elo 1000 (factor 1.0), single-select -> 4000 + 300*40 + 3000*6 = 34000.
  const big = makeQuestion({
    elo: 1000,
    question: Array.from({ length: 24 }, (_, i) => `w${i}`).join(' '),
    codeSnippet: Array.from({ length: 6 }, (_, i) => `line${i};`).join('\n'),
    options: ['a b c d', 'e f g h', 'i j k l', 'm n o p'],
  });
  assert.equal(estimateExpectedTimeMs(big), 34000);

  // Monotonicity: more words or code lines never REDUCE expected time.
  const moreWords = makeQuestion({
    ...big,
    question: `${Array.from({ length: 24 }, (_, i) => `w${i}`).join(' extra words here now')}`,
  });
  const moreLines = makeQuestion({
    ...big,
    codeSnippet: `${Array.from({ length: 6 }, (_, i) => `line${i};`).join('\n')}\nmore();\ncode();\nhere();\nnow();`,
  });
  const multiVersion = makeQuestion({ ...big, isMultiSelect: true });
  assert.ok(estimateExpectedTimeMs(moreWords) >= 34000);
  assert.ok(estimateExpectedTimeMs(moreLines) >= 34000);
  assert.ok(estimateExpectedTimeMs(multiVersion) > 34000);
  // Trailing newline / blank code lines do not count.
  const blankLines = makeQuestion({ ...big, codeSnippet: 'line0;\n\nline1;\n\n' });
  assert.ok(estimateExpectedTimeMs(blankLines) < 34000);

  // Authored override on the default makeQuestion (heuristic h, Elo 1200):
  const h = estimateExpectedTimeMs(makeQuestion());
  assert.ok(h >= 5000 && h <= 240000);
  // Valid authored value: clamped to [0.5h, 3h] then [5s, 240s].
  assert.equal(estimateExpectedTimeMs(makeQuestion({ estimatedTimeSec: 45 })), Math.min(45000, h * 3));
  assert.equal(estimateExpectedTimeMs(makeQuestion({ estimatedTimeSec: 1 })), h * 0.5);
  // Both global clamp limits: tiny heuristic + tiny authored -> MIN_EXPECTED_MS;
  // huge heuristic + 600s authored -> MAX_EXPECTED_MS.
  assert.equal(estimateExpectedTimeMs(makeQuestion({ elo: 200, estimatedTimeSec: 1 })), 5000);
  const complex = makeQuestion({
    question: 'word '.repeat(50),
    codeSnippet: 'line\n'.repeat(20),
    isMultiSelect: true,
    elo: 1500,
  });
  assert.equal(estimateExpectedTimeMs({ ...complex, estimatedTimeSec: 600 }), 240000);
  // Invalid / absent authored values fall back to the heuristic entirely.
  assert.equal(estimateExpectedTimeMs(makeQuestion({ estimatedTimeSec: 0 })), h);
  assert.equal(estimateExpectedTimeMs(makeQuestion({ estimatedTimeSec: -3 })), h);
  assert.equal(estimateExpectedTimeMs(makeQuestion({ estimatedTimeSec: Number.NaN })), h);
  assert.equal(
    estimateExpectedTimeMs(makeQuestion({ estimatedTimeSec: '45' as unknown as number })),
    h
  );
});

test('analyzeBehavior detects mastered_fluent with outcome-independent validity weight 1', () => {
  const q = makeQuestion();
  const tel = telemetryFor({
    activeTimeMs: 9500,
    totalWallTimeMs: 9800,
    hoverCount: 4,
    hoverSwitches: 1,
    uniqueOptionsHovered: 2,
  });
  const analysis = analyzeBehavior(q, tel, true, 10000);
  assert.equal(analysis.state, 'mastered_fluent');
  assert.equal(analysis.measurementWeight, 1);
  assert.equal(analysis.learningWeight, 1);
  assert.equal(analysis.interrupted, false);
  assert.ok(analysis.timeRatio > 0.9 && analysis.timeRatio < 1.0);
});

test('analyzeBehavior detects rushed_guess and excludes impossible spam clicks (<1200ms)', () => {
  const q = makeQuestion();
  const tel = telemetryFor({
    activeTimeMs: 900,
    totalWallTimeMs: 900,
    hoverCount: 1,
    selectionChanges: 0,
  });
  const correctAnalysis = analyzeBehavior(q, tel, true, 10000);
  const wrongAnalysis = analyzeBehavior(q, tel, false, 10000);
  assert.equal(correctAnalysis.state, 'rushed_guess');
  assert.ok(correctAnalysis.guessScore >= 0.65);
  assert.equal(correctAnalysis.measurementWeight, 0);
  assert.equal(wrongAnalysis.measurementWeight, 0);
});

test('analyzeBehavior detects prolonged in-tab idle as distracted_away, but tab blur alone does not penalize', () => {
  const q = makeQuestion();
  // Genuine prolonged in-tab inactivity with low hover -> distracted_away
  const idleAnalysis = analyzeBehavior(
    q,
    telemetryFor({
      activeTimeMs: 8000,
      totalWallTimeMs: 30000,
      tabBlurCount: 0,
      idleMs: 25000,
      hoverCount: 1,
    }),
    false,
    10000
  );
  assert.equal(idleAnalysis.state, 'distracted_away');
  assert.ok(idleAnalysis.distractionScore >= 0.6);

  // Tab blur with normal active time (timer paused while hidden) -> interrupted only, NOT distracted
  const blurOnlyAnalysis = analyzeBehavior(
    q,
    telemetryFor({
      activeTimeMs: 9500,
      totalWallTimeMs: 45000,
      tabBlurCount: 2,
      idleMs: 0,
      hoverCount: 4,
      hoverSwitches: 1,
      uniqueOptionsHovered: 2,
    }),
    true,
    10000
  );
  assert.equal(blurOnlyAnalysis.interrupted, true);
  assert.equal(blurOnlyAnalysis.state, 'mastered_fluent');
  assert.equal(blurOnlyAnalysis.distractionScore, 0);
  assert.equal(blurOnlyAnalysis.measurementWeight, 1);
});

test('analyzeBehavior: time alone never forces struggling_engaged; slow+incorrect+engaged does; slow+correct is slow_deliberate', () => {
  const q = makeQuestion();
  // Ratio 1.65 — the OLD scale flagged this as struggling on time alone.
  // New ruling: only ratio >= 2 + incorrect + engaged can struggle.
  const midTel = telemetryFor({
    activeTimeMs: 16500,
    totalWallTimeMs: 17000,
    hoverCount: 8,
    hoverSwitches: 3,
    uniqueOptionsHovered: 3,
    selectionChanges: 1,
  });
  const midWrong = analyzeBehavior(q, midTel, false, 10000);
  assert.equal(midWrong.state, 'hesitant_uncertain');
  assert.equal(midWrong.struggleScore, 0);

  // Ratio 2.1 + incorrect + engaged (hover switches) -> struggling_engaged
  const slowTel = telemetryFor({
    activeTimeMs: 21000,
    totalWallTimeMs: 21500,
    hoverCount: 8,
    hoverSwitches: 3,
    uniqueOptionsHovered: 3,
    selectionChanges: 1,
  });
  const struggleWrong = analyzeBehavior(q, slowTel, false, 10000);
  assert.equal(struggleWrong.state, 'struggling_engaged');
  assert.ok(struggleWrong.struggleScore >= 0.55);
  // Same telemetry, correct -> deliberate deep thinking, not struggle.
  // Measurement validity is strictly independent of correctness.
  const struggleRight = analyzeBehavior(q, slowTel, true, 10000);
  assert.equal(struggleRight.state, 'slow_deliberate');
  assert.equal(struggleWrong.struggleScore > struggleRight.struggleScore, true);
  assert.equal(struggleWrong.measurementWeight, struggleRight.measurementWeight);
  assert.equal(struggleWrong.measurementWeight, 1);

  const hesitantTel = telemetryFor({
    activeTimeMs: 9000,
    totalWallTimeMs: 9200,
    hoverCount: 9,
    hoverSwitches: 2,
    uniqueOptionsHovered: 3,
    selectionChanges: 3,
  });
  const hesitantRight = analyzeBehavior(q, hesitantTel, true, 10000);
  const hesitantWrong = analyzeBehavior(q, hesitantTel, false, 10000);
  assert.equal(hesitantRight.state, 'hesitant_uncertain');
  assert.ok(hesitantRight.hesitationScore >= 0.55);
  assert.equal(hesitantRight.measurementWeight, hesitantWrong.measurementWeight);
});

test('slow_deliberate boundary: ratio just below 2 stays fluent; >=2 correct rates Good; 2 selection changes route to hesitant (Hard)', () => {
  const q = makeQuestion();
  const slowBase = { totalWallTimeMs: 21000, hoverCount: 4, uniqueOptionsHovered: 4 };

  // Ratio 1.99 -> not slow at all
  const below = analyzeBehavior(
    q,
    telemetryFor({ ...slowBase, activeTimeMs: 19900, selectionChanges: 0 }),
    true,
    10000
  );
  assert.equal(below.state, 'mastered_fluent');

  // Ratio exactly 2.0 + correct + engaged (hover switches, no selection
  // changes) -> slow_deliberate, which rates Good (3), never Hard.
  const at = analyzeBehavior(
    q,
    telemetryFor({ ...slowBase, activeTimeMs: 20000, hoverSwitches: 3, selectionChanges: 0 }),
    true,
    10000
  );
  assert.equal(at.state, 'slow_deliberate');
  assert.equal(mapBehaviorToFsrsRating(true, at.state, at.timeRatio), 3);

  // Two selection changes -> the student genuinely flip-flopped: hesitant.
  const changed = analyzeBehavior(
    q,
    telemetryFor({ ...slowBase, activeTimeMs: 20000, hoverSwitches: 3, selectionChanges: 2 }),
    true,
    10000
  );
  assert.equal(changed.state, 'hesitant_uncertain');
  assert.equal(mapBehaviorToFsrsRating(true, changed.state, changed.timeRatio), 2);
});

test('zero/NaN elapsed time: no guess inference, capped confidence, zeroed time scores, Good-not-Easy, tau untouched', () => {
  const q = makeQuestion();
  for (const t of [0, Number.NaN]) {
    const a = analyzeBehavior(
      q,
      telemetryFor({ activeTimeMs: t, hoverCount: 0, selectionChanges: 0 }),
      true,
      10000
    );
    assert.equal(a.guessScore, 0, `guessScore for activeTimeMs=${t}`);
    assert.equal(a.rteFocusScore, 0);
    assert.equal(a.srtScore, 0);
    assert.equal(a.logTimeZ, 0);
    assert.ok(a.confidence <= 0.5, `confidence capped for activeTimeMs=${t}`);
    assert.equal(a.state, 'mastered_fluent');
    // Zero-time correct answer must never rate Easy (FSRS gate needs ratio > 0).
    assert.equal(mapBehaviorToFsrsRating(true, a.state, a.timeRatio), 3);
  }

  // Engine level: an invalid zero-time submission leaves personalSpeedTau alone.
  const rendered = shuffleQuestionForRender(q, 'adaptive', null);
  const res = applyAnswerToProgress(
    createInitialProgress(['Topic A']),
    rendered,
    rendered.correctIndices,
    telemetryFor({ activeTimeMs: 0 })
  );
  assert.equal(res.nextProgress.personalSpeedTau ?? 0, 0);
});

test('computeMeasurementWeight enforces discrete v2 policy {0, 0.25, 1} independent of correctness', () => {
  assert.equal(MIN_VALID_RESPONSE_MS, 1200);
  assert.equal(isInvalidSubmission(MIN_VALID_RESPONSE_MS - 1), true);
  assert.equal(isInvalidSubmission(MIN_VALID_RESPONSE_MS), false);
  assert.equal(isInvalidSubmission(8000, true), true);

  assert.equal(computeMeasurementWeight({ activeTimeMs: 8000 }), 1);
  assert.equal(computeMeasurementWeight({ activeTimeMs: 8000, hintUsed: true }), 0.25);
  assert.equal(
    computeMeasurementWeight({ activeTimeMs: 8000, deliveryMode: 'retry_twin' }),
    0
  );
  assert.equal(
    computeMeasurementWeight({ activeTimeMs: 8000, deliveryMode: 'retry_shuffled' }),
    0
  );
  assert.equal(computeMeasurementWeight({ activeTimeMs: 900 }), 0);
  assert.equal(computeMeasurementWeight({ activeTimeMs: 8000, invalidSubmission: true }), 0);
});

// ---------------------------------------------------------------------------
// v2 Task B — Identical-item measurement cooldown (wall-clock recency)
// ---------------------------------------------------------------------------

test('itemRepeatWeight enforces exact 24h / 7d boundaries and clock-safety guards (v2 Task B)', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(ITEM_REPEAT_ZERO_MS, 86_400_000);
  assert.equal(ITEM_REPEAT_FULL_MS, 604_800_000);

  // Exact cutoff boundaries: 24h and 7d are INCLUSIVE transitions
  assert.equal(itemRepeatWeight(t0, t0 + ITEM_REPEAT_ZERO_MS - 1), 0);
  assert.equal(itemRepeatWeight(t0, t0 + ITEM_REPEAT_ZERO_MS), 0.25);
  assert.equal(itemRepeatWeight(t0, t0 + ITEM_REPEAT_FULL_MS - 1), 0.25);
  assert.equal(itemRepeatWeight(t0, t0 + ITEM_REPEAT_FULL_MS), 1);

  // Never validly attempted -> full weight
  assert.equal(itemRepeatWeight(null, t0), 1);
  // Clock roll-back (negative elapsed) and non-finite presentation ts -> safest 0
  assert.equal(itemRepeatWeight(t0 + 5_000, t0), 0);
  assert.equal(itemRepeatWeight(t0, Number.NaN), 0);
  // Non-finite previous timestamp is treated as "never seen"
  assert.equal(itemRepeatWeight(Number.NaN, t0), 1);
});

test('identical-item repeat weight is independent of correctness (v2 Task B)', () => {
  const q = makeQuestion({ id: 'rep-1', conceptId: 'c-rep', topic: 'Topic A' });
  const t0 = 1_700_000_000_000;
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });

  let prog = createInitialProgress(['Topic A']);
  const r1 = shuffleQuestionForRender(q, 'adaptive', null);
  prog = applyAnswerToProgress(prog, r1, [wrongIndexOf(r1)], cleanTel, { nowMs: t0 }).nextProgress;

  // Same item 11 minutes later answered WRONG -> weight 0 (inside 24h cooldown)
  const rWrong = shuffleQuestionForRender(q, 'adaptive', null);
  const wrongRes = applyAnswerToProgress(prog, rWrong, [wrongIndexOf(rWrong)], cleanTel, {
    nowMs: t0 + 11 * 60_000,
  });
  assert.equal(wrongRes.feedback.behavior?.measurementWeight, 0);

  // Same item 11 minutes later answered RIGHT -> also weight 0
  const rRight = shuffleQuestionForRender(q, 'adaptive', null);
  const rightRes = applyAnswerToProgress(prog, rRight, rRight.correctIndices, cleanTel, {
    nowMs: t0 + 11 * 60_000,
  });
  assert.equal(rightRes.feedback.behavior?.measurementWeight, 0);
});

test('item repeat cooldown is per questionId: same-concept twin stays full weight while identical repeat drops (v2 Task B)', () => {
  const q = makeQuestion({ id: 'tw-1', conceptId: 'c-tw', topic: 'Topic A', elo: 1200 });
  const twin = makeQuestion({ id: 'tw-1b', conceptId: 'c-tw', topic: 'Topic A', elo: 1210 });
  const t0 = 1_700_000_000_000;
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });

  let prog = createInitialProgress(['Topic A']);
  const r1 = shuffleQuestionForRender(q, 'adaptive', null);
  // Feedback is revealed on submit, stamping concept feedback exposure at t0
  prog = applyAnswerToProgress(prog, r1, r1.correctIndices, cleanTel, { nowMs: t0 }).nextProgress;

  // A DIFFERENT question of the same concept 11 minutes later (past the 10-min
  // concept feedback cooldown, so exposure cannot explain its weight): full 1.
  const rTwin = shuffleQuestionForRender(twin, 'adaptive', null);
  const twinRes = applyAnswerToProgress(prog, rTwin, rTwin.correctIndices, cleanTel, {
    nowMs: t0 + 11 * 60_000,
  });
  assert.equal(twinRes.feedback.behavior?.measurementWeight, 1);

  // The IDENTICAL item 11 minutes later drops to 0 via the item-repeat rule
  const rSame = shuffleQuestionForRender(q, 'adaptive', null);
  const sameRes = applyAnswerToProgress(prog, rSame, rSame.correctIndices, cleanTel, {
    nowMs: t0 + 11 * 60_000,
  });
  assert.equal(sameRes.feedback.behavior?.measurementWeight, 0);
});

test('hint on a 3-day-old identical item composes to 0.25 via min, never multiplication (v2 Task B)', () => {
  const q = makeQuestion({ id: 'hr-1', conceptId: 'c-hr', topic: 'Topic A' });
  const t0 = 1_700_000_000_000;
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });
  const hintTel = telemetryFor({
    activeTimeMs: 9000,
    hoverCount: 4,
    uniqueOptionsHovered: 2,
    hintUsed: true,
  });

  // Direct composition checks on the Stage-A policy function
  assert.equal(
    computeMeasurementWeight({ activeTimeMs: 8000, hintUsed: true, itemRepeatWeight: 1 }),
    0.25
  );
  assert.equal(
    computeMeasurementWeight({ activeTimeMs: 8000, hintUsed: true, itemRepeatWeight: 0 }),
    0
  );
  assert.equal(
    computeMeasurementWeight({ activeTimeMs: 8000, deliveryMode: 'retry_twin', itemRepeatWeight: 0.25 }),
    0
  );

  // Integration: hint + 3-day repeat -> min(0.25 hint, 0.25 repeat band) = 0.25
  let prog = createInitialProgress(['Topic A']);
  const r1 = shuffleQuestionForRender(q, 'adaptive', null);
  prog = applyAnswerToProgress(prog, r1, r1.correctIndices, cleanTel, { nowMs: t0 }).nextProgress;

  const rHint = shuffleQuestionForRender(q, 'adaptive', null);
  const res = applyAnswerToProgress(prog, rHint, rHint.correctIndices, hintTel, {
    nowMs: t0 + 3 * ITEM_REPEAT_ZERO_MS,
  });
  assert.equal(res.feedback.behavior?.measurementWeight, 0.25);
});

test('w=0 identical repeat preserves EAP posterior & concept evidence but still updates FSRS stability (v2 Task B)', () => {
  const q = makeQuestion({ id: 'w0-1', conceptId: 'c-w0', topic: 'Topic A' });
  const t0 = 1_700_000_000_000;
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });

  // First clean independent attempt initializes EAP posterior & concept evidence
  let prog = createInitialProgress(['Topic A']);
  const r1 = shuffleQuestionForRender(q, 'adaptive', null);
  prog = applyAnswerToProgress(prog, r1, r1.correctIndices, cleanTel, { nowMs: t0 }).nextProgress;

  const beforeTopic = prog.topicStats['Topic A'];
  const beforeConcept = prog.conceptStats['c-w0'];
  assert.ok(Array.isArray(beforeTopic.eapLogPost) && beforeTopic.eapLogPost.length > 0);
  assert.ok((beforeConcept.informationSum ?? 0) > 0, 'baseline concept evidence must exist');

  // Same item 5 minutes later answered WRONG -> w=0 excluded repeat. A lapse
  // (rating 1) is used deliberately: FSRS-6 same-day reviews with a "Good"
  // rating intentionally leave stability unchanged, so a lapse is what
  // demonstrates the memory model still processes the valid excluded review.
  const r2 = shuffleQuestionForRender(q, 'adaptive', null);
  const { nextProgress } = applyAnswerToProgress(prog, r2, [wrongIndexOf(r2)], cleanTel, {
    nowMs: t0 + 300_000,
  });

  const afterTopic = nextProgress.topicStats['Topic A'];
  const afterConcept = nextProgress.conceptStats['c-w0'];

  // Canonical EAP truth and concept Fisher evidence are untouched
  assert.deepEqual(afterTopic.eapLogPost, beforeTopic.eapLogPost);
  assert.equal(afterTopic.elo, beforeTopic.elo);
  assert.equal(afterTopic.rd, beforeTopic.rd);
  assert.equal(afterConcept.scoreSum, beforeConcept.scoreSum);
  assert.equal(afterConcept.informationSum, beforeConcept.informationSum);

  // Valid excluded repeats still update counters and FSRS memory
  assert.equal(afterTopic.answered, beforeTopic.answered + 1);
  assert.equal(afterConcept.attempts, beforeConcept.attempts + 1);
  assert.ok(afterConcept.stability < beforeConcept.stability, 'lapse repeat must decay FSRS stability');
  assert.notEqual(afterTopic.stability, beforeTopic.stability);

  // Reviewer addition: a CORRECT repeat after 2 days is the common real-world
  // case — it lands in the 0.25 band and the long-term FSRS path must grow
  // stability again (same-day "Good" intentionally does not).
  const r3 = shuffleQuestionForRender(q, 'adaptive', null);
  const res3 = applyAnswerToProgress(nextProgress, r3, r3.correctIndices, cleanTel, {
    nowMs: t0 + 2 * 86_400_000,
  });
  assert.equal(res3.feedback.behavior?.measurementWeight, 0.25);
  assert.ok(
    res3.nextProgress.conceptStats['c-w0'].stability > afterConcept.stability,
    '2-day correct repeat must grow FSRS stability'
  );
});

test('excluded (w=0) attempts still start the item repeat clock (v2 Task B)', () => {
  const q = makeQuestion({ id: 'ex-1', conceptId: 'c-ex', topic: 'Topic A' });
  const t0 = 1_700_000_000_000;
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });

  // First attempt is an assisted retry twin: valid, w=0, but still counts as an attempt
  const rTwin = shuffleQuestionForRender(q, 'retry_twin', null);
  const twinRes = applyAnswerToProgress(
    createInitialProgress(['Topic A']),
    rTwin,
    rTwin.correctIndices,
    cleanTel,
    { nowMs: t0 }
  );
  assert.equal(twinRes.feedback.behavior?.measurementWeight, 0);
  const prog = twinRes.nextProgress;
  assert.equal(prog.questionStats[q.id]?.lastAttemptAtMs, t0);

  // A clean re-presentation of the identical item 1 minute later is inside the cooldown
  const rNext = shuffleQuestionForRender(q, 'adaptive', null);
  const res = applyAnswerToProgress(prog, rNext, rNext.correctIndices, cleanTel, {
    nowMs: t0 + 60_000,
  });
  assert.equal(res.feedback.behavior?.measurementWeight, 0);
});

test('legacy questionStats entry without lastAttemptAtMs yields conservative 0.25 repeat weight (v2 Task B)', () => {
  const q = makeQuestion({ id: 'lg-1', conceptId: 'c-lg', topic: 'Topic A' });
  const t0 = 1_700_000_000_000;
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });

  // Simulate a pre-Task-B snapshot: item was seen, but no timestamp existed
  const prog: UserProgress = {
    ...createInitialProgress(['Topic A']),
    questionStats: { 'lg-1': { attempts: 1, correct: 1, lastSeenAt: 1 } },
  };

  const r = shuffleQuestionForRender(q, 'adaptive', null);
  const res = applyAnswerToProgress(prog, r, r.correctIndices, cleanTel, { nowMs: t0 });
  assert.equal(res.feedback.behavior?.measurementWeight, 0.25);
});

test('invalid spam that reveals feedback still starts the item repeat clock (v2 Task B reviewer fix)', () => {
  const q = makeQuestion({ id: 'spam-1', conceptId: 'c-spam', topic: 'Topic A' });
  const spamTel = telemetryFor({ activeTimeMs: 400, totalWallTimeMs: 400 });
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });
  const t0 = 1_700_000_000_000;

  // Rapid invalid submission — the UI still shows the full feedback panel
  // (correctness + explanation), so the item must start the repeat clock.
  const rSpam = shuffleQuestionForRender(q, 'adaptive', null);
  const spamRes = applyAnswerToProgress(
    createInitialProgress(['Topic A']),
    rSpam,
    [wrongIndexOf(rSpam)],
    spamTel,
    { nowMs: t0 }
  );
  const prog = spamRes.nextProgress;

  // Only the clock starts: counters stay zero, seen ids untouched
  assert.equal(prog.questionStats[q.id]?.attempts, 0);
  assert.equal(prog.questionStats[q.id]?.correct, 0);
  assert.equal(prog.questionStats[q.id]?.lastAttemptAtMs, t0);
  assert.equal(prog.seenQuestionIds.includes(q.id), false);

  // Same item 11 minutes later (past the 10-minute concept cooldown): w=0
  const rAgain = shuffleQuestionForRender(q, 'adaptive', null);
  const againRes = applyAnswerToProgress(prog, rAgain, rAgain.correctIndices, cleanTel, {
    nowMs: t0 + 11 * 60_000,
  });
  assert.equal(againRes.feedback.behavior?.measurementWeight, 0);
});

test('spam-started clock is per questionId: a same-concept twin 11 minutes later keeps full weight (v2 Task B reviewer fix)', () => {
  const q = makeQuestion({ id: 'spam-t1', conceptId: 'c-spt', topic: 'Topic A' });
  const twin = makeQuestion({ id: 'spam-t1b', conceptId: 'c-spt', topic: 'Topic A' });
  const spamTel = telemetryFor({ activeTimeMs: 400, totalWallTimeMs: 400 });
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });
  const t0 = 1_700_000_000_000;

  const rSpam = shuffleQuestionForRender(q, 'adaptive', null);
  const prog = applyAnswerToProgress(
    createInitialProgress(['Topic A']),
    rSpam,
    [wrongIndexOf(rSpam)],
    spamTel,
    { nowMs: t0 }
  ).nextProgress;

  // A DIFFERENT item of the same concept is unaffected by the spam clock
  const rTwin = shuffleQuestionForRender(twin, 'adaptive', null);
  const twinRes = applyAnswerToProgress(prog, rTwin, rTwin.correctIndices, cleanTel, {
    nowMs: t0 + 11 * 60_000,
  });
  assert.equal(twinRes.feedback.behavior?.measurementWeight, 1);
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
  assert.equal(analysis.measurementWeight, 0);
  assert.equal(analysis.learningWeight, 0);
});

test('canonical Bayesian EAP derives Topic Elo, blocks spam clicks, and excludes immediate retries', () => {
  const q = makeQuestion({ elo: 1300 });
  const progress = createInitialProgress(['Topic A']);
  const rendered = shuffleQuestionForRender(q, 'adaptive', null);
  const correct = [...rendered.correctIndices];

  // 1) Spam click (< 1200 ms) gets weight 0 -> topic EAP & displayed Elo unchanged
  const spam = applyAnswerToProgress(
    progress,
    rendered,
    correct,
    telemetryFor({ activeTimeMs: 800, totalWallTimeMs: 800, hoverCount: 1, selectionChanges: 0 })
  );
  assert.equal(spam.feedback.behavior?.state, 'rushed_guess');
  assert.equal(spam.feedback.eloDelta, 0);
  assert.deepEqual(
    spam.nextProgress.topicStats['Topic A'].eapLogPost,
    progress.topicStats['Topic A'].eapLogPost
  );

  // 2) Clean independent answer updates EAP and derives topic Elo + RD directly from EAP
  const clean = applyAnswerToProgress(
    progress,
    rendered,
    correct,
    telemetryFor({ activeTimeMs: 13000, totalWallTimeMs: 13200, hoverCount: 5, hoverSwitches: 1, uniqueOptionsHovered: 2 })
  );
  assert.equal(clean.feedback.behavior?.state, 'mastered_fluent');
  assert.ok(clean.feedback.eloDelta > 0);
  const eapSummary = summarizeEapPosterior(clean.nextProgress.topicStats['Topic A'].eapLogPost);
  assert.equal(clean.nextProgress.topicStats['Topic A'].elo, eapSummary.elo);
  assert.equal(clean.nextProgress.topicStats['Topic A'].rd, eapSummary.eloSe);

  // 3) Immediate retry twin gets measurementWeight 0 -> does not inflate topic EAP
  const retryRendered = shuffleQuestionForRender(q, 'retry_twin', 'r-1');
  const afterRetry = applyAnswerToProgress(
    clean.nextProgress,
    retryRendered,
    retryRendered.correctIndices,
    telemetryFor({ activeTimeMs: 10000, hoverCount: 4, hoverSwitches: 1, uniqueOptionsHovered: 2 })
  );
  assert.equal(afterRetry.feedback.eloDelta, 0);
  assert.deepEqual(
    afterRetry.nextProgress.topicStats['Topic A'].eapLogPost,
    clean.nextProgress.topicStats['Topic A'].eapLogPost
  );
});

test('idea #1 invariance: topic EAP posterior depends only on the correctness sequence, not on timing telemetry', () => {
  // The expected-time recalibration changes FSRS ratings and behavior labels,
  // but the canonical Bayesian ability estimate must stay time-invariant:
  // the SAME correctness sequence with fast vs slow telemetry yields an
  // identical posterior (all attempts are valid, weight-1 measurements).
  const seq: boolean[] = [true, false, true, true];
  const qs = [1300, 1200, 1400, 1250].map((elo, i) =>
    makeQuestion({ id: `eap-inv-${i}`, conceptId: `c-eap-inv-${i}`, topic: 'Topic A', elo })
  );

  function runWith(times: number[]): {
    eapLogPost: number[] | undefined;
    elo: number | undefined;
    rd: number | undefined;
  } {
    let progress = createInitialProgress(['Topic A']);
    for (let i = 0; i < seq.length; i++) {
      const rendered = shuffleQuestionForRender(qs[i], 'adaptive', null);
      const answer = seq[i] ? rendered.correctIndices : [wrongIndexOf(rendered)];
      progress = applyAnswerToProgress(
        progress,
        rendered,
        answer,
        telemetryFor({
          activeTimeMs: times[i],
          totalWallTimeMs: times[i] + 200,
          hoverCount: seq[i] ? 4 : 6,
          hoverSwitches: 1,
          uniqueOptionsHovered: 2,
        }),
        // Fixed clock: diffusion/alignment timelines must be IDENTICAL across
        // the two runs, otherwise wall-clock jitter (not telemetry) moves the
        // posterior and the comparison flakes.
        { nowMs: 1_700_000_000_000 + i * 60_000 }
      ).nextProgress;
    }
    const stat = progress.topicStats['Topic A'];
    // TopicStats.eapLogPost/rd are optional; the asserts below guarantee they
    // exist so undefined never compares equal.
    return { eapLogPost: stat.eapLogPost, elo: stat.elo, rd: stat.rd };
  }

  const fast = runWith([9000, 12000, 8000, 11000]);
  const slow = runWith([25000, 31000, 22000, 29000]);
  assert.ok(Array.isArray(fast.eapLogPost) && fast.eapLogPost.length > 0);
  assert.ok(Array.isArray(slow.eapLogPost) && slow.eapLogPost.length > 0);
  assert.ok(Number.isFinite(fast.elo) && Number.isFinite(slow.elo));
  assert.ok(Number.isFinite(fast.rd) && Number.isFinite(slow.rd));
  assert.deepEqual(fast.eapLogPost, slow.eapLogPost);
  assert.equal(fast.elo, slow.elo);
  assert.equal(fast.rd, slow.rd);
});

test('frozen PredictionSnapshot stays immutable across submission and is stored verbatim in history', () => {
  const pool = [makeQuestion({ id: 'frz-1', conceptId: 'c-frz', elo: 1250 })];
  const progress = createInitialProgress(['Topic A']);
  const rendered = selectNextQuestion(pool, progress, null, 'adaptive');
  assert.ok(rendered?.prediction);
  assert.equal(rendered.prediction.modelKind, 'irt-v2');
  assert.equal(rendered.prediction.modelVersion, 2);
  assert.equal(rendered.prediction.forecastOrigin, 'selection');
  assert.equal(Object.isFrozen(rendered.prediction), true);

  // Even if topic state mutates artificially before submission, the frozen snapshot wins
  const mutatedProgress: UserProgress = {
    ...progress,
    topicStats: {
      'Topic A': {
        ...progress.topicStats['Topic A'],
        eapLogPost: createEapPriorLogPost(eloToTheta(1800)),
        elo: 1800,
      },
    },
  };
  const { nextProgress, feedback } = applyAnswerToProgress(
    mutatedProgress,
    rendered,
    rendered.correctIndices
  );
  assert.equal(feedback.predictedProb, rendered.prediction.predictedProb);
  assert.deepEqual(nextProgress.answerHistory[0].prediction, rendered.prediction);
  assert.equal(Object.isFrozen(nextProgress.answerHistory[0].prediction), true);
  assert.equal(nextProgress.answerHistory[0].predictedProb, rendered.prediction.predictedProb);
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

test('adaptive mode targets the ZPD (canonical Bayesian predicted prob closest to 0.72)', () => {
  const pool = makeDifficultyPool();
  const progress = progressWithTopicElo(1400);
  const rendered = selectNextQuestion(pool, progress, null, 'adaptive');
  assert.ok(rendered?.predictedProb !== undefined);
  assert.equal(rendered.prediction?.modelKind, 'irt-v2');
  // The delivered question's canonical Bayesian posterior predictive probability
  // should be the closest to 0.72 among all pool questions under identical stats
  const priorAt1400 = createEapPriorLogPost(eloToTheta(1400));
  let closestDist = Infinity;
  for (const q of pool) {
    const p = posteriorPredictiveProb(priorAt1400, q.elo, q.isMultiSelect);
    const d = Math.abs(p - 0.72);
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

  // Opus 5.6 ruling (idea #13a): the canonical 2-minute feedback floor holds a
  // retry delivered immediately after feedback was revealed. Backdate the
  // concept feedback so this pin tests twin preference/clearing/rescheduling
  // in a spacing-respecting scenario (the floors themselves are pinned in
  // tests/twinSpacing.test.ts).
  const feedbackBackdated = Date.now() - 5 * 60_000;
  progress = {
    ...progress,
    conceptStats: {
      ...progress.conceptStats,
      'git-object-model': {
        ...progress.conceptStats['git-object-model'],
        lastFeedbackAtMs: feedbackBackdated,
      },
    },
    feedbackExposureAtMs: {
      ...(progress.feedbackExposureAtMs ?? {}),
      'git-object-model': feedbackBackdated,
    },
  };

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
  // Production v2 runs purely on Bayesian 3PL-IRT without initializing neural weights
  assert.equal(progress.neuralModel, undefined);
  assert.equal(progress.engineStateVersion, 2);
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
  // Fluent + genuinely fast => Easy. Recalibrated for the new expected-time
  // scale (idea #1): ratio must be > 0 AND < 0.4 — a zero-time answer (no
  // timing data) must never rate Easy.
  assert.equal(mapBehaviorToFsrsRating(true, 'mastered_fluent', 0.39), 4);
  assert.equal(mapBehaviorToFsrsRating(true, 'mastered_fluent', 0.4), 3);
  assert.equal(mapBehaviorToFsrsRating(true, 'mastered_fluent', 0), 3);
  // Fluent but slow-ish, deliberate-slow, or distracted-correct => Good
  assert.equal(mapBehaviorToFsrsRating(true, 'mastered_fluent', 0.85), 3);
  assert.equal(mapBehaviorToFsrsRating(true, 'slow_deliberate', 2.2), 3);
  assert.equal(mapBehaviorToFsrsRating(true, 'distracted_away', 0.5), 3);
});

// (Legacy neural research tests live in tests/neuralLegacy.test.ts)

// ---------------------------------------------------------------------------
// 6. poolParser hint/optionExplanations + shuffle remap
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
// 7. Storage migration strips disabled legacy neural buffers cleanly
// ---------------------------------------------------------------------------

test('legacy progress with real neuralModel fixture discards neural buffers & v1 posterior while preserving history', () => {
  const legacyTimestamp = Date.now() - 10 * 86_400_000;
  const legacyV1Posterior = createEapPriorLogPost(eloToTheta(1120));
  const legacyHistoryEntry = {
    id: 'ans-legacy-1',
    timestamp: legacyTimestamp,
    questionNumber: 4,
    questionId: 'q-1',
    conceptId: 'concept-1',
    topic: 'Topic A',
    questionText: 'Old question?',
    codeSnippet: null,
    options: ['A', 'B', 'C', 'D'] as [string, string, string, string],
    selectedIndices: [0],
    correctIndices: [0],
    explanation: 'Old explanation.',
    questionElo: 1100,
    difficultyTier: 'medium' as const,
    isCorrect: true,
    predictedProb: 0.78,
    eloDelta: 12,
    behavior: {
      state: 'mastered_fluent' as const,
      confidence: 0.9,
      expectedTimeMs: 10000,
      timeRatio: 0.9,
      distractionScore: 0,
      struggleScore: 0,
      hesitationScore: 0,
      guessScore: 0,
      learningWeight: 1,
      summaryKey: 'mastered_fluent' as const,
    },
    telemetry: createDefaultTelemetry(9000),
    deliveryMode: 'adaptive' as const,
  };

  const legacyPayload = {
    topicStats: {
      'Topic A': {
        elo: 1120,
        answered: 4,
        correct: 3,
        lastAskedAt: 4,
        eapLogPost: legacyV1Posterior,
        lastAnsweredTimestamp: legacyTimestamp,
      },
      'Topic B': {
        elo: 1250,
        answered: 5,
        correct: 4,
        lastAskedAt: 5,
        eapLogPost: createEapPriorLogPost(eloToTheta(1250)),
        lastAnsweredTimestamp: legacyTimestamp,
      },
    },
    answerHistory: [legacyHistoryEntry],
    questionNumber: 6,
    neuralModel: {
      version: 1,
      weights: { W1: [[0.1, -0.2]], b1: [0.05], W2: [0.3], b2: 0.01 },
      adamM: { W1: [[0, 0]], b1: [0], W2: [0], b2: 0 },
      adamV: { W1: [[0, 0]], b1: [0], W2: [0], b2: 0 },
      trainingSteps: 42,
      replayBuffer: [{ x: [0.1], y: 1, irtPriorProb: 0.6 }],
    },
  } as unknown as Partial<UserProgress>;

  const migrated = migrateUserProgress(legacyPayload);

  // Disabled neural buffers & incompatible v1 posteriors are discarded
  assert.equal(migrated.neuralModel, undefined);
  assert.equal(migrated.topicStats['Topic A'].eapLogPost, undefined);
  assert.equal(migrated.topicStats['Topic B'].eapLogPost, undefined);
  // Historical data & diffusion anchor seeded from lastAnsweredTimestamp survive
  assert.equal(migrated.topicStats['Topic A'].elo, 1120);
  assert.equal(migrated.topicStats['Topic A'].lastDiffusionAt, legacyTimestamp);
  assert.equal(migrated.answerHistory.length, 1);
  assert.equal(migrated.answerHistory[0].id, 'ans-legacy-1');
  // Legacy state is NOT falsely stamped as v2 before full migration
  assert.equal(migrated.engineStateVersion, undefined);

  // Migration stays idempotent through a JSON round-trip
  const roundTripped = migrateUserProgress(JSON.parse(JSON.stringify(migrated)));
  assert.deepEqual(roundTripped, migrated);

  // Answering a question on Topic A works seamlessly without falsely promoting the whole state to v2
  const q = makeQuestion();
  const rendered = shuffleQuestionForRender(q, 'adaptive', null);
  const { nextProgress, feedback } = applyAnswerToProgress(migrated, rendered, [
    ...rendered.correctIndices,
  ]);
  assert.equal(feedback.isCorrect, true);
  assert.equal(nextProgress.engineStateVersion, undefined);
  assert.equal(nextProgress.topicStats['Topic A'].eapLogPost?.length, 41);
  assert.equal(nextProgress.topicStats['Topic A'].eapModelVersion, 2);
  assert.equal(nextProgress.topicStats['Topic B'].eapLogPost, undefined);

  // Critical reload check (Astra Step 2.1 §2): newly computed canonical v2 posterior on Topic A
  // MUST survive save -> reload even before whole-state Step 6 migration, while Topic B remains legacy
  const reloaded = migrateUserProgress(JSON.parse(JSON.stringify(nextProgress)));
  assert.deepEqual(
    reloaded.topicStats['Topic A'].eapLogPost,
    nextProgress.topicStats['Topic A'].eapLogPost
  );
  assert.equal(reloaded.topicStats['Topic A'].eapModelVersion, 2);
  assert.equal(reloaded.topicStats['Topic B'].eapLogPost, undefined);
  assert.equal(reloaded.topicStats['Topic B'].eapModelVersion, undefined);
});

// ---------------------------------------------------------------------------
// 8. Step 2.1 corrective patch regression suite (Astra review §11)
// ---------------------------------------------------------------------------

function makeHistoryStub(overrides: Partial<AnswerHistoryEntry> = {}): AnswerHistoryEntry {
  return {
    id: `ans-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    questionNumber: 1,
    questionId: 'q-1',
    conceptId: 'concept-1',
    topic: 'Topic A',
    questionText: 'Q?',
    codeSnippet: null,
    options: ['A', 'B', 'C', 'D'],
    selectedIndices: [0],
    correctIndices: [0],
    explanation: 'E.',
    questionElo: 1200,
    difficultyTier: 'medium',
    isCorrect: true,
    predictedProb: 0.72,
    prediction: Object.freeze({
      modelVersion: 2,
      modelKind: 'irt-v2' as const,
      forecastOrigin: 'selection' as const,
      predictedAtMs: Date.now(),
      predictedProb: 0.72,
      guessingFloor: 0.25,
    }),
    eloDelta: 8,
    behavior: {
      state: 'mastered_fluent',
      confidence: 0.9,
      expectedTimeMs: 10000,
      timeRatio: 1.0,
      distractionScore: 0,
      struggleScore: 0,
      hesitationScore: 0,
      guessScore: 0,
      measurementWeight: 1,
      learningWeight: 1,
      summaryKey: 'mastered_fluent',
    },
    telemetry: createDefaultTelemetry(10000),
    deliveryMode: 'adaptive',
    ...overrides,
  };
}

test('Step 2.1: retry starvation window uses previous 9 answers (3/9 blocks, 3/10 with 2/9 permits) and blocks bypass', () => {
  const retryTwinA = makeQuestion({
    id: 'rt-a',
    conceptId: 'weak-queued',
    topic: 'Topic A',
    elo: 1100,
  });
  const retryTwinB = makeQuestion({
    id: 'rt-b',
    conceptId: 'weak-queued',
    topic: 'Topic A',
    elo: 1120,
  });
  const independentQ = makeQuestion({
    id: 'ind-1',
    conceptId: 'fresh-concept',
    topic: 'Topic A',
    elo: 1550, // Deliberately far from ZPD so ordinary utility would prefer weak-queued
  });
  const pool = [retryTwinA, retryTwinB, independentQ];

  const base = createInitialProgress(['Topic A']);
  // Give 'weak-queued' huge recent remediation urgency so ordinary utility would always prefer it
  base.conceptStats['weak-queued'] = {
    conceptId: 'weak-queued',
    topic: 'Topic A',
    attempts: 4,
    correct: 0,
    streak: 0,
    stability: 0.5,
    lastSeenAt: 13,
    struggleCount: 3,
    avgTimeRatio: 1.5,
    status: 'priority_review',
    consecutiveFailures: 4,
    lastSeenTimestamp: Date.now() - 5 * 60_000,
  };
  base.seenQuestionIds = ['rt-a'];
  base.questionNumber = 15;
  base.retryQueue = [
    {
      id: 'retry-1',
      conceptId: 'weak-queued',
      topic: 'Topic A',
      missedQuestionId: 'rt-a',
      dueAtQuestion: 14, // DUE
      missedCount: 2,
    },
  ];

  // A) 3 retries in previous 9 answers -> must block retry AND NOT leak weak-queued into 'adaptive'
  const threeInNine: AnswerHistoryEntry[] = [
    makeHistoryStub({ deliveryMode: 'retry_twin' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'retry_shuffled' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'retry_twin' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
  ];
  const blockedPick = selectNextQuestion(
    pool,
    { ...base, answerHistory: threeInNine },
    null,
    'adaptive'
  );
  assert.ok(blockedPick);
  assert.equal(blockedPick.deliveryMode, 'adaptive');
  assert.equal(
    blockedPick.source.conceptId,
    'fresh-concept',
    'Due retry concept must NOT bypass the retry budget via ordinary selection'
  );

  // B) 3 retries in previous 10 answers, but oldest is at index -10 (only 2 in previous 9) -> retry permitted
  const threeInTenTwoInNine: AnswerHistoryEntry[] = [
    makeHistoryStub({ deliveryMode: 'retry_twin' }), // index -10 (drops out of next 10-turn window)
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'retry_twin' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'retry_shuffled' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
    makeHistoryStub({ deliveryMode: 'adaptive' }),
  ];
  const allowedPick = selectNextQuestion(
    pool,
    { ...base, answerHistory: threeInTenTwoInNine },
    null,
    'adaptive'
  );
  assert.ok(allowedPick);
  assert.equal(allowedPick.deliveryMode, 'retry_twin');
  assert.equal(allowedPick.source.conceptId, 'weak-queued');

  // C) Not-yet-due queued twin has highest ordinary utility -> cannot bypass scheduled spacing
  const notYetDueProgress: UserProgress = {
    ...base,
    answerHistory: [],
    retryQueue: [{ ...base.retryQueue[0], dueAtQuestion: 20 }], // NOT due at Q15
  };
  const spacedPick = selectNextQuestion(pool, notYetDueProgress, null, 'adaptive');
  assert.ok(spacedPick);
  assert.equal(spacedPick.deliveryMode, 'adaptive');
  assert.equal(
    spacedPick.source.conceptId,
    'fresh-concept',
    'Not-yet-due queued twin must NOT bypass spacing via ordinary selection'
  );

  // D) When NO independent candidate exists at all, fallback preserves retry classification (never 'adaptive')
  const queuedOnlyPool = [retryTwinA, retryTwinB];
  const forcedFallback = selectNextQuestion(queuedOnlyPool, notYetDueProgress, null, 'adaptive');
  assert.ok(forcedFallback);
  assert.ok(
    forcedFallback.deliveryMode === 'retry_twin' ||
      forcedFallback.deliveryMode === 'retry_shuffled',
    `Expected explicit retry delivery fallback, got ${forcedFallback.deliveryMode}`
  );
  assert.equal(forcedFallback.retryId, 'retry-1');
});

test('Step 2.1: returning after 30 idle days uses consistent diffused prior for both selection and update', () => {
  const q = makeQuestion({ id: 'diff-q1', conceptId: 'diff-c1', topic: 'Topic A', elo: 1200 });
  const pool = [q];
  let post = createEapPriorLogPost();
  for (let i = 0; i < 8; i++) {
    post = updateEapPosterior(post, 1300, true, 1.0, 0.25);
  }
  const summary = summarizeEapPosterior(post);
  const thirtyDaysAgo = Date.now() - 30 * 86_400_000;

  const progress = createInitialProgress(['Topic A']);
  progress.topicStats['Topic A'] = {
    elo: summary.elo,
    rd: summary.eloSe,
    answered: 8,
    correct: 8,
    lastAskedAt: 8,
    eapLogPost: post,
    lastAnsweredTimestamp: thirtyDaysAgo,
    lastDiffusionAt: thirtyDaysAgo,
  };

  const rendered = selectNextQuestion(pool, progress, null, 'adaptive');
  assert.ok(rendered?.prediction);
  const selMs = rendered.prediction.predictedAtMs;

  const staleProb = posteriorPredictiveProb(post, q.elo, q.isMultiSelect);
  const expectedDiffusedPrior = getTopicPosteriorAt(progress.topicStats['Topic A'], selMs);
  const expectedDiffusedProb = posteriorPredictiveProb(
    expectedDiffusedPrior,
    q.elo,
    q.isMultiSelect
  );

  // Selection probability must reflect the 30-day diffused posterior, NOT the stale stored posterior
  assert.ok(
    Math.abs(staleProb - expectedDiffusedProb) > 0.005,
    '30-day idle gap must produce a measurably different predictive probability'
  );
  assert.ok(
    Math.abs(rendered.prediction.predictedProb - expectedDiffusedProb) < 1e-12,
    `Selection used ${rendered.prediction.predictedProb}, expected diffused ${expectedDiffusedProb}`
  );

  // Submission must apply the likelihood to that exact same selection-time diffused prior
  const { nextProgress } = applyAnswerToProgress(
    progress,
    rendered,
    rendered.correctIndices,
    telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 })
  );
  const expectedNextPost = updateEapPosterior(expectedDiffusedPrior, q.elo, true, 1.0, 0.25);
  assert.deepEqual(nextProgress.topicStats['Topic A'].eapLogPost, expectedNextPost);
  assert.equal(nextProgress.topicStats['Topic A'].lastDiffusionAt, selMs);
});

test('Step 2.1: excluded legacy attempt without lastDiffusionAt preserves existing diffusion anchor', () => {
  const q = makeQuestion({ id: 'anc-1', conceptId: 'anc-c1', topic: 'Topic A', elo: 1200 });
  const thirtyDaysAgo = Date.now() - 30 * 86_400_000;
  const legacyProgress = createInitialProgress(['Topic A']);
  legacyProgress.topicStats['Topic A'] = {
    elo: 1320,
    rd: 150,
    answered: 6,
    correct: 5,
    lastAskedAt: 6,
    eapLogPost: createEapPriorLogPost(eloToTheta(1320)),
    lastAnsweredTimestamp: thirtyDaysAgo,
    // Deliberately NO lastDiffusionAt
  };

  // Case A: valid immediate retry (weight 0) overwrites lastAnsweredTimestamp but locks lastDiffusionAt = thirtyDaysAgo
  const retryRendered = shuffleQuestionForRender(q, 'retry_twin', 'r-anc');
  const afterRetry = applyAnswerToProgress(
    legacyProgress,
    retryRendered,
    retryRendered.correctIndices,
    telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 })
  );
  assert.equal(afterRetry.nextProgress.topicStats['Topic A'].lastDiffusionAt, thirtyDaysAgo);
  assert.equal(
    getTopicDiffusionAnchorMs(afterRetry.nextProgress.topicStats['Topic A']),
    thirtyDaysAgo
  );

  // Case B: invalid spam click (weight 0) preserves the legacy anchor untouched
  const normalRendered = shuffleQuestionForRender(q, 'adaptive', null);
  const afterSpam = applyAnswerToProgress(
    legacyProgress,
    normalRendered,
    normalRendered.correctIndices,
    telemetryFor({ activeTimeMs: 500, totalWallTimeMs: 500 })
  );
  assert.equal(
    getTopicDiffusionAnchorMs(afterSpam.nextProgress.topicStats['Topic A']),
    thirtyDaysAgo
  );
  assert.equal(afterSpam.nextProgress.topicStats['Topic A'].lastAnsweredTimestamp, thirtyDaysAgo);
});

test('Step 2.1: invalid spam clicks never initialize FSRS on a new concept or mutate an existing concept', () => {
  const qNew = makeQuestion({ id: 'sp-1', conceptId: 'brand-new-concept', topic: 'Topic A' });
  const qOld = makeQuestion({ id: 'sp-2', conceptId: 'existing-concept', topic: 'Topic A' });
  const progress = createInitialProgress(['Topic A']);
  progress.currentStreak = 4;
  progress.bestStreak = 4;
  progress.personalSpeedTau = 0.25;
  const existingConceptSnapshot = {
    conceptId: 'existing-concept',
    topic: 'Topic A',
    elo: 1260,
    rd: 140,
    attempts: 3,
    correct: 2,
    streak: 1,
    stability: 7.5,
    lastSeenAt: 3,
    struggleCount: 1,
    avgTimeRatio: 1.05,
    fsrsDifficulty: 5.2,
    lastSeenTimestamp: Date.now() - 3 * 86_400_000,
  };
  progress.conceptStats['existing-concept'] = { ...existingConceptSnapshot };

  const spamTel = telemetryFor({
    activeTimeMs: 400,
    totalWallTimeMs: 400,
    hoverCount: 0,
    uniqueOptionsHovered: 0,
  });

  // 1) First-ever attempt on a brand-new concept is invalid spam -> NO FSRS initialization
  const renderedNew = shuffleQuestionForRender(qNew, 'adaptive', null);
  const afterNewSpam = applyAnswerToProgress(
    progress,
    renderedNew,
    [wrongIndexOf(renderedNew)],
    spamTel
  );
  assert.equal(afterNewSpam.nextProgress.conceptStats['brand-new-concept'], undefined);
  assert.equal(afterNewSpam.nextProgress.retryQueue.length, 0);
  assert.equal(afterNewSpam.nextProgress.currentStreak, 4);
  assert.equal(afterNewSpam.nextProgress.personalSpeedTau, 0.25);
  assert.equal(afterNewSpam.nextProgress.totalAnswered, 0);
  assert.equal(afterNewSpam.feedback.eloDelta, 0);

  // 2) Existing concept receives invalid spam -> FSRS memory & concept stats unchanged
  const renderedOld = shuffleQuestionForRender(qOld, 'adaptive', null);
  const afterOldSpam = applyAnswerToProgress(
    progress,
    renderedOld,
    [wrongIndexOf(renderedOld)],
    spamTel
  );
  assert.deepEqual(
    afterOldSpam.nextProgress.conceptStats['existing-concept'],
    existingConceptSnapshot
  );
  assert.equal(afterOldSpam.nextProgress.retryQueue.length, 0);
  assert.equal(afterOldSpam.nextProgress.currentStreak, 4);
  assert.equal(afterOldSpam.nextProgress.personalSpeedTau, 0.25);
});

test('Step 2.1: duplicate multi-select indices cannot falsely pass exact-match scoring', () => {
  const multiQ = makeQuestion({
    id: 'ms-dup',
    conceptId: 'c-dup',
    isMultiSelect: true,
    correctIndices: [1, 2],
  });
  const rendered = shuffleQuestionForRender(multiQ, 'adaptive', null);
  assert.equal(rendered.correctIndices.length, 2);
  const dupSelection = [rendered.correctIndices[0], rendered.correctIndices[0]];

  const progress = createInitialProgress(['Topic A']);
  const v2Res = applyAnswerToProgress(progress, rendered, dupSelection);
  assert.equal(v2Res.feedback.isCorrect, false, 'duplicate indices must fail v2 exact-match');

  const legacyRes = applyAnswerToProgressLegacy(progress, rendered, dupSelection);
  assert.equal(
    legacyRes.feedback.isCorrect,
    false,
    'duplicate indices must fail legacy exact-match'
  );

  // Valid distinct indices in reversed order still score correct
  const reversedValid = [rendered.correctIndices[1], rendered.correctIndices[0]];
  assert.equal(applyAnswerToProgress(progress, rendered, reversedValid).feedback.isCorrect, true);
  assert.equal(
    applyAnswerToProgressLegacy(progress, rendered, reversedValid).feedback.isCorrect,
    true
  );
});

test('Step 2.1: calibration cohort strictly isolates genuine selection-time v2 forecasts and matches ECE identically', () => {
  const q = makeQuestion({ id: 'cal-1', conceptId: 'cal-c1', topic: 'Topic A', elo: 1200 });
  const pool = [q];
  let progress = createInitialProgress(['Topic A']);

  // 1) Genuine selection-time independent v2 answer -> ELIGIBLE
  const sel1 = selectNextQuestion(pool, progress, null, 'adaptive');
  assert.ok(sel1);
  progress = applyAnswerToProgress(
    progress,
    sel1,
    sel1.correctIndices,
    telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 })
  ).nextProgress;

  // 2) Spam click even with genuine selection-time snapshot -> EXCLUDED
  const sel2 = selectNextQuestion(pool, progress, null, 'adaptive');
  assert.ok(sel2);
  progress = applyAnswerToProgress(
    progress,
    sel2,
    sel2.correctIndices,
    telemetryFor({ activeTimeMs: 700, totalWallTimeMs: 700 })
  ).nextProgress;

  // 3) Submit-time fallback prediction (no selection snapshot) -> EXCLUDED
  const fallbackRendered = shuffleQuestionForRender(q, 'adaptive', null);
  progress = applyAnswerToProgress(
    progress,
    fallbackRendered,
    fallbackRendered.correctIndices,
    telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 })
  ).nextProgress;
  assert.equal(
    progress.answerHistory[progress.answerHistory.length - 1].prediction?.forecastOrigin,
    'submit_fallback'
  );

  // 4) Inject legacy no-snapshot, legacy neural snapshot, wrong modelVersion, hinted, and retry entries
  const mixedHistory: AnswerHistoryEntry[] = [
    ...progress.answerHistory,
    // Legacy without prediction snapshot -> EXCLUDED
    makeHistoryStub({ prediction: undefined, predictedProb: 0.82 }),
    // Legacy neural snapshot -> EXCLUDED
    makeHistoryStub({
      prediction: Object.freeze({
        modelVersion: 1,
        modelKind: 'neural-legacy',
        forecastOrigin: 'selection',
        predictedAtMs: Date.now(),
        predictedProb: 0.81,
        guessingFloor: 0.25,
      }),
    }),
    // Wrong modelVersion -> EXCLUDED
    makeHistoryStub({
      prediction: Object.freeze({
        modelVersion: 1,
        modelKind: 'irt-v2',
        forecastOrigin: 'selection',
        predictedAtMs: Date.now(),
        predictedProb: 0.7,
        guessingFloor: 0.25,
      }),
    }),
    // Hinted attempt (measurementWeight = 0.25) -> EXCLUDED
    makeHistoryStub({
      telemetry: { ...createDefaultTelemetry(9000), hintUsed: true },
      behavior: { ...makeHistoryStub().behavior, measurementWeight: 0.25, learningWeight: 0.25 },
    }),
    // Immediate retry -> EXCLUDED
    makeHistoryStub({
      deliveryMode: 'retry_twin',
      behavior: { ...makeHistoryStub().behavior, measurementWeight: 0, learningWeight: 0 },
    }),
    // Second genuine independent v2 forecast (incorrect) -> ELIGIBLE
    makeHistoryStub({ isCorrect: false }),
  ];

  // Direct predicate checks on each injected entry
  assert.equal(isCalibrationEligible(mixedHistory[0]), true); // genuine selection #1
  assert.equal(isCalibrationEligible(mixedHistory[1]), false); // spam with selection snapshot
  assert.equal(isCalibrationEligible(mixedHistory[2]), false); // submit_fallback
  assert.equal(isCalibrationEligible(mixedHistory[3]), false); // missing prediction
  assert.equal(isCalibrationEligible(mixedHistory[4]), false); // neural-legacy
  assert.equal(isCalibrationEligible(mixedHistory[5]), false); // wrong modelVersion
  assert.equal(isCalibrationEligible(mixedHistory[6]), false); // hinted
  assert.equal(isCalibrationEligible(mixedHistory[7]), false); // retry
  assert.equal(isCalibrationEligible(mixedHistory[8]), true); // genuine selection #2
  // Defensive guard (Astra Step 2.2 Remark B): explicit isValidAttempt === false excluded even if weight were corrupted
  assert.equal(isCalibrationEligible(makeHistoryStub({ isValidAttempt: false })), false);

  const mixedProgress: UserProgress = { ...progress, answerHistory: mixedHistory };
  const diag = computeMasteryDiagnostics(pool, mixedProgress);
  const ece = computeEligibleCalibrationMetrics(mixedProgress.answerHistory);

  // Exactly 2 eligible samples, and ECE & Brier cohorts match identically
  assert.equal(diag.calibration.samples, 2);
  assert.equal(ece.sampleCount, diag.calibration.samples);
  assert.equal(ece.brier, Number(diag.calibration.brier.toFixed(4)));
});

// ---------------------------------------------------------------------------
// 9. Step 2.2 follow-up regression checks (Astra review §7)
// ---------------------------------------------------------------------------

test('Step 2.2: mixed legacy/v2 topic hydration preserves only canonical v2 posteriors', () => {
  const canonicalPost = createEapPriorLogPost(eloToTheta(1400));
  const canonicalSummary = summarizeEapPosterior(canonicalPost);
  const legacyV1Post = createEapPriorLogPost(eloToTheta(1050));

  const mixedPayload: Partial<UserProgress> = {
    // Whole-state migration still pending (no engineStateVersion: 2 yet)
    topicStats: {
      'Topic V2': {
        elo: 950, // deliberately inconsistent -> must re-derive from canonicalPost
        rd: 50,
        answered: 5,
        correct: 4,
        lastAskedAt: 5,
        eapLogPost: canonicalPost,
        eapModelVersion: 2,
      },
      'Topic Legacy': {
        elo: 1050,
        rd: 180,
        answered: 5,
        correct: 2,
        lastAskedAt: 4,
        eapLogPost: legacyV1Post, // incompatible v1 posterior (no eapModelVersion: 2)
      },
    },
  };

  const hydrated = migrateUserProgress(JSON.parse(JSON.stringify(mixedPayload)));
  assert.deepEqual(hydrated.topicStats['Topic V2'].eapLogPost, canonicalPost);
  assert.equal(hydrated.topicStats['Topic V2'].eapModelVersion, 2);
  assert.equal(hydrated.topicStats['Topic V2'].elo, canonicalSummary.elo);
  assert.equal(hydrated.topicStats['Topic V2'].rd, canonicalSummary.eloSe);

  assert.equal(hydrated.topicStats['Topic Legacy'].eapLogPost, undefined);
  assert.equal(hydrated.topicStats['Topic Legacy'].eapModelVersion, undefined);
  assert.equal(hydrated.topicStats['Topic Legacy'].elo, 1050);
});

test('Step 2.2: invalid submissions do not advance retry spacing or dilute the rolling retry budget', () => {
  const retryTwinA = makeQuestion({ id: 'inv-a', conceptId: 'queued-c', topic: 'Topic A', elo: 1150 });
  const retryTwinB = makeQuestion({ id: 'inv-b', conceptId: 'queued-c', topic: 'Topic A', elo: 1160 });
  const indQ = makeQuestion({ id: 'inv-ind', conceptId: 'ind-c', topic: 'Topic A', elo: 1500 });
  const pool = [retryTwinA, retryTwinB, indQ];

  const spamTel = telemetryFor({ activeTimeMs: 400, totalWallTimeMs: 400 });

  // A) Invalid submissions before a scheduled retry must NOT advance questionNumber or make retry due
  let prog = createInitialProgress(['Topic A']);
  prog.questionNumber = 10;
  prog.lastTopic = 'Topic A';
  prog.lastConceptId = 'prev-c';
  prog.lastQuestionId = 'prev-q';
  prog.retryQueue = [
    {
      id: 'r-future',
      conceptId: 'queued-c',
      topic: 'Topic A',
      missedQuestionId: 'inv-a',
      dueAtQuestion: 13, // 3 valid turns later
      missedCount: 1,
    },
  ];
  for (let i = 0; i < 3; i++) {
    const rendered = shuffleQuestionForRender(indQ, 'adaptive', null);
    prog = applyAnswerToProgress(prog, rendered, rendered.correctIndices, spamTel).nextProgress;
  }
  assert.equal(prog.questionNumber, 10, 'spam clicks must not advance valid-practice questionNumber');
  assert.equal(prog.lastConceptId, 'prev-c', 'spam clicks must not overwrite scheduling metadata');
  assert.equal(prog.lastQuestionId, 'prev-q');
  assert.equal(prog.answerHistory[prog.answerHistory.length - 1].isValidAttempt, false);

  const nextAfterSpam = selectNextQuestion(pool, prog, null, 'adaptive');
  assert.ok(nextAfterSpam);
  assert.equal(nextAfterSpam.deliveryMode, 'adaptive');
  assert.equal(nextAfterSpam.source.conceptId, 'ind-c', 'scheduled retry must NOT become due early');

  // B) Invalid submissions after 3 valid retries must NOT reset the rolling 9-valid-turn retry budget
  let budgetProg = createInitialProgress(['Topic A']);
  budgetProg.questionNumber = 20;
  budgetProg.retryQueue = [
    {
      id: 'r-due',
      conceptId: 'queued-c',
      topic: 'Topic A',
      missedQuestionId: 'inv-a',
      dueAtQuestion: 18, // DUE
      missedCount: 2,
    },
  ];
  budgetProg.answerHistory = [
    makeHistoryStub({ deliveryMode: 'retry_twin', isValidAttempt: true }),
    makeHistoryStub({ deliveryMode: 'adaptive', isValidAttempt: true }),
    makeHistoryStub({ deliveryMode: 'retry_shuffled', isValidAttempt: true }),
    makeHistoryStub({ deliveryMode: 'adaptive', isValidAttempt: true }),
    makeHistoryStub({ deliveryMode: 'retry_twin', isValidAttempt: true }),
    makeHistoryStub({ deliveryMode: 'adaptive', isValidAttempt: true }),
  ];
  // Spam 5 rapid submissions right after the 3 retries
  for (let i = 0; i < 5; i++) {
    const rendered = shuffleQuestionForRender(indQ, 'adaptive', null);
    budgetProg = applyAnswerToProgress(budgetProg, rendered, rendered.correctIndices, spamTel).nextProgress;
  }
  const pickAfterSpam = selectNextQuestion(pool, budgetProg, null, 'adaptive');
  assert.ok(pickAfterSpam);
  assert.equal(pickAfterSpam.deliveryMode, 'adaptive');
  assert.equal(
    pickAfterSpam.source.conceptId,
    'ind-c',
    'invalid submissions must NOT push earlier valid retries out of the rolling window'
  );
});

test('Step 2.2: backward system clock never moves diffusion anchor backward', () => {
  const q = makeQuestion({ id: 'clk-1', conceptId: 'clk-c1', topic: 'Topic A', elo: 1200 });
  const futureAnchor = Date.now() + 2 * 3_600_000; // clock appears 2 hours behind stored anchor
  const progress = createInitialProgress(['Topic A']);
  progress.topicStats['Topic A'] = {
    ...progress.topicStats['Topic A'],
    lastAnsweredTimestamp: futureAnchor,
    lastDiffusionAt: futureAnchor,
  };

  const rendered = selectNextQuestion([q], progress, null, 'adaptive');
  assert.ok(rendered);
  const { nextProgress } = applyAnswerToProgress(
    progress,
    rendered,
    rendered.correctIndices,
    telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 })
  );
  assert.ok(
    (nextProgress.topicStats['Topic A'].lastDiffusionAt ?? 0) >= futureAnchor,
    'diffusion anchor must be monotonic and never move backward'
  );
});

test('Step 2.2: extreme valid forecast probabilities (0 and 1) stay unclipped in Brier/bias while logLoss stays finite', () => {
  const pool = [makeQuestion({ id: 'ext-1', conceptId: 'ext-c1', topic: 'Topic A' })];
  const progress = createInitialProgress(['Topic A']);
  progress.answerHistory = [
    makeHistoryStub({
      isCorrect: true,
      predictedProb: 1,
      prediction: Object.freeze({
        modelVersion: 2,
        modelKind: 'irt-v2',
        forecastOrigin: 'selection',
        predictedAtMs: Date.now(),
        predictedProb: 1,
        guessingFloor: 0.25,
      }),
    }),
    makeHistoryStub({
      isCorrect: false,
      predictedProb: 0,
      prediction: Object.freeze({
        modelVersion: 2,
        modelKind: 'irt-v2',
        forecastOrigin: 'selection',
        predictedAtMs: Date.now(),
        predictedProb: 0,
        guessingFloor: 0.25,
      }),
    }),
  ];

  const diag = computeMasteryDiagnostics(pool, progress);
  const ece = computeEligibleCalibrationMetrics(progress.answerHistory);

  assert.equal(diag.calibration.samples, 2);
  assert.equal(diag.calibration.brier, 0);
  assert.equal(diag.calibration.meanPredicted, 0.5);
  assert.equal(diag.calibration.meanActual, 0.5);
  assert.equal(diag.calibration.bias, 0);
  assert.ok(Number.isFinite(diag.calibration.logLoss) && diag.calibration.logLoss >= 0);
  assert.equal(ece.sampleCount, 2);
  assert.equal(ece.brier, 0);

  // Opposite extreme outcomes (Astra Step 2.2 Remark C): (1 -> wrong, 0 -> right)
  // Must yield exact BS = 1, Bias = 0, and finite LogLoss ≈ -ln(1e-12) ≈ 27.631
  const worstProgress = createInitialProgress(['Topic A']);
  worstProgress.answerHistory = [
    makeHistoryStub({
      isCorrect: false,
      predictedProb: 1,
      prediction: Object.freeze({
        modelVersion: 2,
        modelKind: 'irt-v2',
        forecastOrigin: 'selection',
        predictedAtMs: Date.now(),
        predictedProb: 1,
        guessingFloor: 0.25,
      }),
    }),
    makeHistoryStub({
      isCorrect: true,
      predictedProb: 0,
      prediction: Object.freeze({
        modelVersion: 2,
        modelKind: 'irt-v2',
        forecastOrigin: 'selection',
        predictedAtMs: Date.now(),
        predictedProb: 0,
        guessingFloor: 0.25,
      }),
    }),
  ];
  const worstDiag = computeMasteryDiagnostics(pool, worstProgress);
  const worstEce = computeEligibleCalibrationMetrics(worstProgress.answerHistory);
  assert.equal(worstDiag.calibration.brier, 1);
  assert.equal(worstDiag.calibration.bias, 0);
  assert.ok(
    Math.abs(worstDiag.calibration.logLoss - -Math.log(1e-12)) < 1e-4,
    `Expected protected logLoss ≈ ${-Math.log(1e-12)}, got ${worstDiag.calibration.logLoss}`
  );
  assert.equal(worstEce.brier, 1);
});

// ---------------------------------------------------------------------------
// 10. Step 3 — Regularized Concept Evidence, ConceptStatus & Exposure Separation
// ---------------------------------------------------------------------------

test('Step 3: independent concept evidence excludes retries, hints, spam & unrelated concepts, and removes concept Elo/RD', () => {
  const q1 = makeQuestion({ id: 'ev-1', conceptId: 'c-alpha', topic: 'Topic A', elo: 1000 });
  const q1Twin = makeQuestion({ id: 'ev-1b', conceptId: 'c-alpha', topic: 'Topic A', elo: 1050 });
  const q2 = makeQuestion({ id: 'ev-2', conceptId: 'c-beta', topic: 'Topic A', elo: 1200 });
  const t0 = 1_700_000_000_000;
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });

  let prog = createInitialProgress(['Topic A']);

  // 1) Independent miss on c-alpha -> initializes negative scoreSum, positive infoSum, NO elo/rd
  const r1 = shuffleQuestionForRender(q1, 'adaptive', null);
  prog = applyAnswerToProgress(prog, r1, [wrongIndexOf(r1)], cleanTel, { nowMs: t0 }).nextProgress;
  const afterMiss = prog.conceptStats['c-alpha'];
  assert.ok(afterMiss);
  assert.equal(afterMiss.elo, undefined, 'independent concept Elo must be removed');
  assert.equal(afterMiss.rd, undefined, 'independent concept RD must be removed');
  assert.ok((afterMiss.scoreSum ?? 0) < 0);
  assert.ok((afterMiss.informationSum ?? 0) > 0);
  assert.equal(afterMiss.independentAttempts, 1);
  assert.equal(afterMiss.independentCorrect, 0);
  assert.equal(afterMiss.attempts, 1);
  assert.equal(afterMiss.status, 'needs_review');

  const savedScore = afterMiss.scoreSum!;
  const savedInfo = afterMiss.informationSum!;

  // 2) Unrelated concept c-beta must NOT decay c-alpha
  const rBeta = shuffleQuestionForRender(q2, 'adaptive', null);
  prog = applyAnswerToProgress(prog, rBeta, rBeta.correctIndices, cleanTel, {
    nowMs: t0 + 60_000,
  }).nextProgress;
  assert.equal(prog.conceptStats['c-alpha'].scoreSum, savedScore);
  assert.equal(prog.conceptStats['c-alpha'].informationSum, savedInfo);
  assert.equal(prog.conceptStats['c-alpha'].independentAttempts, 1);

  // 3) Immediate assisted retry twin on c-alpha must NOT decay evidence or increment independentAttempts
  const retryId = prog.retryQueue[0]?.id ?? 'r-1';
  const rRetry = shuffleQuestionForRender(q1Twin, 'retry_twin', retryId);
  prog = applyAnswerToProgress(prog, rRetry, rRetry.correctIndices, cleanTel, {
    nowMs: t0 + 180_000,
  }).nextProgress;
  assert.equal(prog.conceptStats['c-alpha'].scoreSum, savedScore);
  assert.equal(prog.conceptStats['c-alpha'].informationSum, savedInfo);
  assert.equal(prog.conceptStats['c-alpha'].independentAttempts, 1);
  assert.equal(prog.conceptStats['c-alpha'].attempts, 2); // lifetime valid count still increments
  assert.equal(prog.conceptStats['c-alpha'].status, 'recovered_assisted');

  // 4) Hinted attempt after cooldown (assisted) must NOT decay evidence or increment independentAttempts
  const rHint = shuffleQuestionForRender(q1, 'adaptive', null);
  prog = applyAnswerToProgress(
    prog,
    rHint,
    rHint.correctIndices,
    { ...cleanTel, hintUsed: true },
    { nowMs: t0 + 2 * 3_600_000 }
  ).nextProgress;
  assert.equal(prog.conceptStats['c-alpha'].scoreSum, savedScore);
  assert.equal(prog.conceptStats['c-alpha'].informationSum, savedInfo);
  assert.equal(prog.conceptStats['c-alpha'].independentAttempts, 1);

  // 5) Invalid rapid spam on c-alpha must leave conceptStats untouched
  const beforeSpam = { ...prog.conceptStats['c-alpha'] };
  const rSpam = shuffleQuestionForRender(q1, 'adaptive', null);
  prog = applyAnswerToProgress(
    prog,
    rSpam,
    [wrongIndexOf(rSpam)],
    telemetryFor({ activeTimeMs: 400, totalWallTimeMs: 400 }),
    { nowMs: t0 + 3 * 3_600_000 }
  ).nextProgress;
  assert.deepEqual(prog.conceptStats['c-alpha'], beforeSpam);
});

test('Step 3: ConceptStatus lifecycle — validated delayed recovery suppresses stale remediation priority without deleting history', () => {
  // Easy item missed -> strong negative scoreSum; harder/medium item passed 3 days later -> residual still negative
  const easyQ = makeQuestion({ id: 'lc-easy', conceptId: 'c-life', topic: 'Topic A', elo: 850 });
  const twinQ = makeQuestion({ id: 'lc-twin', conceptId: 'c-life', topic: 'Topic A', elo: 950 });
  const appQ = makeQuestion({ id: 'lc-app', conceptId: 'c-life', topic: 'Topic A', elo: 900 });
  // Distinct item for the 48h-later separated success: an identical item inside
  // the 7-day repeat cooldown cannot supply independent evidence (v2 Task B).
  const appQ2 = makeQuestion({ id: 'lc-app2', conceptId: 'c-life', topic: 'Topic A', elo: 900 });
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });
  const t0 = 1_700_000_000_000;

  let prog = createInitialProgress(['Topic A']);
  assert.equal(getConceptStatus(prog.conceptStats['c-life']), 'unseen');

  // 1) Day 0: miss easy question -> needs_review, high remediation priority
  const r1 = shuffleQuestionForRender(easyQ, 'adaptive', null);
  prog = applyAnswerToProgress(prog, r1, [wrongIndexOf(r1)], cleanTel, { nowMs: t0 }).nextProgress;
  assert.equal(prog.conceptStats['c-life'].status, 'needs_review');
  assert.ok(computeConceptRemediationPriority(prog.conceptStats['c-life']) >= 0.45);
  assert.equal(prog.retryQueue.length, 1);

  // 2) Day 0 + 3 min: immediate assisted twin success -> recovered_assisted
  const r2 = shuffleQuestionForRender(twinQ, 'retry_twin', prog.retryQueue[0].id);
  const res2 = applyAnswerToProgress(prog, r2, r2.correctIndices, cleanTel, {
    nowMs: t0 + 3 * 60_000,
  });
  prog = res2.nextProgress;
  assert.equal(prog.conceptStats['c-life'].status, 'recovered_assisted');
  assert.deepEqual(res2.feedback.breakthrough, {
    previousStatus: 'needs_review',
    newStatus: 'recovered_assisted',
  });
  assert.equal(prog.retryQueue.length, 0);

  // 3) Day 3 (72h later): clean independent success -> recovered!
  //    Even though the discounted residual scoreSum is still negative from the easy miss,
  //    validated recovery MUST suppress remediationPriority to 0 while retaining history.
  const t3 = t0 + 3 * 86_400_000;
  const r3 = shuffleQuestionForRender(appQ, 'adaptive', null);
  const res3 = applyAnswerToProgress(prog, r3, r3.correctIndices, cleanTel, { nowMs: t3 });
  prog = res3.nextProgress;
  const afterRecovery = prog.conceptStats['c-life'];
  assert.equal(afterRecovery.status, 'recovered');
  assert.deepEqual(res3.feedback.breakthrough, {
    previousStatus: 'recovered_assisted',
    newStatus: 'recovered',
  });
  assert.ok(
    (afterRecovery.scoreSum ?? 0) < 0,
    'historical negative evidence must remain intact rather than erased'
  );
  assert.equal(afterRecovery.independentAttempts, 2);
  assert.equal(
    computeConceptRemediationPriority(afterRecovery),
    0,
    'validated delayed recovery must suppress historical remediation urgency'
  );

  // 4) Day 5 (48h later): second separated independent success -> retained!
  const t5 = t3 + 2 * 86_400_000;
  const r4 = shuffleQuestionForRender(appQ2, 'adaptive', null);
  const res4 = applyAnswerToProgress(prog, r4, r4.correctIndices, cleanTel, { nowMs: t5 });
  prog = res4.nextProgress;
  assert.equal(prog.conceptStats['c-life'].status, 'retained');
  assert.deepEqual(res4.feedback.breakthrough, {
    previousStatus: 'recovered',
    newStatus: 'retained',
  });
  assert.equal(computeConceptRemediationPriority(prog.conceptStats['c-life']), 0);

  // 5) Repeated failures -> priority_review (urgency >= 0.75)
  const f1 = shuffleQuestionForRender(easyQ, 'adaptive', null);
  let failProg = applyAnswerToProgress(
    createInitialProgress(['Topic A']),
    f1,
    [wrongIndexOf(f1)],
    cleanTel,
    { nowMs: t0 }
  ).nextProgress;
  const f2 = shuffleQuestionForRender(twinQ, 'retry_twin', failProg.retryQueue[0].id);
  failProg = applyAnswerToProgress(failProg, f2, [wrongIndexOf(f2)], cleanTel, {
    nowMs: t0 + 120_000,
  }).nextProgress;
  assert.equal(failProg.conceptStats['c-life'].status, 'priority_review');
  assert.ok(computeConceptRemediationPriority(failProg.conceptStats['c-life']) >= 0.75);

  // 6) First clean independent success -> promising; same-session repeat (< 12h) stays promising; +24h -> retained
  let promProg = createInitialProgress(['Topic A']);
  const p1 = shuffleQuestionForRender(easyQ, 'adaptive', null);
  promProg = applyAnswerToProgress(promProg, p1, p1.correctIndices, cleanTel, { nowMs: t0 }).nextProgress;
  assert.equal(promProg.conceptStats['c-life'].status, 'promising');
  const p2 = shuffleQuestionForRender(twinQ, 'adaptive', null);
  promProg = applyAnswerToProgress(promProg, p2, p2.correctIndices, cleanTel, {
    nowMs: t0 + 30 * 60_000, // 30 min later: outside 10-min feedback cooldown, < 12h retention window
  }).nextProgress;
  assert.equal(promProg.conceptStats['c-life'].status, 'promising');
  const p3 = shuffleQuestionForRender(appQ, 'adaptive', null);
  promProg = applyAnswerToProgress(promProg, p3, p3.correctIndices, cleanTel, {
    nowMs: t0 + 24 * 3_600_000,
  }).nextProgress;
  assert.equal(promProg.conceptStats['c-life'].status, 'retained');
});

test('Step 3: feedback exposure is tracked independently from valid attempts & FSRS, and gates independence', () => {
  const q1 = makeQuestion({ id: 'exp-1', conceptId: 'c-exp', topic: 'Topic A', elo: 1200 });
  const q2 = makeQuestion({ id: 'exp-2', conceptId: 'c-fresh', topic: 'Topic A', elo: 1200 });
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });
  const spamTel = telemetryFor({ activeTimeMs: 400, totalWallTimeMs: 400 });
  const t0 = 1_700_000_000_000;

  // A) Invalid spam with revealsFeedback=true leaves conceptStats undefined (NO FSRS init)
  //    yet records feedbackExposureAtMs so an immediate follow-up is NOT treated as independent!
  const p0 = createInitialProgress(['Topic A']);
  const rSpam = shuffleQuestionForRender(q1, 'adaptive', null);
  const afterSpam = applyAnswerToProgress(p0, rSpam, [wrongIndexOf(rSpam)], spamTel, {
    revealsFeedback: true,
    nowMs: t0,
  }).nextProgress;
  assert.equal(afterSpam.conceptStats['c-exp'], undefined, 'spam must not initialize FSRS');
  assert.equal(getConceptLastFeedbackMs(afterSpam, 'c-exp'), t0);
  assert.equal(hasRecentFeedbackExposure(afterSpam, 'c-exp', t0 + 30_000), true);

  const rImmediate = shuffleQuestionForRender(q1, 'adaptive', null);
  const afterImmediate = applyAnswerToProgress(
    afterSpam,
    rImmediate,
    rImmediate.correctIndices,
    cleanTel,
    { nowMs: t0 + 30_000 }
  );
  assert.equal(afterImmediate.feedback.behavior?.measurementWeight, 0);
  assert.equal(afterImmediate.feedback.eloDelta, 0);
  assert.equal(afterImmediate.nextProgress.conceptStats['c-exp'].independentAttempts, 0);
  assert.equal(afterImmediate.nextProgress.conceptStats['c-exp'].status, 'recovered_assisted');

  // B) Explicit post-exam explanation exposure via recordConceptFeedbackExposure
  const exposed = recordConceptFeedbackExposure(p0, 'c-exp', t0);
  assert.equal(exposed.conceptStats['c-exp'], undefined, 'opening explanation must not create FSRS state');
  assert.equal(exposed.totalAnswered, 0);
  assert.equal(exposed.questionNumber, 1);
  assert.equal(hasRecentFeedbackExposure(exposed, 'c-exp', t0 + 120_000), true);
  assert.equal(
    hasRecentFeedbackExposure(exposed, 'c-exp', t0 + CONCEPT_EVIDENCE.FEEDBACK_COOLDOWN_MS + 1),
    false
  );

  // Follow-up 2 minutes after viewing exam explanation is non-independent (w = 0)
  const rPostExam = shuffleQuestionForRender(q1, 'adaptive', null);
  const postExamRes = applyAnswerToProgress(exposed, rPostExam, rPostExam.correctIndices, cleanTel, {
    nowMs: t0 + 120_000,
  });
  assert.equal(postExamRes.feedback.behavior?.measurementWeight, 0);
  assert.equal(postExamRes.feedback.eloDelta, 0);

  // C) Deferred feedback (exam_sim: revealsFeedback = false) does NOT mark feedback exposure
  const rDeferred = shuffleQuestionForRender(q2, 'adaptive', null);
  const afterDeferred = applyAnswerToProgress(p0, rDeferred, rDeferred.correctIndices, cleanTel, {
    revealsFeedback: false,
    nowMs: t0,
  }).nextProgress;
  assert.equal(getConceptLastFeedbackMs(afterDeferred, 'c-fresh'), 0);
  assert.equal(hasRecentFeedbackExposure(afterDeferred, 'c-fresh', t0 + 30_000), false);

  // D) Selector avoids recently feedback-exposed concepts when unexposed alternatives exist
  const recentlyExposed = recordConceptFeedbackExposure(p0, 'c-exp', Date.now());
  const nextPick = selectNextQuestion([q1, q2], recentlyExposed, null, 'adaptive');
  assert.ok(nextPick);
  assert.equal(nextPick.source.conceptId, 'c-fresh');
});

test('Step 3: v2 ConceptStats (without legacy elo/rd) and feedbackExposureAtMs survive storage migration round-trip', () => {
  const q = makeQuestion({ id: 'st-1', conceptId: 'c-store', topic: 'Topic A', elo: 1150 });
  // Distinct item for the 2-day-later recovery success (identical items inside
  // the repeat cooldown cannot supply independent evidence — v2 Task B).
  const q2 = makeQuestion({ id: 'st-1b', conceptId: 'c-store', topic: 'Topic A', elo: 1150 });
  const cleanTel = telemetryFor({ activeTimeMs: 9000, hoverCount: 4, uniqueOptionsHovered: 2 });
  const t0 = 1_700_000_000_000;

  let prog = createInitialProgress(['Topic A']);
  const r1 = shuffleQuestionForRender(q, 'adaptive', null);
  prog = applyAnswerToProgress(prog, r1, [wrongIndexOf(r1)], cleanTel, { nowMs: t0 }).nextProgress;
  const r2 = shuffleQuestionForRender(q2, 'adaptive', null);
  prog = applyAnswerToProgress(prog, r2, r2.correctIndices, cleanTel, {
    nowMs: t0 + 2 * 86_400_000,
  }).nextProgress;
  prog = recordConceptFeedbackExposure(prog, 'c-only-exposed', t0 + 1000);

  const hydrated = migrateUserProgress(JSON.parse(JSON.stringify(prog)));
  assert.deepEqual(hydrated.conceptStats['c-store'], prog.conceptStats['c-store']);
  assert.equal(hydrated.conceptStats['c-store'].elo, undefined);
  assert.equal(hydrated.conceptStats['c-store'].status, 'recovered');
  assert.equal(hydrated.feedbackExposureAtMs?.['c-only-exposed'], t0 + 1000);
});

// ---------------------------------------------------------------------------
// 11. Step 3.1 corrective patch regression suite (Astra Step 3 review)
// ---------------------------------------------------------------------------

test('Step 3: crossing the feedback cutoff during an answer does not restore independence', () => {
  const q = makeQuestion({ id: 'cross', conceptId: 'cross', topic: 'Topic A' });
  const t = 1_700_000_000_000;
  const p = recordConceptFeedbackExposure(createInitialProgress(['Topic A']), 'cross', t);
  const r = selectNextQuestion([q], p, null, 'adaptive');
  assert.ok(r?.prediction);
  const end = t + CONCEPT_EVIDENCE.FEEDBACK_COOLDOWN_MS;
  const shown = { ...r, prediction: { ...r.prediction, predictedAtMs: end - 1000 } };
  const out = applyAnswerToProgress(
    p,
    shown,
    shown.correctIndices,
    telemetryFor({ activeTimeMs: 2000 }),
    { nowMs: end + 1000 }
  );
  const after = out.nextProgress;
  assert.equal(after.conceptStats.cross.independentAttempts, 0);
  assert.deepEqual(after.topicStats['Topic A'].eapLogPost, p.topicStats['Topic A'].eapLogPost);
  assert.equal(isCalibrationEligible(after.answerHistory[0]), false);
});

test('Step 3: reviewing the solution 15 minutes ago prevents a new 12-hour retention credit', () => {
  const q = makeQuestion({ id: 'gap', conceptId: 'gap', topic: 'Topic A' });
  // Distinct item for the second presentation: identical items inside the
  // repeat cooldown would confound the feedback-exposure timing under test
  // (v2 Task B). Concept-level exposure applies to any item of "gap".
  const q2 = makeQuestion({ id: 'gap-2', conceptId: 'gap', topic: 'Topic A' });
  const r = shuffleQuestionForRender(q, 'adaptive', null);
  const r2 = shuffleQuestionForRender(q2, 'adaptive', null);
  const tel = telemetryFor({ activeTimeMs: 9000 });
  const t = 1_700_000_000_000;
  const end = t + CONCEPT_EVIDENCE.RECOVERY_SEPARATION_MS;
  let p = applyAnswerToProgress(createInitialProgress(['Topic A']), r, r.correctIndices, tel, {
    nowMs: t,
  }).nextProgress;
  p = recordConceptFeedbackExposure(p, 'gap', end - 15 * 60_000);
  p = applyAnswerToProgress(p, r2, r2.correctIndices, tel, { nowMs: end }).nextProgress;
  assert.equal(p.conceptStats.gap.independentAttempts, 2);
  assert.equal(p.conceptStats.gap.separatedSuccessCount, 1);
  assert.equal(p.conceptStats.gap.status, 'promising');
});

test('Step 3: legacy streak does not invent a verified prior success', () => {
  const q = makeQuestion({ id: 'old', conceptId: 'old', topic: 'Topic A' });
  const p = createInitialProgress(['Topic A']);
  p.conceptStats.old = {
    conceptId: 'old',
    topic: 'Topic A',
    attempts: 2,
    correct: 2,
    streak: 2,
    stability: 3,
    lastSeenAt: 2,
    struggleCount: 0,
    avgTimeRatio: 1,
  };
  assert.equal(getConceptStatus(p.conceptStats.old), 'promising');
  const r = shuffleQuestionForRender(q, 'adaptive', null);
  const next = applyAnswerToProgress(
    p,
    r,
    r.correctIndices,
    telemetryFor({ activeTimeMs: 9000 })
  ).nextProgress;
  assert.equal(next.conceptStats.old.separatedSuccessCount, 1);
  assert.equal(next.conceptStats.old.status, 'promising');
});

test('Step 3: a hinted first success is not a prior failure', () => {
  const q = makeQuestion({ id: 'hint-first', conceptId: 'hf', topic: 'Topic A' });
  // Distinct item for the next-day clean success: an identical item at 24h sits
  // inside the 24h repeat band and would not be independent evidence (v2 Task B).
  const q2 = makeQuestion({ id: 'hint-first-2', conceptId: 'hf', topic: 'Topic A' });
  const r = shuffleQuestionForRender(q, 'adaptive', null);
  const r2 = shuffleQuestionForRender(q2, 'adaptive', null);
  const t = 1_700_000_000_000;
  const tel = telemetryFor({ activeTimeMs: 9000 });
  let p = applyAnswerToProgress(
    createInitialProgress(['Topic A']),
    r,
    r.correctIndices,
    { ...tel, hintUsed: true },
    { nowMs: t }
  ).nextProgress;
  p = applyAnswerToProgress(p, r2, r2.correctIndices, tel, { nowMs: t + 86_400_000 }).nextProgress;
  assert.equal(p.conceptStats.hf.status, 'promising');
  assert.equal(p.conceptStats.hf.independentCorrect, 1);
});

test('Step 3: selector can deliver a delayed unseen twin as a recovery probe', () => {
  const a = makeQuestion({ id: 'da', conceptId: 'delay', topic: 'Topic A' });
  const b = makeQuestion({ id: 'db', conceptId: 'delay', topic: 'Topic A' });
  const r = shuffleQuestionForRender(a, 'adaptive', null);
  const tel = telemetryFor({ activeTimeMs: 9000 });
  const p = applyAnswerToProgress(
    createInitialProgress(['Topic A']),
    r,
    [wrongIndexOf(r)],
    tel,
    { nowMs: Date.now() - 3 * 86_400_000 }
  ).nextProgress;
  assert.ok(p.retryQueue.length);
  p.questionNumber = p.retryQueue[0].dueAtQuestion;
  const probe = selectNextQuestion([a, b], p, null, 'adaptive');
  assert.ok(probe);
  assert.equal(probe.source.id, 'db');
  assert.equal(probe.deliveryMode, 'adaptive');
  assert.equal(probe.retryId, p.retryQueue[0].id);
  const next = applyAnswerToProgress(p, probe, probe.correctIndices, tel).nextProgress;
  assert.equal(next.conceptStats.delay.status, 'recovered');
  assert.equal(next.conceptStats.delay.independentAttempts, 2);
  assert.equal(next.retryQueue.length, 0);
});

test('Step 3: a surprising easy miss raises more remediation urgency than a hard miss', () => {
  function priority(elo: number): number {
    const q = makeQuestion({ id: 'test', conceptId: 'test', topic: 'Topic A', elo });
    const r = shuffleQuestionForRender(q, 'adaptive', null);
    const out = applyAnswerToProgress(
      createInitialProgress(['Topic A']),
      r,
      [wrongIndexOf(r)],
      telemetryFor({ activeTimeMs: 9000 })
    );
    return computeConceptRemediationPriority(out.nextProgress.conceptStats.test);
  }
  assert.ok(priority(850) > priority(1550));
});

test('Step 3: Course Map mastered tier requires >= 75% retained concepts (not single-success promising)', () => {
  const pool = [
    makeQuestion({ id: 'cm-1', conceptId: 'cm-c1', topic: 'Topic A', elo: 1400 }),
    makeQuestion({ id: 'cm-2', conceptId: 'cm-c2', topic: 'Topic A', elo: 1400 }),
  ];
  const tel = telemetryFor({ activeTimeMs: 9000 });
  const t0 = Date.now() - 2 * 86_400_000;
  let prog = createInitialProgress(['Topic A']);
  // High Topic Elo (>= 75% mastery) but only 1 success per concept ('promising')
  prog.topicStats['Topic A'].elo = 1450;
  for (const q of pool) {
    const r = shuffleQuestionForRender(q, 'adaptive', null);
    prog = applyAnswerToProgress(prog, r, r.correctIndices, tel, { nowMs: t0 }).nextProgress;
  }
  const chPromising = computeChapterOverviews(pool, prog)[0];
  assert.equal(chPromising.retainedConcepts, 0);
  assert.notEqual(chPromising.tier, 'mastered', 'single-attempt promising concepts cannot grant mastered tier');

  // Second separated independent success on both concepts -> retained -> mastered!
  // (Distinct twin items: identical items inside the 7-day repeat cooldown
  // cannot supply independent evidence — v2 Task B.)
  const pool2 = [
    makeQuestion({ id: 'cm-1b', conceptId: 'cm-c1', topic: 'Topic A', elo: 1400 }),
    makeQuestion({ id: 'cm-2b', conceptId: 'cm-c2', topic: 'Topic A', elo: 1400 }),
  ];
  for (const q of pool2) {
    const r = shuffleQuestionForRender(q, 'adaptive', null);
    prog = applyAnswerToProgress(prog, r, r.correctIndices, tel, { nowMs: Date.now() }).nextProgress;
  }
  const chRetained = computeChapterOverviews(pool, prog)[0];
  assert.equal(chRetained.retainedConcepts, 2);
  assert.equal(chRetained.tier, 'mastered');
});