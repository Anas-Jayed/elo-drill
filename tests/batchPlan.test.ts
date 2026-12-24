/**
 * Idea #6 — Question count control (Opus 5.6 ruling 2026-12-24).
 * Covers the ruling's test list: tierMix invariants for all pairs 1-15
 * (sums, non-negative, non-decreasing), default-count identity with the
 * historical prompt lines, placeholder exhaustion across all four templates,
 * normalization boundaries (7→8, 0→2, 31→30, empty→null), and $&-safety of
 * the shared substitution helper. Plus the three new i18n keys in EN + FR,
 * the single-pass hardening (a poolSeed containing "${questionCount}"
 * survives intact), FR "paire(s)" pluralization, and follow-up substitution
 * at a non-default count (12).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildBatchValues,
  normalizeQuestionCount,
  substitutePlaceholders,
  tierMix,
} from '../src/prompts/batchPlan';
import { UI_TEXT } from '../src/utils/i18n';

const PROMPTS_DIR = path.join(process.cwd(), 'src', 'prompts');
const TEMPLATE_FILES = [
  'authoring-en.txt',
  'authoring-fr.txt',
  'followup-en.txt',
  'followup-fr.txt',
];

function renderPrompt(file: string, questionCount: number, poolSeed = 'abc'): string {
  const raw = fs.readFileSync(path.join(PROMPTS_DIR, file), 'utf-8');
  return substitutePlaceholders(raw, {
    poolSeed,
    ...buildBatchValues(questionCount),
    categoryLine: '- category: test',
  });
}

test('tierMix: sums, non-negative, and non-decreasing for all pairs 1-15', () => {
  let prev = { easy: 0, medium: 0, hard: 0 };
  for (let pairs = 1; pairs <= 15; pairs += 1) {
    const mix = tierMix(pairs);
    assert.equal(mix.easy + mix.medium + mix.hard, pairs, `sum at ${pairs} pairs`);
    assert.ok(mix.easy >= 0 && mix.medium >= 0 && mix.hard >= 0, `negative at ${pairs}`);
    assert.ok(mix.easy >= prev.easy, `easy shrank at ${pairs}`);
    assert.ok(mix.medium >= prev.medium, `medium shrank at ${pairs}`);
    assert.ok(mix.hard >= prev.hard, `hard shrank at ${pairs}`);
    prev = mix;
  }
});

test('tierMix keeps the historical 1:2:1 mix at the default 4 pairs', () => {
  assert.deepEqual(tierMix(4), { easy: 1, medium: 2, hard: 1 });
  // Ruling (b) spot checks: 6 → 2/3/1, 8 → 2/4/2, 15 → 4/7/4.
  assert.deepEqual(tierMix(6), { easy: 2, medium: 3, hard: 1 });
  assert.deepEqual(tierMix(8), { easy: 2, medium: 4, hard: 2 });
  assert.deepEqual(tierMix(15), { easy: 4, medium: 7, hard: 4 });
});

test('default 8 questions renders the historical EN lines and the exact FR paire(s) lines', () => {
  const enAuthoring = renderPrompt('authoring-en.txt', 8);
  assert.ok(
    enAuthoring.includes(
      '- 8 questions = 4 concept pairs (twins): 1 easy, 2 medium, 1 hard.'
    ),
    'EN authoring count line changed from the historical wording'
  );
  const enFollowUp = renderPrompt('followup-en.txt', 8);
  assert.ok(
    enFollowUp.includes('4 pairs (1 easy, 2 medium, 1 hard), fewer if fewer remain.'),
    'EN follow-up count line changed from the historical wording'
  );
  // FR uses the agreement-safe "(s)" convention for dynamic numbers,
  // extended to the pair count per the pre-commit verdict ("1 paires" was
  // wrong at the minimum count of 2; "questions" stays plural). FR
  // byte-identity at 8 is dropped — these are the exact new lines.
  const frAuthoring = renderPrompt('authoring-fr.txt', 8);
  assert.ok(
    frAuthoring.includes(
      '- 8 questions = 4 paire(s) de notions (jumelles) : 1 facile(s), 2 moyenne(s), 1 difficile(s).'
    ),
    'FR authoring count line missing expected wording'
  );
  const frFollowUp = renderPrompt('followup-fr.txt', 8);
  assert.ok(
    frFollowUp.includes(
      '4 paire(s) (1 facile(s), 2 moyenne(s), 1 difficile(s)), moins s’il en reste moins.'
    ),
    'FR follow-up count line missing expected wording'
  );
});

test('no known placeholder remains in any of the four rendered templates', () => {
  for (const count of [2, 8, 30]) {
    for (const file of TEMPLATE_FILES) {
      const rendered = renderPrompt(file, count);
      assert.equal(
        /\$\{[A-Za-z]+\}/.test(rendered),
        false,
        `placeholder left in ${file} at count ${count}`
      );
    }
  }
});

test('a non-default count renders consistently in all four templates', () => {
  // 30 questions = 15 pairs → 4 easy / 7 medium / 4 hard (ruling (b)).
  const en = renderPrompt('authoring-en.txt', 30);
  assert.ok(en.includes('- 30 questions = 15 concept pairs (twins): 4 easy, 7 medium, 4 hard.'));
  const fr = renderPrompt('followup-fr.txt', 30);
  assert.ok(
    fr.includes('15 paire(s) (4 facile(s), 7 moyenne(s), 4 difficile(s)), moins s’il en reste moins.')
  );
});

test('normalizeQuestionCount: odd rounds up, clamped, invalid → null', () => {
  assert.equal(normalizeQuestionCount(7), 8);
  assert.equal(normalizeQuestionCount(0), 2);
  assert.equal(normalizeQuestionCount(31), 30);
  assert.equal(normalizeQuestionCount(2), 2);
  assert.equal(normalizeQuestionCount(30), 30);
  assert.equal(normalizeQuestionCount(29), 30);
  assert.equal(normalizeQuestionCount('12'), 12);
  assert.equal(normalizeQuestionCount('13'), 14);
  assert.equal(normalizeQuestionCount(''), null); // caller reverts to last valid
  assert.equal(normalizeQuestionCount('abc'), null);
  assert.equal(normalizeQuestionCount(Number.NaN), null);
  assert.equal(normalizeQuestionCount(undefined), null);
});

test('substitutePlaceholders: $&-style patterns in values survive intact', () => {
  const out = substitutePlaceholders('seed=${poolSeed}!&', { poolSeed: 'a$&b$`' });
  assert.equal(out, 'seed=a$&b$`!&');
  const cat = substitutePlaceholders('line=${categoryLine}', {
    categoryLine: 'cat $& $\' $$',
  });
  assert.equal(cat, 'line=cat $& $\' $$');
});

test('single-pass substitution: a value containing "${questionCount}" survives intact', () => {
  // Pre-commit hardening (Opus): poolSeed is substituted first; with the old
  // chained replaceAll a seed literally containing "${questionCount}" would
  // be rewritten when the next key ran. The single pass inserts it verbatim.
  const out = substitutePlaceholders('seed=${poolSeed} count=${questionCount}', {
    poolSeed: '${questionCount}',
    questionCount: 8,
  });
  assert.equal(out, 'seed=${questionCount} count=8');
});

test('follow-up templates substitute the batch counts at 12 (handleCopyFollowUp path)', () => {
  // handleCopyFollowUp calls buildFollowUpPrompt(lang, batchCount) with the
  // same state the slider/number input commits, so the copied text is this
  // substituted output — never the raw template (no ${...} remains below).
  const en = renderPrompt('followup-en.txt', 12);
  assert.ok(
    en.includes('6 pairs (2 easy, 3 medium, 1 hard), fewer if fewer remain.'),
    'EN follow-up not substituted at count 12'
  );
  const fr = renderPrompt('followup-fr.txt', 12);
  assert.ok(
    fr.includes('6 paire(s) (2 facile(s), 3 moyenne(s), 1 difficile(s)), moins s’il en reste moins.'),
    'FR follow-up not substituted at count 12'
  );
  assert.equal(/\$\{[A-Za-z]+\}/.test(en), false, 'placeholder left in EN follow-up');
  assert.equal(/\$\{[A-Za-z]+\}/.test(fr), false, 'placeholder left in FR follow-up');
});

test('buildBatchValues: pairs and numbers derive from tierMix', () => {
  assert.deepEqual(buildBatchValues(8), {
    questionCount: 8,
    pairCount: 4,
    easyPairs: 1,
    mediumPairs: 2,
    hardPairs: 1,
  });
  assert.equal(buildBatchValues(2).pairCount, 1);
  assert.equal(buildBatchValues(30).pairCount, 15);
});

test('EN idea #6 keys', () => {
  const en = UI_TEXT.en;
  assert.equal(en.batchCountLabel, 'Questions per batch:');
  assert.equal(
    en.batchCountSummary(8, buildBatchValues(8)),
    '8 questions = 4 pairs (1 easy, 2 medium, 1 hard)'
  );
  // Proper singular form at the minimum count (1 pair).
  assert.equal(
    en.batchCountSummary(2, buildBatchValues(2)),
    '2 questions = 1 pair (0 easy, 1 medium, 0 hard)'
  );
  assert.equal(
    en.batchCountTruncationHint,
    'Large batches may be truncated by some AI assistants — 20 questions or fewer is safer.'
  );
});

test('FR idea #6 keys', () => {
  const fr = UI_TEXT.fr;
  assert.equal(fr.batchCountLabel, 'Questions par lot :');
  assert.equal(
    fr.batchCountSummary(8, buildBatchValues(8)),
    '8 questions = 4 paires (1 facile(s), 2 moyenne(s), 1 difficile(s))'
  );
  // Proper singular form at the minimum count (1 paire).
  assert.equal(
    fr.batchCountSummary(2, buildBatchValues(2)),
    '2 questions = 1 paire (0 facile(s), 1 moyenne(s), 0 difficile(s))'
  );
  assert.equal(
    fr.batchCountTruncationHint,
    'Les gros lots peuvent être tronqués par certaines IA — 20 questions ou moins est plus sûr.'
  );
});