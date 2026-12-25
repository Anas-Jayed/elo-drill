/**
 * Idea #11: "Flag this question" — local exclusion + ready-made fix prompt export.
 *
 * Keyed by `questionKey` (same content-hash strategy as `mistakeNotebook.ts`)
 * so flagged questions stay excluded across display shuffles and never distort
 * ratings. Stored separately under `elo_drill_flagged_v1` (never alters
 * `DATA_STORAGE_KEYS`, `answerHistory` cap, or EAP/FSRS engine internals).
 */

import type { PoolQuestion } from '../types/quiz';
import type { Lang } from '../utils/i18n';
import { questionKey } from './mistakeNotebook';
import { isRestoreBlocked } from './storage';

export const FLAGGED_STORAGE_KEY = 'elo_drill_flagged_v1';
export const FLAGGED_CAP = 500;

export type FlagReason = 'wrong_answer' | 'ambiguous' | 'typo' | 'outdated';

const VALID_REASONS = new Set<FlagReason>([
  'wrong_answer',
  'ambiguous',
  'typo',
  'outdated',
]);

export interface FlaggedQuestionEntry {
  questionKey: string;
  questionId: string;
  topic: string;
  /** Short question preview (<= 100 chars). */
  label: string;
  reason: FlagReason;
  /** Optional short learner note (<= 160 chars). */
  note?: string;
  flaggedAtMs: number;
}

export interface FlaggedQuestionStore {
  version: 1;
  entries: FlaggedQuestionEntry[];
}

export const emptyFlaggedStore = (): FlaggedQuestionStore => ({
  version: 1,
  entries: [],
});

function truncate(s: string, max: number): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export function validateFlaggedStore(raw: unknown): FlaggedQuestionStore | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.entries)) return null;

  const entries: FlaggedQuestionEntry[] = [];
  const seen = new Set<string>();
  for (const item of obj.entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const e = item as Record<string, unknown>;
    if (
      typeof e.questionKey !== 'string' ||
      !e.questionKey ||
      seen.has(e.questionKey) ||
      typeof e.questionId !== 'string' ||
      typeof e.topic !== 'string' ||
      typeof e.label !== 'string' ||
      typeof e.reason !== 'string' ||
      !VALID_REASONS.has(e.reason as FlagReason) ||
      typeof e.flaggedAtMs !== 'number' ||
      !Number.isFinite(e.flaggedAtMs)
    ) {
      continue;
    }
    seen.add(e.questionKey);
    const note =
      typeof e.note === 'string' && e.note.trim().length > 0
        ? truncate(e.note, 160)
        : undefined;
    entries.push({
      questionKey: e.questionKey,
      questionId: e.questionId.slice(0, 120),
      topic: e.topic.slice(0, 120),
      label: truncate(e.label, 100),
      reason: e.reason as FlagReason,
      ...(note ? { note } : {}),
      flaggedAtMs: e.flaggedAtMs,
    });
    if (entries.length >= FLAGGED_CAP) break;
  }

  return { version: 1, entries };
}

export function flagQuestion(
  store: FlaggedQuestionStore,
  question: PoolQuestion,
  reason: FlagReason,
  note?: string,
  atMs: number = Date.now()
): FlaggedQuestionStore {
  const qKey = questionKey(
    question.question,
    question.options,
    question.codeSnippet ?? undefined
  );
  const cleanNote = note && note.trim().length > 0 ? truncate(note, 160) : undefined;
  const nextEntry: FlaggedQuestionEntry = {
    questionKey: qKey,
    questionId: question.id.slice(0, 120),
    topic: question.topic.slice(0, 120),
    label: truncate(question.question, 100),
    reason,
    ...(cleanNote ? { note: cleanNote } : {}),
    flaggedAtMs: atMs,
  };

  const remaining = store.entries.filter((e) => e.questionKey !== qKey);
  const merged = [nextEntry, ...remaining]
    .sort((a, b) => b.flaggedAtMs - a.flaggedAtMs)
    .slice(0, FLAGGED_CAP);

  return { version: 1, entries: merged };
}

export function unflagQuestion(
  store: FlaggedQuestionStore,
  qKey: string
): FlaggedQuestionStore {
  const next = store.entries.filter((e) => e.questionKey !== qKey);
  return next.length === store.entries.length ? store : { version: 1, entries: next };
}

export function getFlaggedKeySet(store: FlaggedQuestionStore): Set<string> {
  return new Set(store.entries.map((e) => e.questionKey));
}

