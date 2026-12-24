import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  mergeQuestionPools,
  normalizeEstimatedTimeSec,
  parseQuestionsJson,
  repairInvalidEscapes,
  resolveMatchingCategory,
  SAMPLE_SCHEMA_JSON,
} from '../src/engine/poolParser';
import type { PoolQuestion } from '../src/types/quiz';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal valid question object; override any field per test. */
function questionJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'q-base',
    conceptId: 'c-base',
    topic: 'Tools',
    elo: 1150,
    question: 'Which statement is correct?',
    options: ['A', 'B', 'C', 'D'],
    correctIndices: [0],
    ...overrides,
  };
}

/** Serializes one (or more) question objects as a JSON array root. */
function jsonOf(...questions: Array<Record<string, unknown>>): string {
  return JSON.stringify(questions);
}

function parseOne(raw: string): { question?: PoolQuestion; errors: string[] } {
  const result = parseQuestionsJson(raw);
  return { question: result.questions[0], errors: result.errors };
}

// ---------------------------------------------------------------------------
// 1. Escape recovery (LLM-generated regex / LaTeX / Windows-path JSON)
// ---------------------------------------------------------------------------

test('repairInvalidEscapes doubles illegal backslashes but keeps legal JSON escapes', () => {
  // Illegal escapes commonly emitted by LLMs: regex classes, Windows paths.
  assert.equal(repairInvalidEscapes('"\\d+"'), '"\\\\d+"');
  assert.equal(repairInvalidEscapes('"\\s*"'), '"\\\\s*"');
  assert.equal(repairInvalidEscapes('"C:\\Users\\anas"'), '"C:\\\\Users\\\\anas"');
  assert.equal(repairInvalidEscapes('"\\("'), '"\\\\("');

  // Legal escapes must survive untouched (including \uXXXX).
  assert.equal(
    repairInvalidEscapes('"\\" \\\\ \\/ \\n \\t \\b \\f \\r"'),
    '"\\" \\\\ \\/ \\n \\t \\b \\f \\r"'
  );
  assert.equal(repairInvalidEscapes('"\\u00e9"'), '"\\u00e9"');

  // An unterminated string still gets its illegal escape neutralized (no crash).
  assert.equal(repairInvalidEscapes('"regex \\d'), '"regex \\\\d');
});

test('parseQuestionsJson recovers pools whose only defect is an illegal escape', () => {
  // Hand-written invalid JSON (single backslash before `d`) that JSON.parse rejects.
  const raw = `[
    {
      "id": "regex-1",
      "conceptId": "c-regex",
      "topic": "Regex",
      "elo": 1200,
      "question": "What does \\d+ match?",
      "options": ["digits", "words", "spaces", "lines"],
      "correctIndices": [0]
    }
  ]`;

  const { questions, errors, skippedCount } = parseQuestionsJson(raw);
  assert.equal(errors.length, 0);
  assert.equal(skippedCount, 0);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].question, 'What does \\d+ match?');
});

test('parseQuestionsJson still reports real syntax errors (no silent recovery)', () => {
  const result = parseQuestionsJson('[{"id": "x", "question": ');
  assert.equal(result.questions.length, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /JSON syntax error/);
});

test('parseQuestionsJson strips markdown fences and trailing commas', () => {
  const raw = ['```json', '[', jsonOf(questionJson({ id: 'fence-1' })).slice(1, -1), ',', ']', '```'].join(
    '\n'
  );

  const { questions, errors } = parseQuestionsJson(raw);
  assert.equal(errors.length, 0);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].id, 'fence-1');
});

// ---------------------------------------------------------------------------
// 2. Optional `hint` parsing
// ---------------------------------------------------------------------------

