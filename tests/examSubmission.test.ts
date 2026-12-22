/**
 * Step 5 Batch 2 — Exam submission & solution timestamps (engine-only).
 *
 * Covers the Opus 5.6 B2 rules + fix round:
 *  - answers applied in submission order at their OWN timestamps;
 *  - unanswered items create no evidence ("Finish now" stamps only the id);
 *  - idempotency via committedExamFormIds (latest 50): A, B, then A again is
 *    a strict no-op returning the identical progress object;
 *  - foreign/duplicate/corrupt snapshots THROW before any stamping, and the
 *    form can still be committed correctly afterwards;
 *  - index space: snapshots store canonical indices, the commit converts to
 *    display positions via the rendered optionOrder, and the engine grade
 *    must equal the snapshot grade (tested with a non-identity multi-select
 *    shuffle, since identity order hides the bug);
 *  - item clock set at submission even with revealsFeedback:false;
 *  - recorded active time reaches the engine (full evidence weight);
 *  - history stores the prediction frozen in the form (not recomputed);
 *  - recordExamSolutionView: throws unless the form is committed, restarts
 *    the item clock never backwards, records monotonic feedback exposure and
 *    never marks the question attempted.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildExamAnswerSnapshot,
  buildMockExamForm,
  commitMockExamSubmission,
  createInitialProgress,
  hasRecentFeedbackExposure,
  recordExamSolutionView,
} from '../src/engine/adaptiveEngine';
import type { ExamAnswerSnapshot, MockExamForm } from '../src/engine/adaptiveEngine';
import { migrateUserProgress } from '../src/engine/storage';
import type { PoolQuestion, RenderedQuestion, UserProgress } from '../src/types/quiz';

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

const T0 = 1_700_000_000_000;

/** Deterministic mulberry32-style PRNG (same as examForm.test.ts). */
function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 2 topics x 2 medium concepts (4 distinct items), quota 2 per topic. */
function buildPool(): PoolQuestion[] {
  const pool: PoolQuestion[] = [];
  const topics = ['Algorithms', 'Data'];
  topics.forEach((topic, ti) => {
    for (let ci = 0; ci < 2; ci++) {
      pool.push({
        id: `q-${ti}${ci}`,
        conceptId: `c-${ti}${ci}`,
        topic,
        elo: 1150,
        isMultiSelect: false,
        question: `Question ${ti}${ci}?`,
        codeSnippet: null,
        options: ['a', 'b', 'c', 'd'],
        correctIndices: [1],
        explanation: `Explanation ${ti}${ci}.`,
      });
    }
  });
  return pool;
}

function buildTestForm(): MockExamForm {
  const form = buildMockExamForm(buildPool(), createInitialProgress(['Algorithms', 'Data']), {
    targetN: 4,
    nowMs: T0,
    rng: seededRng(11),
  });
  assert.ok(form);
  return form;
}

/**
 * Builds an EXAM-VALID snapshot for `item` (active time 30-60s => Stage-A
 * valid, no hint, first presentation of the item => full evidence weight).
 * `correct` picks rendered positions of the canonical correct option(s);
 * otherwise the first incorrect rendered position. NOTE: the correct set is
 * the CANONICAL source indices (`source.correctIndices`), matched against
 * `optionOrder` to recover the on-screen positions.
 */
function answerSnapshotFor(
  item: RenderedQuestion,
  correct: boolean,
  activeTimeMs: number,
  answeredAtMs: number
): ExamAnswerSnapshot {
  const order = item.optionOrder ?? [0, 1, 2, 3];
  const correctSet = new Set(item.source.correctIndices);
  const chosen = order
    .map((canonical, pos) => ({ canonical, pos }))
    .filter((p) => (correct ? correctSet.has(p.canonical) : !correctSet.has(p.canonical)))
    .slice(0, correct ? undefined : 1)
    .map((p) => p.pos);
  return buildExamAnswerSnapshot(
    item,
    chosen,
    activeTimeMs,
    answeredAtMs,
    // Real presentation: 30s before submission (within the item's dwell).
    answeredAtMs - 30_000
  );
}

