/**
 * Idea #7 — Backup/restore + storage schema v2 tests (Opus 5.6 ruling 2026-12-24).
 * Covers both ruling test lists:
 *  - v2 round-trip of all 7 keys incl. explicit-null removal,
 *  - v1/bare legacy parity (progress synced against CURRENT pool, dual write,
 *    mistakes MERGE seeded from PRE-SYNC answerHistory, everything else untouched),
 *  - version routing: v3/future + malformed versions refused; only an ABSENT
 *    version is bare; the string "2" is refused,
 *  - dangling activeDeckId → null at restore time,
 *  - quota failure at EVERY write position with exact raw-string rollback,
 *  - flag lifecycle: set on restore, NEVER cleared on success, cleared after
 *    successful rollback, KEPT after failed rollback (rescue snapshot returned),
 *  - every saver/remover is a no-op while the flag is set (no autosave between
 *    restore and reload),
 *  - corrupt decks/mistakes/progress captured BEFORE startup overwrites them
 *    (add-only across StrictMode runs),
 *  - marker `elo_drill_schema_version` stamped when absent, never lowered,
 *  - `elo_drill_lang_v1` excluded from backups and untouched by restores.
 * Crash marker (Opus 5.6 ruling 2026-12-25):
 *  - `elo_drill_restore_marker_v1` written BEFORE the first destructive write
 *    and before the flag is set; a failed marker write aborts untouched,
 *  - settle semantics: full 7-key success clears it BEFORE reload; rollback
 *    restores the PREVIOUS marker; failed rollback keeps it; a failed marker
 *    removal never blocks the reload nor the rolledBack result,
 *  - simulated crashes: every intermediate storage copy is detected,
 *  - startup capture is first-wins and keeps the STARTUP raws even after
 *    autosave; the rescue file is marked interrupted-restore-rescue,
 *  - acknowledge removes ONLY the marker key; the marker never joins the
 *    backup allowlist, rescue snapshots, or captured maps.
 * localStorage is exercised through a stubbed window (no jsdom in this repo).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_SCHEMA_VERSION,
  SCHEMA_MARKER_KEY,
  RESTORE_MARKER_KEY,
  buildBackup,
  buildRescueFile,
  buildRollbackRescueFile,
  buildInterruptedRestoreRescueFile,
  captureCorruptStorage,
  captureInterruptedRestore,
  checkInterruptedRestore,
  acknowledgeInterruptedRestore,
  getCorruptStorageEvidence,
  getInterruptedRestoreCapture,
  importBackup,
  isCorruptRaw,
  parseBackup,
  readDeckProgressMap,
  restoreSnapshot,
  selfCheckBackupJson,
  stampSchemaVersion,
  type RestoreEntry,
  type RestoreStorage,
} from '../src/engine/backup';
import {
  DATA_STORAGE_KEYS,
  clearPersistedPool,
  clearPersistedProgress,
  deleteDeckProgress,
  isRestoreBlocked,
  loadMistakes,
  loadPersistedPool,
  migrateUserProgress,
  saveActiveDeckId,
  saveDeckProgress,
  saveMistakes,
  savePersistedPool,
  savePersistedProgress,
  saveSavedDecks,
  saveSubjectCategories,
  setRestoreBlocked,
} from '../src/engine/storage';
import {
  createInitialProgress,
  ensureProgressShape,
  syncProgressWithPool,
} from '../src/engine/adaptiveEngine';
import {
  buildSeedStore,
  mergeStores,
  questionKey,
  validateMistakeStore,
  type MistakeStore,
} from '../src/engine/mistakeNotebook';
import type { AnswerHistoryEntry, PoolQuestion, UserProgress } from '../src/types/quiz';
import { CURRENT_SCHEDULER_VERSION } from '../src/types/quiz';

// --- Fixtures & helpers ---

const LANG_KEY = 'elo_drill_lang_v1';

function mistakeEntry(qk: string, overrides: Record<string, unknown> = {}) {
  return {
    questionKey: qk,
    topic: 'Topic',
    label: 'Label',
    lastWrongOptions: ['wrong'],
    missCount: 1,
    lastMissedAtMs: 1000,
    ...overrides,
  };
}

function validStore(entries: unknown[]): MistakeStore {
  return validateMistakeStore({ version: 1, entries })!;
}

/** A canonical PoolQuestion that passes isValidBackupQuestion (and the import validator). */
function validQuestion(overrides: Record<string, unknown> = {}): PoolQuestion {
  return {
    id: 'q-1',
    conceptId: 'c-1',
    topic: 'Algorithms',
    elo: 1000,
    isMultiSelect: false,
    question: 'What is 2+2?',
    codeSnippet: null,
    options: ['3', '4', '5', '6'],
    correctIndices: [1],
    explanation: 'Basic arithmetic.',
    ...(overrides as Partial<PoolQuestion>),
  };
}

interface FakeOpts {
  initial?: Record<string, string>;
  /** Throw (quota-style) on the n-th mutation, n counting attempts 1-based. */
  failIf?: (mutationIndex: number) => boolean;
}

function createFakeStorage(opts: FakeOpts = {}) {
  const mem = new Map<string, string>(Object.entries(opts.initial ?? {}));
  let mutations = 0;
  const storage: RestoreStorage = {
    getItem: (k: string) => (mem.has(k) ? (mem.get(k) as string) : null),
    setItem: (k: string, v: string) => {
      mutations += 1;
      if (opts.failIf?.(mutations)) throw new Error('QuotaExceededError');
      mem.set(k, v);
    },
    removeItem: (k: string) => {
      mutations += 1;
      if (opts.failIf?.(mutations)) throw new Error('QuotaExceededError');
      mem.delete(k);
    },
  };
  return { storage, mem };
}

function withFakeWindow<T>(storage: RestoreStorage, fn: () => T): T {
  const g = globalThis as { window?: unknown };
  const prev = g.window;
  g.window = { localStorage: storage };
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      g.window = prev;
    }
  }
}

/** A full valid handcrafted v2 file (all 7 keys present, none null). */
function fullV2File(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    app: 'elo-drill',
    version: 2,
    exportedAt: '2026-07-01T00:00:00.000Z',
    pool: { questions: [validQuestion()], sources: [] },
    progress: { topicStats: {} },
    savedDecks: [{ id: 'A', name: 'Deck A', savedAt: 1, questions: [validQuestion()] }],
    deckProgress: { A: { topicStats: {} } },
    activeDeckId: 'A',
    subjectCategories: ['C'],
    mistakes: { version: 1, entries: [] },
    ...overrides,
  });
}

/** Pre-populated storage with unique sentinels for every key. */
function sentinelStorage(): Record<string, string> {
  return {
    [DATA_STORAGE_KEYS.pool]: 'OLD-POOL',
    [DATA_STORAGE_KEYS.progress]: 'OLD-PROG',
    [DATA_STORAGE_KEYS.savedDecks]: 'OLD-DECKS',
    [DATA_STORAGE_KEYS.deckProgress]: 'OLD-MAP',
    [DATA_STORAGE_KEYS.activeDeckId]: 'OLD-A',
    [DATA_STORAGE_KEYS.subjectCategories]: 'OLD-CATS',
    [DATA_STORAGE_KEYS.mistakes]: 'OLD-MIST',
    [SCHEMA_MARKER_KEY]: '2',
    [LANG_KEY]: 'fr',
  };
}

const histEntry = {
  questionText: 'What is 2+2?',
  options: ['3', '4', '5', '6'],
  selectedIndices: [0],
  correctIndices: [1],
  isCorrect: false,
  timestamp: 1000,
  questionId: 'q1',
  conceptId: 'c1',
  topic: 'Algorithms',
} as unknown as AnswerHistoryEntry;

// --- 1. Schema constants (ruling 3) ---

test('schema constants: payload version 2, marker key elo_drill_schema_version', () => {
  assert.equal(BACKUP_SCHEMA_VERSION, 2);
  assert.equal(SCHEMA_MARKER_KEY, 'elo_drill_schema_version');
});

// --- 2. Version routing & refusals ---

test('parseBackup: refuses malformed JSON, non-objects, and non-progress bare files', () => {
  assert.deepEqual(parseBackup('not json{'), { kind: 'reject', reason: 'invalid_json' });
  assert.deepEqual(parseBackup('[1,2,3]'), { kind: 'reject', reason: 'not_object' });
  // No version + no topicStats anywhere → not a progress file.
  assert.deepEqual(parseBackup('{"foo":1}'), { kind: 'reject', reason: 'not_progress' });
});

test('parseBackup: only an ABSENT version is bare; "2"/null/1.5/0 are malformed; 3 is future', () => {
  const bare = parseBackup(JSON.stringify({ topicStats: {} }));
  assert.equal(bare.kind, 'bare');
  // Wrapped bare form also accepted.
  const wrapped = parseBackup(JSON.stringify({ progress: { topicStats: {} } }));
  assert.equal(wrapped.kind, 'bare');
  // The ruling explicitly refuses the STRING "2".
  assert.deepEqual(
    parseBackup(JSON.stringify({ version: '2', topicStats: {} })),
    { kind: 'reject', reason: 'malformed_version' }
  );
  assert.equal(parseBackup(JSON.stringify({ version: null })).kind, 'reject');
  assert.equal(parseBackup(JSON.stringify({ version: 1.5 })).kind, 'reject');
  assert.equal(parseBackup(JSON.stringify({ version: 0 })).kind, 'reject');
  assert.deepEqual(parseBackup(JSON.stringify({ version: 3 })), {
    kind: 'reject',
    reason: 'future_version',
  });
});

