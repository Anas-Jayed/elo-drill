import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyMistakeStore, questionKey, recordAnswer } from '../src/engine/mistakeNotebook';
import type { ChapterOverview, PoolQuestion } from '../src/types/quiz';
import { summarizeStrengths } from '../src/utils/strengthSummary';

function makeChapter(overrides: Partial<ChapterOverview> & { topic: string }): ChapterOverview {
  return {
    elo: 1200,
    masteryPct: 50,
    tier: 'learning',
    totalQuestions: 8,
    seenQuestions: 4,
    totalConcepts: 4,
    seenConcepts: 2,
    masteredConcepts: 1,
    reviewConcepts: 0,
    dueConceptCount: 0,
    avgRetrievability: 0.9,
    minRetrievability: 0.85,
    needsStabilization: false,
    ...overrides,
  };
}

const POOL: PoolQuestion[] = [
  {
    id: 'q1',
    conceptId: 'c1',
    topic: 'Signaux',
    elo: 1200,
    isMultiSelect: false,
    question: 'Q signal',
    codeSnippet: null,
    options: ['A', 'B', 'C', 'D'],
    correctIndices: [0],
    explanation: 'Expl',
  },
];

test('summarizeStrengths excludes unattempted chapters and keeps weak/strong disjoint', () => {
  const chapters: ChapterOverview[] = [
    makeChapter({ topic: 'Pointeurs', masteryPct: 86, elo: 1360, tier: 'mastered' }),
    makeChapter({ topic: 'Signaux', masteryPct: 42, elo: 1050, tier: 'learning' }),
    makeChapter({ topic: 'Threads', masteryPct: 68, elo: 1220, tier: 'ready' }),
    makeChapter({ topic: 'POSIX (New)', seenConcepts: 0, seenQuestions: 0, masteryPct: 38, tier: 'new' }),
  ];

  const qKey = questionKey(POOL[0].question, POOL[0].options, undefined);
  const mistakes = recordAnswer(emptyMistakeStore(), {
    questionKey: qKey,
    conceptId: 'c1',
    topic: 'Signaux',
    questionText: POOL[0].question,
    selectedOptions: ['B'],
    isCorrect: false,
    atMs: 1000,
  });

  const summary = summarizeStrengths(chapters, POOL, mistakes);
  assert.equal(summary.unstartedCount, 1);
  assert.equal(summary.attemptedCount, 3);
  assert.equal(summary.weakest[0].chapter.topic, 'Signaux');
  assert.equal(summary.weakest[0].unresolvedMistakes, 1);
  assert.equal(summary.strongest[0].chapter.topic, 'Pointeurs');

  const weakNames = new Set(summary.weakest.map((w) => w.chapter.topic));
  for (const s of summary.strongest) {
    assert.ok(!weakNames.has(s.chapter.topic), 'strongest and weakest must be disjoint');
  }
  assert.ok(!weakNames.has('POSIX (New)'), 'unattempted chapter must not appear in weakest');
});

test('summarizeStrengths classifies a single attempted chapter without duplicating it', () => {
  const strongOnly = summarizeStrengths(
    [makeChapter({ topic: 'Git', masteryPct: 80, elo: 1320, tier: 'mastered' })],
    []
  );
  assert.equal(strongOnly.strongest.length, 1);
  assert.equal(strongOnly.weakest.length, 0);

  const weakOnly = summarizeStrengths(
    [makeChapter({ topic: 'Makefiles', masteryPct: 45, elo: 1080, tier: 'learning' })],
    []
  );
  assert.equal(weakOnly.weakest.length, 1);
  assert.equal(weakOnly.strongest.length, 0);
});
