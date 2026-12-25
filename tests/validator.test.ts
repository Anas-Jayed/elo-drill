import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzePoolText,
  checkIndexMetadata,
  formatNormalizedPoolForExport,
  formatReport,
  hasStrictFailure,
  normalizeQuestionForExport,
} from '../scripts/validate-pool';

const VALID_POOL = JSON.stringify([
  {
    id: 'git-1a',
    conceptId: 'git-tree',
    topic: 'Git',
    elo: 1000,
    isMultiSelect: false,
    question: 'Which object stores filenames and modes in Git?',
    codeSnippet: null,
    options: ['blob', 'tree', 'commit', 'tag'],
    correctIndices: [1],
    explanation: 'Tree objects map filenames and permissions to blob/tree hashes.',
    hint: 'Think about directory structure vs raw file bytes.',
    optionExplanations: [
      'Blobs store file content only.',
      'Correct: trees store directory entries.',
      'Commits point to a root tree.',
      'Tags point to commits or objects.',
    ],
  },
  {
    id: 'git-1b',
    conceptId: 'git-tree',
    topic: 'Git',
    elo: 1350,
    isMultiSelect: true,
    question: 'Which statements about Git objects are true?',
    codeSnippet: 'git cat-file -t HEAD^{tree}',
    options: [
      'A tree maps names to hashes',
      'A blob omits filenames',
      'Commits duplicate unchanged blobs',
      'Two identical files share one blob',
    ],
    correctIndices: [0, 1, 3],
    explanation: 'Git deduplicates identical blobs and stores filenames in tree objects.',
  },
]);

test('analyzePoolText computes concept twins, ELO distribution, and field coverage', () => {
  const report = analyzePoolText(VALID_POOL, 'sample.json');
  assert.equal(report.validCount, 2);
  assert.equal(report.errors.length, 0);
  assert.equal(report.duplicateIds.length, 0);
  assert.equal(report.conceptCount, 1);
  assert.equal(report.pairedConceptCount, 1);
  assert.equal(report.twinCoveragePct, 100);
  assert.equal(report.multiSelectCount, 1);
  assert.equal(report.elo.min, 1000);
  assert.equal(report.elo.max, 1350);
  assert.equal(report.elo.easyCount, 1);
  assert.equal(report.elo.hardCount, 1);
  assert.equal(report.richness.withHint, 1);
  assert.equal(report.richness.withOptionExplanations, 1);
  assert.equal(report.richness.withCodeSnippet, 1);
  assert.equal(hasStrictFailure(report), false);
  assert.match(formatReport(report), /Status\s+:\s+PASS/);
});

test('analyzePoolText flags duplicate IDs under strict mode', () => {
  const dup = JSON.stringify([
    {
      id: 'dup-1',
      conceptId: 'c1',
      topic: 'C',
      elo: 1100,
      question: 'Q1?',
      options: ['a', 'b', 'c', 'd'],
      correctIndices: [0],
      explanation: 'E1',
    },
    {
      id: 'dup-1',
      conceptId: 'c1',
      topic: 'C',
      elo: 1150,
      question: 'Q2?',
      options: ['a', 'b', 'c', 'd'],
      correctIndices: [1],
      explanation: 'E2',
    },
  ]);

  const report = analyzePoolText(dup, 'dup.json');
  assert.deepEqual(report.duplicateIds, ['dup-1']);
  assert.equal(hasStrictFailure(report), true);
  assert.ok(report.warnings.some((w) => w.includes('Duplicate IDs')));
});

test('analyzePoolText detects and repairs invalid LLM backslash escapes', () => {
  const messyLlmJson = `[
    {
      "id": "regex-1",
      "conceptId": "regex-digits",
      "topic": "Shell",
      "elo": 1200,
      "question": "What does grep -E '\\d+' match?",
      "options": ["Digits", "Spaces", "Tabs", "Newlines"],
      "correctIndices": [0],
      "explanation": "In PCRE, \\d matches digits."
    }
  ]`;

  const report = analyzePoolText(messyLlmJson, 'messy.json');
  assert.equal(report.validCount, 1);
  assert.equal(report.repairedEscapes, true);
  assert.equal(report.errors.length, 0);
  assert.ok(report.warnings.some((w) => w.includes('--fix')));
});

test('checkIndexMetadata catches mismatched counts and leading slashes', () => {
  const report = analyzePoolText(VALID_POOL, 'sample.json');
  assert.deepEqual(
    checkIndexMetadata(
      { id: 'ok', name: 'Sample', file: 'community/sample.json', questionCount: 2, eloMin: 1000, eloMax: 1350 },
      report
    ),
    []
  );

  const badIssues = checkIndexMetadata(
    { id: 'bad', name: 'Bad', file: '/community/sample.json', questionCount: 99, eloMin: 800, eloMax: 1350 },
    report
  );
  assert.equal(badIssues.length, 3);
});