test('hint is parsed, trimmed, and normalized to null when absent/blank/invalid', () => {
  const raw = jsonOf(
    questionJson({ id: 'h-1', hint: '  Think about the include path.  ' }),
    questionJson({ id: 'h-2' }),
    questionJson({ id: 'h-3', hint: '    ' }),
    questionJson({ id: 'h-4', hint: null }),
    questionJson({ id: 'h-5', hint: 42 })
  );

  const { questions, errors } = parseQuestionsJson(raw);
  assert.equal(errors.length, 0);
  assert.equal(questions.length, 5);

  assert.equal(questions[0].hint, 'Think about the include path.');
  assert.equal(questions[1].hint, null);
  assert.equal(questions[2].hint, null);
  assert.equal(questions[3].hint, null);
  assert.equal(questions[4].hint, null);

  // A missing hint never breaks the question: the base schema still round-trips.
  assert.equal(questions[1].explanation, 'No explanation provided in question JSON.');
});

// ---------------------------------------------------------------------------
// 3. Optional `optionExplanations` parsing & validation
// ---------------------------------------------------------------------------

test('optionExplanations accepts exactly 4 strings and trims each entry', () => {
  const raw = jsonOf(
    questionJson({
      id: 'oe-ok',
      optionExplanations: ['  right one  ', 'trap b', 'trap c', '  trap d  '],
    })
  );
  const { question, errors } = parseOne(raw);
  assert.equal(errors.length, 0);
  assert.deepEqual(question?.optionExplanations, [
    'right one',
    'trap b',
    'trap c',
    'trap d',
  ]);
});

test('optionExplanations degrades to null on wrong length, non-strings, or non-arrays', () => {
  const cases: Array<{ id: string; value: unknown }> = [
    { id: 'oe-3', value: ['a', 'b', 'c'] },
    { id: 'oe-5', value: ['a', 'b', 'c', 'd', 'e'] },
    { id: 'oe-mixed', value: ['a', 'b', 3, 'd'] },
    { id: 'oe-null', value: null },
    { id: 'oe-string', value: 'not an array' },
    { id: 'oe-object', value: { a: 'b' } },
  ];

  for (const c of cases) {
    const { question, errors } = parseOne(
      jsonOf(questionJson({ id: c.id, optionExplanations: c.value }))
    );
    // Malformed optional metadata must never reject the whole question.
    assert.equal(errors.length, 0, `${c.id} should import cleanly`);
    assert.equal(question?.optionExplanations, null, `${c.id} should degrade to null`);
  }
});

test('hint + optionExplanations coexist with a fully populated pool question', () => {
  const raw = jsonOf(
    questionJson({
      id: 'full-1',
      isMultiSelect: true,
      correctIndices: [1, 3],
      codeSnippet: 'int main(void) { return 0; }',
      explanation: 'Two options are correct.',
      hint: 'One option adds a search path, the other links a library.',
      optionExplanations: ['correct', 'correct', 'trap', 'correct'],
    })
  );

  const { question, errors } = parseOne(raw);
  assert.equal(errors.length, 0);
  const q = question;
  assert.ok(q);
  assert.equal(q.isMultiSelect, true);
  assert.deepEqual(q.correctIndices, [1, 3]);
  assert.equal(q.hint, 'One option adds a search path, the other links a library.');
  assert.deepEqual(q.optionExplanations, ['correct', 'correct', 'trap', 'correct']);
  assert.equal(q.explanation, 'Two options are correct.');
});

// ---------------------------------------------------------------------------
// 3b. Optional `estimatedTimeSec` parsing (idea #1: warn, never reject)
// ---------------------------------------------------------------------------

