/**
 * Step 5 Batch 1 — Fixed-form mock exam builders (engine-only).
 *
 * Covers: shuffleQuestionForRender optionOrder + injectable rng,
 * buildMockExamForm (quotas, blueprint composition, unseen preference,
 * least-spare-capacity fill order, determinism, non-mutation, frozen
 * predictions, shortened forms) and buildExamAnswerSnapshot (canonical
 * remapping, exact-match grading, immutability).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildExamAnswerSnapshot,
  buildMockExamForm,
  createDefaultConceptStats,
  createInitialProgress,
  shuffleQuestionForRender,
} from '../src/engine/adaptiveEngine';
import { getDifficultyTier } from '../src/engine/behaviorTelemetry';
import { guessingFloor } from '../src/engine/psychometrics';
import type {
  DifficultyTier,
  PoolQuestion,
  RenderedQuestion,
  UserProgress,
} from '../src/types/quiz';

// ---------------------------------------------------------------------------
// Fixtures & helpers
// ---------------------------------------------------------------------------

/** Deterministic mulberry32-style PRNG for injectable-rng tests. */
function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TIER_ELO: Record<DifficultyTier, number> = { easy: 1000, medium: 1150, hard: 1350 };

interface ConceptSpec {
  cid: string;
  tier: DifficultyTier;
  twins?: number;
}
interface TopicSpec {
  topic: string;
  concepts: ConceptSpec[];
}

function makeQuestion(overrides: Partial<PoolQuestion> = {}): PoolQuestion {
  return {
    id: overrides.id ?? 'q-1',
    topic: overrides.topic ?? 'Algorithms',
    conceptId: overrides.conceptId ?? 'concept-1',
    question: overrides.question ?? 'Which statement is true?',
    codeSnippet: overrides.codeSnippet ?? null,
    options: overrides.options ?? (['a', 'b', 'c', 'd'] as [string, string, string, string]),
    correctIndices: overrides.correctIndices ?? [2],
    isMultiSelect: overrides.isMultiSelect ?? false,
    elo: overrides.elo ?? 1150,
    explanation: overrides.explanation ?? 'Because the loop invariant holds at every step.',
    optionExplanations: overrides.optionExplanations,
  };
}

function buildPool(topicsSpec: TopicSpec[]): PoolQuestion[] {
  const pool: PoolQuestion[] = [];
  for (const t of topicsSpec) {
    for (const c of t.concepts) {
      const twinCount = c.twins ?? 1;
      for (let k = 0; k < twinCount; k++) {
        pool.push({
          id: `${c.cid}-t${k}`,
          conceptId: c.cid,
          topic: t.topic,
          elo: TIER_ELO[c.tier],
          isMultiSelect: false,
          question: `Question for ${c.cid} (twin ${k})?`,
          codeSnippet: null,
          options: [
            `alpha-${c.cid}-${k}`,
            `beta-${c.cid}-${k}`,
            `gamma-${c.cid}-${k}`,
            `delta-${c.cid}-${k}`,
          ],
          correctIndices: [1],
          explanation: `Explanation for ${c.cid}.`,
        });
      }
    }
  }
  return pool;
}

function tierCountsOf(questions: readonly RenderedQuestion[]): Record<DifficultyTier, number> {
  const counts: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  for (const q of questions) {
    counts[getDifficultyTier(q.source.elo)] += 1;
  }
  return counts;
}

function countByTopic(
  questions: readonly RenderedQuestion[]
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const q of questions) {
    counts[q.source.topic] = (counts[q.source.topic] ?? 0) + 1;
  }
  return counts;
}

// 6 topics x 4 concepts (easy/medium/medium/hard) x 2 twins = 24 distinct concepts.
function sixTopicPool(): PoolQuestion[] {
  return buildPool(
    Array.from({ length: 6 }, (_, ti) => ({
      topic: `Topic ${ti}`,
      concepts: (['easy', 'medium', 'medium', 'hard'] as DifficultyTier[]).map((tier, ci) => ({
        cid: `T${ti}C${ci}`,
        tier,
        twins: 2,
      })),
    }))
  );
}

