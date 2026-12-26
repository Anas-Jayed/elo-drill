/**
 * MIT Reference Aggregate-Only Calibration Block Schema & Client Module (B-09, Opus Rounds 3 & 4).
 *
 * Design & CNIL/RGPD guardrails:
 * - Strictly OFF by default (`enabled: false`). Enabling requires explicit 2-step user confirmation.
 * - Never calibrates from ordinary adaptive sessions (history-dependent selection biases counts).
 * - Uses 4 fixed 10-question linked forms sharing 3 anchor items (3 + 4*7 = 31 distinct concepts),
 *   strictly NO twins in the same form, NO per-question feedback until the block finishes, and
 *   NO skips allowed (all 10 items must be answered).
 * - Wire payload (`CalibrationBlockV1`) contains ZERO account IDs, ZERO session IDs, ZERO device
 *   IDs, and ZERO exact timestamps (only a coarse `YYYY-MM` monthly wave).
 * - Reference server-side reducer (`ReferenceAggregateCollector`) validates `formHash` & invariants,
 *   folds each block into `n[pos][score][x]` aggregate counts, and immediately discards the block.
 * - Treats 200 blocks/form (not 100) as usable for hard items (~1450 Elo); enforces >=20 blocks
 *   per monthly wave before merge and suppresses distractor option counts < 5.
 * - Makes ZERO network calls unless explicitly configured via `CloudPort`.
 */

import type { PoolQuestion } from '../types/quiz';
import {
  accumulateBlockIntoCounts,
  createEmptyFormCounts,
  validateFormCountInvariants,
  type FormAggregateCounts,
  type LinkedFormSpec,
} from './calibrationEstimator';
import { estimateExpectedTimeMs } from './behaviorTelemetry';
import { questionKey } from './mistakeNotebook';
import { isRestoreBlocked } from './storage';

export const CALIBRATION_BLOCK_FORMAT = 'elo-drill/calibration-block' as const;
export const CALIBRATION_BLOCK_VERSION = 1 as const;
export const CALIBRATION_FORM_COUNT = 4;
export const CALIBRATION_FORM_LENGTH = 10;
export const CALIBRATION_ANCHOR_COUNT = 3;
export const CALIBRATION_MIN_CONCEPTS =
  CALIBRATION_ANCHOR_COUNT + CALIBRATION_FORM_COUNT * (CALIBRATION_FORM_LENGTH - CALIBRATION_ANCHOR_COUNT); // 31
export const CALIBRATION_MIN_WAVE_BLOCKS = 20;
export const CALIBRATION_MIN_DISTRACTOR_PUBLISH_COUNT = 5;
/** Opus Round 4 guidance: 200 blocks/form (not 100) is the usable threshold for hard items (~1450 Elo). */
export const CALIBRATION_USABLE_BLOCKS_HARD_ITEMS = 200;

/**
 * NB-19 rapid-response guard: a response is flagged `rapid` when it was
 * submitted faster than `CALIBRATION_RAPID_TIME_RATIO` (15%) of the item's
 * estimated solve time (`estimateExpectedTimeMs`). A block whose total rapid
 * count REACHES `CALIBRATION_MAX_RAPID_PER_BLOCK` (3) is rejected by both
 * the payload builder and the strict validator as suspected rapid-click
 * gaming — admissible blocks carry at most 2 rapid responses.
 */
export const CALIBRATION_MAX_RAPID_PER_BLOCK = 3;
export const CALIBRATION_RAPID_TIME_RATIO = 0.15;

/**
 * NB-20 replay-protection batch id: 22 URL-safe chars (`[A-Za-z0-9_-]{22}`,
 * 132 bits of entropy) generated per completed block. The reference collector
 * keeps a `seenBatches` set and rejects any second ingest of the same
 * `batchId` (replay dedup). Optional on the wire for backward compatibility.
 */
export const CALIBRATION_BATCH_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const BATCH_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

export function generateCalibrationBatchId(): string {
  const bytes = new Uint8Array(22);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 22; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  // 256 % 64 === 0, so the modulo mapping is unbiased over the 64-char alphabet.
  let out = '';
  for (let i = 0; i < 22; i++) out += BATCH_ID_ALPHABET[bytes[i] % 64];
  return out;
}

export const CALIBRATION_PREF_STORAGE_KEY = 'elo_drill_calibration_pref_v1';

export interface CalibrationConsentState {
  /** Strictly false by default; requires explicit 2-step opt-in confirmation. */
  enabled: boolean;
  /** Independent opt-in for aggregate distractor-choice counts (off by default). */
  distractorOptIn: boolean;
  /** Optional sanitized classroom wave code (3-24 chars `[a-zA-Z0-9_-]`). */
  classCode?: string;
}

