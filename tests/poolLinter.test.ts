import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseQuestionsJson, SAMPLE_SCHEMA_JSON } from '../src/engine/poolParser';
import type { ParsePoolResult } from '../src/engine/poolParser';
import { isValidQuestionRecord, validateQuestionRecord } from '../src/engine/questionRules';
import {
  lintParsedPool,
  lintQuestions,
  MIN_QUESTIONS_FOR_POSITION_BIAS,
  POSITION_BIAS_MAX_SHARE_PCT,
} from '../src/utils/poolLinter';
import type { PoolQuestion } from '../src/types/quiz';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal canonical question; equal-length options so length bias never fires. */
function question(overrides: Partial<PoolQuestion> = {}): PoolQuestion {
  return {
    id: 'q-1',
    conceptId: 'c-1',
    topic: 'Tools',
    elo: 1100,
    isMultiSelect: false,
    question: 'Which statement is correct?',
    codeSnippet: null,
    options: ['alpha', 'beta', 'gamma', 'delta'],
    correctIndices: [0],
    explanation: 'Because alpha is the documented flag.',
    ...overrides,
  };
}

function resultOf(
  questions: PoolQuestion[],
  extra: Partial<ParsePoolResult> = {}
): ParsePoolResult {
  return { questions, errors: [], skippedCount: 0, warnings: [], ...extra };
}

// ---------------------------------------------------------------------------
// 1. Blocking rules = shared canonical code (parity with backup.ts)
// ---------------------------------------------------------------------------

test('a hand-built record that fails the canonical rules is BLOCKED with its id and reason', () => {
  const bad = question({ elo: 100, id: 'q-bad' });
  const report = lintParsedPool(resultOf([bad]));
  assert.equal(report.blocking.length, 1);
  assert.match(report.blocking[0], /^Question "q-bad": /);
  assert.match(report.blocking[0], /elo/);
  // Parity: the shared predicate agrees with the shared rule function.
  assert.equal(isValidQuestionRecord(bad), false);
  assert.notEqual(validateQuestionRecord(bad), null);
});

test('every canonical violation variant is blocked, and a valid record never is', () => {
  const variants: PoolQuestion[] = [
    question({ id: 'v-elo', elo: 100 }),
    question({ id: 'v-elo-high', elo: 3001 }),
    question({ id: 'v-opts', options: ['a', 'b', 'c'] as unknown as PoolQuestion['options'] }),
    question({ id: 'v-empty-opt', options: ['alpha', '  ', 'gamma', 'delta'] }),
    question({ id: 'v-dup-idx', correctIndices: [0, 0] }),
    question({ id: 'v-all4', correctIndices: [0, 1, 2, 3], isMultiSelect: true }),
    question({ id: 'v-out-of-range', correctIndices: [4] }),
    question({ id: 'v-multi-unmarked', correctIndices: [0, 2], isMultiSelect: false }),
    question({ id: 'v-empty-q', question: '   ' }),
    question({ id: 'v-bad-time', estimatedTimeSec: Number.NaN }),
  ];
  for (const v of variants) {
    const report = lintParsedPool(resultOf([v]));
    assert.ok(report.blocking.length > 0, `expected blocking for ${v.id}`);
    assert.equal(isValidQuestionRecord(v), false, `shared predicate disagrees for ${v.id}`);
  }
  const ok = lintParsedPool(resultOf([question()]));
  assert.deepEqual(ok.blocking, []);
  assert.equal(isValidQuestionRecord(question()), true);
  assert.equal(validateQuestionRecord(question()), null);
});

test('B-02: validateQuestionRecord enforces glossary shape (plain Record<string, string> | null | absent)', () => {
  assert.equal(validateQuestionRecord(question({ glossary: undefined })), null);
  assert.equal(validateQuestionRecord({ ...question(), glossary: null }), null);
  assert.equal(
    validateQuestionRecord(question({ glossary: { AVL: 'Self-balancing binary search tree' } })),
    null
  );

  const badGlossaries: unknown[] = [
    ['AVL'],
    'not-an-object',
    42,
    { '': 'empty key' },
    { ['k'.repeat(49)]: 'key exceeds max len' },
    { AVL: 123 },
    { AVL: '   ' },
    JSON.parse('{"__proto__":"pollution"}'),
    { constructor: 'pollution' },
    Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`T${i}`, `Def ${i}`])),
  ];
  for (const g of badGlossaries) {
    const rec = { ...question(), glossary: g };
    assert.notEqual(
      validateQuestionRecord(rec),
      null,
      `expected invalid glossary to be rejected: ${JSON.stringify(g)}`
    );
  }
});

