import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyAnswerToProgress,
  computeChapterOverviews,
  createInitialProgress,
  selectBoundedSessionQuestion,
  shuffleQuestionForRender,
} from '../src/engine/adaptiveEngine';
import { analyzeBehavior, createDefaultTelemetry } from '../src/engine/behaviorTelemetry';
import { parseQuestionsJson } from '../src/engine/poolParser';
import { detectPotentialPii, parseCliArgs } from '../scripts/generate-pool';
import type { PoolQuestion } from '../src/types/quiz';

function makeQ(id: string, conceptId: string, topic: string, elo: number, codeSnippet: string | null = null): PoolQuestion {
  return {
    id,
    conceptId,
    topic,
    elo,
    isMultiSelect: false,
    question: `Question ${id}?`,
    codeSnippet,
    options: ['opt A', 'opt B', 'opt C', 'opt D'],
    correctIndices: [0],
    explanation: 'Because A.',
    hint: 'Think of A.',
    optionExplanations: ['Correct A', 'Trap B', 'Trap C', 'Trap D'],
  };
}

test('cross-day FSRS-5 recall grows stability meaningfully when returning days later', () => {
  const q = makeQ('q1', 'c1', 'C', 1100);
  const p0 = createInitialProgress(['C']);
  const rendered1 = shuffleQuestionForRender(q, 'adaptive', null);
  const tOk = { ...createDefaultTelemetry(9000), hoverCount: 3, hoverSwitches: 1 };
  const first = applyAnswerToProgress(p0, rendered1, rendered1.correctIndices, tOk).nextProgress;

  // Simulate returning 5 days later (432,000,000 ms ago)
  const fiveDaysAgo = Date.now() - 5 * 86_400_000;
  const agedProgress = {
    ...first,
    conceptStats: {
      ...first.conceptStats,
      c1: {
        ...first.conceptStats.c1,
        lastSeenTimestamp: fiveDaysAgo,
      },
    },
  };

  const rendered2 = shuffleQuestionForRender(q, 'adaptive', null);
  const afterReturn = applyAnswerToProgress(agedProgress, rendered2, rendered2.correctIndices, tOk).nextProgress;
  const immediate = applyAnswerToProgress(first, rendered2, rendered2.correctIndices, tOk).nextProgress;

  assert.ok(
    afterReturn.conceptStats.c1.stability > immediate.conceptStats.c1.stability,
    `Expected cross-day recall stability (${afterReturn.conceptStats.c1.stability}) > immediate recall stability (${immediate.conceptStats.c1.stability})`
  );
});

test('touch inputMode does not falsely classify zero-hover readers as distracted', () => {
  const q = makeQ('q-touch', 'c-touch', 'POSIX', 1200);
  const touchTelemetry = {
    ...createDefaultTelemetry(16_000),
    idleMs: 20_000,
    hoverCount: 0,
    hoverSwitches: 0,
    inputMode: 'touch' as const,
  };
  const analysis = analyzeBehavior(q, touchTelemetry, true);
  assert.notEqual(analysis.state, 'distracted_away');
});

test('anti-cheese Focus Chain does not increment on rushed guesses, and breakthrough triggers on retry_twin', () => {
  const q1 = makeQ('q-miss', 'c-brk', 'Git', 1150);
  const q2 = makeQ('q-twin', 'c-brk', 'Git', 1150);
  const p0 = createInitialProgress(['Git']);

  // Rushed guess right answer shouldn't bump streak
  const r0 = shuffleQuestionForRender(q1, 'adaptive', null);
  const rushed = applyAnswerToProgress(p0, r0, r0.correctIndices, createDefaultTelemetry(600));
  assert.equal(rushed.feedback.behavior?.state, 'rushed_guess');
  assert.equal(rushed.nextProgress.currentStreak, 0);

  // Miss then nail retry_twin cleanly -> breakthrough populated!
  const wrongIdx = [0, 1, 2, 3].find((i) => !r0.correctIndices.includes(i))!;
  const afterMiss = applyAnswerToProgress(
    p0,
    r0,
    [wrongIdx],
    { ...createDefaultTelemetry(9000), hoverCount: 3, hoverSwitches: 1 }
  ).nextProgress;

  const rTwin = shuffleQuestionForRender(q2, 'retry_twin', 'retry-1');
  const afterTwin = applyAnswerToProgress(
    afterMiss,
    rTwin,
    rTwin.correctIndices,
    { ...createDefaultTelemetry(9000), hoverCount: 3, hoverSwitches: 1 }
  );
  assert.ok(afterTwin.feedback.breakthrough, 'Expected breakthrough metadata on retry_twin recovery');
  assert.equal(afterTwin.feedback.breakthrough!.previousStatus, 'needs_review');
  assert.equal(afterTwin.feedback.breakthrough!.newStatus, 'recovered_assisted');
  assert.equal(afterTwin.feedback.conceptStatus, 'recovered_assisted');
  assert.equal(afterTwin.nextProgress.currentStreak, 1);
});

test('computeChapterOverviews detects FSRS decay stabilization need and selectBoundedSessionQuestion respects code_blitz', () => {
  const pool = [
    makeQ('a1', 'ca', 'TopicA', 1000, null),
    makeQ('b1', 'cb', 'TopicB', 1300, 'int x = 1;'),
  ];
  let progress = createInitialProgress(['TopicA', 'TopicB']);
  const r = shuffleQuestionForRender(pool[0], 'adaptive', null);
  progress = applyAnswerToProgress(progress, r, r.correctIndices, {
    ...createDefaultTelemetry(8000),
    hoverCount: 2,
  }).nextProgress;

  // Age TopicA concept by 30 days so FSRS retrievability drops below 0.75
  progress = {
    ...progress,
    conceptStats: {
      ...progress.conceptStats,
      ca: {
        ...progress.conceptStats.ca,
        lastSeenTimestamp: Date.now() - 30 * 86_400_000,
      },
    },
  };

  const chapters = computeChapterOverviews(pool, progress);
  const chA = chapters.find((c) => c.topic === 'TopicA')!;
  const chB = chapters.find((c) => c.topic === 'TopicB')!;
  assert.equal(chA.needsStabilization, true);
  assert.equal(chA.dueConceptCount, 1);
  assert.equal(chB.tier, 'new');

  const codeQ = selectBoundedSessionQuestion(pool, progress, 'code_blitz', []);
  assert.equal(codeQ?.source.id, 'b1');
});

test('parseQuestionsJson preserves optional chapterNotes wrapper cleanly', () => {
  const wrapped = JSON.stringify({
    chapterNotes: { Git: ['Blobs store bytes', 'Trees store names'] },
    questions: [makeQ('g1', 'cg', 'Git', 1000)],
  });
  const parsed = parseQuestionsJson(wrapped);
  assert.equal(parsed.questions.length, 1);
  assert.deepEqual(parsed.chapterNotes?.Git, ['Blobs store bytes', 'Trees store names']);
});

test('parseCliArgs handles flags before positional file and detectPotentialPii catches emails', () => {
  const parsed = parseCliArgs(['--lang', 'fr', '--dry-run', '--max-calls', '10', 'lecture.md']);
  assert.equal(parsed.notesFile, 'lecture.md');
  assert.equal(parsed.lang, 'fr');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.maxCalls, 10);

  assert.deepEqual(detectPotentialPii('Contact prof@unistra.fr for slides'), ['email address']);
  assert.deepEqual(detectPotentialPii('Standard POSIX fork() notes'), []);
});