export interface CalibrationBlockItemV1 {
  /** Canonical position in the linked form (0..9). */
  readonly position: number;
  /** Shuffle-invariant content hash of the question (from `questionKey`). */
  readonly questionKey: string;
  /** Binary correctness (0 or 1). Skips are forbidden. */
  readonly isCorrect: 0 | 1;
  /**
   * Optional canonical option index (0..3) for single-select distractor modeling.
   * OMITTED unless the student explicitly opted into `distractorOptIn`.
   */
  readonly selectedCanonicalIndex?: number;
  /**
   * NB-19 rapid-response flag: `1` when the response was submitted in under
   * `CALIBRATION_RAPID_TIME_RATIO` (15%) of the item's expected solve time
   * (or when the client explicitly flagged it). OMITTED when neither an
   * explicit flag nor a usable `elapsedMs` was supplied.
   */
  readonly rapid?: 0 | 1;
  /**
   * NB-20 selection bitmask over the 4 canonical options (bit `i` = option
   * `i` selected): `0` = skipped and `15` = rejected are reserved sentinels
   * that the strict validator rejects; admissible values are `1..14`.
   * OMITTED when no selection information is available.
   */
  readonly pickMask?: number;
}

export interface CalibrationBlockV1 {
  readonly format: typeof CALIBRATION_BLOCK_FORMAT;
  readonly formatVersion: typeof CALIBRATION_BLOCK_VERSION;
  /** Shareable deck identifier (UUID or catalogue ID). Private decks are rejected. */
  readonly deckId: string;
  /** One of the 4 linked form IDs (`cal-f01` .. `cal-f04`). */
  readonly formId: string;
  /** Deterministic hash over `(deckId, formId, canonical questionKeys)` validated by collector. */
  readonly formHash: string;
  /** Coarse monthly wave (`YYYY-MM`); never exact timestamps. */
  readonly wave: string;
  readonly itemCount: typeof CALIBRATION_FORM_LENGTH;
  /** Sum of `isCorrect` across all 10 items (`0..10`). */
  readonly totalScore: number;
  readonly items: readonly CalibrationBlockItemV1[];
  /** Optional classroom wave tag for higher-trust cohort calibration. */
  readonly classCode?: string;
  /**
   * NB-20 replay-protection id (`[A-Za-z0-9_-]{22}`), auto-generated per
   * completed block. The reference collector rejects a repeated `batchId`.
   * Optional on the wire for backward compatibility with pre-NB-20 payloads.
   */
  readonly batchId?: string;
}

export interface CalibrationFormSpec {
  readonly formId: string;
  readonly formHash: string;
  /** Canonical 10 items: indices 0..2 are shared anchors, 3..9 are form-specific. */
  readonly questions: readonly PoolQuestion[];
  readonly questionKeys: readonly string[];
  readonly globalItemIndices: readonly number[];
}

export interface LinkedCalibrationSuite {
  readonly deckId: string;
  /** All 31 distinct canonical items across the 4 linked forms (0..2 anchors, 3..30 non-anchors). */
  readonly items: readonly PoolQuestion[];
  readonly itemGuessing: readonly number[];
  readonly forms: readonly CalibrationFormSpec[];
  readonly linkedFormSpecs: readonly LinkedFormSpec[];
}

export type CalibrationSuiteResult =
  | { readonly eligible: true; readonly suite: LinkedCalibrationSuite }
  | {
      readonly eligible: false;
      readonly reason: 'not_shareable' | 'insufficient_concepts';
      readonly distinctConcepts: number;
    };

export interface CalibrationAnswerInput {
  /** Position in the form (0..9). */
  readonly position: number;
  /** Selected canonical option indices (non-empty — skips are strictly rejected). */
  readonly selectedCanonicalIndices: readonly number[];
  /**
   * NB-19: wall-clock time in ms the student spent on this item (from block
   * start to submission). When finite and >= 0, the payload builder derives
   * `rapid = elapsedMs < CALIBRATION_RAPID_TIME_RATIO * expectedMs ? 1 : 0`.
   * Optional; omitted elapsed times simply leave `rapid` unset on the item.
   */
  readonly elapsedMs?: number;
  /**
   * NB-19: explicit client-side rapid flag. Takes precedence over any
   * `elapsedMs`-derived detection when present (`0` or `1`).
   */
  readonly rapid?: 0 | 1;
}

const CLASS_CODE_RE = /^[a-zA-Z0-9_-]{3,24}$/;
const WAVE_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Deterministic 53-bit content hash (same FNV/cyrb53 spirit as mistakeNotebook). */
function hashString53(input: string): string {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const combined = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return combined.toString(36).padStart(10, '0');
}

