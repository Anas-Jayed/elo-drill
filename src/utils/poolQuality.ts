import { estimateExpectedTimeMs } from '../engine/behaviorTelemetry';
import type { PoolQuestion } from '../types/quiz';

export const LOW_TWIN_COVERAGE_PCT = 50;
export const MIN_QUESTIONS_FOR_TWIN_WARNING = 10;
export const LENGTH_BIAS_RATIO = 1.8;
export const LENGTH_BIAS_MIN_AVG_WRONG = 15;
export const MAX_STRICTLY_LONGEST_KEY_PCT = 35;
export const MIN_SINGLE_SELECT_FOR_LONGEST_GATE = 10;
export const NO_EXPLANATION_SENTINEL = 'No explanation provided in question JSON.';

const NEW_ISSUE_URL = 'https://github.com/Anas-Jayed/elo-drill/issues/new';
const MAX_POOL_NAME_LENGTH = 60;

/** The subset needed by the import badges and the report link. */
export interface PoolQualitySummary {
  questionCount: number;
  conceptCount: number;
  twinCoveragePct: number;
  lengthBiasedCount: number;
  missingExplanationCount: number;
  /** null when the pool is empty */
  avgExpectedTimeSec: number | null;
}

export interface PoolQualityMetrics extends PoolQualitySummary {
  topicCount: number;
  topics: Record<string, number>;
  pairedConceptCount: number;
  crossTopicConcepts: string[];
  multiSelectCount: number;
  singleIndexMultiSelectCount: number;
  singleSelectCount: number;
  strictlyLongestKeyCount: number;
  strictlyLongestKeyPct: number;
  /**
   * NB-20 length-band advisories (optional so older metrics consumers keep
   * compiling; always populated by `analyzePoolQuestions`):
   * - `shortKeyCount`: single-select items whose correct option is BELOW
   *   1/1.8 of the distractor average length (a short-key tell).
   * - `centralLengthCue`: closest-to-mean option-length census over
   *   single-select 4-option items.
   */
  shortKeyCount?: number;
  centralLengthCue?: CentralLengthCueSummary;
  /**
   * IWF (Item-Writing Flaw) advisories — non-failing, always populated by
   * `analyzePoolQuestions`:
   * - `allOrNoneOptionCount`: items with an "all/none of the above"-style
   *   option (`hasAllOrNoneOption`).
   * - `negativeStemCount`: items with a negatively-phrased stem
   *   (`hasNegativeStem`).
   */
  allOrNoneOptionCount?: number;
  negativeStemCount?: number;
  elo: {
    min: number;
    max: number;
    avg: number;
    easyCount: number;
    mediumCount: number;
    hardCount: number;
  };
  richness: {
    withHint: number;
    withOptionExplanations: number;
    withCodeSnippet: number;
    withCustomExplanation: number;
  };
}

function isLengthBiased(q: PoolQuestion): boolean {
  if (q.isMultiSelect || q.correctIndices.length !== 1) return false;
  const correctIndex = q.correctIndices[0];
  const correctLen = q.options[correctIndex]?.length ?? 0;
  const wrongLens = q.options
    .filter((_, idx) => idx !== correctIndex)
    .map((o) => o.length);
  const avgWrong = wrongLens.reduce((a, b) => a + b, 0) / Math.max(1, wrongLens.length);
  return avgWrong >= LENGTH_BIAS_MIN_AVG_WRONG && correctLen > avgWrong * LENGTH_BIAS_RATIO;
}

/**
 * True iff a single-select item's correct option is STRICTLY longer (trimmed
 * char length) than every distractor (`cLen > maxOtherLen`). Equal-length ties
 * (e.g. fixed-format numeric stdout lines) are intentionally NOT counted.
 */
export function isStrictlyLongestKey(q: PoolQuestion): boolean {
  if (q.isMultiSelect || q.correctIndices.length !== 1) return false;
  const correctIndex = q.correctIndices[0];
  const correctLen = (q.options[correctIndex] ?? '').trim().length;
  let maxOtherLen = -1;
  for (let i = 0; i < q.options.length; i++) {
    if (i === correctIndex) continue;
    const len = (q.options[i] ?? '').trim().length;
    if (len > maxOtherLen) maxOtherLen = len;
  }
  return maxOtherLen >= 0 && correctLen > maxOtherLen;
}

