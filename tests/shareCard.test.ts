import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExamReadinessPrediction } from '../src/engine/psychometrics';
import type { ChapterOverview } from '../src/types/quiz';
import {
  buildAbilityCardSvg,
  buildAbilityShareText,
  escapeXml,
} from '../src/utils/shareCard';

const SAMPLE_EXAM_OK: ExamReadinessPrediction = {
  expectedGrade20: 14.6,
  median20: 14.7,
  std20: 1.25,
  rangeLow20: 12.1,
  rangeHigh20: 17.0,
  ci95Low20: 12.1,
  ci95High20: 17.0,
  passProb: 0.94,
  estimatedScorePct: 73,
  knowledgeIndexPct: 68,
  meanProb: 0.73,
  coveredRatio: 0.75,
  examLength: 16,
  isShortened: true,
  topicQuotas: { 'Complexité & Récurrences': 8, 'Arbres <BST> & Tas': 8 },
  pmf: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.06, 0.2, 0.34, 0.24, 0.12, 0.03, 0.01],
  evidenceQuality: 'moderate',
  insufficientRetentionData: false,
  answeredInPool: 24,
  seenConcepts: 12,
  totalConcepts: 16,
};

const SAMPLE_EXAM_INSUFFICIENT: ExamReadinessPrediction = {
  ...SAMPLE_EXAM_OK,
  expectedGrade20: 10.2,
  seenConcepts: 1,
  evidenceQuality: 'insufficient',
  insufficientRetentionData: true,
};

const SAMPLE_CHAPTERS: ChapterOverview[] = [
  {
    topic: 'Complexité & Récurrences',
    elo: 1320,
    masteryPct: 82,
    tier: 'mastered',
    totalQuestions: 8,
    seenQuestions: 6,
    totalConcepts: 4,
    seenConcepts: 4,
    masteredConcepts: 3,
    reviewConcepts: 0,
    dueConceptCount: 0,
    avgRetrievability: 0.94,
    minRetrievability: 0.9,
    needsStabilization: false,
  },
  {
    topic: 'Arbres <BST> & Tas',
    elo: 1090,
    masteryPct: 48,
    tier: 'learning',
    totalQuestions: 8,
    seenQuestions: 3,
    totalConcepts: 4,
    seenConcepts: 2,
    masteredConcepts: 1,
    reviewConcepts: 1,
    dueConceptCount: 1,
    avgRetrievability: 0.72,
    minRetrievability: 0.62,
    needsStabilization: true,
  },
  {
    topic: 'Hachage (Nouveau)',
    elo: 1200,
    masteryPct: 38,
    tier: 'new',
    totalQuestions: 8,
    seenQuestions: 0,
    totalConcepts: 4,
    seenConcepts: 0,
    masteredConcepts: 0,
    reviewConcepts: 0,
    dueConceptCount: 0,
    avgRetrievability: 1,
    minRetrievability: 1,
    needsStabilization: false,
  },
];

test('buildAbilityShareText formats estimated 3PL-IRT /20 grade and highlights (FR & EN)', () => {
  const fr = buildAbilityShareText({
    poolTitle: 'Algorithmique L2',
    examNow: SAMPLE_EXAM_OK,
    chapters: SAMPLE_CHAPTERS,
    totalAnswered: 24,
    lang: 'fr',
    shareUrl: 'https://jayed.is-a.dev/elo-drill/?pool=unistra-l2-algo-structures-fr',
  });
  assert.match(fr, /14\.6\/20 \[12\.1–17\.0\]/);
  assert.match(fr, /94%/);
  assert.match(fr, /Point fort : Complexité & Récurrences \(82%\)/);
  assert.match(fr, /À renforcer : Arbres <BST> & Tas \(48%\)/);
  assert.match(fr, /\?pool=unistra-l2-algo-structures-fr/);

  const en = buildAbilityShareText({
    poolTitle: 'Algorithms L2',
    examNow: SAMPLE_EXAM_INSUFFICIENT,
    chapters: SAMPLE_CHAPTERS,
    totalAnswered: 2,
    lang: 'en',
  });
  assert.match(en, /gathering evidence/i);
  assert.ok(!en.includes('10.2/20'), 'must NOT leak numeric grade when evidence is insufficient');
});

test('buildAbilityCardSvg produces strictly XML-escaped SVG with estimated /20 and hides unseen bars', () => {
  const svg = buildAbilityCardSvg({
    poolTitle: 'Algo <L2> & "SQL"',
    examNow: SAMPLE_EXAM_OK,
    chapters: SAMPLE_CHAPTERS,
    totalAnswered: 24,
    lang: 'fr',
    generatedAt: new Date('2026-12-25T10:00:00Z'),
  });

  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /14\.6/);
  assert.match(svg, /Algo &lt;L2&gt; &amp; &quot;SQL&quot;/);
  assert.match(svg, /Arbres &lt;BST&gt; &amp; Tas/);
  assert.ok(!svg.includes('<BST>'));
  // Unseen chapter displays em-dash instead of 38%
  assert.match(svg, />—<\/text>/);
  assert.equal(escapeXml(`<a & "b" 'c'>`), '&lt;a &amp; &quot;b&quot; &apos;c&apos;&gt;');
});

test('buildAbilityCardSvg gracefully displays em-dash when evidence is insufficient', () => {
  const svg = buildAbilityCardSvg({
    poolTitle: 'Fresh Deck',
    examNow: SAMPLE_EXAM_INSUFFICIENT,
    chapters: SAMPLE_CHAPTERS,
    totalAnswered: 1,
    lang: 'en',
  });
  assert.match(svg, /Insufficient evidence/);
  assert.ok(!svg.includes('10.2'));
});