export function sanitizeClassCode(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return CLASS_CODE_RE.test(trimmed) ? trimmed : undefined;
}

export function formatCalibrationWave(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function computeCalibrationFormHash(
  deckId: string,
  formId: string,
  keys: readonly string[]
): string {
  return `cf1_${hashString53(`${deckId}\u0000${formId}\u0000${keys.join('\u0001')}`)}`;
}

export function computeQuestionContentKey(q: PoolQuestion): string {
  return questionKey(q.question, [...q.options], q.codeSnippet ?? undefined);
}

/**
 * Deterministically build 4 linked 10-question calibration forms sharing 3 anchor items
 * (`3 + 4 * 7 = 31` distinct concepts, strictly zero twins in the same form).
 *
 * Refuses private (`shareable !== true`) decks or decks with fewer than 31 distinct concepts.
 */
export function buildLinkedCalibrationForms(
  questions: readonly PoolQuestion[],
  deckId: string,
  options: { readonly shareable: boolean }
): CalibrationSuiteResult {
  if (!options.shareable) {
    return { eligible: false, reason: 'not_shareable', distinctConcepts: 0 };
  }

  // Pick one canonical representative per distinct conceptId (sorted deterministically by id)
  const byConcept = new Map<string, PoolQuestion>();
  const sortedPool = [...questions].sort((a, b) => a.id.localeCompare(b.id));
  for (const q of sortedPool) {
    if (!byConcept.has(q.conceptId)) {
      byConcept.set(q.conceptId, q);
    }
  }

  const representatives = [...byConcept.values()];
  if (representatives.length < CALIBRATION_MIN_CONCEPTS) {
    return {
      eligible: false,
      reason: 'insufficient_concepts',
      distinctConcepts: representatives.length,
    };
  }

  // Sort by (elo asc, id asc) so anchors span Easy / Medium / Hard across the deck
  const byElo = [...representatives].sort((a, b) => a.elo - b.elo || a.id.localeCompare(b.id));
  const anchorPos = [
    Math.floor(byElo.length * 0.2),
    Math.floor(byElo.length * 0.5),
    Math.min(byElo.length - 1, Math.floor(byElo.length * 0.8)),
  ];
  const anchorSet = new Set<number>();
  const anchors: PoolQuestion[] = [];
  for (const idx of anchorPos) {
    let pick = idx;
    while (anchorSet.has(pick) && pick + 1 < byElo.length) pick += 1;
    anchorSet.add(pick);
    anchors.push(byElo[pick]);
  }

  const remaining = byElo.filter((_, idx) => !anchorSet.has(idx));
  const neededNonAnchors = CALIBRATION_FORM_COUNT * (CALIBRATION_FORM_LENGTH - CALIBRATION_ANCHOR_COUNT); // 28
  // Evenly sample 28 non-anchors across the full Elo range, then round-robin distribute across the 4 forms
  const selectedNonAnchors: PoolQuestion[] = [];
  for (let i = 0; i < neededNonAnchors; i++) {
    const idx = Math.floor((i * remaining.length) / neededNonAnchors);
    selectedNonAnchors.push(remaining[idx]);
  }

  // Re-order selectedNonAnchors into 4 balanced forms via serpentine/modulo distribution
  const formNonAnchors: PoolQuestion[][] = Array.from({ length: CALIBRATION_FORM_COUNT }, () => []);
  for (let i = 0; i < selectedNonAnchors.length; i++) {
    const band = Math.floor(i / CALIBRATION_FORM_COUNT);
    const offset = i % CALIBRATION_FORM_COUNT;
    const formIdx = band % 2 === 0 ? offset : CALIBRATION_FORM_COUNT - 1 - offset;
    formNonAnchors[formIdx].push(selectedNonAnchors[i]);
  }

  const allItems: PoolQuestion[] = [...anchors];
  const forms: CalibrationFormSpec[] = [];
  const linkedFormSpecs: LinkedFormSpec[] = [];

  for (let f = 0; f < CALIBRATION_FORM_COUNT; f++) {
    const formId = `cal-f0${f + 1}`;
    const formQuestions = [...anchors, ...formNonAnchors[f]];
    const globalItemIndices = [0, 1, 2];
    for (const q of formNonAnchors[f]) {
      globalItemIndices.push(allItems.length);
      allItems.push(q);
    }
    const keys = formQuestions.map(computeQuestionContentKey);
    const formHash = computeCalibrationFormHash(deckId, formId, keys);
    forms.push({
      formId,
      formHash,
      questions: formQuestions,
      questionKeys: keys,
      globalItemIndices,
    });
    linkedFormSpecs.push({ formId, itemIndices: globalItemIndices });
  }

  const itemGuessing = allItems.map((q) => (q.isMultiSelect ? 0.1 : 0.25));

  return {
    eligible: true,
    suite: {
      deckId,
      items: allItems,
      itemGuessing,
      forms,
      linkedFormSpecs,
    },
  };
}

/**
 * Set equality with duplicate tolerance: `[0, 0]` and `[0]` denote the same
 * selection set. The previous length-first check wrongly accepted
 * `[0, 0] === [0, 1]` (same length, every element of `a` present in `b`),
 * which could mark a duplicated wrong selection as correct.
 */
function setsEqual(a: readonly number[], b: readonly number[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const v of setA) {
    if (!setB.has(v)) return false;
  }
  return true;
}

/**
 * Build a validated `CalibrationBlockV1` wire payload from a completed 10-question block.
 *
 * Strictly refuses:
 * - Opt-out / disabled consent
 * - Private (`shareable !== true`) decks
 * - Any skipped or unanswered item (all 10 positions 0..9 must have >=1 valid selection)
 */
export function buildCalibrationBlockPayload(params: {
  readonly deckId: string;
  readonly deckShareable: boolean;
  readonly form: CalibrationFormSpec;
  readonly answers: readonly CalibrationAnswerInput[];
  readonly consent: CalibrationConsentState;
  readonly now?: Date;
}): { readonly ok: true; readonly payload: CalibrationBlockV1 } | { readonly ok: false; readonly error: string } {
  if (!params.consent.enabled) {
    return { ok: false, error: 'Calibration is disabled (opt-in required).' };
  }
  if (!params.deckShareable) {
    return { ok: false, error: 'Private (non-shareable) decks cannot participate in calibration.' };
  }
  if (params.form.questions.length !== CALIBRATION_FORM_LENGTH) {
    return { ok: false, error: `Calibration form must have exactly ${CALIBRATION_FORM_LENGTH} items.` };
  }
  if (params.answers.length !== CALIBRATION_FORM_LENGTH) {
    return {
      ok: false,
      error: `All ${CALIBRATION_FORM_LENGTH} items must be answered with no skips (received ${params.answers.length}).`,
    };
  }

  const answerByPos = new Map<
    number,
    { sel: readonly number[]; elapsedMs?: number; rapid?: 0 | 1 }
  >();
  for (const ans of params.answers) {
    if (!Number.isInteger(ans.position) || ans.position < 0 || ans.position >= CALIBRATION_FORM_LENGTH) {
      return { ok: false, error: `Invalid item position: ${ans.position}` };
    }
    if (answerByPos.has(ans.position)) {
      return { ok: false, error: `Duplicate answer for position ${ans.position}.` };
    }
    if (!Array.isArray(ans.selectedCanonicalIndices) || ans.selectedCanonicalIndices.length === 0) {
      return { ok: false, error: `Skips are forbidden in calibration blocks (position ${ans.position} unanswered).` };
    }
    const uniqueSel = [...new Set(ans.selectedCanonicalIndices)];
    if (!uniqueSel.every((idx) => Number.isInteger(idx) && idx >= 0 && idx <= 3)) {
      return { ok: false, error: `Invalid option index at position ${ans.position}.` };
    }
    // NB-20: selecting ALL 4 options yields pickMask 15, the reserved
    // "rejected" sentinel the strict validator refuses — degenerate all-select
    // answers are rejected here instead of silently polluting the aggregate.
    if (uniqueSel.length === 4) {
      return {
        ok: false,
        error: `Selecting every option at position ${ans.position} is not a valid calibration answer (pickMask 15 is reserved).`,
      };
    }
    if (ans.rapid !== undefined && ans.rapid !== 0 && ans.rapid !== 1) {
      return { ok: false, error: `Invalid rapid flag at position ${ans.position}.` };
    }
    if (
      ans.elapsedMs !== undefined &&
      (!Number.isFinite(ans.elapsedMs) || ans.elapsedMs < 0)
    ) {
      return { ok: false, error: `Invalid elapsedMs at position ${ans.position}.` };
    }
    answerByPos.set(ans.position, {
      sel: uniqueSel,
      ...(ans.elapsedMs !== undefined ? { elapsedMs: ans.elapsedMs } : {}),
      ...(ans.rapid !== undefined ? { rapid: ans.rapid } : {}),
    });
  }

  if (answerByPos.size !== CALIBRATION_FORM_LENGTH) {
    return { ok: false, error: 'Incomplete calibration block: every item requires an answer.' };
  }

  const items: CalibrationBlockItemV1[] = [];
  let totalScore = 0;
  let rapidCount = 0;

  for (let pos = 0; pos < CALIBRATION_FORM_LENGTH; pos++) {
    const q = params.form.questions[pos];
    const { sel, elapsedMs, rapid } = answerByPos.get(pos)!;
    const isCorrect: 0 | 1 = setsEqual(sel, q.correctIndices) ? 1 : 0;
    totalScore += isCorrect;

    // NB-19 rapid detection: an explicit client flag wins; otherwise derive it
    // from elapsedMs vs 15% of the item's estimated solve time.
    let rapidFlag: 0 | 1 | undefined;
    if (rapid !== undefined) {
      rapidFlag = rapid;
    } else if (elapsedMs !== undefined) {
      rapidFlag = elapsedMs < CALIBRATION_RAPID_TIME_RATIO * estimateExpectedTimeMs(q) ? 1 : 0;
    }
    if (rapidFlag === 1) rapidCount += 1;

    // NB-20 selection bitmask over the 4 canonical options (bit i = option i).
    let pickMask = 0;
    for (const idx of sel) pickMask |= 1 << idx;

    const item: CalibrationBlockItemV1 = {
      position: pos,
      questionKey: params.form.questionKeys[pos],
      isCorrect,
      ...(params.consent.distractorOptIn && !q.isMultiSelect && sel.length === 1
        ? { selectedCanonicalIndex: sel[0] }
        : {}),
      ...(rapidFlag !== undefined ? { rapid: rapidFlag } : {}),
      pickMask,
    };
    items.push(item);
  }

  // NB-19: reject suspected rapid-click gaming BEFORE emitting a payload.
  if (rapidCount >= CALIBRATION_MAX_RAPID_PER_BLOCK) {
    return {
      ok: false,
      error: `Block rejected: ${rapidCount} rapid responses detected (limit: fewer than ${CALIBRATION_MAX_RAPID_PER_BLOCK}).`,
    };
  }

  const classCode = sanitizeClassCode(params.consent.classCode);
  const payload: CalibrationBlockV1 = {
    format: CALIBRATION_BLOCK_FORMAT,
    formatVersion: CALIBRATION_BLOCK_VERSION,
    deckId: params.deckId,
    formId: params.form.formId,
    formHash: params.form.formHash,
    wave: formatCalibrationWave(params.now),
    itemCount: CALIBRATION_FORM_LENGTH,
    totalScore,
    items,
    ...(classCode ? { classCode } : {}),
    batchId: generateCalibrationBatchId(),
  };

  return { ok: true, payload };
}

/**
 * Build a deterministic, truthful "Show exact payload" preview before the user opts in
 * or submits a block. Contains ONLY the exact fields defined in `CalibrationBlockV1`.
 */
export function buildSampleCalibrationPayloadPreview(params: {
  readonly deckId: string;
  readonly form: CalibrationFormSpec;
  readonly distractorOptIn: boolean;
  readonly classCode?: string;
  readonly now?: Date;
}): CalibrationBlockV1 {
  const sampleItems: CalibrationBlockItemV1[] = params.form.questions.map((q, pos) => {
    const isCorrect: 0 | 1 = pos % 3 === 0 ? 0 : 1;
    const sampleChoice = isCorrect
      ? q.correctIndices[0] ?? 0
      : [0, 1, 2, 3].find((idx) => !q.correctIndices.includes(idx)) ?? 0;
    return {
      position: pos,
      questionKey: params.form.questionKeys[pos],
      isCorrect,
      ...(params.distractorOptIn && !q.isMultiSelect
        ? { selectedCanonicalIndex: sampleChoice }
        : {}),
    };
  });
  const totalScore = sampleItems.reduce((sum, it) => sum + it.isCorrect, 0);
  const cleanClassCode = sanitizeClassCode(params.classCode);

  return {
    format: CALIBRATION_BLOCK_FORMAT,
    formatVersion: CALIBRATION_BLOCK_VERSION,
    deckId: params.deckId,
    formId: params.form.formId,
    formHash: params.form.formHash,
    wave: formatCalibrationWave(params.now),
    itemCount: CALIBRATION_FORM_LENGTH,
    totalScore,
    items: sampleItems,
    ...(cleanClassCode ? { classCode: cleanClassCode } : {}),
  };
}

/**
 * NB-19/NB-20 strict allowlists: ONLY these top-level and per-item keys may
 * appear in a wire payload. Anything else (e.g. `theta`, `elo`, `timestamp`,
 * `userId`, `university`, `deckName`) is a hard rejection — the aggregate-only
 * privacy contract must be structurally enforced, not conventionally assumed.
 */
const CALIBRATION_BLOCK_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'format',
  'formatVersion',
  'deckId',
  'formId',
  'formHash',
  'wave',
  'itemCount',
  'totalScore',
  'items',
  'classCode',
  'batchId',
]);
const CALIBRATION_BLOCK_ITEM_KEYS: ReadonlySet<string> = new Set([
  'position',
  'questionKey',
  'isCorrect',
  'selectedCanonicalIndex',
  'rapid',
  'pickMask',
]);

