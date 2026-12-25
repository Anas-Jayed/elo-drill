/**
 * Idea #7 — Backup/restore + storage schema version (Opus 5.6 ruling 2026-12-24).
 *
 * Payload versions:
 * - v2 (`BACKUP_SCHEMA_VERSION`): FULL SNAPSHOT REPLACEMENT of all 7 user-data
 *   keys (pool, global progress, saved decks, per-deck progress map, active
 *   deck id, subject categories, mistakes). Every key must be PRESENT in a v2
 *   file (absent → refused); an explicit `null` means "not set" and removes
 *   the key on restore. The key allowlist lives in storage.ts
 *   (`DATA_STORAGE_KEYS`) so future keys can never leak into a backup.
 * - v1: the historical `{app, version:1, exportedAt, progress, mistakes}`
 *   payload — progress REPLACE (migrated + synced against the CURRENT pool,
 *   written to the global key and overlaid onto the active deck's map entry,
 *   matching the legacy handler's dual write) + mistakes MERGE (seeded from
 *   the imported answerHistory when absent); every other key untouched.
 * - No `version`: accepted as bare progress ONLY when it passes the progress
 *   shape check (`topicStats` present), same semantics as v1.
 * - version > 2: refused with a clear reason. Malformed version values
 *   ("2", null, 1.5, NaN): refused.
 *
 * `restoreSnapshot` is all-or-nothing: callers validate/migrate/serialize
 * everything in memory FIRST, then restoreSnapshot snapshots the current raw
 * strings, sets the storage.ts restore flag (every saver/remover becomes a
 * no-op so no React effect can overwrite restored data with stale state),
 * and writes in the ruling's size order: remove activeDeckId first, then the
 * other keys most-negative size-delta first (null = remove), then activeDeckId
 * last. On ANY throw it rolls back in the same order with deltas recalculated
 * from live storage. Success → page reload, flag NEVER cleared. Successful
 * rollback → flag cleared, error surfaced, NO reload. Failed rollback → flag
 * stays set and the pre-restore raw snapshot is returned as a rescue file.
 *
 * The storage schema marker (`elo_drill_schema_version`) is stamped at the
 * END of startup (see `stampSchemaVersion`), included in every rollback
 * snapshot, and kept separate from the backup payload version.
 *
 * CRASH MARKER (reviewer ruling 2026-12-25): `restoreSnapshot` writes an
 * ephemeral `elo_drill_restore_marker_v1` key BEFORE the first destructive
 * write. A process death (browser crash / OS kill / battery) mid-write-plan
 * would otherwise leave mixed old/new/removed keys with NO trace, and the
 * next startup would boot on the mixed data silently. The marker's mere
 * presence means "a restore died mid-write"; ANY value counts, even a
 * malformed one. It is settled afterwards: removed on a full 7-key success,
 * restored to its previous value on a successful rollback or on a partial
 * (v1/bare) import that cannot vouch for the rest of the storage. The next
 * startup's `captureInterruptedRestore` snapshots the raw 7 keys BEFORE any
 * loader or autosave can overwrite them, and the UI offers a rescue file
 * plus an acknowledge action that removes ONLY the marker.
 * KNOWN LIMITATION — best effort: browsers may flush localStorage to disk
 * with a delay, so a power cut can lose recent writes INCLUDING the marker;
 * and the rescue file holds the MIXED state, not the original data.
 *
 * Startup corruption capture (`captureCorruptStorage`) runs BEFORE any loader
 * in `loadInitialState`: corrupt raw strings are kept in a module-level,
 * add-only map (StrictMode double-run safe — never cleared) and can be
 * offered to the user as a separate rescue file, never inside a normal v2
 * backup.
 */
import {
  DATA_STORAGE_KEYS,
  isRestoreBlocked,
  migrateUserProgress,
  setRestoreBlocked,
} from './storage';
import { syncProgressWithPool } from './adaptiveEngine';
import {
  buildSeedStore,
  emptyMistakeStore,
  mergeStores,
  validateMistakeStore,
  type MistakeStore,
} from './mistakeNotebook';
import type {
  PersistedPool,
  PoolQuestion,
  SavedDeck,
  UserProgress,
} from '../types/quiz';

/** Payload schema version written by `buildBackup`. Bump when any stored shape changes. */
export const BACKUP_SCHEMA_VERSION = 2;

/** localStorage marker key for the storage schema (absent = legacy v1 state). */
export const SCHEMA_MARKER_KEY = 'elo_drill_schema_version';

/**
 * Ephemeral crash-marker key (reviewer ruling 2026-12-25). Written before the
 * first destructive write of a restore; its PRESENCE at startup means a
 * restore was interrupted. Deliberately NOT part of DATA_STORAGE_KEYS: it
 * never appears in backups, rollback snapshots, or corrupt-evidence capture.
 */
export const RESTORE_MARKER_KEY = 'elo_drill_restore_marker_v1';

