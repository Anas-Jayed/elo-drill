/**
 * DeckPack v1 Schema, Strict Import Routing, Provenance & Shareability Guards (B-03, B-10).
 *
 * Implements Opus Round 4's DeckPack v1 contract:
 * - Envelope fields: `format`, `formatVersion`, `deckId` (UUID), `revision`, `title`,
 *   `languages`, `shareable`, `license` (SPDX ID or `null`), `attribution`, `origin`,
 *   `requires` (hard-refuse unknown features), `ext` (preserve unknown fields on re-export),
 *   `category`, `chapterNotes`, `questions`.
 * - Strict 3-step import order:
 *     1. Bare array -> legacy (`origin: "unknown"`, `shareable: false`, generated UUID)
 *     2. `format` present -> strict DeckPack v1 validation (NEVER falls back to legacy)
 *     3. Object with `questions` -> legacy (`origin: "unknown"`, `shareable: false`, persisted UUID)
 * - Publishing rule:
 *     `shareable === true && license !== null && origin !== "past-paper" && origin !== "unknown"`
 * - Per-question provenance (`deckId`, `shareable`, `origin`) lives OUTSIDE the 14 canonical
 *   `PoolQuestion` keys so frozen fixtures and question records remain untouched.
 * - Merging ANY private question forces the merged deck to `shareable: false`.
 * - Cross-deck `id` / `conceptId` collisions are deterministically scoped on incoming items
 *   so existing user progress (`questionStats`, `conceptStats`) is never silently broken.
 * - Any `verified` claim inside imported files is unconditionally ignored & stripped.
 */

import type { PoolQuestion } from '../types/quiz';

export const DECKPACK_FORMAT = 'elo-drill/deckpack' as const;
export const DECKPACK_FORMAT_VERSION = 1 as const;

/** Feature capabilities this client understands in `DeckPackV1.requires`. */
export const SUPPORTED_DECKPACK_FEATURES: ReadonlySet<string> = new Set([
  'glossary',
  'estimated-time',
  'chapter-notes',
  'mnemonic',
]);

export type DeckOrigin = 'manual' | 'generated' | 'community' | 'past-paper' | 'unknown';