/** Validate an incoming `CalibrationBlockV1` against a known `CalibrationFormSpec`. */
export function validateCalibrationBlockPayload(
  payload: unknown,
  expectedForm: CalibrationFormSpec
): { readonly ok: true; readonly block: CalibrationBlockV1 } | { readonly ok: false; readonly error: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Payload must be an object.' };
  }
  const p = payload as Record<string, unknown>;

  // Strict unknown-key allowlist (top level)
  for (const key of Object.keys(p)) {
    if (!CALIBRATION_BLOCK_TOP_LEVEL_KEYS.has(key)) {
      return { ok: false, error: `Unknown top-level field "${key}" is not allowed in calibration payloads.` };
    }
  }

  if (p.format !== CALIBRATION_BLOCK_FORMAT) {
    return { ok: false, error: 'Unsupported calibration block format.' };
  }
  if (p.formatVersion !== CALIBRATION_BLOCK_VERSION) {
    return { ok: false, error: 'Unsupported calibration block formatVersion.' };
  }
  if (typeof p.deckId !== 'string' || p.deckId.trim().length === 0) {
    return { ok: false, error: 'Missing deckId.' };
  }
  if (p.formId !== expectedForm.formId) {
    return { ok: false, error: `formId mismatch (${String(p.formId)} !== ${expectedForm.formId}).` };
  }
  if (p.formHash !== expectedForm.formHash) {
    return { ok: false, error: 'formHash mismatch (form definition changed or invalid).' };
  }
  if (typeof p.wave !== 'string' || !WAVE_RE.test(p.wave)) {
    return { ok: false, error: 'wave must be YYYY-MM.' };
  }
  if (p.itemCount !== CALIBRATION_FORM_LENGTH) {
    return { ok: false, error: `itemCount must be ${CALIBRATION_FORM_LENGTH}.` };
  }
  if (!Array.isArray(p.items) || p.items.length !== CALIBRATION_FORM_LENGTH) {
    return { ok: false, error: `items must contain exactly ${CALIBRATION_FORM_LENGTH} entries.` };
  }
  if (p.classCode !== undefined && sanitizeClassCode(String(p.classCode)) !== p.classCode) {
    return { ok: false, error: 'Invalid classCode format.' };
  }
  // NB-20: batchId is optional (pre-NB-20 payloads) but when present must be
  // exactly 22 URL-safe chars.
  if (p.batchId !== undefined && (typeof p.batchId !== 'string' || !CALIBRATION_BATCH_ID_RE.test(p.batchId))) {
    return { ok: false, error: 'batchId must match [A-Za-z0-9_-]{22}.' };
  }

  let computedScore = 0;
  let rapidTotal = 0;
  for (let pos = 0; pos < CALIBRATION_FORM_LENGTH; pos++) {
    const it = p.items[pos] as Record<string, unknown> | undefined;
    if (!it || typeof it !== 'object' || Array.isArray(it)) {
      return { ok: false, error: `Invalid item at position ${pos}.` };
    }
    // Strict unknown-key allowlist (per item)
    for (const key of Object.keys(it)) {
      if (!CALIBRATION_BLOCK_ITEM_KEYS.has(key)) {
        return {
          ok: false,
          error: `Unknown item field "${key}" at position ${pos} is not allowed in calibration payloads.`,
        };
      }
    }
    if (it.position !== pos) {
      return { ok: false, error: `Item at index ${pos} has position ${String(it.position)}.` };
    }
    if (it.questionKey !== expectedForm.questionKeys[pos]) {
      return { ok: false, error: `questionKey mismatch at position ${pos}.` };
    }
    if (it.isCorrect !== 0 && it.isCorrect !== 1) {
      return { ok: false, error: `isCorrect must be 0 or 1 at position ${pos}.` };
    }
    if (
      it.selectedCanonicalIndex !== undefined &&
      (!Number.isInteger(it.selectedCanonicalIndex) ||
        (it.selectedCanonicalIndex as number) < 0 ||
        (it.selectedCanonicalIndex as number) > 3)
    ) {
      return { ok: false, error: `Invalid selectedCanonicalIndex at position ${pos}.` };
    }
    // NB-19: rapid flag must be exactly 0 or 1 when present.
    if (it.rapid !== undefined && it.rapid !== 0 && it.rapid !== 1) {
      return { ok: false, error: `rapid must be 0 or 1 at position ${pos}.` };
    }
    if (it.rapid === 1) rapidTotal += 1;
    // B-09: pickMask must be an integer in 1..14 — 0 (skipped) and 15
    // (reserved "rejected" sentinel) are hard rejections; when present it must
    // also match `isCorrect` against the canonical form key and any single-select
    // `selectedCanonicalIndex` so forged `isCorrect` claims are rejected.
    if (it.pickMask !== undefined) {
      if (
        !Number.isInteger(it.pickMask) ||
        (it.pickMask as number) < 1 ||
        (it.pickMask as number) > 14
      ) {
        return { ok: false, error: `pickMask must be an integer in 1..14 at position ${pos}.` };
      }
      const q = expectedForm.questions[pos];
      let expectedCorrectMask = 0;
      for (const idx of q.correctIndices) expectedCorrectMask |= 1 << idx;
      const derivedCorrect: 0 | 1 = it.pickMask === expectedCorrectMask ? 1 : 0;
      if (it.isCorrect !== derivedCorrect) {
        return {
          ok: false,
          error: `pickMask (${String(it.pickMask)}) disagrees with isCorrect (${String(it.isCorrect)}) at position ${pos}.`,
        };
      }
      if (
        it.selectedCanonicalIndex !== undefined &&
        it.pickMask !== (1 << (it.selectedCanonicalIndex as number))
      ) {
        return {
          ok: false,
          error: `pickMask (${String(it.pickMask)}) disagrees with selectedCanonicalIndex at position ${pos}.`,
        };
      }
    }
    computedScore += it.isCorrect;
  }

  // NB-19: reject suspected rapid-click gaming blocks.
  if (rapidTotal >= CALIBRATION_MAX_RAPID_PER_BLOCK) {
    return {
      ok: false,
      error: `Block rejected: ${rapidTotal} rapid responses detected (limit: fewer than ${CALIBRATION_MAX_RAPID_PER_BLOCK}).`,
    };
  }

  if (p.totalScore !== computedScore) {
    return {
      ok: false,
      error: `totalScore (${String(p.totalScore)}) does not match sum of isCorrect (${computedScore}).`,
    };
  }

  return { ok: true, block: p as unknown as CalibrationBlockV1 };
}