/** Minimal storage surface used by every function here (window.localStorage satisfies it). */
export interface RestoreStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function safeGetItem(storage: RestoreStorage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Backup payload (v2)
// ---------------------------------------------------------------------------

export interface BackupV2 {
  app: 'elo-drill';
  version: 2;
  exportedAt: string;
  pool: PersistedPool | null;
  progress: UserProgress | null;
  savedDecks: SavedDeck[] | null;
  deckProgress: Record<string, UserProgress> | null;
  activeDeckId: string | null;
  subjectCategories: string[] | null;
  mistakes: MistakeStore | null;
}

export interface BuildBackupInput {
  /** In-memory pool state (may be newer than storage after a failed save). */
  pool: PersistedPool;
  progress: UserProgress;
  savedDecks: SavedDeck[];
  activeDeckId: string | null;
  subjectCategories: string[];
  mistakes: MistakeStore;
  /**
   * Per-deck progress map read RAW from storage (may be stale for the active
   * deck); `buildBackup` overlays the in-memory progress for the active deck.
   * `null` when the key is absent or corrupt.
   */
  deckProgress: Record<string, UserProgress> | null;
}

/**
 * Canonical PoolQuestion shape check. Mirrors poolParser's
 * validateQuestionItem ERROR rules (exactly 4 non-empty string options,
 * unique integer correctIndices 0–3 with fewer than 4 marked, elo 200–3000,
 * non-empty question text, string codeSnippet/explanation) but requires the
 * canonical field names (no import-time `prompt`/`choices` aliases), so a
 * restored pool always matches what the renderer consumes. The app's own
 * exports always pass: questions only enter state through the import
 * validator, which enforces the same rules.
 */
function isValidBackupQuestion(q: unknown): boolean {
  if (!isPlainObject(q)) return false;
  const rec = q as Record<string, unknown>;
  if (typeof rec.id !== 'string' || rec.id.trim().length === 0) return false;
  if (typeof rec.question !== 'string' || rec.question.trim().length === 0) return false;
  if (typeof rec.conceptId !== 'string' || rec.conceptId.trim().length === 0) return false;
  if (typeof rec.topic !== 'string' || rec.topic.trim().length === 0) return false;
  if (
    typeof rec.elo !== 'number' ||
    !Number.isFinite(rec.elo) ||
    rec.elo < 200 ||
    rec.elo > 3000
  ) {
    return false;
  }
  if (typeof rec.isMultiSelect !== 'boolean') return false;
  if (!(rec.codeSnippet === null || typeof rec.codeSnippet === 'string')) return false;
  if (typeof rec.explanation !== 'string') return false;
  const options = rec.options;
  if (!Array.isArray(options) || options.length !== 4) return false;
  if (!options.every((o) => typeof o === 'string' && (o as string).trim().length > 0)) {
    return false;
  }
  const ci = rec.correctIndices;
  if (!Array.isArray(ci) || ci.length === 0) return false;
  const unique = new Set<number>();
  for (const idx of ci) {
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx > 3) return false;
    unique.add(idx);
  }
  if (unique.size !== ci.length) return false; // duplicates: the validator dedupes, canonical state is unique
  if (unique.size >= 4) return false; // never all 4 correct (validator rule)
  // Canonical consistency (reviewer 2026-12-24 minor): a multi-answer
  // question MUST be marked isMultiSelect. The parser normalizes this
  // (isMultiSelect = explicit || >1 correct), so stored questions can never
  // violate it and the app's own exports are unaffected.
  if (!rec.isMultiSelect && unique.size > 1) return false;
  // Optional fields, validated only when present.
  if (rec.hint !== undefined && rec.hint !== null && typeof rec.hint !== 'string') return false;
  if (rec.optionExplanations !== undefined && rec.optionExplanations !== null) {
    if (
      !Array.isArray(rec.optionExplanations) ||
      rec.optionExplanations.length !== 4 ||
      !rec.optionExplanations.every((o) => typeof o === 'string')
    ) {
      return false;
    }
  }
  if (
    rec.estimatedTimeSec !== undefined &&
    (typeof rec.estimatedTimeSec !== 'number' || !Number.isFinite(rec.estimatedTimeSec))
  ) {
    return false;
  }
  return true;
}

/**
 * Deck predicate = the loadSavedDecks filter's own rules (string id, string
 * name, NON-EMPTY questions array — the loader drops empty decks after
 * reload) plus every question passing isValidBackupQuestion.
 */
function isValidBackupDeck(d: unknown): boolean {
  if (!isPlainObject(d)) return false;
  const rec = d as Record<string, unknown>;
  if (typeof rec.id !== 'string') return false;
  if (typeof rec.name !== 'string') return false;
  if (!Array.isArray(rec.questions) || rec.questions.length === 0) return false;
  return rec.questions.every(isValidBackupQuestion);
}

/**
 * Progress-like predicate = the progress loaders' own falsy rule
 * (loadPersistedProgress / loadDeckProgress return null when `!topicStats`),
 * STRENGTHENED to require a plain-object topicStats — reviewer 2026-12-24
 * (fix #2): `{ topicStats: null }` used to pass validation while the loader
 * discarded it, so a restore reported success with the user's progress
 * silently empty. Real legacy exports and stored state always carry an
 * object, so only malformed files fail here. Entries INSIDE topicStats are
 * sanitized by migrateTopicStats at restore time (the same path live storage
 * takes), so the predicate guards only the accept-vs-discard shape.
 *
 * isCorruptRaw applies the SAME strict predicate to every stored progress
 * raw (reviewer 2026-12-24): truthy malformed values like `[]` or `"abc"`
 * pass the loaders' falsy rule, yet migrateTopicStats silently reduces them
 * to empty stats — capturing them keeps rescue evidence. Capturing slightly
 * MORE than the loaders discard is the safe direction for a rescue file.
 */
function isValidBackupProgressLike(p: unknown): p is Record<string, unknown> {
  return (
    isPlainObject(p) &&
    isPlainObject((p as Record<string, unknown>).topicStats)
  );
}