const VALID_ORIGINS: ReadonlySet<DeckOrigin> = new Set([
  'manual',
  'generated',
  'community',
  'past-paper',
  'unknown',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Explicit allowlist of redistributable SPDX license identifiers permitted for
 * public sharing / DeckPack publishing (B-15).
 * Non-redistributable strings like "UNLICENSED" or "LicenseRef-Proprietary" are rejected.
 */
export const ALLOWED_PUBLISHABLE_SPDX_LICENSES: ReadonlySet<string> = new Set([
  'CC0-1.0',
  'CC-BY-4.0',
  'CC-BY-SA-4.0',
  'CC-BY-3.0',
  'CC-BY-SA-3.0',
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-3-Clause',
  'BSD-2-Clause',
  'Unlicense',
]);

export function isAllowedPublishableLicense(license: unknown): license is string {
  return typeof license === 'string' && ALLOWED_PUBLISHABLE_SPDX_LICENSES.has(license.trim());
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isDisallowedOrigin(origin: DeckOrigin | undefined | null): boolean {
  return !origin || origin === 'past-paper' || origin === 'unknown';
}

function mostRestrictiveOrigin(a: DeckOrigin, b: DeckOrigin): DeckOrigin {
  if (a === 'past-paper' || b === 'past-paper') return 'past-paper';
  if (a === 'unknown' || b === 'unknown') return 'unknown';
  return b;
}

const KNOWN_DECKPACK_TOP_KEYS = new Set([
  'format',
  'formatVersion',
  'deckId',
  'revision',
  'title',
  'languages',
  'shareable',
  'license',
  'attribution',
  'origin',
  'requires',
  'ext',
  'category',
  'subject',
  'chapterNotes',
  'questions',
  // Explicitly stripped / never trusted from imported files
  'verified',
]);

export interface DeckAttributionEntry {
  readonly name: string;
  readonly url?: string;
  readonly changes?: string;
}

export interface DeckPackMeta {
  readonly deckId: string;
  readonly revision: number;
  readonly title?: string;
  readonly languages: readonly string[];
  readonly shareable: boolean;
  readonly license: string | null;
  readonly attribution: readonly DeckAttributionEntry[];
  readonly origin: DeckOrigin;
  readonly requires: readonly string[];
  readonly ext: Record<string, unknown>;
  readonly sourceKind: 'deckpack-v1' | 'legacy-array' | 'legacy-object';
}

export interface DeckPackV1 {
  readonly format: typeof DECKPACK_FORMAT;
  readonly formatVersion: typeof DECKPACK_FORMAT_VERSION;
  readonly deckId: string;
  readonly revision: number;
  readonly title: string;
  readonly languages: readonly string[];
  readonly shareable: boolean;
  readonly license: string | null;
  readonly attribution: readonly DeckAttributionEntry[];
  readonly origin: DeckOrigin;
  readonly requires: readonly string[];
  readonly ext: Record<string, unknown>;
  readonly category?: string;
  readonly chapterNotes?: Record<string, string[]>;
  readonly questions: readonly PoolQuestion[];
}

/** Per-question provenance stored BESIDE questions (outside the 14 canonical PoolQuestion keys). */
export interface QuestionProvenanceRecord {
  readonly deckId: string;
  readonly shareable: boolean;
  readonly origin: DeckOrigin;
}

export type QuestionProvenanceMap = Record<string, QuestionProvenanceRecord>;

export type DeckFeatureGate =
  | 'share_link'
  | 'calibration'
  | 'bug_report'
  | 'exemplar_prompt'
  | 'local_backup';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Generate a valid RFC-4122 UUID v4 (crypto-backed when available). */
export function generateDeckUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isValidDeckUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

/** Validate attribution URLs strictly to http(s) to avoid javascript:/data: XSS vectors. */
function sanitizeAttributionUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch {
    // invalid URL ignored
  }
  return undefined;
}

/** Deep-clone plain JSON data while stripping prototype keys and untrusted `verified` claims. */
function sanitizeExtRecord(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(key) || key === 'verified') continue;
    if (value === undefined) continue;
    try {
      out[key] = JSON.parse(JSON.stringify(value));
    } catch {
      // Skip non-serializable values
    }
  }
  return out;
}

/**
 * Return every blocking reason preventing a deck from being published/shared publicly.
 * Strictly fail-closed (B-15):
 *  - Missing meta, `shareable !== true`, or `origin` missing / "past-paper" / "unknown" blocks.
 *  - `license` must be in `ALLOWED_PUBLISHABLE_SPDX_LICENSES`.
 *  - Any provenance record with `shareable !== true` or disallowed origin blocks.
 *  - When `questions` is supplied (non-empty), EVERY question ID must have a provenance record.
 */
export function getSharingBlockers(
  meta?: Partial<Pick<DeckPackMeta, 'shareable' | 'license' | 'origin'>> | null,
  provenance?: QuestionProvenanceMap | null,
  questions?: readonly Pick<PoolQuestion, 'id'>[] | null
): string[] {
  const blockers: string[] = [];
  if (!meta) {
    blockers.push('Deck metadata is missing (fail-closed).');
    return blockers;
  }
  if (meta.shareable !== true) {
    blockers.push('Deck is marked shareable: false (or unset).');
  }
  if (isDisallowedOrigin(meta.origin)) {
    blockers.push('Deck origin must be manual, generated, or community (not past-paper or unknown).');
  }
  if (!isAllowedPublishableLicense(meta.license)) {
    blockers.push(
      'Deck must declare an allowed redistributable SPDX license (e.g. CC-BY-4.0, CC0-1.0, MIT).'
    );
  }
  if (provenance) {
    let hasPrivateRecord = false;
    for (const key of Object.keys(provenance)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const rec = provenance[key];
      if (!rec || rec.shareable !== true || isDisallowedOrigin(rec.origin)) {
        hasPrivateRecord = true;
        break;
      }
    }
    if (hasPrivateRecord) {
      blockers.push('Deck contains one or more private, past-paper, or unknown-origin questions.');
    }
  }
  if (questions && questions.length > 0) {
    if (!provenance) {
      blockers.push('Question provenance map is missing for this deck.');
    } else {
      for (const q of questions) {
        if (FORBIDDEN_KEYS.has(q.id) || !hasOwn(provenance, q.id)) {
          blockers.push('One or more questions are missing verified provenance records.');
          break;
        }
      }
    }
  }
  return blockers;
}