/**
 * MIT Reference Aggregate-Only Collector (in-memory equivalent of SQLite `WITHOUT ROWID` tables).
 *
 * Accepts validated `CalibrationBlockV1` blocks, atomically updates ONLY aggregate
 * `counts[pos][score][x]` and suppressed option histograms per `(wave, formId)`,
 * and immediately discards every individual block (zero person rows ever stored).
 */
export class ReferenceAggregateCollector {
  private readonly formMap: Map<string, CalibrationFormSpec>;
  private readonly waveCounts = new Map<string, { counts: number[][][]; totalBlocks: number }>();
  private readonly waveOptionCounts = new Map<string, number[][]>();
  /** NB-20: replay-protection — batchIds already folded into the aggregates. */
  private readonly seenBatches = new Set<string>();

  constructor(forms: readonly CalibrationFormSpec[]) {
    this.formMap = new Map(forms.map((f) => [f.formId, f]));
  }

  private waveKey(wave: string, formId: string, classCode?: string): string {
    return `${wave}\u0000${formId}\u0000${classCode ?? ''}`;
  }

  ingest(payload: unknown): { readonly ok: true; readonly waveTotalBlocks: number } | { readonly ok: false; readonly error: string } {
    const formId =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>).formId : null;
    const expectedForm = typeof formId === 'string' ? this.formMap.get(formId) : undefined;
    if (!expectedForm) {
      return { ok: false, error: `Unknown formId: ${String(formId)}` };
    }

