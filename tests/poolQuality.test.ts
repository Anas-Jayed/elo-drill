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
// ---------------------------------------------------------------------------
// NB-21 length-band advisories (Track 2, Task 4)
// ---------------------------------------------------------------------------

import {
  analyzeCentralLengthCue,
  getLengthBandViolation,
  hasCentralLengthCue,
} from '../src/utils/poolQuality';
import { hasStrictFailure } from '../scripts/validate-pool';

test('getLengthBandViolation: long/short bands at the 1.8 ratio boundaries', () => {
  const wrong = (len: number) => optionOfLength(len);
  // Long band: correct 19 > 1.8 * avgWrong(10) = 18.
  const longQ = makeQ({ options: [optionOfLength(19), wrong(10), wrong(10), wrong(10)], correctIndices: [0] });
  assert.equal(getLengthBandViolation(longQ), 'long');
  // Boundary: correct exactly 18 is NOT flagged (strict >).
  const edgeLong = makeQ({ options: [optionOfLength(18), wrong(10), wrong(10), wrong(10)], correctIndices: [0] });
  assert.equal(getLengthBandViolation(edgeLong), null);
  // Short band: correct 9 < avgWrong(18)/1.8 = 10.
  const shortQ = makeQ({ options: [optionOfLength(9), wrong(18), wrong(18), wrong(18)], correctIndices: [0] });
  assert.equal(getLengthBandViolation(shortQ), 'short');
  // Boundary: correct exactly 10 is NOT flagged.
  const edgeShort = makeQ({ options: [optionOfLength(10), wrong(18), wrong(18), wrong(18)], correctIndices: [0] });
  assert.equal(getLengthBandViolation(edgeShort), null);
  // In-band and degenerate cases.
  const mid = makeQ({ options: [optionOfLength(12), wrong(10), wrong(10), wrong(10)], correctIndices: [0] });
  assert.equal(getLengthBandViolation(mid), null);
  const multi = makeQ({ isMultiSelect: true, correctIndices: [0, 1], options: [optionOfLength(50), wrong(1), wrong(1), wrong(1)] });
  assert.equal(getLengthBandViolation(multi), null);
  const zeroWrong = makeQ({ options: [optionOfLength(10), '', '', ''], correctIndices: [0] });
  assert.equal(getLengthBandViolation(zeroWrong), null);
  // Custom ratios are honored.
  assert.equal(getLengthBandViolation(mid, 1.1, 1 / 1.1), 'long');
});