// 3 topics x 8 concepts (2 easy / 4 medium / 2 hard) x 1 twin = 24 concepts.
function blueprintPool(twins = 1): PoolQuestion[] {
  return buildPool(
    Array.from({ length: 3 }, (_, ti) => ({
      topic: `BP ${ti}`,
      concepts: [
        ...Array.from({ length: 2 }, (_, ci) => ({ cid: `BP${ti}E${ci}`, tier: 'easy' as DifficultyTier, twins })),
        ...Array.from({ length: 4 }, (_, ci) => ({ cid: `BP${ti}M${ci}`, tier: 'medium' as DifficultyTier, twins })),
        ...Array.from({ length: 2 }, (_, ci) => ({ cid: `BP${ti}H${ci}`, tier: 'hard' as DifficultyTier, twins })),
      ],
    }))
  );
}

// ===========================================================================
// 1. shuffleQuestionForRender — optionOrder + injectable rng
// ===========================================================================

test('shuffleQuestionForRender: injected rng drives the permutation; optionOrder maps rendered -> canonical', () => {
  const q = makeQuestion({
    options: ['a', 'b', 'c', 'd'],
    correctIndices: [2],
    optionExplanations: ['e0', 'e1', 'e2', 'e3'],
  });
  // rng() === 0 -> j = 0 on every swap: [a,b,c,d] -> [d,b,c,a] -> [c,b,d,a] -> [b,c,d,a]
  const rendered = shuffleQuestionForRender(q, 'adaptive', null, () => 0);
  assert.deepEqual(rendered.options, ['b', 'c', 'd', 'a']);
  assert.deepEqual(rendered.optionOrder, [1, 2, 3, 0]);
  assert.deepEqual(rendered.correctIndices, [1]); // 'c' now sits at display position 1
  assert.deepEqual(rendered.optionExplanations, ['e1', 'e2', 'e3', 'e0']);

  // Core contract: options[i] === source.options[optionOrder[i]] for every position.
  const order = rendered.optionOrder ?? [];
  rendered.options.forEach((text, i) => {
    assert.equal(text, q.options[order[i]]);
  });
});

test('shuffleQuestionForRender: default rng still produces valid permutations (no-arg call sites unchanged)', () => {
  const q = makeQuestion();
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const rendered = shuffleQuestionForRender(q, 'adaptive', null);
    const order = rendered.optionOrder ?? [];
    assert.equal(order.length, 4);
    assert.deepEqual([...order].sort((a, b) => a - b), [0, 1, 2, 3]);
    rendered.options.forEach((text, idx) => {
      assert.equal(text, q.options[order[idx]]);
    });
    seen.add(order.join(','));
  }
  // Probability all 20 draws are the identity permutation is ~(1/24)^20 — negligible.
  assert.ok(seen.size > 1, 'default rng should not always return the identity permutation');
});

// ===========================================================================
// 2. buildMockExamForm — structure, quotas, blueprint, unseen, order, purity
// ===========================================================================

test('buildMockExamForm: null for an empty pool', () => {
  const progress = createInitialProgress([]);
  assert.equal(buildMockExamForm([], progress), null);
});

test('buildMockExamForm: frozen form honors quotas, unique concepts, shared snapshot quotas', () => {
  const pool = sixTopicPool();
  const progress = createInitialProgress(['Topic 0', 'Topic 1', 'Topic 2', 'Topic 3', 'Topic 4', 'Topic 5']);
  const nowMs = 1_700_000_000_000;
  const form = buildMockExamForm(pool, progress, { targetN: 20, nowMs, rng: seededRng(42) });

  assert.ok(form);
  assert.equal(form.targetN, 20);
  assert.equal(form.actualN, 20);
  assert.equal(form.isShortened, false);
  assert.equal(form.questions.length, 20);
  assert.equal(form.createdAtMs, nowMs);

  // (1) No repeated concept anywhere in the form.
  const cids = form.questions.map((q) => q.source.conceptId);
  assert.equal(new Set(cids).size, 20);

  // (2)/(3) Per-topic counts equal the allocation quotas — and the readiness
  // snapshot shares the IDENTICAL quotas (form/forecast cannot drift).
  const perTopic = countByTopic(form.questions);
  for (const [topic, quota] of Object.entries(form.topicQuotas)) {
    assert.equal(perTopic[topic] ?? 0, quota, `topic ${topic} count != quota`);
  }
  assert.equal(
    Object.values(form.topicQuotas).reduce((s, v) => s + v, 0),
    20
  );
  assert.deepEqual(form.readinessSnapshot.topicQuotas, form.topicQuotas);
  assert.equal(form.readinessSnapshot.examLength, 20);
  assert.equal(form.readinessSnapshot.pmf.length, 21);
  const pmfSum = form.readinessSnapshot.pmf.reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(pmfSum - 1) < 1e-9, `pmf must sum to 1, got ${pmfSum}`);

  // Every form question's tier metadata matches its source Elo.
  for (const q of form.questions) {
    assert.equal(q.difficultyTier, getDifficultyTier(q.source.elo));
  }
});

