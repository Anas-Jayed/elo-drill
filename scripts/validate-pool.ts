import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseQuestionsJson, repairInvalidEscapes } from '../src/engine/poolParser';
import {
  analyzePoolQuestions,
  exceedsStrictlyLongestDeckGate,
  getPoolQualityFlags,
  hasCentralLengthCue,
  MAX_STRICTLY_LONGEST_KEY_PCT,
  type CentralLengthCueSummary,
} from '../src/utils/poolQuality';
import type { PoolQuestion } from '../src/types/quiz';

export interface PoolQualityReport {
  file: string;
  validCount: number;
  skippedCount: number;
  errors: string[];
  warnings: string[];
  /** NB-20 non-failing length-band advisories (short keys / central-length cue). */
  advisories: string[];
  duplicateIds: string[];
  repairedEscapes: boolean;
  rawMarkupCount: number;
  crossTopicConcepts: string[];
  singleIndexMultiSelectCount: number;
  singleSelectCount: number;
  strictlyLongestKeyCount: number;
  strictlyLongestKeyPct: number;
  /** NB-20: single-select items with a short (below 1/1.8 avg) correct option. */
  shortKeyCount: number;
  /** NB-20: closest-to-mean length cue census over single-select 4-option items. */
  centralLengthCue: CentralLengthCueSummary;
  /** IWF (non-failing): items with an "all/none of the above"-style option. */
  allOrNoneOptionCount: number;
  /** IWF (non-failing): items with a negatively-phrased stem. */
  negativeStemCount: number;
  isWrappedObject: boolean;
  category?: string;
  chapterNotes?: Record<string, string[]>;
  topicCount: number;
  topics: Record<string, number>;
  conceptCount: number;
  pairedConceptCount: number;
  twinCoveragePct: number;
  multiSelectCount: number;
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
  questions: PoolQuestion[];
}

export interface StrictFailureOptions {
  /** Also fail when strictly-longest single-select rate exceeds 35% (automated pipeline gate). */
  enforceDeckLengthGate?: boolean;
  /**
   * Also fail on the NB-21 length-band advisories (shortKeyCount > 0 or a
   * statistically significant central-length cue). Off by default: the
   * advisories are informational unless `--length-policy=strict` is passed.
   */
  enforceLengthPolicy?: boolean;
}

export interface CommunityIndexEntry {
  id: string;
  name: string;
  author?: string;
  description?: string;
  file: string;
  questionCount?: number;
  eloMin?: number;
  eloMax?: number;
  eloAvg?: number;
  topics?: string[];
}

function inspectRawPoolEnvelope(rawText: string): {
  duplicateIds: string[];
  repairedEscapes: boolean;
  isWrappedObject: boolean;
} {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  const candidate = (fenced ? fenced[1] : trimmed).replace(/,\s*([}\]])/g, '$1').trim();

  let parsed: unknown;
  let repairedEscapes = false;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    try {
      parsed = JSON.parse(repairInvalidEscapes(candidate));
      repairedEscapes = true;
    } catch {
      return { duplicateIds: [], repairedEscapes: false, isWrappedObject: false };
    }
  }

  const isWrappedObject = Boolean(
    parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).questions)
  );
  const items = Array.isArray(parsed)
    ? parsed
    : isWrappedObject
      ? ((parsed as Record<string, unknown>).questions as unknown[])
      : [];

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawId = (item as Record<string, unknown>).id;
    if (typeof rawId === 'string' && rawId.trim().length > 0) {
      const id = rawId.trim();
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
    }
  }

  return { duplicateIds: [...duplicates], repairedEscapes, isWrappedObject };
}

