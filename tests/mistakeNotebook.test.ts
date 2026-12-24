/**
 * Idea #4 — Mistake Notebook tests (Opus 5.6 ruling 2026-12-24).
 * Covers both ruling test lists: the original module tests (1-10) and the
 * final content-hash ruling tests (1-9). Pure-logic focus; localStorage is
 * exercised through a stubbed window (no jsdom in this repo).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { AnswerHistoryEntry } from '../src/types/quiz';
import { ANSWER_HISTORY_CAP } from '../src/types/quiz';
import { loadMistakes, migrateUserProgress, saveMistakes } from '../src/engine/storage';
import {
  MISTAKES_CAP,
  RESOLVE_AFTER_MS,
  buildSeedStore,
  computePoolQuestionKeys,
  emptyMistakeStore,
  historyEntryToNotebookAnswer,
  mergeStores,
  mostMissedTopics,
  questionKey,
  recordAnswer,
  removePoolEntries,
  seedFromHistory,
  validateMistakeStore,
  type MistakeEntry,
  type MistakeStore,
  type NotebookAnswer,
} from '../src/engine/mistakeNotebook';

// --- Helpers ---

const answer = (overrides: Partial<NotebookAnswer> = {}): NotebookAnswer => ({
  questionKey: 'key-1',
  topic: 'Topic A',
  questionText: 'Which one?',
  selectedOptions: ['wrong text'],
  isCorrect: false,
  atMs: 1_000,
  ...overrides,
});

function historyEntry(overrides: Record<string, unknown> = {}): AnswerHistoryEntry {
  return {
    timestamp: 1_000,
    questionId: 'q-1',
    conceptId: 'c-1',
    topic: 'Topic A',
    questionText: 'Which one?',
    codeSnippet: null,
    options: ['opt A', 'opt B', 'opt C', 'opt D'],
    selectedIndices: [1],
    correctIndices: [0],
    isCorrect: false,
    isValidAttempt: true,
    ...overrides,
  } as unknown as AnswerHistoryEntry;
}

function mistakeEntry(overrides: Partial<MistakeEntry> = {}): MistakeEntry {
  return {
    questionKey: `key-${Math.random().toString(36).slice(2)}`,
    topic: 'Topic A',
    label: 'Which one?',
    lastWrongOptions: ['wrong'],
    missCount: 1,
    lastMissedAtMs: 1_000,
    ...overrides,
  };
}

function withFakeStorage<T>(
  fn: (api: { mem: Map<string, string>; state: { failSaves: boolean } }) => T
): T {
  const mem = new Map<string, string>();
  const state = { failSaves: false };
  const fakeWindow = {
    localStorage: {
      getItem: (k: string) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k: string, v: string) => {
        if (state.failSaves) throw new Error('QuotaExceededError');
        mem.set(k, v);
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
    },
  };
  const g = globalThis as { window?: unknown };
  const prev = g.window;
  g.window = fakeWindow;
  try {
    return fn({ mem, state });
  } finally {
    if (prev === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      g.window = prev;
    }
  }
}

// --- Key semantics (final ruling 1-2) ---

test('questionKey is content-based: shuffled options keep the key, changed content changes it', () => {
  const base = questionKey('Stem text?', ['A', 'B', 'C', 'D']);
  // Shuffled display order -> same key (options are sorted before hashing)
  assert.equal(questionKey('Stem text?', ['D', 'C', 'B', 'A']), base);
  // Whitespace/unicode-normalized prose -> same key
  assert.equal(questionKey('  Stem   text? ', ['A', 'B', 'C', 'D']), base);
  // Different question text or options -> different key
  assert.notEqual(questionKey('Other stem?', ['A', 'B', 'C', 'D']), base);
  assert.notEqual(questionKey('Stem text?', ['A', 'B', 'C', 'E']), base);
});

test('questionKey: code indentation matters, CRLF equals LF, absent equals empty code', () => {
  const plain = questionKey('S', ['A', 'B', 'C', 'D']);
  assert.equal(questionKey('S', ['A', 'B', 'C', 'D'], undefined), plain);
  assert.equal(questionKey('S', ['A', 'B', 'C', 'D'], ''), plain);
  assert.equal(
    questionKey('S', ['A', 'B', 'C', 'D'], 'x = 1;\r\ny = 2;\n'),
    questionKey('S', ['A', 'B', 'C', 'D'], 'x = 1;\ny = 2;')
  );
  assert.notEqual(
    questionKey('S', ['A', 'B', 'C', 'D'], 'x = 1;\n  y = 2;'),
    questionKey('S', ['A', 'B', 'C', 'D'], 'x = 1;\ny = 2;')
  );
});

test('same question id with different content yields two entries; same content under different ids yields one', () => {
  const e1 = historyEntry({ questionId: 'q-1', questionText: 'Stem one?' });
  const e2 = historyEntry({ questionId: 'q-1', questionText: 'Stem two?' });
  const e3 = historyEntry({ questionId: 'q-999', questionText: 'Stem one?' });
  const a1 = historyEntryToNotebookAnswer(e1)!;
  const a2 = historyEntryToNotebookAnswer(e2)!;
  const a3 = historyEntryToNotebookAnswer(e3)!;
  assert.notEqual(a1.questionKey, a2.questionKey);
  assert.equal(a1.questionKey, a3.questionKey);
  let store = recordAnswer(emptyMistakeStore(), a1);
  store = recordAnswer(store, a2);
  store = recordAnswer(store, a3);
  assert.equal(store.entries.length, 2);
  const merged = store.entries.find((e) => e.questionKey === a1.questionKey)!;
  assert.equal(merged.missCount, 2);
});

test('a live answer and its history entry produce the same key', () => {
  // Canonical pool source
  const source = {
    question: 'Stem?',
    codeSnippet: 'int x;',
    options: ['A', 'B', 'C', 'D'] as [string, string, string, string],
  };
  // Render shuffle: display order [C, A, D, B]; student selected display idx 1 (A) and 2 (D)
  const entry = historyEntry({
    questionText: source.question,
    codeSnippet: source.codeSnippet,
    options: ['C', 'A', 'D', 'B'],
    selectedIndices: [1, 2],
  });
  const mapped = historyEntryToNotebookAnswer(entry)!;
  assert.equal(
    mapped.questionKey,
    questionKey(source.question, source.options, source.codeSnippet)
  );
  // Selected texts survive the display-order mapping (stored as TEXT, not indices)
  assert.deepEqual(mapped.selectedOptions, ['A', 'D']);
});

// --- recordAnswer semantics (original ruling 1-4) ---

test('first miss creates an entry; a repeat increments it without duplicating', () => {
  let store = recordAnswer(emptyMistakeStore(), answer({ atMs: 1_000, selectedOptions: ['wrong 1'] }));
  assert.equal(store.entries.length, 1);
  assert.equal(store.entries[0].missCount, 1);
  assert.equal(store.entries[0].label, 'Which one?');
  assert.deepEqual(store.entries[0].lastWrongOptions, ['wrong 1']);
  store = recordAnswer(store, answer({ atMs: 5_000, selectedOptions: ['wrong 2'] }));
  assert.equal(store.entries.length, 1);
  const e = store.entries[0];
  assert.equal(e.missCount, 2);
  assert.equal(e.lastMissedAtMs, 5_000);
  assert.deepEqual(e.lastWrongOptions, ['wrong 2']);
});

test('invalid attempts change nothing; undefined isValidAttempt counts as valid', () => {
  const store0 = emptyMistakeStore();
  const s1 = recordAnswer(store0, answer({ isValidAttempt: false }));
  assert.equal(s1, store0); // same reference: untouched
  const s2 = recordAnswer(store0, answer({ isValidAttempt: undefined }));
  assert.equal(s2.entries.length, 1);
  const s3 = recordAnswer(store0, answer({ isValidAttempt: true }));
  assert.equal(s3.entries.length, 1);
});

test('resolution: correct just under 12h does not resolve; exactly 12h does; a new miss reopens', () => {
  let store = recordAnswer(emptyMistakeStore(), answer({ atMs: 1_000 }));
  store = recordAnswer(
    store,
    answer({ atMs: 1_000 + RESOLVE_AFTER_MS - 1, isCorrect: true, selectedOptions: [] })
  );
  assert.equal(store.entries[0].resolvedAtMs, undefined);
  store = recordAnswer(
    store,
    answer({ atMs: 1_000 + RESOLVE_AFTER_MS, isCorrect: true, selectedOptions: [] })
  );
  assert.equal(store.entries[0].resolvedAtMs, 1_000 + RESOLVE_AFTER_MS);
  // Already resolved: another correct answer changes nothing (same reference)
  const before = store;
  store = recordAnswer(
    store,
    answer({ atMs: 1_000 + RESOLVE_AFTER_MS + 10, isCorrect: true, selectedOptions: [] })
  );
  assert.equal(store, before);
  // A new miss reopens the entry (count is historical, never decremented)
  store = recordAnswer(store, answer({ atMs: 1_000 + RESOLVE_AFTER_MS + 20 }));
  assert.equal(store.entries[0].resolvedAtMs, undefined);
  assert.equal(store.entries[0].missCount, 2);
});

test('label truncates to 80 chars and wrong options to 160 chars', () => {
  const store = recordAnswer(
    emptyMistakeStore(),
    answer({ questionText: 'Q'.repeat(100), selectedOptions: ['O'.repeat(200)] })
  );
  const e = store.entries[0];
  assert.equal(e.label.length, 80);
  assert.ok(e.label.endsWith('…'));
  assert.equal(e.lastWrongOptions[0].length, 160);
  assert.ok(e.lastWrongOptions[0].endsWith('…'));
});

test('at the cap: resolved entries are evicted first and a new miss always survives', () => {
  const entries: MistakeEntry[] = [
    mistakeEntry({ questionKey: 'resolved-old', resolvedAtMs: 500, lastMissedAtMs: 100 }),
  ];
  for (let i = 0; i < MISTAKES_CAP - 1; i++) {
    entries.push(mistakeEntry({ questionKey: `k-${i}`, lastMissedAtMs: 1_000 + i }));
  }
  assert.equal(entries.length, MISTAKES_CAP);
  const store: MistakeStore = { version: 1, entries };
  const next = recordAnswer(store, answer({ questionKey: 'brand-new', atMs: 999_999 }));
  assert.equal(next.entries.length, MISTAKES_CAP);
  assert.ok(next.entries.some((e) => e.questionKey === 'brand-new'));
  assert.ok(!next.entries.some((e) => e.questionKey === 'resolved-old'));
  assert.ok(next.entries.some((e) => e.questionKey === 'k-0'));
});

test('at the cap with no resolved entries: oldest misses are evicted, newest survive', () => {
  const entries: MistakeEntry[] = [];
  for (let i = 0; i < MISTAKES_CAP; i++) {
    entries.push(mistakeEntry({ questionKey: `k-${i}`, lastMissedAtMs: 1_000 + i }));
  }
  const store: MistakeStore = { version: 1, entries };
  const next = recordAnswer(store, answer({ questionKey: 'newest', atMs: 2_000_000 }));
  assert.equal(next.entries.length, MISTAKES_CAP);
  assert.ok(next.entries.some((e) => e.questionKey === 'newest'));
  assert.ok(!next.entries.some((e) => e.questionKey === 'k-0'));
  assert.ok(next.entries.some((e) => e.questionKey === `k-${MISTAKES_CAP - 1}`));
});

// --- Seeding (original ruling 5, final ruling 5 and 7) ---

test('seedFromHistory handles unsorted history and resolves by time order', () => {
  const key = questionKey('Stem?', ['A', 'B', 'C', 'D']);
  // Array order: correct answer FIRST, but its timestamp is 24h after the miss
  const answers: NotebookAnswer[] = [
    answer({ questionKey: key, isCorrect: true, selectedOptions: [], atMs: 100_000 + 24 * 3600_000 }),
    answer({ questionKey: key, isCorrect: false, atMs: 100_000 }),
  ];
  const store = seedFromHistory(answers);
  assert.equal(store.entries.length, 1);
  assert.equal(store.entries[0].missCount, 1);
  assert.equal(store.entries[0].resolvedAtMs, 100_000 + 24 * 3600_000);
  assert.deepEqual(seedFromHistory([]), emptyMistakeStore());
});

test('seeding the same history from two storage keys does not double-count', () => {
  const history = [
    historyEntry({ questionId: 'q-1', timestamp: 1_000 }),
    historyEntry({ questionId: 'q-1', timestamp: 2_000 }),
    historyEntry({ questionId: 'q-2', timestamp: 3_000, questionText: 'Different stem?' }),
  ];
  const single = buildSeedStore([history]);
  const double = buildSeedStore([history, history]); // active deck saved under both keys
  assert.deepEqual(double, single);
  const q1key = questionKey('Which one?', ['opt A', 'opt B', 'opt C', 'opt D']);
  const q1 = single.entries.find((e) => e.questionKey === q1key)!;
  assert.equal(q1.missCount, 2);
});

test('seeding keeps misses that pool-sync pruning would drop; unreadable records are skipped', () => {
  const history = [historyEntry({ questionId: 'q-pruned', questionText: 'Old question?' })];
  const store = buildSeedStore([null, undefined, history]);
  assert.equal(store.entries.length, 1);
  assert.equal(store.entries[0].label, 'Old question?');
});

test('notebook works with no deck context (activeDeckId-null path)', () => {
  // Zero readable records (no global progress, no decks) -> empty store...
  const store = buildSeedStore([null, undefined]);
  assert.deepEqual(store, emptyMistakeStore());
  // ...and answers still record normally into it (no deck id required anywhere)
  const next = recordAnswer(store, answer({ questionKey: 'k-null' }));
  assert.equal(next.entries.length, 1);
});

// --- Pool scoping (final ruling 1 scoping, test 8) ---

test('computePoolQuestionKeys matches live and seeded keys (same question, different id)', () => {
  const q = {
    id: 'q-x',
    conceptId: 'c',
    topic: 'T',
    elo: 1000,
    isMultiSelect: false,
    question: 'Stem?',
    codeSnippet: null,
    options: ['A', 'B', 'C', 'D'] as [string, string, string, string],
    correctIndices: [0],
    explanation: 'e',
  };
  const keys = computePoolQuestionKeys([q]);
  assert.ok(keys.has(questionKey('Stem?', ['D', 'C', 'B', 'A'])));
  const entry = historyEntry({
    questionId: 'q-other',
    questionText: 'Stem?',
    options: ['A', 'B', 'C', 'D'],
    codeSnippet: null,
  });
  const mapped = historyEntryToNotebookAnswer(entry)!;
  assert.ok(keys.has(mapped.questionKey));
});

test('resetting one pool leaves other decks\u2019 entries intact', () => {
  const poolAKey = questionKey('Stem A?', ['A1', 'A2', 'A3', 'A4']);
  const poolBKey = questionKey('Stem B?', ['B1', 'B2', 'B3', 'B4']);
  let store = recordAnswer(emptyMistakeStore(), answer({ questionKey: poolAKey, topic: 'TA' }));
  store = recordAnswer(
    store,
    answer({ questionKey: poolBKey, topic: 'TB', atMs: 2_000 })
  );
  const next = removePoolEntries(store, new Set([poolAKey]));
  assert.equal(next.entries.length, 1);
  assert.equal(next.entries[0].questionKey, poolBKey);
});

// --- Merge / backup (final ruling 4, tests 6-7) ---

test('mergeStores: higher missCount wins (never the sum), re-import is idempotent, other decks kept', () => {
  const a: MistakeStore = {
    version: 1,
    entries: [mistakeEntry({ questionKey: 'k1', missCount: 3, lastMissedAtMs: 1_000, topic: 'TA' })],
  };
  const b: MistakeStore = {
    version: 1,
    entries: [
      mistakeEntry({ questionKey: 'k1', missCount: 5, lastMissedAtMs: 2_000, topic: 'TA' }),
      mistakeEntry({ questionKey: 'k2', missCount: 1, lastMissedAtMs: 3_000, topic: 'TB' }),
    ],
  };
  const merged = mergeStores(a, b);
  const k1 = merged.entries.find((e) => e.questionKey === 'k1')!;
  assert.equal(k1.missCount, 5); // max, not 3+5=8
  assert.equal(k1.lastMissedAtMs, 2_000);
  assert.ok(merged.entries.some((e) => e.questionKey === 'k2'));
  // Importing the same backup twice changes nothing the second time
  const twice = mergeStores(merged, b);
  assert.deepEqual(twice, merged);
});

test('mergeStores keeps a resolution only if valid for the latest miss', () => {
  const resolvedOld = mistakeEntry({
    questionKey: 'k1',
    missCount: 2,
    lastMissedAtMs: 1_000,
    resolvedAtMs: 1_000 + RESOLVE_AFTER_MS + 100,
  });
  const reMissed = mistakeEntry({
    questionKey: 'k1',
    missCount: 3,
    lastMissedAtMs: 1_000 + RESOLVE_AFTER_MS + 200,
  });
  const merged = mergeStores(
    { version: 1, entries: [resolvedOld] },
    { version: 1, entries: [reMissed] }
  );
  assert.equal(merged.entries[0].resolvedAtMs, undefined);
  assert.equal(merged.entries[0].missCount, 3);
});

// --- Rollup (original ruling 9) ---

test('mostMissedTopics excludes resolved, sorts by misses then recency, respects limit', () => {
  const store: MistakeStore = {
    version: 1,
    entries: [
      mistakeEntry({ questionKey: 'r1', topic: 'Resolved', resolvedAtMs: 99_000, lastMissedAtMs: 1_000, missCount: 9 }),
      mistakeEntry({ questionKey: 'm1', topic: 'Ties', missCount: 2, lastMissedAtMs: 1_000 }),
      mistakeEntry({ questionKey: 'm2', topic: 'Ties', missCount: 2, lastMissedAtMs: 5_000 }),
      mistakeEntry({ questionKey: 'm3', topic: 'Most', missCount: 4, lastMissedAtMs: 2_000 }),
    ],
  };
  const rows = mostMissedTopics(store, 5);
  // 'Ties' aggregates 2+2=4 misses (lastMissed 5000) and ties 'Most' (4 misses, 2000) -> recency wins
  assert.deepEqual(rows.map((r) => r.topic), ['Ties', 'Most']);
  assert.equal(rows[0].misses, 4);
  assert.equal(rows[0].lastMissedAtMs, 5_000);
  assert.ok(!rows.some((r) => r.topic === 'Resolved'));
  assert.equal(mostMissedTopics(store, 1).length, 1);
});

// --- Validation / storage robustness (original ruling 7, final test 9) ---

test('validateMistakeStore drops malformed entries, dedupes keys, rejects garbage', () => {
  assert.equal(validateMistakeStore(null), null);
  assert.equal(validateMistakeStore('nope'), null);
  assert.equal(validateMistakeStore({}), null);
  assert.equal(validateMistakeStore({ entries: 'x' }), null);
  const good = mistakeEntry({ questionKey: 'k1' });
  const raw = {
    version: 1,
    entries: [
      good,
      { questionKey: '', topic: 'T', label: 'l', lastWrongOptions: [], missCount: 1, lastMissedAtMs: 1 },
      { questionKey: 'k2' },
      { topic: 'T' },
      good, // duplicate key
      {
        questionKey: 'k3',
        topic: 'T',
        label: 'l',
        lastWrongOptions: ['x', 42, null],
        missCount: 2.7,
        lastMissedAtMs: 5,
      },
    ],
  };
  const store = validateMistakeStore(raw)!;
  assert.equal(store.entries.length, 2); // k1 + k3
  assert.equal(store.entries[0].questionKey, 'k1');
  const k3 = store.entries.find((e) => e.questionKey === 'k3')!;
  assert.deepEqual(k3.lastWrongOptions, ['x']);
  assert.equal(k3.missCount, 2);
});

test('loadMistakes/saveMistakes never throw; corrupt or absent data yields null; quota failure yields false', () => {
  withFakeStorage(({ mem, state }) => {
    // Absent key -> null
    assert.equal(loadMistakes(), null);
    // Round-trip
    const store: MistakeStore = {
      version: 1,
      entries: [
        mistakeEntry({ questionKey: 'k1', topic: 'T', label: 'L', lastWrongOptions: ['w'], missCount: 1, lastMissedAtMs: 10 }),
      ],
    };
    assert.equal(saveMistakes(store), true);
    assert.deepEqual(loadMistakes(), store);
    // Corrupt JSON -> null, never throws
    mem.set('elo_drill_mistakes_v1', '{not json');
    assert.equal(loadMistakes(), null);
    // Unusable shape -> null
    mem.set('elo_drill_mistakes_v1', JSON.stringify({ hello: 1 }));
    assert.equal(loadMistakes(), null);
    // Quota failure -> false, never throws
    state.failSaves = true;
    assert.equal(saveMistakes(store), false);
    state.failSaves = false;
    // Saving an EMPTY store still creates the key (reseed protection)
    mem.delete('elo_drill_mistakes_v1');
    assert.equal(saveMistakes(emptyMistakeStore()), true);
    assert.notEqual(loadMistakes(), null);
    assert.deepEqual(loadMistakes()!.entries, []);
  });
});

test('mistakes never appears in saved progress: migrateUserProgress drops the unknown field', () => {
  const migrated = migrateUserProgress({
    topicStats: {},
    mistakes: { version: 1, entries: [] },
  } as unknown as Parameters<typeof migrateUserProgress>[0]);
  assert.ok(!('mistakes' in migrated));
});

// --- Invariant pins (original ruling 10) ---

test('answerHistory cap stays 500 and notebook constants match the ruling', () => {
  assert.equal(ANSWER_HISTORY_CAP, 500); // never raised (user hard constraint)
  assert.equal(MISTAKES_CAP, 1000);
  assert.equal(RESOLVE_AFTER_MS, 12 * 60 * 60 * 1000);
});