/**
 * Build a v2 full-snapshot payload. Active-deck references are normalized to
 * `null` when the deck is missing from the library (no dangling ids). The
 * deck progress map comes from storage with the active deck's CURRENT
 * in-memory progress overlaid (ruling: in-memory where React holds it,
 * storage for the map).
 *
 * Everything is FILTERED with the same predicates restore validation uses
 * (reviewer 2026-12-24), so the app never exports a file it would refuse to
 * restore. The active deck is resolved AFTER deck filtering.
 *
 * The filters drop invalid items SILENTLY from the payload, so buildBackup
 * also returns per-category DROP COUNTS (reviewer 2026-12-24): the export UI
 * reports them instead of letting an incomplete backup pass as complete.
 */
export interface BackupDropCounts {
  /** Invalid questions filtered out of the main pool. */
  poolQuestions: number;
  /** Invalid questions filtered out of saved decks (per-deck filter; counts
   * questions of decks later dropped entirely too — honest, not de-duped). */
  deckQuestions: number;
  /** Saved decks dropped entirely (invalid, or empty after filtering). */
  savedDecks: number;
  /** deckProgress entries dropped for not being progress-like. */
  progressEntries: number;
}

export interface BuildBackupResult {
  backup: BackupV2;
  dropped: BackupDropCounts;
}

export function buildBackup(
  input: BuildBackupInput,
  exportedAt: string = new Date().toISOString()
): BuildBackupResult {
  const questions = input.pool.questions.filter(isValidBackupQuestion);
  let deckQuestions = 0;
  const mappedDecks = input.savedDecks.map((d) => {
    const kept = d.questions.filter(isValidBackupQuestion);
    deckQuestions += d.questions.length - kept.length;
    return { ...d, questions: kept };
  });
  const savedDecks = mappedDecks.filter(isValidBackupDeck);
  const activeDeckId =
    input.activeDeckId !== null && savedDecks.some((d) => d.id === input.activeDeckId)
      ? input.activeDeckId
      : null;
  const map: Record<string, UserProgress> = {};
  let progressEntries = 0;
  for (const [deckId, prog] of Object.entries(input.deckProgress ?? {})) {
    if (isValidBackupProgressLike(prog)) map[deckId] = prog;
    else progressEntries += 1;
  }
  if (activeDeckId !== null) map[activeDeckId] = input.progress;
  const hasMap = input.deckProgress !== null || activeDeckId !== null;
  return {
    backup: {
      app: 'elo-drill',
      version: BACKUP_SCHEMA_VERSION,
      exportedAt,
      pool: { ...input.pool, questions },
      progress: input.progress,
      savedDecks,
      deckProgress: hasMap ? map : null,
      activeDeckId,
      subjectCategories: input.subjectCategories,
      mistakes: input.mistakes,
    },
    dropped: {
      poolQuestions: input.pool.questions.length - questions.length,
      deckQuestions,
      savedDecks: input.savedDecks.length - savedDecks.length,
      progressEntries,
    },
  };
}

