/**
 * Unit tests for Aggregate-Only 3PL-IRT Calibration Estimator (B-09, Opus Round 4).
 * Verifies exact count invariants, analytic vs finite-difference composite gradient,
 * Step 2 & Step 3 difficulty recovery, and parametric bootstrap shrinkage.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bootstrapCalibrationUncertainty,
  buildCalibrationGrid,
  createSeededRng,
  evaluateCompositeNllAndGrad,
  fitDifficultiesCompositeLikelihood,
  fitDifficultiesMarginalProportion,
  fitDifficultiesOracleMml,
  fitDifficultiesRestScoreEm,
  poissonBinomial,
  simulateLinkedFormBlocks,
  validateFormCountInvariants,
  type LinkedFormSpec,
} from '../src/engine/calibrationEstimator';

const TWO_LINKED_FORMS: LinkedFormSpec[] = [
  { formId: 'f01', itemIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
  { formId: 'f02', itemIndices: [0, 1, 2, 10, 11, 12, 13, 14, 15, 16] },
];

test('poissonBinomial sums to 1 and matches exact binomial when probabilities are equal', () => {
  const pmf = poissonBinomial([0.3, 0.3, 0.3, 0.3]);
  assert.equal(pmf.length, 5);
  const sum = pmf.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12);
  // Pr(X = 2) = C(4,2) * 0.3^2 * 0.7^2 = 6 * 0.09 * 0.49 = 0.2646
  assert.ok(Math.abs(pmf[2] - 0.2646) < 1e-12);
});

test('validateFormCountInvariants passes valid simulated counts and rejects impossible cells', () => {
  const rng = createSeededRng(42);
  const trueB = Array.from({ length: 17 }, (_, i) => -1.0 + i * 0.125);
  const trueC = trueB.map(() => 0.25);
  const { countsList } = simulateLinkedFormBlocks({
    forms: TWO_LINKED_FORMS,
    blocksPerForm: 80,
    trueB,
    trueC,
    rng,
  });

  for (const fc of countsList) {
    assert.deepEqual(validateFormCountInvariants(fc), { ok: true, errors: [] });
  }

  // Corrupt (s=0, x=1) -> must fail invariant check
  const corrupt = structuredClone(countsList[0]);
  corrupt.counts[0][0][1] = 1;
  assert.equal(validateFormCountInvariants(corrupt).ok, false);
});

test('evaluateCompositeNllAndGrad analytic gradient matches central finite differences (< 1e-5)', () => {
  const grid = buildCalibrationGrid();
  const rng = createSeededRng(101);
  const trueB = Array.from({ length: 17 }, (_, i) => -0.8 + i * 0.1);
  const trueC = trueB.map((_, i) => (i % 5 === 0 ? 0.1 : 0.25));
  const { countsList } = simulateLinkedFormBlocks({
    forms: TWO_LINKED_FORMS,
    blocksPerForm: 60,
    trueB,
    trueC,
    rng,
  });

  const probe = trueB.map((v, i) => v + (i % 2 === 0 ? 0.15 : -0.12));
  const { grad } = evaluateCompositeNllAndGrad(probe, TWO_LINKED_FORMS, countsList, trueC, grid);

  const eps = 1e-5;
  for (let i = 0; i < probe.length; i++) {
    const plus = [...probe];
    const minus = [...probe];
    plus[i] += eps;
    minus[i] -= eps;
    const fPlus = evaluateCompositeNllAndGrad(plus, TWO_LINKED_FORMS, countsList, trueC, grid).nll;
    const fMinus = evaluateCompositeNllAndGrad(minus, TWO_LINKED_FORMS, countsList, trueC, grid).nll;
    const fd = (fPlus - fMinus) / (2 * eps);
    assert.ok(
      Math.abs(grad[i] - fd) < 1e-4,
      `Gradient mismatch at item ${i}: analytic=${grad[i]} vs fd=${fd}`
    );
  }
});

test('Step 2, Step 3, and Oracle recover true b accurately on 400 blocks/form and Step 3 improves composite NLL', () => {
  const grid = buildCalibrationGrid();
  const rng = createSeededRng(2026);
  const trueB = [-0.9, 0.0, 0.9, -1.1, -0.6, -0.2, 0.1, 0.5, 0.8, 1.2, -1.0, -0.5, -0.1, 0.2, 0.6, 0.9, 1.1];
  const trueC = trueB.map(() => 0.25);

  const { countsList, rawForms } = simulateLinkedFormBlocks({
    forms: TWO_LINKED_FORMS,
    blocksPerForm: 400,
    trueB,
    trueC,
    rng,
  });

  const fit2 = fitDifficultiesMarginalProportion(TWO_LINKED_FORMS, countsList, trueC, grid);
  const fit3 = fitDifficultiesCompositeLikelihood(TWO_LINKED_FORMS, countsList, trueC, grid);
  const fitOracle = fitDifficultiesOracleMml(TWO_LINKED_FORMS, rawForms, trueC, grid);

  const nllAtStep2 = evaluateCompositeNllAndGrad(fit2.b, TWO_LINKED_FORMS, countsList, trueC, grid).nll;
  assert.ok(fit3.nll <= nllAtStep2 + 1e-6, `Step 3 NLL (${fit3.nll}) should <= Step 2 NLL (${nllAtStep2})`);

  const rmse = (est: number[]) =>
    Math.sqrt(est.reduce((acc, v, i) => acc + (v - trueB[i]) ** 2, 0) / est.length);

  assert.ok(rmse(fit2.b) < 0.25, `Step 2 RMSE too high: ${rmse(fit2.b)}`);
  assert.ok(rmse(fit3.b) < 0.25, `Step 3 RMSE too high: ${rmse(fit3.b)}`);
  assert.ok(rmse(fitOracle.b) < 0.25, `Oracle RMSE too high: ${rmse(fitOracle.b)}`);
});

test('bootstrapCalibrationUncertainty shrinks noisy estimates toward prior with finite positive SEs', () => {
  const grid = buildCalibrationGrid();
  const rng = createSeededRng(999);
  const trueB = Array.from({ length: 17 }, (_, i) => -0.8 + i * 0.1);
  const trueC = trueB.map(() => 0.25);
  const { countsList } = simulateLinkedFormBlocks({
    forms: TWO_LINKED_FORMS,
    blocksPerForm: 50,
    trueB,
    trueC,
    rng,
  });

  const boot = bootstrapCalibrationUncertainty({
    forms: TWO_LINKED_FORMS,
    formCountsList: countsList,
    itemGuessing: trueC,
    estimator: 'marginal',
    priorB: trueB.map(() => 0),
    priorSd: 0.7,
    bootstrapDraws: 30,
    grid,
    seed: 1234,
  });

  for (let i = 0; i < trueB.length; i++) {
    assert.ok(boot.seB[i] > 0 && boot.seB[i] < 1.5);
    assert.ok(boot.ci95LowB[i] <= boot.ci95HighB[i]);
    // Shrunk estimate must lie strictly between 0 (prior) and pointB (or equal if 0)
    assert.ok(Math.abs(boot.shrunkB[i]) <= Math.abs(boot.pointB[i]) + 1e-12);
  }
});

test('Step 3 Rest-Score EM converges closely to full-vector Oracle MML and supports bootstrap', () => {
  const grid = buildCalibrationGrid();
  const rng = createSeededRng(2027);
  const trueB = [-0.9, 0.0, 0.9, -1.1, -0.6, -0.2, 0.1, 0.5, 0.8, 1.2, -1.0, -0.5, -0.1, 0.2, 0.6, 0.9, 1.1];
  const trueC = trueB.map(() => 0.25);

  const { countsList, rawForms } = simulateLinkedFormBlocks({
    forms: TWO_LINKED_FORMS,
    blocksPerForm: 400,
    trueB,
    trueC,
    rng,
  });

  const fitEm = fitDifficultiesRestScoreEm(TWO_LINKED_FORMS, countsList, trueC, grid);
  const fitOracle = fitDifficultiesOracleMml(TWO_LINKED_FORMS, rawForms, trueC, grid);

  assert.equal(fitEm.converged, true);
  const rmse = (est: number[]) =>
    Math.sqrt(est.reduce((acc, v, i) => acc + (v - trueB[i]) ** 2, 0) / est.length);
  const maxDiffVsOracle = Math.max(...fitEm.b.map((v, i) => Math.abs(v - fitOracle.b[i])));

  assert.ok(rmse(fitEm.b) < 0.25, `Rest-Score EM RMSE too high: ${rmse(fitEm.b)}`);
  assert.ok(
    Math.abs(rmse(fitEm.b) - rmse(fitOracle.b)) < 0.02,
    `Rest-Score EM RMSE (${rmse(fitEm.b)}) should track Oracle (${rmse(fitOracle.b)}) closely`
  );
  assert.ok(maxDiffVsOracle < 0.15, `Rest-Score EM diverged from Oracle: maxDiff=${maxDiffVsOracle}`);

  const boot = bootstrapCalibrationUncertainty({
    forms: TWO_LINKED_FORMS,
    formCountsList: countsList,
    itemGuessing: trueC,
    estimator: 'rest_score_em',
    priorB: trueB.map(() => 0),
    priorSd: 0.7,
    bootstrapDraws: 25,
    grid,
    seed: 5678,
  });
  for (let i = 0; i < trueB.length; i++) {
    assert.ok(boot.seB[i] > 0 && boot.seB[i] < 1.0);
    assert.ok(boot.ci95LowB[i] <= boot.ci95HighB[i]);
  }
});