test('parseBackup: v2 requires every key present; invalid payloads refused', () => {
  // Missing one key → refused (explicit null is fine; ABSENT is not).
  const missing = JSON.parse(fullV2File()) as Record<string, unknown>;
  delete missing.mistakes;
  assert.deepEqual(parseBackup(JSON.stringify(missing)), {
    kind: 'reject',
    reason: 'missing_keys',
  });
  assert.deepEqual(parseBackup(fullV2File({ pool: 'nope' })), {
    kind: 'reject',
    reason: 'invalid_payload',
  });
  assert.deepEqual(parseBackup(fullV2File({ savedDecks: {} })), {
    kind: 'reject',
    reason: 'invalid_payload',
  });
  assert.deepEqual(parseBackup(fullV2File({ mistakes: { entries: 5 } })), {
    kind: 'reject',
    reason: 'invalid_payload',
  });
});

test('parseBackup: a valid v2 file parses with its payload intact', () => {
  const parsed = parseBackup(fullV2File());
  assert.equal(parsed.kind, 'v2');
  if (parsed.kind !== 'v2') return;
  assert.equal(parsed.backup.version, 2);
  assert.equal(parsed.backup.app, 'elo-drill');
  assert.equal(parsed.backup.exportedAt, '2026-07-01T00:00:00.000Z');
  assert.deepEqual(parsed.backup.pool, { questions: [validQuestion()], sources: [] });
  assert.equal(parsed.backup.activeDeckId, 'A');
});

test('parseBackup: strict payload validation (reviewer 2026-12-24 must-fix)', () => {
  const reject = { kind: 'reject', reason: 'invalid_payload' } as const;
  // progress: {} — the reviewer's exact case: it used to pass validation
  // while the loader discards it (no topicStats): success + lost progress.
  assert.deepEqual(parseBackup(fullV2File({ progress: {} })), reject);
  assert.deepEqual(parseBackup(fullV2File({ progress: { totalAnswered: 5 } })), reject);
  // Decks the deck loader would drop after reload → refuse the file.
  assert.deepEqual(
    parseBackup(fullV2File({ savedDecks: [{ id: 'A', name: 'A', savedAt: 1 }] })),
    reject
  );
  assert.deepEqual(
    parseBackup(fullV2File({ savedDecks: [{ id: 'A', name: 'A', savedAt: 1, questions: [] }] })),
    reject
  );
  // Malformed questions → refuse (a malformed question crashes startup).
  assert.deepEqual(
    parseBackup(
      fullV2File({ pool: { questions: [validQuestion({ options: ['a', 'b', 'c'] })], sources: [] } })
    ),
    reject
  );
  assert.deepEqual(
    parseBackup(
      fullV2File({ pool: { questions: [validQuestion({ correctIndices: [] })], sources: [] } })
    ),
    reject
  );
  assert.deepEqual(
    parseBackup(
      fullV2File({
        pool: { questions: [validQuestion({ correctIndices: [0, 1, 2, 3] })], sources: [] },
      })
    ),
    reject
  );
  assert.deepEqual(
    parseBackup(fullV2File({ pool: { questions: [validQuestion({ elo: 9999 })], sources: [] } })),
    reject
  );
  assert.deepEqual(
    parseBackup(fullV2File({ pool: { questions: [{ id: 'q', question: 'x' }], sources: [] } })),
    reject
  );
  // Deck-progress entry without topicStats → refuse (loadDeckProgress drops it).
  assert.deepEqual(parseBackup(fullV2File({ deckProgress: { A: { totalAnswered: 2 } } })), reject);
  // Canonical questions/decks still parse (round-trip sanity).
  assert.equal(parseBackup(fullV2File()).kind, 'v2');
});

test('parseBackup: topicStats must be a plain object — null/array/string refused (reviewer 2026-12-24 fix #2)', () => {
  const reject = { kind: 'reject', reason: 'invalid_payload' } as const;
  // v2 progress: the reviewer's exact case — it used to pass validation while
  // loadPersistedProgress (falsy rule) discarded it: success + lost progress.
  assert.deepEqual(parseBackup(fullV2File({ progress: { topicStats: null } })), reject);
  assert.deepEqual(parseBackup(fullV2File({ progress: { topicStats: [] } })), reject);
  assert.deepEqual(parseBackup(fullV2File({ progress: { topicStats: 'x' } })), reject);
  // v2 deckProgress entries: same rule (loadDeckProgress would drop them).
  assert.deepEqual(
    parseBackup(fullV2File({ deckProgress: { A: { topicStats: null } } })),
    reject
  );
  // v1 + bare: refused as not_progress (they used to restore as silently empty).
  assert.deepEqual(
    parseBackup(JSON.stringify({ version: 1, progress: { topicStats: null } })),
    { kind: 'reject', reason: 'not_progress' }
  );
  assert.deepEqual(parseBackup(JSON.stringify({ topicStats: null })), {
    kind: 'reject',
    reason: 'not_progress',
  });
  // Plain-object topicStats still accepted ({} = fresh-state export).
  assert.equal(parseBackup(fullV2File({ progress: { topicStats: {} } })).kind, 'v2');
});

test('isValidBackupQuestion: isMultiSelect must agree with the correct-answer count (reviewer 2026-12-24 minor)', () => {
  const reject = { kind: 'reject', reason: 'invalid_payload' } as const;
  // Multi-answer question marked single-select → refuse (the backup validator
  // must not accept an inconsistent canonical state, even though the parser
  // would normalize it on the way in).
  assert.deepEqual(
    parseBackup(
      fullV2File({
        pool: {
          questions: [validQuestion({ correctIndices: [0, 1], isMultiSelect: false })],
          sources: [],
        },
      })
    ),
    reject
  );
  // Explicit isMultiSelect with ONE correct answer stays legal (the parser
  // preserves an explicit true).
  assert.equal(
    parseBackup(
      fullV2File({
        pool: {
          questions: [validQuestion({ correctIndices: [0], isMultiSelect: true })],
          sources: [],
        },
      })
    ).kind,
    'v2'
  );
  // Multi-correct + isMultiSelect true → legal.
  assert.equal(
    parseBackup(
      fullV2File({
        pool: {
          questions: [validQuestion({ correctIndices: [0, 1], isMultiSelect: true })],
          sources: [],
        },
      })
    ).kind,
    'v2'
  );
});

// --- 3. buildBackup: snapshot composition ---

test('buildBackup: overlays the active deck progress, normalizes dangling ids, excludes lang', () => {
  const progressIn = { topicStats: {}, totalAnswered: 7 } as unknown as UserProgress;
  const oldA = {
    topicStats: { Old: { elo: 1200, answered: 0, correct: 0, lastAskedAt: 0 } },
  } as unknown as UserProgress;
  const storeIn = validStore([mistakeEntry('k-1')]);
  const base = {
    pool: { questions: [], sources: [] },
    progress: progressIn,
    savedDecks: [
      { id: 'A', name: 'Deck A', savedAt: 100, questions: [validQuestion()] },
      { id: 'B', name: 'Deck B', savedAt: 200, questions: [validQuestion({ id: 'q-2' })] },
    ],
    activeDeckId: 'A' as string | null,
    subjectCategories: ['Cat X'],
    mistakes: storeIn,
    deckProgress: { A: oldA, B: oldA } as Record<string, UserProgress>,
  };

  const { backup: b } = buildBackup(base, '2026-06-01T00:00:00.000Z');
  assert.equal(b.version, 2);
  assert.equal(b.app, 'elo-drill');
  assert.equal(b.exportedAt, '2026-06-01T00:00:00.000Z');
  // Active deck's CURRENT in-memory progress wins over the stored map entry.
  assert.deepEqual(b.deckProgress, { A: progressIn, B: oldA });
  // Dangling active deck → null.
  const { backup: dangling } = buildBackup({ ...base, activeDeckId: 'ZZ', deckProgress: null }, 'x');
  assert.equal(dangling.activeDeckId, null);
  assert.equal(dangling.deckProgress, null);
  // Map exists via the active deck alone.
  const { backup: viaActive } = buildBackup({ ...base, activeDeckId: 'A', deckProgress: null }, 'x');
  assert.deepEqual(viaActive.deckProgress, { A: progressIn });
  // The lang key never appears anywhere in the payload.
  assert.equal(JSON.stringify(b).includes(LANG_KEY), false);
  assert.equal(
    Object.values(DATA_STORAGE_KEYS).some((k) => (k as string) === LANG_KEY),
    false
  );
});

test('readDeckProgressMap: raw read, null when absent/corrupt/non-object', () => {
  const ok = createFakeStorage({
    initial: { [DATA_STORAGE_KEYS.deckProgress]: '{"A":{"topicStats":{}}}' },
  });
  assert.deepEqual(readDeckProgressMap(ok.storage), { A: { topicStats: {} } });
  const corrupt = createFakeStorage({ initial: { [DATA_STORAGE_KEYS.deckProgress]: '{broken' } });
  assert.equal(readDeckProgressMap(corrupt.storage), null);
  const nonObject = createFakeStorage({ initial: { [DATA_STORAGE_KEYS.deckProgress]: '"str"' } });
  assert.equal(readDeckProgressMap(nonObject.storage), null);
  const absent = createFakeStorage({});
  assert.equal(readDeckProgressMap(absent.storage), null);
});