/** Read the per-deck progress map raw from storage; null when absent/corrupt. */
export function readDeckProgressMap(
  storage: RestoreStorage
): Record<string, UserProgress> | null {
  // getItem ERRORS PROPAGATE (unlike an absent or corrupt map): the export
  // must abort rather than emit a backup whose null deckProgress would
  // DELETE a valid map on restore. Same failure class as snapshot reads.
  const raw = storage.getItem(DATA_STORAGE_KEYS.deckProgress);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Corrupt map → null. Harmless ON THIS DEVICE (loaders discard the same
    // corrupt key), but restoring such a backup ELSEWHERE would delete a
    // valid map — one more reason export warns on corrupt evidence (reviewer
    // 2026-12-24).
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  return parsed as Record<string, UserProgress>;
}

// ---------------------------------------------------------------------------
// Parsing + validation (version routing)
// ---------------------------------------------------------------------------

export type BackupRejectReason =
  | 'invalid_json'
  | 'not_object'
  | 'malformed_version'
  | 'future_version'
  | 'missing_keys'
  | 'invalid_payload'
  | 'not_progress';

export type BackupParseResult =
  | { kind: 'v2'; backup: BackupV2 }
  | {
      kind: 'v1';
      progress: Partial<UserProgress>;
      mistakes: MistakeStore | null;
      exportedAt?: string;
    }
  | { kind: 'bare'; progress: Partial<UserProgress>; mistakes: MistakeStore | null }
  | { kind: 'reject'; reason: BackupRejectReason };

const V2_REQUIRED_KEYS = [
  'pool',
  'progress',
  'savedDecks',
  'deckProgress',
  'activeDeckId',
  'subjectCategories',
  'mistakes',
] as const;

function extractMistakes(
  parsed: Record<string, unknown>,
  candidate: Record<string, unknown>
): MistakeStore | null {
  return (
    validateMistakeStore(parsed.mistakes) ??
    validateMistakeStore((candidate as { mistakes?: unknown }).mistakes)
  );
}

function validateV2Payload(parsed: Record<string, unknown>): BackupParseResult {
  // Ruling: a v2 file with a MISSING key is refused (explicit null = "not set"
  // is fine; absent is not).
  for (const key of V2_REQUIRED_KEYS) {
    if (!Object.hasOwn(parsed, key)) return { kind: 'reject', reason: 'missing_keys' };
  }
  const invalid = (): BackupParseResult => ({ kind: 'reject', reason: 'invalid_payload' });

  const pool = parsed.pool;
  if (pool !== null) {
    if (!isPlainObject(pool)) return invalid();
    if (!Array.isArray(pool.questions) || !Array.isArray(pool.sources)) return invalid();
    // Reviewer 2026-12-24: every question must pass the canonical shape check
    // — a malformed question could crash startup on every load.
    if (!pool.questions.every(isValidBackupQuestion)) return invalid();
    if (pool.chapterNotes !== undefined && !isPlainObject(pool.chapterNotes)) return invalid();
  }
  // Reviewer 2026-12-24 (exact snippet + fix #2): progress must carry a
  // plain-object topicStats — same rule as the progress loaders. `progress:
  // {}` or `{ topicStats: null }` would otherwise pass validation, then be
  // discarded by the loader: the restore would report success and the user's
  // progress would be gone.
  if (parsed.progress !== null && !isValidBackupProgressLike(parsed.progress)) {
    return invalid();
  }
  if (parsed.savedDecks !== null) {
    // Deck predicate = the loadSavedDecks filter's own rules (a deck without
    // a non-empty questions array is dropped after reload → refuse the file).
    if (!Array.isArray(parsed.savedDecks) || !parsed.savedDecks.every(isValidBackupDeck)) {
      return invalid();
    }
  }
  if (parsed.deckProgress !== null) {
    if (
      !isPlainObject(parsed.deckProgress) ||
      !Object.values(parsed.deckProgress).every(isValidBackupProgressLike)
    ) {
      return invalid();
    }
  }
  if (parsed.activeDeckId !== null && typeof parsed.activeDeckId !== 'string') return invalid();
  if (
    parsed.subjectCategories !== null &&
    (!Array.isArray(parsed.subjectCategories) ||
      !parsed.subjectCategories.every((c) => typeof c === 'string'))
  ) {
    return invalid();
  }
  let mistakes: MistakeStore | null = null;
  if (parsed.mistakes !== null) {
    mistakes = validateMistakeStore(parsed.mistakes);
    if (mistakes === null) return invalid();
  }

  return {
    kind: 'v2',
    backup: {
      app: 'elo-drill',
      version: 2,
      exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : '',
      pool: pool as PersistedPool | null,
      progress: parsed.progress as UserProgress | null,
      savedDecks: parsed.savedDecks as SavedDeck[] | null,
      deckProgress: parsed.deckProgress as Record<string, UserProgress> | null,
      activeDeckId: parsed.activeDeckId as string | null,
      subjectCategories: parsed.subjectCategories as string[] | null,
      mistakes,
    },
  };
}

/**
 * Parse + version-route a backup file. Pure: no storage access, no throws.
 * Only an ABSENT version is treated as bare progress; malformed versions
 * (strings, null, non-integers) are refused.
 */
export function parseBackup(rawJson: string): BackupParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { kind: 'reject', reason: 'invalid_json' };
  }
  if (!isPlainObject(parsed)) return { kind: 'reject', reason: 'not_object' };

  if (!Object.hasOwn(parsed, 'version')) {
    // Bare legacy progress (optionally wrapped in a `progress` field).
    const candidate =
      (parsed as { progress?: unknown }).progress ?? parsed;
    if (!isValidBackupProgressLike(candidate)) {
      return { kind: 'reject', reason: 'not_progress' };
    }
    return {
      kind: 'bare',
      progress: candidate as Partial<UserProgress>,
      mistakes: extractMistakes(parsed, candidate),
    };
  }

  const version = (parsed as { version: unknown }).version;
  if (typeof version !== 'number' || !Number.isFinite(version)) {
    return { kind: 'reject', reason: 'malformed_version' };
  }
  if (version === BACKUP_SCHEMA_VERSION) return validateV2Payload(parsed);
  if (version === 1) {
    const candidate = (parsed as { progress?: unknown }).progress ?? parsed;
    if (!isValidBackupProgressLike(candidate)) {
      return { kind: 'reject', reason: 'not_progress' };
    }
    return {
      kind: 'v1',
      progress: candidate as Partial<UserProgress>,
      mistakes: extractMistakes(parsed, candidate),
      exportedAt:
        typeof (parsed as { exportedAt?: unknown }).exportedAt === 'string'
          ? ((parsed as { exportedAt: string }).exportedAt)
          : undefined,
    };
  }
  if (version > BACKUP_SCHEMA_VERSION) return { kind: 'reject', reason: 'future_version' };
  return { kind: 'reject', reason: 'malformed_version' };
}

/**
 * Self-check the EXACT string that would be downloaded (reviewer 2026-12-24,
 * hardening of 858782c): isolated in its own try/catch. parseBackup is
 * documented no-throw, but a throw here must NEVER skip the download — the
 * caller's outer catch would report export failure instead. false → the UI
 * warns via backupSelfCheckWarn and the file is still offered. The parser is
 * injectable so the throw branch is unit-testable (parseBackup itself cannot
 * be made to throw).
 */
