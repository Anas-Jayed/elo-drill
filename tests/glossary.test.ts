import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuestionsJson } from '../src/engine/poolParser';
import {
  MAX_GLOSSARY_TERMS,
  normalizeGlossary,
  splitTextWithGlossary,
} from '../src/utils/glossary';

test('normalizeGlossary trims entries, skips invalid values, and enforces term cap', () => {
  assert.equal(normalizeGlossary(null), null);
  assert.equal(normalizeGlossary([]), null);
  assert.equal(normalizeGlossary({ '': 'empty', ok: '   ' }), null);

  const norm = normalizeGlossary({
    ' ENS0 ': 'Spécification algébrique des ensembles bornés',
    MVCC: 'Multi-Version   Concurrency Control',
    badNum: 42,
  });
  assert.deepEqual(norm, {
    ENS0: 'Spécification algébrique des ensembles bornés',
    MVCC: 'Multi-Version Concurrency Control',
  });

  // Cap at MAX_GLOSSARY_TERMS
  const huge: Record<string, string> = {};
  for (let i = 0; i < MAX_GLOSSARY_TERMS + 10; i++) {
    huge[`T${i}`] = `Def ${i}`;
  }
  const capped = normalizeGlossary(huge);
  assert.ok(capped);
  assert.equal(Object.keys(capped).length, MAX_GLOSSARY_TERMS);
});

test('splitTextWithGlossary matches whole-word terms longest-first without substring hijacking', () => {
  const glossary = {
    'LEFT JOIN': 'Jointure externe gauche conservant les lignes sans correspondance',
    JOIN: 'Opération de jointure relationnelle',
    ENS0: 'Type abstrait ensemble borné',
    C: 'Langage C',
  };

  const segs = splitTextWithGlossary(
    'Un LEFT JOIN sur ENS0 évite le piège de Code en C.',
    glossary
  );

  const terms = segs.filter((s) => s.type === 'term').map((s) => s.term);
  assert.deepEqual(terms, ['LEFT JOIN', 'ENS0', 'C']);

  // Verify "Code" was NOT split by glossary term "C"
  const rejoined = segs.map((s) => s.value).join('');
  assert.equal(rejoined, 'Un LEFT JOIN sur ENS0 évite le piège de Code en C.');
});

test('splitTextWithGlossary safely escapes regex metacharacters like O(n log n)', () => {
  const glossary = {
    'O(n log n)': 'Complexité quasi-linéaire',
    'i?': 'Insertion partielle avec erreur',
  };
  const segs = splitTextWithGlossary('Le tri fusion coûte O(n log n) et utilise i?(e, x).', glossary);
  const terms = segs.filter((s) => s.type === 'term').map((s) => s.term);
  assert.deepEqual(terms, ['O(n log n)', 'i?']);
});

test('parseQuestionsJson preserves valid glossary maps and ignores malformed ones', () => {
  const payload = JSON.stringify([
    {
      id: 'g1',
      conceptId: 'gc1',
      topic: 'SQL',
      elo: 1100,
      question: 'Que garantit ACID ?',
      options: ['Atomicité', 'Latence', 'Cache', 'DNS'],
      correctIndices: [0],
      explanation: 'ACID garantit Atomicité, Cohérence, Isolation, Durabilité.',
      glossary: { ACID: 'Atomicité, Cohérence, Isolation, Durabilité', bad: 123 },
    },
  ]);
  const parsed = parseQuestionsJson(payload);
  assert.equal(parsed.questions.length, 1);
  assert.deepEqual(parsed.questions[0].glossary, {
    ACID: 'Atomicité, Cohérence, Isolation, Durabilité',
  });
});
