import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGenerationPrompt,
  buildRepairPrompt,
  callOpenAiCompatible,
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

test('NB-05: callOpenAiCompatible supports custom systemPrompt/maxTokens and bounded 429 retries', async () => {
  const seenRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let callCount = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    callCount += 1;
    seenRequests.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    if (callCount === 1) {
      return new Response('rate limited', { status: 429 });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '[{"id":"ok"}]' } }],
        usage: { prompt_tokens: 120, completion_tokens: 45 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const result = await callOpenAiCompatible({
    baseUrl: 'https://example.invalid/v1///',
    apiKey: 'test-key-not-real',
    model: 'demo-model',
    prompt: 'Generate 2 questions.',
    systemPrompt: 'Custom law professor prompt.',
    temperature: 0.1,
    maxTokens: 2048,
    maxRetries: 2,
    fetchImpl: mockFetch,
  });

  assert.equal(result.content, '[{"id":"ok"}]');
  assert.equal(result.promptTokens, 120);
  assert.equal(result.completionTokens, 45);
  assert.equal(result.attempts, 2);
  assert.equal(seenRequests[0].url, 'https://example.invalid/v1/chat/completions');
  assert.equal(seenRequests[0].headers.Authorization, 'Bearer test-key-not-real');
  assert.equal(seenRequests[0].body.max_tokens, 2048);
  assert.equal(seenRequests[0].body.temperature, 0.1);
  assert.equal(
    ((seenRequests[0].body.messages as Array<{ content: string }>)[0]).content,
    'Custom law professor prompt.'
  );
});
