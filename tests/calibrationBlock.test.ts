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

// ---------------------------------------------------------------------------
// NB-19 / NB-20 regression tests (Track 2, Task 2)
// ---------------------------------------------------------------------------

import {
  CALIBRATION_BATCH_ID_RE,
  CALIBRATION_MAX_RAPID_PER_BLOCK,
  CALIBRATION_RAPID_TIME_RATIO,
  generateCalibrationBatchId,
} from '../src/engine/calibrationBlock';
import { estimateExpectedTimeMs } from '../src/engine/behaviorTelemetry';

function buildSuite(formId0 = 'deck-nb') {
  const pool = makeShareablePool(34, false);
  const res = buildLinkedCalibrationForms(pool, formId0, { shareable: true });
  assert.equal(res.eligible, true);
  if (!res.eligible) throw new Error('unreachable');
  return res.suite;
}

function baseAnswers(suite: ReturnType<typeof buildSuite>) {
  const form = suite.forms[0];
  return form.questions.map((q, pos) => ({
    position: pos,
    selectedCanonicalIndices: [...q.correctIndices],
  }));
}

test('setsEqual tolerates duplicates: [0,0] never matches a 2-element correct set', () => {
  const suite = buildSuite('deck-dup');
  const form = suite.forms[0];
  // Find a multi-select item (correctIndices = [0, 2] in the fixture)
  const multiPos = form.questions.findIndex((q) => q.isMultiSelect);
  assert.ok(multiPos >= 0);

  const answers = form.questions.map((q, pos) => ({
    position: pos,
    selectedCanonicalIndices: pos === multiPos ? [0, 0] : [...q.correctIndices],
  }));
  const built = buildCalibrationBlockPayload({
    deckId: 'deck-dup',
    deckShareable: true,
    form,
    answers,
    consent: { enabled: true, distractorOptIn: false },
    now: new Date('2026-12-25T10:00:00Z'),
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  // Duplicated [0,0] must NOT be marked correct against [0,2]
  assert.equal(built.payload.items[multiPos].isCorrect, 0);
  // Its pickMask still reflects the deduped selection {0}
  assert.equal(built.payload.items[multiPos].pickMask, 1);
});

test('rapid detection: elapsedMs under 15% of expected time flags rapid; explicit flag wins', () => {
  const suite = buildSuite('deck-rapid');
  const form = suite.forms[0];
  const expectedMs = form.questions.map((q) => estimateExpectedTimeMs(q));

  const answers = form.questions.map((q, pos) => ({
    position: pos,
    selectedCanonicalIndices: [...q.correctIndices],
    // positions 0,1 -> very fast (rapid); position 2 -> explicit override; rest -> normal
    elapsedMs:
      pos === 0 || pos === 1
        ? 0.05 * expectedMs[pos]
        : pos === 2
          ? 0.01 * expectedMs[pos] // would be rapid by time, but explicitly overridden to 0
          : 0.5 * expectedMs[pos],
    rapid: pos === 2 ? (0 as const) : undefined,
  }));

  const built = buildCalibrationBlockPayload({
    deckId: 'deck-rapid',
    deckShareable: true,
    form,
    answers,
    consent: { enabled: true, distractorOptIn: false },
    now: new Date('2026-12-25T10:00:00Z'),
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;

  assert.equal(built.payload.items[0].rapid, 1);
  assert.equal(built.payload.items[1].rapid, 1);
  // Explicit rapid=0 overrides the elapsedMs-derived rapid=1
  assert.equal(built.payload.items[2].rapid, 0);
  assert.equal(built.payload.items[3].rapid, 0);
  // Sanity: the ratio constant is the documented 15%
  assert.equal(CALIBRATION_RAPID_TIME_RATIO, 0.15);

  // Round-trip through the strict validator
  assert.equal(validateCalibrationBlockPayload(built.payload, form).ok, true);

  // Without elapsedMs and without explicit rapid, the field stays omitted
  const plain = buildCalibrationBlockPayload({
    deckId: 'deck-rapid',
    deckShareable: true,
    form,
    answers: baseAnswers(suite),
    consent: { enabled: true, distractorOptIn: false },
  });
  assert.equal(plain.ok, true);
  if (!plain.ok) return;
  assert.ok(plain.payload.items.every((it) => it.rapid === undefined));
});

test('blocks with >= CALIBRATION_MAX_RAPID_PER_BLOCK rapid responses are rejected by builder and validator', () => {
  const suite = buildSuite('deck-spam');
  const form = suite.forms[0];
  assert.equal(CALIBRATION_MAX_RAPID_PER_BLOCK, 3);

  const answers = form.questions.map((q, pos) => ({
    position: pos,
    selectedCanonicalIndices: [...q.correctIndices],
    rapid: (pos < 3 ? 1 : 0) as 0 | 1,
  }));
  const spam = buildCalibrationBlockPayload({
    deckId: 'deck-spam',
    deckShareable: true,
    form,
    answers,
    consent: { enabled: true, distractorOptIn: false },
  });
  assert.equal(spam.ok, false);

  // Exactly 2 rapid responses stays admissible
  const answers2 = form.questions.map((q, pos) => ({
    position: pos,
    selectedCanonicalIndices: [...q.correctIndices],
    rapid: (pos < 2 ? 1 : 0) as 0 | 1,
  }));
  const ok2 = buildCalibrationBlockPayload({
    deckId: 'deck-spam',
    deckShareable: true,
    form,
    answers: answers2,
    consent: { enabled: true, distractorOptIn: false },
  });
  assert.equal(ok2.ok, true);

  // A hand-forged payload with 3 rapid items is rejected by the validator too
  if (ok2.ok) {
    const forged = structuredClone(ok2.payload);
    const items = forged.items.map((it, pos) => (pos < 3 ? { ...it, rapid: 1 as const } : it));
    const forgedPayload = { ...forged, items };
    const v = validateCalibrationBlockPayload(forgedPayload, form);
    assert.equal(v.ok, false);
    if (!v.ok) assert.match(v.error, /rapid/);
  }
});

test('batchId is auto-generated (22 URL-safe chars, unique) and pickMask encodes the selection', () => {
  const suite = buildSuite('deck-batch');
  const form = suite.forms[0];

  const b1 = buildCalibrationBlockPayload({
    deckId: 'deck-batch',
    deckShareable: true,
    form,
    answers: baseAnswers(suite),
    consent: { enabled: true, distractorOptIn: false },
  });
  const b2 = buildCalibrationBlockPayload({
    deckId: 'deck-batch',
    deckShareable: true,
    form,
    answers: baseAnswers(suite),
    consent: { enabled: true, distractorOptIn: false },
  });
  assert.equal(b1.ok && b2.ok, true);
  if (!b1.ok || !b2.ok) return;

  assert.ok(b1.payload.batchId);
  assert.match(b1.payload.batchId!, CALIBRATION_BATCH_ID_RE);
  assert.match(b2.payload.batchId!, CALIBRATION_BATCH_ID_RE);
  assert.notEqual(b1.payload.batchId, b2.payload.batchId);
  assert.match(generateCalibrationBatchId(), CALIBRATION_BATCH_ID_RE);

  // pickMask: bit i set iff canonical option i was selected
  const multiPos = form.questions.findIndex((q) => q.isMultiSelect);
  assert.ok(multiPos >= 0); // fixture multi-select correctIndices = [0, 2] -> mask 0b0101 = 5
  assert.equal(b1.payload.items[multiPos].pickMask, 5);
  for (const it of b1.payload.items) {
    assert.ok(Number.isInteger(it.pickMask) && it.pickMask! >= 1 && it.pickMask! <= 14);
  }
});

test('selecting all 4 options is rejected (pickMask 15 is the reserved rejected sentinel)', () => {
  const suite = buildSuite('deck-all4');
  const form = suite.forms[0];
  const answers = form.questions.map((q, pos) => ({
    position: pos,
    selectedCanonicalIndices: pos === 5 ? [0, 1, 2, 3] : [...q.correctIndices],
  }));
  const built = buildCalibrationBlockPayload({
    deckId: 'deck-all4',
    deckShareable: true,
    form,
    answers,
    consent: { enabled: true, distractorOptIn: false },
  });
  assert.equal(built.ok, false);
});

test('strict validator rejects unknown top-level/item keys (privacy allowlist) and invalid batchId/rapid/pickMask', () => {
  const suite = buildSuite('deck-strict');
  const form = suite.forms[0];
  const built = buildCalibrationBlockPayload({
    deckId: 'deck-strict',
    deckShareable: true,
    form,
    answers: baseAnswers(suite),
    consent: { enabled: true, distractorOptIn: false },
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const clean = structuredClone(built.payload);

  // Baseline: the clean payload validates
  assert.equal(validateCalibrationBlockPayload(clean, form).ok, true);

  // Identity / telemetry smuggling keys are hard-rejected
  for (const smuggle of ['theta', 'elo', 'timestamp', 'userId', 'university', 'deckName']) {
    const bad = { ...structuredClone(clean), [smuggle]: 'x' };
    const v = validateCalibrationBlockPayload(bad, form);
    assert.equal(v.ok, false, `expected rejection for top-level "${smuggle}"`);
    if (!v.ok) assert.match(v.error, /Unknown top-level field/);
  }

  // Unknown per-item key is rejected
  const itemBad = structuredClone(clean) as unknown as {
    items: Array<Record<string, unknown>>;
  };
  itemBad.items[0].sessionToken = 'abc';
  const vItem = validateCalibrationBlockPayload(itemBad, form);
  assert.equal(vItem.ok, false);
  if (!vItem.ok) assert.match(vItem.error, /Unknown item field/);

  // Invalid batchId shapes
  for (const badId of ['short', 'A'.repeat(23), 'has spaces here!!!!!!!', 42]) {
    const bad = { ...structuredClone(clean), batchId: badId };
    assert.equal(validateCalibrationBlockPayload(bad, form).ok, false, `batchId ${String(badId)}`);
  }

  // pickMask 0 (skipped) and 15 (rejected sentinel) are hard rejections
  for (const badMask of [0, 15, -1, 16, 2.5]) {
    const bad = structuredClone(clean) as unknown as {
      items: Array<Record<string, unknown>>;
    };
    bad.items[1] = { ...bad.items[1], pickMask: badMask };
    const v = validateCalibrationBlockPayload(bad, form);
    assert.equal(v.ok, false, `pickMask ${String(badMask)}`);
    if (!v.ok) assert.match(v.error, /pickMask/);
  }

  // rapid must be exactly 0 or 1
  for (const badRapid of [2, -1, 0.5]) {
    const bad = structuredClone(clean) as unknown as {
      items: Array<Record<string, unknown>>;
    };
    bad.items[2] = { ...bad.items[2], rapid: badRapid };
    assert.equal(validateCalibrationBlockPayload(bad, form).ok, false, `rapid ${String(badRapid)}`);
  }
});

test('ReferenceAggregateCollector rejects batchId replays and invalid payloads before mutating counts', () => {
  const suite = buildSuite('deck-replay');
  const form = suite.forms[0];
  const collector = new ReferenceAggregateCollector(suite.forms);

  const built = buildCalibrationBlockPayload({
    deckId: 'deck-replay',
    deckShareable: true,
    form,
    answers: baseAnswers(suite),
    consent: { enabled: true, distractorOptIn: false },
    now: new Date('2026-12-15T12:00:00Z'),
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;

  // First ingest succeeds
  assert.equal(collector.ingest(built.payload).ok, true);

  // Exact replay (same batchId) is rejected — counts must NOT move
  const replay = collector.ingest(structuredClone(built.payload));
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.match(replay.error, /Duplicate batchId/);

  // A different batchId with identical content is a distinct block
  const twin = { ...structuredClone(built.payload), batchId: generateCalibrationBatchId() };
  assert.equal(collector.ingest(twin).ok, true);

  // Invalid payloads never reach the dedup set or the counts
  const smuggled = { ...structuredClone(twin), userId: 'student-1' };
  assert.equal(collector.ingest(smuggled).ok, false);
  const badMask = structuredClone(twin) as unknown as {
    items: Array<Record<string, unknown>>;
  };
  badMask.items[0] = { ...badMask.items[0], pickMask: 15 };
  assert.equal(collector.ingest(badMask).ok, false);
});

test('validateCalibrationBlockPayload rejects forged isCorrect or selectedCanonicalIndex disagreeing with pickMask', () => {
  const suite = buildSuite('deck-forged-mask');
  const form = suite.forms[0];
  const built = buildCalibrationBlockPayload({
    deckId: 'deck-forged-mask',
    deckShareable: true,
    form,
    answers: baseAnswers(suite),
    consent: { enabled: true, distractorOptIn: true },
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;

  // Forged isCorrect: flip pickMask of item 0 to a wrong option while keeping isCorrect: 1
  const forgedCorrect = structuredClone(built.payload) as unknown as {
    items: Array<Record<string, unknown>>;
  };
  let correctMask0 = 0;
  for (const idx of form.questions[0].correctIndices) correctMask0 |= 1 << idx;
  const wrongBit = correctMask0 === 1 ? 2 : 1;
  forgedCorrect.items[0] = {
    ...forgedCorrect.items[0],
    pickMask: wrongBit,
    isCorrect: 1,
  };
  const v1 = validateCalibrationBlockPayload(forgedCorrect, form);
  assert.equal(v1.ok, false);
  if (!v1.ok) assert.match(v1.error, /disagrees with isCorrect/);

  // Forged selectedCanonicalIndex: disagrees with pickMask on a distractor-opt-in item
  const forgedSel = structuredClone(built.payload) as unknown as {
    items: Array<Record<string, unknown>>;
  };
  const posWithSel = forgedSel.items.findIndex(
    (it) => typeof it.selectedCanonicalIndex === 'number' && typeof it.pickMask === 'number',
  );
  assert.ok(posWithSel >= 0);
  const curIdx = forgedSel.items[posWithSel].selectedCanonicalIndex as number;
  forgedSel.items[posWithSel] = {
    ...forgedSel.items[posWithSel],
    selectedCanonicalIndex: (curIdx + 1) % 4,
  };
  const v2 = validateCalibrationBlockPayload(forgedSel, form);
  assert.equal(v2.ok, false);
  if (!v2.ok) assert.match(v2.error, /disagrees with selectedCanonicalIndex/);
});