// --- 4. v2 restore ---

test('buildBackup filters what restore would refuse: bad decks/questions/map entries', () => {
  const goodQ = validQuestion();
  const progressIn = { topicStats: {}, totalAnswered: 3 } as unknown as UserProgress;
  const { backup: b, dropped } = buildBackup({
    pool: { questions: [goodQ, { id: 'bad' } as unknown as PoolQuestion], sources: [] },
    progress: progressIn,
    savedDecks: [
      { id: 'A', name: 'Deck A', savedAt: 1, questions: [goodQ] },
      { id: 'B', name: 'Deck B', savedAt: 2, questions: [] }, // the loader would drop it
      {
        id: 'C',
        name: 'Deck C',
        savedAt: 3,
        questions: [{ nope: true } as unknown as PoolQuestion],
      },
    ],
    activeDeckId: 'B', // filtered out → dangling → null
    subjectCategories: [],
    mistakes: validStore([]),
    deckProgress: {
      A: { topicStats: {} } as unknown as UserProgress,
      C: { broken: true } as unknown as UserProgress, // no topicStats → filtered
    },
  });
  assert.deepEqual(b.pool?.questions, [goodQ]);
  assert.deepEqual(b.savedDecks?.map((d) => d.id), ['A']);
  assert.equal(b.activeDeckId, null);
  assert.deepEqual(Object.keys(b.deckProgress ?? {}).sort(), ['A']);
  // Reviewer 2026-12-24: silent filter drops are REPORTED, never hidden —
  // the export UI shows the total so an incomplete backup can't pass as
  // complete. Deck C's bad question counts in BOTH deckQuestions (filtered
  // out of it) and savedDecks (the deck itself is dropped) — honest, not
  // de-duped, per the BackupDropCounts doc.
  assert.deepEqual(dropped, {
    poolQuestions: 1, // { id: 'bad' }
    deckQuestions: 1, // deck C's { nope: true }
    savedDecks: 2, // B (empty) + C (empty after filtering)
    progressEntries: 1, // C's { broken: true }
  });
  // THE INVARIANT: the exported file passes restore validation — the app
  // never exports a file it would refuse to restore.
  assert.equal(parseBackup(JSON.stringify(b)).kind, 'v2');
});

test('buildBackup drops multi-answer questions mislabeled single-select (export can never violate its own predicate)', () => {
  const goodQ = validQuestion();
  const mislabeled = validQuestion({
    id: 'q-bad',
    correctIndices: [0, 1],
    isMultiSelect: false,
  });
  const progressIn = { topicStats: {}, totalAnswered: 1 } as unknown as UserProgress;
  const { backup: b, dropped } = buildBackup({
    pool: { questions: [goodQ, mislabeled], sources: [] },
    progress: progressIn,
    savedDecks: [],
    activeDeckId: null,
    subjectCategories: [],
    mistakes: validStore([]),
    deckProgress: null,
  });
  assert.deepEqual(b.pool?.questions, [goodQ]);
  assert.equal(dropped.poolQuestions, 1); // the mislabeled question is reported
  // THE INVARIANT again: the exported file passes restore validation.
  assert.equal(parseBackup(JSON.stringify(b)).kind, 'v2');
});

test('importBackup v2: round-trip writes all 7 keys, reloads once, marker+lang untouched', () => {
  const progressIn = { topicStats: {}, totalAnswered: 7 } as unknown as UserProgress;
  const oldA = {
    topicStats: { Old: { elo: 1200, answered: 0, correct: 0, lastAskedAt: 0 } },
  } as unknown as UserProgress;
  const storeIn = validStore([mistakeEntry('k-1')]);
  const decks = [
    { id: 'A', name: 'Deck A', savedAt: 100, questions: [validQuestion()] },
    { id: 'B', name: 'Deck B', savedAt: 200, questions: [validQuestion({ id: 'q-2' })] },
  ];
  const poolIn = { questions: [validQuestion({ id: 'q-rt' })], sources: [] };
  const { backup } = buildBackup(
    {
      pool: poolIn,
      progress: progressIn,
      savedDecks: decks,
      activeDeckId: 'A',
      subjectCategories: ['Cat X'],
      mistakes: storeIn,
      deckProgress: { A: oldA, B: oldA },
    },
    '2026-06-01T00:00:00.000Z'
  );

  const initial = sentinelStorage();
  const fake = createFakeStorage({ initial });
  let reloadCalls = 0;
  const outcome = importBackup({
    rawJson: JSON.stringify(backup),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {
      reloadCalls += 1;
    },
  });

  assert.equal(outcome.kind, 'restored');
  assert.equal(reloadCalls, 1);
  // Every one of the 7 keys written from the file (progress migrated).
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.pool)!), poolIn);
  assert.deepEqual(
    JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.progress)!),
    migrateUserProgress(progressIn)
  );
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.savedDecks)!), decks);
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.deckProgress)!), {
    A: progressIn,
    B: oldA,
  });
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.activeDeckId), 'A');
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.subjectCategories)!), ['Cat X']);
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.mistakes)!), storeIn);
  // Marker + lang are NOT part of the backup and stay untouched.
  assert.equal(fake.mem.get(SCHEMA_MARKER_KEY), '2');
  assert.equal(fake.mem.get(LANG_KEY), 'fr');
  // Ruling 1: the flag is NEVER cleared on success (page reloads instead).
  assert.equal(isRestoreBlocked(), true);
  setRestoreBlocked(false);
});

test('importBackup v2: explicit nulls REMOVE their keys (full replacement)', () => {
  const initial = sentinelStorage();
  const fake = createFakeStorage({ initial });
  const outcome = importBackup({
    rawJson: fullV2File({
      progress: null,
      savedDecks: null,
      deckProgress: null,
      activeDeckId: null,
      subjectCategories: null,
      mistakes: null,
    }),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcome.kind, 'restored');
  // Pool present → written; the six nulls → keys removed.
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.pool)!), {
    questions: [validQuestion()],
    sources: [],
  });
  for (const key of [
    DATA_STORAGE_KEYS.progress,
    DATA_STORAGE_KEYS.savedDecks,
    DATA_STORAGE_KEYS.deckProgress,
    DATA_STORAGE_KEYS.activeDeckId,
    DATA_STORAGE_KEYS.subjectCategories,
    DATA_STORAGE_KEYS.mistakes,
  ]) {
    assert.equal(fake.mem.has(key), false, `expected ${key} removed`);
  }
  setRestoreBlocked(false);
});

test('importBackup v2: dangling activeDeckId resolves to null (key removed)', () => {
  const fake = createFakeStorage({ initial: sentinelStorage() });
  const outcome = importBackup({
    rawJson: fullV2File({
      activeDeckId: 'ZZ',
      savedDecks: [{ id: 'A', name: 'A', savedAt: 1, questions: [validQuestion()] }],
    }),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcome.kind, 'restored');
  assert.equal(fake.mem.has(DATA_STORAGE_KEYS.activeDeckId), false);
  setRestoreBlocked(false);
});

// --- 5. v1 / bare legacy parity ---

test('importBackup v1: progress synced vs CURRENT pool, deck map overlaid, mistakes merged, rest untouched', () => {
  const v1Progress = {
    topicStats: { Algorithms: { elo: 1300, answered: 4, correct: 2, lastAskedAt: 5 } },
    answerHistory: [histEntry],
  };
  const existing = validStore([mistakeEntry('k-existing')]);
  const origB = { topicStats: { B: { elo: 1100, answered: 1, correct: 1, lastAskedAt: 1 } } };
  const initial: Record<string, string> = {
    [DATA_STORAGE_KEYS.pool]: 'KEEP-POOL',
    [DATA_STORAGE_KEYS.progress]: 'OLD-PROG',
    [DATA_STORAGE_KEYS.savedDecks]: 'KEEP-DECKS',
    [DATA_STORAGE_KEYS.deckProgress]: JSON.stringify({ A: { topicStats: {} }, B: origB }),
    [DATA_STORAGE_KEYS.activeDeckId]: 'A',
    [DATA_STORAGE_KEYS.subjectCategories]: 'KEEP-CATS',
    [DATA_STORAGE_KEYS.mistakes]: JSON.stringify(existing),
    [SCHEMA_MARKER_KEY]: '2',
    [LANG_KEY]: 'fr',
  };
  const fake = createFakeStorage({ initial });
  let reloadCalls = 0;
  const outcome = importBackup({
    rawJson: JSON.stringify({
      app: 'elo-drill',
      version: 1,
      exportedAt: '2026-01-02T03:04:05.000Z',
      progress: v1Progress,
      mistakes: { version: 1, entries: [mistakeEntry('k-imported', { lastMissedAtMs: 2000 })] },
    }),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {
      reloadCalls += 1;
    },
  });
  assert.equal(outcome.kind, 'restored');
  assert.equal(reloadCalls, 1);

  // Legacy parity: synced against the CURRENT (empty) pool — topicStats pruned.
  const expectedSynced = syncProgressWithPool(migrateUserProgress(v1Progress), []);
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.progress)!), expectedSynced);
  // Fixture sanity: sync actually pruned (otherwise the assertion above is vacuous).
  const unsynced = migrateUserProgress(v1Progress);
  assert.ok(Object.keys(unsynced.topicStats).length > 0);
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.progress)!).topicStats, {});

  // Dual write: the active deck's map entry replaced, other entries untouched.
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.deckProgress)!), {
    A: expectedSynced,
    B: origB,
  });

  // Notebook MERGE (never replace): both entries present.
  const mergedKeys = JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.mistakes)!)
    .entries.map((e: { questionKey: string }) => e.questionKey)
    .sort();
  assert.deepEqual(mergedKeys, ['k-existing', 'k-imported']);

  // Everything else untouched.
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.pool), 'KEEP-POOL');
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.savedDecks), 'KEEP-DECKS');
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.subjectCategories), 'KEEP-CATS');
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.activeDeckId), 'A');
  assert.equal(fake.mem.get(SCHEMA_MARKER_KEY), '2');
  assert.equal(fake.mem.get(LANG_KEY), 'fr');
  setRestoreBlocked(false);
});

