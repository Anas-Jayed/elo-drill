import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseQuestionsJson, repairInvalidEscapes } from '../src/engine/poolParser';
import type { PoolQuestion } from '../src/types/quiz';

export interface PoolQualityReport {
  file: string;
  validCount: number;
  skippedCount: number;
  errors: string[];
  warnings: string[];
  duplicateIds: string[];
  repairedEscapes: boolean;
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

function detectDuplicateIds(rawText: string): { duplicateIds: string[]; repairedEscapes: boolean } {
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
      return { duplicateIds: [], repairedEscapes: false };
    }
  }

  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).questions)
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

  return { duplicateIds: [...duplicates], repairedEscapes };
}

export function analyzePoolText(rawText: string, fileLabel = '<stdin>'): PoolQualityReport {
  const { duplicateIds, repairedEscapes } = detectDuplicateIds(rawText);
  const parsed = parseQuestionsJson(rawText);
  const questions = parsed.questions;

  const topics: Record<string, number> = {};
  const conceptCounts = new Map<string, number>();
  const conceptTopics = new Map<string, Set<string>>();
  let lengthBiasedCount = 0;
  let singleIndexMultiSelectCount = 0;
  let rawMarkupCount = 0;
  let prefixedBulletCount = 0;

  // Detect raw Markdown bold (`**...**`) or LaTeX (`$...$` with math syntax / common commands)
  // while avoiding false positives on shell variables like `$HOME`, `$PATH`, `$@`, `$1`.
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

  let multiSelectCount = 0;
  let eloMin = questions.length > 0 ? Infinity : 0;
  let eloMax = questions.length > 0 ? -Infinity : 0;
  let eloSum = 0;
  let easyCount = 0;
  let mediumCount = 0;
  let hardCount = 0;

  let withHint = 0;
  let withOptionExplanations = 0;
  let withCodeSnippet = 0;
  let withCustomExplanation = 0;

  for (const q of questions) {
    topics[q.topic] = (topics[q.topic] ?? 0) + 1;
    conceptCounts.set(q.conceptId, (conceptCounts.get(q.conceptId) ?? 0) + 1);
    const topicSet = conceptTopics.get(q.conceptId) ?? new Set<string>();
    topicSet.add(q.topic);
    conceptTopics.set(q.conceptId, topicSet);

    if (q.isMultiSelect) multiSelectCount += 1;
    if (q.isMultiSelect && q.correctIndices.length === 1) {
      singleIndexMultiSelectCount += 1;
    }
    if (q.elo < eloMin) eloMin = q.elo;
    if (q.elo > eloMax) eloMax = q.elo;
    eloSum += q.elo;

    // Aligned with src/engine/behaviorTelemetry.ts getDifficultyTier()
    if (q.elo < 1075) easyCount += 1;
    else if (q.elo < 1260) mediumCount += 1;
    else hardCount += 1;

    if (!q.isMultiSelect && q.correctIndices.length === 1) {
      const correctLen = q.options[q.correctIndices[0]]?.length ?? 0;
      const wrongLens = q.options
        .filter((_, idx) => idx !== q.correctIndices[0])
        .map((o) => o.length);
      const avgWrong = wrongLens.reduce((a, b) => a + b, 0) / Math.max(1, wrongLens.length);
      if (avgWrong >= 15 && correctLen > avgWrong * 1.8) {
        lengthBiasedCount += 1;
      }
    }

    if (q.hint && q.hint.trim().length > 0) withHint += 1;
    if (q.optionExplanations && q.optionExplanations.every((e) => e.trim().length > 0)) {
      withOptionExplanations += 1;
    }
    if (q.codeSnippet && q.codeSnippet.trim().length > 0) withCodeSnippet += 1;
    if (q.explanation && q.explanation !== 'No explanation provided in question JSON.') {
      withCustomExplanation += 1;
    }

    const textFields = [
      q.question,
      ...q.options,
      q.explanation,
      q.hint ?? '',
      ...(q.optionExplanations ?? []),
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

  const conceptCount = conceptCounts.size;
  let pairedConceptCount = 0;
  for (const count of conceptCounts.values()) {
    if (count >= 2) pairedConceptCount += 1;
  }

  const twinCoveragePct =
    conceptCount > 0 ? Math.round((pairedConceptCount / conceptCount) * 1000) / 10 : 0;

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
  if (questions.length >= 10 && twinCoveragePct < 50) {
    warnings.push(
      `Low concept-twin coverage (${twinCoveragePct}%): aim for >=2 reworded questions per conceptId.`
    );
  }
  const crossTopicConcepts = [...conceptTopics.entries()]
    .filter(([, set]) => set.size > 1)
    .map(([cid]) => cid);
  if (crossTopicConcepts.length > 0) {
    warnings.push(
      `Cross-topic conceptId drift (${crossTopicConcepts.length}): ${crossTopicConcepts.slice(0, 6).join(', ')}`
    );
  }
  if (lengthBiasedCount > 0) {
    warnings.push(
      `${lengthBiasedCount} single-choice question(s) have a noticeably longer correct option (>1.8x distractor avg length).`
    );
  }
  if (singleIndexMultiSelectCount > 0) {
    warnings.push(
      `${singleIndexMultiSelectCount} question(s) have isMultiSelect=true with only 1 correct index (gets wrong c=0.10 guessing floor).`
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
  if (questions.length > 0 && withCustomExplanation < questions.length) {
    warnings.push(`${questions.length - withCustomExplanation} question(s) have no custom explanation.`);
  }

  return {
    file: fileLabel,
    validCount: questions.length,
    skippedCount: parsed.skippedCount,
    errors: parsed.errors,
    warnings,
    duplicateIds,
    repairedEscapes,
    topicCount: Object.keys(topics).length,
    topics,
    conceptCount,
    pairedConceptCount,
    twinCoveragePct,
    multiSelectCount,
    elo: {
      min: eloMin,
      max: eloMax,
      avg: questions.length > 0 ? Math.round(eloSum / questions.length) : 0,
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
  ];

  if (report.warnings.length > 0) {
    lines.push('Warnings:');
    for (const w of report.warnings) lines.push(`  [WARN] ${w}`);
  }
  if (report.errors.length > 0) {
    lines.push('Errors:');
    for (const e of report.errors) lines.push(`  [ERR]  ${e}`);
  } else if (report.validCount > 0 && report.duplicateIds.length === 0) {
    lines.push('Status          : PASS');
  }

  return lines.join('\n');
}

export function hasStrictFailure(report: PoolQualityReport): boolean {
  return report.validCount === 0 || report.errors.length > 0 || report.duplicateIds.length > 0;
}

function normalizeQuestionForExport(q: PoolQuestion): Record<string, unknown> {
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
  return out;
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
  const fix = args.includes('--fix');
  const asJson = args.includes('--json');
  const files = args.filter((a) => !a.startsWith('--'));

  if (files.length === 0) {
    console.error(
      'Usage: npm run validate-pool -- <pool.json | community/index.json> [...] [--strict] [--fix] [--json]'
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
      const normalized = JSON.stringify(report.questions.map(normalizeQuestionForExport), null, 2) + '\n';
      fs.writeFileSync(resolvedPath, normalized, 'utf-8');
    }

    if (asJson) {
      const { questions: _omitted, ...summary } = report;
      jsonReports.push(summary);
    } else {
      console.log(formatReport(report));
      if (fix && report.validCount > 0 && report.errors.length === 0) {
        console.log(`Normalized: ${displayLabel}`);
      }
      console.log('');
    }

    if (strict ? hasStrictFailure(report) : report.validCount === 0 || report.errors.length > 0) {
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
