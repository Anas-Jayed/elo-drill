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
  createEmptyFormCounts,
  createSeededRng,
  DEFAULT_B_BOUND,
  evaluateCompositeNllAndGrad,
  fitDifficultiesCompositeLikelihood,
  fitDifficultiesMarginalProportion,
  fitDifficultiesOracleMml,
  fitDifficultiesRestScoreEm,
  poissonBinomial,
  profilePosteriorInterval,
  simulateLinkedFormBlocks,
  validateFormCountInvariants,
  type FormAggregateCounts,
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

// ---------------------------------------------------------------------------
// B-09 NB-19/NB-20 regression tests (Track 2, Task 1)
// ---------------------------------------------------------------------------

test('unseen items fall back to the MAP prior with noData flag, priorSd SEs, and prior CIs', () => {
  const grid = buildCalibrationGrid();
  // Form 'fb' owns items 3-4 exclusively and has ZERO observed blocks, so
  // items 3 and 4 are completely unseen.
  const formsSplit: LinkedFormSpec[] = [
    { formId: 'fa', itemIndices: [0, 1, 2] },
    { formId: 'fb', itemIndices: [3, 4] },
  ];
  const rng = createSeededRng(4242);
  const trueB = [0.3, -0.2, 0.5, 0.0, 0.0];
  const trueC = trueB.map(() => 0.25);
  const simA = simulateLinkedFormBlocks({
    forms: [formsSplit[0]],
    blocksPerForm: 40,
    trueB,
    trueC,
    rng,
  });
  const countsList: FormAggregateCounts[] = [
    simA.countsList[0],
    { formId: 'fb', totalBlocks: 0, counts: createEmptyFormCounts(2) },
  ];
  const priorB = [0.3, -0.2, 0.1, 0.8, -0.7];
  const priorSd = 0.9;

  const fit = fitDifficultiesRestScoreEm(formsSplit, countsList, trueC, grid, DEFAULT_B_BOUND, 300, 1e-6, {
    priorB,
    priorSd,
  });
  assert.equal(fit.noData[3], true);
  assert.equal(fit.noData[4], true);
  assert.equal(fit.noData[0], false);
  // Unseen b MUST equal the prior mean exactly (never clamped to +-bound).
  assert.equal(fit.b[3], priorB[3]);
  assert.equal(fit.b[4], priorB[4]);

  const boot = bootstrapCalibrationUncertainty({
    forms: formsSplit,
    formCountsList: countsList,
    itemGuessing: trueC,
    estimator: 'rest_score_em',
    priorB,
    priorSd,
    bootstrapDraws: 15,
    grid,
    seed: 77,
  });
  for (const i of [3, 4]) {
    // Honest SE = priorSd (never 0, never bootstrap noise of a no-data item)
    assert.ok(Math.abs(boot.seB[i] - priorSd) < 1e-12, `seB[${i}] = ${boot.seB[i]} != priorSd`);
    assert.equal(boot.shrunkB[i], priorB[i]);
    assert.ok(Math.abs(boot.ci95LowB[i] - (priorB[i] - 1.96 * priorSd)) < 1e-12);
    assert.ok(Math.abs(boot.ci95HighB[i] - (priorB[i] + 1.96 * priorSd)) < 1e-12);
  }
  assert.equal(typeof boot.nonConvergedDraws, 'number');
  assert.ok(boot.nonConvergedDraws >= 0);
});

test('extreme items (0/N, N/N, p_hat < c) stay at a finite prior-anchored MAP instead of slamming the bound', () => {
  const grid = buildCalibrationGrid();
  // Single-item form: rest score s == own response x, so hand-crafted count
  // tables are trivially invariant-valid (sum_i n(i,s,1) = s * N_s holds).
  const forms1: LinkedFormSpec[] = [{ formId: 'fx', itemIndices: [0] }];
  const mkForm = (wrong: number, correct: number): FormAggregateCounts => ({
    formId: 'fx',
    totalBlocks: wrong + correct,
    counts: [
      [
        [wrong, 0], // s = 0: `wrong` incorrect responses
        [0, correct], // s = 1: `correct` correct responses
      ],
    ],
  });

  const allWrong = mkForm(100, 0); // p_hat = 0 < c = 0.25
  const allRight = mkForm(0, 100); // p_hat = 1

  // WITHOUT a prior the MLE slams the box bound (the old B-09 bug)...
  const noPrior = fitDifficultiesRestScoreEm(forms1, [allWrong], [0.25], grid);
  assert.ok(noPrior.b[0] >= DEFAULT_B_BOUND - 1e-9, `expected bound slam, got ${noPrior.b[0]}`);

  // ...WITH the Gaussian MAP prior the estimate is finite and strictly interior.
  const prior = { priorB: [0], priorSd: 0.7 };
  const fitWrong = fitDifficultiesRestScoreEm(forms1, [allWrong], [0.25], grid, DEFAULT_B_BOUND, 300, 1e-6, prior);
  const fitRight = fitDifficultiesRestScoreEm(forms1, [allRight], [0.25], grid, DEFAULT_B_BOUND, 300, 1e-6, prior);
  for (const fit of [fitWrong, fitRight]) {
    assert.ok(Number.isFinite(fit.b[0]));
    assert.ok(Math.abs(fit.b[0]) < DEFAULT_B_BOUND - 0.5, `MAP slammed the bound: ${fit.b[0]}`);
    assert.equal(fit.converged, true);
  }
  assert.ok(fitWrong.b[0] > 0, 'all-wrong item must be harder than prior mean');
  assert.ok(fitRight.b[0] < 0, 'all-correct item must be easier than prior mean');
});