// ---------------------------------------------------------------------------
// commitMockExamSubmission — happy path & rules
// ---------------------------------------------------------------------------

test('commitMockExamSubmission: applies answers in submission order, each at its own timestamp', () => {
  const form = buildTestForm();
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const [i0, i1, , i3] = form.questions;
  // Submitted out of chronological order on purpose (i3 first in the array).
  const snapshots = [
    answerSnapshotFor(i3, true, 45_000, T0 + 9_000),
    answerSnapshotFor(i0, false, 60_000, T0 + 3_000),
    answerSnapshotFor(i1, true, 30_000, T0 + 6_000),
  ];
  const result = commitMockExamSubmission(p0, form, snapshots);

  assert.equal(result.alreadyCommitted, false);
  assert.equal(result.appliedCount, 3);
  // Committed form id rides in the SAME progress object as the evidence.
  assert.deepEqual(result.progress.committedExamFormIds, [form.id]);

  // answerHistory is newest-last and carries each answer's OWN submission time.
  assert.equal(result.progress.answerHistory.length, 3);
  assert.deepEqual(
    result.progress.answerHistory.map((e) => e.questionId),
    [i0.source.id, i1.source.id, i3.source.id]
  );
  assert.deepEqual(
    result.progress.answerHistory.map((e) => e.timestamp),
    [T0 + 3_000, T0 + 6_000, T0 + 9_000]
  );

  // Item clock (lastAttemptAtMs) is set at submission, per item — even with
  // revealsFeedback:false (reviewer confirmation).
  assert.equal(result.progress.questionStats[i0.source.id].lastAttemptAtMs, T0 + 3_000);
  assert.equal(result.progress.questionStats[i1.source.id].lastAttemptAtMs, T0 + 6_000);
  assert.equal(result.progress.questionStats[i3.source.id].lastAttemptAtMs, T0 + 9_000);

  // Grading follows the snapshots: i0 wrong, i1 & i3 correct.
  assert.equal(result.progress.questionStats[i0.source.id].correct, 0);
  assert.equal(result.progress.questionStats[i1.source.id].correct, 1);
  assert.equal(result.progress.questionStats[i3.source.id].correct, 1);

  // Reviewer confirmation (telemetry): the recorded active time reaches the
  // engine — a 30-60s answer is a clean full-weight observation, never a
  // rapid guess: it counts as an independent attempt on the concept.
  assert.equal(result.progress.conceptStats[i1.source.conceptId]?.independentAttempts, 1);
  assert.equal(result.progress.conceptStats[i3.source.conceptId]?.independentAttempts, 1);

  // Reviewer confirmation (prediction): history stores the prediction frozen
  // in the form at build time, not a recomputed submit-time one.
  const entry = result.progress.answerHistory.find((e) => e.questionId === i1.source.id)!;
  assert.ok(entry.prediction, 'history entry must carry a prediction');
  assert.equal(entry.prediction?.predictedProb, i1.prediction?.predictedProb);
  assert.equal(entry.prediction?.predictedAtMs, i1.prediction?.predictedAtMs);
  assert.equal(entry.prediction?.forecastOrigin, 'selection', 'form-frozen origin, not submit_fallback');
});

test('commitMockExamSubmission: unanswered items create no evidence at all', () => {
  const form = buildTestForm();
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const [i0, i1, i2, i3] = form.questions;
  const result = commitMockExamSubmission(p0, form, [
    answerSnapshotFor(i1, true, 40_000, T0 + 4_000),
    answerSnapshotFor(i3, false, 50_000, T0 + 8_000),
  ]);

  assert.equal(result.appliedCount, 2);
  for (const skipped of [i0, i2]) {
    const qid = skipped.source.id;
    assert.equal(result.progress.questionStats[qid], undefined, `${qid}: no question stat`);
    assert.ok(!result.progress.seenQuestionIds.includes(qid), `${qid}: never seen`);
    assert.ok(
      !result.progress.answerHistory.some((e) => e.questionId === qid),
      `${qid}: no answer history entry`
    );
    assert.equal(
      result.progress.conceptStats[skipped.source.conceptId]?.attempts ?? 0,
      0,
      `${qid}: no concept attempt evidence`
    );
  }
  // Answered items still got their evidence.
  assert.equal(result.progress.totalAnswered, 2);
});

