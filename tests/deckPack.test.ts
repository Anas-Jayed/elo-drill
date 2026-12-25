/**
 * Unit tests for DeckPack v1, shareable:false (B-03), per-question provenance,
 * cross-deck collision scoping, and verified-claim ignoring (Opus Round 4).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildDeckPackV1,
  buildQuestionProvenanceMap,
  checkDeckFeatureGate,
  DECKPACK_FORMAT,
  DECKPACK_FORMAT_VERSION,
  isDeckPrivate,
  isDeckPublishable,
  isValidDeckUuid,
  mergeQuestionPoolsWithProvenance,
} from '../src/engine/deckPack';
import { parseQuestionsJson } from '../src/engine/poolParser';
import type { PoolQuestion } from '../src/types/quiz';

const SAMPLE_Q: PoolQuestion = {
  id: 'ptr-01a',
  conceptId: 'c-pointers',
  topic: 'C Pointers',
  elo: 1200,
  isMultiSelect: false,
  question: 'What does `*p++` evaluate to?',
  codeSnippet: null,
  options: ['Value at `p`, then increments `p`', 'Increments `*p`', 'Address of `p`', 'Undefined'],
  correctIndices: [0],
  explanation: 'Postfix `++` has higher precedence than unary `*`.',
};

const SAMPLE_Q_TWIN: PoolQuestion = {
  ...SAMPLE_Q,
  id: 'ptr-01b',
  question: 'Which expression advances the pointer rather than the pointee?',
};

test('Strict 3-step import order: (1) bare array -> legacy, (2) format present -> strict DeckPack v1 (NEVER falls back), (3) object w/ questions -> legacy', () => {
  // (1) Bare array -> legacy
  const bare = parseQuestionsJson(JSON.stringify([SAMPLE_Q]));
  assert.equal(bare.errors.length, 0);
  assert.equal(bare.questions.length, 1);
  assert.equal(bare.deckPackMeta?.sourceKind, 'legacy-array');
  assert.equal(bare.deckPackMeta?.origin, 'unknown');
  assert.equal(bare.deckPackMeta?.shareable, false);
  assert.equal(bare.deckPackMeta?.license, null);
  assert.equal(isValidDeckUuid(bare.deckPackMeta?.deckId), true);

  // (2a) `format` present with unknown format -> HARD REFUSE (no fallback to legacy!)
  const badFormat = parseQuestionsJson(
    JSON.stringify({
      format: 'other-app/quiz',
      formatVersion: 1,
      questions: [SAMPLE_Q],
    })
  );
  assert.equal(badFormat.questions.length, 0);
  assert.ok(badFormat.errors.length > 0);
  assert.match(badFormat.errors[0], /Unsupported deck format/);

  // (2b) `format` present with unsupported formatVersion -> HARD REFUSE (no fallback!)
  const badVersion = parseQuestionsJson(
    JSON.stringify({
      format: DECKPACK_FORMAT,
      formatVersion: 2,
      questions: [SAMPLE_Q],
    })
  );
  assert.equal(badVersion.questions.length, 0);
  assert.ok(badVersion.errors.length > 0);
  assert.match(badVersion.errors[0], /Unsupported DeckPack formatVersion/);

  // (2c) `format` present with unknown feature in `requires` -> HARD REFUSE (no fallback!)
  const badRequires = parseQuestionsJson(
    JSON.stringify({
      format: DECKPACK_FORMAT,
      formatVersion: DECKPACK_FORMAT_VERSION,
      requires: ['glossary', 'interactive-3d-mesh'],
      questions: [SAMPLE_Q],
    })
  );
  assert.equal(badRequires.questions.length, 0);
  assert.ok(badRequires.errors.length > 0);
  assert.match(badRequires.errors[0], /interactive-3d-mesh/);

  // (2d) Valid DeckPack v1 with known `requires` and `ext`
  const validPack = parseQuestionsJson(
    JSON.stringify({
      format: DECKPACK_FORMAT,
      formatVersion: 1,
      deckId: '11111111-2222-4333-8444-555555555555',
      revision: 3,
      title: 'C Systems Exam Prep',
      languages: ['en', 'fr'],
      shareable: true,
      license: 'CC-BY-4.0',
      attribution: [
        { name: 'Anas', url: 'https://example.org/deck', changes: 'Initial release' },
        { name: 'Evil', url: 'javascript:alert(1)' },
      ],
      origin: 'manual',
      requires: ['glossary'],
      ext: { universityCode: 'UNISTRA-L2', customList: [1, 2, 3], verified: true },
      extraTopUnknown: { nested: 'preserved' },
      verified: true,
      category: 'Systems',
      questions: [{ ...SAMPLE_Q, verified: true }],
    })
  );
  assert.equal(validPack.errors.length, 0);
  assert.equal(validPack.questions.length, 1);
  assert.equal(validPack.deckPackMeta?.sourceKind, 'deckpack-v1');
  assert.equal(validPack.deckPackMeta?.deckId, '11111111-2222-4333-8444-555555555555');
  assert.equal(validPack.deckPackMeta?.revision, 3);
  assert.equal(validPack.deckPackMeta?.shareable, true);
  assert.equal(validPack.deckPackMeta?.license, 'CC-BY-4.0');
  // Attribution javascript: URL stripped
  assert.equal(validPack.deckPackMeta?.attribution[0].url, 'https://example.org/deck');
  assert.equal(validPack.deckPackMeta?.attribution[1].url, undefined);
  // Unknown `ext` preserved, untrusted `verified` stripped everywhere!
  assert.equal(validPack.deckPackMeta?.ext.universityCode, 'UNISTRA-L2');
  assert.deepEqual(validPack.deckPackMeta?.ext.extraTopUnknown, { nested: 'preserved' });
  assert.equal('verified' in (validPack.deckPackMeta?.ext ?? {}), false);
  assert.equal('verified' in (validPack.questions[0] as unknown as Record<string, unknown>), false);

  // Round-trip re-export preserves `ext` and omits `verified`
  const reexported = buildDeckPackV1({
    questions: validPack.questions,
    title: validPack.deckPackMeta?.title ?? 'Deck',
    meta: validPack.deckPackMeta,
    category: validPack.category,
  });
  assert.equal(reexported.ext.universityCode, 'UNISTRA-L2');
  assert.deepEqual(reexported.ext.extraTopUnknown, { nested: 'preserved' });
  assert.equal('verified' in reexported.ext, false);

  // (3) Object with `questions` and no `format` -> legacy (persisted deckId, unknown origin, shareable: false)
  const legacyObj = parseQuestionsJson(
    JSON.stringify({
      deckId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      category: 'Algo',
      verified: true,
      questions: [SAMPLE_Q],
    })
  );
  assert.equal(legacyObj.errors.length, 0);
  assert.equal(legacyObj.deckPackMeta?.sourceKind, 'legacy-object');
  assert.equal(legacyObj.deckPackMeta?.deckId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.equal(legacyObj.deckPackMeta?.origin, 'unknown');
  assert.equal(legacyObj.deckPackMeta?.shareable, false);
  assert.equal(legacyObj.deckPackMeta?.license, null);
});

test('Publishing rule enforces shareable===true && license!==null && origin not past-paper/unknown', () => {
  assert.equal(
    isDeckPublishable({ shareable: true, license: 'CC-BY-4.0', origin: 'manual' }),
    true
  );
  assert.equal(
    isDeckPublishable({ shareable: true, license: 'CC0-1.0', origin: 'generated' }),
    true
  );
  assert.equal(
    isDeckPublishable({ shareable: true, license: 'CC-BY-4.0', origin: 'community' }),
    true
  );
  // Blocked cases
  assert.equal(
    isDeckPublishable({ shareable: false, license: 'CC-BY-4.0', origin: 'manual' }),
    false
  );
  assert.equal(
    isDeckPublishable({ shareable: true, license: null, origin: 'manual' }),
    false
  );
  assert.equal(
    isDeckPublishable({ shareable: true, license: 'CC-BY-4.0', origin: 'past-paper' }),
    false
  );
  assert.equal(
    isDeckPublishable({ shareable: true, license: 'CC-BY-4.0', origin: 'unknown' }),
    false
  );

  // Tampered past-paper file claiming shareable:true is forced non-shareable & license:null
  const tamperedPastPaper = parseQuestionsJson(
    JSON.stringify({
      format: DECKPACK_FORMAT,
      formatVersion: 1,
      origin: 'past-paper',
      shareable: true,
      license: 'CC-BY-4.0',
      questions: [SAMPLE_Q],
    })
  );
  assert.equal(tamperedPastPaper.deckPackMeta?.shareable, false);
  assert.equal(tamperedPastPaper.deckPackMeta?.license, null);
  assert.equal(isDeckPublishable(tamperedPastPaper.deckPackMeta), false);
});

test('Per-question provenance stays outside 14 canonical keys; merging any private question makes merged deck shareable:false', () => {
  const pubMeta = {
    deckId: '11111111-1111-4111-8111-111111111111',
    shareable: true,
    origin: 'community' as const,
  };
  const privMeta = {
    deckId: '22222222-2222-4222-8222-222222222222',
    shareable: false,
    origin: 'past-paper' as const,
  };

  const pubProv = buildQuestionProvenanceMap([SAMPLE_Q], pubMeta);
  const privQ: PoolQuestion = {
    ...SAMPLE_Q,
    id: 'exam-2025-q1',
    conceptId: 'exam-2025-c1',
  };
  const privProv = buildQuestionProvenanceMap([privQ], privMeta);

  // Canonical PoolQuestion has no provenance key attached
  assert.equal('deckId' in (SAMPLE_Q as unknown as Record<string, unknown>), false);
  assert.equal(pubProv[SAMPLE_Q.id].deckId, pubMeta.deckId);

  const merged = mergeQuestionPoolsWithProvenance({
    existing: [SAMPLE_Q],
    existingProvenance: pubProv,
    existingMeta: pubMeta,
    incoming: [privQ],
    incomingProvenance: privProv,
    incomingMeta: privMeta,
  });

  assert.equal(merged.merged.length, 2);
  assert.equal(merged.mergedShareable, false);
  assert.equal(isDeckPrivate({ shareable: true, origin: 'community' }, merged.provenance), true);
  assert.equal(
    isDeckPublishable({ shareable: true, license: 'CC-BY-4.0', origin: 'community' }, merged.provenance),
    false
  );
});

test('Cross-deck id/conceptId collision scoping preserves existing questions & pairs incoming twins without breaking progress', () => {
  const deckA = {
    deckId: 'aaaaaaaa-1111-4111-8111-111111111111',
    shareable: true,
    origin: 'manual' as const,
  };
  const deckB = {
    deckId: 'bbbbbbbb-2222-4222-8222-222222222222',
    shareable: true,
    origin: 'manual' as const,
  };

  // Deck B reuses the exact same `id` ('ptr-01a') and `conceptId` ('c-pointers') as Deck A,
  // plus a twin 'ptr-01b' sharing 'c-pointers'.
  const incomingFromB: PoolQuestion[] = [
    { ...SAMPLE_Q, question: 'Different Deck B stem A?' },
    { ...SAMPLE_Q_TWIN, question: 'Different Deck B stem B?' },
  ];

  const merged = mergeQuestionPoolsWithProvenance({
    existing: [SAMPLE_Q],
    existingMeta: deckA,
    incoming: incomingFromB,
    incomingMeta: deckB,
  });

  assert.equal(merged.merged.length, 3);
  assert.equal(merged.added, 2);
  assert.equal(merged.updated, 0);
  assert.equal(merged.scopedCount, 2);

  // Existing question from Deck A keeps its exact original id, conceptId, and text!
  const original = merged.merged.find((q) => q.id === 'ptr-01a');
  assert.ok(original);
  assert.equal(original.question, SAMPLE_Q.question);
  assert.equal(original.conceptId, 'c-pointers');

  // Incoming colliding question + twin from Deck B are scoped cleanly and stay paired on the SAME scoped conceptId!
  const bItems = merged.merged.filter((q) => merged.provenance[q.id].deckId === deckB.deckId);
  assert.equal(bItems.length, 2);
  assert.notEqual(bItems[0].id, 'ptr-01a');
  assert.notEqual(bItems[0].conceptId, 'c-pointers');
  assert.equal(bItems[0].conceptId, bItems[1].conceptId);
});

test('Private deck feature gates block share_link, calibration, bug_report, exemplar_prompt while allowing clearly labelled local_backup', () => {
  const privMeta = { shareable: false, license: null, origin: 'past-paper' as const };
  assert.equal(checkDeckFeatureGate('share_link', privMeta).allowed, false);
  assert.equal(checkDeckFeatureGate('calibration', privMeta).allowed, false);
  assert.equal(checkDeckFeatureGate('bug_report', privMeta).allowed, false);
  assert.equal(checkDeckFeatureGate('exemplar_prompt', privMeta).allowed, false);

  const backupGate = checkDeckFeatureGate('local_backup', privMeta);
  assert.equal(backupGate.allowed, true);
  assert.match(backupGate.backupLabel ?? '', /Private/i);
});