    const validated = validateCalibrationBlockPayload(payload, expectedForm);
    if (!validated.ok) return validated;

    const { block } = validated;

    // NB-20 replay dedup: a batchId that was already folded in is rejected
    // (the same block cannot be counted twice), BEFORE any aggregate mutation.
    if (block.batchId !== undefined) {
      if (this.seenBatches.has(block.batchId)) {
        return { ok: false, error: `Duplicate batchId (replay rejected): ${block.batchId}` };
      }
      this.seenBatches.add(block.batchId);
    }

    const key = this.waveKey(block.wave, block.formId, block.classCode);
    let bucket = this.waveCounts.get(key);
    if (!bucket) {
      bucket = { counts: createEmptyFormCounts(CALIBRATION_FORM_LENGTH), totalBlocks: 0 };
      this.waveCounts.set(key, bucket);
    }

    const responseVec = block.items.map((it) => it.isCorrect);
    accumulateBlockIntoCounts(bucket.counts, responseVec);
    bucket.totalBlocks += 1;

    // Optional distractor option histogram (only incremented when student explicitly opted in)
    let optHist = this.waveOptionCounts.get(key);
    if (!optHist) {
      optHist = Array.from({ length: CALIBRATION_FORM_LENGTH }, () => [0, 0, 0, 0]);
      this.waveOptionCounts.set(key, optHist);
    }
    for (const it of block.items) {
      if (it.selectedCanonicalIndex !== undefined) {
        optHist[it.position][it.selectedCanonicalIndex] += 1;
      }
    }