export function analyzePoolText(rawText: string, fileLabel = '<stdin>'): PoolQualityReport {
  const { duplicateIds, repairedEscapes, isWrappedObject } = inspectRawPoolEnvelope(rawText);
  const parsed = parseQuestionsJson(rawText);
  const questions = parsed.questions;

  const quality = analyzePoolQuestions(questions);

  let rawMarkupCount = 0;
  let prefixedBulletCount = 0;

  // Detect raw Markdown bold (`**...**`) or LaTeX (`$...$` with math syntax / common commands)
  // while avoiding false positives on shell variables like `$HOME`, `$PATH`, `$@`, `$1`.
  // Raw-markup detection stays in the CLI (idea #5 ruling): its lookbehind
  // regex is unsupported in Safari < 16.4 and must not enter the browser bundle.
  const MARKDOWN_BOLD_RE = /\*\*[^*\s][^*]*\*\*/;
  const LATEX_INLINE_RE =
    /(?<!\\)\$(?![\s$^<@?*(\d])([^$\n]*[\\^_{}=+\-*/0-9][^$\n]*)(?<![\\\s])\$(?![A-Za-z0-9_^<@?*(])/;
  const LATEX_CMD_RE =
    /\\(?:frac|sqrt|alpha|beta|gamma|theta|sum|prod|int|leq|geq|neq|times|infty)\b/;
  const hasRawMarkup = (text: string): boolean => {
    // Strip single-backtick inline code spans before scanning for raw Markdown/LaTeX
    const outsideCode = text.replace(/`[^`]*`/g, ' ');
    return (
      MARKDOWN_BOLD_RE.test(outsideCode) ||
      LATEX_INLINE_RE.test(outsideCode) ||
      LATEX_CMD_RE.test(outsideCode)
    );
  };

  // Concept/length-bias/richness/Elo metrics now come from the shared
  // src/utils/poolQuality.ts module (idea #5). The CLI keeps only the
  // raw-text and chapterNotes scans above plus the warning wording below.
  for (const q of questions) {
    const glossaryFields = q.glossary
      ? [...Object.keys(q.glossary), ...Object.values(q.glossary)]
      : [];
    const textFields = [
      q.question,
      ...q.options,
      q.explanation,
      q.hint ?? '',
      q.mnemonic ?? '',
      ...(q.optionExplanations ?? []),
      ...glossaryFields,
    ];
    if (textFields.some((f) => f && hasRawMarkup(f))) {
      rawMarkupCount += 1;
    }
  }

  if (parsed.chapterNotes) {
    for (const bullets of Object.values(parsed.chapterNotes)) {
      for (const bullet of bullets) {
        if (/^\s*[-*•]\s+/.test(bullet)) {
          prefixedBulletCount += 1;
        }
        if (hasRawMarkup(bullet)) {
          rawMarkupCount += 1;
        }
      }
    }
  }

  const flags = getPoolQualityFlags(quality);

  // Surface non-fatal parser advisories (e.g. ignored invalid estimatedTimeSec)
  const warnings: string[] = [...parsed.warnings];
  if (repairedEscapes) {
    warnings.push(
      'Invalid JSON backslash escapes were auto-repaired (run with --fix to write normalized JSON).'
    );
  }
  if (duplicateIds.length > 0) {
    warnings.push(`Duplicate IDs (${duplicateIds.length}): ${duplicateIds.slice(0, 8).join(', ')}`);
  }
  if (flags.lowTwins) {
    warnings.push(
      `Low concept-twin coverage (${quality.twinCoveragePct}%): aim for >=2 reworded questions per conceptId.`
    );
  }
  if (quality.crossTopicConcepts.length > 0) {
    warnings.push(
      `Cross-topic conceptId drift (${quality.crossTopicConcepts.length}): ${quality.crossTopicConcepts.slice(0, 6).join(', ')}`
    );
  }
  if (flags.lengthBias) {
    warnings.push(
      `${quality.lengthBiasedCount} single-choice question(s) have a noticeably longer correct option (>1.8x distractor avg length).`
    );
  }
  if (exceedsStrictlyLongestDeckGate(quality)) {
    warnings.push(
      `Deck length-bias gate: correct option is strictly longest in ${quality.strictlyLongestKeyPct}% (${quality.strictlyLongestKeyCount}/${quality.singleSelectCount}) of single-select questions (limit <= ${MAX_STRICTLY_LONGEST_KEY_PCT}%).`
    );
  }
  if (quality.singleIndexMultiSelectCount > 0) {
    warnings.push(
      `${quality.singleIndexMultiSelectCount} question(s) have isMultiSelect=true with only 1 correct index (gets wrong c=0.10 guessing floor).`
    );
  }
  if (rawMarkupCount > 0) {
    warnings.push(
      `${rawMarkupCount} item(s)/note(s) contain raw Markdown bold (**...**) or LaTeX ($...$ / \\cmd) which FormatCodeText renders literally.`
    );
  }
  if (prefixedBulletCount > 0) {
    warnings.push(
      `${prefixedBulletCount} chapterNotes bullet(s) start with "-", "*", or "•" (array entries should be plain text without bullet prefixes).`
    );
  }
  if (quality.missingExplanationCount > 0) {
    warnings.push(`${quality.missingExplanationCount} question(s) have no custom explanation.`);
  }

  // NB-20 length-band advisories: informational (non-failing) unless
  // --length-policy=strict promotes them to gates via hasStrictFailure.
  const advisories: string[] = [];
  if ((quality.shortKeyCount ?? 0) > 0) {
    advisories.push(
      `${quality.shortKeyCount} single-select question(s) have a correct option much SHORTER than the distractor average (< 1/1.8 of it) — a short-key tell in the opposite direction of the length-bias gate.`
    );
  }
  const cue = quality.centralLengthCue!;
  if (cue.eligibleCount > 0 && hasCentralLengthCue(cue)) {
    advisories.push(
      `Central-length cue: correct option is closest to the mean option length in ${(cue.observedRate * 100).toFixed(1)}% (${cue.observedCredit.toFixed(1)}/${cue.eligibleCount}) of single-select items vs 25% baseline (excess ${cue.excessPct.toFixed(1)} pp, z=${cue.z.toFixed(2)}) — vary length rank across items rather than aiming for average length.`
    );
  }
  // IWF advisories: ALWAYS informational — hasStrictFailure must never read
  // these counts, under --strict, --pipeline, or --length-policy=strict.
  const allOrNoneOptionCount = quality.allOrNoneOptionCount ?? 0;
  const negativeStemCount = quality.negativeStemCount ?? 0;
  if (allOrNoneOptionCount > 0) {
    advisories.push(
      `${allOrNoneOptionCount} question(s) contain an "all/none of the above" option — prefer independent, mutually exclusive distractors.`
    );
  }
  if (negativeStemCount > 0) {
    advisories.push(
      `${negativeStemCount} question(s) use negatively-phrased stems (e.g. NOT / EXCEPT / n'est pas) — verify whether a positive stem tests the concept more cleanly.`
    );
  }

  return {
    file: fileLabel,
    validCount: questions.length,
    skippedCount: parsed.skippedCount,
    errors: parsed.errors,
    warnings,
    advisories,
    duplicateIds,
    repairedEscapes,
    rawMarkupCount,
    crossTopicConcepts: quality.crossTopicConcepts,
    singleIndexMultiSelectCount: quality.singleIndexMultiSelectCount,
    singleSelectCount: quality.singleSelectCount,
    strictlyLongestKeyCount: quality.strictlyLongestKeyCount,
    strictlyLongestKeyPct: quality.strictlyLongestKeyPct,
    shortKeyCount: quality.shortKeyCount ?? 0,
    centralLengthCue: quality.centralLengthCue!,
    allOrNoneOptionCount,
    negativeStemCount,
    isWrappedObject,
    ...(parsed.category ? { category: parsed.category } : {}),
    ...(parsed.chapterNotes ? { chapterNotes: parsed.chapterNotes } : {}),
    topicCount: quality.topicCount,
    topics: quality.topics,
    conceptCount: quality.conceptCount,
    pairedConceptCount: quality.pairedConceptCount,
    twinCoveragePct: quality.twinCoveragePct,
    multiSelectCount: quality.multiSelectCount,
    elo: quality.elo,
    richness: quality.richness,
    questions,
  };
}

/** Checks a community index.json entry against the actual parsed pool stats. */
export function checkIndexMetadata(entry: CommunityIndexEntry, report: PoolQualityReport): string[] {
  const issues: string[] = [];
  if (!entry.id || !entry.name || !entry.file) {
    issues.push('Index entry is missing required id, name, or file field.');
  }
  if (entry.file.startsWith('/')) {
    issues.push(`Index file "${entry.file}" uses a leading slash (breaks subpath hosting like GitHub Pages).`);
  }
  if (typeof entry.questionCount === 'number' && entry.questionCount !== report.validCount) {
    issues.push(`questionCount mismatch: index says ${entry.questionCount}, file has ${report.validCount}.`);
  }
  if (typeof entry.eloMin === 'number' && entry.eloMin !== report.elo.min) {
    issues.push(`eloMin mismatch: index says ${entry.eloMin}, file has ${report.elo.min}.`);
  }
  if (typeof entry.eloMax === 'number' && entry.eloMax !== report.elo.max) {
    issues.push(`eloMax mismatch: index says ${entry.eloMax}, file has ${report.elo.max}.`);
  }
  if (typeof entry.eloAvg === 'number' && Math.abs(entry.eloAvg - report.elo.avg) > 2) {
    issues.push(`eloAvg mismatch: index says ${entry.eloAvg}, file has ${report.elo.avg}.`);
  }
  if (Array.isArray(entry.topics)) {
    const actualTopics = new Set(Object.keys(report.topics));
    for (const tp of entry.topics) {
      if (!actualTopics.has(tp)) {
        issues.push(`Index lists topic "${tp}" not present in pool.`);
      }
    }
  }
  return issues;
}

export function formatReport(report: PoolQualityReport): string {
  const pct = (n: number) =>
    report.validCount > 0 ? `${Math.round((n / report.validCount) * 100)}%` : '0%';

  const lines: string[] = [
    `=== Pool Report: ${report.file} ===`,
    `Valid questions : ${report.validCount} (skipped: ${report.skippedCount})`,
    `Topics          : ${report.topicCount} (${Object.entries(report.topics)
      .map(([t, c]) => `${t}: ${c}`)
      .join(', ') || 'none'})`,
    `Concepts        : ${report.conceptCount} (${report.pairedConceptCount} with >=2 twins = ${report.twinCoveragePct}%)`,
    `Multi-select    : ${report.multiSelectCount} (${pct(report.multiSelectCount)})`,
    `ELO spread      : min ${report.elo.min} | avg ${report.elo.avg} | max ${report.elo.max}`,
    `  Buckets       : Easy(<1075)=${report.elo.easyCount} (${pct(report.elo.easyCount)}), Medium(1075-1259)=${report.elo.mediumCount} (${pct(report.elo.mediumCount)}), Hard(>=1260)=${report.elo.hardCount} (${pct(report.elo.hardCount)})`,
    `Fields          : explanation=${pct(report.richness.withCustomExplanation)}, hint=${pct(report.richness.withHint)}, optionExplanations=${pct(report.richness.withOptionExplanations)}, codeSnippet=${pct(report.richness.withCodeSnippet)}`,
    ...(report.singleSelectCount > 0
      ? [
          `Strictly longest: ${report.strictlyLongestKeyCount}/${report.singleSelectCount} (${report.strictlyLongestKeyPct}%)`,
        ]
      : []),
  ];

  if (report.warnings.length > 0) {
    lines.push('Warnings:');
    for (const w of report.warnings) lines.push(`  [WARN] ${w}`);
  }
  if (report.advisories.length > 0) {
    lines.push('Advisories (non-failing):');
    for (const a of report.advisories) lines.push(`  [INFO] ${a}`);
  }
  if (report.errors.length > 0) {
    lines.push('Errors:');
    for (const e of report.errors) lines.push(`  [ERR]  ${e}`);
  } else if (!hasStrictFailure(report)) {
    lines.push('Status          : PASS');
  }

  return lines.join('\n');
}

export function hasStrictFailure(
  report: PoolQualityReport,
  options?: StrictFailureOptions
): boolean {
  return (
    report.validCount === 0 ||
    report.errors.length > 0 ||
    report.duplicateIds.length > 0 ||
    report.rawMarkupCount > 0 ||
    report.crossTopicConcepts.length > 0 ||
    report.singleIndexMultiSelectCount > 0 ||
    (Boolean(options?.enforceDeckLengthGate) && exceedsStrictlyLongestDeckGate(report)) ||
    (Boolean(options?.enforceLengthPolicy) &&
      (report.shortKeyCount > 0 || hasCentralLengthCue(report.centralLengthCue)))
  );
}

export function normalizeQuestionForExport(q: PoolQuestion): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: q.id,
    conceptId: q.conceptId,
    topic: q.topic,
    elo: q.elo,
    isMultiSelect: q.isMultiSelect,
    question: q.question,
    codeSnippet: q.codeSnippet,
    options: q.options,
    correctIndices: q.correctIndices,
    explanation: q.explanation,
  };
  if (q.hint) out.hint = q.hint;
  if (q.optionExplanations) out.optionExplanations = q.optionExplanations;
  // --fix preserves a valid authored expected time and drops invalid ones
  // (the parser already stripped anything it warned about).
  if (typeof q.estimatedTimeSec === 'number') out.estimatedTimeSec = q.estimatedTimeSec;
  if (q.glossary && Object.keys(q.glossary).length > 0) out.glossary = q.glossary;
  if (typeof q.mnemonic === 'string' && q.mnemonic.trim().length > 0) {
    out.mnemonic = q.mnemonic.trim();
  }
  return out;
}