test('importBackup v1 without mistakes: seeds from PRE-SYNC answerHistory, then merges', () => {
  const v1Progress = {
    topicStats: {},
    answerHistory: [histEntry],
  };
  const existing = validStore([mistakeEntry('k-existing')]);
  const fake = createFakeStorage({
    initial: {
      [DATA_STORAGE_KEYS.mistakes]: JSON.stringify(existing),
      [DATA_STORAGE_KEYS.activeDeckId]: '',
      [SCHEMA_MARKER_KEY]: '2',
    },
  });
  const outcome = importBackup({
    rawJson: JSON.stringify({ version: 1, progress: v1Progress }),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcome.kind, 'restored');
  // The seed entry comes from the PRE-SYNC history (post-sync it would be
  // pruned to [] by the empty pool, and the seed would be empty).
  const seedKey = questionKey('What is 2+2?', ['3', '4', '5', '6'], undefined);
  const keys = JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.mistakes)!)
    .entries.map((e: { questionKey: string }) => e.questionKey)
    .sort();
  assert.deepEqual(keys, [seedKey, 'k-existing'].sort());
  // Cross-check against the module's own seed+merge for the same inputs.
  const migrated = migrateUserProgress(v1Progress);
  const expected = mergeStores(existing, buildSeedStore([migrated.answerHistory]));
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.mistakes)!), expected);
  setRestoreBlocked(false);
});

test('importBackup bare progress: same write path as v1 (progress replaced, rest untouched)', () => {
  const existing = validStore([mistakeEntry('k-existing')]);
  const origB = { topicStats: { B: { elo: 1100, answered: 1, correct: 1, lastAskedAt: 1 } } };
  const fake = createFakeStorage({
    initial: {
      [DATA_STORAGE_KEYS.pool]: 'KEEP-POOL',
      [DATA_STORAGE_KEYS.progress]: 'OLD-PROG',
      [DATA_STORAGE_KEYS.deckProgress]: JSON.stringify({ A: { topicStats: {} }, B: origB }),
      [DATA_STORAGE_KEYS.activeDeckId]: 'A',
      [DATA_STORAGE_KEYS.mistakes]: JSON.stringify(existing),
      [SCHEMA_MARKER_KEY]: '2',
    },
  });
  let reloadCalls = 0;
  const outcome = importBackup({
    rawJson: JSON.stringify({
      topicStats: { T: { elo: 1200, answered: 1, correct: 1, lastAskedAt: 2 } },
    }),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {
      reloadCalls += 1;
    },
  });
  assert.equal(outcome.kind, 'restored');
  assert.equal(reloadCalls, 1);
  const written = JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.progress)!);
  assert.deepEqual(written.topicStats, {}); // synced vs empty pool
  // No mistakes field → seed from (empty) migrated history → merge keeps existing.
  assert.deepEqual(
    JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.mistakes)!).entries.map(
      (e: { questionKey: string }) => e.questionKey
    ),
    ['k-existing']
  );
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.pool), 'KEEP-POOL');
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.activeDeckId), 'A');
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.deckProgress)!), {
    A: written,
    B: origB,
  });
  setRestoreBlocked(false);
});

// --- 6. Quota failures at every write position (ruling 5) ---

test('snapshot read failure aborts BEFORE any write; flag never set; no reload', () => {
  const initial = sentinelStorage();
  const fake = createFakeStorage({ initial });
  let gets = 0;
  let writes = 0;
  const storage: RestoreStorage = {
    getItem: (k) => {
      gets += 1;
      if (gets === 3) throw new Error('read denied'); // fails mid-snapshot
      return fake.storage.getItem(k);
    },
    setItem: (k, v) => {
      writes += 1;
      fake.storage.setItem(k, v);
    },
    removeItem: (k) => {
      writes += 1;
      fake.storage.removeItem(k);
    },
  };
  let reloadCalls = 0;
  const outcome = importBackup({
    rawJson: fullV2File(),
    storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {
      reloadCalls += 1;
    },
  });
  assert.equal(outcome.kind, 'aborted');
  assert.equal(writes, 0);
  assert.equal(reloadCalls, 0);
  // The flag was NEVER set: aborting happens before setRestoreBlocked(true).
  assert.equal(isRestoreBlocked(), false);
  // Storage is byte-identical to the initial state.
  assert.deepEqual(Object.fromEntries(fake.mem), initial);
});

test('schema marker is ALWAYS the last write, never size-sorted; null marker never written', () => {
  const initial = sentinelStorage();
  // Huge pre-existing marker: a naive size sort would place it FIRST
  // (most negative delta). The ruling requires it LAST.
  initial[SCHEMA_MARKER_KEY] = 'X'.repeat(1000);
  const fake = createFakeStorage({ initial });
  const log: Array<{ op: 'set' | 'remove'; key: string }> = [];
  const recording: RestoreStorage = {
    getItem: (k) => fake.storage.getItem(k),
    setItem: (k, v) => {
      log.push({ op: 'set', key: k });
      fake.storage.setItem(k, v);
    },
    removeItem: (k) => {
      log.push({ op: 'remove', key: k });
      fake.storage.removeItem(k);
    },
  };
  const entries: RestoreEntry[] = [
    { key: DATA_STORAGE_KEYS.pool, value: JSON.stringify({ questions: [], sources: [] }) },
    { key: DATA_STORAGE_KEYS.progress, value: '{"topicStats":{}}' },
    { key: DATA_STORAGE_KEYS.savedDecks, value: '[]' },
    { key: DATA_STORAGE_KEYS.deckProgress, value: '{}' },
    { key: DATA_STORAGE_KEYS.subjectCategories, value: '[]' },
    { key: DATA_STORAGE_KEYS.mistakes, value: '{"version":1,"entries":[]}' },
    { key: DATA_STORAGE_KEYS.activeDeckId, value: 'A' },
    { key: SCHEMA_MARKER_KEY, value: '2' },
  ];
  const outcome = restoreSnapshot(recording, entries, { reload: () => {} });
  assert.equal(outcome.ok, true);
  // Crash marker (2026-12-25): 1 set BEFORE the plan + 1 remove (settle, full
  // 7-key restore) AFTER it, then the plan itself: 1 remove (activeDeckId)
  // + 6 data writes + 1 activeDeckId write + schema marker = 11 mutations.
  assert.equal(log.length, 11);
  assert.equal(log[0].op, 'set');
  assert.equal(log[0].key, RESTORE_MARKER_KEY);
  // The SCHEMA marker is still the LAST write OF THE PLAN — the crash-marker
  // settle (a removal, not a plan write) comes after it.
  assert.equal(log[log.length - 2].key, SCHEMA_MARKER_KEY);
  assert.equal(log[log.length - 2].op, 'set');
  assert.equal(log[log.length - 1].op, 'remove');
  assert.equal(log[log.length - 1].key, RESTORE_MARKER_KEY);
  assert.equal(fake.mem.get(SCHEMA_MARKER_KEY), '2');
  // A FULL 7-key restore clears the crash marker on success.
  assert.equal(fake.mem.has(RESTORE_MARKER_KEY), false);
  setRestoreBlocked(false);

  // A null marker (remove) is deliberately NEVER written by a restore.
  const fake2 = createFakeStorage({ initial: sentinelStorage() });
  const log2: Array<{ op: 'set' | 'remove'; key: string }> = [];
  const recording2: RestoreStorage = {
    getItem: (k) => fake2.storage.getItem(k),
    setItem: (k, v) => {
      log2.push({ op: 'set', key: k });
      fake2.storage.setItem(k, v);
    },
    removeItem: (k) => {
      log2.push({ op: 'remove', key: k });
      fake2.storage.removeItem(k);
    },
  };
  const outcome2 = restoreSnapshot(
    recording2,
    [
      { key: DATA_STORAGE_KEYS.pool, value: '{"questions":[],"sources":[]}' },
      { key: SCHEMA_MARKER_KEY, value: null },
    ],
    { reload: () => {} }
  );
  assert.equal(outcome2.ok, true);
  assert.equal(
    log2.some((m) => m.key === SCHEMA_MARKER_KEY),
    false
  );
  setRestoreBlocked(false);
});

