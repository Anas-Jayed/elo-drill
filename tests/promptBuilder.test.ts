import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  composeModularPrompt,
  DEFAULT_PROMPT_OPTIONS,
  estimatePromptTokens,
  type PromptModuleFragments,
} from '../src/prompts/promptBuilder';

const PROMPTS_DIR = path.join(process.cwd(), 'src', 'prompts');
const MODULES_DIR = path.join(PROMPTS_DIR, 'modules');

function loadFragments(lang: 'en' | 'fr'): PromptModuleFragments {
  const read = (name: string) =>
    fs.readFileSync(path.join(MODULES_DIR, `${name}-${lang}.txt`), 'utf-8');
  return {
    estimatedTime: read('estimated-time'),
    glossary: read('glossary'),
    noTwins: read('no-twins'),
    noHints: read('no-hints'),
    noOptionExplanations: read('no-option-explanations'),
    noChapterNotes: read('no-chapter-notes'),
    pastPaper: read('past-paper'),
  };
}

test('composeModularPrompt renders cleanly with zero remaining placeholders across EN & FR option combos', () => {
  for (const lang of ['en', 'fr'] as const) {
    const base = fs.readFileSync(path.join(PROMPTS_DIR, `authoring-${lang}.txt`), 'utf-8');
    const frags = loadFragments(lang);

    const fullPrompt = composeModularPrompt(
      base,
      frags,
      {
        ...DEFAULT_PROMPT_OPTIONS,
        includeGlossary: true,
        includeEstimatedTime: true,
      },
      { poolSeed: 'xyz', questionCount: 12, categoryLine: '- category: test' }
    );
    assert.equal(/\$\{[A-Za-z]+\}/.test(fullPrompt), false);
    assert.match(fullPrompt, /estimatedTimeSec/);
    assert.match(fullPrompt, /glossary/);

    const pastPaperPrompt = composeModularPrompt(
      base,
      frags,
      {
        pastPaperMode: true,
        includeTwins: false,
        includeEstimatedTime: false,
        includeGlossary: false,
        includeHints: false,
        includeOptionExplanations: false,
        includeChapterNotes: false,
      },
      { poolSeed: 'pp1', questionCount: 10, categoryLine: '- category: test' }
    );
    assert.equal(/\$\{[A-Za-z]+\}/.test(pastPaperPrompt), false);
    assert.match(pastPaperPrompt, /"hint": null/);
    assert.match(pastPaperPrompt, /"optionExplanations": null/);
    assert.match(pastPaperPrompt, /chapterNotes/);
    assert.ok(!pastPaperPrompt.includes('estimatedTimeSec'));
  }
});

test('estimatePromptTokens scales monotonically with question count and enabled optional fields', () => {
  const minimalOpts = {
    pastPaperMode: false,
    includeTwins: false,
    includeEstimatedTime: false,
    includeGlossary: false,
    includeHints: false,
    includeOptionExplanations: false,
    includeChapterNotes: false,
  };
  const richOpts = {
    pastPaperMode: false,
    includeTwins: true,
    includeEstimatedTime: true,
    includeGlossary: true,
    includeHints: true,
    includeOptionExplanations: true,
    includeChapterNotes: true,
  };

  const estMin8 = estimatePromptTokens('x'.repeat(2000), 8, minimalOpts);
  const estRich8 = estimatePromptTokens('x'.repeat(2600), 8, richOpts);
  const estRich20 = estimatePromptTokens('x'.repeat(2600), 20, richOpts);

  assert.ok(estRich8.inputTokens > estMin8.inputTokens);
  assert.ok(estRich8.outputTokens > estMin8.outputTokens);
  assert.ok(estRich20.outputTokens > estRich8.outputTokens);
  assert.equal(estRich8.totalTokens, estRich8.inputTokens + estRich8.outputTokens);
});