test('estimatedTimeSec: valid numbers pass through in seconds; strings convert with a warning; invalid values are ignored with warnings and never errors', () => {
  const raw = jsonOf(
    questionJson({ id: 'est-ok', estimatedTimeSec: 45 }),
    questionJson({ id: 'est-str', estimatedTimeSec: '1.5' }),
    questionJson({ id: 'est-zero', estimatedTimeSec: 0 }),
    questionJson({ id: 'est-neg', estimatedTimeSec: -5 }),
    questionJson({ id: 'est-ms', estimatedTimeSec: 900 }),
    questionJson({ id: 'est-bad', estimatedTimeSec: 'abc' }),
    questionJson({ id: 'est-obj', estimatedTimeSec: { s: 30 } }),
    questionJson({ id: 'est-absent' })
  );
  const result = parseQuestionsJson(raw);
  // Warnings NEVER fail validation: every item still imports.
  assert.deepEqual(result.errors, []);
  assert.equal(result.questions.length, 8);
  assert.equal(result.skippedCount, 0);

  const byId = new Map(result.questions.map((q) => [q.id, q]));
  assert.equal(byId.get('est-ok')?.estimatedTimeSec, 45);
  // Value STAYS IN SECONDS — only estimateExpectedTimeMs multiplies by 1000.
  assert.equal(byId.get('est-str')?.estimatedTimeSec, 1.5);
  for (const id of ['est-zero', 'est-neg', 'est-ms', 'est-bad', 'est-obj', 'est-absent']) {
    assert.equal(byId.get(id)?.estimatedTimeSec, undefined, `${id} must be ignored`);
  }

  assert.equal(result.warnings.length, 6);
  assert.ok(result.warnings.some((w) => w.includes('est-str') && w.includes('converted')));
  assert.ok(result.warnings.some((w) => w.includes('est-ms') && w.includes('600')));
  assert.equal(result.warnings.filter((w) => w.includes('positive number')).length, 4);
});

test('pools without estimatedTimeSec still validate with zero warnings; normalizeEstimatedTimeSec edge cases', () => {
  const plain = parseQuestionsJson(jsonOf(questionJson({ id: 'plain-1' })));
  assert.deepEqual(plain.errors, []);
  assert.deepEqual(plain.warnings, []);
  assert.equal(plain.questions[0].estimatedTimeSec, undefined);

  // Direct unit checks on the exported normalizer.
  assert.deepEqual(normalizeEstimatedTimeSec(undefined), {});
  assert.deepEqual(normalizeEstimatedTimeSec(null), {});
  assert.deepEqual(normalizeEstimatedTimeSec(''), {});
  assert.deepEqual(normalizeEstimatedTimeSec('   '), {});
  assert.deepEqual(normalizeEstimatedTimeSec(600), { value: 600 });
  assert.deepEqual(normalizeEstimatedTimeSec(601), {
    warning: 'estimatedTimeSec exceeds 600 (milliseconds?); ignored',
  });
  assert.deepEqual(normalizeEstimatedTimeSec('45'), {
    value: 45,
    warning: 'estimatedTimeSec was a string; converted',
  });
  assert.deepEqual(normalizeEstimatedTimeSec('-2'), {
    warning: 'estimatedTimeSec must be a positive number; ignored',
  });
  assert.deepEqual(normalizeEstimatedTimeSec(Number.NaN), {
    warning: 'estimatedTimeSec must be a positive number; ignored',
  });
  assert.deepEqual(normalizeEstimatedTimeSec(true), {
    warning: 'estimatedTimeSec must be a positive number; ignored',
  });
});

// ---------------------------------------------------------------------------
// 4. `elo` range validation
// ---------------------------------------------------------------------------

test('elo is accepted across the documented 200-3000 range and rounded', () => {
  for (const elo of [200, 850, 1150, 1550, 3000]) {
    const { question, errors } = parseOne(jsonOf(questionJson({ elo })));
    assert.equal(errors.length, 0, `elo ${elo} must import`);
    assert.equal(question?.elo, elo);
  }

  // Fractional elos are rounded to the nearest integer.
  const { question: rounded } = parseOne(jsonOf(questionJson({ elo: 1149.6 })));
  assert.equal(rounded?.elo, 1150);
});