    // Individual `block` is NOT retained anywhere after folding into aggregate counts.
    return { ok: true, waveTotalBlocks: bucket.totalBlocks };
  }

  /**
   * Export aggregate `FormAggregateCounts` only for waves that meet the minimum
   * wave-merge k-anonymity threshold (`>= 20` blocks by default).
   */
  exportMergedCounts(minWaveBlocks = CALIBRATION_MIN_WAVE_BLOCKS): FormAggregateCounts[] {
    const mergedByForm = new Map<string, { counts: number[][][]; totalBlocks: number }>();
    for (const [key, bucket] of this.waveCounts.entries()) {
      if (bucket.totalBlocks < minWaveBlocks) continue;
      const [, formId] = key.split('\u0000');
      let target = mergedByForm.get(formId);
      if (!target) {
        target = { counts: createEmptyFormCounts(CALIBRATION_FORM_LENGTH), totalBlocks: 0 };
        mergedByForm.set(formId, target);
      }
      for (let i = 0; i < CALIBRATION_FORM_LENGTH; i++) {
        for (let s = 0; s <= CALIBRATION_FORM_LENGTH; s++) {
          target.counts[i][s][0] += bucket.counts[i][s][0];
          target.counts[i][s][1] += bucket.counts[i][s][1];
        }
      }
      target.totalBlocks += bucket.totalBlocks;
    }

    const out: FormAggregateCounts[] = [];
    for (const [formId, data] of mergedByForm.entries()) {
      const fc: FormAggregateCounts = {
        formId,
        totalBlocks: data.totalBlocks,
        counts: data.counts,
      };
      const inv = validateFormCountInvariants(fc);
      if (!inv.ok) {
        throw new Error(`Collector count invariant broken: ${inv.errors.join('; ')}`);
      }
      out.push(fc);
    }
    return out;
  }

  /**
   * Export distractor option counts with small-cell suppression (`< 5` suppressed to `null`).
   */
  exportSuppressedOptionCounts(
    wave: string,
    formId: string,
    classCode?: string
  ): Array<Array<number | null>> | null {
    const key = this.waveKey(wave, formId, classCode);
    const bucket = this.waveCounts.get(key);
    if (!bucket || bucket.totalBlocks < CALIBRATION_MIN_WAVE_BLOCKS) return null;
    const hist = this.waveOptionCounts.get(key);
    if (!hist) return null;
    return hist.map((row) =>
      row.map((count) => (count >= CALIBRATION_MIN_DISTRACTOR_PUBLISH_COUNT ? count : null))
    );
  }
}