test('commitMockExamSubmission: "Finish now" with zero snapshots leaves no evidence, stamps form id', () => {
  const form = buildTestForm();
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const result = commitMockExamSubmission(p0, form, []);

  assert.equal(result.alreadyCommitted, false);
  assert.equal(result.appliedCount, 0);
  assert.deepEqual(result.progress.committedExamFormIds, [form.id]);
  assert.equal(result.progress.totalAnswered, 0);
  assert.equal(result.progress.totalCorrect, 0);
  assert.equal(result.progress.answerHistory.length, 0);
  assert.equal(result.progress.seenQuestionIds.length, 0);
  assert.deepEqual(Object.keys(result.progress.questionStats), []);
  for (const stat of Object.values(result.progress.conceptStats)) {
    assert.equal(stat.attempts, 0);
  }
});

test('commitMockExamSubmission: idempotent — A, then B, then A again leaves progress unchanged', () => {
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const formA = buildTestForm();
  const formB = buildMockExamForm(buildPool(), p0, {
    targetN: 2,
    nowMs: T0 + 50_000,
    rng: seededRng(23),
  });
  assert.ok(formB);
  assert.notEqual(formA.id, formB.id);
  const snapshotsA = formA.questions.map((item, idx) =>
    answerSnapshotFor(item, idx % 2 === 0, 40_000 + idx * 1_000, T0 + 1_000 * (idx + 1))
  );

  const r1 = commitMockExamSubmission(p0, formA, snapshotsA);
  assert.equal(r1.alreadyCommitted, false);
  assert.equal(r1.appliedCount, 4);

  const r2 = commitMockExamSubmission(r1.progress, formB, []);
  assert.equal(r2.alreadyCommitted, false);
  assert.deepEqual(r2.progress.committedExamFormIds, [formA.id, formB.id]);

  // Stale tab re-commits the OLDER form A: strict no-op, identical object.
  const r3 = commitMockExamSubmission(r2.progress, formA, snapshotsA);
  assert.equal(r3.alreadyCommitted, true);
  assert.equal(r3.appliedCount, 0);
  assert.strictEqual(r3.progress, r2.progress);
  assert.equal(r3.progress.totalAnswered, r2.progress.totalAnswered);

  // A genuinely NEW form still commits normally.
  const formC = buildMockExamForm(buildPool(), r2.progress, {
    targetN: 4,
    nowMs: T0 + 200_000,
    rng: seededRng(31),
  });
  assert.ok(formC);
  const r4 = commitMockExamSubmission(r2.progress, formC, []);
  assert.equal(r4.alreadyCommitted, false);
  assert.deepEqual(r4.progress.committedExamFormIds, [formA.id, formB.id, formC.id]);
});

