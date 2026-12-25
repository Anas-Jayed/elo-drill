import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PoolQuestion } from '../src/types/quiz';
import {
  buildFlaggedFixPrompt,
  emptyFlaggedStore,
  filterUnflaggedPool,
  flagQuestion,
  isQuestionFlagged,
  unflagQuestion,
  validateFlaggedStore,
} from '../src/engine/flaggedQuestions';

const POOL: PoolQuestion[] = [
  {
    id: 'q-1',
    conceptId: 'c-1',
    topic: 'Pointeurs',
    elo: 1100,
    isMultiSelect: false,
    question: 'Que renvoie malloc(0) en C standard ?',
    codeSnippet: 'void *p = malloc(0);',
    options: ['NULL ou pointeur unique', 'Toujours NULL', 'Crash garanti', 'Pointeur vers pile'],
    correctIndices: [0],
    explanation: 'Comportement dépendant de l’implémentation (C11 §7.22.3).',
  },
  {
    id: 'q-2',
    conceptId: 'c-2',
    topic: 'Fork',
    elo: 1200,
    isMultiSelect: false,
    question: 'Que renvoie fork() dans le processus fils ?',
    codeSnippet: null,
    options: ['0', 'PID du père', '-1', 'PID du fils'],
    correctIndices: [0],
    explanation: 'fork() renvoie 0 dans le fils et le PID du fils dans le père.',
  },
];

test('flagQuestion and unflagQuestion toggle exclusion cleanly and dedupe by content hash', () => {
  let store = emptyFlaggedStore();
  store = flagQuestion(store, POOL[0], 'ambiguous', 'C11 vs POSIX', 1000);
  assert.equal(store.entries.length, 1);
  assert.equal(isQuestionFlagged(store, POOL[0]), true);
  assert.equal(isQuestionFlagged(store, POOL[1]), false);

  // Re-flagging same question updates reason/note without duplicating
  store = flagQuestion(store, POOL[0], 'wrong_answer', 'Option B also valid', 2000);
  assert.equal(store.entries.length, 1);
  assert.equal(store.entries[0].reason, 'wrong_answer');
  assert.equal(store.entries[0].note, 'Option B also valid');

  const { activePool, excludedCount } = filterUnflaggedPool(POOL, store);
  assert.equal(excludedCount, 1);
  assert.equal(activePool.length, 1);
  assert.equal(activePool[0].id, 'q-2');

  store = unflagQuestion(store, store.entries[0].questionKey);
  assert.equal(store.entries.length, 0);
  assert.equal(filterUnflaggedPool(POOL, store).excludedCount, 0);
});

test('filterUnflaggedPool falls back safely when every question in the pool is flagged', () => {
  let store = emptyFlaggedStore();
  store = flagQuestion(store, POOL[0], 'typo', undefined, 1000);
  store = flagQuestion(store, POOL[1], 'outdated', undefined, 2000);

  const { activePool, excludedCount } = filterUnflaggedPool(POOL, store);
  assert.equal(activePool.length, 2, 'must not return an empty pool and deadlock');
  assert.equal(excludedCount, 0);
});

test('validateFlaggedStore rejects invalid schemas and drops malformed entries safely', () => {
  assert.equal(validateFlaggedStore(null), null);
  assert.equal(validateFlaggedStore({ version: 2, entries: [] }), null);
  const parsed = validateFlaggedStore({
    version: 1,
    entries: [
      { questionKey: 'k1', questionId: 'q-1', topic: 'T', label: 'Q?', reason: 'typo', flaggedAtMs: 10 },
      { questionKey: 'k1', questionId: 'q-1', topic: 'T', label: 'dup', reason: 'typo', flaggedAtMs: 11 },
      { questionKey: 'k2', questionId: 'q-2', topic: 'T', label: 'bad', reason: 'bogus', flaggedAtMs: 12 },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].questionKey, 'k1');
});

test('buildFlaggedFixPrompt embeds matched question JSON and issue reason in EN and FR', () => {
  const store = flagQuestion(emptyFlaggedStore(), POOL[0], 'wrong_answer', 'Check C11 spec', 1000);
  const en = buildFlaggedFixPrompt(store.entries, POOL, 'en');
  assert.match(en, /\[q-1\]/);
  assert.match(en, /Wrong \/ disputed answer key/);
  assert.match(en, /Check C11 spec/);
  assert.match(en, /"conceptId": "c-1"/);

  const fr = buildFlaggedFixPrompt(store.entries, POOL, 'fr');
  assert.match(fr, /Réponse attendue fausse/);
  assert.match(fr, /```json/);
});