test('readDeckProgressMap: getItem errors PROPAGATE (export must abort, not null out a valid map)', () => {
  const throwing: RestoreStorage = {
    getItem: () => {
      throw new Error('read denied');
    },
    setItem: () => {},
    removeItem: () => {},
  };
  assert.throws(() => readDeckProgressMap(throwing), /read denied/);
});

test('quota failure at EVERY write position rolls back to the exact raw strings', () => {
  const initial = sentinelStorage();
  const raw = fullV2File();
  // Plan = 9 mutations (crash marker 2026-12-25): marker write, remove
  // activeDeckId, 6 others (size-ordered), write activeDeckId.
  for (let p = 1; p <= 9; p += 1) {
    const fake = createFakeStorage({ initial, failIf: (n) => n === p });
    let reloadCalls = 0;
    const outcome = importBackup({
      rawJson: raw,
      storage: fake.storage,
      currentPool: [],
      currentMistakes: null,
      reload: () => {
        reloadCalls += 1;
      },
    });
    if (p === 1) {
      // Crash-marker write fails BEFORE anything destructive: abort with the
      // storage byte-identical, flag never set, no reload, no rollback.
      assert.equal(outcome.kind, 'aborted', `position ${p}`);
      assert.deepEqual(Object.fromEntries(fake.mem), initial, `position ${p}`);
      assert.equal(isRestoreBlocked(), false, `position ${p}`);
      assert.equal(reloadCalls, 0, `position ${p}`);
      continue;
    }
    assert.equal(outcome.kind, 'rolled_back', `position ${p}`);
    if (outcome.kind === 'rolled_back') {
      assert.equal(typeof outcome.error, 'string');
    }
    // Exact raw-string restoration of every snapshotted key (the crash marker
    // is settled back to its previous value — absent here — by the rollback).
    assert.deepEqual(Object.fromEntries(fake.mem), initial, `position ${p}`);
    // Ruling: successful rollback CLEARS the flag; no reload on failure.
    assert.equal(isRestoreBlocked(), false, `position ${p}`);
    assert.equal(reloadCalls, 0, `position ${p}`);
  }
});

test('rollback read failure on an originally-absent key leads to the rescue path (flag kept)', () => {
  const initial = sentinelStorage();
  delete initial[DATA_STORAGE_KEYS.activeDeckId]; // originally absent → snapshot null
  const mem = new Map<string, string>(Object.entries(initial));
  const activeKey = DATA_STORAGE_KEYS.activeDeckId;
  let writes = 0;
  let phase: 'write' | 'rollback' = 'write';
  const storage: RestoreStorage = {
    getItem: (k) => {
      // During rollback, reads of the absent key throw. Before the fix,
      // safeGetItem swallowed it: null === null → the step was skipped and
      // the rollback "succeeded" while new data stayed behind.
      if (phase === 'rollback' && k === activeKey) throw new Error('read denied mid-rollback');
      return mem.has(k) ? (mem.get(k) as string) : null;
    },
    setItem: (k, v) => {
      writes += 1;
      if (writes === 3) {
        phase = 'rollback';
        throw new Error('QuotaExceededError');
      }
      mem.set(k, v);
    },
    removeItem: (k) => {
      writes += 1;
      if (writes === 3) {
        phase = 'rollback';
        throw new Error('QuotaExceededError');
      }
      mem.delete(k);
    },
  };
  let reloadCalls = 0;
  const outcome = importBackup({
    rawJson: fullV2File(),
    storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {
      reloadCalls += 1;
    },
  });
  assert.equal(outcome.kind, 'rollback_failed');
  assert.equal(isRestoreBlocked(), true); // flag kept: mixed state, no autosave
  assert.equal(reloadCalls, 0);
  if (outcome.kind === 'rollback_failed') {
    // Rescue = pre-restore raws: 6 present data keys + marker, and the
    // originally-absent activeDeckId captured as null.
    const { [LANG_KEY]: _lang, ...rest } = initial;
    assert.deepEqual(outcome.rescue, { ...rest, [activeKey]: null });
  }
  setRestoreBlocked(false);
});

test('failed rollback returns the pre-restore rescue snapshot and KEEPS the flag set', () => {
  const initial = sentinelStorage();
  // With the crash marker (2026-12-25) the sequence is: mutation 1 (marker
  // write) + mutation 2 (remove activeDeckId) succeed; mutation 3 (a data
  // write) throws; the rollback's own first mutation (4) throws too.
  const fake = createFakeStorage({ initial, failIf: (n) => n === 3 || n === 4 });
  let reloadCalls = 0;
  const outcome = importBackup({
    rawJson: fullV2File(),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {
      reloadCalls += 1;
    },
  });
  assert.equal(outcome.kind, 'rollback_failed');
  if (outcome.kind === 'rollback_failed') {
    // Rescue snapshot = every snapshotted key at its PRE-restore raw value
    // (7 data keys + marker; lang is not a data key and never snapshotted).
    const { [LANG_KEY]: _lang, ...expectedRescue } = initial;
    assert.deepEqual(outcome.rescue, expectedRescue);
  }
  assert.equal(isRestoreBlocked(), true);
  assert.equal(reloadCalls, 0);
  setRestoreBlocked(false);
});

// --- 7. Restore flag lifecycle (rulings 1 + 2) ---

test('successful restore keeps the flag set; autosaves are no-ops until reload', () => {
  const fake = createFakeStorage({ initial: sentinelStorage() });
  const outcome = importBackup({
    rawJson: fullV2File(),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcome.kind, 'restored');
  assert.equal(isRestoreBlocked(), true);

  const restoredProgressRaw = fake.mem.get(DATA_STORAGE_KEYS.progress)!;
  const restoredMistakesRaw = fake.mem.get(DATA_STORAGE_KEYS.mistakes)!;
  withFakeWindow(fake.storage, () => {
    // Every saver/remover React effects call during the pre-reload window.
    assert.deepEqual(savePersistedProgress({ topicStats: { X: {} } } as unknown as UserProgress), {
      ok: false,
    });
    assert.equal(saveMistakes(validStore([mistakeEntry('k-late')])), false);
    assert.deepEqual(saveSavedDecks([{ id: 'Z', name: 'Z', savedAt: 1, questions: [] }]), {
      ok: false,
    });
    saveActiveDeckId('ZZ');
    assert.deepEqual(saveDeckProgress('A', { topicStats: {} } as unknown as UserProgress), {
      ok: false,
    });
    saveSubjectCategories(['NEW']);
    assert.deepEqual(savePersistedPool({ questions: [], sources: [] }), { ok: false });
    clearPersistedPool();
    clearPersistedProgress();
    deleteDeckProgress('A');
  });
  // Nothing was overwritten: restored raw strings still in place.
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.progress), restoredProgressRaw);
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.mistakes), restoredMistakesRaw);
  assert.equal(fake.mem.get(DATA_STORAGE_KEYS.activeDeckId), 'A');
  assert.deepEqual(JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.subjectCategories)!), ['C']);
  setRestoreBlocked(false);
});

test('every saver/remover is a no-op while the flag is set (and works again after)', () => {
  const fake = createFakeStorage({});
  withFakeWindow(fake.storage, () => {
    setRestoreBlocked(true);
    assert.deepEqual(savePersistedPool({ questions: [], sources: [] }), { ok: false });
    assert.deepEqual(savePersistedProgress({ topicStats: {} } as unknown as UserProgress), {
      ok: false,
    });
    assert.deepEqual(saveSavedDecks([]), { ok: false });
    saveActiveDeckId('A');
    assert.deepEqual(saveDeckProgress('A', { topicStats: {} } as unknown as UserProgress), {
      ok: false,
    });
    saveSubjectCategories(['x']);
    assert.equal(saveMistakes(validStore([])), false);
    clearPersistedPool();
    clearPersistedProgress();
    deleteDeckProgress('A');
    // Blocked savers return ok:false WITHOUT an error string (no false quota toast).
    const res = savePersistedProgress({ topicStats: {} } as unknown as UserProgress);
    assert.equal(res.error, undefined);
    assert.equal(fake.mem.size, 0, 'no key may be written while blocked');
    setRestoreBlocked(false);
    // Mechanism is reversible: saves work again after the flag clears.
    assert.deepEqual(savePersistedPool({ questions: [], sources: [] }), { ok: true });
    assert.equal(fake.mem.size, 1);
  });
});

// --- 8. Startup corruption capture (ruling 4) ---