test('commitMockExamSubmission: foreign, duplicate and corrupt snapshots throw BEFORE stamping; form still commits after', () => {
  const form = buildTestForm();
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const snap = answerSnapshotFor(form.questions[0], true, 40_000, T0 + 2_000);

  // Reviewer fix #1: foreign snapshot => throw, never a silent ignore.
  const foreign = { ...snap, questionId: 'q-not-in-form' } as ExamAnswerSnapshot;
  assert.throws(() => commitMockExamSubmission(p0, form, [snap, foreign]), /does not belong to form/);

  // Duplicate snapshot => throw (evidence could double-count).
  assert.throws(
    () => commitMockExamSubmission(p0, form, [snap, snap]),
    /duplicate snapshot/
  );

  // Corrupt timestamps / mismatched optionOrder => throw as well.
  const latePresented = { ...snap, presentedAtMs: snap.answeredAtMs + 1 } as ExamAnswerSnapshot;
  assert.throws(
    () => commitMockExamSubmission(p0, form, [latePresented]),
    /invalid presentedAtMs\/answeredAtMs/
  );
  const otherOrder: number[] =
    JSON.stringify(snap.optionOrder) === JSON.stringify([0, 1, 2, 3])
      ? [1, 2, 3, 0]
      : [0, 1, 2, 3];
  const mismatched = { ...snap, optionOrder: otherOrder } as ExamAnswerSnapshot;
  assert.throws(
    () => commitMockExamSubmission(p0, form, [mismatched]),
    /optionOrder does not match/
  );

  // Nothing was stamped or applied by any of the failed attempts.
  assert.equal(p0.committedExamFormIds, undefined);
  assert.equal(p0.totalAnswered, 0);

  // The SAME form still commits correctly afterwards with valid snapshots.
  const ok = commitMockExamSubmission(p0, form, [snap]);
  assert.equal(ok.alreadyCommitted, false);
  assert.equal(ok.appliedCount, 1);
  assert.deepEqual(ok.progress.committedExamFormIds, [form.id]);
  assert.equal(ok.progress.totalAnswered, 1);
});

test('commitMockExamSubmission: non-identity multi-select shuffle — snapshot grade and engine grade agree', () => {
  // Hand-built NON-IDENTITY permutation (identity order hides the canonical/
  // display index-space bug the reviewer flagged). order[displayPos] =
  // canonical source index; correct canonical {1,3} sits at display {2,3}.
  const source: PoolQuestion = {
    id: 'ms-1',
    conceptId: 'c-ms',
    topic: 'Algorithms',
    elo: 1150,
    isMultiSelect: true,
    question: 'Pick all correct?',
    codeSnippet: null,
    options: ['a', 'b', 'c', 'd'],
    correctIndices: [1, 3],
    explanation: 'Multi explanation.',
  };
  const order = [2, 0, 3, 1];
  const rendered: RenderedQuestion = {
    source,
    instanceKey: 'manual-1',
    options: order.map((c) => source.options[c]) as [string, string, string, string],
    correctIndices: order
      .map((canonical, pos) => ({ canonical, pos }))
      .filter((p) => source.correctIndices.includes(p.canonical))
      .map((p) => p.pos),
    optionOrder: order,
    isMultiSelect: true,
    deliveryMode: 'adaptive',
    retryId: null,
  };
  assert.deepEqual(rendered.correctIndices, [2, 3], 'display-space correct positions');

  const form = buildTestForm();
  const formWithItem: MockExamForm = { ...form, questions: [rendered] };
  const p0 = createInitialProgress(['Algorithms', 'Data']);

  // Correct answer: rendered positions [2,3] -> canonical [1,3].
  const snapGood = buildExamAnswerSnapshot(rendered, [2, 3], 40_000, T0 + 2_000, T0 + 1_000);
  assert.equal(snapGood.isCorrect, true);
  assert.deepEqual(snapGood.selectedCanonicalIndices, [1, 3]);
  const ok = commitMockExamSubmission(p0, formWithItem, [snapGood]);
  assert.equal(ok.progress.questionStats['ms-1'].correct, 1, 'engine grades the converted display positions');
  assert.equal(ok.progress.totalCorrect, 1);
  assert.equal(ok.progress.answerHistory[0].isCorrect, true);

  // Wrong answer: rendered positions [0,1] -> canonical [0,2] (not exact).
  const snapBad = buildExamAnswerSnapshot(rendered, [0, 1], 40_000, T0 + 2_000, T0 + 1_000);
  assert.equal(snapBad.isCorrect, false);
  const bad = commitMockExamSubmission(p0, formWithItem, [snapBad]);
  assert.equal(bad.progress.questionStats['ms-1'].correct, 0);
  assert.equal(bad.progress.totalCorrect, 0);
  assert.equal(bad.progress.answerHistory[0].isCorrect, false);
});