export function selfCheckBackupJson(
  json: string,
  parse: (raw: string) => BackupParseResult = parseBackup
): boolean {
  try {
    return parse(json).kind === 'v2';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Restore (all-or-nothing with rollback)
// ---------------------------------------------------------------------------

export interface RestoreEntry {
  key: string;
  /** Raw string to write; `null` removes the key. Absent from the list = untouched. */
  value: string | null;
}

export interface RestoreOutcome {
  /** true = every write succeeded and reload() was invoked. */
  ok: boolean;
  /** true = writes failed, the snapshot was restored, flag cleared. */
  rolledBack?: boolean;
  /**
   * true = the PRE-write snapshot could not be read (storage.getItem threw).
   * Nothing was written and the block flag was never set, so the restore is
   * simply aborted — no rollback and no rescue snapshot apply.
   */
  aborted?: boolean;
  /** Pre-restore raw strings; present ONLY when the rollback itself failed. */
  rescueSnapshot?: Record<string, string | null>;
  error?: string;
}

interface WriteStep {
  key: string;
  value: string | null;
}

function snapshotKeys(): string[] {
  return [...Object.values(DATA_STORAGE_KEYS), SCHEMA_MARKER_KEY];
}

function snapshotStorage(storage: RestoreStorage): Map<string, string | null> {
  const snap = new Map<string, string | null>();
  for (const key of snapshotKeys()) {
    // DELIBERATELY plain getItem (not safeGetItem): a failed read must THROW,
    // never look like an absent key — otherwise rollback would delete real
    // data. The caller aborts before anything is written when this throws.
    snap.set(key, storage.getItem(key));
  }
  return snap;
}

/**
 * Ruling write order: (1) remove activeDeckId first, (2) the other keys by
 * size change (new length − old length), most negative first, (3) write
 * activeDeckId if it has a value. Shrinking first means usage never exceeds
 * the larger of the old and new states, so the rollback fits too.
 */
function buildWritePlan(
  storage: RestoreStorage,
  entries: ReadonlyMap<string, string | null>
): WriteStep[] {
  const activeKey = DATA_STORAGE_KEYS.activeDeckId;
  const steps: WriteStep[] = [];
  if (entries.has(activeKey)) {
    steps.push({ key: activeKey, value: null });
  }
  const others: Array<{ key: string; value: string | null; delta: number }> = [];
  for (const [key, value] of entries) {
    if (key === activeKey || key === SCHEMA_MARKER_KEY) continue;
    const current = safeGetItem(storage, key);
    // Quota counts key names too: size a PRESENT key as value + key length,
    // an absent one as 0, so add/remove ordering stays exact.
    const next = value === null ? 0 : value.length + key.length;
    const cur = current === null ? 0 : current.length + key.length;
    others.push({ key, value, delta: next - cur });
  }
  others.sort((a, b) => a.delta - b.delta);
  for (const o of others) steps.push({ key: o.key, value: o.value });
  const activeValue = entries.get(activeKey);
  if (entries.has(activeKey) && activeValue !== null && activeValue !== undefined) {
    steps.push({ key: activeKey, value: activeValue });
  }
  // The marker is ALWAYS the last write (ruling order step 4), never size-
  // sorted with the data keys. A null marker means "remove" — deliberately
  // skipped: restores never delete the marker.
  const marker = entries.get(SCHEMA_MARKER_KEY);
  if (marker != null) steps.push({ key: SCHEMA_MARKER_KEY, value: marker });
  return steps;
}

/** Rollback plan: same order, deltas recalculated from LIVE storage, no-op steps dropped. */
function buildRollbackPlan(
  storage: RestoreStorage,
  snapshot: ReadonlyMap<string, string | null>
): WriteStep[] {
  const target = new Map<string, string | null>();
  for (const [key, value] of snapshot) {
    // PLAIN getItem (reviewer 2026-12-24): swallowing a read error on a key
    // that was originally ABSENT would make null === null and skip the step —
    // the rollback would report success with the new data left behind. A
    // throw here correctly leads to the rescue path in restoreSnapshot.
    const current = storage.getItem(key);
    if (current === value) continue; // already at target (null === absent)
    target.set(key, value);
  }
  return buildWritePlan(storage, target);
}

function applyPlan(storage: RestoreStorage, steps: ReadonlyArray<WriteStep>): void {
  for (const step of steps) {
    if (step.value === null) storage.removeItem(step.key);
    else storage.setItem(step.key, step.value);
  }
}

/**
 * Settle the crash marker (reviewer ruling 2026-12-25). BEST EFFORT: a failed
 * marker write/removal must NEVER trigger a rollback or block the reload —
 * the worst case is one extra "interrupted" warning at the next startup.
 * `null` removes the marker; a string (re)writes it.
 */
function settleMarker(storage: RestoreStorage, value: string | null): void {
  try {
    if (value === null) storage.removeItem(RESTORE_MARKER_KEY);
    else storage.setItem(RESTORE_MARKER_KEY, value);
  } catch {
    // worst case: an extra warning at next startup
  }
}

function defaultReload(): void {
  window.location.reload();
}

/**
 * All-or-nothing restore with snapshot/rollback (storage injected for tests).
 * Synchronous end to end — no await between flag-set and reload.
 */
export function restoreSnapshot(
  storage: RestoreStorage,
  entries: ReadonlyArray<RestoreEntry>,
  options?: { reload?: () => void }
): RestoreOutcome {
  // Reviewer gap 2 fix (2026-12-25): remember the flag state BEFORE the
  // restore so a successful rollback puts back the PRE-restore protection
  // level instead of always unblocking. After a rollback_failed (flag stays
  // set, storage is mixed), a retry that also rolls back must NOT release
  // autosave onto that mixed state.
  const previousBlocked = isRestoreBlocked();
  const entryMap = new Map<string, string | null>(
    entries.map((e) => [e.key, e.value] as [string, string | null])
  );
  let snapshot: Map<string, string | null>;
  let previousMarker: string | null;
  try {
    snapshot = snapshotStorage(storage);
    // Crash marker (reviewer 2026-12-25): read the PREVIOUS marker first, then
    // write ours BEFORE the first destructive write. A throw anywhere in this
    // block (snapshot read, marker read, marker write) happens before any
    // destructive write and before the flag is set — abort, storage untouched.
    previousMarker = storage.getItem(RESTORE_MARKER_KEY);
    storage.setItem(RESTORE_MARKER_KEY, new Date().toISOString());
  } catch (err) {
    // Snapshot/marker read or write failed BEFORE any destructive write and
    // BEFORE the flag was set: aborting here is safe — storage is untouched,
    // nothing to roll back.
    return { ok: false, aborted: true, error: errMessage(err) };
  }
  // Block every saver/remover BEFORE the first mutation.
  setRestoreBlocked(true);
  try {
    applyPlan(storage, buildWritePlan(storage, entryMap));
  } catch (err) {
    try {
      applyPlan(storage, buildRollbackPlan(storage, snapshot));
      // Rollback succeeded: settle the marker back to whatever it was BEFORE
      // this restore (ruling change 1: an earlier marker means storage is back
      // in the earlier mixed state, so it must NOT be cleared); restore the
      // PRE-restore flag value (gap 2 fix). The app keeps running on its
      // original data. NO reload (memory may hold unsaved progress).
      settleMarker(storage, previousMarker);
      setRestoreBlocked(previousBlocked);
      return { ok: false, rolledBack: true, error: errMessage(err) };
    } catch {
      // Rollback failed: storage is genuinely mixed — LEAVE THE MARKER IN
      // PLACE so the next startup warns; keep the flag set so no autosave can
      // alter the state; hand back the pre-restore snapshot as a rescue file.
      return {
        ok: false,
        rescueSnapshot: Object.fromEntries(snapshot),
        error: errMessage(err),
      };
    }
  }
  // Success: clear the marker ONLY when this restore wrote the FULL 7-key
  // snapshot (coversAll). A v1/bare import cannot vouch for the rest of the
  // storage, so an earlier marker is restored when there was one (change 1);
  // a failed marker removal never blocks the reload (settleMarker swallows).
  const coversAll = Object.values(DATA_STORAGE_KEYS).every((k) => entryMap.has(k));
  settleMarker(storage, coversAll ? null : previousMarker);
  const reload = options?.reload ?? defaultReload;
  reload();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Import orchestration (parse → entries → restore)
// ---------------------------------------------------------------------------

export type ImportBackupOutcome =
  | { kind: 'restored' }
  | { kind: 'rejected'; reason: BackupRejectReason }
  | { kind: 'rolled_back'; error?: string }
  | /** Snapshot/marker read or write threw before any destructive write: storage untouched, flag unset. */
    { kind: 'aborted'; error?: string }
  | {
      kind: 'rollback_failed';
      rescue: Record<string, string | null>;
      error?: string;
    };

export interface ImportBackupInput {
  rawJson: string;
  storage: RestoreStorage;
  /** Current in-memory pool — v1/bare progress is synced against it. */
  currentPool: PoolQuestion[];
  /** Current in-memory mistake notebook — fallback merge base for v1/bare. */
  currentMistakes: MistakeStore | null;
  /** Injectable for tests; defaults to window.location.reload. */
  reload?: () => void;
}

function buildV2RestoreEntries(b: BackupV2): RestoreEntry[] {
  // Ruling: activeDeckId → null when the deck is missing from the library
  // (a handcrafted v2 file can carry a dangling id even though buildBackup
  // normalizes at export time).
  const activeDeckId =
    b.activeDeckId !== null &&
    (b.savedDecks ?? []).some((d) => d.id === b.activeDeckId)
      ? b.activeDeckId
      : null;
  return [
    {
      key: DATA_STORAGE_KEYS.pool,
      value: b.pool === null ? null : JSON.stringify(b.pool),
    },
    {
      key: DATA_STORAGE_KEYS.progress,
      value:
        b.progress === null ? null : JSON.stringify(migrateUserProgress(b.progress)),
    },
    {
      key: DATA_STORAGE_KEYS.savedDecks,
      value: b.savedDecks === null ? null : JSON.stringify(b.savedDecks),
    },
    {
      key: DATA_STORAGE_KEYS.deckProgress,
      value: b.deckProgress === null ? null : JSON.stringify(b.deckProgress),
    },
    {
      key: DATA_STORAGE_KEYS.subjectCategories,
      value: b.subjectCategories === null ? null : JSON.stringify(b.subjectCategories),
    },
    {
      key: DATA_STORAGE_KEYS.mistakes,
      value: b.mistakes === null ? null : JSON.stringify(b.mistakes),
    },
    { key: DATA_STORAGE_KEYS.activeDeckId, value: activeDeckId },
  ];
}

function buildV1RestoreEntries(
  parsed: { progress: Partial<UserProgress>; mistakes: MistakeStore | null },
  input: ImportBackupInput
): RestoreEntry[] {
  const migrated = migrateUserProgress(parsed.progress);
  // Legacy parity: sync against the CURRENT pool, then write BOTH copies
  // (global key + the active deck's map entry) exactly like the old handler.
  const synced = syncProgressWithPool(migrated, input.currentPool);
  const entries: RestoreEntry[] = [
    { key: DATA_STORAGE_KEYS.progress, value: JSON.stringify(synced) },
  ];

  const activeDeckId = safeGetItem(input.storage, DATA_STORAGE_KEYS.activeDeckId);
  if (activeDeckId) {
    let map: Record<string, unknown> = {};
    const rawMap = safeGetItem(input.storage, DATA_STORAGE_KEYS.deckProgress);
    if (rawMap !== null) {
      try {
        const parsedMap = JSON.parse(rawMap);
        if (isPlainObject(parsedMap)) map = parsedMap as Record<string, unknown>;
      } catch {
        // Corrupt map: start fresh (the old map is unusable anyway).
      }
    }
    map[activeDeckId] = synced;
    entries.push({
      key: DATA_STORAGE_KEYS.deckProgress,
      value: JSON.stringify(map),
    });
  }

  // Notebook: MERGE, never replace (legacy semantics). Without a `mistakes`
  // field, rebuild from the imported answerHistory BEFORE pruning.
  const imported = parsed.mistakes ?? buildSeedStore([migrated.answerHistory]);
  const rawStore = safeGetItem(input.storage, DATA_STORAGE_KEYS.mistakes);
  let current: MistakeStore | null = null;
  if (rawStore !== null) {
    try {
      current = validateMistakeStore(JSON.parse(rawStore));
    } catch {
      current = null;
    }
  }
  current = current ?? input.currentMistakes ?? emptyMistakeStore();
  entries.push({
    key: DATA_STORAGE_KEYS.mistakes,
    value: JSON.stringify(mergeStores(current, imported)),
  });
  return entries;
}

/**
 * Full import pipeline: parse + validate first (nothing is written for a
 * rejected file), then restore through the same rollback path for v2, v1 and
 * bare payloads alike (v1/bare compute the legacy values but write them via
 * restoreSnapshot). Success ALWAYS reloads; failures never touch React state.
 */
export function importBackup(input: ImportBackupInput): ImportBackupOutcome {
  const parsed = parseBackup(input.rawJson);
  if (parsed.kind === 'reject') {
    return { kind: 'rejected', reason: parsed.reason };
  }
  const entries =
    parsed.kind === 'v2'
      ? buildV2RestoreEntries(parsed.backup)
      : buildV1RestoreEntries(parsed, input);
  const outcome = restoreSnapshot(input.storage, entries, { reload: input.reload });
  if (outcome.ok) return { kind: 'restored' };
  if (outcome.aborted) return { kind: 'aborted', error: outcome.error };
  if (outcome.rescueSnapshot) {
    return {
      kind: 'rollback_failed',
      rescue: outcome.rescueSnapshot,
      error: outcome.error,
    };
  }
  return { kind: 'rolled_back', error: outcome.error };
}

// ---------------------------------------------------------------------------
// Storage schema marker + startup corruption capture
// ---------------------------------------------------------------------------

/**
 * Stamp the storage schema marker at the END of startup: write "2" when the
 * marker is absent (legacy v1 state) or malformed; NEVER lower a higher
 * value. A failed stamp must never break startup.
 */
export function stampSchemaVersion(storage: RestoreStorage): void {
  try {
    const raw = storage.getItem(SCHEMA_MARKER_KEY);
    if (raw === null) {
      storage.setItem(SCHEMA_MARKER_KEY, String(BACKUP_SCHEMA_VERSION));
      return;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < BACKUP_SCHEMA_VERSION) {
      storage.setItem(SCHEMA_MARKER_KEY, String(BACKUP_SCHEMA_VERSION));
    }
  } catch {
    // Never break startup over the marker.
  }
}

/**
 * Module-level, ADD-ONLY evidence map: corrupt raw strings captured before
 * startup loaders could overwrite them. A second StrictMode run never clears
 * it and never replaces the first evidence.
 */
const corruptStorageEvidence = new Map<string, string>();

export function getCorruptStorageEvidence(): ReadonlyMap<string, string> {
  return corruptStorageEvidence;
}

/**
 * Exported for direct unit tests of the capture rule (reviewer 2026-12-24):
 * the module-level evidence map is add-only, so per-shape coverage needs a
 * pure entry point.
 */
export function isCorruptRaw(key: string, raw: string): boolean {
  // activeDeckId is a plain string, not JSON — it cannot be "corrupt".
  if (key === DATA_STORAGE_KEYS.activeDeckId) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  switch (key) {
    case DATA_STORAGE_KEYS.pool:
      return (
        !isPlainObject(parsed) || !Array.isArray((parsed as { questions?: unknown }).questions)
      );
    case DATA_STORAGE_KEYS.progress:
      // STRICTER than the loader's discard rule on purpose (reviewer
      // 2026-12-24): truthy malformed topicStats (e.g. [] or "abc") passes
      // the loaders' falsy check, yet migrateTopicStats silently reduces it
      // to empty stats — capture it so the rescue file keeps the evidence.
      return !isValidBackupProgressLike(parsed);
    case DATA_STORAGE_KEYS.savedDecks:
      return !Array.isArray(parsed);
    case DATA_STORAGE_KEYS.deckProgress:
      // Same strictness per entry: one malformed entry means that deck's
      // stats are silently lost at load — capture the whole raw.
      if (!isPlainObject(parsed)) return true;
      return Object.values(parsed).some((v) => !isValidBackupProgressLike(v));
    case DATA_STORAGE_KEYS.subjectCategories:
      return !Array.isArray(parsed);
    case DATA_STORAGE_KEYS.mistakes:
      return (
        !isPlainObject(parsed) || !Array.isArray((parsed as { entries?: unknown }).entries)
      );
    default:
      return false;
  }
}

/**
 * Capture corrupt raw strings for every allowlisted key. MUST run at the top
 * of startup (before any loader): corrupt decks can trigger the auto-seed,
 * corrupt mistakes the reseed, corrupt progress the mount effect — by export
 * time the evidence would be gone.
 */
export function captureCorruptStorage(storage: RestoreStorage): void {
  for (const key of Object.values(DATA_STORAGE_KEYS)) {
    if (corruptStorageEvidence.has(key)) continue; // first evidence wins; never cleared
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch {
      continue;
    }
    if (raw === null) continue;
    if (isCorruptRaw(key, raw)) corruptStorageEvidence.set(key, raw);
  }
}

/** Rescue file for corrupt-at-startup evidence (never part of a normal v2 backup). */
export function buildRescueFile(exportedAt: string = new Date().toISOString()): string {
  return JSON.stringify(
    {
      app: 'elo-drill',
      kind: 'corrupt-storage-rescue',
      exportedAt,
      note: 'Raw localStorage strings captured before app startup could overwrite them. Evidence for manual recovery — not restorable via "Restore Backup".',
      captured: Object.fromEntries(corruptStorageEvidence),
    },
    null,
    2
  );
}

/** Rescue file for a failed restore whose rollback did not complete. */
export function buildRollbackRescueFile(
  rescue: Record<string, string | null>,
  exportedAt: string = new Date().toISOString()
): string {
  return JSON.stringify(
    {
      app: 'elo-drill',
      kind: 'restore-rollback-rescue',
      exportedAt,
      note: 'Raw storage strings from before a failed restore whose automatic rollback did not complete. Stop using this tab and keep this file.',
      captured: rescue,
    },
    null,
    2
  );
}

// ---------------------------------------------------------------------------
// Interrupted-restore crash marker (reviewer ruling 2026-12-25)
// ---------------------------------------------------------------------------

/**
 * Read the crash marker (pure read). The marker's PRESENCE is the signal; ANY
 * value counts as an interruption, even a malformed one (ruling change 3) — a
 * torn or unparseable value still means a restore died mid-write. Returns
 * null ONLY when the marker is absent or unreadable (getItem threw);
 * `startedAt` is the raw ISO string when it parses as a date, null otherwise;
 * `raw` is ALWAYS the exact marker string (gap-1 fix: acknowledgement must be
 * able to match it even when malformed, where `startedAt` is null).
 */
export function checkInterruptedRestore(
  storage: RestoreStorage
): { startedAt: string | null; raw: string } | null {
  let raw: string | null;
  try {
    raw = storage.getItem(RESTORE_MARKER_KEY);
  } catch {
    return null; // unreadable → no evidence; never break startup
  }
  if (raw === null) return null;
  const ms = Date.parse(raw);
  return { startedAt: Number.isNaN(ms) ? null : raw, raw };
}

export interface InterruptedRestoreCapture {
  /** Raw marker value when it parses as a date; null when malformed/unknown. */
  startedAt: string | null;
  /**
   * The EXACT raw marker string read at startup (gap-1 fix 2026-12-25).
   * Acknowledgement removes the marker ONLY while this still matches — a
   * newer restore (or another tab) may have written a different marker since.
   */
  rawMarker: string;
  /**
   * Raw strings of all 7 data keys captured AT STARTUP, before any loader or
   * autosave could overwrite them (ruling change 2): by the time the user
   * clicks the rescue download, autosave may have replaced the mixed values.
   * null = absent or unreadable key. This is the MIXED state, not the
   * original data.
   */
  captured: Record<string, string | null>;
}

/**
 * Module-level capture, FIRST-WINS: a second `loadInitialState` run (Strict
 * Mode double-invoke) never replaces the first evidence — same discipline as
 * `corruptStorageEvidence`.
 */
let interruptedRestoreCapture: InterruptedRestoreCapture | null = null;

/**
 * Capture the interrupted-restore evidence at the TOP of startup (next to
 * `captureCorruptStorage`, BEFORE every loader and `stampSchemaVersion`).
 * Read-only: never writes storage, never blocks, and never sets the restore
 * flag (ruling Q7: autosave keeps running — freezing a mixed state would lose
 * new study progress, which matters more than preserving the mixture).
 */
export function captureInterruptedRestore(
  storage: RestoreStorage
): InterruptedRestoreCapture | null {
  if (interruptedRestoreCapture !== null) return interruptedRestoreCapture;
  const check = checkInterruptedRestore(storage);
  if (check === null) return null;
  const captured: Record<string, string | null> = {};
  for (const key of Object.values(DATA_STORAGE_KEYS)) {
    try {
      captured[key] = storage.getItem(key);
    } catch {
      captured[key] = null; // unreadable key → recorded as null
    }
  }
  interruptedRestoreCapture = {
    startedAt: check.startedAt,
    rawMarker: check.raw,
    captured,
  };
  return interruptedRestoreCapture;
}

export function getInterruptedRestoreCapture(): InterruptedRestoreCapture | null {
  return interruptedRestoreCapture;
}

/**
 * Acknowledge the warning ("Keep current data"): removes ONLY the marker key
 * — never any other storage key (pinned by test) — and ONLY while it is still
 * the exact marker that was shown (gap-1 fix, reviewer 2026-12-25): a newer
 * restore, or another tab, may have written a different marker since startup;
 * deleting that would hide a real interruption. The capture is cleared either
 * way, so the toast disappears; a surviving newer marker is simply re-detected
 * at the next startup. The comparison uses the captured RAW string, not
 * `startedAt` (which is null for malformed markers that must still be
 * ackable). If the removal itself failed (best effort), the warning
 * reappears at the next startup.
 */
export function acknowledgeInterruptedRestore(storage: RestoreStorage): void {
  const shown = interruptedRestoreCapture;
  if (shown === null) return;
  try {
    if (storage.getItem(RESTORE_MARKER_KEY) === shown.rawMarker) {
      storage.removeItem(RESTORE_MARKER_KEY);
    }
  } catch {
    // best effort — worst case the warning reappears at next startup
  }
  interruptedRestoreCapture = null;
}

/**
 * Rescue file for an interrupted restore: the STARTUP capture of the mixed
 * 7-key state (never re-read from storage at download time — autosave may
 * have overwritten it since).
 */
export function buildInterruptedRestoreRescueFile(
  info: InterruptedRestoreCapture | null,
  exportedAt: string = new Date().toISOString()
): string {
  return JSON.stringify(
    {
      app: 'elo-drill',
      kind: 'interrupted-restore-rescue',
      exportedAt,
      interruptedAt: info?.startedAt ?? null,
      note: 'Raw localStorage strings captured at startup after a backup restore was interrupted. This is the MIXED state (old and restored content), not the original data. Best effort: browsers may flush localStorage to disk with a delay, so a power cut can lose recent writes including the marker.',
      captured: info?.captured ?? {},
    },
    null,
    2
  );
}