/**
 * Unit tests for MIT Reference Aggregate-Only Calibration Block & CloudPort (B-09, B-10).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCalibrationBlockPayload,
  buildLinkedCalibrationForms,
  buildSampleCalibrationPayloadPreview,
  CALIBRATION_BLOCK_FORMAT,
  CALIBRATION_BLOCK_VERSION,
  CALIBRATION_FORM_COUNT,
  CALIBRATION_FORM_LENGTH,
  CALIBRATION_MIN_CONCEPTS,
  CALIBRATION_MIN_WAVE_BLOCKS,
  DEFAULT_CALIBRATION_CONSENT,
  loadCalibrationConsent,
  ReferenceAggregateCollector,
  saveCalibrationConsent,
  validateCalibrationBlockPayload,
} from '../src/engine/calibrationBlock';
import {
  createCloudPort,
  DEFAULT_CLOUD_PORT,
  HttpCloudPort,
  normalizeCloudBaseUrl,
  NullCloudPort,
} from '../src/engine/cloudPort';
import { validateFormCountInvariants } from '../src/engine/calibrationEstimator';
import { DATA_STORAGE_KEYS, setRestoreBlocked } from '../src/engine/storage';
import type { PoolQuestion } from '../src/types/quiz';

function makeShareablePool(conceptCount: number, withTwins = true): PoolQuestion[] {
  const out: PoolQuestion[] = [];
  for (let i = 0; i < conceptCount; i++) {
    const elo = 900 + Math.round((i / Math.max(1, conceptCount - 1)) * 600);
    const conceptId = `concept-${String(i).padStart(2, '0')}`;
    const topic = `Topic ${(i % 4) + 1}`;
    out.push({
      id: `${conceptId}-a`,
      conceptId,
      topic,
      elo,
      isMultiSelect: i % 6 === 0,
      question: `Question A for ${conceptId}?`,
      codeSnippet: null,
      options: ['Alpha', 'Beta', 'Gamma', 'Delta'],
      correctIndices: i % 6 === 0 ? [0, 2] : [1],
      explanation: `Explanation for ${conceptId}-a.`,
    });
    if (withTwins) {
      out.push({
        id: `${conceptId}-b`,
        conceptId,
        topic,
        elo,
        isMultiSelect: false,
        question: `Twin question B for ${conceptId}?`,
        codeSnippet: null,
        options: ['One', 'Two', 'Three', 'Four'],
        correctIndices: [0],
        explanation: `Explanation for ${conceptId}-b.`,
      });
    }
  }
  return out;
}

test('buildLinkedCalibrationForms builds 4 linked 10-item forms sharing 3 anchors with zero twins per form', () => {
  const pool = makeShareablePool(36, true);
  const res = buildLinkedCalibrationForms(pool, 'deck-uuid-01', { shareable: true });
  assert.equal(res.eligible, true);
  if (!res.eligible) return;

  assert.equal(res.suite.forms.length, CALIBRATION_FORM_COUNT);
  assert.equal(res.suite.items.length, CALIBRATION_MIN_CONCEPTS);

  const anchorKeys = res.suite.forms[0].questionKeys.slice(0, 3);
  for (const form of res.suite.forms) {
    assert.equal(form.questions.length, CALIBRATION_FORM_LENGTH);
    // Shared 3 anchors at positions 0, 1, 2
    assert.deepEqual(form.questionKeys.slice(0, 3), anchorKeys);
    // Zero duplicate conceptIds within a form (no twins!)
    const concepts = new Set(form.questions.map((q) => q.conceptId));
    assert.equal(concepts.size, CALIBRATION_FORM_LENGTH);
    assert.ok(form.formHash.startsWith('cf1_'));
  }

  // All 28 non-anchor concepts across the 4 forms are disjoint
  const allNonAnchorConcepts = new Set<string>();
  for (const form of res.suite.forms) {
    for (const q of form.questions.slice(3)) {
      allNonAnchorConcepts.add(q.conceptId);
    }
  }
  assert.equal(allNonAnchorConcepts.size, 28);
});

test('buildLinkedCalibrationForms refuses private decks and pools with < 31 distinct concepts', () => {
  const pool = makeShareablePool(35, false);
  const priv = buildLinkedCalibrationForms(pool, 'deck-priv', { shareable: false });
  assert.equal(priv.eligible, false);
  if (!priv.eligible) assert.equal(priv.reason, 'not_shareable');

  const small = buildLinkedCalibrationForms(makeShareablePool(20, true), 'deck-small', {
    shareable: true,
  });
  assert.equal(small.eligible, false);
  if (!small.eligible) {
    assert.equal(small.reason, 'insufficient_concepts');
    assert.equal(small.distinctConcepts, 20);
  }
});

test('buildCalibrationBlockPayload enforces opt-in, shareable flag, no skips, and distractor toggle isolation', () => {
  const pool = makeShareablePool(34, false);
  const res = buildLinkedCalibrationForms(pool, 'deck-pub', { shareable: true });
  assert.equal(res.eligible, true);
  if (!res.eligible) return;
  const form = res.suite.forms[0];

  const validAnswers = form.questions.map((q, pos) => ({
    position: pos,
    selectedCanonicalIndices: pos % 2 === 0 ? [...q.correctIndices] : [3],
  }));

  // Off by default -> rejected
  const offRes = buildCalibrationBlockPayload({
    deckId: 'deck-pub',
    deckShareable: true,
    form,
    answers: validAnswers,
    consent: DEFAULT_CALIBRATION_CONSENT,
  });
  assert.equal(offRes.ok, false);

  // Private deck -> rejected even when consent enabled
  const privRes = buildCalibrationBlockPayload({
    deckId: 'deck-pub',
    deckShareable: false,
    form,
    answers: validAnswers,
    consent: { enabled: true, distractorOptIn: false },
  });
  assert.equal(privRes.ok, false);

  // Skip (empty selection on position 4) -> rejected
  const skippedAnswers = validAnswers.map((a, idx) =>
    idx === 4 ? { position: 4, selectedCanonicalIndices: [] } : a
  );
  const skipRes = buildCalibrationBlockPayload({
    deckId: 'deck-pub',
    deckShareable: true,
    form,
    answers: skippedAnswers,
    consent: { enabled: true, distractorOptIn: false },
  });
  assert.equal(skipRes.ok, false);

  // Valid with distractorOptIn=false -> omits selectedCanonicalIndex
  const okMin = buildCalibrationBlockPayload({
    deckId: 'deck-pub',
    deckShareable: true,
    form,
    answers: validAnswers,
    consent: { enabled: true, distractorOptIn: false, classCode: 'UNISTRA-2026' },
    now: new Date('2026-12-25T10:00:00Z'),
  });
  assert.equal(okMin.ok, true);
  if (!okMin.ok) return;
  assert.equal(okMin.payload.format, CALIBRATION_BLOCK_FORMAT);
  assert.equal(okMin.payload.formatVersion, CALIBRATION_BLOCK_VERSION);
  assert.equal(okMin.payload.wave, '2026-12');
  assert.equal(okMin.payload.classCode, 'UNISTRA-2026');
  assert.equal(
    okMin.payload.items.every((it) => it.selectedCanonicalIndex === undefined),
    true
  );

  // Valid with distractorOptIn=true -> includes selectedCanonicalIndex on single-select items
  const okDist = buildCalibrationBlockPayload({
    deckId: 'deck-pub',
    deckShareable: true,
    form,
    answers: validAnswers,
    consent: { enabled: true, distractorOptIn: true },
    now: new Date('2026-12-25T10:00:00Z'),
  });
  assert.equal(okDist.ok, true);
  if (!okDist.ok) return;
  assert.equal(
    okDist.payload.items.some((it) => typeof it.selectedCanonicalIndex === 'number'),
    true
  );

  // Preview payload matches strict validator
  const preview = buildSampleCalibrationPayloadPreview({
    deckId: 'deck-pub',
    form,
    distractorOptIn: false,
    now: new Date('2026-12-25T10:00:00Z'),
  });
  assert.equal(validateCalibrationBlockPayload(preview, form).ok, true);
});

test('ReferenceAggregateCollector enforces wave >= 20 threshold, count invariants, and < 5 option suppression', () => {
  const pool = makeShareablePool(34, false);
  const res = buildLinkedCalibrationForms(pool, 'deck-col', { shareable: true });
  assert.equal(res.eligible, true);
  if (!res.eligible) return;
  const form = res.suite.forms[0];
  const collector = new ReferenceAggregateCollector(res.suite.forms);

  // Ingest 19 blocks -> below wave merge threshold of 20
  for (let b = 0; b < CALIBRATION_MIN_WAVE_BLOCKS - 1; b++) {
    const answers = form.questions.map((q, pos) => ({
      position: pos,
      selectedCanonicalIndices:
        (b + pos) % 2 === 0 ? [...q.correctIndices] : [pos === 1 && b < 3 ? 0 : 3],
    }));
    const built = buildCalibrationBlockPayload({
      deckId: 'deck-col',
      deckShareable: true,
      form,
      answers,
      consent: { enabled: true, distractorOptIn: true },
      now: new Date('2026-12-15T12:00:00Z'),
    });
    assert.equal(built.ok, true);
    if (built.ok) {
      assert.equal(collector.ingest(built.payload).ok, true);
    }
  }
  assert.equal(collector.exportMergedCounts().length, 0);
  assert.equal(collector.exportSuppressedOptionCounts('2026-12', form.formId), null);

  // 20th block -> now publishable with exact count invariants and < 5 cell suppression
  const answers20 = form.questions.map((q, pos) => ({
    position: pos,
    selectedCanonicalIndices: [...q.correctIndices],
  }));
  const built20 = buildCalibrationBlockPayload({
    deckId: 'deck-col',
    deckShareable: true,
    form,
    answers: answers20,
    consent: { enabled: true, distractorOptIn: true },
    now: new Date('2026-12-15T12:00:00Z'),
  });
  assert.equal(built20.ok, true);
  if (built20.ok) {
    assert.equal(collector.ingest(built20.payload).ok, true);
  }

  const merged = collector.exportMergedCounts();
  assert.equal(merged.length, 1);
  assert.equal(merged[0].totalBlocks, CALIBRATION_MIN_WAVE_BLOCKS);
  assert.deepEqual(validateFormCountInvariants(merged[0]), { ok: true, errors: [] });

  const suppressed = collector.exportSuppressedOptionCounts('2026-12', form.formId);
  assert.ok(suppressed);
  // Any option chosen < 5 times is suppressed to null
  for (const row of suppressed) {
    for (const val of row) {
      assert.ok(val === null || val >= 5);
    }
  }

  // Tampered formHash -> rejected
  if (built20.ok) {
    const tampered = { ...built20.payload, formHash: 'cf1_tampered00' };
    assert.equal(collector.ingest(tampered).ok, false);
  }
});

test('Calibration consent defaults OFF, lives outside DATA_STORAGE_KEYS, and respects restoreBlocked', () => {
  const mem = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
    clear: () => mem.clear(),
    key: () => null,
    length: 0,
  } as Storage;

  assert.deepEqual(loadCalibrationConsent(fakeStorage), DEFAULT_CALIBRATION_CONSENT);
  assert.equal(
    Object.values(DATA_STORAGE_KEYS).includes('elo_drill_calibration_pref_v1' as never),
    false
  );

  setRestoreBlocked(true);
  try {
    assert.equal(saveCalibrationConsent({ enabled: true, distractorOptIn: true }, fakeStorage), false);
    assert.equal(loadCalibrationConsent(fakeStorage).enabled, false);
  } finally {
    setRestoreBlocked(false);
  }

  assert.equal(
    saveCalibrationConsent({ enabled: true, distractorOptIn: true, classCode: 'L2-CS' }, fakeStorage),
    true
  );
  assert.deepEqual(loadCalibrationConsent(fakeStorage), {
    enabled: true,
    distractorOptIn: true,
    classCode: 'L2-CS',
  });
});

test('NullCloudPort makes zero network calls; HttpCloudPort validates URLs and enforces shareable guard', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = (async () => {
    fetchCount += 1;
    throw new Error('SHOULD_NOT_CALL_FETCH');
  }) as unknown as typeof fetch;

  try {
    assert.equal(DEFAULT_CLOUD_PORT instanceof NullCloudPort, true);
    assert.equal(DEFAULT_CLOUD_PORT.isConfigured(), false);
    assert.deepEqual(DEFAULT_CLOUD_PORT.getCapabilities(), {
      calibrationSubmit: false,
      communityCatalogue: false,
      deckPublish: false,
    });

    const port = createCloudPort(null);
    assert.equal(port.isConfigured(), false);
    const cat = await port.fetchCommunityCatalogue();
    assert.equal(cat.ok, false);
    if (!cat.ok) assert.equal(cat.reason, 'offline_null_port');

    const pubPriv = await port.publishDeckPack({}, false);
    assert.equal(pubPriv.ok, false);
    if (!pubPriv.ok) assert.equal(pubPriv.reason, 'not_shareable');

    assert.equal(fetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // URL validation
  assert.equal(normalizeCloudBaseUrl('https://cloud.example.com/api/'), 'https://cloud.example.com/api');
  assert.equal(normalizeCloudBaseUrl('http://localhost:8787/'), 'http://localhost:8787');
  assert.equal(normalizeCloudBaseUrl('http://evil.example.com'), null);
  assert.equal(normalizeCloudBaseUrl('javascript:alert(1)'), null);
  assert.equal(normalizeCloudBaseUrl('https://user:pass@cloud.example.com'), null);

  // HttpCloudPort refuses non-shareable publish BEFORE calling fetch
  let httpCalls = 0;
  const httpPort = new HttpCloudPort('https://cloud.example.com', (async () => {
    httpCalls += 1;
    return new Response(JSON.stringify({ publishedId: 'pub-1' }), { status: 200 });
  }) as unknown as typeof fetch);

  const blocked = await httpPort.publishDeckPack({ format: 'elo-drill/deckpack' }, false);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, 'not_shareable');
  assert.equal(httpCalls, 0);

  const allowed = await httpPort.publishDeckPack({ format: 'elo-drill/deckpack' }, true);
  assert.equal(allowed.ok, true);
  assert.equal(httpCalls, 1);
});
