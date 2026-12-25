import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXAM_DATES_STORAGE_KEY,
  FALLBACK_DECK_KEY,
  MAX_EXAM_DATE_ENTRIES,
  MAX_EXAM_HORIZON_DAYS,
  computeDaysUntilExam,
  computeExamCountdown,
  formatCountdownCode,
  getDeckExamDate,
  getTodayIsoDate,
  isValidExamDate,
  loadExamDates,
  removeDeckExamDate,
  resolveExamDeckKey,
  saveExamDates,
  setDeckExamDate,
  validateExamDateMap,
} from '../src/utils/examCountdown';
import { DATA_STORAGE_KEYS, setRestoreBlocked } from '../src/engine/storage';
import { createInitialProgress } from '../src/engine/eloEngine';
import { computeExamReadinessPrediction } from '../src/engine/psychometrics';
import type { PoolQuestion } from '../src/types/quiz';

function createMockStorage() {
  const store = new Map<string, string>();
  return {
    store,
    getItem(key: string): string | null {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      store.set(key, value);
    },
  };
}

test('isValidExamDate accepts valid calendar dates and rejects impossible or malformed dates', () => {
  assert.equal(isValidExamDate('2026-06-15'), true);
  assert.equal(isValidExamDate('2028-02-29'), true); // leap year
  assert.equal(isValidExamDate('2026-02-29'), false); // non-leap year
  assert.equal(isValidExamDate('2026-02-30'), false);
  assert.equal(isValidExamDate('2026-13-01'), false);
  assert.equal(isValidExamDate('2026-00-10'), false);
  assert.equal(isValidExamDate('2026-04-31'), false);
  assert.equal(isValidExamDate('2026-6-5'), false);
  assert.equal(isValidExamDate('15/06/2026'), false);
  assert.equal(isValidExamDate(''), false);
  assert.equal(isValidExamDate(null), false);
  assert.equal(isValidExamDate(12345), false);
  assert.equal(isValidExamDate('1800-01-01'), false);
  assert.equal(isValidExamDate('2200-01-01'), false);
});

test('computeDaysUntilExam and computeExamCountdown handle today, upcoming, passed, and far future', () => {
  const now = new Date(2026, 4, 10, 23, 45, 0); // local 2026-05-10 23:45
  assert.equal(getTodayIsoDate(now), '2026-05-10');

  const today = computeExamCountdown('2026-05-10', now);
  assert.ok(today);
  assert.equal(today.daysUntilExam, 0);
  assert.equal(today.predictionDays, 0);
  assert.equal(today.status, 'today');
  assert.equal(today.code, 'J-0');

  const upcoming = computeExamCountdown('2026-05-22', now);
  assert.ok(upcoming);
  assert.equal(upcoming.daysUntilExam, 12);
  assert.equal(upcoming.predictionDays, 12);
  assert.equal(upcoming.status, 'upcoming');
  assert.equal(upcoming.code, 'J-12');

  const passed = computeExamCountdown('2026-05-07', now);
  assert.ok(passed);
  assert.equal(passed.daysUntilExam, -3);
  assert.equal(passed.predictionDays, 0);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.code, 'J+3');

  // Very far future clamps predictionDays to MAX_EXAM_HORIZON_DAYS while keeping exact daysUntilExam
  const far = computeExamCountdown('2028-05-10', now);
  assert.ok(far);
  assert.equal(far.daysUntilExam, 731);
  assert.equal(far.predictionDays, MAX_EXAM_HORIZON_DAYS);
  assert.equal(far.code, 'J-731');

  assert.equal(computeExamCountdown(null, now), null);
  assert.equal(computeExamCountdown('invalid', now), null);
  assert.equal(computeDaysUntilExam('2026-05-22', new Date(Number.NaN)), null);
  assert.equal(formatCountdownCode(1), 'J-1');
  assert.equal(formatCountdownCode(0), 'J-0');
  assert.equal(formatCountdownCode(-5), 'J+5');
});

