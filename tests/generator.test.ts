import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGenerationPrompt,
  buildRepairPrompt,
  chunkNotes,
  findOrphanConcepts,
} from '../scripts/generate-pool';
import type { PoolQuestion } from '../src/types/quiz';

function makeQuestion(id: string, conceptId: string, topic = 'Git'): PoolQuestion {
  return {
    id,
    conceptId,
    topic,
    elo: 1100,
    isMultiSelect: false,
    question: `Question for ${id}?`,
    codeSnippet: null,
    options: ['a', 'b', 'c', 'd'],
    correctIndices: [0],
    explanation: 'Explanation.',
    hint: null,
    optionExplanations: null,
  };
}

test('chunkNotes keeps short notes intact and splits long notes on paragraph breaks', () => {
  assert.deepEqual(chunkNotes('short note', 100), ['short note']);

  const text = ['A'.repeat(60), 'B'.repeat(60), 'C'.repeat(60)].join('\n\n');
  const chunks = chunkNotes(text, 100);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0], 'A'.repeat(60));
  assert.equal(chunks[2], 'C'.repeat(60));
});

test('findOrphanConcepts returns only concepts with a single question', () => {
  const pool = [
    makeQuestion('q1a', 'paired-concept'),
    makeQuestion('q1b', 'paired-concept'),
    makeQuestion('q2a', 'orphan-concept', 'Makefiles'),
  ];
  const orphans = findOrphanConcepts(pool);
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].conceptId, 'orphan-concept');
  assert.equal(orphans[0].topic, 'Makefiles');
});

test('buildGenerationPrompt includes orphan twin targets, style reference, and notes', () => {
  const prompt = buildGenerationPrompt({
    notesText: 'gcc -I adds include paths; -L adds library paths.',
    count: 6,
    topicsHint: 'GCC, Makefiles',
    orphanConcepts: [
      { conceptId: 'gcc-flags', topic: 'GCC', sampleQuestion: 'Which flag adds headers?' },
    ],
    exampleQuestions: [makeQuestion('ex-1', 'gcc-flags', 'GCC')],
    language: 'fr',
  });

  assert.match(prompt, /6 university-level MCQs in French/);
  assert.match(prompt, /conceptId="gcc-flags"/);
  assert.match(prompt, /Restrict "topic" values to: GCC, Makefiles/);
  assert.match(prompt, /gcc -I adds include paths/);
});

test('buildRepairPrompt embeds validation errors and bad output snippet', () => {
  const prompt = buildRepairPrompt('[{"id":"x"}]', ['Item #1 (x): "options" must be an array of exactly 4 strings.']);
  assert.match(prompt, /failed ELO Drill schema validation/);
  assert.match(prompt, /exactly 4 strings/);
});
