/**
 * Idea #13 — twin quality + spacing floors (Opus 5.6 ruling 2026-12-25).
 *
 * Pins the canonical-path gates added in this batch:
 * - RETRY_FEEDBACK_FLOOR_MS: no canonical retry (any label) within 2 minutes
 *   of the concept's last feedback reveal (ruling (a)).
 * - TWIN_RESURFACE_MIN_STEPS: a SEEN twin may only re-surface as a fallback
 *   retry after >= 8 question-steps since its lastSeenAt AND >= 10 min since
 *   concept feedback (ruling (b), options 2+3); otherwise the retry is HELD
 *   and another concept is never substituted for it.
 * - Evidence rule: an answer within 12h of concept feedback is locally
 *   dependent and must NOT sharpen the topic EAP posterior.
 * - Idea #13(c) linter twin checks (near-identical stems, identical normalized
 *   option sets, Elo gaps) are WARN ONLY and never populate the blocking list.
 *
 * Legacy SELECTION/ENQUEUE are frozen — selection reads no feedback fields at
 * all, which is pinned below. Under ruling (d) option 1 (reviewer
 * 2026-12-25) the legacy APPLY arm is EFFECTIVE: it reads pre-existing
 * feedback state AND records its own exposure; the A/B benchmark runs on a
 * simulated clock and the recaptured baseline diverges from the pre-#13
 * capture exactly by the ruling-(d) Elo freeze. Both the read side (seeded
 * state) and the write side (the arm's own activity) are pinned below.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { PoolQuestion, UserProgress } from '../src/types/quiz';
import { createDefaultTelemetry } from '../src/engine/behaviorTelemetry';
import {
  applyAnswerToProgress,
  applyAnswerToProgressLegacy,
  createInitialProgress,
  extractTopics,
  selectNextQuestion,
  selectNextQuestionLegacy,
  shuffleQuestionForRender,
  RETRY_FEEDBACK_FLOOR_MS,
  TWIN_RESURFACE_MIN_STEPS,
} from '../src/engine/adaptiveEngine';
import {
  lintQuestions,
  TWIN_ELO_GAP_MIN,
  TWIN_STEM_JACCARD_MIN,
} from '../src/utils/poolLinter';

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

function wrongIndexOf(rendered: { correctIndices: number[] }): number {
  return rendered.correctIndices.includes(0) ? 1 : 0;
}

/** Clean, fully-independent telemetry (mirrors engine.test.ts 'mastered_fluent' preset). */
function cleanTelemetry() {
  return {
    ...createDefaultTelemetry(13000),
    totalWallTimeMs: 13200,
    hoverCount: 5,
    hoverSwitches: 1,
    uniqueOptionsHovered: 2,
  };
}

// ---------------------------------------------------------------------------
// 1. Threshold pins
// ---------------------------------------------------------------------------

test('idea #13 pins: retry feedback floor, twin resurface steps, linter twin thresholds', () => {
  assert.equal(RETRY_FEEDBACK_FLOOR_MS, 2 * 60_000, '2-minute feedback floor');
  assert.equal(TWIN_RESURFACE_MIN_STEPS, 8, '8-question-step seen-twin floor');
  assert.equal(TWIN_STEM_JACCARD_MIN, 0.85, 'near-identical stem overlap threshold');
  assert.equal(TWIN_ELO_GAP_MIN, 150, 'same-concept Elo gap smell threshold');
});

// ---------------------------------------------------------------------------
// 2. Ruling (a): the 2-minute feedback floor holds a due retry
// ---------------------------------------------------------------------------