test('analyzeCentralLengthCue: closest-to-mean integer distance, tie splitting, and baseline z', () => {
  // Empty census is all-zero except the 25% baseline.
  const empty = analyzeCentralLengthCue([]);
  assert.deepEqual(empty, {
    eligibleCount: 0,
    observedCredit: 0,
    observedRate: 0,
    baselineRate: 0.25,
    excessPct: 0,
    z: 0,
  });

  // Unique closest to non-integer mean: lens [10, 21, 22, 40], sum 93 (mean 23.25)
  // Exact integer distances |4*len - 93| = [53, 9, 5, 67] -> index 2 (len 22) is uniquely closest!
  const closestNonExact = makeQ({
    options: [optionOfLength(10), optionOfLength(21), optionOfLength(22), optionOfLength(40)],
    correctIndices: [2],
  });
  const one = analyzeCentralLengthCue([closestNonExact]);
  assert.equal(one.eligibleCount, 1);
  assert.equal(one.observedCredit, 1);
  assert.equal(one.observedRate, 1);
  // z = (1 - 0.25) / sqrt(0.25*0.75/1) = 0.75 / 0.4330127...
  assert.ok(Math.abs(one.z - 0.75 / Math.sqrt(0.1875)) < 1e-9);

  // Non-closest option on the same tuple (index 0, len 10, d=53 > minD=5) gets 0 credit!
  const notClosest = makeQ({
    options: [optionOfLength(10), optionOfLength(21), optionOfLength(22), optionOfLength(40)],
    correctIndices: [0],
  });
  assert.equal(analyzeCentralLengthCue([notClosest]).observedCredit, 0);

  // Symmetric 2-way tie around mean: lens [10, 12, 14, 16], sum 52 (mean 13)
  // Distances [12, 4, 4, 12] -> indices 1 and 2 tie at minDist 4 -> credit 1/2!
  const symTied = makeQ({
    options: [optionOfLength(10), optionOfLength(12), optionOfLength(14), optionOfLength(16)],
    correctIndices: [1],
  });
  const halfSym = analyzeCentralLengthCue([symTied]);
  assert.equal(halfSym.observedCredit, 0.5);
  assert.equal(halfSym.observedRate, 0.5);

  // Exact-mean 2-way tie: lens [10, 10, 9, 11], sum 40 -> indices 0 & 1 tie at d=0 -> credit 1/2.
  const tied = makeQ({
    options: [optionOfLength(10), optionOfLength(10), optionOfLength(9), optionOfLength(11)],
    correctIndices: [0],
  });
  assert.equal(analyzeCentralLengthCue([tied]).observedCredit, 0.5);

  // 3-way tie at minDist=1: lens [10, 9, 10, 10], sum 39 -> d=[1, 3, 1, 1];
  // index 0 gets 1/3, index 1 (len 9) gets 0.
  const threeWay = makeQ({
    options: [optionOfLength(10), optionOfLength(9), optionOfLength(10), optionOfLength(10)],
    correctIndices: [0],
  });
  assert.ok(Math.abs(analyzeCentralLengthCue([threeWay]).observedCredit - 1 / 3) < 1e-12);
  assert.equal(analyzeCentralLengthCue([{ ...threeWay, correctIndices: [1] }]).observedCredit, 0);

  // Multi-select and non-4-option items are ineligible.
  const multi = makeQ({ isMultiSelect: true, correctIndices: [0], options: [optionOfLength(10), optionOfLength(9), optionOfLength(11), optionOfLength(6)] });
  assert.equal(analyzeCentralLengthCue([multi]).eligibleCount, 0);
});

test('hasCentralLengthCue: count/excess/z thresholds with defaults and overrides', () => {
  // 19 fully-central items: below minCount 20 -> false.
  const centralQ = makeQ({
    options: [optionOfLength(10), optionOfLength(9), optionOfLength(11), optionOfLength(6)],
    correctIndices: [1],
  });
  const nineteen = analyzeCentralLengthCue(
    Array.from({ length: 19 }, (_, i) => makeQ({ ...centralQ, id: `c${i}` }))
  );
  assert.equal(nineteen.eligibleCount, 19);
  assert.equal(hasCentralLengthCue(nineteen), false);

  // 20 fully-central items: rate 1.0, excess 75 pp, z ~ 7.75 -> true.
  const twenty = analyzeCentralLengthCue(
    Array.from({ length: 20 }, (_, i) => makeQ({ ...centralQ, id: `c${i}` }))
  );
  assert.equal(twenty.excessPct, 75);
  assert.ok(twenty.z >= 2.33);
  assert.equal(hasCentralLengthCue(twenty), true);

  // 20 zero-credit items: excess is negative -> false even with count OK.
  const plainQ = makeQ({ options: ['a', 'b', 'c', 'd'], correctIndices: [0] });
  // makeQ defaults: lens [1,1,1,1] -> central with 4-way ties (credit 0.25 each).
  const defaultCue = analyzeCentralLengthCue(
    Array.from({ length: 20 }, (_, i) => makeQ({ id: `d${i}` }))
  );
  assert.equal(defaultCue.observedRate, 0.25);
  assert.equal(defaultCue.excessPct, 0);
  assert.equal(defaultCue.z, 0);
  assert.equal(hasCentralLengthCue(defaultCue), false);

  // Overrides are honored (loose thresholds on the 19-item census).
  assert.equal(
    hasCentralLengthCue(nineteen, { minCount: 10, minExcessPct: 15, minZ: 2.33 }),
    true
  );
});

