/**
 * Idea #10: Modular Prompt Builder + Approximate Token Estimator.
 *
 * Standing invariant (Opus 5.6 ruling):
 *   ALL prompt wording lives exclusively in `src/prompts/*.txt` files loaded
 *   via `?raw`. This pure module ONLY composes already-loaded `.txt` fragments
 *   and estimates approximate input/output tokens. Zero inline prompt text!
 */

import { buildBatchValues, substitutePlaceholders } from './batchPlan';

export interface PromptBuilderOptions {
  /** Exact past-paper transcription mode (overrides twins). */
  pastPaperMode: boolean;
  /** Generate twin pairs (`-a`/`-b`) per concept. Ignored when `pastPaperMode` is true. */
  includeTwins: boolean;
  /** Idea #1 pass-through: include authored `estimatedTimeSec` in JSON. */
  includeEstimatedTime: boolean;
  /** Idea #14: include optional post-answer `glossary` definitions. */
  includeGlossary: boolean;
  /** Include Socratic pre-answer `hint`. */
  includeHints: boolean;
  /** Include 4-element `optionExplanations` array. */
  includeOptionExplanations: boolean;
  /** Include 60s `chapterNotes` recap bullets. */
  includeChapterNotes: boolean;
}

export const DEFAULT_PROMPT_OPTIONS: Readonly<PromptBuilderOptions> = {
  pastPaperMode: false,
  includeTwins: true,
  includeEstimatedTime: true,
  includeGlossary: false,
  includeHints: true,
  includeOptionExplanations: true,
  includeChapterNotes: true,
};

export interface PromptModuleFragments {
  estimatedTime: string;
  glossary: string;
  noTwins: string;
  noHints: string;
  noOptionExplanations: string;
  noChapterNotes: string;
  pastPaper: string;
}

export interface TokenEstimate {
  /** Approximate prompt input tokens (`~chars / 4`, rounded to nearest 10). */
  inputTokens: number;
  /** Approximate LLM JSON output tokens scaled by question count & enabled fields. */
  outputTokens: number;
  /** Approximate combined input + output tokens. */
  totalTokens: number;
}

function normalizeText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').trim();
}

/**
 * Compose the base `?raw` authoring template with the selected `?raw` module
 * fragments and substitute batch/seed/category placeholders in a single pass.
 */
export function composeModularPrompt(
  baseTemplate: string,
  fragments: PromptModuleFragments,
  options: PromptBuilderOptions,
  vars: { poolSeed: string; questionCount: number; categoryLine: string }
): string {
  const parts: string[] = [normalizeText(baseTemplate)];

  if (options.pastPaperMode) {
    parts.push(normalizeText(fragments.pastPaper));
  } else if (!options.includeTwins) {
    parts.push(normalizeText(fragments.noTwins));
  }

  if (options.includeEstimatedTime) {
    parts.push(normalizeText(fragments.estimatedTime));
  }
  if (options.includeGlossary) {
    parts.push(normalizeText(fragments.glossary));
  }
  if (!options.includeHints) {
    parts.push(normalizeText(fragments.noHints));
  }
  if (!options.includeOptionExplanations) {
    parts.push(normalizeText(fragments.noOptionExplanations));
  }
  if (!options.includeChapterNotes) {
    parts.push(normalizeText(fragments.noChapterNotes));
  }

  const combined = parts.filter(Boolean).join('\n\n');
  return substitutePlaceholders(combined, {
    poolSeed: vars.poolSeed,
    ...buildBatchValues(vars.questionCount),
    categoryLine: vars.categoryLine,
  });
}

/**
 * Rough, explicitly approximate token estimator (`~chars / 4` for prompt input;
 * empirical per-question JSON size model for output). Rounded to nearest 10 so
 * the UI never implies false precision.
 */
export function estimatePromptTokens(
  renderedPrompt: string,
  questionCount: number,
  options: PromptBuilderOptions
): TokenEstimate {
  const qCount = Math.max(1, Math.round(questionCount));
  const rawInput = Math.max(10, Math.ceil(renderedPrompt.length / 4));

  // Base JSON per question (id, conceptId, topic, elo, stem, 4 options, explanation, codeSnippet)
  let perQuestionOut = options.pastPaperMode ? 125 : 135;
  if (options.includeHints) perQuestionOut += 22;
  if (options.includeOptionExplanations) perQuestionOut += 75;
  if (options.includeEstimatedTime) perQuestionOut += 6;
  if (options.includeGlossary) perQuestionOut += 32;

  const wrapperOut = 35 + (options.includeChapterNotes ? Math.min(8, Math.ceil(qCount / 2)) * 28 : 0);
  const rawOutput = qCount * perQuestionOut + wrapperOut;

  const round10 = (n: number) => Math.max(10, Math.round(n / 10) * 10);
  const inputTokens = round10(rawInput);
  const outputTokens = round10(rawOutput);
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}