test('idea #13a: canonical retry is HELD within the 2-minute feedback floor, served after it passes', () => {
  const twinA = makeQuestion({ id: 'tw-a', conceptId: 'git-object-model' });
  const twinB = makeQuestion({ id: 'tw-b', conceptId: 'git-object-model', elo: 1250 });
  const other = makeQuestion({ id: 'ot-1', conceptId: 'other-concept' });
  const pool = [twinA, twinB, other];

  let progress = createInitialProgress(extractTopics(pool));
  // Miss twinA with feedback revealed NOW -> retry queued, feedback clock starts.
  const rendered = shuffleQuestionForRender(twinA, 'adaptive', null);
  const applied = applyAnswerToProgress(progress, rendered, [wrongIndexOf(rendered)]);
  progress = applied.nextProgress;
  assert.equal(applied.feedback.isCorrect, false);
  assert.equal(progress.retryQueue.length, 1);
  assert.equal(progress.retryQueue[0].conceptId, 'git-object-model');

  // Make the retry due — but the feedback floor (2 min) has NOT passed.
  progress = { ...progress, questionNumber: progress.retryQueue[0].dueAtQuestion };
  const held = selectNextQuestion(pool, progress, null);
  assert.ok(held, 'ordinary selection must continue while the retry is held');
  assert.equal(
    held.source.id,
    'ot-1',
    'held retry must fall through to an independent concept, never re-present the missed concept'
  );
  assert.notEqual(held.deliveryMode, 'retry_twin');
  assert.notEqual(held.deliveryMode, 'retry_shuffled');
  assert.equal(progress.retryQueue.length, 1, 'held retry stays queued');

  // Backdate concept feedback past the 2-minute floor -> unseen twin now serves.
  const feedbackBackdated = Date.now() - 3 * 60_000;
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
  const served = selectNextQuestion(pool, progress, null);
  assert.ok(served);
  assert.equal(served.deliveryMode, 'retry_twin', 'retry serves via unseen twin');
  assert.equal(served.source.id, 'tw-b', 'unseen twin is the retry vehicle');
});

// ---------------------------------------------------------------------------
// 3. Boundaries: the 2-minute floor just below vs just above
// ---------------------------------------------------------------------------

test('idea #13 boundary: the 2-minute feedback floor holds 500ms short and serves 500ms over', () => {
  const twinA = makeQuestion({ id: 'tw-a', conceptId: 'git-object-model' });
  const twinB = makeQuestion({ id: 'tw-b', conceptId: 'git-object-model', elo: 1250 });
  const other = makeQuestion({ id: 'ot-1', conceptId: 'other-concept' });
  const pool = [twinA, twinB, other];

  let progress = createInitialProgress(extractTopics(pool));
  const rendered = shuffleQuestionForRender(twinA, 'adaptive', null);
  const applied = applyAnswerToProgress(progress, rendered, [wrongIndexOf(rendered)]);
  progress = {
    ...applied.nextProgress,
    questionNumber: applied.nextProgress.retryQueue[0].dueAtQuestion,
  };

  const backdate = (msAgo: number): UserProgress => ({
    ...progress,
    conceptStats: {
      ...progress.conceptStats,
      'git-object-model': {
        ...progress.conceptStats['git-object-model'],
        lastFeedbackAtMs: Date.now() - msAgo,
      },
    },
    feedbackExposureAtMs: {
      ...(progress.feedbackExposureAtMs ?? {}),
      'git-object-model': Date.now() - msAgo,
    },
  });

  // 500ms short of the floor: HELD — ordinary selection serves the other concept.
  const held = selectNextQuestion(pool, backdate(RETRY_FEEDBACK_FLOOR_MS - 500), null);
  assert.ok(held);
  assert.equal(held.source.id, 'ot-1', 'retry stays held 500ms inside the floor');
  assert.notEqual(held.deliveryMode, 'retry_twin');

  // 500ms past the floor: served via the unseen twin.
  const served = selectNextQuestion(pool, backdate(RETRY_FEEDBACK_FLOOR_MS + 500), null);
  assert.ok(served);
  assert.equal(served.deliveryMode, 'retry_twin');
  assert.equal(served.source.id, 'tw-b');
});

// ---------------------------------------------------------------------------
// 4. Ruling (b): seen-twin resurface needs 8 steps AND the 10-min cooldown
// ---------------------------------------------------------------------------

