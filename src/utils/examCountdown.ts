/**
 * Exam Countdown (`J-X`) Mode — per-deck exam date persistence & countdown math.
 *
 * Stored separately under `elo_drill_exam_dates_v1` (strictly outside
 * `backup.ts` / `DATA_STORAGE_KEYS` allowlist) and respects `isRestoreBlocked()`
 * so a backup restore can never be clobbered by stale UI writes.
 */

import { isRestoreBlocked } from '../engine/storage';

export const EXAM_DATES_STORAGE_KEY = 'elo_drill_exam_dates_v1';
export const MAX_EXAM_DATE_ENTRIES = 200;
export const MAX_EXAM_HORIZON_DAYS = 365;
export const FALLBACK_DECK_KEY = '__active_pool__';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_EXAM_YEAR = 1970;
const MAX_EXAM_YEAR = 2100;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export type ExamDateMap = Record<string, string>;

export type ExamCountdownStatus = 'upcoming' | 'today' | 'passed';

export interface ExamCountdownInfo {
  examDate: string;
  /** Signed calendar days from local today to `examDate` (>0 future, 0 today, <0 past). */
  daysUntilExam: number;
  /** Non-negative horizon clamped to [0, MAX_EXAM_HORIZON_DAYS] for FSRS-6 prediction. */
  predictionDays: number;
  status: ExamCountdownStatus;
  /** Compact French/international countdown code: `J-12`, `J-0`, or `J+3`. */
  code: string;
}

/**
 * Strictly validate an ISO calendar date string (`YYYY-MM-DD`).
 * Rejects impossible dates like `2026-02-30` or `2026-13-01`.
 */
export function isValidExamDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_EXAM_YEAR || year > MAX_EXAM_YEAR || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Return local calendar date formatted as `YYYY-MM-DD`.
 */
export function getTodayIsoDate(now: Date = new Date()): string {
  const y = String(now.getFullYear()).padStart(4, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Compute exact integer calendar days from local `now` to `examDate` (`YYYY-MM-DD`).
 * Uses UTC midnight projection of both local calendar tuples so DST transitions
 * (23h / 25h days) never shift the day count by ±1.
 */
export function computeDaysUntilExam(
  examDate: string,
  now: Date = new Date()
): number | null {
  if (!isValidExamDate(examDate)) return null;
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return null;

  const [, yStr, mStr, dStr] = ISO_DATE_RE.exec(examDate)!;
  const examUtcMs = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr));
  const todayUtcMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((examUtcMs - todayUtcMs) / 86_400_000);
}

/**
 * Format compact `J-X` / `J-0` / `J+X` countdown label.
 */
export function formatCountdownCode(daysUntilExam: number): string {
  if (daysUntilExam > 0) return `J-${daysUntilExam}`;
  if (daysUntilExam === 0) return 'J-0';
  return `J+${Math.abs(daysUntilExam)}`;
}

/**
 * Derive full countdown metadata from an optional ISO exam date.
 */
export function computeExamCountdown(
  examDate: string | null | undefined,
  now: Date = new Date()
): ExamCountdownInfo | null {
  if (!examDate || !isValidExamDate(examDate)) return null;
  const daysUntilExam = computeDaysUntilExam(examDate, now);
  if (daysUntilExam === null) return null;

  const status: ExamCountdownStatus =
    daysUntilExam > 0 ? 'upcoming' : daysUntilExam === 0 ? 'today' : 'passed';
  const predictionDays =
    daysUntilExam <= 0 ? 0 : Math.min(daysUntilExam, MAX_EXAM_HORIZON_DAYS);

  return {
    examDate,
    daysUntilExam,
    predictionDays,
    status,
    code: formatCountdownCode(daysUntilExam),
  };
}

/**
 * Normalize a deck identifier to a safe map key.
 */
export function resolveExamDeckKey(deckId: string | null | undefined): string {
  if (typeof deckId === 'string') {
    const trimmed = deckId.trim().slice(0, 160);
    if (trimmed.length > 0 && !FORBIDDEN_KEYS.has(trimmed)) return trimmed;
  }
  return FALLBACK_DECK_KEY;
}

/**
 * Validate and sanitize a persisted `ExamDateMap`, dropping malformed entries.
 */
export function validateExamDateMap(raw: unknown): ExamDateMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: ExamDateMap = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim().slice(0, 160);
    if (!cleanKey || FORBIDDEN_KEYS.has(cleanKey) || !isValidExamDate(val)) continue;
    out[cleanKey] = val;
    count += 1;
    if (count >= MAX_EXAM_DATE_ENTRIES) break;
  }
  return out;
}

export function getDeckExamDate(
  map: ExamDateMap,
  deckId: string | null | undefined
): string | null {
  const key = resolveExamDeckKey(deckId);
  if (!hasOwn(map, key)) return null;
  const val = map[key];
  return isValidExamDate(val) ? val : null;
}

export function setDeckExamDate(
  map: ExamDateMap,
  deckId: string | null | undefined,
  examDate: string | null
): ExamDateMap {
  const key = resolveExamDeckKey(deckId);
  if (examDate === null || examDate.trim() === '') {
    if (!hasOwn(map, key)) return map;
    const next = { ...map };
    delete next[key];
    return next;
  }
  const cleanDate = examDate.trim();
  if (!isValidExamDate(cleanDate)) return map;

  const next: ExamDateMap = { ...map, [key]: cleanDate };
  const keys = Object.keys(next);
  if (keys.length > MAX_EXAM_DATE_ENTRIES) {
    // Always preserve the newly updated `key`, and evict the oldest/earliest
    // exam dates first (ISO YYYY-MM-DD sorts chronologically) so numeric deck
    // IDs are never unfairly evicted ahead of older string keys (NB-15).
    const otherKeys = keys.filter((k) => k !== key);
    otherKeys.sort((a, b) => {
      const da = next[a];
      const db = next[b];
      if (da !== db) return da < db ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const keptOthers = otherKeys.slice(
      Math.max(0, otherKeys.length - (MAX_EXAM_DATE_ENTRIES - 1))
    );
    const trimmed: ExamDateMap = {};
    for (const k of keptOthers) {
      trimmed[k] = next[k];
    }
    trimmed[key] = cleanDate;
    return trimmed;
  }
  return next;
}

export function removeDeckExamDate(map: ExamDateMap, deckId: string): ExamDateMap {
  const key = resolveExamDeckKey(deckId);
  if (!hasOwn(map, key)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

export function loadExamDates(
  storage?: Pick<Storage, 'getItem'> | null
): ExamDateMap {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!target) return {};
    const raw = target.getItem(EXAM_DATES_STORAGE_KEY);
    if (!raw) return {};
    return validateExamDateMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveExamDates(
  map: ExamDateMap,
  storage?: Pick<Storage, 'setItem'> | null
): boolean {
  if (isRestoreBlocked()) return false;
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!target) return false;
    target.setItem(EXAM_DATES_STORAGE_KEY, JSON.stringify(validateExamDateMap(map)));
    return true;
  } catch {
    return false;
  }
}