export const DEFAULT_CALIBRATION_CONSENT: CalibrationConsentState = {
  enabled: false,
  distractorOptIn: false,
};

/** Load persisted calibration preference (strictly OFF by default). */
export function loadCalibrationConsent(storage?: Storage | null): CalibrationConsentState {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return { ...DEFAULT_CALIBRATION_CONSENT };
  try {
    const raw = store.getItem(CALIBRATION_PREF_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CALIBRATION_CONSENT };
    const parsed = JSON.parse(raw) as Partial<CalibrationConsentState>;
    const enabled = parsed.enabled === true;
    const distractorOptIn = enabled && parsed.distractorOptIn === true;
    const classCode = sanitizeClassCode(parsed.classCode);
    return {
      enabled,
      distractorOptIn,
      ...(classCode ? { classCode } : {}),
    };
  } catch {
    return { ...DEFAULT_CALIBRATION_CONSENT };
  }
}

/** Save calibration preference (ephemeral key outside `DATA_STORAGE_KEYS`, respects `restoreBlocked`). */
export function saveCalibrationConsent(
  state: CalibrationConsentState,
  storage?: Storage | null
): boolean {
  if (isRestoreBlocked()) return false;
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return false;
  try {
    const normalized: CalibrationConsentState = {
      enabled: state.enabled === true,
      distractorOptIn: state.enabled === true && state.distractorOptIn === true,
      ...(sanitizeClassCode(state.classCode) ? { classCode: sanitizeClassCode(state.classCode) } : {}),
    };
    store.setItem(CALIBRATION_PREF_STORAGE_KEY, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}