test('idea #13b: seen-twin resurface is gated by 8 question-steps plus the feedback cooldown', () => {
  const twinA = makeQuestion({ id: 'tw-a', conceptId: 'git-object-model' });
  const twinB = makeQuestion({ id: 'tw-b', conceptId: 'git-object-model' });
  const other = makeQuestion({ id: 'ot-1', conceptId: 'other-concept' });
  const pool = [twinA, twinB, other];

  // Both twins already seen at step 10; concept feedback 11 min ago (past the
  // 2-min floor AND the 10-min cooldown); retry due at step 10.
  const progress: UserProgress = {
    ...createInitialProgress(extractTopics(pool)),
    questionNumber: 10,
    seenQuestionIds: ['tw-a', 'tw-b'],
    questionStats: {
      'tw-a': { attempts: 1, correct: 0, lastSeenAt: 10 },
      'tw-b': { attempts: 1, correct: 0, lastSeenAt: 10 },
    },
    feedbackExposureAtMs: { 'git-object-model': Date.now() - 11 * 60_000 },
    retryQueue: [
      {
        id: 'r-1',
        conceptId: 'git-object-model',
        topic: 'Topic A',
        missedQuestionId: 'tw-a',
        dueAtQuestion: 10,
        missedCount: 1,
      },
    ],
  };

  // stepsSinceLastSeen = 0 < 8 for both seen options -> retry HELD; the queue
  // entry survives and ordinary selection serves the independent concept.
  const held = selectNextQuestion(pool, progress, null);
  assert.ok(held);
  assert.equal(held.source.id, 'ot-1', 'held retry must not resurface a seen twin too early');
  assert.notEqual(held.deliveryMode, 'retry_shuffled');
  assert.equal(progress.retryQueue.length, 1, 'held retry stays queued');

  // Advance 8 question-steps -> the least-recently-seen seen twin re-surfaces,
  // still explicitly retry-labelled. Seven steps (questionNumber 17) is one
  // short of the floor and must still hold.
  const almost = selectNextQuestion(pool, { ...progress, questionNumber: 17 }, null);
  assert.ok(almost);
  assert.equal(almost.source.id, 'ot-1', 'seven steps is one short of TWIN_RESURFACE_MIN_STEPS');
  assert.notEqual(almost.deliveryMode, 'retry_shuffled');

  const later = { ...progress, questionNumber: 18 };
  const served = selectNextQuestion(pool, later, null);
  assert.ok(served);
  assert.equal(served.deliveryMode, 'retry_shuffled', 'resurfaced seen twin keeps the retry label');
  assert.equal(served.source.id, 'tw-b', 'the seen (non-missed) twin resurfaces first');
});

// ---------------------------------------------------------------------------
// 5. Evidence rule: answers within 12h of concept feedback do not sharpen EAP
// ---------------------------------------------------------------------------

