import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIDENCE_LEVELS,
  evaluateConfidenceOutcome,
  toggleConfidenceSelection,
} from '../src/utils/confidenceMarking';
import { UI_TEXT } from '../src/utils/i18n';

test('toggleConfidenceSelection defaults neutral and unselects when clicking active level', () => {
  assert.deepEqual(CONFIDENCE_LEVELS, ['low', 'medium', 'high']);
  assert.equal(toggleConfidenceSelection(null, 'high'), 'high');
  assert.equal(toggleConfidenceSelection('high', 'high'), null);
  assert.equal(toggleConfidenceSelection('high', 'low'), 'low');
  assert.equal(toggleConfidenceSelection('low', 'medium'), 'medium');
  assert.equal(toggleConfidenceSelection('medium', 'medium'), null);
});

test('evaluateConfidenceOutcome returns null when confidence is unselected', () => {
  assert.equal(evaluateConfidenceOutcome(null, true), null);
  assert.equal(evaluateConfidenceOutcome(null, false), null);
});

test('evaluateConfidenceOutcome flags High + Incorrect as Confidently Wrong (Hypercorrection)', () => {
  const res = evaluateConfidenceOutcome('high', false);
  assert.ok(res);
  assert.equal(res.outcome, 'confidently_wrong');
  assert.equal(res.isHypercorrection, true);
  assert.equal(res.isCalibratedCorrect, false);
  assert.equal(res.level, 'high');
  assert.equal(res.isCorrect, false);
});

test('evaluateConfidenceOutcome flags High/Medium + Correct as Calibrated Confidence', () => {
  const highOk = evaluateConfidenceOutcome('high', true);
  assert.ok(highOk);
  assert.equal(highOk.outcome, 'calibrated_high');
  assert.equal(highOk.isHypercorrection, false);
  assert.equal(highOk.isCalibratedCorrect, true);

  const medOk = evaluateConfidenceOutcome('medium', true);
  assert.ok(medOk);
  assert.equal(medOk.outcome, 'calibrated_medium');
  assert.equal(medOk.isHypercorrection, false);
  assert.equal(medOk.isCalibratedCorrect, true);
});

test('evaluateConfidenceOutcome distinguishes low-confidence hit, moderate miss, and calibrated doubt', () => {
  const lucky = evaluateConfidenceOutcome('low', true);
  assert.ok(lucky);
  assert.equal(lucky.outcome, 'low_confidence_hit');
  assert.equal(lucky.isHypercorrection, false);
  assert.equal(lucky.isCalibratedCorrect, false);

  const modMiss = evaluateConfidenceOutcome('medium', false);
  assert.ok(modMiss);
  assert.equal(modMiss.outcome, 'moderate_miss');
  assert.equal(modMiss.isHypercorrection, false);

  const doubt = evaluateConfidenceOutcome('low', false);
  assert.ok(doubt);
  assert.equal(doubt.outcome, 'calibrated_doubt');
  assert.equal(doubt.isHypercorrection, false);
});

test('UI_TEXT maintains strict EN and FR key & value-type parity', () => {
  const enKeys = Object.keys(UI_TEXT.en).sort();
  const frKeys = Object.keys(UI_TEXT.fr).sort();
  assert.deepEqual(enKeys, frKeys, 'EN and FR i18n keys must match 1:1');

  for (const key of enKeys) {
    const enVal = UI_TEXT.en[key as keyof typeof UI_TEXT.en];
    const frVal = UI_TEXT.fr[key as keyof typeof UI_TEXT.fr];
    assert.equal(
      typeof enVal,
      typeof frVal,
      `Type mismatch for i18n key "${key}": EN=${typeof enVal}, FR=${typeof frVal}`
    );
  }
});
