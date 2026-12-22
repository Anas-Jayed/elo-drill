import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeIrtPriorProb,
  createInitialNeuralModel,
  createRandomNeuralModel,
  extractFeatures,
  predictQuestionOutcome,
  resetNeuralModelToHumanPrior,
  trainNeuralModelStep,
  type NeuralFeatureInput,
} from '../src/engine/neuralPredictor';

/**
 * Isolated offline/research regression tests for the legacy 14 -> 16 -> 2
 * residual MLP (`neuralPredictor.ts`). Disabled in production v2; retained
 * here so offline benchmarking scripts (`scripts/eval-real-history.ts`,
 * `scripts/train-assistments.ts`) keep their exact reproducible baseline.
 */

function replayTestInput(offset: number): NeuralFeatureInput {
  return {
    topicElo: 1000 + offset,
    conceptElo: 980 + (offset % 7) * 10,
    questionElo: 1150 + (offset % 5) * 25,
    effectiveElo: 1020 + (offset % 11) * 5,
    topicRd: 200,
    conceptRd: 180,
    conceptRetrievability: 0.8,
    isMultiSelect: offset % 4 === 0,
    hasCode: offset % 3 === 0,
    questionComplexity: 0.3 + (offset % 6) * 0.1,
    recentAccuracyEma: 0.5,
    currentStreak: offset % 9,
    recentFatigueEma: 0.1,
    topicAge: offset,
  };
}

test('legacy neural model creation is deterministic for a fixed seed', () => {
  const a = createRandomNeuralModel(7);
  const b = createRandomNeuralModel(7);
  assert.deepEqual(a, b);
  const input: NeuralFeatureInput = {
    topicElo: 1100,
    conceptElo: 1050,
    questionElo: 1200,
    effectiveElo: 1080,
    topicRd: 180,
    conceptRd: 200,
    conceptRetrievability: 0.8,
    isMultiSelect: false,
    hasCode: true,
    questionComplexity: 0.4,
    recentAccuracyEma: 0.6,
    currentStreak: 2,
    recentFatigueEma: 0.1,
    topicAge: 12,
  };
  const pa = predictQuestionOutcome(a, input);
  const pb = predictQuestionOutcome(b, input);
  assert.equal(pa.prob, pb.prob);
  assert.equal(pa.timeMultiplier, pb.timeMultiplier);
  assert.deepEqual(pa.features, pb.features);
});

test('legacy cold-start neural model stays calibrated near its IRT prior', () => {
  const model = createRandomNeuralModel();
  const input: NeuralFeatureInput = {
    topicElo: 1000,
    conceptElo: 1000,
    questionElo: 1200,
    effectiveElo: 1000,
    topicRd: 220,
    conceptRd: 220,
    conceptRetrievability: 1,
    isMultiSelect: false,
    hasCode: false,
    questionComplexity: 0.3,
    recentAccuracyEma: 0.5,
    currentStreak: 0,
    recentFatigueEma: 0,
    topicAge: 0,
  };
  const pred = predictQuestionOutcome(model, input);
  const irt = computeIrtPriorProb(1000, 1200, false);
  assert.ok(Math.abs(pred.neuralDeltaLogit) < 0.6, 'delta too large at cold start');
  assert.ok(Math.abs(pred.prob - irt) < 0.12);
});

test('legacy extractFeatures returns 14 finite features clamped to [-3, 3]', () => {
  const insane: NeuralFeatureInput = {
    topicElo: Number.POSITIVE_INFINITY,
    conceptElo: Number.NaN,
    questionElo: -1e12,
    effectiveElo: 1e12,
    topicRd: -5000,
    conceptRd: 99999,
    conceptRetrievability: 42,
    isMultiSelect: true,
    hasCode: true,
    questionComplexity: -3,
    recentAccuracyEma: 5,
    currentStreak: -999,
    recentFatigueEma: -2,
    topicAge: -10,
  };
  const features = extractFeatures(insane);
  assert.equal(features.length, 14);
  for (const f of features) {
    assert.ok(Number.isFinite(f), `non-finite feature: ${f}`);
    assert.ok(f >= -3 && f <= 3, `out of range: ${f}`);
  }
  const pred = predictQuestionOutcome(createRandomNeuralModel(3), insane);
  assert.ok(Number.isFinite(pred.prob) && pred.prob > 0 && pred.prob < 1);
  assert.ok(pred.timeMultiplier >= 0.5 && pred.timeMultiplier <= 2.0);
  assert.ok(pred.neuralDeltaLogit >= -2.2 && pred.neuralDeltaLogit <= 2.2);
});

test('legacy neural IRT prior retains versioned 0.067 multi-select benchmark floor', () => {
  const single = computeIrtPriorProb(1000, 1000, false);
  const multi = computeIrtPriorProb(1000, 1000, true);
  assert.ok(Math.abs(single - 0.625) < 1e-9);
  assert.ok(Math.abs(multi - 0.5335) < 1e-9); // 0.067 + 0.933 * 0.5 (legacy baseline)
  assert.ok(computeIrtPriorProb(1000, 3000, false) >= 0.03);
  assert.ok(computeIrtPriorProb(3000, 1000, false) <= 0.98);
});

