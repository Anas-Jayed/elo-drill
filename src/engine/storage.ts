import {
  CURRENT_SCHEDULER_VERSION,
  INITIAL_TOPIC_ELO,
  TIMING_SCALE_VERSION,
  type ConceptStats,
  type ConceptStatus,
  type DifficultyMode,
  type PersistedPool,
  type PoolQuestion,
  type SavedDeck,
  type TopicStats,
  type UserProgress,
} from '../types/quiz';
import {
  createInitialProgress,
  extractTopics,
  syncProgressWithPool,
} from './adaptiveEngine';
import { isValidLogPosterior, summarizeEapPosterior } from './psychometrics';
import { validateMistakeStore, type MistakeStore } from './mistakeNotebook';

const VALID_DIFFICULTY_MODES: DifficultyMode[] = ['adaptive', 'easy', 'medium', 'hard'];
const VALID_CONCEPT_STATUSES = new Set<ConceptStatus>([
  'unseen',
  'promising',
  'needs_review',
  'priority_review',
  'recovered_assisted',
  'recovered',
  'retained',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function migrateTopicStats(
  raw: unknown,
  isV2State: boolean
): Record<string, TopicStats> {
  const source = (isPlainObject(raw) ? raw : {}) as Record<string, Partial<TopicStats>>;
  const result: Record<string, TopicStats> = {};
  for (const [topic, stat] of Object.entries(source)) {
    if (!isPlainObject(stat) || typeof stat.elo !== 'number') continue;
    const migrated: TopicStats = {
      elo: stat.elo,
      answered: typeof stat.answered === 'number' ? stat.answered : 0,
      correct: typeof stat.correct === 'number' ? stat.correct : 0,
      lastAskedAt: typeof stat.lastAskedAt === 'number' ? stat.lastAskedAt : 0,
      // Phase-1 / v2 optional fields (validated on hydration)
      rd: typeof stat.rd === 'number' && Number.isFinite(stat.rd) ? stat.rd : undefined,
      stability:
        typeof stat.stability === 'number' && Number.isFinite(stat.stability)
          ? stat.stability
          : undefined,
      recentAccuracy:
        typeof stat.recentAccuracy === 'number' && Number.isFinite(stat.recentAccuracy)
          ? stat.recentAccuracy
          : undefined,
    };
    // Only carry forward canonical v2 EAP posteriors (either whole state is v2 or
    // this topic already produced a canonical v2 posterior); legacy v1 posteriors
    // were estimated under a=1, old outcome-dependent weights, and old priors.
    const hasCanonicalPosterior = isV2State || stat.eapModelVersion === 2;
    if (hasCanonicalPosterior && isValidLogPosterior(stat.eapLogPost)) {
      const logPost = [...stat.eapLogPost];
      const summary = summarizeEapPosterior(logPost);
      migrated.eapLogPost = logPost;
      migrated.eapModelVersion = 2;
      // Enforce single-source-of-truth immediately on hydration
      migrated.elo = summary.elo;
      migrated.rd = summary.eloSe;
    }
    if (
      typeof stat.lastAnsweredTimestamp === 'number' &&
      Number.isFinite(stat.lastAnsweredTimestamp) &&
      stat.lastAnsweredTimestamp > 0
    ) {
      migrated.lastAnsweredTimestamp = stat.lastAnsweredTimestamp;
    }
    if (
      typeof stat.lastDiffusionAt === 'number' &&
      Number.isFinite(stat.lastDiffusionAt) &&
      stat.lastDiffusionAt > 0
    ) {
      migrated.lastDiffusionAt = stat.lastDiffusionAt;
    } else if (migrated.lastAnsweredTimestamp !== undefined) {
      // Seed diffusion anchor from last valid answer timestamp so idle time survives excluded attempts
      migrated.lastDiffusionAt = migrated.lastAnsweredTimestamp;
    }
    result[topic] = migrated;
  }
  return result;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function migrateConceptStats(raw: unknown): Record<string, ConceptStats> {
  if (!isPlainObject(raw)) return {};
  const result: Record<string, ConceptStats> = {};
  for (const [conceptId, stat] of Object.entries(raw)) {
    if (!isPlainObject(stat)) continue;
    // Accept both v2 records (without elo/rd) and legacy v1 records (with elo)
    if (typeof stat.attempts !== 'number' && typeof stat.elo !== 'number') continue;
    const scoreSum = finiteNumber(stat.scoreSum);
    const informationSum =
      typeof stat.informationSum === 'number' &&
      Number.isFinite(stat.informationSum) &&
      stat.informationSum >= 0
        ? stat.informationSum
        : undefined;
    const independentAttempts = nonNegativeInt(stat.independentAttempts);
    const independentCorrect = nonNegativeInt(stat.independentCorrect);
    const consecutiveFailures = nonNegativeInt(stat.consecutiveFailures);
    const separatedSuccessCount = nonNegativeInt(stat.separatedSuccessCount);
    const lastIndependentAtMs = finitePositive(stat.lastIndependentAtMs);
    const lastIndependentSuccessAtMs = finitePositive(stat.lastIndependentSuccessAtMs);
    const lastFailureAtMs = finitePositive(stat.lastFailureAtMs);
    const lastFeedbackAtMs = finitePositive(stat.lastFeedbackAtMs);
    const status =
      typeof stat.status === 'string' &&
      VALID_CONCEPT_STATUSES.has(stat.status as ConceptStatus)
        ? (stat.status as ConceptStatus)
        : undefined;
    const legacyElo = finiteNumber(stat.elo);
    const legacyRd = finiteNumber(stat.rd);

    result[conceptId] = {
      conceptId: typeof stat.conceptId === 'string' ? stat.conceptId : conceptId,
      topic: typeof stat.topic === 'string' ? stat.topic : '',
      attempts: typeof stat.attempts === 'number' && Number.isFinite(stat.attempts) ? stat.attempts : 0,
      correct: typeof stat.correct === 'number' && Number.isFinite(stat.correct) ? stat.correct : 0,
      streak: typeof stat.streak === 'number' && Number.isFinite(stat.streak) ? stat.streak : 0,
      stability:
        typeof stat.stability === 'number' && Number.isFinite(stat.stability)
          ? stat.stability
          : 3,
      lastSeenAt:
        typeof stat.lastSeenAt === 'number' && Number.isFinite(stat.lastSeenAt)
          ? stat.lastSeenAt
          : 0,
      struggleCount:
        typeof stat.struggleCount === 'number' && Number.isFinite(stat.struggleCount)
          ? stat.struggleCount
          : 0,
      avgTimeRatio:
        typeof stat.avgTimeRatio === 'number' && Number.isFinite(stat.avgTimeRatio)
          ? stat.avgTimeRatio
          : 1,
      fsrsDifficulty: finiteNumber(stat.fsrsDifficulty),
      lastSeenTimestamp: finitePositive(stat.lastSeenTimestamp),
      ...(scoreSum !== undefined ? { scoreSum } : {}),
      ...(informationSum !== undefined ? { informationSum } : {}),
      ...(independentAttempts !== undefined ? { independentAttempts } : {}),
      ...(independentCorrect !== undefined ? { independentCorrect } : {}),
      ...(consecutiveFailures !== undefined ? { consecutiveFailures } : {}),
      ...(separatedSuccessCount !== undefined ? { separatedSuccessCount } : {}),
      ...(lastIndependentAtMs !== undefined ? { lastIndependentAtMs } : {}),
      ...(lastIndependentSuccessAtMs !== undefined ? { lastIndependentSuccessAtMs } : {}),
      ...(lastFailureAtMs !== undefined ? { lastFailureAtMs } : {}),
      ...(lastFeedbackAtMs !== undefined ? { lastFeedbackAtMs } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(legacyElo !== undefined ? { elo: legacyElo } : {}),
      ...(legacyRd !== undefined ? { rd: legacyRd } : {}),
    };
  }
  return result;
}

function migrateFeedbackExposure(raw: unknown): Record<string, number> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const result: Record<string, number> = {};
  let hasEntries = false;
  for (const [conceptId, ts] of Object.entries(raw)) {
    const validTs = finitePositive(ts);
    if (validTs !== undefined) {
      result[conceptId] = validTs;
      hasEntries = true;
    }
  }
  return hasEntries ? result : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Safely migrate a persisted UserProgress object into the current schema.
 *
 * - For canonical v2 state (`engineStateVersion === 2`): preserves valid EAP
 *   posteriors and immediately re-derives `elo` and `rd` from EAP so hydrated
 *   display metrics strictly obey the single-source-of-truth contract.
 * - For legacy v1/unversioned state: preserves historical `answerHistory` and
 *   topic metadata, discards disabled `neuralModel` buffers and incompatible v1
 *   EAP posteriors (`a = 1`, outcome-dependent weights), seeds `lastDiffusionAt`
 *   from `lastAnsweredTimestamp`, and does NOT falsely stamp `engineStateVersion: 2`
 *   (full chronological history replay arrives in Step 6).
 */
export function migrateUserProgress(parsed: Partial<UserProgress>): UserProgress {
  const difficultyMode = VALID_DIFFICULTY_MODES.includes(
    parsed.difficultyMode as DifficultyMode
  )
    ? (parsed.difficultyMode as DifficultyMode)
    : 'adaptive';

  const personalSpeedTau = finiteNumber(parsed.personalSpeedTau);
  // Idea #1 (expected-time recalibration): taus learned under an older
  // expected-time scale would make Blitz par times and ratio-based
  // classification systematically wrong, so reset personalSpeedTau to 0
  // EXACTLY ONCE, gated by the timingScaleVersion marker (absent = v1).
  // The EWMA in updatePersonalSpeedTau is stateless per update, so there is
  // no separate tau sample counter to reset.
  const storedTimingScaleVersion =
    typeof parsed.timingScaleVersion === 'number' && Number.isFinite(parsed.timingScaleVersion)
      ? parsed.timingScaleVersion
      : 1;
  const timingScaleVersion = Math.max(storedTimingScaleVersion, TIMING_SCALE_VERSION);
  const effectivePersonalSpeedTau =
    storedTimingScaleVersion < TIMING_SCALE_VERSION && personalSpeedTau !== undefined
      ? 0
      : personalSpeedTau;
  const engineStateVersion = finiteNumber(parsed.engineStateVersion);
  const isV2State = engineStateVersion === 2;
  const feedbackExposureAtMs = migrateFeedbackExposure(parsed.feedbackExposureAtMs);

  return {
    topicStats: migrateTopicStats(parsed.topicStats, isV2State),
    seenQuestionIds: Array.isArray(parsed.seenQuestionIds) ? parsed.seenQuestionIds : [],
    questionStats:
      parsed.questionStats && typeof parsed.questionStats === 'object'
        ? parsed.questionStats
        : {},
    retryQueue: Array.isArray(parsed.retryQueue) ? parsed.retryQueue : [],
    questionNumber:
      typeof parsed.questionNumber === 'number' && parsed.questionNumber >= 1
        ? parsed.questionNumber
        : 1,
    totalAnswered: typeof parsed.totalAnswered === 'number' ? parsed.totalAnswered : 0,
    totalCorrect: typeof parsed.totalCorrect === 'number' ? parsed.totalCorrect : 0,
    lastTopic: typeof parsed.lastTopic === 'string' ? parsed.lastTopic : null,
    consecutiveTopicCount:
      typeof parsed.consecutiveTopicCount === 'number' ? parsed.consecutiveTopicCount : 0,
    lastConceptId: typeof parsed.lastConceptId === 'string' ? parsed.lastConceptId : null,
    lastQuestionId:
      typeof parsed.lastQuestionId === 'string' ? parsed.lastQuestionId : null,
    skippedQuestionIds: Array.isArray(parsed.skippedQuestionIds)
      ? parsed.skippedQuestionIds
      : [],
    conceptStats: migrateConceptStats(parsed.conceptStats),
    ...(feedbackExposureAtMs !== undefined ? { feedbackExposureAtMs } : {}),
    answerHistory: Array.isArray(parsed.answerHistory)
      ? parsed.answerHistory.slice(-500)
      : [],
    ...(engineStateVersion !== undefined ? { engineStateVersion } : {}),
    ...(effectivePersonalSpeedTau !== undefined
      ? { personalSpeedTau: effectivePersonalSpeedTau }
      : {}),
    timingScaleVersion,
    // Legacy persisted state without `schedulerVersion` silently migrates to
    // the current scheduler (same treatment as `timingScaleVersion`); any
    // present-but-unrecognized value is also re-stamped.
    schedulerVersion:
      parsed.schedulerVersion === CURRENT_SCHEDULER_VERSION
        ? parsed.schedulerVersion
        : CURRENT_SCHEDULER_VERSION,
    // v2 Step 5 B2: committed exam form ids (idempotency anchors), sanitised
    // to non-empty strings and capped at the latest 50.
    ...(Array.isArray(parsed.committedExamFormIds)
      ? (() => {
          const ids = parsed.committedExamFormIds
            .filter((v): v is string => typeof v === 'string' && v.length > 0)
            .slice(-50);
          return ids.length > 0 ? { committedExamFormIds: ids } : {};
        })()
      : {}),
    difficultyMode,
    currentStreak:
      typeof parsed.currentStreak === 'number' && Number.isFinite(parsed.currentStreak)
        ? parsed.currentStreak
        : 0,
    bestStreak:
      typeof parsed.bestStreak === 'number' && Number.isFinite(parsed.bestStreak)
        ? parsed.bestStreak
        : 0,
  };
}

const POOL_STORAGE_KEY = 'se_drill_local_pool_v1';
const PROGRESS_STORAGE_KEY = 'se_drill_local_progress_v1';
const SAVED_DECKS_STORAGE_KEY = 'elo_drill_saved_decks_v1';
const DECK_PROGRESS_MAP_KEY = 'elo_drill_deck_progress_v1';
const ACTIVE_DECK_ID_KEY = 'elo_drill_active_deck_id_v1';
const SUBJECT_CATEGORIES_KEY = 'elo_drill_subject_categories_v1';

export function loadPersistedPool(): PersistedPool {
  try {
    const raw = window.localStorage.getItem(POOL_STORAGE_KEY);
    if (!raw) return { questions: [], sources: [] };
    const parsed = JSON.parse(raw) as Partial<PersistedPool>;
    if (!Array.isArray(parsed.questions)) return { questions: [], sources: [] };
    return {
      questions: parsed.questions,
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      ...(isPlainObject(parsed.chapterNotes)
        ? { chapterNotes: parsed.chapterNotes as Record<string, string[]> }
        : {}),
      ...(isPlainObject(parsed.deckPackMeta)
        ? { deckPackMeta: parsed.deckPackMeta as PersistedPool['deckPackMeta'] }
        : {}),
      ...(isPlainObject(parsed.questionProvenance)
        ? { questionProvenance: parsed.questionProvenance as PersistedPool['questionProvenance'] }
        : {}),
    };
  } catch {
    return { questions: [], sources: [] };
  }
}

export function savePersistedPool(pool: PersistedPool): { ok: boolean; error?: string } {
  // Idea #7: no-op while a backup restore is in progress (deliberate block —
  // NO error string, so the storage-warning toast never fires for it).
  if (restoreBlocked) return { ok: false };
  try {
    window.localStorage.setItem(POOL_STORAGE_KEY, JSON.stringify(pool));
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Could not persist pool to localStorage: ${err.message}`
          : 'Could not persist pool to localStorage (storage quota exceeded).',
    };
  }
}

export function clearPersistedPool(): void {
  if (restoreBlocked) return;
  try {
    window.localStorage.removeItem(POOL_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function loadPersistedProgress(): UserProgress | null {
  try {
    const raw = window.localStorage.getItem(PROGRESS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UserProgress>;
    if (!parsed || typeof parsed !== 'object' || !parsed.topicStats) return null;
    return migrateUserProgress(parsed);
  } catch {
    return null;
  }
}

export function savePersistedProgress(
  progress: UserProgress
): { ok: boolean; error?: string } {
  if (restoreBlocked) return { ok: false };
  try {
    window.localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(progress));
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Could not persist progress: ${err.message}`
          : 'Could not persist progress (browser storage full).',
    };
  }
}

export function clearPersistedProgress(): void {
  if (restoreBlocked) return;
  try {
    window.localStorage.removeItem(PROGRESS_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function loadSavedDecks(): SavedDeck[] {
  try {
    const raw = window.localStorage.getItem(SAVED_DECKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (d): d is SavedDeck =>
        Boolean(d) &&
        typeof d.id === 'string' &&
        typeof d.name === 'string' &&
        Array.isArray(d.questions) &&
        d.questions.length > 0
    );
  } catch {
    return [];
  }
}

export function saveSavedDecks(decks: SavedDeck[]): { ok: boolean; error?: string } {
  if (restoreBlocked) return { ok: false };
  try {
    window.localStorage.setItem(SAVED_DECKS_STORAGE_KEY, JSON.stringify(decks));
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Could not save deck library: ${err.message}`
          : 'Could not save deck library (browser storage full).',
    };
  }
}

export function loadActiveDeckId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_DECK_ID_KEY);
  } catch {
    return null;
  }
}

export function saveActiveDeckId(deckId: string | null): void {
  if (restoreBlocked) return;
  try {
    if (deckId) {
      window.localStorage.setItem(ACTIVE_DECK_ID_KEY, deckId);
    } else {
      window.localStorage.removeItem(ACTIVE_DECK_ID_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function loadDeckProgress(deckId: string): UserProgress | null {
  try {
    const raw = window.localStorage.getItem(DECK_PROGRESS_MAP_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, Partial<UserProgress>>;
    const parsed = map[deckId];
    if (!parsed || typeof parsed !== 'object' || !parsed.topicStats) return null;
    return migrateUserProgress(parsed);
  } catch {
    return null;
  }
}

export function saveDeckProgress(
  deckId: string,
  progress: UserProgress
): { ok: boolean; error?: string } {
  if (restoreBlocked) return { ok: false };
  try {
    const raw = window.localStorage.getItem(DECK_PROGRESS_MAP_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, UserProgress>) : {};
    map[deckId] = progress;
    window.localStorage.setItem(DECK_PROGRESS_MAP_KEY, JSON.stringify(map));
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Could not persist deck progress: ${err.message}`
          : 'Could not persist deck progress (browser storage full).',
    };
  }
}

export function deleteDeckProgress(deckId: string): void {
  if (restoreBlocked) return;
  try {
    const raw = window.localStorage.getItem(DECK_PROGRESS_MAP_KEY);
    if (!raw) return;
    const map = JSON.parse(raw) as Record<string, UserProgress>;
    delete map[deckId];
    window.localStorage.setItem(DECK_PROGRESS_MAP_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors
  }
}

export function loadSubjectCategories(): string[] {
  try {
    const raw = window.localStorage.getItem(SUBJECT_CATEGORIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(trimmed);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function saveSubjectCategories(categories: string[]): void {
  if (restoreBlocked) return;
  try {
    window.localStorage.setItem(SUBJECT_CATEGORIES_KEY, JSON.stringify(categories));
  } catch {
    // Ignore storage errors
  }
}

export interface DeckProgressSummary {
  answered: number;
  accuracyPct: number;
  avgElo: number;
}

export function loadAllDeckProgressSummaries(): Record<string, DeckProgressSummary> {
  try {
    const raw = window.localStorage.getItem(DECK_PROGRESS_MAP_KEY);
    if (!raw) return {};
    const map = JSON.parse(raw) as Record<string, Partial<UserProgress>>;
    const out: Record<string, DeckProgressSummary> = {};
    for (const [deckId, prog] of Object.entries(map)) {
      if (!prog || typeof prog !== 'object') continue;
      const answered = typeof prog.totalAnswered === 'number' ? prog.totalAnswered : 0;
      const correct = typeof prog.totalCorrect === 'number' ? prog.totalCorrect : 0;
      const stats = prog.topicStats && typeof prog.topicStats === 'object' ? Object.values(prog.topicStats) : [];
      const eloSum = stats.reduce(
        (s, st) => s + (typeof st?.elo === 'number' ? st.elo : INITIAL_TOPIC_ELO),
        0
      );
      const avgElo = stats.length > 0 ? Math.round(eloSum / stats.length) : INITIAL_TOPIC_ELO;
      out[deckId] = {
        answered,
        accuracyPct: answered > 0 ? Math.round((correct / answered) * 100) : 0,
        avgElo,
      };
    }
    return out;
  } catch {
    return {};
  }
}

// --- Idea #4: Mistake notebook (separate compact store; answerHistory cap untouched) ---

const MISTAKES_STORAGE_KEY = 'elo_drill_mistakes_v1';

/**
 * Load the mistake notebook. Returns null when the key is absent or the stored
 * JSON is corrupt/unusable — callers may then re-seed (self-healing).
 * Never throws.
 */
export function loadMistakes(): MistakeStore | null {
  try {
    const raw = window.localStorage.getItem(MISTAKES_STORAGE_KEY);
    if (!raw) return null;
    return validateMistakeStore(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Save the mistake notebook. A failed save (quota, private mode) never blocks
 * an answer; returns success so callers can log/ignore deliberately.
 */
export function saveMistakes(store: MistakeStore): boolean {
  if (restoreBlocked) return false;
  try {
    window.localStorage.setItem(MISTAKES_STORAGE_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Idea #7 — backup/restore support (src/engine/backup.ts owns the orchestration)
// ---------------------------------------------------------------------------

/**
 * Restore-in-progress flag. Set by `restoreSnapshot` for the synchronous
 * write block; while set, EVERY saver/remover above is a no-op so no React
 * effect or late handler can overwrite restored data with stale in-memory
 * state before the page reload. Blocked savers return `{ ok: false }` WITHOUT
 * an error string (no false quota warning). The raw restore writer in
 * backup.ts bypasses these functions entirely.
 */
let restoreBlocked = false;

export function setRestoreBlocked(blocked: boolean): void {
  restoreBlocked = blocked;
}

export function isRestoreBlocked(): boolean {
  return restoreBlocked;
}

/**
 * Explicit allowlist of user-data keys for backups (ruling: future keys can
 * never leak into a backup). `elo_drill_lang_v1` (UI language preference,
 * src/utils/i18n.ts) is deliberately NOT part of it.
 */
export const DATA_STORAGE_KEYS = {
  pool: POOL_STORAGE_KEY,
  progress: PROGRESS_STORAGE_KEY,
  savedDecks: SAVED_DECKS_STORAGE_KEY,
  deckProgress: DECK_PROGRESS_MAP_KEY,
  activeDeckId: ACTIVE_DECK_ID_KEY,
  subjectCategories: SUBJECT_CATEGORIES_KEY,
  mistakes: MISTAKES_STORAGE_KEY,
} as const;

// ---------------------------------------------------------------------------
// Quota-safe hydration & deck-switch persistence (Opus 5.6 v1 audit Fixes 4-5)
// ---------------------------------------------------------------------------

/**
 * Reconcile per-deck progress and global progress on startup hydration.
 *
 * When a `QuotaExceededError` prevents `saveDeckProgress` from persisting the
 * latest answer while `savePersistedProgress` still succeeds, `globalRaw`
 * strictly extends `deckRaw`'s `answerHistory`. Prefer `global` ONLY when:
 * - `deck` has history and its last entry appears strictly before the end of
 *   `global`'s history, OR
 * - `deck` has no history yet, `global` has at least one answer for this pool,
 *   AND every raw entry in `globalRaw` belongs to `questions` (preventing
 *   cross-deck progress leakage).
 */
export function pickProgress(
  deckRaw: UserProgress | null,
  globalRaw: UserProgress | null,
  questions: PoolQuestion[]
): UserProgress | null {
  const deck = deckRaw ? syncProgressWithPool(deckRaw, questions) : null;
  const global = globalRaw ? syncProgressWithPool(globalRaw, questions) : null;
  if (!deck || !global) return deck ?? global;

  const d = deck.answerHistory;
  const g = global.answerHistory;
  if (d.length === 0) {
    const rawGlobalLen = Array.isArray(globalRaw?.answerHistory)
      ? globalRaw.answerHistory.length
      : 0;
    const allInPool = g.length === rawGlobalLen;
    return g.length > 0 && allInPool ? global : deck;
  }
  const at = g.findIndex((e) => e.id === d[d.length - 1].id);
  return at >= 0 && at < g.length - 1 ? global : deck;
}

export interface DeckSwitchPersistenceInput {
  outgoingDeckId: string | null;
  outgoingHasQuestions: boolean;
  outgoingProgress: UserProgress;
  incomingPool: PersistedPool;
  resolveTargetDeckId: () => string;
}

export interface DeckSwitchPersistenceResult {
  ok: boolean;
  targetDeckId?: string;
  nextProgress?: UserProgress;
  storageWarning?: string;
  abortedAt?: 'flush' | 'pool';
}

/**
 * Quota-safe persistence transaction for switching active decks.
 *
 * Ordering guarantees:
 * 1. Flush outgoing deck progress first; if that write fails, abort BEFORE
 *    mutating `savedDecks`, `pool`, `activeDeckId`, or global `progress`.
 * 2. Persist the incoming active pool; if that write fails, abort BEFORE
 *    calling `saveActiveDeckId` or overwriting global `progress`, leaving the
 *    previous deck active and intact on reload.
 * 3. Write `activeDeckId` immediately after the incoming pool write succeeds,
 *    then persist global and per-deck progress for the incoming deck.
 */
export function persistDeckSwitch(
  input: DeckSwitchPersistenceInput
): DeckSwitchPersistenceResult {
  if (input.outgoingDeckId && input.outgoingHasQuestions) {
    const flushRes = saveDeckProgress(input.outgoingDeckId, input.outgoingProgress);
    if (!flushRes.ok) {
      return {
        ok: false,
        abortedAt: 'flush',
        ...(isRestoreBlocked()
          ? {}
          : {
              storageWarning:
                flushRes.error ??
                'Could not save current deck progress (browser storage full). Deck switch cancelled to protect your progress.',
            }),
      };
    }
  }

  const targetDeckId = input.resolveTargetDeckId();
  const restored = loadDeckProgress(targetDeckId);
  const nextProgress = restored
    ? syncProgressWithPool(restored, input.incomingPool.questions)
    : createInitialProgress(extractTopics(input.incomingPool.questions));

  const poolRes = savePersistedPool(input.incomingPool);
  if (!poolRes.ok) {
    return {
      ok: false,
      abortedAt: 'pool',
      ...(isRestoreBlocked()
        ? {}
        : {
            storageWarning:
              poolRes.error ??
              'Could not save incoming deck (browser storage full). Previous deck kept active.',
          }),
    };
  }

  saveActiveDeckId(targetDeckId);
  const progressRes = savePersistedProgress(nextProgress);
  const deckSaveRes = saveDeckProgress(targetDeckId, nextProgress);

  const warnings: string[] = [];
  if (!progressRes.ok && !isRestoreBlocked()) {
    warnings.push(
      progressRes.error ?? 'Could not persist active progress (browser storage full).'
    );
  }
  if (!deckSaveRes.ok && !isRestoreBlocked()) {
    warnings.push(
      deckSaveRes.error ?? 'Could not persist deck progress (browser storage full).'
    );
  }

  return {
    ok: true,
    targetDeckId,
    nextProgress,
    ...(warnings.length > 0 ? { storageWarning: warnings[0] } : {}),
  };
}