test('idea #13: an answer within 12h of concept feedback does not sharpen the topic EAP', () => {
  // Three DISTINCT twins of one concept: re-presenting the same questionId
  // within 24h would trip the pre-existing item-repeat rule (weight 0) and
  // freeze the posterior for the wrong reason.
  const q1 = makeQuestion({ id: 'eap-q1', conceptId: 'c-eap', elo: 1300 });
  const q2 = makeQuestion({ id: 'eap-q2', conceptId: 'c-eap', elo: 1300 });
  const q3 = makeQuestion({ id: 'eap-q3', conceptId: 'c-eap', elo: 1300 });
  const progress = createInitialProgress(['Topic A']);
  const t0 = 1_700_000_000_000;

  // 1) Clean independent correct answer at t0; feedback revealed -> starts the
  //    12h recovery-separation clock for this concept.
  const first = shuffleQuestionForRender(q1, 'adaptive', null);
  const sub1 = applyAnswerToProgress(
    progress,
    first,
    [...first.correctIndices],
    cleanTelemetry(),
    { nowMs: t0 }
  );
  assert.ok(sub1.feedback.eloDelta > 0, 'clean answer outside any feedback window updates EAP');
  const eapAfter1 = sub1.nextProgress.topicStats['Topic A'].eapLogPost;

  // 2) JUST BELOW 12h (t0 + 12h - 1s), on another twin: locally dependent on
  //    the explanation -> EAP posterior and Elo frozen even though
  //    behavior.measurementWeight is a full 1. Branching from sub1 keeps the
  //    prior feedback exactly t0 for both boundary cases (no rolling-window
  //    interference between them).
  const subA = shuffleQuestionForRender(q2, 'adaptive', null);
  const justBelow = applyAnswerToProgress(
    sub1.nextProgress,
    subA,
    [...subA.correctIndices],
    cleanTelemetry(),
    { nowMs: t0 + 12 * 60 * 60_000 - 1000 }
  );
  assert.equal(justBelow.feedback.behavior?.measurementWeight, 1, 'twin attempt is behaviorally clean');
  assert.equal(justBelow.feedback.eloDelta, 0, 'answer 1s inside the window carries no EAP weight');
  assert.equal(justBelow.feedback.newElo, justBelow.feedback.previousElo);
  assert.deepEqual(
    justBelow.nextProgress.topicStats['Topic A'].eapLogPost,
    eapAfter1,
    'topic EAP posterior must be preserved verbatim'
  );

  // 3) EXACTLY at 12h (t0 + 12h): the window is `< RECOVERY_SEPARATION_MS`, so
  //    this answer is clean and sharpens the posterior. It also pins the
  //    read-before-write ordering: the prior feedback timestamp is captured
  //    BEFORE this submission records its own — if the write came first the
  //    elapsed time would be 0 and this answer would freeze too.
  const subB = shuffleQuestionForRender(q3, 'adaptive', null);
  const exactlyAt = applyAnswerToProgress(
    sub1.nextProgress,
    subB,
    [...subB.correctIndices],
    cleanTelemetry(),
    { nowMs: t0 + 12 * 60 * 60_000 }
  );
  assert.notDeepEqual(
    exactlyAt.nextProgress.topicStats['Topic A'].eapLogPost,
    eapAfter1,
    'at exactly 12h the answer must update the posterior again'
  );
});

// ---------------------------------------------------------------------------
// 5b. Ruling (d): the evidence rule applies to BOTH arms — legacy pin
// ---------------------------------------------------------------------------

test('idea #13d: the legacy apply arm freezes topic Elo within 12h of pre-existing concept feedback', () => {
  const q = makeQuestion({ id: 'lg-q', conceptId: 'c-legacy', elo: 1300 });
  const progress = createInitialProgress(['Topic A']);
  const render = () => shuffleQuestionForRender(q, 'adaptive', null);

  // (1) No feedback state anywhere -> the legacy arm behaves exactly as the
  //     frozen baseline pins it (a wrong answer on a 1300 item moves the Elo).
  const r1 = render();
  const clean = applyAnswerToProgressLegacy(progress, r1, [wrongIndexOf(r1)]);
  assert.ok(clean.feedback.eloDelta < 0, 'baseline legacy Elo still updates with no feedback state');

  // (2) Pre-existing concept feedback 1h ago (seeded directly; the legacy arm
  //     itself never writes timestamps) -> contaminated -> Elo frozen EXACTLY
  //     (raw float preserved, no rounding/clamping downstream), while answer
  //     counters still increment (frozen evidence, not a skipped answer).
  const withFeedback: UserProgress = {
    ...progress,
    feedbackExposureAtMs: { 'c-legacy': Date.now() - 60 * 60_000 },
  };
  const r2 = render();
  const frozen = applyAnswerToProgressLegacy(withFeedback, r2, [wrongIndexOf(r2)]);
  assert.equal(frozen.feedback.eloDelta, 0, 'legacy arm must freeze inside the 12h window');
  assert.equal(
    frozen.nextProgress.topicStats['Topic A'].elo,
    withFeedback.topicStats['Topic A'].elo,
    'frozen Elo is the identical float, not merely a rounded copy'
  );
  assert.equal(frozen.nextProgress.topicStats['Topic A'].answered, 1);

  // (3) Feedback 13h ago -> beyond the separation window -> updates again.
  const aged: UserProgress = {
    ...progress,
    feedbackExposureAtMs: { 'c-legacy': Date.now() - 13 * 60 * 60_000 },
  };
  const r3 = render();
  const updated = applyAnswerToProgressLegacy(aged, r3, [wrongIndexOf(r3)]);
  assert.ok(
    updated.feedback.eloDelta < 0,
    'beyond 12h the legacy Elo update resumes'
  );
});