test('buildMockExamForm: exact 25/50/25 blueprint composition when capacity allows; twin-invariant', () => {
  const pool = blueprintPool(1);
  const progress = createInitialProgress(['BP 0', 'BP 1', 'BP 2']);
  const form = buildMockExamForm(pool, progress, {
    targetN: 24,
    nowMs: 1_700_000_000_000,
    rng: seededRng(7),
  });
  assert.ok(form);
  assert.equal(form.actualN, 24);
  assert.deepEqual(form.topicQuotas, { 'BP 0': 8, 'BP 1': 8, 'BP 2': 8 });
  // Per topic: 2 easy / 4 medium / 2 hard concepts -> exact blueprint targets.
  assert.deepEqual(tierCountsOf(form.questions), { easy: 6, medium: 12, hard: 6 });

  // Duplicating every twin must NOT change quotas or tier composition
  // (capacity is never driven by raw twin counts).
  const doubled = blueprintPool(2);
  const form2 = buildMockExamForm(doubled, createInitialProgress(['BP 0', 'BP 1', 'BP 2']), {
    targetN: 24,
    nowMs: 1_700_000_000_000,
    rng: seededRng(7),
  });
  assert.ok(form2);
  assert.deepEqual(form2.topicQuotas, form.topicQuotas);
  assert.deepEqual(tierCountsOf(form2.questions), tierCountsOf(form.questions));
});

test('buildMockExamForm: form-wide carry keeps 25/50/25 at quota 1 per topic (reviewer fix)', () => {
  // 20 topics x 8 distinct concepts (2E/4M/2H): every quota is 1, so
  // per-topic rounding would collapse the form to 0/20/0 — the shared carry
  // must still land on 5/10/5.
  const topics = Array.from({ length: 20 }, (_, ti) => ({
    topic: `Carry ${ti}`,
    concepts: [
      ...Array.from({ length: 2 }, (_, ci) => ({
        cid: `C${ti}E${ci}`,
        tier: 'easy' as DifficultyTier,
      })),
      ...Array.from({ length: 4 }, (_, ci) => ({
        cid: `C${ti}M${ci}`,
        tier: 'medium' as DifficultyTier,
      })),
      ...Array.from({ length: 2 }, (_, ci) => ({
        cid: `C${ti}H${ci}`,
        tier: 'hard' as DifficultyTier,
      })),
    ],
  }));
  const pool = buildPool(topics);
  const form = buildMockExamForm(pool, createInitialProgress(topics.map((t) => t.topic)), {
    targetN: 20,
    nowMs: 1_700_000_000_000,
    rng: seededRng(101),
  });
  assert.ok(form);
  assert.equal(form.actualN, 20);
  assert.deepEqual(tierCountsOf(form.questions), { easy: 5, medium: 10, hard: 5 });
  assert.ok(Object.values(form.topicQuotas).every((q) => q === 1));
  assert.equal(new Set(form.questions.map((q) => q.source.conceptId)).size, 20);
});