test('analyzePoolQuestions exposes shortKeyCount and centralLengthCue', () => {
  const pool = [
    // One short-key item: correct 9 vs distractor avg 18 (< 18/1.8 = 10).
    makeQ({ id: 'sk', options: [optionOfLength(9), optionOfLength(18), optionOfLength(18), optionOfLength(18)], correctIndices: [0] }),
    // One plain in-band item.
    makeQ({ id: 'ok', options: ['alpha', 'beta', 'gamma', 'delta'], correctIndices: [0] }),
    // A multi-select must never count as short.
    makeQ({ id: 'ms', isMultiSelect: true, correctIndices: [0, 1], options: [optionOfLength(2), optionOfLength(20), optionOfLength(20), optionOfLength(20)] }),
  ];
  const m = analyzePoolQuestions(pool);
  assert.equal(m.shortKeyCount, 1);
  assert.ok(m.centralLengthCue);
  // 2 single-select 4-option items are eligible for the cue census.
  assert.equal(m.centralLengthCue!.eligibleCount, 2);
  // Existing metrics are untouched by the addition.
  assert.equal(m.singleSelectCount, 2);
});

test('validate-pool: length advisories are informational unless length policy is strict', () => {
  const pool = JSON.stringify([
    {
      id: 'sk1',
      conceptId: 'csk',
      topic: 'tp',
      elo: 1000,
      isMultiSelect: false,
      question: 'Short-key item?',
      codeSnippet: null,
      options: ['x'.repeat(9), 'y'.repeat(18), 'y'.repeat(18), 'y'.repeat(18)],
      correctIndices: [0],
      explanation: 'Because.',
    },
    {
      id: 'ok1',
      conceptId: 'cok',
      topic: 'tp',
      elo: 1000,
      isMultiSelect: false,
      question: 'Plain item?',
      codeSnippet: null,
      options: ['alpha', 'beta', 'gamma', 'delta'],
      correctIndices: [0],
      explanation: 'Because.',
    },
  ]);
  const report = analyzePoolText(pool, 'nb21.json');
  assert.equal(report.errors.length, 0);
  assert.equal(report.shortKeyCount, 1);
  assert.equal(report.advisories.length, 1);
  assert.match(report.advisories[0]!, /short/i);

  // Default strict/pipeline modes do NOT fail on the advisory.
  assert.equal(hasStrictFailure(report), false);
  assert.equal(hasStrictFailure(report, { enforceDeckLengthGate: true }), false);
  // --length-policy=strict promotes it to a hard failure.
  assert.equal(hasStrictFailure(report, { enforceLengthPolicy: true }), true);
});

// ---------------------------------------------------------------------------
// IWF advisories: hasAllOrNoneOption / hasNegativeStem (deterministic, EN+FR)
// ---------------------------------------------------------------------------

import { hasAllOrNoneOption, hasNegativeStem } from '../src/utils/poolQuality';

test('hasAllOrNoneOption: EN positive tells (case-insensitive)', () => {
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['All of the above', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['all of the above', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['None of the above', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['Both a and d are correct', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['All of the preceding options', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['None of the preceding statements', 'a', 'b', 'c'], correctIndices: [1] })), true);
  // Standalone / option-referential "of these" tells still match:
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['none of these', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['All of these.', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['All of these options', 'a', 'b', 'c'], correctIndices: [1] })), true);
});

test('hasAllOrNoneOption: FR positive tells (accent/case variations)', () => {
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['Toutes les réponses ci-dessus', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['toute les reponses ci-dessus', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['Aucune des propositions', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['Toutes ci-dessus', 'a', 'b', 'c'], correctIndices: [1] })), true);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['Aucune réponse ci-dessus', 'a', 'b', 'c'], correctIndices: [1] })), true);
});

test('hasAllOrNoneOption: precision — normal technical options stay false', () => {
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['None', 'a', 'b', 'c'], correctIndices: [1] })), false);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['None of the elements are modified', 'a', 'b', 'c'], correctIndices: [1] })), false);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['All threads block on the mutex', 'a', 'b', 'c'], correctIndices: [1] })), false);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['None of the nodes are freed', 'a', 'b', 'c'], correctIndices: [1] })), false);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['Both pointers point to a[0]', 'a', 'b', 'c'], correctIndices: [1] })), false);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['All these threads deadlock', 'a', 'b', 'c'], correctIndices: [1] })), false);
  assert.equal(hasAllOrNoneOption(makeQ({ options: ['None of these values exceed 255', 'a', 'b', 'c'], correctIndices: [1] })), false);
});