/** True when a deck's strictly-longest correct-option share exceeds the 35% gate. */
export function exceedsStrictlyLongestDeckGate(
  m: Pick<PoolQualityMetrics, 'singleSelectCount' | 'strictlyLongestKeyPct'>
): boolean {
  return (
    m.singleSelectCount >= MIN_SINGLE_SELECT_FOR_LONGEST_GATE &&
    m.strictlyLongestKeyPct > MAX_STRICTLY_LONGEST_KEY_PCT
  );
}

// ---------------------------------------------------------------------------
// Length-band advisories (Track 2, Task 4 — NB-20)
// ---------------------------------------------------------------------------

/** A single-select item whose correct option falls outside the 1/1.8..1.8 length band. */
export type LengthBandViolation = 'long' | 'short';

/**
 * Classify a single-select item's correct-option length against the distractor
 * average (trimmed char lengths): `'long'` when correctLen > avgWrong·maxRatio,
 * `'short'` when correctLen < avgWrong·minRatio, else null. Multi-select and
 * non-single-answer items are always null (no well-defined "correct length").
 * Empty distractor averages are null too — ratios against zero are meaningless.
 */
export function getLengthBandViolation(
  q: PoolQuestion,
  maxRatio = LENGTH_BIAS_RATIO,
  minRatio = 1 / LENGTH_BIAS_RATIO
): LengthBandViolation | null {
  if (q.isMultiSelect || q.correctIndices.length !== 1) return null;
  const correctIndex = q.correctIndices[0];
  const correctLen = (q.options[correctIndex] ?? '').trim().length;
  const wrongLens = q.options
    .filter((_, idx) => idx !== correctIndex)
    .map((o) => (o ?? '').trim().length);
  const avgWrong = wrongLens.reduce((a, b) => a + b, 0) / Math.max(1, wrongLens.length);
  if (avgWrong <= 0) return null;
  if (correctLen > avgWrong * maxRatio) return 'long';
  if (correctLen < avgWrong * minRatio) return 'short';
  return null;
}

/**
 * "Central length cue" census (NB-20): how often the correct option of a
 * 4-option single-select item is CLOSEST to the mean option length using
 * exact integer distances `d_j = |n·len_j − Σlen|`, a subtle authoring tell
 * beyond the coarse strictly-longest gate (Opus `fsg-esc-06`). Ties at the
 * minimum distance split fractional credit (`1 / ties`), giving an exact
 * `1 / n = 0.25` chance baseline under uniform random option placement.
 */
export interface CentralLengthCueSummary {
  /** Single-select 4-option items inspected (the cue-eligible population). */
  eligibleCount: number;
  /** Fractional sum of per-item central-length credits. */
  observedCredit: number;
  /** observedCredit / eligibleCount (0 for an empty census). */
  observedRate: number;
  /** Chance baseline: a random option is closest to the mean with prob. 1/4. */
  baselineRate: number;
  /** (observedRate − baselineRate) · 100, in percentage points (0 when eligibleCount = 0). */
  excessPct: number;
  /** One-proportion z vs. the baseline; 0 when eligibleCount = 0. */
  z: number;
}

export const CENTRAL_LENGTH_BASELINE_RATE = 0.25;

export function analyzeCentralLengthCue(
  questions: readonly PoolQuestion[]
): CentralLengthCueSummary {
  let eligibleCount = 0;
  let observedCredit = 0;
  for (const q of questions) {
    if (q.isMultiSelect || q.correctIndices.length !== 1 || q.options.length !== 4) continue;
    const correctIndex = q.correctIndices[0];
    const lens = q.options.map((o) => (o ?? '').trim().length);
    const sumLen = lens.reduce((a, b) => a + b, 0);
    const n = lens.length;
    const dists = lens.map((l) => Math.abs(n * l - sumLen));
    const minDist = Math.min(...dists);
    eligibleCount += 1;
    if (dists[correctIndex] === minDist) {
      const ties = dists.filter((d) => d === minDist).length;
      observedCredit += 1 / ties;
    }
  }
  const observedRate = eligibleCount > 0 ? observedCredit / eligibleCount : 0;
  const baselineRate = CENTRAL_LENGTH_BASELINE_RATE;
  return {
    eligibleCount,
    observedCredit,
    observedRate,
    baselineRate,
    excessPct: eligibleCount > 0 ? (observedRate - baselineRate) * 100 : 0,
    z:
      eligibleCount > 0
        ? (observedRate - baselineRate) /
          Math.sqrt((baselineRate * (1 - baselineRate)) / eligibleCount)
        : 0,
  };
}