test('buildMockExamForm: 10 topics x quota 2 also lands on exact 5/10/5 (reviewer fix)', () => {
  const topics = Array.from({ length: 10 }, (_, ti) => ({
    topic: `Pair ${ti}`,
    concepts: [
      ...Array.from({ length: 2 }, (_, ci) => ({
        cid: `P${ti}E${ci}`,
        tier: 'easy' as DifficultyTier,
      })),
      ...Array.from({ length: 4 }, (_, ci) => ({
        cid: `P${ti}M${ci}`,
        tier: 'medium' as DifficultyTier,
      })),
      ...Array.from({ length: 2 }, (_, ci) => ({
        cid: `P${ti}H${ci}`,
        tier: 'hard' as DifficultyTier,
      })),
    ],
  }));
  const pool = buildPool(topics);
  const form = buildMockExamForm(pool, createInitialProgress(topics.map((t) => t.topic)), {
    targetN: 20,
    nowMs: 1_700_000_000_000,
    rng: seededRng(77),
  });
  assert.ok(form);
  assert.equal(form.actualN, 20);
  assert.deepEqual(tierCountsOf(form.questions), { easy: 5, medium: 10, hard: 5 });
});

test('buildMockExamForm: cross-tier twins fill the quota without repeating a concept (reviewer fix)', () => {
  // Concept X has easy+hard twins (it consumes capacity in BOTH bands), plus
  // 5 medium-only concepts. Quota 4 must fill with 4 distinct concepts.
  const pool: PoolQuestion[] = [
    {
      id: 'MixX-easy',
      conceptId: 'MixX',
      topic: 'Mix',
      elo: 1000,
      isMultiSelect: false,
      question: 'Easy twin of X?',
      codeSnippet: null,
      options: ['a', 'b', 'c', 'd'],
      correctIndices: [1],
      explanation: 'X easy twin.',
    },
    {
      id: 'MixX-hard',
      conceptId: 'MixX',
      topic: 'Mix',
      elo: 1350,
      isMultiSelect: false,
      question: 'Hard twin of X?',
      codeSnippet: null,
      options: ['a', 'b', 'c', 'd'],
      correctIndices: [2],
      explanation: 'X hard twin.',
    },
    ...buildPool([
      {
        topic: 'Mix',
        concepts: Array.from({ length: 5 }, (_, ci) => ({
          cid: `MixM${ci}`,
          tier: 'medium' as DifficultyTier,
        })),
      },
    ]),
  ];
  const form = buildMockExamForm(pool, createInitialProgress(['Mix']), {
    targetN: 4,
    nowMs: 1_700_000_000_000,
    rng: seededRng(3),
  });
  assert.ok(form);
  assert.equal(form.actualN, 4);
  assert.equal(form.questions.length, 4);
  assert.equal(form.topicQuotas.Mix, 4);
  const cids = form.questions.map((q) => q.source.conceptId);
  assert.equal(new Set(cids).size, 4, 'no concept may repeat across tiers');
});

test('buildMockExamForm: unseen concepts preferred over seen ones when tiers tie', () => {
  // Single topic, 10 medium-tier concepts, targetN 6 -> quota 6 from capacity 10.
  const pool = buildPool([
    {
      topic: 'Solo',
      concepts: Array.from({ length: 10 }, (_, ci) => ({ cid: `S${ci}`, tier: 'medium' as DifficultyTier })),
    },
  ]);
  const progress = createInitialProgress(['Solo']);
  // Mark 4 concepts seen via seenQuestionIds (their only twin).
  progress.seenQuestionIds = ['S0-t0', 'S1-t0', 'S2-t0', 'S3-t0'];

  const form = buildMockExamForm(pool, progress, { targetN: 6, nowMs: 1_700_000_000_000, rng: seededRng(3) });
  assert.ok(form);
  assert.equal(form.actualN, 6);
  const picked = new Set(form.questions.map((q) => q.source.conceptId));
  for (let ci = 4; ci < 10; ci++) {
    assert.ok(picked.has(`S${ci}`), `unseen concept S${ci} must be preferred`);
  }
  for (let ci = 0; ci < 4; ci++) {
    assert.ok(!picked.has(`S${ci}`), `seen concept S${ci} must yield to unseen ones`);
  }

  // Same preference via conceptStats evidence (attempts > 0 counts as seen).
  const progress2 = createInitialProgress(['Solo']);
  for (let ci = 0; ci < 4; ci++) {
    progress2.conceptStats[`S${ci}`] = { ...createDefaultConceptStats(`S${ci}`, 'Solo'), attempts: 2 };
  }
  const form2 = buildMockExamForm(pool, progress2, { targetN: 6, nowMs: 1_700_000_000_000, rng: seededRng(3) });
  assert.ok(form2);
  const picked2 = new Set(form2.questions.map((q) => q.source.conceptId));
  for (let ci = 4; ci < 10; ci++) {
    assert.ok(picked2.has(`S${ci}`));
  }
});