/**
 * Serialize a validated pool for `--fix` export while preserving the top-level
 * `{ category, chapterNotes, questions }` wrapper whenever the source used one.
 */
export function formatNormalizedPoolForExport(report: PoolQualityReport): string {
  const questions = report.questions.map(normalizeQuestionForExport);
  if (report.isWrappedObject || report.category || report.chapterNotes) {
    const wrapped: Record<string, unknown> = {};
    if (report.category) wrapped.category = report.category;
    if (report.chapterNotes) wrapped.chapterNotes = report.chapterNotes;
    wrapped.questions = questions;
    return JSON.stringify(wrapped, null, 2) + '\n';
  }
  return JSON.stringify(questions, null, 2) + '\n';
}

function isCommunityIndexArray(parsed: unknown): parsed is CommunityIndexEntry[] {
  return (
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).file === 'string' &&
        !('options' in (item as Record<string, unknown>))
    )
  );
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = path.resolve(entry);
    const resolvedSelf = fileURLToPath(import.meta.url);
    if (process.platform === 'win32') {
      return resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase();
    }
    return pathToFileURL(resolvedEntry).href === import.meta.url;
  } catch {
    return false;
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const strict = args.includes('--strict');
  const pipeline = args.includes('--pipeline');
  const fix = args.includes('--fix');
  const asJson = args.includes('--json');
  // NB-21: promote the informational length-band advisories (short keys /
  // central-length cue) to hard failures.
  const lengthPolicyStrict = args.some((a) => a === '--length-policy=strict');
  const files = args.filter((a) => !a.startsWith('--'));

  if (files.length === 0) {
    console.error(
      'Usage: npm run validate-pool -- <pool.json | community/index.json> [...] [--strict] [--pipeline] [--length-policy=strict] [--fix] [--json]'
    );
    process.exit(2);
  }

  let failed = false;
  const jsonReports: Array<Omit<PoolQualityReport, 'questions'>> = [];

  const runPoolFile = (resolvedPath: string, displayLabel: string, indexEntry?: CommunityIndexEntry) => {
    if (!fs.existsSync(resolvedPath)) {
      console.error(`File not found: ${displayLabel}`);
      failed = true;
      return;
    }

    const raw = fs.readFileSync(resolvedPath, 'utf-8');
    const report = analyzePoolText(raw, displayLabel);

    if (indexEntry) {
      const metaIssues = checkIndexMetadata(indexEntry, report);
      report.errors.push(...metaIssues);
    }

    if (fix && report.validCount > 0 && report.errors.length === 0) {
      const normalized = formatNormalizedPoolForExport(report);
      fs.writeFileSync(resolvedPath, normalized, 'utf-8');
    }

    if (asJson) {
      const { questions: _omitted, chapterNotes: _notes, ...summary } = report;
      jsonReports.push(summary);
    } else {
      console.log(formatReport(report));
      if (fix && report.validCount > 0 && report.errors.length === 0) {
        console.log(`Normalized: ${displayLabel}`);
      }
      console.log('');
    }

    if (
      strict || pipeline || lengthPolicyStrict
        ? hasStrictFailure(report, {
            enforceDeckLengthGate: pipeline,
            enforceLengthPolicy: lengthPolicyStrict,
          })
        : report.validCount === 0 || report.errors.length > 0
    ) {
      failed = true;
    }
  };

  for (const fileArg of files) {
    const resolved = path.resolve(process.cwd(), fileArg);
    if (!fs.existsSync(resolved)) {
      console.error(`File not found: ${fileArg}`);
      failed = true;
      continue;
    }

    const raw = fs.readFileSync(resolved, 'utf-8');
    let parsedMaybeIndex: unknown = null;
    try {
      parsedMaybeIndex = JSON.parse(raw);
    } catch {
      // Handled as a pool file below so escape repair & syntax errors report cleanly.
    }

    if (isCommunityIndexArray(parsedMaybeIndex)) {
      const publicRoot = path.resolve(path.dirname(resolved), '..');
      for (const entry of parsedMaybeIndex) {
        const target = path.resolve(publicRoot, entry.file.replace(/^\/+/, ''));
        runPoolFile(target, `${entry.id} (${entry.file})`, entry);
      }
    } else {
      runPoolFile(resolved, fileArg);
    }
  }

  if (asJson) {
    console.log(JSON.stringify(jsonReports.length === 1 ? jsonReports[0] : jsonReports, null, 2));
  }

  process.exit(failed ? 1 : 0);
}

if (isDirectRun()) {
  main();
}
