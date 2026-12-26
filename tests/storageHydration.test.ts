/**
 * Opus 5.6 v1 Audit Fixes 4 & 5 — Quota-safe hydration (`pickProgress`) and
 * atomic deck-switch persistence (`persistDeckSwitch`).
 *
 * Covers every edge case from Opus Round 2/3 (Q7/Q8):
 * 1. `pickProgress`: global extends deck -> reload recovers newest answer.
 * 2. `pickProgress`: global belongs to a different deck -> deck wins (zero
 *    cross-deck leakage, both when deck has history and when deck is empty).
 * 3. `pickProgress`: global equal or behind deck -> deck wins.
 * 4. Quota failure during submit (`saveDeckProgress` throws QuotaExceededError
 *    while `savePersistedProgress` succeeds): returns `{ ok: false, error }`,
 *    preserves prior deck map intact, reload via `pickProgress` keeps newest
 *    answer, and `buildBackup` before reload includes newest answer.
 * 5. `setRestoreBlocked(true)`: `savePersistedProgress`, `saveDeckProgress`,
 *    and `persistDeckSwitch` return `{ ok: false }` silently without writing.
 * 6. `persistDeckSwitch` flush failure: aborts before calling
 *    `resolveTargetDeckId` or writing pool / activeDeckId / global progress.
 * 7. `persistDeckSwitch` incoming pool save failure: aborts before
 *    `saveActiveDeckId` or global progress so reload keeps Deck A active with
 *    Deck B's saved history completely intact.
 * 8. `persistDeckSwitch` happy path: flushes outgoing deck, writes incoming
 *    pool, updates `activeDeckId`, and restores incoming deck's prior progress.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DATA_STORAGE_KEYS,
  loadActiveDeckId,
  loadDeckProgress,
  loadPersistedPool,
  loadPersistedProgress,
  persistDeckSwitch,
  pickProgress,
  saveActiveDeckId,
  saveDeckProgress,
  savePersistedPool,
  savePersistedProgress,
  saveSavedDecks,
  setRestoreBlocked,
} from '../src/engine/storage';
import { createInitialProgress } from '../src/engine/adaptiveEngine';
import { buildBackup, parseBackup, readDeckProgressMap } from '../src/engine/backup';
import { emptyMistakeStore } from '../src/engine/mistakeNotebook';
import type { AnswerHistoryEntry, PoolQuestion, SavedDeck, UserProgress } from '../src/types/quiz';

function makeQuestion(id: string, topic: string): PoolQuestion {
  return {
    id,
    conceptId: `concept-${id}`,
    topic,
    elo: 1100,
    isMultiSelect: false,
    question: `Question ${id}?`,
    codeSnippet: null,
    options: ['A', 'B', 'C', 'D'],
    correctIndices: [0],
    explanation: 'Because A.',
  };
}

function makeHistoryEntry(
  id: string,
  questionId: string,
  topic: string,
  questionNumber = 1
): AnswerHistoryEntry {
  return {
    id,
    timestamp: Date.now(),
    questionNumber,
    questionId,
    conceptId: `concept-${questionId}`,
    topic,
    questionText: `Question ${questionId}?`,
    codeSnippet: null,
    options: ['A', 'B', 'C', 'D'],
    selectedIndices: [0],
    correctIndices: [0],
    explanation: 'Because A.',
    questionElo: 1100,
    difficultyTier: 'medium',
    isCorrect: true,
    predictedProb: 0.65,
    eloDelta: 18,
    behavior: {
      state: 'mastered_fluent',
      confidence: 0.9,
      expectedTimeMs: 15000,
      timeRatio: 0.8,
      distractionScore: 0,
      struggleScore: 0,
      hesitationScore: 0,
      guessScore: 0,
      learningWeight: 1,
      summaryKey: 'mastered_fluent',
    },
    telemetry: {
      activeTimeMs: 12000,
      totalWallTimeMs: 12000,
      timeToFirstInteractionMs: 2000,
      hoverCount: 2,
      hoverSwitches: 1,
      uniqueOptionsHovered: 2,
      optionHoverMs: [6000, 3000, 0, 0],
      selectionChanges: 0,
      tabBlurCount: 0,
      idleMs: 0,
    },
    deliveryMode: 'adaptive',
    isValidAttempt: true,
  };
}

function makeProgress(
  topics: string[],
  entries: AnswerHistoryEntry[]
): UserProgress {
  const base = createInitialProgress(topics);
  return {
    ...base,
    totalAnswered: entries.length,
    totalCorrect: entries.length,
    questionNumber: entries.length + 1,
    seenQuestionIds: entries.map((e) => e.questionId),
    answerHistory: entries,
  };
}

interface MockStorageController {
  map: Map<string, string>;
  failKeys: Set<string>;
  restore(): void;
}

function installMockLocalStorage(): MockStorageController {
  const map = new Map<string, string>();
  const failKeys = new Set<string>();
  const prevWindow = (globalThis as { window?: unknown }).window;

  const storage = {
    get length() {
      return map.size;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k: string, v: string) {
      if (failKeys.has(k)) {
        const err = new Error(`QuotaExceededError on ${k}`);
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(k, String(v));
    },
    removeItem(k: string) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };

  (globalThis as { window?: unknown }).window = { localStorage: storage };

  return {
    map,
    failKeys,
    restore() {
      setRestoreBlocked(false);
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    },
  };
}

test('pickProgress prefers global when global strictly extends deck answerHistory', () => {
  const poolA = [makeQuestion('a1', 'C'), makeQuestion('a2', 'C')];
  const e1 = makeHistoryEntry('ans-1', 'a1', 'C');
  const e2 = makeHistoryEntry('ans-2', 'a2', 'C');

  const deck = makeProgress(['C'], [e1]);
  const global = makeProgress(['C'], [e1, e2]);

  const picked = pickProgress(deck, global, poolA);
  assert.ok(picked);
  assert.equal(picked.answerHistory.length, 2);
  assert.equal(picked.answerHistory[1].id, 'ans-2');
});

test('pickProgress keeps deck copy when global belongs to another deck (non-empty and empty deck)', () => {
  const poolA = [makeQuestion('a1', 'C'), makeQuestion('a2', 'C')];
  const eA1 = makeHistoryEntry('ans-a1', 'a1', 'C');
  const eB1 = makeHistoryEntry('ans-b1', 'b1', 'SQL');
  const eB2 = makeHistoryEntry('ans-b2', 'b2', 'SQL');

  // Non-empty deck A vs unrelated global B -> deck A wins
  const deckA = makeProgress(['C'], [eA1]);
  const globalB = makeProgress(['SQL'], [eB1, eB2]);
  const pickedNonEmpty = pickProgress(deckA, globalB, poolA);
  assert.ok(pickedNonEmpty);
  assert.deepEqual(
    pickedNonEmpty.answerHistory.map((e) => e.id),
    ['ans-a1']
  );

  // Empty deck A vs mixed global (contains an entry outside poolA) -> deck A wins
  const emptyDeckA = makeProgress(['C'], []);
  const mixedGlobal = makeProgress(['C', 'SQL'], [eB1, eA1]);
  const pickedEmptyMixed = pickProgress(emptyDeckA, mixedGlobal, poolA);
  assert.ok(pickedEmptyMixed);
  assert.equal(pickedEmptyMixed.answerHistory.length, 0);

  // Empty deck A vs pure poolA global (first answer failed on deck write) -> global wins
  const pureGlobalA = makeProgress(['C'], [eA1]);
  const pickedEmptyPure = pickProgress(emptyDeckA, pureGlobalA, poolA);
  assert.ok(pickedEmptyPure);
  assert.deepEqual(
    pickedEmptyPure.answerHistory.map((e) => e.id),
    ['ans-a1']
  );
});

test('pickProgress keeps deck copy when global is equal or behind deck', () => {
  const poolA = [makeQuestion('a1', 'C'), makeQuestion('a2', 'C')];
  const e1 = makeHistoryEntry('ans-1', 'a1', 'C');
  const e2 = makeHistoryEntry('ans-2', 'a2', 'C');

  const deck = makeProgress(['C'], [e1, e2]);
  const sameGlobal = makeProgress(['C'], [e1, e2]);
  const olderGlobal = makeProgress(['C'], [e1]);

  assert.equal(pickProgress(deck, sameGlobal, poolA)?.answerHistory.length, 2);
  assert.equal(pickProgress(deck, olderGlobal, poolA)?.answerHistory.length, 2);
});

test('quota failure on submit preserves prior deck map, recovers newest answer on reload, and includes it in buildBackup', () => {
  const mock = installMockLocalStorage();
  try {
    const poolA = [makeQuestion('a1', 'C'), makeQuestion('a2', 'C')];
    const e1 = makeHistoryEntry('ans-1', 'a1', 'C');
    const e2 = makeHistoryEntry('ans-2', 'a2', 'C');

    // Initial committed state (answer 1 persisted to both global and deck map)
    const p1 = makeProgress(['C'], [e1]);
    const persistedPool = {
      questions: poolA,
      sources: [{ id: 's1', name: 'Deck A', count: 2, importedAt: 1 }],
    };
    const savedDecks: SavedDeck[] = [
      { id: 'deck-a', name: 'Deck A', savedAt: 1, questions: poolA },
    ];
    assert.equal(savePersistedPool(persistedPool).ok, true);
    assert.equal(saveSavedDecks(savedDecks).ok, true);
    saveActiveDeckId('deck-a');
    assert.equal(savePersistedProgress(p1).ok, true);
    assert.equal(saveDeckProgress('deck-a', p1).ok, true);
    const prevDeckMapRaw = mock.map.get(DATA_STORAGE_KEYS.deckProgress);

    // Submit answer 2: global succeeds, deckProgress hits QuotaExceededError
    const p2 = makeProgress(['C'], [e1, e2]);
    mock.failKeys.add(DATA_STORAGE_KEYS.deckProgress);
    const globalRes = savePersistedProgress(p2);
    const deckRes = saveDeckProgress('deck-a', p2);

    assert.equal(globalRes.ok, true);
    assert.equal(deckRes.ok, false);
    assert.ok(deckRes.error && deckRes.error.includes('QuotaExceededError'));
    // Prior deck map untouched
    assert.equal(mock.map.get(DATA_STORAGE_KEYS.deckProgress), prevDeckMapRaw);

    // Backup taken BEFORE reload overlays in-memory active progress (`p2`) onto
    // both `progress` and `deckProgress['deck-a']` so the newest answer is kept
    const localStorageRef = (globalThis as { window: { localStorage: Storage } }).window
      .localStorage;
    const { backup } = buildBackup({
      pool: persistedPool,
      progress: p2,
      savedDecks,
      deckProgress: readDeckProgressMap(localStorageRef),
      activeDeckId: 'deck-a',
      subjectCategories: [],
      mistakes: emptyMistakeStore(),
    });
    const parsedBackup = parseBackup(JSON.stringify(backup));
    assert.equal(parsedBackup.kind, 'v2');
    if (parsedBackup.kind === 'v2') {
      assert.equal(parsedBackup.backup.progress?.answerHistory.length, 2);
      assert.equal(parsedBackup.backup.progress?.answerHistory[1].id, 'ans-2');
      assert.equal(parsedBackup.backup.deckProgress?.['deck-a']?.answerHistory.length, 2);
      assert.equal(parsedBackup.backup.deckProgress?.['deck-a']?.answerHistory[1].id, 'ans-2');
    }

    // Reload hydration recovers newest answer via pickProgress
    const hydrated = pickProgress(
      loadDeckProgress('deck-a'),
      loadPersistedProgress(),
      loadPersistedPool().questions
    );
    assert.ok(hydrated);
    assert.equal(hydrated.answerHistory.length, 2);
    assert.equal(hydrated.answerHistory[1].id, 'ans-2');
  } finally {
    mock.restore();
  }
});

test('restoreBlocked blocks savePersistedProgress, saveDeckProgress, and persistDeckSwitch silently', () => {
  const mock = installMockLocalStorage();
  try {
    const poolA = [makeQuestion('a1', 'C')];
    const poolB = [makeQuestion('b1', 'SQL')];
    const pA = makeProgress(['C'], [makeHistoryEntry('ans-1', 'a1', 'C')]);

    setRestoreBlocked(true);
    const rGlobal = savePersistedProgress(pA);
    const rDeck = saveDeckProgress('deck-a', pA);
    assert.equal(rGlobal.ok, false);
    assert.equal(rGlobal.error, undefined);
    assert.equal(rDeck.ok, false);
    assert.equal(rDeck.error, undefined);

    let resolved = false;
    const rSwitch = persistDeckSwitch({
      outgoingDeckId: 'deck-a',
      outgoingHasQuestions: true,
      outgoingProgress: pA,
      incomingPool: { questions: poolB, sources: [] },
      resolveTargetDeckId: () => {
        resolved = true;
        return 'deck-b';
      },
    });
    assert.equal(rSwitch.ok, false);
    assert.equal(rSwitch.abortedAt, 'flush');
    assert.equal(rSwitch.storageWarning, undefined);
    assert.equal(resolved, false);
    assert.equal(mock.map.size, 0);

    // Also when outgoingDeckId is null (aborts at pool write without warning)
    const rSwitchPool = persistDeckSwitch({
      outgoingDeckId: null,
      outgoingHasQuestions: false,
      outgoingProgress: createInitialProgress([]),
      incomingPool: { questions: poolA, sources: [] },
      resolveTargetDeckId: () => 'deck-a',
    });
    assert.equal(rSwitchPool.ok, false);
    assert.equal(rSwitchPool.abortedAt, 'pool');
    assert.equal(rSwitchPool.storageWarning, undefined);
    assert.equal(mock.map.size, 0);
  } finally {
    mock.restore();
  }
});

test('persistDeckSwitch aborts on outgoing flush failure without touching global progress or activeDeckId', () => {
  const mock = installMockLocalStorage();
  try {
    const poolA = [makeQuestion('a1', 'C')];
    const poolB = [makeQuestion('b1', 'SQL')];
    const pA = makeProgress(['C'], [makeHistoryEntry('ans-a1', 'a1', 'C')]);

    savePersistedPool({ questions: poolA, sources: [] });
    saveActiveDeckId('deck-a');
    savePersistedProgress(pA);

    mock.failKeys.add(DATA_STORAGE_KEYS.deckProgress);
    let resolveCalled = false;
    const res = persistDeckSwitch({
      outgoingDeckId: 'deck-a',
      outgoingHasQuestions: true,
      outgoingProgress: pA,
      incomingPool: { questions: poolB, sources: [] },
      resolveTargetDeckId: () => {
        resolveCalled = true;
        return 'deck-b';
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.abortedAt, 'flush');
    assert.ok(res.storageWarning);
    assert.equal(resolveCalled, false);
    assert.equal(loadActiveDeckId(), 'deck-a');
    assert.equal(loadPersistedPool().questions[0].id, 'a1');
    assert.equal(loadPersistedProgress()?.answerHistory[0].id, 'ans-a1');
  } finally {
    mock.restore();
  }
});

test('persistDeckSwitch aborts on incoming pool save failure before saveActiveDeckId, keeping Deck A active and Deck B intact', () => {
  const mock = installMockLocalStorage();
  try {
    const poolA = [makeQuestion('a1', 'C')];
    const poolB = [makeQuestion('b1', 'SQL')];
    const pA = makeProgress(['C'], [makeHistoryEntry('ans-a1', 'a1', 'C')]);
    const pB = makeProgress(['SQL'], [makeHistoryEntry('ans-b1', 'b1', 'SQL')]);

    savePersistedPool({ questions: poolA, sources: [] });
    saveActiveDeckId('deck-a');
    savePersistedProgress(pA);
    saveDeckProgress('deck-b', pB);

    mock.failKeys.add(DATA_STORAGE_KEYS.pool);
    const res = persistDeckSwitch({
      outgoingDeckId: 'deck-a',
      outgoingHasQuestions: true,
      outgoingProgress: pA,
      incomingPool: { questions: poolB, sources: [] },
      resolveTargetDeckId: () => 'deck-b',
    });

    assert.equal(res.ok, false);
    assert.equal(res.abortedAt, 'pool');
    assert.ok(res.storageWarning);
    // Reload state: Deck A still active & flushed; Deck B untouched
    assert.equal(loadActiveDeckId(), 'deck-a');
    assert.equal(loadPersistedPool().questions[0].id, 'a1');
    assert.equal(loadPersistedProgress()?.answerHistory[0].id, 'ans-a1');
    assert.equal(loadDeckProgress('deck-a')?.answerHistory[0].id, 'ans-a1');
    assert.equal(loadDeckProgress('deck-b')?.answerHistory[0].id, 'ans-b1');
  } finally {
    mock.restore();
  }
});

test('persistDeckSwitch happy path flushes outgoing deck, writes incoming pool, sets activeDeckId, and restores incoming progress', () => {
  const mock = installMockLocalStorage();
  try {
    const poolA = [makeQuestion('a1', 'C')];
    const poolB = [makeQuestion('b1', 'SQL')];
    const pA = makeProgress(['C'], [makeHistoryEntry('ans-a1', 'a1', 'C')]);
    const pB = makeProgress(['SQL'], [makeHistoryEntry('ans-b1', 'b1', 'SQL')]);

    savePersistedPool({ questions: poolA, sources: [] });
    saveActiveDeckId('deck-a');
    savePersistedProgress(pA);
    saveDeckProgress('deck-b', pB);

    const res = persistDeckSwitch({
      outgoingDeckId: 'deck-a',
      outgoingHasQuestions: true,
      outgoingProgress: pA,
      incomingPool: { questions: poolB, sources: [{ id: 's-b', name: 'Deck B', count: 1, importedAt: 2 }] },
      resolveTargetDeckId: () => 'deck-b',
    });

    assert.equal(res.ok, true);
    assert.equal(res.targetDeckId, 'deck-b');
    assert.equal(res.storageWarning, undefined);
    assert.equal(loadActiveDeckId(), 'deck-b');
    assert.equal(loadPersistedPool().questions[0].id, 'b1');
    assert.equal(loadDeckProgress('deck-a')?.answerHistory[0].id, 'ans-a1');
    assert.equal(loadPersistedProgress()?.answerHistory[0].id, 'ans-b1');
    assert.equal(res.nextProgress?.answerHistory[0].id, 'ans-b1');
  } finally {
    mock.restore();
  }
});