test('buildMockExamForm: least-spare-capacity topics fill the form first', () => {
  // Tight: 2 concepts (quota 2, slack 0). Loose: 10 concepts (quota 2, slack 8).
  const pool = buildPool([
    {
      topic: 'Loose',
      concepts: Array.from({ length: 10 }, (_, ci) => ({ cid: `L${ci}`, tier: 'medium' as DifficultyTier })),
    },
    {
      topic: 'Tight',
      concepts: Array.from({ length: 2 }, (_, ci) => ({ cid: `K${ci}`, tier: 'medium' as DifficultyTier })),
    },
  ]);
  const progress = createInitialProgress(['Loose', 'Tight']);
  const form = buildMockExamForm(pool, progress, { targetN: 4, nowMs: 1_700_000_000_000, rng: seededRng(11) });
  assert.ok(form);
  assert.equal(form.actualN, 4);
  assert.deepEqual(form.topicQuotas, { Loose: 2, Tight: 2 });
  // Fill order: Tight (slack 0) before Loose (slack 8).
  assert.equal(form.questions[0].source.topic, 'Tight');
  assert.equal(form.questions[1].source.topic, 'Tight');
  assert.equal(form.questions[2].source.topic, 'Loose');
  assert.equal(form.questions[3].source.topic, 'Loose');
});

test('buildMockExamForm: shortened form when distinct-concept capacity < targetN', () => {
  const pool = buildPool([
    {
      topic: 'A',
      concepts: Array.from({ length: 4 }, (_, ci) => ({ cid: `A${ci}`, tier: 'medium' as DifficultyTier })),
    },
    {
      topic: 'B',
      concepts: Array.from({ length: 3 }, (_, ci) => ({ cid: `B${ci}`, tier: 'medium' as DifficultyTier })),
    },
  ]);
  const progress = createInitialProgress(['A', 'B']);
  const form = buildMockExamForm(pool, progress, { targetN: 20, nowMs: 1_700_000_000_000, rng: seededRng(5) });
  assert.ok(form);
  assert.equal(form.actualN, 7);
  assert.equal(form.isShortened, true);
  assert.equal(form.questions.length, 7);
  assert.deepEqual(form.topicQuotas, { A: 4, B: 3 });
  assert.equal(form.readinessSnapshot.isShortened, true);
  assert.equal(form.readinessSnapshot.examLength, 7);
});

test('buildMockExamForm: deterministic under an injected rng seed', () => {
  const pool = blueprintPool(1);
  const mkForm = (seed: number) =>
    buildMockExamForm(pool, createInitialProgress(['BP 0', 'BP 1', 'BP 2']), {
      targetN: 24,
      nowMs: 1_700_000_000_000,
      rng: seededRng(seed),
    });
  const a = mkForm(123);
  const b = mkForm(123);
  assert.ok(a && b);
  assert.deepEqual(
    a.questions.map((q) => q.source.id),
    b.questions.map((q) => q.source.id)
  );
  assert.deepEqual(
    a.questions.map((q) => q.optionOrder),
    b.questions.map((q) => q.optionOrder)
  );
  for (let i = 0; i < a.questions.length; i++) {
    assert.equal(a.questions[i].prediction?.predictedProb, b.questions[i].prediction?.predictedProb);
  }
  // A different seed still yields a valid, complete form.
  const c = mkForm(456);
  assert.ok(c);
  assert.equal(c.questions.length, 24);
  assert.equal(new Set(c.questions.map((q) => q.source.conceptId)).size, 24);
});