test('captureCorruptStorage captures corrupt raws before startup overwrites; add-only', () => {
  const corruptMap: Record<string, string> = {
    [DATA_STORAGE_KEYS.pool]: '{"questions":"nope"}',
    [DATA_STORAGE_KEYS.progress]: '[1,2,3]',
    [DATA_STORAGE_KEYS.savedDecks]: '{"a":1}',
    [DATA_STORAGE_KEYS.deckProgress]: '"str"',
    [DATA_STORAGE_KEYS.subjectCategories]: '5',
    [DATA_STORAGE_KEYS.mistakes]: '{broken json',
    [DATA_STORAGE_KEYS.activeDeckId]: 'deck_A', // plain string: never "corrupt"
    [LANG_KEY]: 'fr', // not a data key: never captured
  };
  const fake = createFakeStorage({ initial: corruptMap });
  captureCorruptStorage(fake.storage);

  // Simulate the startup loaders swallowing the corrupt values (auto-seed /
  // reseed / mount-effect overwrite would erase the evidence by export time).
  withFakeWindow(fake.storage, () => {
    const poolAfter = loadPersistedPool();
    assert.ok(Array.isArray(poolAfter.questions));
    assert.equal(loadMistakes(), null);
  });

  const ev = getCorruptStorageEvidence();
  for (const [key, raw] of Object.entries(corruptMap)) {
    if (key === DATA_STORAGE_KEYS.activeDeckId || key === LANG_KEY) {
      assert.equal(ev.has(key), false, `${key} must not be captured`);
      continue;
    }
    assert.equal(ev.get(key), raw, `${key} evidence`);
  }

  // A second (StrictMode) run against CLEAN storage never clears or replaces
  // the first evidence.
  const clean = createFakeStorage({});
  captureCorruptStorage(clean.storage);
  assert.equal(getCorruptStorageEvidence().get(DATA_STORAGE_KEYS.pool), corruptMap[DATA_STORAGE_KEYS.pool]);

  // The rescue file carries the captured raws and is marked as rescue-only.
  const rescue = JSON.parse(buildRescueFile('2026-12-24T00:00:00.000Z'));
  assert.equal(rescue.kind, 'corrupt-storage-rescue');
  assert.equal(rescue.captured[DATA_STORAGE_KEYS.mistakes], corruptMap[DATA_STORAGE_KEYS.mistakes]);
});

test('isCorruptRaw progress/deckProgress strictness: loader-discard parity (reviewer 2026-12-24)', () => {
  const P = DATA_STORAGE_KEYS.progress;
  const D = DATA_STORAGE_KEYS.deckProgress;

  // CLEAN progress stays clean: plain-object topicStats.
  assert.equal(isCorruptRaw(P, '{"topicStats":{},"totalAnswered":1}'), false);
  assert.equal(isCorruptRaw(P, '{"topicStats":{"t1":{"reps":2}},"totalAnswered":5}'), false);

  // topicStats:null — loaders DISCARD it (!topicStats), old presence-check
  // rule saw the key and captured nothing → silent loss. Capture it.
  assert.equal(isCorruptRaw(P, '{"topicStats":null,"totalAnswered":3}'), true);

  // Truthy-but-malformed topicStats — loaders KEEP it, migrateTopicStats
  // silently reduces it to empty stats. Capture so the rescue file has the
  // evidence (capture MORE than the loaders discard is the safe direction).
  assert.equal(isCorruptRaw(P, '{"topicStats":[],"totalAnswered":3}'), true);
  assert.equal(isCorruptRaw(P, '{"topicStats":"abc","totalAnswered":3}'), true);
  assert.equal(isCorruptRaw(P, '[]'), true); // not progress-like at all
  assert.equal(isCorruptRaw(P, '5'), true);

  // deckProgress: every entry must be progress-like; ONE malformed entry
  // means that deck's stats are silently lost at load → capture the raw.
  const cleanEntry = '{"topicStats":{},"totalAnswered":1}';
  assert.equal(isCorruptRaw(D, `{"A":${cleanEntry},"B":${cleanEntry}}`), false);
  assert.equal(isCorruptRaw(D, `{"A":${cleanEntry},"B":{"broken":true}}`), true);
  assert.equal(isCorruptRaw(D, `{"A":{"topicStats":null}}`), true);
  assert.equal(isCorruptRaw(D, '"str"'), true); // non-object (already covered)
  assert.equal(isCorruptRaw(D, '{}'), false); // empty map is valid

  // Unchanged rules keep their behavior: plain strings and unknown keys are
  // never "corrupt"; unparseable JSON always is.
  assert.equal(isCorruptRaw(DATA_STORAGE_KEYS.activeDeckId, 'deck_A'), false);
  // Unknown (non-data) keys fall through the switch → never corrupt. NOTE:
  // the content must be valid JSON — unparseable raws are corrupt for ANY
  // key via the early parse-failure return (that is why the lang test in
  // the capture test above never reaches this path with its bare 'fr').
  assert.equal(isCorruptRaw('elo_drill_lang_v1', '"fr"'), false);
  assert.equal(isCorruptRaw(P, '{broken json'), true);
  // Saved decks / subject categories keep the array rule.
  assert.equal(isCorruptRaw(DATA_STORAGE_KEYS.savedDecks, '[]'), false);
  assert.equal(isCorruptRaw(DATA_STORAGE_KEYS.savedDecks, '{}'), true);
  assert.equal(isCorruptRaw(DATA_STORAGE_KEYS.subjectCategories, '[]'), false);
});

// --- 9. Schema marker (ruling 3) ---

test('stampSchemaVersion: stamps when absent, never lowers, survives throwing storage', () => {
  const absent = createFakeStorage({});
  stampSchemaVersion(absent.storage);
  assert.equal(absent.mem.get(SCHEMA_MARKER_KEY), '2');

  const current = createFakeStorage({ initial: { [SCHEMA_MARKER_KEY]: '2' } });
  stampSchemaVersion(current.storage);
  assert.equal(current.mem.get(SCHEMA_MARKER_KEY), '2');

  const higher = createFakeStorage({ initial: { [SCHEMA_MARKER_KEY]: '5' } });
  stampSchemaVersion(higher.storage);
  assert.equal(higher.mem.get(SCHEMA_MARKER_KEY), '5'); // never lowered

  const garbage = createFakeStorage({ initial: { [SCHEMA_MARKER_KEY]: 'garbage' } });
  stampSchemaVersion(garbage.storage);
  assert.equal(garbage.mem.get(SCHEMA_MARKER_KEY), '2'); // malformed → restamped

  const throwing: RestoreStorage = {
    getItem: () => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
    removeItem: () => {},
  };
  stampSchemaVersion(throwing); // must not throw (startup safety)
});

// --- 10. Rescue file builders ---

test('buildRollbackRescueFile embeds the captured raw strings incl. nulls', () => {
  const rescue = JSON.parse(
    buildRollbackRescueFile(
      {
        [DATA_STORAGE_KEYS.pool]: 'RAW-POOL',
        [SCHEMA_MARKER_KEY]: null,
      },
      '2026-12-24T00:00:00.000Z'
    )
  );
  assert.equal(rescue.kind, 'restore-rollback-rescue');
  assert.equal(rescue.captured[DATA_STORAGE_KEYS.pool], 'RAW-POOL');
  assert.equal(rescue.captured[SCHEMA_MARKER_KEY], null);
});

// --- 11. Export self-check + drop-count confirmations (reviewer 2026-12-24 follow-up) ---

test('selfCheckBackupJson: v2 file passes, malformed rejects, parser throw is isolated', () => {
  assert.equal(selfCheckBackupJson(fullV2File()), true);
  assert.equal(selfCheckBackupJson('{not json at all'), false);
  // parseBackup is documented no-throw, so the injectable seam is the only
  // way to reach the catch: ANY throw degrades to false (the UI warns via
  // backupSelfCheckWarn and the file still downloads) instead of propagating
  // to the export's outer catch, which would report export failure and SKIP
  // the download.
  assert.equal(
    selfCheckBackupJson(fullV2File(), () => {
      throw new Error('boom');
    }),
    false
  );
});

test('buildBackup: invalid active-deck entry is counted, active progress survives at top level', () => {
  // Reviewer 2026-12-24 confirmation: the drop counter OVER-reports for the
  // active deck (its invalid stored entry is counted, then the valid
  // in-memory progress overlays it) — conservative, never under-reports —
  // and top-level progress is never silently lost, even when activeDeckId
  // normalizes to null. mistakes/subjectCategories pass through UNFILTERED,
  // so they need no counters today.
  const badActive = { topicStats: [] } as unknown as UserProgress; // truthy-malformed
  const progressIn = { topicStats: {}, totalAnswered: 5 } as unknown as UserProgress;
  const { backup, dropped } = buildBackup(
    {
      pool: { questions: [], sources: [] },
      progress: progressIn,
      savedDecks: [], // active deck missing from the library → dangling
      activeDeckId: 'gone',
      subjectCategories: ['Kept'], // never filtered
      mistakes: validStore([mistakeEntry('k-1')]), // never filtered
      deckProgress: {
        gone: badActive,
        other: { topicStats: {} } as unknown as UserProgress,
      },
    },
    'x'
  );
  assert.equal(dropped.progressEntries, 1); // the invalid 'gone' entry IS counted
  assert.equal(backup.activeDeckId, null); // dangling → null
  assert.deepEqual(backup.deckProgress, { other: { topicStats: {} } });
  assert.deepEqual(backup.progress, progressIn); // top-level progress survives
  assert.equal(backup.subjectCategories?.length, 1);
  assert.equal(backup.mistakes?.entries.length, 1);
});
// --- 12. Crash marker: interrupted restores (ruling 2026-12-25) ---