test('lintQuestions convenience wrapper matches lintParsedPool blocking', () => {
  const bad = question({ id: 'q-bad', topic: '' as string });
  assert.equal(lintQuestions([bad]).blocking.length, 1);
  assert.deepEqual(lintQuestions([question()]).blocking, []);
});

// ---------------------------------------------------------------------------
// 2. Parser output never trips the blocking guard (drift guard)
// ---------------------------------------------------------------------------

test('SAMPLE_SCHEMA_JSON parses with zero blocking findings', () => {
  const parsed = parseQuestionsJson(SAMPLE_SCHEMA_JSON);
  assert.deepEqual(parsed.errors, []);
  const report = lintParsedPool(parsed);
  assert.deepEqual(report.blocking, []);
  assert.deepEqual(report.warnings, []);
});

test('messy-but-valid LLM input (aliases, string elo, 5th option) parses clean of blocking findings', () => {
  const messy = JSON.stringify([
    {
      id: 'q-messy',
      conceptId: 'c-messy',
      topic: 'Tools',
      elo: '1200',
      prompt: 'Which flag adds an include path?',
      choices: ['-I', '-L', '-l', '-E', 'None of these answers are correct'],
      correctIndex: 0,
      explanation: '-I appends to the header search path.',
      estimatedTimeSec: '20',
    },
  ]);
  const parsed = parseQuestionsJson(messy);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.questions.length, 1);
  const report = lintParsedPool(parsed);
  assert.deepEqual(report.blocking, []);
  // The string estimatedTimeSec is a parser warning, never blocking.
  assert.ok(parsed.warnings.some((w) => w.includes('estimatedTimeSec')));
});

// ---------------------------------------------------------------------------
// 3. Quality findings are WARN ONLY (never block)
// ---------------------------------------------------------------------------

test('duplicate IDs within a batch produce a warning; last definition still wins', () => {
  const raw = JSON.stringify([
    {
      id: 'q-dup',
      conceptId: 'c-dup',
      topic: 'Tools',
      elo: 1000,
      question: 'First definition?',
      options: ['alpha', 'beta', 'gamma', 'delta'],
      correctIndices: [0],
      explanation: 'First.',
    },
    {
      id: 'q-dup',
      conceptId: 'c-dup',
      topic: 'Tools',
      elo: 1000,
      question: 'Second definition?',
      options: ['alpha', 'beta', 'gamma', 'delta'],
      correctIndices: [1],
      explanation: 'Second.',
    },
  ]);
  const parsed = parseQuestionsJson(raw);
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].question, 'Second definition?'); // last wins, unchanged
  assert.deepEqual(parsed.duplicateIds, ['q-dup']);
  const report = lintParsedPool(parsed);
  assert.deepEqual(report.blocking, []);
  assert.ok(report.warnings.some((w) => /Duplicate IDs \(1\): q-dup/.test(w)));
});

test('three versions of one ID collapse to the LAST version with a single duplicateIds entry', () => {
  // Reviewer follow-up 2026-12-25 (fs-gate NO-GO item 1): pins the if/else
  // structure of parseQuestionsJson — a duplicate replaces the existing entry
  // and is NEVER pushed again (no [A1,A2] -> [A2,A2] duplication), even with
  // three versions of the same ID.
  const item = (correct: number, text: string) => ({
    id: 'q-tri',
    conceptId: 'c-tri',
    topic: 'Tools',
    elo: 1000,
    question: text,
    options: ['alpha', 'beta', 'gamma', 'delta'],
    correctIndices: [correct],
    explanation: 'E.',
  });
  const parsed = parseQuestionsJson(
    JSON.stringify([item(0, 'v1?'), item(1, 'v2?'), item(2, 'v3?')])
  );
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].question, 'v3?'); // last version wins
  assert.deepEqual(parsed.questions[0].correctIndices, [2]);
  assert.deepEqual(parsed.duplicateIds, ['q-tri']); // ONE entry, not two
  const report = lintParsedPool(parsed);
  assert.deepEqual(report.blocking, []);
  assert.ok(report.warnings.some((w) => w.includes('q-tri')));
});