// ---------------------------------------------------------------------------
// 5b-2. Ruling (d) option 1: the legacy arm's OWN activity makes it effective
// ---------------------------------------------------------------------------

test('idea #13d (effective): legacy apply records feedback exposure, so the rule fires from legacy activity alone', () => {
  const q1 = makeQuestion({ id: 'w-q1', conceptId: 'c-eff' });
  const q2 = makeQuestion({ id: 'w-q2', conceptId: 'c-eff', elo: 1250 });
  const progress = createInitialProgress(extractTopics([q1, q2]));

  // (1) First answer reveals feedback -> exposure recorded (rolling Math.max).
  const r1 = shuffleQuestionForRender(q1, 'adaptive', null);
  const after1 = applyAnswerToProgressLegacy(progress, r1, [wrongIndexOf(r1)]);
  const recorded = after1.nextProgress.feedbackExposureAtMs?.['c-eff'];
  assert.equal(typeof recorded, 'number', 'legacy apply must record feedback exposure');
  assert.ok(Math.abs((recorded as number) - Date.now()) < 60_000, 'recorded at ~now');

  // (2) Immediate follow-up on a twin of the SAME concept: the rule now fires
  //     from the arm's OWN recorded state -> Elo frozen to the identical
  //     float, while counters still increment (frozen evidence, not skipped).
  const before2 = after1.nextProgress.topicStats['Topic A'].elo;
  const r2 = shuffleQuestionForRender(q2, 'adaptive', null);
  const after2 = applyAnswerToProgressLegacy(after1.nextProgress, r2, [wrongIndexOf(r2)]);
  assert.equal(after2.feedback.eloDelta, 0, 'own-recorded feedback within 12h freezes the update');
  assert.equal(after2.nextProgress.topicStats['Topic A'].elo, before2, 'identical float');
  assert.equal(after2.nextProgress.topicStats['Topic A'].answered, 2);

  // (3) Age ONLY the recorded entry past the window -> updates resume.
  const aged = {
    ...after2.nextProgress,
    feedbackExposureAtMs: {
      ...after2.nextProgress.feedbackExposureAtMs,
      'c-eff': Date.now() - 13 * 60 * 60_000,
    },
  };
  const r3 = shuffleQuestionForRender(q1, 'adaptive', null);
  const after3 = applyAnswerToProgressLegacy(aged, r3, [wrongIndexOf(r3)]);
  assert.ok(after3.feedback.eloDelta < 0, 'beyond 12h the legacy update resumes');
});

