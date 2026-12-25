/**
 * Idea #5 - Import sanity badges + report link (Opus 5.6 ruling 2026-12-24).
 * Covers the ruling's test list: empty pool, each warning-threshold boundary,
 * missing explanations, average expected time, CLI/module parity on one
 * fixture, and the prefilled GitHub-issue URL builder with accents, &, #,
 * and a >60-char name. Plus the six new i18n keys in EN + FR.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  analyzePoolQuestions,
  buildPoolQualityReportUrl,
  exceedsStrictlyLongestDeckGate,
  getPoolQualityFlags,
  getPoolQualityWarnings,
  isStrictlyLongestKey,
  LENGTH_BIAS_MIN_AVG_WRONG,
  LOW_TWIN_COVERAGE_PCT,
  MAX_STRICTLY_LONGEST_KEY_PCT,
  MIN_QUESTIONS_FOR_TWIN_WARNING,
  NO_EXPLANATION_SENTINEL,
  type PoolQualitySummary,
} from '../src/utils/poolQuality';
import { parseQuestionsJson } from '../src/engine/poolParser';
import { analyzePoolText } from '../scripts/validate-pool';
import { UI_TEXT } from '../src/utils/i18n';
import type { PoolQuestion } from '../src/types/quiz';

function makeQ(overrides: Partial<PoolQuestion> = {}): PoolQuestion {
  return {
    id: 'q-1',
    conceptId: 'c-1',
    topic: 'git',
    elo: 1000,
    isMultiSelect: false,
    question: 'Which command lists branches?',
    codeSnippet: null,
    options: ['a', 'b', 'c', 'd'],
    correctIndices: [0],
    explanation: 'Because.',
    ...overrides,
  };
}

function optionOfLength(len: number): string {
  return 'x'.repeat(len);
}

test('empty pool: zeroed metrics, null avg time, no warnings', () => {
  const m = analyzePoolQuestions([]);
  assert.equal(m.questionCount, 0);
  assert.equal(m.conceptCount, 0);
  assert.equal(m.twinCoveragePct, 0);
  assert.equal(m.lengthBiasedCount, 0);
  assert.equal(m.missingExplanationCount, 0);
  assert.equal(m.avgExpectedTimeSec, null);
  assert.deepEqual(getPoolQualityFlags(m), {
    lowTwins: false,
    lengthBias: false,
    missingExplanations: false,
  });
  assert.deepEqual(getPoolQualityWarnings(m), []);
});

test('twin coverage boundary: <50% at >=10 questions warns, >=50% does not', () => {
  // 5 concepts, 10 questions: 2 paired + 3 single = 40% -> warn.
  const lowTwins = [
    makeQ({ id: 'a1', conceptId: 'ca' }),
    makeQ({ id: 'a2', conceptId: 'ca' }),
    makeQ({ id: 'b1', conceptId: 'cb' }),
    makeQ({ id: 'b2', conceptId: 'cb' }),
    makeQ({ id: 's1', conceptId: 'cs1' }),
    makeQ({ id: 's2', conceptId: 'cs2' }),
    makeQ({ id: 's3', conceptId: 'cs3' }),
    makeQ({ id: 's4', conceptId: 'cs4' }),
    makeQ({ id: 's5', conceptId: 'cs5' }),
    makeQ({ id: 's6', conceptId: 'cs6' }),
  ];
  const low = analyzePoolQuestions(lowTwins);
  assert.equal(low.conceptCount, 8);
  assert.equal(low.pairedConceptCount, 2);
  assert.equal(low.twinCoveragePct, 25);
  assert.equal(getPoolQualityFlags(low).lowTwins, true);

  // Exactly 50% (4 paired of 8 concepts, 12 questions >= 10) -> no warning
  // (< is strict).
  const fifty = [
    ...lowTwins.slice(0, 4), // ca, cb pairs
    makeQ({ id: 'c1', conceptId: 'cc' }),
    makeQ({ id: 'c2', conceptId: 'cc' }),
    makeQ({ id: 'd1', conceptId: 'cd' }),
    makeQ({ id: 'd2', conceptId: 'cd' }),
    ...lowTwins.slice(4, 8), // 4 singleton concepts
  ];
  const at = analyzePoolQuestions(fifty);
  assert.equal(at.questionCount, 12);
  assert.equal(at.conceptCount, 8);
  assert.equal(at.pairedConceptCount, 4);
  assert.equal(at.twinCoveragePct, LOW_TWIN_COVERAGE_PCT);
  assert.equal(getPoolQualityFlags(at).lowTwins, false);
});

test('twin warning requires >= MIN_QUESTIONS_FOR_TWIN_WARNING questions', () => {
  // 9 questions, all singleton concepts = 0% coverage -> still no warning.
  const few = Array.from({ length: 9 }, (_, i) => makeQ({ id: `f${i}`, conceptId: `cf${i}` }));
  const m = analyzePoolQuestions(few);
  assert.equal(m.questionCount, MIN_QUESTIONS_FOR_TWIN_WARNING - 1);
  assert.equal(m.twinCoveragePct, 0);
  assert.equal(getPoolQualityFlags(m).lowTwins, false);
});

test('length-bias boundaries: ratio 1.8 at the min distractor average', () => {
  const wrong = optionOfLength(LENGTH_BIAS_MIN_AVG_WRONG); // avg wrong = 15
  // correct exactly 1.8x -> not flagged (strict >).
  const exact = makeQ({
    options: [optionOfLength(27), wrong, wrong, wrong],
    correctIndices: [0],
  });
  assert.equal(analyzePoolQuestions([exact]).lengthBiasedCount, 0);
  // correct 28 > 27 -> flagged.
  const over = makeQ({
    options: [optionOfLength(28), wrong, wrong, wrong],
    correctIndices: [0],
  });
  assert.equal(analyzePoolQuestions([over]).lengthBiasedCount, 1);
  // avg wrong 14 (< 15 minimum) -> not flagged even with a big ratio.
  const shortDistractors = makeQ({
    options: [
      optionOfLength(40),
      optionOfLength(14),
      optionOfLength(14),
      optionOfLength(14),
    ],
    correctIndices: [0],
  });
  assert.equal(analyzePoolQuestions([shortDistractors]).lengthBiasedCount, 0);
  // multi-select is never length-biased.
  const multi = makeQ({
    isMultiSelect: true,
    correctIndices: [0, 1],
    options: [optionOfLength(40), optionOfLength(20), wrong, wrong],
  });
  assert.equal(analyzePoolQuestions([multi]).lengthBiasedCount, 0);
});

test('missing explanations count only sentinel-explanation questions', () => {
  const qs = [
    makeQ({ id: 'm1', explanation: NO_EXPLANATION_SENTINEL }),
    makeQ({ id: 'm2', explanation: 'Real explanation.' }),
    makeQ({ id: 'm3', explanation: NO_EXPLANATION_SENTINEL }),
  ];
  const m = analyzePoolQuestions(qs);
  assert.equal(m.questionCount, 3);
  assert.equal(m.richness.withCustomExplanation, 1);
  assert.equal(m.missingExplanationCount, 2);
  assert.equal(getPoolQualityFlags(m).missingExplanations, true);
});

test('avg expected time: null for empty pool, whole seconds otherwise', () => {
  assert.equal(analyzePoolQuestions([]).avgExpectedTimeSec, null);
  // Tiny single question: heuristic 4000 + 300*proseWords is below the 5s
  // floor, so the clamp makes the average deterministic.
  const tiny = makeQ({ question: 'Pick one?', options: ['a', 'b', 'c', 'd'] });
  const m = analyzePoolQuestions([tiny]);
  assert.equal(typeof m.avgExpectedTimeSec, 'number');
  assert.ok(m.avgExpectedTimeSec! >= 5 && m.avgExpectedTimeSec! <= 240);
});

test('CLI/module parity on one fixture (analyzePoolText === analyzePoolQuestions)', () => {
  const fixture = JSON.stringify([
    {
      id: 'p1',
      conceptId: 'pc1',
      topic: 'tp',
      elo: 900,
      isMultiSelect: false,
      question: 'First?',
      codeSnippet: null,
      options: ['aaaa', 'b', 'c', 'd'],
      correctIndices: [0],
      explanation: 'No explanation provided in question JSON.',
    },
    {
      id: 'p2',
      conceptId: 'pc1',
      topic: 'tp',
      elo: 1100,
      isMultiSelect: false,
      question: 'Second?',
      codeSnippet: 'let x = 1;',
      options: ['a', 'bbbbbbbbbbbbbbbbbbb', 'c', 'd'],
      correctIndices: [1],
      explanation: 'Custom one.',
      hint: 'Think.',
    },
    {
      id: 'p3',
      conceptId: 'pc2',
      topic: 'other',
      elo: 1400,
      isMultiSelect: true,
      question: 'Third?',
      codeSnippet: null,
      options: ['a', 'b', 'c', 'd'],
      correctIndices: [0, 1],
      explanation: NO_EXPLANATION_SENTINEL,
    },
  ]);

  const report = analyzePoolText(fixture, 'fixture.json');
  const m = analyzePoolQuestions(parseQuestionsJson(fixture).questions);

  assert.equal(report.twinCoveragePct, m.twinCoveragePct);
  assert.equal(report.conceptCount, m.conceptCount);
  assert.equal(report.pairedConceptCount, m.pairedConceptCount);
  assert.equal(report.topicCount, m.topicCount);
  assert.deepEqual(report.topics, m.topics);
  assert.equal(report.multiSelectCount, m.multiSelectCount);
  assert.deepEqual(report.elo, m.elo);
  assert.deepEqual(report.richness, m.richness);
  assert.equal(
    report.validCount - report.richness.withCustomExplanation,
    m.missingExplanationCount
  );
});

test('report URL: prefilled English issue, encoded name with accents & #, truncated >60 chars', () => {
  const summary: PoolQualitySummary = {
    questionCount: 12,
    conceptCount: 4,
    twinCoveragePct: 25,
    lengthBiasedCount: 1,
    missingExplanationCount: 3,
    avgExpectedTimeSec: 48,
  };

  const url = buildPoolQualityReportUrl('Banque été & été #1 éé', summary);
  assert.ok(url.startsWith('https://github.com/Anas-Jayed/elo-drill/issues/new?'));
  const parsedUrl = new URL(url);
  const title = parsedUrl.searchParams.get('title') ?? '';
  const body = parsedUrl.searchParams.get('body') ?? '';
  assert.ok(title.includes('Banque été & été #1 éé'));
  assert.ok(body.includes('Pool: Banque été & été #1 éé'));
  assert.ok(body.includes('Questions: 12'));
  assert.ok(body.includes('Twin coverage: 25%'));
  assert.ok(body.includes('Length bias: 1'));
  assert.ok(body.includes('Missing explanations: 3'));
  assert.ok(body.includes('Avg time: ~48s'));
  assert.ok(body.includes('Low twin coverage (25%)'));
  assert.ok(body.includes('Length bias (1 question(s))'));
  assert.ok(body.includes('Missing explanations (3 question(s))'));
  assert.ok(body.includes('## Details'));
  assert.ok(body.includes('This report is public.'));
  // Privacy: no question text or answers appear in the body.
  assert.ok(!body.includes('Which command'));

  // >60-char pool name is truncated to 59 chars + ellipsis.
  const longName = 'L'.repeat(80);
  const longUrl = buildPoolQualityReportUrl(longName, summary);
  const longTitle = new URL(longUrl).searchParams.get('title') ?? '';
  assert.ok(longTitle.includes(`${'L'.repeat(59)}…`));
  assert.ok(!longTitle.includes('L'.repeat(60)));

  // Empty name falls back to "Unnamed pool".
  const anonTitle =
    new URL(buildPoolQualityReportUrl('   ', summary)).searchParams.get('title') ?? '';
  assert.ok(anonTitle.includes('Unnamed pool'));
});

test('EN idea #5 keys', () => {
  const en = UI_TEXT.en;
  assert.equal(en.poolQualityTwins(62.5), 'Twins: 62.5%');
  assert.equal(en.poolQualityTwins(null), 'Twins: —');
  assert.equal(en.poolQualityLengthBias(3), 'Length bias: 3');
  assert.equal(en.poolQualityMissingExpl(3, 12), 'Missing explanations: 3/12');
  assert.equal(en.poolQualityAvgTime(48), 'Avg time: ~48s');
  assert.equal(en.poolQualityAvgTime(null), 'Avg time: —');
  assert.equal(en.poolQualityReport, 'Report issue');
  assert.equal(
    en.poolQualityReportHint,
    'Opens a public GitHub issue you can review before submitting.'
  );
});

test('FR idea #5 keys', () => {
  const fr = UI_TEXT.fr;
  assert.equal(fr.poolQualityTwins(62.5), 'Jumeaux : 62.5 %');
  assert.equal(fr.poolQualityTwins(null), 'Jumeaux : —');
  assert.equal(fr.poolQualityLengthBias(3), 'Biais de longueur : 3');
  assert.equal(fr.poolQualityMissingExpl(3, 12), 'Explications manquantes : 3/12');
  assert.equal(fr.poolQualityAvgTime(48), 'Temps moyen : ~48 s');
  assert.equal(fr.poolQualityAvgTime(null), 'Temps moyen : —');
  assert.equal(fr.poolQualityReport, 'Signaler un problème');
  assert.equal(
    fr.poolQualityReportHint,
    'Ouvre une issue GitHub publique, à relire avant envoi.'
  );
});

test('B-02: isStrictlyLongestKey counts strict > only and exceedsStrictlyLongestDeckGate enforces <=35%', () => {
  // Equal-length 4-way tie (fixed-format stdout) is NOT strictly longest
  assert.equal(
    isStrictlyLongestKey(makeQ({ options: ['10 21 30 21', '10 21 30 20', '20 21 30 21', '10 30 40 20'], correctIndices: [0] })),
    false
  );
  // 2-way tie with longest distractor is NOT strictly longest
  assert.equal(
    isStrictlyLongestKey(makeQ({ options: ['abcdef', '123456', 'ab', 'cd'], correctIndices: [0] })),
    false
  );
  // Strictly longer than every distractor IS counted
  assert.equal(
    isStrictlyLongestKey(makeQ({ options: ['abcdefg', '123456', 'ab', 'cd'], correctIndices: [0] })),
    true
  );
  // Multi-select is excluded
  assert.equal(
    isStrictlyLongestKey(makeQ({ isMultiSelect: true, options: ['abcdefg', '1', '2', '3'], correctIndices: [0, 1] })),
    false
  );

  // Boundary: 35% at 20 items passes; 40% at 10 items fails; 50% at 8 items (<10) passes
  assert.equal(exceedsStrictlyLongestDeckGate({ singleSelectCount: 20, strictlyLongestKeyPct: MAX_STRICTLY_LONGEST_KEY_PCT }), false);
  assert.equal(exceedsStrictlyLongestDeckGate({ singleSelectCount: 10, strictlyLongestKeyPct: 40 }), true);
  assert.equal(exceedsStrictlyLongestDeckGate({ singleSelectCount: 8, strictlyLongestKeyPct: 50 }), false);
});