/**
 * Mistake Notebook — ranked idea #4 (Anas #9), Opus 5.6 ruling 2026-12-24.
 *
 * A compact, permanent per-question mistake record, separate from the heavy
 * answerHistory (whose 500-entry cap is NEVER raised). Stored fields only:
 * topic, concept, short question label, the TEXT of wrong-selected options
 * (<=160 chars each — no full option sets, explanations, code snippets or
 * telemetry), historical miss count, and miss/resolve timestamps.
 *
 * Keying is "Option D" — a content hash of the question itself: the same
 * question in two decks shares one entry, two different questions that happen
 * to share an id never merge, and editing a question's text/code/options
 * creates a new entry (acceptable per ruling). Options are sorted before
 * hashing, so display shuffles never change the key.
 *
 * Pure module: no storage access, no EAP/FSRS/question-selection side effects.
 * Persistence lives in storage.ts (loadMistakes/saveMistakes); wiring lives in
 * App.tsx.
 */

import type { AnswerHistoryEntry, PoolQuestion } from '../types/quiz';

export const MISTAKES_CAP = 1000;
export const RESOLVE_AFTER_MS = 12 * 60 * 60 * 1000;

export interface MistakeEntry {
  /** Content hash of the question (replaces questionId per ruling). */
  questionKey: string;
  conceptId?: string;
  topic: string;
  /** Question text, max 80 chars. Explanations can leak the answer — never used. */
  label: string;
  /** Text of the options selected on the last miss (max 160 chars each); [] if none. */
  lastWrongOptions: string[];
  /** Historical total; never decremented. */
  missCount: number;
  lastMissedAtMs: number;
  /** Set when a valid correct answer arrives >= RESOLVE_AFTER_MS after the last miss; a new miss clears it. */
  resolvedAtMs?: number;
}

export interface MistakeStore {
  version: 1;
  entries: MistakeEntry[];
}

export interface NotebookAnswer {
  questionKey: string;
  conceptId?: string;
  topic: string;
  questionText: string;
  /** Selected option TEXTS (not indices — display order doesn't matter for the key). */
  selectedOptions: string[];
  isCorrect: boolean;
  /** false = invalid/spam attempt (skipped); undefined counts as valid. */
  isValidAttempt?: boolean;
  atMs: number;
}

export const emptyMistakeStore = (): MistakeStore => ({ version: 1, entries: [] });

const truncate = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
};

const normProse = (s: string): string => s.normalize('NFC').replace(/\s+/g, ' ').trim();
const normCode = (s: string): string => s.replace(/\r\n?/g, '\n').trimEnd();