test('buildMockExamForm: never mutates progress (selection != attempt) and never deep-freezes sources', () => {
  const pool = sixTopicPool();
  const progress: UserProgress = createInitialProgress([
    'Topic 0', 'Topic 1', 'Topic 2', 'Topic 3', 'Topic 4', 'Topic 5',
  ]);
  const before = JSON.stringify(progress);
  const form = buildMockExamForm(pool, progress, { targetN: 20, nowMs: 1_700_000_000_000, rng: seededRng(9) });
  assert.ok(form);
  assert.equal(JSON.stringify(progress), before, 'progress must be untouched by form build');
  assert.deepEqual(progress.questionStats, {});
  assert.deepEqual(progress.seenQuestionIds, []);

  // Reviewer decision: no deep-freeze of the source questions or rendered items.
  assert.ok(!Object.isFrozen(form));
  for (const q of form.questions) {
    assert.ok(!Object.isFrozen(q), 'rendered question must not be frozen');
    assert.ok(!Object.isFrozen(q.source), 'source question must not be frozen');
  }
});

test('buildMockExamForm: every item carries a frozen selection-time prediction captured at build', () => {
  const pool = blueprintPool(1);
  const nowMs = 1_700_000_000_000;
  const form = buildMockExamForm(pool, createInitialProgress(['BP 0', 'BP 1', 'BP 2']), {
    targetN: 24,
    nowMs,
    rng: seededRng(21),
  });
  assert.ok(form);
  const poolIds = new Set(pool.map((q) => q.id));
  const instanceKeys = new Set<string>();
  for (const q of form.questions) {
    assert.equal(q.deliveryMode, 'adaptive');
    assert.equal(q.retryId, null);
    assert.ok(poolIds.has(q.source.id), 'form items must reference the original pool objects');
    assert.ok(!instanceKeys.has(q.instanceKey), 'instanceKey must be unique');
    instanceKeys.add(q.instanceKey);

    const pred = q.prediction;
    assert.ok(pred, 'prediction snapshot must be attached at form build');
    assert.equal(pred.modelVersion, 2);
    assert.equal(pred.modelKind, 'irt-v2');
    assert.equal(pred.forecastOrigin, 'selection');
    assert.equal(pred.predictedAtMs, nowMs);
    assert.ok(pred.predictedProb > 0 && pred.predictedProb < 1);
    assert.equal(pred.guessingFloor, guessingFloor(q.source.isMultiSelect));
    assert.ok(typeof q.expectedTimeMs === 'number' && q.expectedTimeMs > 0);
  }
});

// ===========================================================================
// 3. buildExamAnswerSnapshot — canonical remapping, grading, immutability
// ===========================================================================

test('buildExamAnswerSnapshot: maps rendered selections to canonical order; grades exact-match; frozen', () => {
  const q = makeQuestion({ correctIndices: [2], codeSnippet: 'int x = 0;' });
  const rendered = shuffleQuestionForRender(q, 'adaptive', null, seededRng(9));
  const order = rendered.optionOrder ?? [];

  const correctPos = rendered.correctIndices[0];
  const ok = buildExamAnswerSnapshot(
    rendered,
    [correctPos],
    12_345,
    1_700_000_009_999,
    1_700_000_005_000
  );
  assert.equal(ok.isCorrect, true);
  assert.deepEqual(ok.selectedCanonicalIndices, [order[correctPos]]);
  assert.deepEqual(ok.correctCanonicalIndices, [2]);
  assert.deepEqual(ok.optionOrder, order);
  assert.deepEqual(ok.displayedOptions, rendered.options);
  assert.equal(ok.questionId, q.id);
  assert.equal(ok.conceptId, q.conceptId);
  assert.equal(ok.topic, q.topic);
  assert.equal(ok.questionText, q.question);
  assert.equal(ok.codeSnippet, 'int x = 0;');
  assert.equal(ok.explanation, q.explanation);
  assert.equal(ok.optionExplanations, null);
  assert.equal(ok.activeTimeMs, 12_345);
  assert.equal(ok.answeredAtMs, 1_700_000_009_999);
  assert.equal(ok.presentedAtMs, 1_700_000_005_000);
  assert.ok(Object.isFrozen(ok), 'snapshot must be immutable');

  const wrongPos = [0, 1, 2, 3].find((i) => i !== correctPos)!;
  const bad = buildExamAnswerSnapshot(rendered, [wrongPos], 999, undefined, Date.now() - 500);
  assert.equal(bad.isCorrect, false);
  assert.deepEqual(bad.selectedCanonicalIndices, [order[wrongPos]]);
  assert.ok(bad.answeredAtMs > 0, 'answeredAtMs defaults to now when omitted');
});