test('commitMockExamSubmission: revealsFeedback=false writes no concept feedback exposure', () => {
  const form = buildTestForm();
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const result = commitMockExamSubmission(p0, form, [
    answerSnapshotFor(form.questions[0], true, 40_000, T0 + 2_000),
  ]);

  const cid = form.questions[0].source.conceptId;
  // Deferred exam: submitting reveals nothing, so no feedback exposure and no
  // concept lastFeedbackAtMs — only an explicit solution open records those.
  assert.equal(result.progress.feedbackExposureAtMs?.[cid], undefined);
  assert.equal(result.progress.conceptStats[cid]?.lastFeedbackAtMs, undefined);
  // Evidence itself was applied.
  assert.equal(result.progress.conceptStats[cid]?.attempts, 1);
});

// ---------------------------------------------------------------------------
// recordExamSolutionView
// ---------------------------------------------------------------------------

test('recordExamSolutionView: throws unless the exam form is committed', () => {
  const form = buildTestForm();
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const item = form.questions[0];

  // Nothing committed yet => throw (an early view would zero the answer's
  // evidence weight via the feedback cooldown at commit time).
  assert.throws(
    () => recordExamSolutionView(p0, form.id, item.source.id, item.source.conceptId, T0 + 1_000),
    /not a committed exam/
  );

  // A DIFFERENT committed form does not unlock this one.
  const other = buildMockExamForm(buildPool(), p0, {
    targetN: 2,
    nowMs: T0 + 60_000,
    rng: seededRng(41),
  });
  assert.ok(other);
  const committed = commitMockExamSubmission(p0, other, []);
  assert.throws(
    () =>
      recordExamSolutionView(
        committed.progress,
        form.id,
        item.source.id,
        item.source.conceptId,
        T0 + 70_000
      ),
    /not a committed exam/
  );
});

test('recordExamSolutionView: restarts the item clock and never moves it backwards', () => {
  const form = buildTestForm();
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const item = form.questions[0];
  const committed = commitMockExamSubmission(p0, form, [
    answerSnapshotFor(item, true, 40_000, T0 + 2_000),
  ]);
  const qid = item.source.id;
  assert.equal(committed.progress.questionStats[qid].lastAttemptAtMs, T0 + 2_000);

  // Opening the solution later restarts the cooldown clock.
  const v1 = recordExamSolutionView(
    committed.progress,
    form.id,
    qid,
    item.source.conceptId,
    T0 + 120_000
  );
  assert.equal(v1.questionStats[qid].lastAttemptAtMs, T0 + 120_000);

  // An older open (clock skew / replay) never moves the clock backwards.
  const v2 = recordExamSolutionView(v1, form.id, qid, item.source.conceptId, T0 + 50_000);
  assert.equal(v2.questionStats[qid].lastAttemptAtMs, T0 + 120_000);
});