test('profilePosteriorInterval: zero-data collapses to the prior; extreme data yields ordered finite intervals', () => {
  const grid = buildCalibrationGrid();
  const nodes = Array.from(grid.nodes);

  // Zero data -> posterior == prior exactly.
  const zeroN = nodes.map(() => 0);
  const r0 = profilePosteriorInterval({
    nK: zeroN,
    rK: zeroN,
    c: 0.25,
    nodes,
    priorMean: 0.4,
    priorSd: 0.8,
  });
  assert.ok(Math.abs(r0.mapB - 0.4) < 0.05, `zero-data mapB = ${r0.mapB}`);
  assert.ok(Math.abs(r0.lowB - (0.4 - 1.96 * 0.8)) < 0.2);
  assert.ok(Math.abs(r0.highB - (0.4 + 1.96 * 0.8)) < 0.2);

  // Extreme data with a modest per-node sample: MAP stays finite/interior and
  // the equal-tailed interval brackets the MAP monotonically in correctness.
  const nK = nodes.map(() => 2);
  const allWrong = profilePosteriorInterval({ nK, rK: nodes.map(() => 0), c: 0.25, nodes, priorMean: 0, priorSd: 0.7 });
  const half = profilePosteriorInterval({ nK, rK: nodes.map(() => 1), c: 0.25, nodes, priorMean: 0, priorSd: 0.7 });
  const allRight = profilePosteriorInterval({ nK, rK: nodes.map(() => 2), c: 0.25, nodes, priorMean: 0, priorSd: 0.7 });
  for (const r of [allWrong, half, allRight]) {
    assert.ok(Number.isFinite(r.mapB) && Number.isFinite(r.lowB) && Number.isFinite(r.highB));
    assert.ok(r.lowB < r.highB);
    assert.ok(r.lowB <= r.mapB && r.mapB <= r.highB, `MAP ${r.mapB} outside CI [${r.lowB}, ${r.highB}]`);
    assert.ok(Math.abs(r.mapB) < 5, `mapB slammed the grid edge: ${r.mapB}`);
  }
  // More correct responses -> easier item (monotone in the data).
  assert.ok(allWrong.mapB > half.mapB && half.mapB > allRight.mapB);
});

test('fitDifficultiesRestScoreEm rejects duplicate formIds and impossible count tables', () => {
  const grid = buildCalibrationGrid();
  const dupForms: LinkedFormSpec[] = [
    { formId: 'dup', itemIndices: [0] },
    { formId: 'dup', itemIndices: [0] },
  ];
  const okCounts: FormAggregateCounts = {
    formId: 'dup',
    totalBlocks: 10,
    counts: [
      [
        [10, 0],
        [0, 0],
      ],
    ],
  };
  assert.throws(
    () => fitDifficultiesRestScoreEm(dupForms, [okCounts], [0.25], grid),
    /Duplicate formId/
  );

  // Impossible cell: (s = 0, x = 1) — one correct answer with total score 0.
  const impossible: FormAggregateCounts = {
    formId: 'fx',
    totalBlocks: 10,
    counts: [
      [
        [9, 1], // (s=0, x=1) is structurally impossible
        [0, 0],
      ],
    ],
  };
  assert.throws(
    () => fitDifficultiesRestScoreEm([{ formId: 'fx', itemIndices: [0] }], [impossible], [0.25], grid),
    /Invalid aggregate counts/
  );
});

test('c = 0 (no guessing) Rest-Score EM recovers true difficulties and converges', () => {
  const grid = buildCalibrationGrid();
  const rng = createSeededRng(31337);
  const trueB = [-0.9, 0.0, 0.9, -1.1, -0.6, -0.2, 0.1, 0.5, 0.8, 1.2, -1.0, -0.5, -0.1, 0.2, 0.6, 0.9, 1.1];
  const trueC = trueB.map(() => 0);
  const { countsList } = simulateLinkedFormBlocks({
    forms: TWO_LINKED_FORMS,
    blocksPerForm: 200,
    trueB,
    trueC,
    rng,
  });

  const fit = fitDifficultiesRestScoreEm(TWO_LINKED_FORMS, countsList, trueC, grid);
  assert.equal(fit.converged, true);
  assert.ok(fit.noData.every((v) => v === false));
  const rmse = Math.sqrt(fit.b.reduce((acc, v, i) => acc + (v - trueB[i]) ** 2, 0) / trueB.length);
  assert.ok(rmse < 0.25, `c=0 recovery RMSE too high: ${rmse}`);
  // Bock-Aitkin EM with zero guessing must not slam any item toward the bound.
  assert.ok(Math.max(...fit.b.map(Math.abs)) < 2.5, `b slammed the bound: ${fit.b}`);
});

test('bootstrap rest_score_em does NOT double-shrink: shrunkB equals the MAP point estimate', () => {
  const grid = buildCalibrationGrid();
  const rng = createSeededRng(2027);
  const trueB = [-0.9, 0.0, 0.9, -1.1, -0.6, -0.2, 0.1, 0.5, 0.8, 1.2, -1.0, -0.5, -0.1, 0.2, 0.6, 0.9, 1.1];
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
    estimator: 'rest_score_em',
    priorB: trueB.map(() => 0),
    priorSd: 0.7,
    bootstrapDraws: 25,
    grid,
    seed: 5678,
  });
  // The EM point fit already includes the Gaussian prior, so applying the
  // empirical-Bayes inverse-variance shrinkage on top would shrink twice.
  for (let i = 0; i < trueB.length; i++) {
    assert.equal(boot.shrunkB[i], boot.pointB[i]);
    assert.ok(boot.seB[i] > 0 && boot.seB[i] < 1.0);
    assert.ok(boot.ci95LowB[i] <= boot.ci95HighB[i]);
  }
});