test('idea #13d: feedback timestamps never change the frozen legacy selection', () => {
  const qA = makeQuestion({ id: 'inv-a', conceptId: 'c-inv', elo: 1200 });
  const qB = makeQuestion({ id: 'inv-b', conceptId: 'c-inv', elo: 1300 });
  const qC = makeQuestion({ id: 'inv-c', conceptId: 'c-other', elo: 1100 });
  const pool = [qA, qB, qC];
  const progress = createInitialProgress(extractTopics(pool));

  // selectNextQuestionLegacy breaks top-K ties with Math.random(); pin the RNG
  // identically for each paired call across multiple draws so the invariant is
  // deterministic and non-flaky.
  const withPinnedRng = <T,>(seedVal: number, fn: () => T): T => {
    const orig = Math.random;
    Math.random = () => seedVal;
    try {
      return fn();
    } finally {
      Math.random = orig;
    }
  };

  // Fresh state: identical picks with and without feedback timestamps present.
  const withTs: UserProgress = {
    ...progress,
    feedbackExposureAtMs: { 'c-inv': Date.now() - 60_000, 'c-other': Date.now() - 60_000 },
  };
  for (const r of [0.0, 0.35, 0.7, 0.99]) {
    const plain = withPinnedRng(r, () => selectNextQuestionLegacy(pool, progress, null));
    const stamped = withPinnedRng(r, () => selectNextQuestionLegacy(pool, withTs, null));
    assert.ok(plain && stamped);
    assert.equal(
      stamped.source.id,
      plain.source.id,
      `selection ignores feedback timestamps (fresh state, r=${r})`
    );
    assert.equal(stamped.deliveryMode, plain.deliveryMode);
  }

  // Post-apply state (real timestamps recorded by the arm itself): stripping
  // them must not change the pick either. (selectNextQuestionLegacy reads no
  // feedback fields — verified by reading :698-780 — these pins enforce it.)
  const r1 = withPinnedRng(0.25, () => shuffleQuestionForRender(qA, 'adaptive', null));
  const after = withPinnedRng(0.25, () =>
    applyAnswerToProgressLegacy(progress, r1, [wrongIndexOf(r1)])
  );
  const stripped: UserProgress = { ...after.nextProgress, feedbackExposureAtMs: {} };
  for (const r of [0.0, 0.35, 0.7, 0.99]) {
    const keep = withPinnedRng(r, () => selectNextQuestionLegacy(pool, after.nextProgress, null));
    const strip = withPinnedRng(r, () => selectNextQuestionLegacy(pool, stripped, null));
    assert.ok(keep && strip);
    assert.equal(
      strip.source.id,
      keep.source.id,
      `selection ignores feedback timestamps (post-apply state, r=${r})`
    );
    assert.equal(strip.deliveryMode, keep.deliveryMode);
  }
});

// ---------------------------------------------------------------------------
// 5c. Ruling (a) exception: last-resort serving bypasses the floors, labelled
// ---------------------------------------------------------------------------

test('idea #13a: an exhausted pool force-serves the held retry, still labelled (last resort)', () => {
  // Single-question pool: after the miss there are NO independent candidates,
  // so the P2 last-resort path is the only way to serve anything.
  const twinA = makeQuestion({ id: 'tw-a', conceptId: 'solo-concept' });
  const pool = [twinA];

  let progress = createInitialProgress(extractTopics(pool));
  const rendered = shuffleQuestionForRender(twinA, 'adaptive', null);
  const applied = applyAnswerToProgress(progress, rendered, [wrongIndexOf(rendered)]);
  progress = {
    ...applied.nextProgress,
    questionNumber: applied.nextProgress.retryQueue[0].dueAtQuestion,
  };

  // Feedback was revealed moments ago: the 2-minute floor and the 8-step floor
  // both hold the gated passes; the forced last-resort pass must still serve,
  // NEVER as 'adaptive'.
  const served = selectNextQuestion(pool, progress, null);
  assert.ok(served, 'last resort must serve something when the pool is exhausted');
  assert.equal(served.source.id, 'tw-a');
  assert.equal(served.deliveryMode, 'retry_shuffled', 'last resort keeps an explicit retry label');
  assert.equal(served.selectionReasonCode, 'retry_weak');
  assert.ok(
    (served.selectionReason ?? '').includes('last resort'),
    'the reason string must document the bypass'
  );
});

// ---------------------------------------------------------------------------
// 6. Idea #13(c): linter twin-quality checks are warn-only
// ---------------------------------------------------------------------------

function twinQ(overrides: Partial<PoolQuestion> = {}): PoolQuestion {
  return makeQuestion({
    id: 't-1',
    conceptId: 'c-twin',
    topic: 'Tools',
    question: 'Which command creates a new branch?',
    options: ['alpha option', 'beta option', 'gamma option', 'delta option'],
    ...overrides,
  });
}