test('hasNegativeStem: EN positive phrasings', () => {
  assert.equal(hasNegativeStem(makeQ({ question: 'Which of the following statements is NOT correct?' })), true);
  assert.equal(hasNegativeStem(makeQ({ question: 'Which option is false?' })), true);
  assert.equal(hasNegativeStem(makeQ({ question: 'Which of the following does not compile?' })), true);
  assert.equal(hasNegativeStem(makeQ({ question: 'All of the following are true EXCEPT:' })), true);
  assert.equal(hasNegativeStem(makeQ({ question: 'This pointer arithmetic is not a valid expression.' })), true);
});

test('hasNegativeStem: FR positive phrasings', () => {
  assert.equal(hasNegativeStem(makeQ({ question: 'Quelle affirmation est fausse ?' })), true);
  assert.equal(hasNegativeStem(makeQ({ question: "Laquelle de ces réponses n'est pas vraie ?" })), true);
  assert.equal(hasNegativeStem(makeQ({ question: "Cette fonction n'est pas valide ici." })), true);
  assert.equal(hasNegativeStem(makeQ({ question: 'Ce bloc ne permet pas de verrouiller le mutex.' })), true);
  assert.equal(hasNegativeStem(makeQ({ question: 'SAUF : que fait ce programme ?' })), true);
});

test('hasNegativeStem: precision — positive stems & inline code never fire', () => {
  assert.equal(hasNegativeStem(makeQ({ question: 'What exact line does this C17 program print?' })), false);
  assert.equal(hasNegativeStem(makeQ({ question: 'What does `NOT IN` return when the subquery contains `NULL`?' })), false);
  assert.equal(hasNegativeStem(makeQ({ question: 'Does `x != 0` evaluate to true when `x = 1`?' })), false);
  assert.equal(hasNegativeStem(makeQ({ question: 'Que renvoie `a is not None` en Python ?' })), false);
  assert.equal(hasNegativeStem(makeQ({ question: 'Which command lists branches?' })), false);
});

test('analyzePoolQuestions populates allOrNoneOptionCount and negativeStemCount', () => {
  const pool = [
    makeQ({ id: 'q-aon', options: ['All of the above', 'a', 'b', 'c'], correctIndices: [1] }),
    makeQ({ id: 'q-neg', question: 'Which statement is false?' }),
    makeQ({ id: 'q-clean', question: 'What does this print?', options: ['x', 'y', 'z', 'w'], correctIndices: [0] }),
  ];
  const m = analyzePoolQuestions(pool);
  assert.equal(m.allOrNoneOptionCount, 1);
  assert.equal(m.negativeStemCount, 1);
});

test('validate-pool: IWF advisories are [INFO] and never fail hasStrictFailure', () => {
  const pool = JSON.stringify([
    {
      id: 'iwf-1',
      conceptId: 'ciwf',
      topic: 'tp',
      elo: 1000,
      isMultiSelect: false,
      question: 'What does this print?',
      codeSnippet: null,
      options: ['All of the above', 'alpha', 'beta', 'gamma'],
      correctIndices: [1],
      explanation: 'Because.',
    },
    {
      id: 'iwf-2',
      conceptId: 'ciwf2',
      topic: 'tp',
      elo: 1000,
      isMultiSelect: false,
      question: 'Which statement is false?',
      codeSnippet: null,
      options: ['alpha', 'beta', 'gamma', 'delta'],
      correctIndices: [0],
      explanation: 'Because.',
    },
  ]);
  const report = analyzePoolText(pool, 'iwf.json');
  assert.equal(report.errors.length, 0);
  assert.equal(report.allOrNoneOptionCount, 1);
  assert.equal(report.negativeStemCount, 1);
  assert.equal(report.advisories.length, 2);
  assert.match(report.advisories[0]!, /all\/none of the above/i);
  assert.match(report.advisories[1]!, /negatively-phrased stems/i);

  // CRITICAL: IWF counts must NEVER fail the strict gate, under any flags.
  assert.equal(hasStrictFailure(report), false);
  assert.equal(hasStrictFailure(report, { enforceDeckLengthGate: true }), false);
  assert.equal(hasStrictFailure(report, { enforceLengthPolicy: true }), false);
  assert.equal(
    hasStrictFailure(report, { enforceDeckLengthGate: true, enforceLengthPolicy: true }),
    false
  );
});