export function isQuestionFlagged(
  store: FlaggedQuestionStore,
  question: PoolQuestion
): boolean {
  const qKey = questionKey(
    question.question,
    question.options,
    question.codeSnippet ?? undefined
  );
  return store.entries.some((e) => e.questionKey === qKey);
}

/**
 * Return unflagged questions for adaptive selection.
 * Safety fallback: if every single question in `pool` is flagged, return the
 * original `pool` so the UI never deadlocks with an empty practice screen.
 */
export function filterUnflaggedPool(
  pool: PoolQuestion[],
  store: FlaggedQuestionStore
): { activePool: PoolQuestion[]; excludedCount: number } {
  if (store.entries.length === 0 || pool.length === 0) {
    return { activePool: pool, excludedCount: 0 };
  }
  const flaggedKeys = getFlaggedKeySet(store);
  const filtered = pool.filter(
    (q) => !flaggedKeys.has(questionKey(q.question, q.options, q.codeSnippet ?? undefined))
  );
  if (filtered.length === 0) {
    return { activePool: pool, excludedCount: 0 };
  }
  return {
    activePool: filtered,
    excludedCount: pool.length - filtered.length,
  };
}

const REASON_LABELS: Record<Lang, Record<FlagReason, string>> = {
  en: {
    wrong_answer: 'Wrong / disputed answer key',
    ambiguous: 'Ambiguous wording or multiple valid answers',
    typo: 'Typo / formatting or broken code',
    outdated: 'Outdated or off-syllabus',
  },
  fr: {
    wrong_answer: 'Réponse attendue fausse ou contestable',
    ambiguous: 'Énoncé ambigu ou plusieurs réponses valables',
    typo: 'Faute de frappe, formatage ou code cassé',
    outdated: 'Obsolète ou hors programme',
  },
};

/**
 * Build a ready-to-paste LLM fix prompt for flagged questions in the current pool
 * (includes full question payload when matched in `pool` so the LLM can patch
 * exact IDs and return a clean drop-in JSON replacement).
 */
export function buildFlaggedFixPrompt(
  entries: FlaggedQuestionEntry[],
  pool: PoolQuestion[],
  lang: Lang
): string {
  if (entries.length === 0) return '';

  const poolByKey = new Map<string, PoolQuestion>();
  for (const q of pool) {
    poolByKey.set(questionKey(q.question, q.options, q.codeSnippet ?? undefined), q);
  }

  const header =
    lang === 'fr'
      ? `Voici ${entries.length} question(s) signalée(s) comme défectueuses dans mon pool ELO Drill. Corrige uniquement ces questions en conservant les mêmes \`id\` et \`conceptId\`, vérifie rigoureusement la ou les bonnes réponses (\`correctIndices\`) et les explications, puis renvoie le tableau JSON corrigé dans un seul bloc \`\`\`json (aucun texte avant ni après).`
      : `Here are ${entries.length} flagged question(s) from my ELO Drill pool that need repair. Fix only these items while preserving each \`id\` and \`conceptId\`, strictly verify \`correctIndices\` and explanations, and return the repaired JSON array in a single \`\`\`json code block (no text before or after).`;

  const blocks = entries.map((entry, idx) => {
    const matched = poolByKey.get(entry.questionKey);
    const reasonText = REASON_LABELS[lang][entry.reason];
    const lines = [
      `### ${idx + 1}. [${entry.questionId}] (${entry.topic})`,
      `- ${lang === 'fr' ? 'Problème' : 'Issue'}: ${reasonText}`,
    ];
    if (entry.note) {
      lines.push(`- ${lang === 'fr' ? 'Note' : 'Note'}: ${entry.note}`);
    }
    if (matched) {
      lines.push('```json');
      lines.push(JSON.stringify(matched, null, 2));
      lines.push('```');
    } else {
      lines.push(`- ${lang === 'fr' ? 'Question' : 'Question'}: ${entry.label}`);
    }
    return lines.join('\n');
  });

  return `${header}\n\n${blocks.join('\n\n')}`;
}

export function loadFlaggedQuestions(): FlaggedQuestionStore {
  try {
    if (typeof window === 'undefined') return emptyFlaggedStore();
    const raw = window.localStorage.getItem(FLAGGED_STORAGE_KEY);
    if (!raw) return emptyFlaggedStore();
    return validateFlaggedStore(JSON.parse(raw)) ?? emptyFlaggedStore();
  } catch {
    return emptyFlaggedStore();
  }
}

export function saveFlaggedQuestions(store: FlaggedQuestionStore): boolean {
  if (isRestoreBlocked() || typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(FLAGGED_STORAGE_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}