test('elo outside 200-3000 or non-numeric rejects only that question', () => {
  const invalid: unknown[] = [199, 3001, -5, 'not-a-number', {}];
  for (const elo of invalid) {
    const result = parseQuestionsJson(jsonOf(questionJson({ elo })));
    assert.equal(result.questions.length, 0, `elo ${String(elo)} must be rejected`);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /"elo" must be a valid number \(expected 200-3000\)/);
  }

  // A missing/null elo falls back to the 1000 baseline instead of failing.
  // (`JSON.stringify(Number.NaN)` emits `null`, so NaN lands on this path too.)
  for (const useNull of [false, true]) {
    const base = questionJson();
    if (useNull) base.elo = null;
    else delete base.elo;
    const { question, errors } = parseOne(jsonOf(base));
    assert.equal(errors.length, 0);
    assert.equal(question?.elo, 1000);
  }

  const { question: nanQuestion, errors: nanErrors } = parseOne(
    jsonOf(questionJson({ elo: Number.NaN }))
  );
  assert.equal(nanErrors.length, 0);
  assert.equal(nanQuestion?.elo, 1000);
});

test('a bad item is skipped without dropping its valid neighbours', () => {
  const raw = jsonOf(
    questionJson({ id: 'good-1' }),
    questionJson({ id: 'bad-elo', elo: 9999 }),
    questionJson({ id: 'good-2' })
  );

  const result = parseQuestionsJson(raw);
  assert.equal(result.questions.length, 2);
  assert.equal(result.skippedCount, 1);
  assert.deepEqual(
    result.questions.map((q) => q.id),
    ['good-1', 'good-2']
  );
  assert.match(result.errors[0], /bad-elo/);
});

// ---------------------------------------------------------------------------
// 5. Shipped sample schema stays a valid, self-consistent example
// ---------------------------------------------------------------------------

test('SAMPLE_SCHEMA_JSON stays importable and documents hint + optionExplanations', () => {
  const { questions, errors } = parseQuestionsJson(SAMPLE_SCHEMA_JSON);
  assert.equal(errors.length, 0);
  assert.equal(questions.length, 1);

  const q = questions[0];
  assert.ok(q.hint && q.hint.trim().length > 0, 'sample schema must ship a hint');
  assert.ok(
    Array.isArray(q.optionExplanations) && q.optionExplanations.length === 4,
    'sample schema must ship exactly 4 optionExplanations'
  );
  // Explanations must line up 1:1 with the documented options.
  assert.equal(q.options.length, q.optionExplanations!.length);
});

// ---------------------------------------------------------------------------
// 6. Merge semantics keep optional fields intact
// ---------------------------------------------------------------------------

test('mergeQuestionPools keeps the incoming definition and its hint fields', () => {
  const existing: PoolQuestion[] = [
    {
      id: 'm-1',
      conceptId: 'c-m',
      topic: 'Merge',
      elo: 1000,
      isMultiSelect: false,
      question: 'Old?',
      codeSnippet: null,
      options: ['a', 'b', 'c', 'd'],
      correctIndices: [0],
      explanation: 'old',
      hint: null,
      optionExplanations: null,
    },
  ];

  const { questions: incoming } = parseQuestionsJson(
    jsonOf(
      questionJson({
        id: 'm-1',
        conceptId: 'c-m',
        topic: 'Merge',
        hint: 'New hint',
        optionExplanations: ['1', '2', '3', '4'],
      })
    )
  );

  const { merged, added, updated } = mergeQuestionPools(existing, incoming);
  assert.equal(added, 0);
  assert.equal(updated, 1);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].hint, 'New hint');
  assert.deepEqual(merged[0].optionExplanations, ['1', '2', '3', '4']);
});

test('parseQuestionsJson extracts top-level category or subject alias from wrapper objects', () => {
  const withCat = parseQuestionsJson(
    JSON.stringify({
      category: 'Systèmes & C',
      questions: [questionJson({ id: 'cat-1' })],
    })
  );
  assert.equal(withCat.errors.length, 0);
  assert.equal(withCat.category, 'Systèmes & C');

  const withSubject = parseQuestionsJson(
    JSON.stringify({
      subject: 'Algorithmique',
      questions: [questionJson({ id: 'cat-2' })],
    })
  );
  assert.equal(withSubject.errors.length, 0);
  assert.equal(withSubject.category, 'Algorithmique');
});