/**
 * Unified fail-closed publishing predicate (B-15 / Opus Round 4):
 * `shareable === true && allowedSpdxLicense && origin not past-paper/unknown && clean provenance`.
 */
export function canPublish(
  meta?: Partial<Pick<DeckPackMeta, 'shareable' | 'license' | 'origin'>> | null,
  provenance?: QuestionProvenanceMap | null,
  questions?: readonly Pick<PoolQuestion, 'id'>[] | null
): boolean {
  return getSharingBlockers(meta, provenance, questions).length === 0;
}

/** Alias of `canPublish` retained for existing callers. */
export function isDeckPublishable(
  meta?: Partial<Pick<DeckPackMeta, 'shareable' | 'license' | 'origin'>> | null,
  provenance?: QuestionProvenanceMap | null,
  questions?: readonly Pick<PoolQuestion, 'id'>[] | null
): boolean {
  return canPublish(meta, provenance, questions);
}

/**
 * Returns true if the deck (or any question inside it) is private / unverified / non-shareable.
 * Strictly FAIL-CLOSED (B-15): missing `meta`, unset `shareable`, missing/`unknown`/`past-paper`
 * origin, any private/unknown provenance record, or missing question provenance returns `true`.
 */
export function isDeckPrivate(
  meta?: Partial<Pick<DeckPackMeta, 'shareable' | 'origin'>> | null,
  provenance?: QuestionProvenanceMap | null,
  questions?: readonly Pick<PoolQuestion, 'id'>[] | null
): boolean {
  if (!meta) return true;
  if (meta.shareable !== true) return true;
  if (isDisallowedOrigin(meta.origin)) return true;
  if (provenance) {
    for (const key of Object.keys(provenance)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const rec = provenance[key];
      if (!rec || rec.shareable !== true || isDisallowedOrigin(rec.origin)) {
        return true;
      }
    }
  }
  if (questions && questions.length > 0) {
    if (!provenance) return true;
    for (const q of questions) {
      if (FORBIDDEN_KEYS.has(q.id) || !hasOwn(provenance, q.id)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Enforce B-03 & B-15 fail-closed deck restrictions across product features:
 * - Blocks share links, calibration, public bug reports, and "use as exemplar" prompts whenever
 *   a deck is private, unverified, missing metadata, or missing question provenance.
 * - Always permits clearly labelled local backup.
 */
export function checkDeckFeatureGate(
  feature: DeckFeatureGate,
  meta?: Partial<Pick<DeckPackMeta, 'shareable' | 'license' | 'origin'>> | null,
  provenance?: QuestionProvenanceMap | null,
  questions?: readonly Pick<PoolQuestion, 'id'>[] | null
): { readonly allowed: boolean; readonly reason?: string; readonly backupLabel?: string } {
  const priv = isDeckPrivate(meta, provenance, questions);
  if (feature === 'local_backup') {
    return {
      allowed: true,
      backupLabel: priv ? 'Local Private Backup (Not Shareable)' : 'Local Backup',
    };
  }
  if (priv) {
    const reasons: Record<Exclude<DeckFeatureGate, 'local_backup'>, string> = {
      share_link:
        'Private or unverified decks (shareable: false / unknown origin) cannot generate share links or be published.',
      calibration:
        'Private or unverified decks (shareable: false / unknown origin) are blocked from calibration blocks.',
      bug_report:
        'Private or unverified decks (shareable: false / unknown origin) are blocked from public GitHub bug reports.',
      exemplar_prompt:
        'Private or unverified decks (shareable: false / unknown origin) cannot be used as exemplar prompts.',
    };
    return { allowed: false, reason: reasons[feature] };
  }
  if (feature === 'share_link') {
    const blockers = getSharingBlockers(meta, provenance, questions);
    if (blockers.length > 0) {
      return {
        allowed: false,
        reason: blockers[0],
      };
    }
  }
  return { allowed: true };
}

export type DeckEnvelopeExtraction =
  | {
      readonly ok: true;
      readonly items: unknown[];
      readonly meta: DeckPackMeta;
      readonly category?: string;
      readonly chapterNotes?: Record<string, string[]>;
    }
  | { readonly ok: false; readonly error: string };

function extractChapterNotes(raw: unknown): Record<string, string[]> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const cleanedNotes: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (Array.isArray(v)) {
      const validBullets = v
        .filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
        .map((b) => b.trim());
      if (validBullets.length > 0) cleanedNotes[k.trim()] = validBullets;
    }
  }
  return Object.keys(cleanedNotes).length > 0 ? cleanedNotes : undefined;
}

/**
 * Strict 3-step DeckPack v1 / legacy import router (Opus Round 4):
 *   1. Bare array -> legacy (`origin: "unknown"`, `shareable: false`, generated UUID)
 *   2. `format` present -> validate `format`, `formatVersion`, and `requires`; NEVER fall back
 *   3. Object with `questions` -> legacy (`origin: "unknown"`, `shareable: false`, persisted UUID)
 */
export function extractDeckEnvelope(parsed: unknown): DeckEnvelopeExtraction {
  // Step 1: Bare array -> legacy
  if (Array.isArray(parsed)) {
    return {
      ok: true,
      items: parsed,
      meta: {
        deckId: generateDeckUuid(),
        revision: 1,
        languages: [],
        shareable: false,
        license: null,
        attribution: [],
        origin: 'unknown',
        requires: [],
        ext: {},
        sourceKind: 'legacy-array',
      },
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      error: 'Root JSON value must be a DeckPack v1 object, { "questions": [...] }, or a bare array.',
    };
  }

  const rec = parsed;

  // Step 2: `format` key present -> STRICT DeckPack v1 validation (NEVER fall back to legacy!)
  if (Object.prototype.hasOwnProperty.call(rec, 'format') && rec.format !== undefined) {
    if (rec.format !== DECKPACK_FORMAT) {
      return {
        ok: false,
        error: `Unsupported deck format "${String(rec.format)}" (expected "${DECKPACK_FORMAT}").`,
      };
    }
    if (
      typeof rec.formatVersion !== 'number' ||
      !Number.isInteger(rec.formatVersion) ||
      rec.formatVersion !== DECKPACK_FORMAT_VERSION
    ) {
      return {
        ok: false,
        error: `Unsupported DeckPack formatVersion "${String(rec.formatVersion)}" (only version ${DECKPACK_FORMAT_VERSION} is supported).`,
      };
    }

    // Validate `requires` strictly — refuse deck if ANY unknown feature is required
    let requires: string[] = [];
    if (rec.requires !== undefined) {
      if (!Array.isArray(rec.requires) || !rec.requires.every((f) => typeof f === 'string')) {
        return { ok: false, error: 'DeckPack "requires" must be an array of feature strings.' };
      }
      const unknownFeatures = rec.requires.filter(
        (f) => !SUPPORTED_DECKPACK_FEATURES.has(f.trim())
      );
      if (unknownFeatures.length > 0) {
        return {
          ok: false,
          error: `Unsupported DeckPack feature(s) in "requires": ${unknownFeatures.join(', ')}.`,
        };
      }
      requires = [...new Set(rec.requires.map((f) => f.trim()).filter(Boolean))];
    }

    if (!Array.isArray(rec.questions)) {
      return { ok: false, error: 'DeckPack v1 must include a "questions" array.' };
    }

    // deckId: accept provided UUID/non-empty ID or generate a UUID if absent
    let deckId: string;
    if (rec.deckId === undefined || rec.deckId === null) {
      deckId = generateDeckUuid();
    } else if (typeof rec.deckId === 'string' && rec.deckId.trim().length > 0) {
      deckId = rec.deckId.trim().slice(0, 128);
    } else {
      return { ok: false, error: 'DeckPack "deckId" must be a non-empty UUID string.' };
    }

    // revision
    let revision = 1;
    if (rec.revision !== undefined) {
      if (typeof rec.revision !== 'number' || !Number.isInteger(rec.revision) || rec.revision < 1) {
        return { ok: false, error: 'DeckPack "revision" must be a positive integer.' };
      }
      revision = rec.revision;
    }

    // origin
    let origin: DeckOrigin = 'unknown';
    if (rec.origin !== undefined) {
      if (typeof rec.origin !== 'string' || !VALID_ORIGINS.has(rec.origin as DeckOrigin)) {
        return {
          ok: false,
          error: `Invalid DeckPack "origin": "${String(rec.origin)}".`,
        };
      }
      origin = rec.origin as DeckOrigin;
    }

    // shareable: past-paper and unknown origins are ALWAYS forced non-shareable (B-03, B-15)
    if (rec.shareable !== undefined && typeof rec.shareable !== 'boolean') {
      return { ok: false, error: 'DeckPack "shareable" must be a boolean.' };
    }
    const rawShareable = typeof rec.shareable === 'boolean' ? rec.shareable : false;
    const shareable = isDisallowedOrigin(origin) ? false : rawShareable;

    // license: SPDX string or null (= no license granted); forced null for disallowed origins
    let license: string | null = null;
    if (rec.license !== undefined && rec.license !== null) {
      if (typeof rec.license !== 'string' || rec.license.trim().length === 0) {
        return { ok: false, error: 'DeckPack "license" must be an SPDX string or null.' };
      }
      license = isDisallowedOrigin(origin) ? null : rec.license.trim().slice(0, 80);
    }

    // title
    const title =
      typeof rec.title === 'string' && rec.title.trim().length > 0
        ? rec.title.trim().slice(0, 120)
        : undefined;

    // languages
    const languages: string[] = Array.isArray(rec.languages)
      ? [
          ...new Set(
            rec.languages
              .filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
              .map((l) => l.trim().toLowerCase().slice(0, 16))
          ),
        ]
      : [];

    // attribution
    const attribution: DeckAttributionEntry[] = [];
    if (Array.isArray(rec.attribution)) {
      for (const entry of rec.attribution) {
        if (!isPlainObject(entry)) continue;
        if (typeof entry.name !== 'string' || entry.name.trim().length === 0) continue;
        const url = sanitizeAttributionUrl(entry.url);
        const changes =
          typeof entry.changes === 'string' && entry.changes.trim().length > 0
            ? entry.changes.trim().slice(0, 240)
            : undefined;
        attribution.push({
          name: entry.name.trim().slice(0, 120),
          ...(url ? { url } : {}),
          ...(changes ? { changes } : {}),
        });
      }
    }

    // Preserve explicit `ext` AND any unknown top-level extension fields (stripping `verified`)
    const combinedExt: Record<string, unknown> = {};
    if (isPlainObject(rec.ext)) {
      Object.assign(combinedExt, sanitizeExtRecord(rec.ext));
    }
    for (const [k, v] of Object.entries(rec)) {
      if (KNOWN_DECKPACK_TOP_KEYS.has(k) || FORBIDDEN_KEYS.has(k)) continue;
      if (v !== undefined) {
        try {
          combinedExt[k] = JSON.parse(JSON.stringify(v));
        } catch {
          // ignore non-serializable
        }
      }
    }

    const rawCat =
      typeof rec.category === 'string'
        ? rec.category
        : typeof rec.subject === 'string'
          ? rec.subject
          : undefined;
    const category = rawCat && rawCat.trim().length > 0 ? rawCat.trim().slice(0, 60) : undefined;
    const chapterNotes = extractChapterNotes(rec.chapterNotes);

    return {
      ok: true,
      items: rec.questions,
      meta: {
        deckId,
        revision,
        ...(title ? { title } : {}),
        languages,
        shareable,
        license,
        attribution,
        origin,
        requires,
        ext: combinedExt,
        sourceKind: 'deckpack-v1',
      },
      ...(category ? { category } : {}),
      ...(chapterNotes ? { chapterNotes } : {}),
    };
  }

  // Step 3: Plain object with `questions` -> legacy (persisted deckId, origin: "unknown", shareable: false)
  if (Array.isArray(rec.questions)) {
    const persistedDeckId =
      typeof rec.deckId === 'string' && rec.deckId.trim().length > 0
        ? rec.deckId.trim().slice(0, 128)
        : generateDeckUuid();
    const rawCat =
      typeof rec.category === 'string'
        ? rec.category
        : typeof rec.subject === 'string'
          ? rec.subject
          : undefined;
    const category = rawCat && rawCat.trim().length > 0 ? rawCat.trim().slice(0, 60) : undefined;
    const chapterNotes = extractChapterNotes(rec.chapterNotes);

    return {
      ok: true,
      items: rec.questions,
      meta: {
        deckId: persistedDeckId,
        revision: 1,
        ...(typeof rec.title === 'string' && rec.title.trim().length > 0
          ? { title: rec.title.trim().slice(0, 120) }
          : {}),
        languages: [],
        shareable: false,
        license: null,
        attribution: [],
        origin: 'unknown',
        requires: [],
        ext: {},
        sourceKind: 'legacy-object',
      },
      ...(category ? { category } : {}),
      ...(chapterNotes ? { chapterNotes } : {}),
    };
  }

  return {
    ok: false,
    error: 'Root JSON value must be an array of question objects (or { "questions": [...] }).',
  };
}

/**
 * Build a clean `DeckPackV1` document for export, preserving `ext` unknown fields
 * and ensuring provenance / untrusted `verified` claims never leak onto canonical questions.
 */
export function buildDeckPackV1(params: {
  readonly questions: readonly PoolQuestion[];
  readonly title: string;
  readonly meta?: Partial<DeckPackMeta>;
  readonly category?: string;
  readonly chapterNotes?: Record<string, string[]>;
  readonly provenance?: QuestionProvenanceMap;
}): DeckPackV1 {
  let effectiveOrigin: DeckOrigin = params.meta?.origin ?? 'unknown';
  if (params.provenance) {
    for (const key of Object.keys(params.provenance)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const rec = params.provenance[key];
      if (rec) {
        effectiveOrigin = mostRestrictiveOrigin(effectiveOrigin, rec.origin);
      }
    }
  }

  // Strictly downgrade shareable: false & license: null whenever not proven publishable (B-15).
  const publishable = canPublish(
    {
      shareable: params.meta?.shareable ?? false,
      license: params.meta?.license ?? null,
      origin: effectiveOrigin,
    },
    params.provenance,
    params.provenance ? params.questions : undefined
  );
  const shareable = publishable;
  const license = publishable && params.meta?.license ? params.meta.license.trim() : null;
  const ext = params.meta?.ext ? sanitizeExtRecord(params.meta.ext) : {};

  // Re-emit strictly canonical PoolQuestion keys (never `verified` or provenance fields)
  const cleanQuestions: PoolQuestion[] = params.questions.map((q) => ({
    id: q.id,
    conceptId: q.conceptId,
    topic: q.topic,
    elo: q.elo,
    isMultiSelect: q.isMultiSelect,
    question: q.question,
    codeSnippet: q.codeSnippet,
    options: [...q.options] as [string, string, string, string],
    correctIndices: [...q.correctIndices],
    explanation: q.explanation,
    ...(q.hint !== undefined ? { hint: q.hint } : {}),
    ...(q.optionExplanations !== undefined
      ? {
          optionExplanations: q.optionExplanations
            ? ([...q.optionExplanations] as [string, string, string, string])
            : null,
        }
      : {}),
    ...(q.estimatedTimeSec !== undefined ? { estimatedTimeSec: q.estimatedTimeSec } : {}),
    ...(q.glossary !== undefined ? { glossary: q.glossary } : {}),
    ...(q.mnemonic !== undefined ? { mnemonic: q.mnemonic } : {}),
  }));

  return {
    format: DECKPACK_FORMAT,
    formatVersion: DECKPACK_FORMAT_VERSION,
    deckId: params.meta?.deckId ?? generateDeckUuid(),
    revision: params.meta?.revision ?? 1,
    title: params.title.trim() || 'Untitled Deck',
    languages: params.meta?.languages ? [...params.meta.languages] : [],
    shareable,
    license,
    attribution: params.meta?.attribution ? [...params.meta.attribution] : [],
    origin: effectiveOrigin,
    requires: params.meta?.requires ? [...params.meta.requires] : [],
    ext,
    ...(params.category ? { category: params.category } : {}),
    ...(params.chapterNotes && Object.keys(params.chapterNotes).length > 0
      ? { chapterNotes: params.chapterNotes }
      : {}),
    questions: cleanQuestions,
  };
}

/** Build a per-question provenance map stored beside questions (outside the 14 canonical keys). */
export function buildQuestionProvenanceMap(
  questions: readonly PoolQuestion[],
  meta: Pick<DeckPackMeta, 'deckId' | 'shareable' | 'origin'>
): QuestionProvenanceMap {
  const effectiveShareable = isDisallowedOrigin(meta.origin) ? false : meta.shareable === true;
  const out: QuestionProvenanceMap = Object.create(null) as QuestionProvenanceMap;
  for (const q of questions) {
    if (FORBIDDEN_KEYS.has(q.id)) continue;
    out[q.id] = {
      deckId: meta.deckId,
      shareable: effectiveShareable,
      origin: meta.origin,
    };
  }
  return out;
}

export interface ProvenanceMergeResult {
  readonly merged: PoolQuestion[];
  readonly provenance: QuestionProvenanceMap;
  readonly added: number;
  readonly updated: number;
  readonly scopedCount: number;
  readonly mergedShareable: boolean;
  readonly mergedOrigin: DeckOrigin;
}

function deckShortPrefix(deckId: string): string {
  const clean = deckId.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  return clean.slice(0, 8) || 'deck';
}

/**
 * Merge incoming questions into an existing pool WITH per-question provenance:
 * - Preserves existing question `id` and `conceptId` untouched (never silently breaks existing progress).
 * - If an incoming question from a DIFFERENT `deckId` collides on `id` or `conceptId`,
 *   deterministically scopes the incoming `id` / `conceptId` with the incoming deck's prefix
 *   (keeping twins within the same incoming batch aligned on the same scoped `conceptId`).
 * - Same-deck overwrites keep the MOST RESTRICTIVE provenance so a private/unknown question can
 *   never be silently promoted to shareable.
 * - Merging ANY private or unknown-origin question forces `mergedShareable = false`.
 */
export function mergeQuestionPoolsWithProvenance(params: {
  readonly existing: readonly PoolQuestion[];
  readonly existingProvenance?: QuestionProvenanceMap;
  readonly existingMeta?: Pick<DeckPackMeta, 'deckId' | 'shareable' | 'origin'>;
  readonly incoming: readonly PoolQuestion[];
  readonly incomingProvenance?: QuestionProvenanceMap;
  readonly incomingMeta: Pick<DeckPackMeta, 'deckId' | 'shareable' | 'origin'>;
}): ProvenanceMergeResult {
  const defaultExistingDeckId = params.existingMeta?.deckId ?? 'existing-deck';
  const defaultExistingOrigin: DeckOrigin = params.existingMeta?.origin ?? 'unknown';
  const defaultExistingShareable = isDisallowedOrigin(defaultExistingOrigin)
    ? false
    : params.existingMeta?.shareable === true;

  const byId = new Map<string, PoolQuestion>();
  const prov: QuestionProvenanceMap = Object.create(null) as QuestionProvenanceMap;
  const conceptOwners = new Map<string, Set<string>>();

  for (const q of params.existing) {
    if (FORBIDDEN_KEYS.has(q.id) || FORBIDDEN_KEYS.has(q.conceptId)) continue;
    byId.set(q.id, q);
    const p: QuestionProvenanceRecord =
      params.existingProvenance && hasOwn(params.existingProvenance, q.id)
        ? params.existingProvenance[q.id]
        : {
            deckId: defaultExistingDeckId,
            shareable: defaultExistingShareable,
            origin: defaultExistingOrigin,
          };
    prov[q.id] = p;
    const owners = conceptOwners.get(q.conceptId) ?? new Set<string>();
    owners.add(p.deckId);
    conceptOwners.set(q.conceptId, owners);
  }

  let added = 0;
  let updated = 0;
  let scopedCount = 0;

  // Map colliding incoming conceptIds consistently per incoming source deckId so twins stay paired
  const conceptRemap = new Map<string, string>();

  for (const q of params.incoming) {
    if (FORBIDDEN_KEYS.has(q.id) || FORBIDDEN_KEYS.has(q.conceptId)) continue;
    const incomingP: QuestionProvenanceRecord =
      params.incomingProvenance && hasOwn(params.incomingProvenance, q.id)
        ? params.incomingProvenance[q.id]
        : {
            deckId: params.incomingMeta.deckId,
            shareable: isDisallowedOrigin(params.incomingMeta.origin)
              ? false
              : params.incomingMeta.shareable === true,
            origin: params.incomingMeta.origin,
          };

    const existingProvForId = hasOwn(prov, q.id) ? prov[q.id] : undefined;
    const isSameDeckUpdate =
      existingProvForId !== undefined && existingProvForId.deckId === incomingP.deckId;

    let finalId = q.id;
    let finalConceptId = q.conceptId;
    let wasScoped = false;

    if (!isSameDeckUpdate && byId.has(finalId)) {
      const prefix = deckShortPrefix(incomingP.deckId);
      let candidate = `${prefix}__${q.id}`;
      let suffix = 2;
      while (byId.has(candidate)) {
        candidate = `${prefix}__${q.id}_${suffix}`;
        suffix += 1;
      }
      finalId = candidate;
      wasScoped = true;
    }

    const existingConceptOwners = conceptOwners.get(q.conceptId);
    const conceptOwnedByOtherDeck =
      existingConceptOwners !== undefined &&
      [...existingConceptOwners].some((ownerId) => ownerId !== incomingP.deckId);

    if (conceptOwnedByOtherDeck) {
      const remapKey = `${incomingP.deckId}\u0000${q.conceptId}`;
      let mapped = conceptRemap.get(remapKey);
      if (!mapped) {
        const prefix = deckShortPrefix(incomingP.deckId);
        mapped = `${prefix}__${q.conceptId}`;
        let suffix = 2;
        while (conceptOwners.has(mapped)) {
          mapped = `${prefix}__${q.conceptId}_${suffix}`;
          suffix += 1;
        }
        conceptRemap.set(remapKey, mapped);
      }
      finalConceptId = mapped;
      wasScoped = true;
    }

    const finalQ: PoolQuestion =
      finalId !== q.id || finalConceptId !== q.conceptId
        ? { ...q, id: finalId, conceptId: finalConceptId }
        : q;

    if (byId.has(finalId)) {
      updated += 1;
    } else {
      added += 1;
    }
    if (wasScoped) scopedCount += 1;

    const effectiveProv: QuestionProvenanceRecord = isSameDeckUpdate && existingProvForId
      ? (() => {
          const origin = mostRestrictiveOrigin(existingProvForId.origin, incomingP.origin);
          return {
            deckId: incomingP.deckId,
            origin,
            shareable:
              !isDisallowedOrigin(origin) &&
              existingProvForId.shareable === true &&
              incomingP.shareable === true,
          };
        })()
      : {
          deckId: incomingP.deckId,
          origin: incomingP.origin,
          shareable: !isDisallowedOrigin(incomingP.origin) && incomingP.shareable === true,
        };

    byId.set(finalId, finalQ);
    prov[finalId] = effectiveProv;
    const owners = conceptOwners.get(finalConceptId) ?? new Set<string>();
    owners.add(effectiveProv.deckId);
    conceptOwners.set(finalConceptId, owners);
  }

  const merged = [...byId.values()];
  let mergedOrigin: DeckOrigin = mostRestrictiveOrigin(
    defaultExistingOrigin,
    params.incomingMeta.origin
  );
  for (const key of Object.keys(prov)) {
    mergedOrigin = mostRestrictiveOrigin(mergedOrigin, prov[key].origin);
  }

  // Merging ANY private or unknown-origin question makes the merged deck `shareable: false`
  const mergedShareable =
    !isDeckPrivate(params.existingMeta, prov, merged) &&
    !isDeckPrivate(params.incomingMeta, prov, merged);

  return {
    merged,
    provenance: prov,
    added,
    updated,
    scopedCount,
    mergedShareable,
    mergedOrigin,
  };
}