test('RESTORE_MARKER_KEY is a dedicated ephemeral key outside the backup allowlist', () => {
  assert.equal(RESTORE_MARKER_KEY, 'elo_drill_restore_marker_v1');
  assert.notEqual(RESTORE_MARKER_KEY, SCHEMA_MARKER_KEY);
  assert.equal(
    (Object.values(DATA_STORAGE_KEYS) as string[]).includes(RESTORE_MARKER_KEY),
    false,
    'the marker must NEVER join the 7-key backup allowlist'
  );
  const { backup } = buildBackup(
    {
      pool: { questions: [], sources: [] },
      progress: { topicStats: {} } as unknown as UserProgress,
      savedDecks: [],
      activeDeckId: null,
      subjectCategories: [],
      mistakes: validStore([]),
      deckProgress: {},
    },
    '2026-12-25T00:00:00.000Z'
  );
  assert.equal(
    JSON.stringify(backup).includes(RESTORE_MARKER_KEY),
    false,
    'the marker never appears in backup payloads'
  );
});

test('checkInterruptedRestore: presence is the signal; malformed still counts; unreadable is null', () => {
  const absent = createFakeStorage({});
  assert.equal(checkInterruptedRestore(absent.storage), null);

  const iso = '2026-12-25T12:00:00.000Z';
  const present = createFakeStorage({ initial: { [RESTORE_MARKER_KEY]: iso } });
  assert.deepEqual(checkInterruptedRestore(present.storage), {
    startedAt: iso,
    raw: iso,
  });

  // Ruling change 3: ANY marker value counts as an interruption, even a
  // torn or unparseable one — startedAt degrades to null, detection stays.
  const malformed = createFakeStorage({ initial: { [RESTORE_MARKER_KEY]: 'garbage' } });
  assert.deepEqual(checkInterruptedRestore(malformed.storage), {
    startedAt: null,
    raw: 'garbage',
  });

  const throwing: RestoreStorage = {
    getItem: () => {
      throw new Error('read denied');
    },
    setItem: () => {},
    removeItem: () => {},
  };
  assert.equal(checkInterruptedRestore(throwing), null, 'unreadable must never break startup');
});