/**
 * True when a pool's central-length-cue census is statistically meaningful:
 * enough eligible items (default >= 20), a real excess over the 25% baseline
 * (default >= 15 pp) and a >= 2.33 z (one-sided 99%). Advisory-only by
 * default; `--length-policy=strict` in validate-pool.ts turns it into a gate.
 */
export function hasCentralLengthCue(
  summary: CentralLengthCueSummary,
  opts: { minCount?: number; minExcessPct?: number; minZ?: number } = {}
): boolean {
  const { minCount = 20, minExcessPct = 15, minZ = 2.33 } = opts;
  return (
    summary.eligibleCount >= minCount &&
    summary.excessPct >= minExcessPct &&
    summary.z >= minZ
  );
}

// ---------------------------------------------------------------------------
// IWF (Item-Writing Flaw) non-failing advisories — deterministic, browser-safe
// (NO regex lookbehind: this module is bundled for Safari < 16.4).
// ---------------------------------------------------------------------------

/** Classic EN/FR "all/none of the above" option tells (case/accent tolerant). */
const ALL_OR_NONE_OPTION_PATTERNS: RegExp[] = [
  // EN
  /\ball\s+(?:of\s+)?the\s+above\b/i,
  /\bnone\s+(?:of\s+)?the\s+above\b/i,
  /\b(?:all|none)\s+of\s+these(?:\s+(?:options?|answers?|statements?|choices?))?(?:[.!?;:]\s*)?$/i,
  /\bboth\s+[a-d]\s+and\s+[a-d]\b/i,
  /\ball\s+of\s+the\s+(?:above|preceding)\s+(?:options|answers|statements|choices)\b/i,
  /\bnone\s+of\s+the\s+(?:above|preceding)\s+(?:options|answers|statements|choices)\b/i,
  // FR
  /\btoutes?\s+(?:les|ces)\s+(?:r[eé]ponses|propositions|affirmations)(?:\s+ci-dessus)?\b/i,
  /\baucune\s+(?:des|de\s+ces)\s+(?:r[eé]ponses|propositions|affirmations)(?:\s+ci-dessus)?\b/i,
  /\b(?:toutes?|aucune)\s+ci-dessus\b/i,
  /\baucune\s+r[eé]ponse\s+ci-dessus\b/i,
];

/**
 * True when any option of the item is an "all/none of the above"-style tell.
 * Options are inspected trimmed and case/accent-insensitive (French e/é).
 * Deliberately NARROW: technical options like "None", "None of the elements
 * are modified", "All threads block on the mutex", "None of the nodes are
 * freed" and "Both pointers point to a[0]" must stay false — only classic
 * referential "of the above / ci-dessus / both a and d" phrasings count.
 */
export function hasAllOrNoneOption(q: PoolQuestion): boolean {
  for (const raw of q.options) {
    const opt = (raw ?? '').trim();
    if (opt.length === 0) continue;
    if (ALL_OR_NONE_OPTION_PATTERNS.some((re) => re.test(opt))) return true;
  }
  return false;
}

/**
 * Genuine negative-stem tells, matched OUTSIDE inline backtick code spans
 * (`` `NOT IN` ``, `` `is not None` `` … never fire). Three tiers:
 * 1. emphasized UPPERCASE negatives (case-SENSITIVE): NOT / EXCEPT / FALSE /
 *    INCORRECT / NEVER / SAUF / FAUX / FAUSSE / INCORRECTE / JAMAIS;
 * 2. EN negative-question phrases (case-insensitive);
 * 3. FR negative-question phrases (case-insensitive, e/é tolerant).
 */
const NEGATIVE_STEM_UPPERCASE_RE =
  /\b(?:NOT|EXCEPT|FALSE|INCORRECT|NEVER|SAUF|FAUX|FAUSSE|INCORRECTE|JAMAIS)\b/;

