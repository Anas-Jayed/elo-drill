import type {
  ConceptStats,
  DifficultyMode,
  NeuralModelState,
  PersistedPool,
  SavedDeck,
  TopicStats,
  UserProgress,
} from '../types/quiz';
import { createInitialNeuralModel } from './neuralPredictor';

const VALID_DIFFICULTY_MODES: DifficultyMode[] = ['adaptive', 'easy', 'medium', 'hard'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function migrateTopicStats(raw: unknown): Record<string, TopicStats> {
  const source = (isPlainObject(raw) ? raw : {}) as Record<string, Partial<TopicStats>>;
  const result: Record<string, TopicStats> = {};
  for (const [topic, stat] of Object.entries(source)) {
    if (!isPlainObject(stat) || typeof stat.elo !== 'number') continue;
    result[topic] = {
      elo: stat.elo,
      answered: typeof stat.answered === 'number' ? stat.answered : 0,
      correct: typeof stat.correct === 'number' ? stat.correct : 0,
      lastAskedAt: typeof stat.lastAskedAt === 'number' ? stat.lastAskedAt : 0,
      // Phase-1 optional fields (backward-compatible defaults for legacy data)
      rd: typeof stat.rd === 'number' ? stat.rd : undefined,
      stability: typeof stat.stability === 'number' ? stat.stability : undefined,
      recentAccuracy:
        typeof stat.recentAccuracy === 'number' ? stat.recentAccuracy : undefined,
    };
  }
  return result;
}

function migrateConceptStats(raw: unknown): Record<string, ConceptStats> {
  if (!isPlainObject(raw)) return {};
  const result: Record<string, ConceptStats> = {};
  for (const [conceptId, stat] of Object.entries(raw)) {
    if (!isPlainObject(stat) || typeof stat.elo !== 'number') continue;
    result[conceptId] = {
      conceptId: typeof stat.conceptId === 'string' ? stat.conceptId : conceptId,
      topic: typeof stat.topic === 'string' ? stat.topic : '',
      elo: stat.elo,
      rd: typeof stat.rd === 'number' ? stat.rd : 220,
      attempts: typeof stat.attempts === 'number' ? stat.attempts : 0,
      correct: typeof stat.correct === 'number' ? stat.correct : 0,
      streak: typeof stat.streak === 'number' ? stat.streak : 0,
      stability: typeof stat.stability === 'number' ? stat.stability : 3,
      lastSeenAt: typeof stat.lastSeenAt === 'number' ? stat.lastSeenAt : 0,
      struggleCount: typeof stat.struggleCount === 'number' ? stat.struggleCount : 0,
      avgTimeRatio: typeof stat.avgTimeRatio === 'number' ? stat.avgTimeRatio : 1,
      // Phase-2 optional fields (backward-compatible defaults for legacy data)
      fsrsDifficulty:
        typeof stat.fsrsDifficulty === 'number' && Number.isFinite(stat.fsrsDifficulty)
          ? stat.fsrsDifficulty
          : undefined,
      lastSeenTimestamp:
        typeof stat.lastSeenTimestamp === 'number' && Number.isFinite(stat.lastSeenTimestamp)
          ? stat.lastSeenTimestamp
          : undefined,
    };
  }
  return result;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function migrateReplayBuffer(raw: unknown): NeuralModelState['replayBuffer'] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (s): s is NonNullable<NeuralModelState['replayBuffer']>[number] =>
        Boolean(s) &&
        typeof s === 'object' &&
        Array.isArray((s as { x?: unknown }).x) &&
        (s as { x: unknown[] }).x.length === 14 &&
        typeof (s as { y?: unknown }).y === 'number'
    )
    .slice(-32);
}

/**
 * Migrate a persisted NeuralModelState: keep trained weights when the object
 * is structurally valid, and cleanly fill in the Phase-2 fields
 * (replayBuffer, IRT A/B trackers, Brier EMAs, driftGate, pretrainedSource)
 * that older app versions never wrote.
 */
function migrateNeuralModelState(raw: unknown): NeuralModelState {
  if (!isPlainObject(raw)) return createInitialNeuralModel();
  const candidate = raw as unknown as Partial<NeuralModelState>;
  const valid =
    candidate.version === 1 &&
    candidate.inputDim === 14 &&
    candidate.hiddenDim === 16 &&
    Array.isArray(candidate.w1) &&
    candidate.w1.length === 16 &&
    Array.isArray(candidate.w2) &&
    candidate.w2.length === 2 &&
    Array.isArray(candidate.b1) &&
    Array.isArray(candidate.b2) &&
    Array.isArray(candidate.m) &&
    Array.isArray(candidate.v) &&
    typeof candidate.step === 'number' &&
    typeof candidate.samplesTrained === 'number';
  if (!valid) return createInitialNeuralModel();

  // Preserve existing trained weights; fill Phase-2 defaults for legacy data.
  // Legacy models were trained online from a random init, so their honest
  // provenance is 'random-init' (keeps the samplesTrained warmup ramp).
  // The structural `valid` check above guarantees all required fields exist.
  const driftGate = finiteNumber(candidate.driftGate);
  return {
    ...(candidate as NeuralModelState),
    pretrainedSource:
      typeof candidate.pretrainedSource === 'string' && candidate.pretrainedSource.length > 0
        ? candidate.pretrainedSource
        : 'random-init',
    replayBuffer: migrateReplayBuffer(candidate.replayBuffer),
    sumIrtBrier: finiteNumber(candidate.sumIrtBrier) ?? 0,
    sumIrtLogLoss: finiteNumber(candidate.sumIrtLogLoss) ?? 0,
    recentNeuralBrierEma: finiteNumber(candidate.recentNeuralBrierEma) ?? 0.22,
    recentIrtBrierEma: finiteNumber(candidate.recentIrtBrierEma) ?? 0.22,
    driftGate:
      driftGate !== undefined ? Math.min(1.0, Math.max(0.15, driftGate)) : 1.0,
  };
}

/**
 * Safely migrate a legacy persisted UserProgress object (from older app
 * versions) into the Phase-1 schema, preserving all existing data.
 */
export function migrateUserProgress(parsed: Partial<UserProgress>): UserProgress {
  const difficultyMode = VALID_DIFFICULTY_MODES.includes(
    parsed.difficultyMode as DifficultyMode
  )
    ? (parsed.difficultyMode as DifficultyMode)
    : 'adaptive';

  return {
    topicStats: migrateTopicStats(parsed.topicStats),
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
    // --- Phase-1 fields with safe legacy defaults ---
    conceptStats: migrateConceptStats(parsed.conceptStats),
    answerHistory: Array.isArray(parsed.answerHistory)
      ? parsed.answerHistory.slice(-500)
      : [],
    neuralModel: migrateNeuralModelState(parsed.neuralModel),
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
    };
  } catch {
    return { questions: [], sources: [] };
  }
}

export function savePersistedPool(pool: PersistedPool): { ok: boolean; error?: string } {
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
      const eloSum = stats.reduce((s, st) => s + (typeof st?.elo === 'number' ? st.elo : 1000), 0);
      const avgElo = stats.length > 0 ? Math.round(eloSum / stats.length) : 1000;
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