test('computeDaysUntilExam stays exact across DST spring-forward and fall-back transitions', () => {
  // March -> April crosses spring DST in Europe/US
  const springStart = new Date(2026, 2, 1, 12, 0, 0); // 2026-03-01
  assert.equal(computeDaysUntilExam('2026-04-01', springStart), 31);

  // October -> November crosses fall DST in Europe/US
  const fallStart = new Date(2026, 9, 1, 12, 0, 0); // 2026-10-01
  assert.equal(computeDaysUntilExam('2026-11-01', fallStart), 31);
});

test('per-deck exam date map isolates decks, ignores invalid inputs, and clears cleanly', () => {
  let map = {};
  map = setDeckExamDate(map, 'deck-algo', '2026-06-12');
  map = setDeckExamDate(map, 'deck-sql', '2026-06-20');
  map = setDeckExamDate(map, null, '2026-06-25');

  assert.equal(getDeckExamDate(map, 'deck-algo'), '2026-06-12');
  assert.equal(getDeckExamDate(map, 'deck-sql'), '2026-06-20');
  assert.equal(getDeckExamDate(map, null), '2026-06-25');
  assert.equal(resolveExamDeckKey('  '), FALLBACK_DECK_KEY);

  // Invalid date does not overwrite existing entry
  const unchanged = setDeckExamDate(map, 'deck-algo', '2026-02-30');
  assert.equal(unchanged, map);
  assert.equal(getDeckExamDate(unchanged, 'deck-algo'), '2026-06-12');

  // Clearing removes only that deck
  map = setDeckExamDate(map, 'deck-algo', null);
  assert.equal(getDeckExamDate(map, 'deck-algo'), null);
  assert.equal(getDeckExamDate(map, 'deck-sql'), '2026-06-20');

  map = removeDeckExamDate(map, 'deck-sql');
  assert.equal(getDeckExamDate(map, 'deck-sql'), null);
});

test('validateExamDateMap drops corrupt entries and enforces entry cap', () => {
  assert.deepEqual(validateExamDateMap(null), {});
  assert.deepEqual(validateExamDateMap([]), {});
  assert.deepEqual(
    validateExamDateMap({
      'deck-1': '2026-06-10',
      'deck-bad': '2026-02-30',
      '': '2026-06-11',
      'deck-num': 123,
    }),
    { 'deck-1': '2026-06-10' }
  );

  const oversized: Record<string, string> = {};
  for (let i = 0; i < MAX_EXAM_DATE_ENTRIES + 25; i++) {
    oversized[`deck-${i}`] = '2026-06-15';
  }
  const validated = validateExamDateMap(oversized);
  assert.equal(Object.keys(validated).length, MAX_EXAM_DATE_ENTRIES);
});

test('setDeckExamDate preserves numeric deck IDs at capacity and resists prototype keys', () => {
  // Fill map to exact capacity with string keys
  let full: Record<string, string> = {};
  for (let i = 0; i < MAX_EXAM_DATE_ENTRIES; i++) {
    full[`deck-${i}`] = '2026-06-15';
  }
  // Inserting a numeric key ("42") at capacity must retain "42" despite JS integer-key ordering
  const afterNumeric = setDeckExamDate(full, '42', '2026-07-01');
  assert.equal(Object.keys(afterNumeric).length, MAX_EXAM_DATE_ENTRIES);
  assert.equal(getDeckExamDate(afterNumeric, '42'), '2026-07-01');

  // NB-15: An existing numeric deck with a LATER exam date is never evicted ahead
  // of a string deck with an OLDER/past exam date when another entry is added.
  const mixed: Record<string, string> = { '42': '2027-06-20', 'deck-oldest': '2025-01-10' };
  for (let i = 0; i < MAX_EXAM_DATE_ENTRIES - 2; i++) {
    mixed[`deck-${i}`] = '2026-06-15';
  }
  const afterExtra = setDeckExamDate(mixed, 'deck-new', '2027-01-15');
  assert.equal(Object.keys(afterExtra).length, MAX_EXAM_DATE_ENTRIES);
  assert.equal(getDeckExamDate(afterExtra, '42'), '2027-06-20');
  assert.equal(getDeckExamDate(afterExtra, 'deck-new'), '2027-01-15');
  assert.equal(getDeckExamDate(afterExtra, 'deck-oldest'), null);

  // Reserved prototype keys map to fallback or are dropped during validation
  assert.equal(resolveExamDeckKey('__proto__'), FALLBACK_DECK_KEY);
  assert.equal(resolveExamDeckKey('constructor'), FALLBACK_DECK_KEY);
  assert.equal(resolveExamDeckKey('prototype'), FALLBACK_DECK_KEY);

  const sanitized = validateExamDateMap(
    JSON.parse('{"__proto__":"2026-06-15","constructor":"2026-06-15","ok":"2026-06-20"}')
  );
  assert.deepEqual(sanitized, { ok: '2026-06-20' });

  // Inherited Object.prototype property names like "toString" must not look present on empty map
  const empty: Record<string, string> = {};
  assert.equal(getDeckExamDate(empty, 'toString'), null);
  assert.equal(setDeckExamDate(empty, 'toString', null), empty);
  assert.equal(removeDeckExamDate(empty, 'toString'), empty);
});