test('analyzePoolText rejects 4-of-4 correct as a strict error', () => {
  const allFour = JSON.stringify([
    {
      id: 'all4-1',
      conceptId: 'c-all4',
      topic: 'Basics',
      elo: 1100,
      isMultiSelect: true,
      question: 'Which statements are true?',
      options: ['A', 'B', 'C', 'D'],
      correctIndices: [0, 1, 2, 3],
      explanation: 'All four.',
    },
  ]);

  const report = analyzePoolText(allFour, 'all4.json');
  assert.equal(report.validCount, 0);
  assert.ok(report.errors.some((e) => e.includes('cannot mark all 4 options as correct')));
  assert.equal(hasStrictFailure(report), true);
});

test('analyzePoolText warns on single-index multi-select, raw Markdown/LaTeX, and prefixed bullets', () => {
  const noisy = JSON.stringify({
    category: 'Algorithms',
    chapterNotes: {
      Complexity: ['- Note with dash prefix', 'Complexity is **quadratic** ($n^2$).'],
    },
    questions: [
      {
        id: 'warn-1',
        conceptId: 'c-warn',
        topic: 'Complexity',
        elo: 1150,
        isMultiSelect: true,
        question: 'What is the runtime when using `arr` with $x^2$ steps?',
        options: ['**O(n)**', 'O(log n)', 'O(n²)', 'O(1)'],
        correctIndices: [0],
        explanation: 'Uses `\\frac{1}{2}`? No, plain text only.',
      },
      {
        id: 'shell-ok',
        conceptId: 'c-shell',
        topic: 'Complexity',
        elo: 1100,
        isMultiSelect: false,
        question: 'What does `$HOME` expand to compared to $PATH?',
        options: ['Home dir', 'Binary path', 'Temp dir', 'Working dir'],
        correctIndices: [0],
        explanation:
          'Shell variable $HOME points to the user directory. $^ lists all dependencies while $@ is the target and $(wildcard src/*.c) matches files.',
      },
    ],
  });

  const report = analyzePoolText(noisy, 'noisy.json');
  assert.equal(report.validCount, 2);
  assert.equal(report.errors.length, 0);
  assert.ok(
    report.warnings.some((w) => w.includes('isMultiSelect=true with only 1 correct index')),
    `Expected single-index multi-select warning, got: ${report.warnings.join(' | ')}`
  );
  assert.ok(
    report.warnings.some((w) => w.startsWith('2 item(s)/note(s) contain raw Markdown bold')),
    `Expected exactly 2 raw markup hits (warn-1 + chapterNotes, not shell-ok), got: ${report.warnings.join(' | ')}`
  );
  assert.ok(
    report.warnings.some((w) => w.includes('chapterNotes bullet(s) start with')),
    `Expected prefixed bullet warning, got: ${report.warnings.join(' | ')}`
  );
  // B-02: raw markup and single-index multi-select now fail --strict
  assert.equal(report.rawMarkupCount, 2);
  assert.equal(report.singleIndexMultiSelectCount, 1);
  assert.equal(hasStrictFailure(report), true);
});

test('B-02: normalizeQuestionForExport & formatNormalizedPoolForExport preserve glossary and wrapper', () => {
  const wrapped = JSON.stringify({
    category: 'Databases',
    chapterNotes: {
      SQL: ['JOIN combines rows from two tables.'],
    },
    questions: [
      {
        id: 'sql-1a',
        conceptId: 'sql-join',
        topic: 'SQL',
        elo: 1150,
        isMultiSelect: false,
        question: 'Which clause filters groups after aggregation?',
        codeSnippet: null,
        options: ['WHERE', 'HAVING', 'ORDER BY', 'GROUP BY'],
        correctIndices: [1],
        explanation: 'HAVING filters aggregated groups.',
        estimatedTimeSec: 25,
        glossary: { HAVING: 'Post-aggregation group filter clause' },
      },
    ],
  });

  const report = analyzePoolText(wrapped, 'wrapped.json');
  assert.equal(report.isWrappedObject, true);
  assert.equal(report.category, 'Databases');
  assert.deepEqual(report.chapterNotes, { SQL: ['JOIN combines rows from two tables.'] });
  assert.equal(hasStrictFailure(report), false);

  const normalizedQ = normalizeQuestionForExport(report.questions[0]);
  assert.deepEqual(normalizedQ.glossary, { HAVING: 'Post-aggregation group filter clause' });
  assert.equal(normalizedQ.estimatedTimeSec, 25);

  const exportedWrapped = JSON.parse(formatNormalizedPoolForExport(report));
  assert.equal(exportedWrapped.category, 'Databases');
  assert.deepEqual(exportedWrapped.chapterNotes, { SQL: ['JOIN combines rows from two tables.'] });
  assert.equal(exportedWrapped.questions.length, 1);
  assert.deepEqual(exportedWrapped.questions[0].glossary, {
    HAVING: 'Post-aggregation group filter clause',
  });

  // Bare array input stays a bare array on --fix export
  const bareReport = analyzePoolText(VALID_POOL, 'bare.json');
  assert.equal(bareReport.isWrappedObject, false);
  const exportedBare = JSON.parse(formatNormalizedPoolForExport(bareReport));
  assert.equal(Array.isArray(exportedBare), true);
  assert.equal(exportedBare.length, 2);
});