test('simulated crash at EVERY write step: each mid-restore storage copy is detected at startup', () => {
  const initial = sentinelStorage();
  const fake = createFakeStorage({ initial });
  const copies: Array<Map<string, string>> = [];
  const recording: RestoreStorage = {
    getItem: (k) => fake.storage.getItem(k),
    setItem: (k, v) => {
      fake.storage.setItem(k, v);
      copies.push(new Map(fake.mem));
    },
    removeItem: (k) => {
      fake.storage.removeItem(k);
      copies.push(new Map(fake.mem));
    },
  };
  const outcome = importBackup({
    rawJson: fullV2File(),
    storage: recording,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcome.kind, 'restored');
  setRestoreBlocked(false);

  // Mutations: 1 marker write, 2-9 the write plan, 10 the settle removal.
  assert.equal(copies.length, 10);
  // A process death at ANY write step 1..9 leaves the marker behind → the
  // next startup detects an interrupted restore in EVERY such copy.
  for (let i = 0; i < 9; i += 1) {
    const copy = copies[i];
    const backed: RestoreStorage = {
      getItem: (k) => (copy.has(k) ? (copy.get(k) as string) : null),
      setItem: () => {},
      removeItem: () => {},
    };
    assert.ok(
      checkInterruptedRestore(backed) !== null,
      `crash after mutation ${i + 1} must be detected`
    );
  }
  // The final copy (after the settle removal) is a COMPLETED restore: clean.
  const finalCopy = copies[9];
  const finalBacked: RestoreStorage = {
    getItem: (k) => (finalCopy.has(k) ? (finalCopy.get(k) as string) : null),
    setItem: () => {},
    removeItem: () => {},
  };
  assert.equal(checkInterruptedRestore(finalBacked), null);
});

test('a failed marker write aborts BEFORE the flag and any destructive write', () => {
  const initial = sentinelStorage();
  // Mutation 1 IS the marker write → throwing there must abort untouched.
  const fake = createFakeStorage({ initial, failIf: (n) => n === 1 });
  let reloadCalls = 0;
  const outcome = importBackup({
    rawJson: fullV2File(),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {
      reloadCalls += 1;
    },
  });
  assert.equal(outcome.kind, 'aborted');
  assert.deepEqual(Object.fromEntries(fake.mem), initial, 'storage byte-identical');
  assert.equal(isRestoreBlocked(), false, 'flag never set');
  assert.equal(reloadCalls, 0);
});

test('an earlier marker survives a rollback and a partial (v1) import; a full v2 restore clears it', () => {
  const earlier = '2026-12-24T08:00:00.000Z';
  const withEarlier = (): Record<string, string> => ({
    ...sentinelStorage(),
    [RESTORE_MARKER_KEY]: earlier,
  });

  // (a) Rollback: the marker settles back to its PREVIOUS value (change 1 —
  // storage is back in the earlier mixed state, so it must NOT be cleared).
  const rb = createFakeStorage({ initial: withEarlier(), failIf: (n) => n === 3 });
  const rbOutcome = importBackup({
    rawJson: fullV2File(),
    storage: rb.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(rbOutcome.kind, 'rolled_back');
  assert.equal(rb.mem.get(RESTORE_MARKER_KEY), earlier, 'earlier marker survives rollback');
  assert.equal(isRestoreBlocked(), false);

  // (b) Bare v1 import: only 3 keys written → cannot vouch for the storage →
  // an earlier marker is restored, never cleared.
  const v1 = createFakeStorage({ initial: withEarlier() });
  const v1Outcome = importBackup({
    rawJson: JSON.stringify({ topicStats: {}, totalAnswered: 1 }),
    storage: v1.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(v1Outcome.kind, 'restored');
  assert.equal(v1.mem.get(RESTORE_MARKER_KEY), earlier, 'earlier marker survives a v1 import');
  setRestoreBlocked(false);

  // (c) Full v2 restore: coversAll → the marker is cleared on success.
  const full = createFakeStorage({ initial: withEarlier() });
  const fullOutcome = importBackup({
    rawJson: fullV2File(),
    storage: full.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(fullOutcome.kind, 'restored');
  assert.equal(full.mem.has(RESTORE_MARKER_KEY), false, 'full restore clears the marker');
  setRestoreBlocked(false);
});

test('a failed marker removal never blocks the reload (success) nor the rolledBack result', () => {
  // Success path: mutation 10 IS the settle removal → throwing there must be
  // swallowed: reload still runs, outcome stays restored (worst case: one
  // extra warning at the next startup).
  const ok = createFakeStorage({ initial: sentinelStorage(), failIf: (n) => n === 10 });
  let reloadCalls = 0;
  const okOutcome = importBackup({
    rawJson: fullV2File(),
    storage: ok.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {
      reloadCalls += 1;
    },
  });
  assert.equal(okOutcome.kind, 'restored');
  assert.equal(reloadCalls, 1, 'a failed marker removal never blocks the reload');
  assert.equal(ok.mem.has(RESTORE_MARKER_KEY), true, 'the removal failed → marker lingers');
  assert.equal(isRestoreBlocked(), true); // success never clears the flag
  setRestoreBlocked(false);

  // Rollback path: plan fails at mutation 2 (the activeDeckId removal); the
  // rollback plan is then EMPTY (only the marker changed) and its settle
  // removal (mutation 3) throws → still rolledBack: true, flag cleared.
  const rb = createFakeStorage({ initial: sentinelStorage(), failIf: (n) => n === 2 || n === 3 });
  const rbOutcome = importBackup({
    rawJson: fullV2File(),
    storage: rb.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(rbOutcome.kind, 'rolled_back');
  assert.equal(isRestoreBlocked(), false);
  assert.equal(rb.mem.has(RESTORE_MARKER_KEY), true, 'failed settle removal → marker lingers');
});

test('interrupted-restore capture: first-wins, keeps STARTUP raws, rescue shape, ack removes ONLY the marker', () => {
  const iso = '2026-12-25T09:30:00.000Z';
  // Explicit annotation: object spread drops the Record index signature.
  const initial: Record<string, string> = { ...sentinelStorage(), [RESTORE_MARKER_KEY]: iso };
  const fake = createFakeStorage({ initial });
  const cap = captureInterruptedRestore(fake.storage);
  assert.ok(cap, 'marker present → captured');
  assert.equal(cap?.startedAt, iso);
  // All 7 data keys captured as raw startup strings; no marker inside.
  assert.deepEqual(
    Object.keys(cap?.captured ?? {}).sort(),
    Object.values(DATA_STORAGE_KEYS).sort()
  );
  for (const key of Object.values(DATA_STORAGE_KEYS)) {
    assert.equal(cap?.captured[key], initial[key], `${key} startup raw`);
  }

  // First-wins: a second (StrictMode) run against CLEAN storage keeps the
  // first capture untouched.
  const clean = createFakeStorage({});
  assert.equal(captureInterruptedRestore(clean.storage), cap);

  // Autosave overwrites the pool AFTER startup — the capture (and therefore
  // the rescue file) must still hold the STARTUP value (ruling change 2).
  fake.storage.setItem(DATA_STORAGE_KEYS.pool, '{"autosaved":"after-startup"}');
  const rescue = JSON.parse(
    buildInterruptedRestoreRescueFile(getInterruptedRestoreCapture(), '2026-12-25T10:00:00.000Z')
  );
  assert.equal(rescue.kind, 'interrupted-restore-rescue');
  assert.equal(rescue.interruptedAt, iso);
  assert.equal(
    rescue.captured[DATA_STORAGE_KEYS.pool],
    initial[DATA_STORAGE_KEYS.pool],
    'rescue keeps the STARTUP raw, not the autosaved one'
  );
  assert.equal(
    JSON.stringify(rescue).includes(RESTORE_MARKER_KEY),
    false,
    'the marker itself is not user data and never enters the rescue file'
  );

  // Acknowledge ("Keep current data"): removes ONLY the marker key — every
  // other key stays byte-identical — and clears the module capture.
  const before = new Map(fake.mem);
  acknowledgeInterruptedRestore(fake.storage);
  assert.equal(fake.mem.has(RESTORE_MARKER_KEY), false, 'marker removed');
  for (const [key, value] of before) {
    if (key === RESTORE_MARKER_KEY) continue;
    assert.equal(fake.mem.get(key), value, `${key} untouched by the acknowledge`);
  }
  assert.equal(getInterruptedRestoreCapture(), null, 'capture cleared → the toast disappears');
});

test('gap 1 (reviewer 2026-12-25): acknowledging an OLD warning never deletes a NEWER marker', () => {
  const markerA = '2026-12-25T09:00:00.000Z';
  const markerB = '2026-12-25T11:00:00.000Z';
  const fake = createFakeStorage({
    initial: { ...sentinelStorage(), [RESTORE_MARKER_KEY]: markerA },
  });
  const cap = captureInterruptedRestore(fake.storage);
  assert.ok(cap);
  assert.equal(cap.rawMarker, markerA);
  // A newer restore (this tab or another) writes marker B while the old
  // warning is still on screen.
  fake.storage.setItem(RESTORE_MARKER_KEY, markerB);
  acknowledgeInterruptedRestore(fake.storage);
  assert.equal(
    fake.mem.get(RESTORE_MARKER_KEY),
    markerB,
    'the NEWER marker must survive the acknowledge'
  );
  assert.equal(getInterruptedRestoreCapture(), null, 'capture still cleared (toast disappears)');
  // The next startup still detects marker B.
  const again = createFakeStorage({
    initial: { ...sentinelStorage(), [RESTORE_MARKER_KEY]: markerB },
  });
  assert.ok(checkInterruptedRestore(again.storage), 'marker B still detectable');
});

test('gap 1 (malformed marker): ack matches the RAW string even when startedAt is null', () => {
  const fake = createFakeStorage({
    initial: { ...sentinelStorage(), [RESTORE_MARKER_KEY]: 'torn-value' },
  });
  const cap = captureInterruptedRestore(fake.storage);
  assert.ok(cap);
  assert.equal(cap.startedAt, null, 'malformed → startedAt null');
  assert.equal(cap.rawMarker, 'torn-value');
  acknowledgeInterruptedRestore(fake.storage);
  assert.equal(fake.mem.has(RESTORE_MARKER_KEY), false, 'malformed marker still ackable');
  assert.equal(getInterruptedRestoreCapture(), null);
});

test('gap 2 (reviewer 2026-12-25): a rolled-back retry keeps the PRE-restore flag value', () => {
  // Simulate an earlier rollback_failed in the same session: the flag is
  // still set. A retry that fails mid-plan and rolls back successfully must
  // NOT release autosave onto the mixed state — the flag goes back to true.
  setRestoreBlocked(true);
  const fake = createFakeStorage({ initial: sentinelStorage(), failIf: (n) => n === 3 });
  const outcome = importBackup({
    rawJson: fullV2File(),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcome.kind, 'rolled_back');
  assert.equal(
    isRestoreBlocked(),
    true,
    'flag restored to its PRE-restore value (true), not blindly cleared'
  );
  // And from the normal state (flag false before), rollback still clears it.
  setRestoreBlocked(false);
  const fake2 = createFakeStorage({ initial: sentinelStorage(), failIf: (n) => n === 3 });
  const outcome2 = importBackup({
    rawJson: fullV2File(),
    storage: fake2.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcome2.kind, 'rolled_back');
  assert.equal(isRestoreBlocked(), false, 'normal case: flag false before → false after');
});

// --- Task A: explicit schedulerVersion: 'fsrs-6' persistence ---

test('createInitialProgress and ensureProgressShape stamp schedulerVersion fsrs-6', () => {
  const initial = createInitialProgress(['Topic A']);
  assert.equal(initial.schedulerVersion, CURRENT_SCHEDULER_VERSION);
  assert.equal(initial.schedulerVersion, 'fsrs-6');

  // Legacy progress WITHOUT the field defaults to the current scheduler.
  const legacy = ensureProgressShape({
    topicStats: {},
    seenQuestionIds: [],
    questionStats: {},
    retryQueue: [],
    questionNumber: 1,
    totalAnswered: 0,
    totalCorrect: 0,
    lastTopic: null,
    consecutiveTopicCount: 0,
    lastConceptId: null,
    lastQuestionId: null,
    skippedQuestionIds: [],
    conceptStats: {},
    answerHistory: [],
    difficultyMode: 'adaptive',
    currentStreak: 0,
    bestStreak: 0,
  } as UserProgress);
  assert.equal(legacy.schedulerVersion, CURRENT_SCHEDULER_VERSION);

  // A progress that already carries the valid stamp is preserved verbatim.
  const stamped = ensureProgressShape({ ...initial, schedulerVersion: 'fsrs-6' });
  assert.equal(stamped.schedulerVersion, 'fsrs-6');
});

test('migrateUserProgress migrates legacy unversioned progress to fsrs-6', () => {
  const legacy = migrateUserProgress({ topicStats: {}, totalAnswered: 3 });
  assert.equal(legacy.schedulerVersion, 'fsrs-6');

  // An explicit valid stamp survives; idempotent through a JSON round-trip.
  const stamped = migrateUserProgress({ topicStats: {}, schedulerVersion: 'fsrs-6' });
  assert.equal(stamped.schedulerVersion, 'fsrs-6');
  assert.deepEqual(
    migrateUserProgress(JSON.parse(JSON.stringify(stamped))),
    stamped
  );

  // Any unrecognized value is re-stamped to the current scheduler.
  const bogus = migrateUserProgress({
    topicStats: {},
    schedulerVersion: 'fsrs-99' as unknown as 'fsrs-6',
  });
  assert.equal(bogus.schedulerVersion, 'fsrs-6');
});

test('v2 backup with schedulerVersion fsrs-6 parses and restores cleanly', () => {
  const prog = { topicStats: {}, schedulerVersion: 'fsrs-6' };
  const file = fullV2File({
    progress: prog,
    deckProgress: { A: { topicStats: {}, schedulerVersion: 'fsrs-6' } },
  });
  const parsed = parseBackup(file);
  assert.equal(parsed.kind, 'v2');

  const fake = createFakeStorage({ initial: sentinelStorage() });
  const outcome = importBackup({
    rawJson: file,
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcome.kind, 'restored');
  setRestoreBlocked(false);
  const restored = JSON.parse(fake.mem.get(DATA_STORAGE_KEYS.progress)!) as UserProgress;
  assert.equal(restored.schedulerVersion, 'fsrs-6');
});

test('legacy backup without schedulerVersion restores with migrated fsrs-6 stamp', () => {
  // Bare legacy progress (no version, no schedulerVersion).
  const bare = JSON.stringify({ topicStats: {}, totalAnswered: 7 });
  const parsedBare = parseBackup(bare);
  assert.equal(parsedBare.kind, 'bare');
  const fakeBare = createFakeStorage({ initial: sentinelStorage() });
  const outcomeBare = importBackup({
    rawJson: bare,
    storage: fakeBare.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcomeBare.kind, 'restored');
  setRestoreBlocked(false);
  const bareRestored = JSON.parse(
    fakeBare.mem.get(DATA_STORAGE_KEYS.progress)!
  ) as UserProgress;
  assert.equal(bareRestored.schedulerVersion, 'fsrs-6');

  // v1 legacy payload without schedulerVersion.
  const v1File = JSON.stringify({
    version: 1,
    progress: { topicStats: {}, totalAnswered: 2 },
  });
  assert.equal(parseBackup(v1File).kind, 'v1');
  const fakeV1 = createFakeStorage({
    initial: { [DATA_STORAGE_KEYS.activeDeckId]: '' },
  });
  const outcomeV1 = importBackup({
    rawJson: v1File,
    storage: fakeV1.storage,
    currentPool: [],
    currentMistakes: null,
    reload: () => {},
  });
  assert.equal(outcomeV1.kind, 'restored');
  setRestoreBlocked(false);
  const v1Restored = JSON.parse(
    fakeV1.mem.get(DATA_STORAGE_KEYS.progress)!
  ) as UserProgress;
  assert.equal(v1Restored.schedulerVersion, 'fsrs-6');
});

test('v2 backup with invalid schedulerVersion is rejected (progress AND deckProgress)', () => {
  for (const bad of ['fsrs-99', 123, null, '']) {
    // Invalid stamp inside the top-level progress → whole file refused.
    const inProgress = fullV2File({
      progress: { topicStats: {}, schedulerVersion: bad },
    });
    assert.deepEqual(parseBackup(inProgress), {
      kind: 'reject',
      reason: 'invalid_payload',
    });

    // Invalid stamp inside a deckProgress entry → whole file refused.
    const inDeck = fullV2File({
      deckProgress: { A: { topicStats: {}, schedulerVersion: bad } },
    });
    assert.deepEqual(parseBackup(inDeck), {
      kind: 'reject',
      reason: 'invalid_payload',
    });
  }
});