test('legacy online training reduces log-loss and Brier on a synthetic pattern', () => {
  const base: NeuralFeatureInput = {
    topicElo: 1200,
    conceptElo: 1200,
    questionElo: 1200,
    effectiveElo: 1200,
    topicRd: 120,
    conceptRd: 120,
    conceptRetrievability: 0.9,
    isMultiSelect: false,
    hasCode: true,
    questionComplexity: 0.4,
    recentAccuracyEma: 0.5,
    currentStreak: 0,
    recentFatigueEma: 0,
    topicAge: 10,
  };
  const codeInput = { ...base, isMultiSelect: false, hasCode: true };
  const multiInput = { ...base, isMultiSelect: true, hasCode: false };

  let model = createRandomNeuralModel(11);
  let irtSumBrier = 0;
  let irtSumLogLoss = 0;
  const samples = 400;

  for (let i = 0; i < samples / 2; i++) {
    for (const [input, y] of [
      [codeInput, true],
      [multiInput, false],
    ] as Array<[NeuralFeatureInput, boolean]>) {
      const pIrt = computeIrtPriorProb(input.effectiveElo, input.questionElo, input.isMultiSelect);
      irtSumBrier += (pIrt - (y ? 1 : 0)) ** 2;
      irtSumLogLoss += -(y ? Math.log(pIrt) : Math.log(1 - pIrt));
      model = trainNeuralModelStep(model, input, y, 1.0, 1.0);
    }
  }

  assert.equal(model.samplesTrained, samples);
  assert.ok(model.sumBrier / samples < irtSumBrier / samples);
  assert.ok(model.sumLogLoss / samples < irtSumLogLoss / samples);

  const frozen = createRandomNeuralModel(11);
  const snapshot = JSON.parse(JSON.stringify(frozen));
  trainNeuralModelStep(frozen, codeInput, true, 1.0, 1.0);
  assert.deepEqual(frozen, JSON.parse(JSON.stringify(snapshot)));
});

test('legacy pretrained model loads ASSISTments weights and reset deep-copies cleanly', () => {
  const model = createInitialNeuralModel();
  assert.equal(model.pretrainedSource, 'assistments-2009-real');
  assert.equal(model.driftGate, 1.0);
  assert.deepEqual(model.replayBuffer, []);
  assert.equal(model.w1.length, 16);
  assert.equal(model.w1[0].length, 14);
  assert.equal(model.w2.length, 2);

  const input = replayTestInput(0);
  const pred = predictQuestionOutcome(model, input);
  assert.ok(Math.abs(pred.neuralDeltaLogit) > 1e-6);
  assert.ok(Math.abs(pred.neuralDeltaLogit) <= 2.2);

  const reset = resetNeuralModelToHumanPrior();
  assert.deepEqual(reset, createInitialNeuralModel());
  const trained = trainNeuralModelStep(model, input, true, 1.0, 1.0);
  assert.notDeepEqual(reset, trained);
});

test('legacy replay buffer caps at 32 and LR decays over steps', () => {
  let model = createRandomNeuralModel(5);
  for (let i = 0; i < 50; i++) {
    model = trainNeuralModelStep(model, replayTestInput(i), i % 2 === 0, 1.0, 1.0);
  }
  assert.equal(model.samplesTrained, 50);
  assert.equal(model.replayBuffer?.length, 32);

  const rand = (() => {
    let a = 12345;
    return () => {
      a = (a * 1103515245 + 12345) & 0x7fffffff;
      return a / 0x7fffffff;
    };
  })();
  let decayed = createRandomNeuralModel(77);
  const deltas: number[] = [];
  let prevW2 = decayed.w2[0][0];
  for (let t = 0; t < 160; t++) {
    decayed = trainNeuralModelStep(
      decayed,
      replayTestInput(Math.floor(rand() * 1000)),
      rand() < 0.6,
      1.0,
      1.0
    );
    deltas.push(Math.abs(decayed.w2[0][0] - prevW2));
    prevW2 = decayed.w2[0][0];
  }
  const early = deltas.slice(0, 10).reduce((a, b) => a + b, 0) / 10;
  const late = deltas.slice(-10).reduce((a, b) => a + b, 0) / 10;
  assert.ok(late < early * 0.92);
});

test('legacy drift guard reacts to adversarial stream and stays high on calibrated stream', () => {
  let model = createInitialNeuralModel();
  const rand = (() => {
    let a = 987654321;
    return () => {
      a = (a * 1103515245 + 12345) & 0x7fffffff;
      return a / 0x7fffffff;
    };
  })();

  for (let i = 0; i < 30; i++) {
    const input = replayTestInput(Math.floor(rand() * 500));
    const pred = predictQuestionOutcome(model, input);
    model = trainNeuralModelStep(model, input, pred.prob < 0.5, 1.0, 1.0);
  }
  assert.ok((model.driftGate ?? 1.0) < 0.8);
  assert.ok((model.driftGate ?? 1.0) >= 0.15);

  let healthy = createInitialNeuralModel();
  const rand2 = (() => {
    let a = 555444333;
    return () => {
      a = (a * 1103515245 + 12345) & 0x7fffffff;
      return a / 0x7fffffff;
    };
  })();
  for (let i = 0; i < 40; i++) {
    const input = replayTestInput(Math.floor(rand2() * 500));
    const pred = predictQuestionOutcome(healthy, input);
    healthy = trainNeuralModelStep(healthy, input, rand2() < pred.prob, 1.0, 1.0);
  }
  assert.ok((healthy.driftGate ?? 1.0) >= 0.8);
});