/** cyrb53: synchronous, non-cryptographic 53-bit hash (Opus ruling, verbatim). */
function hash53(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Options are sorted, so display order doesn't matter. */
export function questionKey(text: string, options: string[], code?: string): string {
  return hash53(JSON.stringify([
    normProse(text),
    normCode(code ?? ''),
    options.map(normProse).sort(),
  ]));
}

/** Unresolved first, then most recently missed. */
export function capEntries(entries: MistakeEntry[]): MistakeEntry[] {
  if (entries.length <= MISTAKES_CAP) return entries;
  return [...entries]
    .sort(
      (a, b) =>
        Number(a.resolvedAtMs !== undefined) - Number(b.resolvedAtMs !== undefined) ||
        b.lastMissedAtMs - a.lastMissedAtMs
    )
    .slice(0, MISTAKES_CAP);
}

export function recordAnswer(store: MistakeStore, a: NotebookAnswer): MistakeStore {
  if (a.isValidAttempt === false) return store;
  const prev = store.entries.find((e) => e.questionKey === a.questionKey);

  if (a.isCorrect) {
    if (
      !prev ||
      prev.resolvedAtMs !== undefined ||
      a.atMs - prev.lastMissedAtMs < RESOLVE_AFTER_MS
    )
      return store;
    return {
      version: 1,
      entries: store.entries.map((e) => (e === prev ? { ...e, resolvedAtMs: a.atMs } : e)),
    };
  }

  const next: MistakeEntry = {
    questionKey: a.questionKey,
    ...(a.conceptId ? { conceptId: a.conceptId } : {}),
    topic: a.topic,
    label: truncate(a.questionText, 80),
    lastWrongOptions: a.selectedOptions.map((o) => truncate(o, 160)),
    missCount: (prev?.missCount ?? 0) + 1,
    lastMissedAtMs: a.atMs,
  };
  return {
    version: 1,
    entries: capEntries([...store.entries.filter((e) => e !== prev), next]),
  };
}

export const seedFromHistory = (answers: NotebookAnswer[]): MistakeStore =>
  [...answers].sort((a, b) => a.atMs - b.atMs).reduce(recordAnswer, emptyMistakeStore());

export function mostMissedTopics(store: MistakeStore, limit = 5) {
  const byTopic = new Map<string, { topic: string; misses: number; lastMissedAtMs: number }>();
  for (const e of store.entries) {
    if (e.resolvedAtMs !== undefined) continue;
    const t = byTopic.get(e.topic) ?? { topic: e.topic, misses: 0, lastMissedAtMs: 0 };
    t.misses += e.missCount;
    t.lastMissedAtMs = Math.max(t.lastMissedAtMs, e.lastMissedAtMs);
    byTopic.set(e.topic, t);
  }
  return [...byTopic.values()]
    .sort((a, b) => b.misses - a.misses || b.lastMissedAtMs - a.lastMissedAtMs)
    .slice(0, limit);
}

export function mergeStores(a: MistakeStore, b: MistakeStore): MistakeStore {
  const byKey = new Map(a.entries.map((e) => [e.questionKey, e]));
  for (const e of b.entries) {
    const prev = byKey.get(e.questionKey);
    if (!prev) {
      byKey.set(e.questionKey, e);
      continue;
    }
    const latest = e.lastMissedAtMs > prev.lastMissedAtMs ? e : prev;
    // Keep a resolution only if it is valid for the latest miss
    const resolved = [prev.resolvedAtMs, e.resolvedAtMs].filter(
      (t): t is number => t !== undefined && t - latest.lastMissedAtMs >= RESOLVE_AFTER_MS
    );
    const { resolvedAtMs: _drop, ...rest } = latest;
    byKey.set(e.questionKey, {
      ...rest,
      missCount: Math.max(prev.missCount, e.missCount),
      ...(resolved.length ? { resolvedAtMs: Math.max(...resolved) } : {}),
    });
  }
  return { version: 1, entries: capEntries([...byKey.values()]) };
}

// --- Wiring helpers (pure; keep App.tsx thin and everything testable) ---

/**
 * Map a heavy history entry to a compact notebook answer. History stores
 * options in display order and selectedIndices in the same display space
 * (verified: isExactAnswerMatch(selectedIndices, rendered.correctIndices),
 * options: rendered.options), so options[idx] is exactly the selected text.
 */
export function historyEntryToNotebookAnswer(
  entry: AnswerHistoryEntry
): NotebookAnswer | null {
  if (!entry || typeof entry.questionText !== 'string' || !Array.isArray(entry.options)) {
    return null;
  }
  const selectedOptions: string[] = [];
  if (Array.isArray(entry.selectedIndices)) {
    for (const idx of entry.selectedIndices) {
      const text = entry.options[idx];
      if (typeof text === 'string') selectedOptions.push(text);
    }
  }
  return {
    questionKey: questionKey(
      entry.questionText,
      [...entry.options],
      entry.codeSnippet ?? undefined
    ),
    conceptId: entry.conceptId,
    topic: entry.topic,
    questionText: entry.questionText,
    selectedOptions,
    isCorrect: Boolean(entry.isCorrect),
    isValidAttempt: entry.isValidAttempt,
    atMs: entry.timestamp,
  };
}

/**
 * Seed from EVERY stored progress record (global key + each deck key). The
 * active deck may be saved under both keys; merging record-by-record with
 * higher-missCount winning avoids counting the same history twice. Unreadable
 * records (null/undefined) are skipped.
 */
export function buildSeedStore(
  histories: Array<AnswerHistoryEntry[] | null | undefined>
): MistakeStore {
  let store = emptyMistakeStore();
  for (const history of histories) {
    if (!Array.isArray(history)) continue;
    const answers: NotebookAnswer[] = [];
    for (const entry of history) {
      const answer = historyEntryToNotebookAnswer(entry);
      if (answer) answers.push(answer);
    }
    store = mergeStores(store, seedFromHistory(answers));
  }
  return store;
}

/** Memoizable Set of content keys for an active pool (view scoping). */
export function computePoolQuestionKeys(pool: PoolQuestion[]): Set<string> {
  const keys = new Set<string>();
  for (const q of pool) {
    if (!q || typeof q.question !== 'string' || !Array.isArray(q.options)) continue;
    keys.add(questionKey(q.question, [...q.options], q.codeSnippet ?? undefined));
  }
  return keys;
}

/** "Reset progress": remove ONLY the entries belonging to the given pool keys. */
export function removePoolEntries(store: MistakeStore, poolKeys: Set<string>): MistakeStore {
  return { version: 1, entries: store.entries.filter((e) => !poolKeys.has(e.questionKey)) };
}

/**
 * Validate untrusted JSON (localStorage or backup) into a MistakeStore,
 * dropping malformed entries and duplicate keys. Returns null when the shape
 * is unusable (absent/corrupt) so callers can decide to re-seed.
 */
export function validateMistakeStore(raw: unknown): MistakeStore | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as { entries?: unknown };
  if (!Array.isArray(obj.entries)) return null;
  const entries: MistakeEntry[] = [];
  const seen = new Set<string>();
  for (const item of obj.entries) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Partial<MistakeEntry>;
    if (typeof e.questionKey !== 'string' || e.questionKey.length === 0) continue;
    if (seen.has(e.questionKey)) continue;
    if (typeof e.topic !== 'string' || typeof e.label !== 'string') continue;
    if (!Array.isArray(e.lastWrongOptions)) continue;
    if (typeof e.missCount !== 'number' || !Number.isFinite(e.missCount) || e.missCount < 1) {
      continue;
    }
    if (typeof e.lastMissedAtMs !== 'number' || !Number.isFinite(e.lastMissedAtMs)) continue;
    seen.add(e.questionKey);
    entries.push({
      questionKey: e.questionKey,
      ...(typeof e.conceptId === 'string' && e.conceptId ? { conceptId: e.conceptId } : {}),
      topic: e.topic,
      label: e.label,
      lastWrongOptions: e.lastWrongOptions.filter((o): o is string => typeof o === 'string'),
      missCount: Math.floor(e.missCount),
      lastMissedAtMs: e.lastMissedAtMs,
      ...(typeof e.resolvedAtMs === 'number' && Number.isFinite(e.resolvedAtMs)
        ? { resolvedAtMs: e.resolvedAtMs }
        : {}),
    });
  }
  return { version: 1, entries: capEntries(entries) };
}