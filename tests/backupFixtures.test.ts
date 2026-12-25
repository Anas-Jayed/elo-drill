/**
 * Frozen backup compatibility fixtures (Opus 5.6 polish idea #1, 2026-12-25).
 *
 * Why this file exists: tests that BUILD a backup and PARSE it back with the
 * same code version can both drift together and still pass, while old USER
 * backups silently break. These tests freeze the three file formats the app
 * must keep reading forever — bare legacy, v1, and v2 full snapshot — and run
 * the real parse → restore → reload pipeline over the frozen bytes.
 *
 * HARD RULE (reviewer, 2026-12-25): NEVER regenerate or edit
 * tests/fixtures/*.json to make a test pass. A failing fixture test means the
 * CODE regressed compatibility — fix the code (add a migration), not the
 * file. The SHA-256 pins below make accidental fixture edits fail loudly;
 * changing a pin is only legitimate when deliberately freezing a NEW baseline
 * (e.g. a future v3 export) in the same commit, with date + reason here.
 *
 * Fixture provenance (see tests/fixtures/README.md): anonymized synthetic
 * data, format-faithful to what each era's export handler actually wrote
 * (v1 shape verified from `git show 368e15e^:src/App.tsx` handleExportBackup).
 * Frozen 2026-12-25 at HEAD e145bb1 (backup schema v2, timing scale v2).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  BACKUP_SCHEMA_VERSION,
  buildBackup,
  importBackup,
  parseBackup,
  selfCheckBackupJson,
  type RestoreStorage,
} from '../src/engine/backup';
import { DATA_STORAGE_KEYS } from '../src/engine/storage';
import {
  emptyMistakeStore,
  validateMistakeStore,
  type MistakeStore,
} from '../src/engine/mistakeNotebook';
import type { PersistedPool, PoolQuestion, UserProgress } from '../src/types/quiz';

const FIXTURE_DIR = new URL('./fixtures/', import.meta.url);

function readFixture(name: string): string {
  return readFileSync(new URL(name, FIXTURE_DIR), 'utf8');
}

// --- SHA-256 pins (frozen 2026-12-25; see HARD RULE above) ---
const FROZEN_PINS: Record<string, string> = {
  'backup-bare-legacy.json':
    '52b3d043ee683669441ff00022d099a83e2a14e49a6fa90cbbd9d1a38c66c180',
  'backup-v1.json':
    'd1afd8724d17004679a5981d05c1ee1609c367aa8118686968970cbc5150b674',
  'backup-v2-full.json':
    'b866b64a85897cac16329978e1f1944c535a375d4bfddd841182b1286e09202f',
};

const BARE = 'backup-bare-legacy.json';
const V1 = 'backup-v1.json';
const V2 = 'backup-v2-full.json';

// --- helpers (same stubbed-storage pattern as backup.test.ts; no jsdom) ---

interface FakeStorage {
  storage: RestoreStorage;
  get(key: string): string | null;
  has(key: string): boolean;
}

function createFakeStorage(initial: Record<string, string> = {}): FakeStorage {
  const mem = new Map<string, string>(Object.entries(initial));
  const storage: RestoreStorage = {
    getItem: (k) => (mem.has(k) ? (mem.get(k) as string) : null),
    setItem: (k, v) => {
      mem.set(k, v);
    },
    removeItem: (k) => {
      mem.delete(k);
    },
  };
  return {
    storage,
    get: (k) => (mem.has(k) ? (mem.get(k) as string) : null),
    has: (k) => mem.has(k),
  };
}

/** Two minimal canonical pool questions matching the fixtures' question ids. */
function fixturePool(): PoolQuestion[] {
  return [
    {
      id: 'q-fork-1',
      conceptId: 'proc-fork',
      topic: 'Systems & C',
      elo: 1180,
      isMultiSelect: false,
      question: 'What does fork() return in the child process?',
      codeSnippet: null,
      options: ['0', "The child's PID", "The parent's PID", '-1'],
      correctIndices: [0],
      explanation: 'fork() returns 0 to the child process and the child\u2019s PID to the parent.',
    },
    {
      id: 'q-make-1',
      conceptId: 'makefile-basics',
      topic: 'Software Engineering',
      elo: 950,
      isMultiSelect: false,
      question: 'What character must start every recipe line in a Makefile rule?',
      codeSnippet: null,
      options: ['A space', 'A tab', 'A semicolon', 'A colon'],
      correctIndices: [1],
      explanation: 'Recipe lines must begin with a literal TAB character.',
    },
  ];
}