test('recordExamSolutionView: never marks the question attempted (counters, seen, history, EAP/FSRS untouched)', () => {
  const form = buildTestForm();
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const [i0, i1] = form.questions;
  const committed = commitMockExamSubmission(p0, form, [
    answerSnapshotFor(i0, true, 40_000, T0 + 2_000),
    answerSnapshotFor(i1, false, 55_000, T0 + 5_000),
  ]);
  const before = committed.progress;
  const topicsBefore = JSON.stringify(before.topicStats);
  const conceptsBefore = JSON.stringify(before.conceptStats);

  // Solution view on an ANSWERED item: timestamps move, counters do not.
  const after = recordExamSolutionView(before, form.id, i0.source.id, i0.source.conceptId, T0 + 90_000);
  const q0 = after.questionStats[i0.source.id];
  assert.equal(q0.attempts, before.questionStats[i0.source.id].attempts);
  assert.equal(q0.correct, before.questionStats[i0.source.id].correct);
  assert.equal(q0.lastSeenAt, before.questionStats[i0.source.id].lastSeenAt);
  assert.deepEqual(after.committedExamFormIds, before.committedExamFormIds);
  assert.equal(JSON.stringify(after.topicStats), topicsBefore, 'topic EAP untouched');
  assert.equal(JSON.stringify(after.conceptStats), conceptsBefore, 'concept EAP/FSRS untouched');
  assert.equal(after.answerHistory.length, before.answerHistory.length);
  assert.deepEqual(after.seenQuestionIds, before.seenQuestionIds);

  // Solution view on an UNANSWERED item: timestamp-only entry, zero counters,
  // and the question is NOT added to seenQuestionIds or answerHistory.
  const unanswered = form.questions.find((q) => !before.questionStats[q.source.id])!;
  const after2 = recordExamSolutionView(
    after,
    form.id,
    unanswered.source.id,
    unanswered.source.conceptId,
    T0 + 95_000
  );
  assert.deepEqual(after2.questionStats[unanswered.source.id], {
    attempts: 0,
    correct: 0,
    lastSeenAt: 0,
    lastAttemptAtMs: T0 + 95_000,
  });
  assert.ok(!after2.seenQuestionIds.includes(unanswered.source.id));
  assert.equal(after2.answerHistory.length, before.answerHistory.length);
  assert.equal(after2.totalAnswered, before.totalAnswered);
});

test('recordExamSolutionView: records concept feedback exposure, monotonically', () => {
  const p0 = createInitialProgress(['Algorithms', 'Data']);
  const form = buildTestForm();
  const committed = commitMockExamSubmission(p0, form, []);
  const cid = 'c-00';

  const v1 = recordExamSolutionView(committed.progress, form.id, 'q-00', cid, T0 + 10_000);
  assert.equal(v1.feedbackExposureAtMs?.[cid], T0 + 10_000);
  assert.ok(hasRecentFeedbackExposure(v1, cid, T0 + 11_000));

  // A later open advances the exposure; an older one keeps the latest.
  const v2 = recordExamSolutionView(v1, form.id, 'q-00', cid, T0 + 60_000);
  assert.equal(v2.feedbackExposureAtMs?.[cid], T0 + 60_000);
  const v3 = recordExamSolutionView(v2, form.id, 'q-00', cid, T0 + 30_000);
  assert.equal(v3.feedbackExposureAtMs?.[cid], T0 + 60_000);

  // Invalid item inputs are ignored (progress shape still returned).
  const v4 = recordExamSolutionView(committed.progress, form.id, '', cid, T0 + 1);
  assert.equal(v4.feedbackExposureAtMs?.[cid], undefined);
});

// ---------------------------------------------------------------------------
// Persistence round-trip
// ---------------------------------------------------------------------------

test('migrateUserProgress preserves committedExamFormIds and sanitises the list', () => {
  const kept = migrateUserProgress({
    difficultyMode: 'adaptive',
    committedExamFormIds: ['exam-a', 'exam-b'],
  } as unknown as UserProgress);
  assert.deepEqual(kept.committedExamFormIds, ['exam-a', 'exam-b']);

  const sanitised = migrateUserProgress({
    committedExamFormIds: ['ok', '', 42, null, 'tail'],
  } as unknown as UserProgress);
  assert.deepEqual(sanitised.committedExamFormIds, ['ok', 'tail']);

  const capped = migrateUserProgress({
    committedExamFormIds: Array.from({ length: 60 }, (_, i) => `exam-${i}`),
  } as unknown as UserProgress);
  assert.equal(capped.committedExamFormIds?.length, 50, 'capped at the latest 50');
  assert.equal(capped.committedExamFormIds?.[49], 'exam-59');

  const empty = migrateUserProgress({ committedExamFormIds: [] } as unknown as UserProgress);
  assert.equal(empty.committedExamFormIds, undefined);
});