test('buildExamAnswerSnapshot: multi-select requires the exact canonical set', () => {
  const q = makeQuestion({ correctIndices: [1, 3], isMultiSelect: true });
  const rendered = shuffleQuestionForRender(q, 'adaptive', null, seededRng(3));
  assert.equal(rendered.isMultiSelect, true);
  const order = rendered.optionOrder ?? [];

  const both = buildExamAnswerSnapshot(
    rendered,
    [...rendered.correctIndices],
    5_000,
    1_700_000_006_000,
    1_700_000_001_000
  );
  assert.equal(both.isCorrect, true);
  const expectedCanonical = rendered.correctIndices
    .map((p) => order[p])
    .sort((a, b) => a - b);
  assert.deepEqual(both.selectedCanonicalIndices, expectedCanonical);

  const one = buildExamAnswerSnapshot(
    rendered,
    [rendered.correctIndices[0]],
    5_000,
    1_700_000_006_000,
    1_700_000_001_000
  );
  assert.equal(one.isCorrect, false, 'partial multi-select is not correct');

  const none = buildExamAnswerSnapshot(
    rendered,
    [],
    5_000,
    1_700_000_006_000,
    1_700_000_001_000
  );
  assert.equal(none.isCorrect, false, 'blank answer is not correct');
});

test('buildExamAnswerSnapshot: throws on missing or invalid optionOrder (no silent identity fallback)', () => {
  const q = makeQuestion({ correctIndices: [2] });
  // Hand-built RenderedQuestion without optionOrder.
  const missing: RenderedQuestion = {
    source: q,
    instanceKey: 'legacy-1',
    options: q.options,
    correctIndices: [2],
    isMultiSelect: false,
    deliveryMode: 'adaptive',
    retryId: null,
  };
  assert.throws(() => buildExamAnswerSnapshot(missing, [2], 100, 200), /optionOrder/);

  const shuffled = shuffleQuestionForRender(q, 'adaptive', null, seededRng(9));
  assert.throws(
    () => buildExamAnswerSnapshot({ ...shuffled, optionOrder: [0, 0, 1, 2] }, [0], 100, 200),
    /duplicate index 0/
  );
  assert.throws(
    () => buildExamAnswerSnapshot({ ...shuffled, optionOrder: [0, 1, 2] }, [0], 100, 200),
    /expected 4 entries/
  );
  assert.throws(
    () => buildExamAnswerSnapshot({ ...shuffled, optionOrder: [0, 1, 2, 9] }, [0], 100, 200),
    /out-of-range/
  );

  // presentedAtMs is REQUIRED and must not postdate the submission (B2 fix #3).
  assert.throws(
    () => buildExamAnswerSnapshot(shuffled, [0], 100, 200),
    /presentedAtMs is required/
  );
  assert.throws(
    () => buildExamAnswerSnapshot(shuffled, [0], 100, 200, 300),
    /later than answeredAtMs/
  );
});

test('buildExamAnswerSnapshot: carries the frozen build-time prediction by reference', () => {
  const pool = blueprintPool(1);
  const form = buildMockExamForm(pool, createInitialProgress(['BP 0', 'BP 1', 'BP 2']), {
    targetN: 24,
    nowMs: 1_700_000_000_000,
    rng: seededRng(31),
  });
  assert.ok(form);
  const item = form.questions[0];
  const withPred = buildExamAnswerSnapshot(
    item,
    [...item.correctIndices],
    4_096,
    1_700_000_001_000,
    1_700_000_000_500
  );
  assert.equal(withPred.prediction, item.prediction);
  assert.equal(withPred.prediction?.modelKind, 'irt-v2');
  assert.equal(withPred.activeTimeMs, 4_096);
});