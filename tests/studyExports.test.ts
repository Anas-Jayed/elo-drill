import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInitialProgress } from '../src/engine/eloEngine';
import { emptyMistakeStore, questionKey, recordAnswer } from '../src/engine/mistakeNotebook';
import type { PoolQuestion } from '../src/types/quiz';
import {
  buildAnkiTsv,
  buildPrintableCheatSheetHtml,
  escapeHtml,
  sanitizeAnkiTag,
  selectWeakQuestionsForExport,
} from '../src/utils/studyExports';

const SAMPLE_POOL: PoolQuestion[] = [
  {
    id: 'q1',
    conceptId: 'c1',
    topic: 'Pointeurs & Mémoire',
    elo: 980,
    question: 'Que vaut *p après `p = &x` ?\nSur 2 lignes\tavec tab',
    codeSnippet: 'int x = 42;\nint *p = &x;',
    options: ['42', '0', 'Adresse de x', 'Undefined'],
    correctIndices: [0],
    isMultiSelect: false,
    explanation: 'p pointe vers x, donc *p < 100 & vaut 42.',
    hint: 'Déréférencement simple',
  },
  {
    id: 'q2',
    conceptId: 'c2',
    topic: 'SQL & Jointures',
    elo: 1320,
    question: 'Quelles clauses filtrent <script>alert(1)</script> ?',
    codeSnippet: null,
    options: ['WHERE', 'HAVING', 'ORDER BY', 'LIMIT'],
    correctIndices: [0, 1],
    isMultiSelect: true,
    explanation: 'WHERE filtre avant agrégation, HAVING filtre après GROUP BY.',
  },
];

test('sanitizeAnkiTag strips accents, spaces, and punctuation', () => {
  assert.equal(sanitizeAnkiTag('Pointeurs & Mémoire C'), 'pointeurs-memoire-c');
  assert.equal(sanitizeAnkiTag('  '), 'general');
  assert.equal(sanitizeAnkiTag('tier::hard'), 'tier::hard');
});

test('buildAnkiTsv emits valid single-line 3-column TSV with escaped HTML and headers', () => {
  const q1Key = questionKey(
    SAMPLE_POOL[0].question,
    SAMPLE_POOL[0].options,
    SAMPLE_POOL[0].codeSnippet ?? undefined
  );
  const tsv = buildAnkiTsv(SAMPLE_POOL, {
    lang: 'fr',
    includeHint: true,
    mistakeKeys: new Set([q1Key]),
    extraTags: ['Unistra L2'],
  });

  const lines = tsv.trimEnd().split('\n');
  assert.equal(lines[0], '#separator:tab');
  assert.equal(lines[1], '#html:true');
  assert.equal(lines[2], '#tags column:3');
  assert.equal(lines.length, 5);

  const dataLines = lines.slice(3);
  for (const line of dataLines) {
    const cols = line.split('\t');
    assert.equal(cols.length, 3, 'every Anki TSV note must have exactly 3 tab-separated columns');
    assert.ok(!cols[0].includes('\n') && !cols[1].includes('\n'));
  }

  // Row 1: single-choice with code snippet, hint, escaped `&` and `<`, mistake tag
  const [front1, back1, tags1] = dataLines[0].split('\t');
  assert.match(front1, /<pre><code>int x = 42;<br>int \*p = &amp;x;<\/code><\/pre>/);
  assert.match(front1, /Indice: Déréférencement simple/);
  assert.match(back1, /&lt; 100 &amp; vaut 42/);
  assert.match(tags1, /\belo-drill\b/);
  assert.match(tags1, /\btopic::pointeurs-memoire\b/);
  assert.match(tags1, /\btier::easy\b/);
  assert.match(tags1, /\bmistake\b/);
  assert.match(tags1, /\bunistra-l2\b/);

  // Row 2: multi-select renders <ul> and escapes XSS payload
  const [front2, back2, tags2] = dataLines[1].split('\t');
  assert.ok(!front2.includes('<script>'));
  assert.match(front2, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(back2, /<ul><li>WHERE<\/li><li>HAVING<\/li><\/ul>/);
  assert.match(tags2, /\btier::hard\b/);
});

test('selectWeakQuestionsForExport prioritizes unresolved mistakes and falls back to all when none weak', () => {
  const progress = createInitialProgress(['Pointeurs & Mémoire', 'SQL & Jointures']);
  const emptyStore = emptyMistakeStore();

  const fallback = selectWeakQuestionsForExport(SAMPLE_POOL, progress, emptyStore);
  assert.equal(fallback.mode, 'all');
  assert.equal(fallback.questions.length, 2);

  const q2Key = questionKey(
    SAMPLE_POOL[1].question,
    SAMPLE_POOL[1].options,
    SAMPLE_POOL[1].codeSnippet ?? undefined
  );
  const storeWithMistake = recordAnswer(emptyStore, {
    questionKey: q2Key,
    conceptId: 'c2',
    topic: 'SQL & Jointures',
    questionText: SAMPLE_POOL[1].question,
    selectedOptions: ['ORDER BY'],
    isCorrect: false,
    atMs: 1_700_000_000_000,
  });

  const targeted = selectWeakQuestionsForExport(SAMPLE_POOL, progress, storeWithMistake);
  assert.equal(targeted.mode, 'weak');
  assert.equal(targeted.questions.length, 1);
  assert.equal(targeted.questions[0].id, 'q2');
  assert.ok(targeted.mistakeKeys.has(q2Key));
});

test('buildPrintableCheatSheetHtml strictly escapes all dynamic content and renders chapter notes', () => {
  const progress = createInitialProgress(['Pointeurs & Mémoire', 'SQL & Jointures']);
  const html = buildPrintableCheatSheetHtml({
    pool: SAMPLE_POOL,
    progress,
    lang: 'en',
    title: 'Systems <img src=x onerror=alert(1)>',
    chapterNotes: {
      'SQL & Jointures': ['Always check NULLs with `IS NULL` <not = NULL>.'],
    },
    generatedAt: new Date('2026-12-25T10:00:00Z'),
  });

  assert.match(html, /^<!doctype html>/i);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<img src=x'));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /60-Second Chapter Recaps/);
  assert.match(html, /&lt;not = NULL&gt;/);
  assert.equal(escapeHtml(`"a" & 'b'`), '&quot;a&quot; &amp; &#39;b&#39;');
});