const NEGATIVE_STEM_PATTERNS: RegExp[] = [
  // EN
  /\bwhich\s+(?:of\s+the\s+following\s+)?(?:statements?|options?|assertions?|answers?|choices?|one)?\s*(?:is|are)\s+(?:not|false|incorrect|invalid)\b/i,
  /\bwhich\s+(?:of\s+the\s+following\s+)?(?:statements?|options?|answers?|one)?\s*(?:does|do|will|can|would)\s+not\b/i,
  /\ball\s+of\s+the\s+following\b[^.?!]*\bexcept\b/i,
  /\bnot\s+(?:a\s+)?(?:valid|true|correct)\b/i,
  // FR (both ASCII and typographic apostrophes)
  /\b(?:laquelle|lequel|lesquelles|lesquels|quelle|quel)\s+(?:de\s+ces\s+|des\s+)?(?:affirmations?|propositions?|r[eé]ponses?|options?|expressions?)?\s*(?:n['\u2019]est\s+pas|ne\s+sont\s+pas|est\s+fausse|est\s+faux|est\s+incorrecte?|n['\u2019]a\s+pas)\b/i,
  /\bn['\u2019]est\s+pas\s+(?:vrai|vraie|valide|correct|correcte)\b/i,
  /\b(?:ne\s+permet\s+pas|ne\s+v[eé]rifie\s+pas|ne\s+garantit\s+pas|ne\s+respecte\s+pas)\b/i,
];

/** True when the question STEM (outside code spans) uses negative phrasing. */
export function hasNegativeStem(q: PoolQuestion): boolean {
  const stem = (q.question ?? '').replace(/`[^`]*`/g, ' ');
  if (NEGATIVE_STEM_UPPERCASE_RE.test(stem)) return true;
  return NEGATIVE_STEM_PATTERNS.some((re) => re.test(stem));
}

/** Pure, browser-safe analysis of already parsed questions. */
export function analyzePoolQuestions(questions: PoolQuestion[]): PoolQualityMetrics {
  const questionCount = questions.length;
  const topics: Record<string, number> = {};
  const conceptCounts = new Map<string, number>();
  const conceptTopics = new Map<string, Set<string>>();

  let lengthBiasedCount = 0;
  let multiSelectCount = 0;
  let singleIndexMultiSelectCount = 0;
  let singleSelectCount = 0;
  let strictlyLongestKeyCount = 0;
  let shortKeyCount = 0;
  let allOrNoneOptionCount = 0;
  let negativeStemCount = 0;
  let eloMin = questionCount > 0 ? Infinity : 0;
  let eloMax = questionCount > 0 ? -Infinity : 0;
  let eloSum = 0;
  let easyCount = 0;
  let mediumCount = 0;
  let hardCount = 0;
  let withHint = 0;
  let withOptionExplanations = 0;
  let withCodeSnippet = 0;
  let withCustomExplanation = 0;
  let expectedMsSum = 0;

  for (const q of questions) {
    topics[q.topic] = (topics[q.topic] ?? 0) + 1;
    conceptCounts.set(q.conceptId, (conceptCounts.get(q.conceptId) ?? 0) + 1);
    const topicSet = conceptTopics.get(q.conceptId) ?? new Set<string>();
    topicSet.add(q.topic);
    conceptTopics.set(q.conceptId, topicSet);

    if (q.isMultiSelect) {
      multiSelectCount += 1;
      if (q.correctIndices.length === 1) singleIndexMultiSelectCount += 1;
    } else if (q.correctIndices.length === 1) {
      singleSelectCount += 1;
      if (isStrictlyLongestKey(q)) strictlyLongestKeyCount += 1;
      if (getLengthBandViolation(q) === 'short') shortKeyCount += 1;
    }

    if (q.elo < eloMin) eloMin = q.elo;
    if (q.elo > eloMax) eloMax = q.elo;
    eloSum += q.elo;

    if (q.elo < 1075) easyCount += 1;
    else if (q.elo < 1260) mediumCount += 1;
    else hardCount += 1;

    if (isLengthBiased(q)) lengthBiasedCount += 1;
    if (hasAllOrNoneOption(q)) allOrNoneOptionCount += 1;
    if (hasNegativeStem(q)) negativeStemCount += 1;

    if (q.hint && q.hint.trim().length > 0) withHint += 1;
    if (q.optionExplanations && q.optionExplanations.every((e) => e.trim().length > 0)) {
      withOptionExplanations += 1;
    }
    if (q.codeSnippet && q.codeSnippet.trim().length > 0) withCodeSnippet += 1;
    if (q.explanation && q.explanation !== NO_EXPLANATION_SENTINEL) {
      withCustomExplanation += 1;
    }

    expectedMsSum += estimateExpectedTimeMs(q);
  }

  const conceptCount = conceptCounts.size;
  let pairedConceptCount = 0;
  for (const count of conceptCounts.values()) {
    if (count >= 2) pairedConceptCount += 1;
  }

  return {
    questionCount,
    topicCount: Object.keys(topics).length,
    topics,
    conceptCount,
    pairedConceptCount,
    twinCoveragePct:
      conceptCount > 0 ? Math.round((pairedConceptCount / conceptCount) * 1000) / 10 : 0,
    crossTopicConcepts: [...conceptTopics.entries()]
      .filter(([, set]) => set.size > 1)
      .map(([conceptId]) => conceptId),
    multiSelectCount,
    singleIndexMultiSelectCount,
    singleSelectCount,
    strictlyLongestKeyCount,
    strictlyLongestKeyPct:
      singleSelectCount > 0
        ? Math.round((strictlyLongestKeyCount / singleSelectCount) * 1000) / 10
        : 0,
    shortKeyCount,
    centralLengthCue: analyzeCentralLengthCue(questions),
    allOrNoneOptionCount,
    negativeStemCount,
    lengthBiasedCount,
    missingExplanationCount: questionCount - withCustomExplanation,
    avgExpectedTimeSec:
      questionCount > 0 ? Math.round(expectedMsSum / questionCount / 1000) : null,
    elo: {
      min: eloMin,
      max: eloMax,
      avg: questionCount > 0 ? Math.round(eloSum / questionCount) : 0,
      easyCount,
      mediumCount,
      hardCount,
    },
    richness: {
      withHint,
      withOptionExplanations,
      withCodeSnippet,
      withCustomExplanation,
    },
  };
}

/** Shared by the CLI and UI so their warning thresholds cannot drift. */
export function getPoolQualityFlags(m: PoolQualitySummary) {
  return {
    lowTwins:
      m.questionCount >= MIN_QUESTIONS_FOR_TWIN_WARNING &&
      m.twinCoveragePct < LOW_TWIN_COVERAGE_PCT,
    lengthBias: m.lengthBiasedCount > 0,
    missingExplanations: m.missingExplanationCount > 0,
  };
}

/** Fixed English findings, safe to include in a public issue. */
export function getPoolQualityWarnings(m: PoolQualitySummary): string[] {
  const flags = getPoolQualityFlags(m);
  const warnings: string[] = [];
  if (flags.lowTwins) warnings.push(`Low twin coverage (${m.twinCoveragePct}%)`);
  if (flags.lengthBias) warnings.push(`Length bias (${m.lengthBiasedCount} question(s))`);
  if (flags.missingExplanations) {
    warnings.push(`Missing explanations (${m.missingExplanationCount} question(s))`);
  }
  return warnings;
}

export function buildPoolQualityReportUrl(poolName: string, m: PoolQualitySummary): string {
  const clean = poolName.replace(/\s+/g, ' ').trim() || 'Unnamed pool';
  const chars = Array.from(clean);
  const name =
    chars.length > MAX_POOL_NAME_LENGTH
      ? `${chars.slice(0, MAX_POOL_NAME_LENGTH - 1).join('')}…`
      : clean;

  const body = [
    `Pool: ${name}`,
    `Questions: ${m.questionCount}`,
    '',
    'Metrics:',
    `- Twin coverage: ${m.conceptCount > 0 ? `${m.twinCoveragePct}%` : '—'}`,
    `- Length bias: ${m.lengthBiasedCount}`,
    `- Missing explanations: ${m.missingExplanationCount}`,
    `- Avg time: ${m.avgExpectedTimeSec === null ? '—' : `~${m.avgExpectedTimeSec}s`}`,
    '',
    'Warnings:',
    ...getPoolQualityWarnings(m).map((w) => `- ${w}`),
    '',
    '## Details',
    '',
    '',
    '---',
    'This report is public. Question text and answers are not included automatically.',
  ].join('\n');

  const params = new URLSearchParams({ title: `Pool quality: ${name}`, body });
  return `${NEW_ISSUE_URL}?${params}`;
}