test('clean batch reports no duplicateIds field and no warnings', () => {
  const parsed = parseQuestionsJson(
    JSON.stringify([
      {
        id: 'q-a',
        conceptId: 'c-a',
        topic: 'T',
        elo: 1000,
        question: 'Q?',
        options: ['alpha', 'beta', 'gamma', 'delta'],
        correctIndices: [0],
        explanation: 'E.',
      },
    ])
  );
  assert.equal(parsed.duplicateIds, undefined);
  assert.deepEqual(lintParsedPool(parsed).warnings, []);
});

test('answer-position bias warns above the share threshold and at/above the minimum count', () => {
  assert.equal(MIN_QUESTIONS_FOR_POSITION_BIAS, 10);
  assert.equal(POSITION_BIAS_MAX_SHARE_PCT, 50);

  const skewed = Array.from({ length: 12 }, (_, i) =>
    question({ id: `q-${i}`, correctIndices: [0] })
  );
  const skewedReport = lintParsedPool(resultOf(skewed));
  assert.deepEqual(skewedReport.blocking, []);
  assert.ok(
    skewedReport.warnings.some((w) =>
      /Answer-position bias: 100% of single-answer questions have the correct answer at option 1/.test(
        w
      )
    )
  );

  const balanced = Array.from({ length: 12 }, (_, i) =>
    question({ id: `q-${i}`, correctIndices: [[0, 1, 2, 3][i % 4]] })
  );
  const balancedReport = lintParsedPool(resultOf(balanced));
  assert.ok(!balancedReport.warnings.some((w) => w.startsWith('Answer-position bias')));

  const tooFew = Array.from({ length: 9 }, (_, i) =>
    question({ id: `q-${i}`, correctIndices: [0] })
  );
  const tooFewReport = lintParsedPool(resultOf(tooFew));
  assert.ok(!tooFewReport.warnings.some((w) => w.startsWith('Answer-position bias')));
});

test('"longest option is correct" bias reuses the shared poolQuality thresholds', () => {
  const long = 'x'.repeat(40);
  const short = 'y'.repeat(20);
  const biased = question({
    id: 'q-len',
    options: [long, short, short, short],
    correctIndices: [0],
  });
  const report = lintParsedPool(resultOf([biased]));
  assert.deepEqual(report.blocking, []);
  assert.ok(report.warnings.some((w) => /Length bias \(1 question\(s\)\)/.test(w)));

  // Same option lengths => no length-bias warning (avg wrong < MIN_AVG_WRONG).
  const even = question({ id: 'q-even', options: ['alpha', 'beta', 'gamma', 'delta'] });
  assert.ok(!lintParsedPool(resultOf([even])).warnings.some((w) => w.startsWith('Length bias')));
});

test('a pool heavy on quality findings still has EMPTY blocking (warn-only guarantee)', () => {
  const raw = JSON.stringify([
    {
      id: 'q-dup',
      conceptId: 'c-dup',
      topic: 'Tools',
      elo: 1000,
      question: 'First?',
      options: ['alpha', 'beta', 'gamma', 'delta'],
      correctIndices: [0],
      explanation: 'E.',
    },
    {
      id: 'q-dup',
      conceptId: 'c-dup',
      topic: 'Tools',
      elo: 1000,
      question: 'Second?',
      options: ['x'.repeat(40), 'y'.repeat(20), 'y'.repeat(20), 'y'.repeat(20)],
      correctIndices: [0],
      explanation: 'E.',
    },
  ]);
  const parsed = parseQuestionsJson(raw);
  const report = lintParsedPool(parsed);
  assert.deepEqual(report.blocking, []);
  assert.ok(report.warnings.length >= 2); // duplicates + length bias at least
});
