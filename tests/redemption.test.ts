import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluatePostSubmitRedemption,
  findPriorMissContext,
  formatRedemptionMessage,
  MAX_MNEMONIC_LENGTH,
  normalizeMnemonic,
} from '../src/utils/redemption';
import { emptyMistakeStore, questionKey, recordAnswer } from '../src/engine/mistakeNotebook';
import { parseQuestionsJson } from '../src/engine/poolParser';
import { validateQuestionRecord } from '../src/engine/questionRules';
import { buildDeckPackV1 } from '../src/engine/deckPack';
import { analyzePoolText, normalizeQuestionForExport } from '../scripts/validate-pool';
import { buildAnkiTsv, buildPrintableCheatSheetHtml } from '../src/utils/studyExports';
import { createInitialProgress } from '../src/engine/eloEngine';
import type { ConceptStats, PoolQuestion } from '../src/types/quiz';

function makeQuestion(overrides: Partial<PoolQuestion> = {}): PoolQuestion {
  return {
    id: 'q-ptr-a',
    conceptId: 'c-ptr',
    topic: 'C Pointers',
    elo: 1250,
    isMultiSelect: false,
    question: 'What does `*p++` evaluate to?',
    codeSnippet: null,
    options: ['Old element, then moves p', 'New element', 'Increments *p', 'Compile error'],
    correctIndices: [0],
    explanation: 'Postfix ++ binds tighter than *, so p advances after yielding the old pointer.',
    ...overrides,
  };
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

test('Redemption: strictly null pre-submit, on wrong answers, rushed guesses, invalid attempts, and exam_sim/calibration', () => {
  const now = 1_800_000_000_000;
  const priorMiss = { lastMissedAtMs: now - 4 * DAY_MS, missCount: 2, wasConfidentlyWrong: false };

  // Pre-submit MUST be null (never cue retrieval before submit)
  assert.equal(
    evaluatePostSubmitRedemption({
      submitted: false,
      isCorrect: true,
      behaviorState: 'mastered_fluent',
      isValidAttempt: true,
      priorMiss,
      nowMs: now,
      disabledInMode: false,
    }),
    null
  );

  // Wrong answer MUST never mention redemption
  assert.equal(
    evaluatePostSubmitRedemption({
      submitted: true,
      isCorrect: false,
      behaviorState: 'struggling_engaged',
      isValidAttempt: true,
      priorMiss,
      nowMs: now,
      disabledInMode: false,
    }),
    null
  );

  // Rushed guess MUST never trigger redemption
  assert.equal(
    evaluatePostSubmitRedemption({
      submitted: true,
      isCorrect: true,
      behaviorState: 'rushed_guess',
      isValidAttempt: true,
      priorMiss,
      nowMs: now,
      disabledInMode: false,
    }),
    null
  );

  // Invalid attempt MUST never trigger redemption
  assert.equal(
    evaluatePostSubmitRedemption({
      submitted: true,
      isCorrect: true,
      behaviorState: 'mastered_fluent',
      isValidAttempt: false,
      priorMiss,
      nowMs: now,
      disabledInMode: false,
    }),
    null
  );

  // Exam simulation / calibration blocks MUST disable redemption
  assert.equal(
    evaluatePostSubmitRedemption({
      submitted: true,
      isCorrect: true,
      behaviorState: 'mastered_fluent',
      isValidAttempt: true,
      priorMiss,
      nowMs: now,
      disabledInMode: true,
    }),
    null
  );

  // No prior miss -> null
  assert.equal(
    evaluatePostSubmitRedemption({
      submitted: true,
      isCorrect: true,
      behaviorState: 'mastered_fluent',
      isValidAttempt: true,
      priorMiss: null,
      nowMs: now,
      disabledInMode: false,
    }),
    null
  );
});

test('Redemption: fires post-submit on valid non-rushed correct answer and formats honestly without claiming mastery', () => {
  const now = 1_800_000_000_000;
  const calloutDays = evaluatePostSubmitRedemption({
    submitted: true,
    isCorrect: true,
    behaviorState: 'slow_deliberate',
    isValidAttempt: true,
    priorMiss: { lastMissedAtMs: now - 4 * DAY_MS, missCount: 1, wasConfidentlyWrong: false },
    nowMs: now,
    disabledInMode: false,
  });
  assert.ok(calloutDays);
  assert.deepEqual(calloutDays.elapsed, { kind: 'days', count: 4 });
  assert.equal(calloutDays.wasConfidentlyWrong, false);

  const enMsg = formatRedemptionMessage(calloutDays, 'en');
  const frMsg = formatRedemptionMessage(calloutDays, 'fr');
  assert.equal(enMsg, 'You missed this idea 4 days ago. This time you got it.');
  assert.match(frMsg, /4 jours/);
  assert.doesNotMatch(enMsg, /master/i);
  assert.doesNotMatch(frMsg, /maîtris/i);
  assert.doesNotMatch(enMsg, /confidently wrong/i);
  assert.doesNotMatch(frMsg, /sûr de vous/i);

  // Confidently wrong phrasing ONLY when explicitly flagged
  const calloutHighConf = evaluatePostSubmitRedemption({
    submitted: true,
    isCorrect: true,
    behaviorState: 'mastered_fluent',
    isValidAttempt: true,
    priorMiss: { lastMissedAtMs: now - 3 * HOUR_MS, missCount: 1, wasConfidentlyWrong: true },
    nowMs: now,
    disabledInMode: false,
  });
  assert.ok(calloutHighConf);
  assert.deepEqual(calloutHighConf.elapsed, { kind: 'hours', count: 3 });
  assert.match(formatRedemptionMessage(calloutHighConf, 'en'), /confidently wrong.*3 hours ago/i);
  assert.match(formatRedemptionMessage(calloutHighConf, 'fr'), /sûr de vous mais faux.*3 heures/i);

  // Within the same session (<1h)
  const calloutSession = evaluatePostSubmitRedemption({
    submitted: true,
    isCorrect: true,
    behaviorState: 'mastered_fluent',
    isValidAttempt: true,
    priorMiss: { lastMissedAtMs: now - 10 * 60_000, missCount: 1, wasConfidentlyWrong: false },
    nowMs: now,
    disabledInMode: false,
  });
  assert.ok(calloutSession);
  assert.deepEqual(calloutSession.elapsed, { kind: 'session' });
  assert.match(formatRedemptionMessage(calloutSession, 'en'), /earlier this session/i);
  assert.match(formatRedemptionMessage(calloutSession, 'fr'), /plus tôt dans cette session/i);
});

test('findPriorMissContext: matches unresolved exact/twin misses, skips already-resolved misses, and is pure', () => {
  const qA = makeQuestion({ id: 'q-a', conceptId: 'c-ptr' });
  const qTwin = makeQuestion({
    id: 'q-b',
    conceptId: 'c-ptr',
    question: 'Which expression stores v at stack top and advances caller pointer?',
  });
  const t0 = 1_800_000_000_000;

  let store = emptyMistakeStore();
  store = recordAnswer(store, {
    questionKey: questionKey(qA.question, [...qA.options], undefined),
    conceptId: qA.conceptId,
    topic: qA.topic,
    questionText: qA.question,
    selectedOptions: [qA.options[1]],
    isCorrect: false,
    isValidAttempt: true,
    atMs: t0,
  });
  const storeSnapshot = JSON.stringify(store);

  // Unresolved exact match found
  const exactCtx = findPriorMissContext({
    question: qA,
    mistakeStore: store,
    conceptStats: {},
    nowMs: t0 + 2 * DAY_MS,
  });
  assert.ok(exactCtx);
  assert.equal(exactCtx.lastMissedAtMs, t0);

  // Unresolved same-concept twin match found
  const twinCtx = findPriorMissContext({
    question: qTwin,
    mistakeStore: store,
    conceptStats: {},
    nowMs: t0 + 2 * DAY_MS,
  });
  assert.ok(twinCtx);
  assert.equal(twinCtx.lastMissedAtMs, t0);

  // Once resolved (>=12h correct answer), neither exact nor twin repeats Redemption
  const resolvedStore = recordAnswer(store, {
    questionKey: questionKey(qA.question, [...qA.options], undefined),
    conceptId: qA.conceptId,
    topic: qA.topic,
    questionText: qA.question,
    selectedOptions: [qA.options[0]],
    isCorrect: true,
    isValidAttempt: true,
    atMs: t0 + DAY_MS,
  });
  assert.equal(
    findPriorMissContext({
      question: qA,
      mistakeStore: resolvedStore,
      conceptStats: {},
      nowMs: t0 + 5 * DAY_MS,
    }),
    null
  );

  // Fallback to conceptStats.lastFailureAtMs works when notebook cleared, unless already recovered
  const statsPending: Record<string, ConceptStats> = {
    'c-ptr': {
      conceptId: 'c-ptr',
      topic: 'C Pointers',
      attempts: 1,
      correct: 0,
      streak: 0,
      stability: 1,
      lastSeenAt: 1,
      struggleCount: 1,
      avgTimeRatio: 1,
      lastFailureAtMs: t0,
    },
  };
  const fallbackCtx = findPriorMissContext({
    question: qA,
    mistakeStore: emptyMistakeStore(),
    conceptStats: statsPending,
    nowMs: t0 + 3 * DAY_MS,
  });
  assert.ok(fallbackCtx);
  assert.equal(fallbackCtx.lastMissedAtMs, t0);

  const statsRecovered: Record<string, ConceptStats> = {
    'c-ptr': {
      ...statsPending['c-ptr'],
      lastIndependentSuccessAtMs: t0 + DAY_MS,
    },
  };
  assert.equal(
    findPriorMissContext({
      question: qA,
      mistakeStore: emptyMistakeStore(),
      conceptStats: statsRecovered,
      nowMs: t0 + 3 * DAY_MS,
    }),
    null
  );

  // Pure: original store never mutated
  assert.equal(JSON.stringify(store), storeSnapshot);
});

test('Mnemonic: normalizeMnemonic enforces <=140 chars, optional omission, and graceful warnings', () => {
  assert.deepEqual(normalizeMnemonic(undefined), {});
  assert.deepEqual(normalizeMnemonic(null), { value: null });
  assert.deepEqual(normalizeMnemonic('   '), { value: null });

  const nonString = normalizeMnemonic(42);
  assert.equal(nonString.value, undefined);
  assert.ok(nonString.warning);

  const ok = normalizeMnemonic('  In WHERE it acts INNER;   in ON it stays LEFT.  ');
  assert.equal(ok.value, 'In WHERE it acts INNER; in ON it stays LEFT.');
  assert.equal(ok.warning, undefined);

  const over = 'A'.repeat(MAX_MNEMONIC_LENGTH + 25);
  const truncated = normalizeMnemonic(over);
  assert.ok(truncated.value);
  assert.ok(truncated.value.length <= MAX_MNEMONIC_LENGTH);
  assert.ok(truncated.warning);
});

test('Mnemonic: parser, questionRules, validate-pool, DeckPack v1, and studyExports preserve and XSS-escape mnemonic', () => {
  const validMnem = 'WHERE filters after join; ON filters before join.';
  const rawPool = JSON.stringify([makeQuestion({ mnemonic: validMnem })]);
  const parsed = parseQuestionsJson(rawPool);
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].mnemonic, validMnem);
  assert.equal(parsed.errors.length, 0);

  // Oversized mnemonic is truncated by parser with a warning, and rejected by strict questionRules
  const longMnem = 'x'.repeat(MAX_MNEMONIC_LENGTH + 10);
  const parsedLong = parseQuestionsJson(JSON.stringify([makeQuestion({ mnemonic: longMnem })]));
  assert.equal(parsedLong.questions.length, 1);
  assert.ok((parsedLong.questions[0].mnemonic?.length ?? 0) <= MAX_MNEMONIC_LENGTH);
  assert.ok(parsedLong.warnings.some((w) => w.includes('140')));
  assert.ok(validateQuestionRecord(makeQuestion({ mnemonic: longMnem })) !== null);
  assert.equal(validateQuestionRecord(makeQuestion({ mnemonic: validMnem })), null);
  assert.equal(validateQuestionRecord(makeQuestion({ mnemonic: null })), null);

  // validate-pool flags raw Markdown inside mnemonic and preserves clean mnemonic on export
  const rawMarkupReport = analyzePoolText(
    JSON.stringify([makeQuestion({ mnemonic: '**Bold** breaks plain text' })]),
    'mnem.json'
  );
  assert.ok(rawMarkupReport.warnings.some((w) => w.includes('Markdown')));
  const exported = normalizeQuestionForExport(parsed.questions[0]);
  assert.equal(exported.mnemonic, validMnem);

  // DeckPack v1 preserves mnemonic
  const pack = buildDeckPackV1({
    title: 'Test Pack',
    category: 'C',
    questions: [parsed.questions[0]],
    meta: {
      shareable: true,
      license: 'CC-BY-4.0',
      origin: 'manual',
    },
  });
  assert.equal(pack.questions[0].mnemonic, validMnem);

  // Study exports (Anki TSV + Printable Cheat Sheet) include and strictly HTML-escape mnemonic
  const xssQuestion = makeQuestion({
    mnemonic: '<img src=x onerror=alert(1)> & "test"',
  });
  const tsv = buildAnkiTsv([xssQuestion], { lang: 'en' });
  assert.ok(tsv.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!tsv.includes('<img src=x'));

  const html = buildPrintableCheatSheetHtml({
    title: 'C Pointers',
    pool: [xssQuestion],
    progress: createInitialProgress([xssQuestion.topic]),
    mistakeStore: emptyMistakeStore(),
    lang: 'en',
  });
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('<img src=x'));
});