test('resolveMatchingCategory matches existing subjects case- and accent-insensitively', () => {
  const existing = ['Systèmes & C', 'Bases de données', 'Algorithmique'];
  assert.equal(resolveMatchingCategory('systemes & c', existing), 'Systèmes & C');
  assert.equal(resolveMatchingCategory('  BASES DE DONNEES ', existing), 'Bases de données');
  assert.equal(resolveMatchingCategory('Réseaux', existing), 'Réseaux');
  assert.equal(resolveMatchingCategory('   ', existing), undefined);
});

// ---------------------------------------------------------------------------
// 7. Authoring-prompt hardening (4-of-4 rejection, prose around root object, raw prompt integrity)
// ---------------------------------------------------------------------------

test('parseQuestionsJson rejects 4-of-4 correctIndices (breaks c=0.10 structural prior)', () => {
  const result = parseQuestionsJson(
    jsonOf(
      questionJson({
        id: 'all-four',
        isMultiSelect: true,
        correctIndices: [0, 1, 2, 3],
      })
    )
  );
  assert.equal(result.questions.length, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /cannot mark all 4 options as correct/);
});

test('parseQuestionsJson recovers a root object wrapped in prose or json fences', () => {
  const obj = JSON.stringify({
    category: 'Algorithms',
    chapterNotes: { Sorting: ['Merge sort is O(n log n) worst case.'] },
    questions: [questionJson({ id: 'prose-1', topic: 'Sorting' })],
  });

  const withProse = parseQuestionsJson(`Here is your batch:\n${obj}\nHope this helps!`);
  assert.equal(withProse.errors.length, 0);
  assert.equal(withProse.category, 'Algorithms');
  assert.equal(withProse.questions.length, 1);
  assert.equal(withProse.questions[0].id, 'prose-1');
  assert.deepEqual(withProse.chapterNotes?.Sorting, ['Merge sort is O(n log n) worst case.']);

  const withFences = parseQuestionsJson(`Sure!\n\`\`\`json\n${obj}\n\`\`\`\nDone.`);
  assert.equal(withFences.errors.length, 0);
  assert.equal(withFences.questions.length, 1);
  assert.equal(withFences.questions[0].id, 'prose-1');
});

test('raw authoring prompt files preserve literal escapes, placeholders, fences, and sentinel', () => {
  const promptsDir = path.resolve(process.cwd(), 'src/prompts');
  for (const name of ['authoring-en.txt', 'authoring-fr.txt']) {
    const content = fs.readFileSync(path.join(promptsDir, name), 'utf8');
    assert.ok(content.includes('${categoryLine}'), `${name} must contain \${categoryLine}`);
    assert.ok(content.includes('${poolSeed}'), `${name} must contain \${poolSeed}`);
    assert.ok(content.includes('```json'), `${name} must contain fenced \`\`\`json`);
    assert.ok(content.includes('ELO_DRILL_DONE'), `${name} must contain ELO_DRILL_DONE sentinel`);
    assert.ok(content.includes('\\n'), `${name} must contain literal \\n escape example`);
    assert.ok(content.includes('\\"'), `${name} must contain literal \\" escape example`);
    assert.ok(content.includes('`\\\\d+`'), `${name} must contain literal \`\\\\d+\``);
    assert.ok(content.includes('`C:\\\\Users`'), `${name} must contain literal \`C:\\\\Users\``);
  }
  for (const name of ['followup-en.txt', 'followup-fr.txt']) {
    const content = fs.readFileSync(path.join(promptsDir, name), 'utf8');
    assert.ok(content.includes('```json'), `${name} must contain fenced \`\`\`json`);
    assert.ok(content.includes('ELO_DRILL_DONE'), `${name} must contain ELO_DRILL_DONE sentinel`);
  }
});