test('storage persistence respects isRestoreBlocked() and stays outside backup DATA_STORAGE_KEYS', () => {
  // Invariant: exam dates live in their own separate key, never inside DATA_STORAGE_KEYS
  const backupKeys = Object.values(DATA_STORAGE_KEYS) as string[];
  assert.equal(backupKeys.includes(EXAM_DATES_STORAGE_KEY), false);

  const mockStorage = createMockStorage();
  assert.equal(saveExamDates({ 'deck-1': '2026-06-15' }, mockStorage), true);
  assert.deepEqual(loadExamDates(mockStorage), { 'deck-1': '2026-06-15' });

  // While restoreBlocked is true, saves must be blocked and leave storage untouched
  setRestoreBlocked(true);
  try {
    assert.equal(saveExamDates({ 'deck-1': '2026-07-01' }, mockStorage), false);
    assert.deepEqual(loadExamDates(mockStorage), { 'deck-1': '2026-06-15' });
  } finally {
    setRestoreBlocked(false);
  }

  // Corrupt JSON in storage degrades safely to empty map
  mockStorage.setItem(EXAM_DATES_STORAGE_KEY, '{broken json');
  assert.deepEqual(loadExamDates(mockStorage), {});
});

test('exam countdown feeds computeExamReadinessPrediction cleanly across horizons', () => {
  const pool: PoolQuestion[] = Array.from({ length: 8 }, (_, i) => ({
    id: `q-${i + 1}`,
    conceptId: `c-${i + 1}`,
    topic: i < 4 ? 'Algorithms' : 'Systems',
    elo: 1000 + (i % 3) * 150,
    isMultiSelect: false,
    question: `Question ${i + 1}?`,
    codeSnippet: null,
    options: ['A', 'B', 'C', 'D'],
    correctIndices: [0],
    explanation: 'Explanation.',
  }));

  const progress = createInitialProgress(['Algorithms', 'Systems']);
  progress.totalAnswered = 12;
  progress.totalCorrect = 9;
  progress.topicStats.Algorithms.answered = 6;
  progress.topicStats.Algorithms.correct = 5;
  progress.topicStats.Systems.answered = 6;
  progress.topicStats.Systems.correct = 4;

  const now = new Date(2026, 4, 1); // 2026-05-01
  const countdown = computeExamCountdown('2026-05-15', now);
  assert.ok(countdown);
  assert.equal(countdown.predictionDays, 14);

  const predToday = computeExamReadinessPrediction(pool, progress, 0);
  const predExamDay = computeExamReadinessPrediction(
    pool,
    progress,
    countdown.predictionDays
  );
  assert.equal(Number.isFinite(predExamDay.expectedGrade20), true);
  assert.ok(predExamDay.expectedGrade20 >= 0 && predExamDay.expectedGrade20 <= 20);
  assert.ok(
    predExamDay.expectedGrade20 <= predToday.expectedGrade20,
    'without study, exam-day score should not exceed today score'
  );
});