test('B-02: raw markup in glossary values and cross-topic conceptId drift fail --strict', () => {
  const withRawGlossary = JSON.stringify([
    {
      id: 'g-1',
      conceptId: 'c-g',
      topic: 'OS',
      elo: 1150,
      isMultiSelect: false,
      question: 'What does MMU stand for?',
      codeSnippet: null,
      options: ['Memory Management Unit', 'Main Math Unit', 'Master Map Unit', 'Micro Mode Unit'],
      correctIndices: [0],
      explanation: 'The MMU translates virtual addresses.',
      glossary: { MMU: '**Memory** Management Unit ($2^{32}$)' },
    },
  ]);
  const glossReport = analyzePoolText(withRawGlossary, 'gloss.json');
  assert.equal(glossReport.rawMarkupCount, 1);
  assert.equal(hasStrictFailure(glossReport), true);

  const withCrossTopic = JSON.stringify([
    {
      id: 'ct-1',
      conceptId: 'shared-concept',
      topic: 'Topic A',
      elo: 1100,
      isMultiSelect: false,
      question: 'Question one?',
      codeSnippet: null,
      options: ['one', 'two', 'three', 'four'],
      correctIndices: [0],
      explanation: 'Explanation one.',
    },
    {
      id: 'ct-2',
      conceptId: 'shared-concept',
      topic: 'Topic B',
      elo: 1200,
      isMultiSelect: false,
      question: 'Question two?',
      codeSnippet: null,
      options: ['one', 'two', 'three', 'four'],
      correctIndices: [1],
      explanation: 'Explanation two.',
    },
  ]);
  const ctReport = analyzePoolText(withCrossTopic, 'cross.json');
  assert.deepEqual(ctReport.crossTopicConcepts, ['shared-concept']);
  assert.equal(hasStrictFailure(ctReport), true);
});

test('B-02: deck-level <=35% strictly-longest gate ignores equal-length ties and gates --pipeline', () => {
  // 10 items: 4 strictly longest (40% > 35%) + 6 equal-length ties (NOT counted)
  const biasedDeck = JSON.stringify(
    Array.from({ length: 10 }, (_, i) => ({
      id: `len-${i}`,
      conceptId: `c-${Math.floor(i / 2)}`,
      topic: 'C',
      elo: 1150,
      isMultiSelect: false,
      question: `Question ${i}?`,
      codeSnippet: null,
      options: i < 4 ? ['10 20 30 4000', '10 20', '10 30', '10 40'] : ['10 20', '10 30', '10 40', '10 50'],
      correctIndices: [0],
      explanation: 'Exact trace.',
    }))
  );
  const biasedReport = analyzePoolText(biasedDeck, 'biased.json');
  assert.equal(biasedReport.singleSelectCount, 10);
  assert.equal(biasedReport.strictlyLongestKeyCount, 4);
  assert.equal(biasedReport.strictlyLongestKeyPct, 40);
  assert.ok(biasedReport.warnings.some((w) => w.includes('strictly longest')));
  assert.equal(hasStrictFailure(biasedReport), false);
  assert.equal(hasStrictFailure(biasedReport, { enforceDeckLengthGate: true }), true);

  // 10 items where ALL 4 options have equal length -> 0% strictly longest -> passes --pipeline
  const equalDeck = JSON.stringify(
    Array.from({ length: 10 }, (_, i) => ({
      id: `eq-${i}`,
      conceptId: `c-${Math.floor(i / 2)}`,
      topic: 'C',
      elo: 1150,
      isMultiSelect: false,
      question: `Output ${i}?`,
      codeSnippet: null,
      options: ['10 21 30 21', '10 21 30 20', '20 21 30 21', '10 30 40 20'],
      correctIndices: [0],
      explanation: 'Exact trace.',
    }))
  );
  const equalReport = analyzePoolText(equalDeck, 'equal.json');
  assert.equal(equalReport.strictlyLongestKeyCount, 0);
  assert.equal(equalReport.strictlyLongestKeyPct, 0);
  assert.equal(hasStrictFailure(equalReport, { enforceDeckLengthGate: true }), false);
});
