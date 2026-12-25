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
    assert.match(pastPaperPrompt, /"format": "elo-drill\/deckpack"/);
    assert.match(pastPaperPrompt, /"shareable": false/);
    assert.match(pastPaperPrompt, /"license": null/);
    assert.match(pastPaperPrompt, /"origin": "past-paper"/);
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

test('composeModularPrompt preserves hostile $$ / $& / $` / $\' / $1 tokens verbatim in poolSeed and categoryLine', () => {
  const hostileSeed = 's$$$&$`$\'$1$0';
  const hostileCategory = '- category: "Price $$100 $& $` $\' $1"';

  for (const lang of ['en', 'fr'] as const) {
    const base = fs.readFileSync(path.join(PROMPTS_DIR, `authoring-${lang}.txt`), 'utf-8');
    const frags = loadFragments(lang);

    const rendered = composeModularPrompt(
      base,
      frags,
      DEFAULT_PROMPT_OPTIONS,
      {
        poolSeed: hostileSeed,
        questionCount: 8,
        categoryLine: hostileCategory,
      }
    );

    // Every special JS replace pattern must survive verbatim (never collapsed or expanded)
    assert.ok(
      rendered.includes(`"id":"b01-${hostileSeed}-`),
      `${lang}: hostile poolSeed was mangled by replacement patterns`
    );
    assert.ok(
      rendered.includes(`"conceptId":"b01-${hostileSeed}-`),
      `${lang}: hostile conceptId seed was mangled`
    );
    assert.ok(
      rendered.includes(hostileCategory),
      `${lang}: hostile categoryLine was mangled by replacement patterns`
    );
    // `$&` must NOT re-emit raw placeholder syntax; `` $` `` must NOT duplicate the whole prompt header
    assert.equal(rendered.includes('${poolSeed}'), false);
    assert.equal(rendered.includes('${categoryLine}'), false);
    assert.ok(
      rendered.length < base.length * 2,
      `${lang}: prompt unexpectedly ballooned (possible $\` or $' expansion)`
    );
  }
});

test('composeModularPrompt resists cross-placeholder re-substitution and prototype-key lookup', () => {
  const frags = loadFragments('en');
  const syntheticBase = [
    'SEED=${poolSeed}',
    'CAT=${categoryLine}',
    'COUNT=${questionCount}',
    'PROTO=${toString}:${constructor}:${__proto__}',
  ].join('\n');

  const rendered = composeModularPrompt(
    syntheticBase,
    frags,
    {
      ...DEFAULT_PROMPT_OPTIONS,
      includeEstimatedTime: false,
      includeGlossary: false,
    },
    {
      poolSeed: '${questionCount}-${categoryLine}',
      questionCount: 10,
      categoryLine: 'cat:${poolSeed}:${easyPairs}',
    }
  );

  assert.ok(rendered.includes('SEED=${questionCount}-${categoryLine}'));
  assert.ok(rendered.includes('CAT=cat:${poolSeed}:${easyPairs}'));
  assert.ok(rendered.includes('COUNT=10'));
  assert.ok(
    rendered.includes('PROTO=${toString}:${constructor}:${__proto__}'),
    'prototype keys must never resolve to inherited Object.prototype methods'
  );
});

test('authoring templates include the 1-line structural difficulty rubric in EN and FR', () => {
  const enBase = fs.readFileSync(path.join(PROMPTS_DIR, 'authoring-en.txt'), 'utf-8');
  const frBase = fs.readFileSync(path.join(PROMPTS_DIR, 'authoring-fr.txt'), 'utf-8');

  const enPrompt = composeModularPrompt(enBase, loadFragments('en'), DEFAULT_PROMPT_OPTIONS, {
    poolSeed: 'r01',
    questionCount: 8,
    categoryLine: '- category: test',
  });
  const frPrompt = composeModularPrompt(frBase, loadFragments('fr'), DEFAULT_PROMPT_OPTIONS, {
    poolSeed: 'r01',
    questionCount: 8,
    categoryLine: '- category: test',
  });

  assert.match(enPrompt, /Easy = 1-step recall/);
  assert.match(enPrompt, /Medium = 2-step edge case\/application/);
  assert.match(enPrompt, /Hard = multi-step code trace or combined trap/);

  assert.match(frPrompt, /Facile = rappel en 1 étape/);
  assert.match(frPrompt, /Moyen = cas limite\/application en 2 étapes/);
  assert.match(frPrompt, /Difficile = trace de code multi-étapes ou piège combiné/);
});