function reloadSpy(): { fn: () => void; count: () => number } {
  let n = 0;
  return { fn: () => (n += 1), count: () => n };
}

// ---------------------------------------------------------------------------
// 1. Fixture integrity — frozen bytes, loud failure on any edit
// ---------------------------------------------------------------------------

test('frozen fixtures match their SHA-256 pins (never regenerate to pass)', () => {
  for (const [name, pin] of Object.entries(FROZEN_PINS)) {
    // Normalize CRLF -> LF so Windows git core.autocrlf checkouts match the frozen LF SHA-256 pins.
    const raw = readFileSync(new URL(name, FIXTURE_DIR), 'utf8').replace(/\r\n/g, '\n');
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex');
    assert.equal(
      hash,
      pin,
      `${name} changed! Fixtures are FROZEN compatibility baselines — do NOT ` +
        `regenerate or edit them to make tests pass (see tests/fixtures/README.md). ` +
        `If this edit was deliberate (new baseline), update the pin in the same commit with date + reason.`
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Parse routing — each frozen file routes to its documented kind
// ---------------------------------------------------------------------------

test('bare legacy fixture parses as bare progress with its original topicStats', () => {
  const parsed = parseBackup(readFixture(BARE));
  assert.equal(parsed.kind, 'bare');
  if (parsed.kind !== 'bare') return;
  assert.equal(parsed.mistakes, null);
  const stats = parsed.progress.topicStats?.['Systems & C'];
  assert.ok(stats, 'legacy topicStats must survive parsing');
  assert.equal(stats.elo, 1150);
  assert.equal(stats.answered, 12);
  assert.equal(stats.correct, 7);
});

test('v1 fixture parses as v1 with progress + mistakes + exportedAt', () => {
  const parsed = parseBackup(readFixture(V1));
  assert.equal(parsed.kind, 'v1');
  if (parsed.kind !== 'v1') return;
  assert.equal(typeof parsed.exportedAt, 'string');
  assert.ok(parsed.exportedAt && parsed.exportedAt.length > 0);
  assert.equal(parsed.progress.topicStats?.['Systems & C']?.elo, 1198.7);
  assert.ok(parsed.mistakes, 'v1 fixture carries a mistakes store');
  assert.equal(parsed.mistakes?.entries.length, 1);
  assert.equal(parsed.mistakes?.entries[0]?.questionKey, '9f2c1a7b4e6d5c83');
});

test('v2 full fixture parses as v2 with all seven payload sections', () => {
  const parsed = parseBackup(readFixture(V2));
  assert.equal(parsed.kind, 'v2');
  if (parsed.kind !== 'v2') return;
  const b = parsed.backup;
  assert.equal(b.app, 'elo-drill');
  assert.equal(b.version, 2);
  assert.equal(BACKUP_SCHEMA_VERSION, 2, 'fixture frozen against schema v2');
  assert.equal(typeof b.exportedAt, 'string');
  assert.equal(b.pool?.questions.length, 3);
  assert.equal(b.progress?.engineStateVersion, 2);
  assert.equal(b.savedDecks?.length, 1);
  assert.equal(b.savedDecks?.[0]?.id, 'deck-exam-prep');
  assert.ok(b.deckProgress && 'deck-exam-prep' in b.deckProgress);
  assert.equal(b.activeDeckId, 'deck-exam-prep');
  assert.deepEqual(b.subjectCategories, ['Systems & C', 'Software Engineering']);
  assert.equal(b.mistakes?.entries.length, 2);
});

// ---------------------------------------------------------------------------
// 3. v2 frozen file → importBackup → full restore + reload
// ---------------------------------------------------------------------------

test('v2 fixture restores all seven storage keys and reloads once', () => {
  const raw = readFixture(V2);
  const fake = createFakeStorage({ elo_drill_lang_v1: '"fr"' });
  const spy = reloadSpy();
  const outcome = importBackup({
    rawJson: raw,
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: spy.fn,
  });
  assert.equal(outcome.kind, 'restored');
  assert.equal(spy.count(), 1, 'successful restore always reloads');

  // Pool round-trips intact.
  const pool = JSON.parse(fake.get(DATA_STORAGE_KEYS.pool) ?? 'null') as PersistedPool | null;
  assert.ok(pool);
  assert.deepEqual(
    pool.questions.map((q) => q.id).sort(),
    ['q-fork-1', 'q-git-rebase-1', 'q-make-1']
  );
  assert.equal(pool.sources.length, 1);

  // Progress is migrated (engineStateVersion carried, posterior carried).
  const progress = JSON.parse(
    fake.get(DATA_STORAGE_KEYS.progress) ?? 'null'
  ) as UserProgress | null;
  assert.ok(progress);
  assert.equal(progress.engineStateVersion, 2);
  assert.equal(progress.timingScaleVersion, 2);
  const sysc = progress.topicStats['Systems & C'];
  assert.ok(sysc);
  assert.equal(sysc.eapModelVersion, 2);
  assert.equal(sysc.eapLogPost?.length, 41);
  assert.equal(progress.answerHistory.length, 2);
  assert.equal(progress.questionNumber, 42);

  // Decks, map, active id, categories, mistakes.
  const decks = JSON.parse(fake.get(DATA_STORAGE_KEYS.savedDecks) ?? 'null');
  assert.equal(decks.length, 1);
  assert.equal(decks[0].id, 'deck-exam-prep');
  const map = JSON.parse(fake.get(DATA_STORAGE_KEYS.deckProgress) ?? '{}');
  assert.ok('deck-exam-prep' in map);
  assert.equal(fake.get(DATA_STORAGE_KEYS.activeDeckId), 'deck-exam-prep');
  assert.deepEqual(JSON.parse(fake.get(DATA_STORAGE_KEYS.subjectCategories) ?? 'null'), [
    'Systems & C',
    'Software Engineering',
  ]);
  const store = validateMistakeStore(JSON.parse(fake.get(DATA_STORAGE_KEYS.mistakes) ?? 'null'));
  assert.ok(store);
  assert.deepEqual(
    store.entries.map((e) => e.questionKey).sort(),
    ['3d81be02c7f94a56', '9f2c1a7b4e6d5c83']
  );

  // Language key untouched (never part of a backup).
  assert.equal(fake.get('elo_drill_lang_v1'), '"fr"');
});

test('v2 fixture with a dangling activeDeckId restores with the id removed', () => {
  const parsed = parseBackup(readFixture(V2));
  assert.equal(parsed.kind, 'v2');
  if (parsed.kind !== 'v2') return;
  // In-memory clone only — the frozen file itself is untouched.
  const mutated: string = JSON.stringify({
    ...parsed.backup,
    activeDeckId: 'deck-that-does-not-exist',
  });
  const fake = createFakeStorage();
  const outcome = importBackup({
    rawJson: mutated,
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: reloadSpy().fn,
  });
  assert.equal(outcome.kind, 'restored');
  assert.equal(
    fake.get(DATA_STORAGE_KEYS.activeDeckId),
    null,
    'dangling activeDeckId normalizes to removed (null)'
  );
});

// ---------------------------------------------------------------------------
// 4. v1 frozen file → legacy parity (progress-only replace + mistakes merge)
// ---------------------------------------------------------------------------

test('v1 fixture restores with legacy parity: synced progress, merged mistakes, other keys untouched', () => {
  const raw = readFixture(V1);
  const localStore: MistakeStore = {
    version: 1,
    entries: [
      {
        questionKey: 'local-only-key',
        topic: 'Local',
        label: 'A locally recorded mistake',
        lastWrongOptions: [],
        missCount: 1,
        lastMissedAtMs: 1797000000000,
      },
      {
        // Same content key as the fixture entry, OLDER and lower count:
        // merge must keep max missCount and the fixture's entry wins content.
        questionKey: '9f2c1a7b4e6d5c83',
        topic: 'Systems & C',
        label: 'What does fork() return in the child process?',
        lastWrongOptions: ['The parent\u2019s PID'],
        missCount: 1,
        lastMissedAtMs: 1797500000000,
      },
    ],
  };
  const oldDeckProgress = {
    topicStats: { Legacy: { elo: 1000, answered: 1, correct: 0, lastAskedAt: 1 } },
    seenQuestionIds: [],
    questionStats: {},
    retryQueue: [],
    questionNumber: 1,
    totalAnswered: 1,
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
  };
  const fake = createFakeStorage({
    [DATA_STORAGE_KEYS.activeDeckId]: 'deck-exam-prep',
    [DATA_STORAGE_KEYS.deckProgress]: JSON.stringify({
      'deck-old': oldDeckProgress,
      'deck-exam-prep': oldDeckProgress,
    }),
    [DATA_STORAGE_KEYS.mistakes]: JSON.stringify(localStore),
    [DATA_STORAGE_KEYS.pool]: '{"questions":[],"sources":[]}',
    [DATA_STORAGE_KEYS.savedDecks]: '[]',
    [DATA_STORAGE_KEYS.subjectCategories]: '["Untouched"]',
    elo_drill_lang_v1: '"fr"',
  });
  const spy = reloadSpy();
  const outcome = importBackup({
    rawJson: raw,
    storage: fake.storage,
    currentPool: fixturePool(),
    currentMistakes: null,
    reload: spy.fn,
  });
  assert.equal(outcome.kind, 'restored');
  assert.equal(spy.count(), 1);

  // Progress: replaced, synced against the CURRENT pool, migrated.
  const progress = JSON.parse(fake.get(DATA_STORAGE_KEYS.progress) ?? 'null') as UserProgress;
  assert.equal(progress.engineStateVersion, 2);
  assert.equal(progress.timingScaleVersion, 2);
  // Legacy topic preserved WITH its canonical posterior; elo is recomputed
  // from the posterior on migration (single source of truth), so only
  // finiteness + posterior carry-forward are asserted here.
  assert.equal(progress.topicStats['Systems & C']?.eapModelVersion, 2);
  assert.equal(progress.topicStats['Systems & C']?.eapLogPost?.length, 41);
  assert.ok(Number.isFinite(progress.topicStats['Systems & C']?.elo));
  // Pool topic without stored stats gets the neutral default entry.
  assert.equal(progress.topicStats['Software Engineering']?.eapModelVersion, 2);
  // Sync filters: q-skipped-1 is not in the pool → dropped; history kept.
  assert.deepEqual(progress.skippedQuestionIds, []);
  assert.deepEqual(progress.seenQuestionIds, ['q-fork-1', 'q-make-1']);
  assert.equal(progress.answerHistory.length, 1);

  // Active deck's map entry overwritten with the synced progress; other decks untouched.
  const map = JSON.parse(fake.get(DATA_STORAGE_KEYS.deckProgress) ?? '{}');
  assert.deepEqual(Object.keys(map).sort(), ['deck-exam-prep', 'deck-old']);
  assert.deepEqual(map['deck-old'], oldDeckProgress);
  assert.equal(map['deck-exam-prep'].topicStats['Systems & C']?.eapModelVersion, 2);

  // Mistakes MERGED, never replaced: local-only key survives, shared key takes
  // max missCount (fixture 2 > local 1).
  const merged = validateMistakeStore(JSON.parse(fake.get(DATA_STORAGE_KEYS.mistakes) ?? 'null'));
  assert.ok(merged);
  const byKey = new Map(merged.entries.map((e) => [e.questionKey, e]));
  assert.equal(byKey.size, 2);
  assert.ok(byKey.has('local-only-key'));
  assert.equal(byKey.get('9f2c1a7b4e6d5c83')?.missCount, 2);

  // v1 semantics: pool/decks/categories/lang UNTOUCHED (sentinels still there).
  assert.equal(fake.get(DATA_STORAGE_KEYS.pool), '{"questions":[],"sources":[]}');
  assert.equal(fake.get(DATA_STORAGE_KEYS.savedDecks), '[]');
  assert.deepEqual(JSON.parse(fake.get(DATA_STORAGE_KEYS.subjectCategories) ?? 'null'), [
    'Untouched',
  ]);
  assert.equal(fake.get('elo_drill_lang_v1'), '"fr"');
});

// ---------------------------------------------------------------------------
// 5. bare frozen file → migration defaults + empty-notebook seeding
// ---------------------------------------------------------------------------

test('bare legacy fixture restores with migration defaults and an empty seeded notebook', () => {
  const raw = readFixture(BARE);
  const fake = createFakeStorage({
    [DATA_STORAGE_KEYS.pool]: '{"sentinel":"pool untouched"}',
    [DATA_STORAGE_KEYS.savedDecks]: '[{"sentinel":true}]',
    [DATA_STORAGE_KEYS.deckProgress]: '{"sentinel":true}',
    [DATA_STORAGE_KEYS.activeDeckId]: 'deck-x',
    [DATA_STORAGE_KEYS.subjectCategories]: '["Cat"]',
    elo_drill_lang_v1: '"fr"',
  });
  const spy = reloadSpy();
  const outcome = importBackup({
    rawJson: raw,
    storage: fake.storage,
    currentPool: fixturePool(),
    currentMistakes: null,
    reload: spy.fn,
  });
  assert.equal(outcome.kind, 'restored');
  assert.equal(spy.count(), 1);

  const progress = JSON.parse(fake.get(DATA_STORAGE_KEYS.progress) ?? 'null') as UserProgress;
  // Legacy values preserved; migration fills the modern defaults.
  assert.equal(progress.topicStats['Systems & C']?.elo, 1150);
  assert.equal(progress.topicStats['Software Engineering']?.eapModelVersion, 2);
  assert.equal(progress.timingScaleVersion, 2);
  assert.equal(progress.difficultyMode, 'adaptive');
  assert.equal(progress.engineStateVersion, undefined, 'legacy file has no engineStateVersion');
  assert.deepEqual(progress.conceptStats, {});
  assert.deepEqual(progress.answerHistory, []);
  assert.deepEqual(progress.questionStats['q-fork-1'], {
    attempts: 2,
    correct: 1,
    lastSeenAt: 14,
  });

  // No mistakes field and no answerHistory → seeded EMPTY store is written.
  const store = JSON.parse(fake.get(DATA_STORAGE_KEYS.mistakes) ?? 'null');
  assert.deepEqual(store, emptyMistakeStore());

  // bare semantics: pool/savedDecks/subjectCategories/lang untouched.
  // deckProgress gets the LEGACY DUAL WRITE (active deck's map entry receives
  // the synced progress, exactly like the old handler); unrelated map keys
  // survive. activeDeckId itself is not in the entry list → untouched.
  assert.equal(fake.get(DATA_STORAGE_KEYS.pool), '{"sentinel":"pool untouched"}');
  assert.equal(fake.get(DATA_STORAGE_KEYS.savedDecks), '[{"sentinel":true}]');
  const map = JSON.parse(fake.get(DATA_STORAGE_KEYS.deckProgress) ?? '{}');
  assert.equal(map.sentinel, true, 'unrelated map keys survive the dual write');
  assert.equal(map['deck-x'].topicStats['Systems & C']?.elo, 1150);
  assert.equal(fake.get(DATA_STORAGE_KEYS.activeDeckId), 'deck-x');
  assert.equal(fake.get('elo_drill_lang_v1'), '"fr"');
});

// ---------------------------------------------------------------------------
// 6. Export self-check over the frozen files
// ---------------------------------------------------------------------------

test('selfCheckBackupJson accepts the v2 fixture and refuses v1/bare without throwing', () => {
  assert.equal(selfCheckBackupJson(readFixture(V2)), true);
  assert.equal(selfCheckBackupJson(readFixture(V1)), false);
  assert.equal(selfCheckBackupJson(readFixture(BARE)), false);
});

// ---------------------------------------------------------------------------
// 7. Restore → RE-EXPORT → re-import cycles (the "old backups keep working"
//    guarantee: state restored from an old file must export cleanly again)
// ---------------------------------------------------------------------------

test('v2 fixture: restored state re-exports as a clean v2 file that re-imports', () => {
  const fake = createFakeStorage();
  importBackup({
    rawJson: readFixture(V2),
    storage: fake.storage,
    currentPool: [],
    currentMistakes: null,
    reload: reloadSpy().fn,
  });

  const { backup, dropped } = buildBackup({
    pool: JSON.parse(fake.get(DATA_STORAGE_KEYS.pool) ?? 'null') as PersistedPool,
    progress: JSON.parse(fake.get(DATA_STORAGE_KEYS.progress) ?? 'null') as UserProgress,
    savedDecks: JSON.parse(fake.get(DATA_STORAGE_KEYS.savedDecks) ?? 'null'),
    activeDeckId: fake.get(DATA_STORAGE_KEYS.activeDeckId),
    subjectCategories: JSON.parse(fake.get(DATA_STORAGE_KEYS.subjectCategories) ?? 'null'),
    mistakes:
      validateMistakeStore(JSON.parse(fake.get(DATA_STORAGE_KEYS.mistakes) ?? 'null')) ??
      emptyMistakeStore(),
    deckProgress: JSON.parse(fake.get(DATA_STORAGE_KEYS.deckProgress) ?? 'null'),
  });
  assert.deepEqual(
    dropped,
    { poolQuestions: 0, deckQuestions: 0, savedDecks: 0, progressEntries: 0 },
    're-export of restored v2 state must drop nothing'
  );
  const reparsed = parseBackup(JSON.stringify(backup));
  assert.equal(reparsed.kind, 'v2');

  // The re-exported file imports cleanly into fresh storage.
  const fresh = createFakeStorage();
  const outcome = importBackup({
    rawJson: JSON.stringify(backup),
    storage: fresh.storage,
    currentPool: fixturePool(),
    currentMistakes: null,
    reload: reloadSpy().fn,
  });
  assert.equal(outcome.kind, 'restored');
  const progress = JSON.parse(fresh.get(DATA_STORAGE_KEYS.progress) ?? 'null') as UserProgress;
  assert.equal(progress.engineStateVersion, 2);
  assert.equal(fresh.get(DATA_STORAGE_KEYS.activeDeckId), 'deck-exam-prep');
});

test('v1 fixture: restored state re-exports as a clean v2 file (format upgrade path)', () => {
  const fake = createFakeStorage({
    [DATA_STORAGE_KEYS.activeDeckId]: 'deck-exam-prep',
  });
  importBackup({
    rawJson: readFixture(V1),
    storage: fake.storage,
    currentPool: fixturePool(),
    currentMistakes: null,
    reload: reloadSpy().fn,
  });

  const { backup, dropped } = buildBackup({
    pool: { questions: fixturePool(), sources: [] },
    progress: JSON.parse(fake.get(DATA_STORAGE_KEYS.progress) ?? 'null') as UserProgress,
    savedDecks: [],
    activeDeckId: 'deck-exam-prep',
    subjectCategories: [],
    mistakes:
      validateMistakeStore(JSON.parse(fake.get(DATA_STORAGE_KEYS.mistakes) ?? 'null')) ??
      emptyMistakeStore(),
    deckProgress: JSON.parse(fake.get(DATA_STORAGE_KEYS.deckProgress) ?? 'null'),
  });
  assert.deepEqual(
    dropped,
    { poolQuestions: 0, deckQuestions: 0, savedDecks: 0, progressEntries: 0 },
    're-export of restored v1 state must drop nothing'
  );
  assert.equal(parseBackup(JSON.stringify(backup)).kind, 'v2');
});