test('idea #13c: near-identical stems and identical option sets warn without blocking', () => {
  const report = lintQuestions([
    twinQ({ id: 't-1' }),
    twinQ({
      id: 't-2',
      // Same stem (Jaccard 1.00 >= 0.85); same option SET reordered + re-cased;
      // Elo only 100 apart (below the 150 gap threshold).
      question: 'Which command creates a new branch?',
      options: ['Delta option', 'BETA option', ' gamma option ', 'ALPHA option'],
      elo: 1200,
    }),
  ]);
  assert.equal(report.blocking.length, 0, 'twin quality must never block an import');
  assert.ok(
    report.warnings.some((w) => w.includes('Near-identical twin stems')),
    'expected a near-identical stem warning'
  );
  assert.ok(
    report.warnings.some((w) => w.includes('Identical option sets within concept')),
    'expected an identical-option-set warning'
  );
  assert.ok(
    !report.warnings.some((w) => w.includes('Elo gap within concept')),
    'a 100-point gap is below TWIN_ELO_GAP_MIN and must not warn'
  );
});

test('idea #13c: large same-concept Elo gaps warn alone; distinct twins stay quiet', () => {
  const gapped = lintQuestions([
    twinQ({ id: 'g-1', elo: 1100 }),
    twinQ({
      id: 'g-2',
      elo: 1100 + TWIN_ELO_GAP_MIN + 10,
      question: 'What does the tool actually do?',
      options: ['one', 'two', 'three', 'four'],
    }),
  ]);
  assert.equal(gapped.blocking.length, 0);
  assert.ok(
    gapped.warnings.some((w) => w.includes('Elo gap within concept')),
    'expected an Elo-gap warning'
  );
  assert.ok(
    !gapped.warnings.some((w) => w.includes('Near-identical twin stems')),
    'distinct stems must not warn'
  );
  assert.ok(
    !gapped.warnings.some((w) => w.includes('Identical option sets')),
    'distinct option sets must not warn'
  );

  const quiet = lintQuestions([
    twinQ({ id: 'q-1', elo: 1100 }),
    twinQ({
      id: 'q-2',
      elo: 1140,
      question: 'What does the tool actually do?',
      options: ['one', 'two', 'three', 'four'],
    }),
  ]);
  assert.equal(quiet.blocking.length, 0);
  assert.ok(
    !quiet.warnings.some(
      (w) =>
        w.includes('Near-identical twin stems') ||
        w.includes('Identical option sets') ||
        w.includes('Elo gap within concept')
    ),
    'well-separated distinct twins must produce no twin warnings'
  );

  // Identical stems across DIFFERENT concepts are not twins — groups are
  // compared pairwise within a conceptId only.
  const crossConcept = lintQuestions([
    twinQ({ id: 'x-1', conceptId: 'c-alpha' }),
    twinQ({ id: 'x-2', conceptId: 'c-beta' }),
  ]);
  assert.equal(crossConcept.blocking.length, 0);
  assert.ok(
    !crossConcept.warnings.some((w) => w.includes('twin stems') || w.includes('option sets')),
    'cross-concept similarity is out of scope for the twin checks'
  );
});

test('idea #13c: twin finding caps keep pathological pools bounded', () => {
  // 6 identical twins = 15 pairs per kind; only the first 10 warn, then an
  // "... N more pair(s)" suffix keeps the count honest.
  const six = Array.from({ length: 6 }, (_, i) =>
    twinQ({ id: `cap-${i}`, elo: 1100 })
  );
  const report = lintQuestions(six);
  assert.equal(report.blocking.length, 0, 'even a pathological twin pool never blocks');
  const stemWarnings = report.warnings.filter((w) => w.includes('Near-identical twin stems ('));
  const optionWarnings = report.warnings.filter((w) =>
    w.includes('Identical option sets within concept')
  );
  assert.equal(stemWarnings.length, 10, 'stem findings capped at 10');
  assert.equal(optionWarnings.length, 10, 'option-set findings capped at 10');
  assert.ok(
    report.warnings.some((w) => w.includes('Near-identical twin stems: ... 5 more pair(s)')),
    'stem suffix reports the overflow count'
  );
  assert.ok(
    report.warnings.some((w) => w.includes('Identical option sets: ... 5 more pair(s)')),
    'option-set suffix reports the overflow count'
  );
  assert.ok(
    !report.warnings.some((w) => w.includes('Elo gap')),
    'identical Elos produce no gap warnings'
  );
});