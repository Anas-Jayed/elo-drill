#!/usr/bin/env tsx
/**
 * Offline Calibration Recovery Simulation Gate (B-09 Stop-Condition — Opus Rounds 3 & 4).
 *
 * Tests 4 linked 10-question calibration forms sharing 3 anchor items (3 + 4*7 = 31 items)
 * across 50, 100, 200, and 2,000 blocks/form (500 replications), comparing:
 *   - Step 2: Marginal proportion matching (`fitDifficultiesMarginalProportion`)
 *   - Step 3 (Rest-Score EM / Direct Composite Score): `fitDifficultiesRestScoreEm`
 *     (exact aggregate-only `pi(i,s,x)` direct score without J-fold `Pr(S)` double-counting)
 *   - Raw Joint CL (diagnostic baseline): `fitDifficultiesCompositeLikelihood`
 *   - Oracle: Full-vector MML (theoretical efficiency ceiling; never stored in production)
 *
 * Programmatically asserts Opus Round 4's exact pass criteria:
 *   1. 2,000 blocks, each `b` bin: |bias| < 0.05 logit
 *   2. 100 blocks, `|b| <= 1`: RMSE <= 0.40 logit
 *   3. Step 3 vs Oracle: RMSE <= 1.10x
 *   4. 95% parametric bootstrap CI coverage: 92%–97%
 *   5. Structural count invariants on every simulated form:
 *      `sum_i n(i,s,1) === s * N_s` and empty `(s=0, x=1)` / `(s=10, x=0)`.
 * Plus 6 separate robustness stress tests.
 */
import {
  bootstrapCalibrationUncertainty,
  buildCalibrationGrid,
  createSeededRng,
  fitDifficultiesCompositeLikelihood,
  fitDifficultiesMarginalProportion,
  fitDifficultiesOracleMml,
  fitDifficultiesRestScoreEm,
  NATURAL_LOGIT_TO_ELO,
  simulateLinkedFormBlocks,
  validateFormCountInvariants,
  type LinkedFormSpec,
} from '../src/engine/calibrationEstimator';

// 4 linked 10-item forms sharing 3 anchors (items 0, 1, 2) -> 31 total items
const FORMS: LinkedFormSpec[] = [
  { formId: 'f01', itemIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
  { formId: 'f02', itemIndices: [0, 1, 2, 10, 11, 12, 13, 14, 15, 16] },
  { formId: 'f03', itemIndices: [0, 1, 2, 17, 18, 19, 20, 21, 22, 23] },
  { formId: 'f04', itemIndices: [0, 1, 2, 24, 25, 26, 27, 28, 29, 30] },
];

// True difficulties spanning Easy (-1.2), Medium (0.0), Hard (+1.4 ~ 1443 Elo)
// Anchors at [-0.8, 0.0, +0.8]; each form has 7 items across [-1.2, -0.7, -0.3, 0.0, 0.4, 0.9, 1.4]
const TRUE_B: number[] = [
  -0.8, 0.0, 0.8,
  -1.2, -0.7, -0.3, 0.0, 0.4, 0.9, 1.4,
  -1.2, -0.7, -0.3, 0.0, 0.4, 0.9, 1.4,
  -1.2, -0.7, -0.3, 0.0, 0.4, 0.9, 1.4,
  -1.2, -0.7, -0.3, 0.0, 0.4, 0.9, 1.4,
];

// 4-option single-select (c = 0.25) except 2 multi-select items per form (c = 0.10)
const TRUE_C: number[] = TRUE_B.map((_, i) => (i >= 3 && (i - 3) % 7 >= 5 ? 0.1 : 0.25));
const SINGLE_ALL_C: number[] = TRUE_B.map(() => 0.25);

const GRID = buildCalibrationGrid();

interface RepStats {
  rmseAll: number;
  rmseMid: number; // |b| <= 1
  rmseHardSingle: number; // b >= 1.3 & c = 0.25
  rmseNonAnchorAvg: number; // non-anchor |b| <= 0.5
  maxBinAbsBias: number;
  binBiases: Record<string, number>;
  meanBias: number;
}

function summarizeReplications(
  estimates: number[][],
  trueB: readonly number[],
  cVec: readonly number[]
): RepStats {
  const R = estimates.length;
  const M = trueB.length;
  let sqAll = 0;
  let nAll = 0;
  let sqMid = 0;
  let nMid = 0;
  let sqHard = 0;
  let nHard = 0;
  let sqAvg = 0;
  let nAvg = 0;
  let sumBiasAll = 0;

  const binErr = new Map<string, { sum: number; n: number }>();

  for (let i = 0; i < M; i++) {
    const key = trueB[i].toFixed(1);
    const bucket = binErr.get(key) ?? { sum: 0, n: 0 };
    for (let r = 0; r < R; r++) {
      const err = estimates[r][i] - trueB[i];
      sqAll += err * err;
      nAll += 1;
      sumBiasAll += err;
      bucket.sum += err;
      bucket.n += 1;
      if (Math.abs(trueB[i]) <= 1.0 + 1e-9) {
        sqMid += err * err;
        nMid += 1;
      }
      if (i >= 3 && trueB[i] >= 1.3 && Math.abs(cVec[i] - 0.25) < 1e-6) {
        sqHard += err * err;
        nHard += 1;
      }
      if (i >= 3 && Math.abs(trueB[i]) <= 0.5 && Math.abs(cVec[i] - 0.25) < 1e-6) {
        sqAvg += err * err;
        nAvg += 1;
      }
    }
    binErr.set(key, bucket);
  }

  let maxBinAbsBias = 0;
  const binBiases: Record<string, number> = {};
  for (const [key, { sum, n }] of [...binErr.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const mean = sum / Math.max(1, n);
    binBiases[key] = mean;
    if (Math.abs(mean) > maxBinAbsBias) maxBinAbsBias = Math.abs(mean);
  }

  return {
    rmseAll: Math.sqrt(sqAll / Math.max(1, nAll)),
    rmseMid: Math.sqrt(sqMid / Math.max(1, nMid)),
    rmseHardSingle: Math.sqrt(sqHard / Math.max(1, nHard)),
    rmseNonAnchorAvg: Math.sqrt(sqAvg / Math.max(1, nAvg)),
    maxBinAbsBias,
    binBiases,
    meanBias: sumBiasAll / Math.max(1, nAll),
  };
}

function runMainBenchmark(
  blocksPerForm: number,
  reps: number,
  cVec: readonly number[],
  options: { includeOracle: boolean; rawJointClReps?: number; seed: number }
) {
  const rng = createSeededRng(options.seed);
  const step2Est: number[][] = [];
  const step3Est: number[][] = [];
  const oracleEst: number[][] = [];
  const rawClEst: number[][] = [];
  const rawClLimit = options.rawJointClReps ?? 0;

  for (let r = 0; r < reps; r++) {
    const sim = simulateLinkedFormBlocks({
      forms: FORMS,
      blocksPerForm,
      trueB: TRUE_B,
      trueC: cVec,
      rng,
    });
    for (const fc of sim.countsList) {
      const inv = validateFormCountInvariants(fc);
      if (!inv.ok) throw new Error(`Count invariant violation at rep ${r}: ${inv.errors.join('; ')}`);
    }
    step2Est.push(fitDifficultiesMarginalProportion(FORMS, sim.countsList, cVec, GRID).b);
    step3Est.push(fitDifficultiesRestScoreEm(FORMS, sim.countsList, cVec, GRID, 5.0, 30).b);
    if (options.includeOracle) {
      oracleEst.push(fitDifficultiesOracleMml(FORMS, sim.rawForms, cVec, GRID, 5.0, 50).b);
    }
    if (r < rawClLimit) {
      rawClEst.push(fitDifficultiesCompositeLikelihood(FORMS, sim.countsList, cVec, GRID, 5.0, 50).b);
    }
  }

  return {
    step2: summarizeReplications(step2Est, TRUE_B, cVec),
    step3: summarizeReplications(step3Est, TRUE_B, cVec),
    oracle: options.includeOracle ? summarizeReplications(oracleEst, TRUE_B, cVec) : null,
    rawJointCl: rawClLimit > 0 ? summarizeReplications(rawClEst, TRUE_B, cVec) : null,
  };
}

function runBootstrapCoverageCheck(blocksPerForm: number, trials: number, bootDraws: number, seed: number) {
  const rng = createSeededRng(seed);
  let coveredStep2 = 0;
  let coveredStep3 = 0;
  let totalChecked = 0;
  const priorB = TRUE_B.map(() => 0);

  for (let t = 0; t < trials; t++) {
    const sim = simulateLinkedFormBlocks({
      forms: FORMS,
      blocksPerForm,
      trueB: TRUE_B,
      trueC: SINGLE_ALL_C,
      rng,
    });
    const b2 = bootstrapCalibrationUncertainty({
      forms: FORMS,
      formCountsList: sim.countsList,
      itemGuessing: SINGLE_ALL_C,
      estimator: 'marginal',
      priorB,
      priorSd: 0.7,
      bootstrapDraws: bootDraws,
      grid: GRID,
      seed: seed + 10_000 + t * 97,
    });
    const b3 = bootstrapCalibrationUncertainty({
      forms: FORMS,
      formCountsList: sim.countsList,
      itemGuessing: SINGLE_ALL_C,
      estimator: 'rest_score_em',
      priorB,
      priorSd: 0.7,
      bootstrapDraws: bootDraws,
      grid: GRID,
      seed: seed + 20_000 + t * 97,
    });
    for (let i = 0; i < TRUE_B.length; i++) {
      if (Math.abs(TRUE_B[i]) > 1.0 + 1e-9) continue;
      if (TRUE_B[i] >= b2.ci95LowB[i] && TRUE_B[i] <= b2.ci95HighB[i]) coveredStep2 += 1;
      if (TRUE_B[i] >= b3.ci95LowB[i] && TRUE_B[i] <= b3.ci95HighB[i]) coveredStep3 += 1;
      totalChecked += 1;
    }
  }

  return {
    step2CoveragePct: (100 * coveredStep2) / Math.max(1, totalChecked),
    step3CoveragePct: (100 * coveredStep3) / Math.max(1, totalChecked),
    totalChecked,
  };
}

function runStressSuite(blocksPerForm: number, reps: number, seed: number) {
  const scenarios: Array<{
    name: string;
    opts: Omit<Parameters<typeof simulateLinkedFormBlocks>[0], 'forms' | 'blocksPerForm' | 'trueB' | 'rng'>;
  }> = [
    { name: 'Shifted pop mean (+0.5)', opts: { trueC: SINGLE_ALL_C, popMean: 0.5, popSd: 1.25 } },
    { name: 'Narrow pop SD (1.0 vs 1.25)', opts: { trueC: SINGLE_ALL_C, popMean: 0.0, popSd: 1.0 } },
    {
      name: 'Varying a ~ [0.7..1.3]',
      opts: {
        trueC: SINGLE_ALL_C,
        trueA: TRUE_B.map((_, i) => 0.7 + ((i * 7) % 13) * 0.05),
      },
    },
    { name: 'Wrong c (true 0.20 vs 0.25)', opts: { trueC: TRUE_B.map(() => 0.2) } },
    { name: '5% random clickers', opts: { trueC: SINGLE_ALL_C, randomClickerRate: 0.05 } },
    {
      name: '1 locally-dependent pair (SD 1.0)',
      opts: { trueC: SINGLE_ALL_C, dependentPair: { itemA: 3, itemB: 4, sharedSd: 1.0 } },
    },
  ];

  const rows: Array<{ name: string; step2: RepStats; step3: RepStats }> = [];
  for (let idx = 0; idx < scenarios.length; idx++) {
    const sc = scenarios[idx];
    const rng = createSeededRng(seed + idx * 1009);
    const s2: number[][] = [];
    const s3: number[][] = [];
    for (let r = 0; r < reps; r++) {
      const sim = simulateLinkedFormBlocks({
        forms: FORMS,
        blocksPerForm,
        trueB: TRUE_B,
        ...sc.opts,
        rng,
      });
      // Always fit assuming canonical c = 0.25 and N(0, 1.25^2)
      s2.push(fitDifficultiesMarginalProportion(FORMS, sim.countsList, SINGLE_ALL_C, GRID).b);
      s3.push(fitDifficultiesRestScoreEm(FORMS, sim.countsList, SINGLE_ALL_C, GRID, 5.0, 25).b);
    }
    rows.push({
      name: sc.name,
      step2: summarizeReplications(s2, TRUE_B, SINGLE_ALL_C),
      step3: summarizeReplications(s3, TRUE_B, SINGLE_ALL_C),
    });
  }
  return rows;
}

function fmtElo(logits: number): string {
  return `${(logits * NATURAL_LOGIT_TO_ELO).toFixed(1)} Elo`;
}

function main() {
  const t0 = Date.now();
  const reps = Number(process.env.CALIB_REPS ?? 500);
  const oracleReps = Math.min(reps, Number(process.env.CALIB_ORACLE_REPS ?? 500));
  const rawClReps = Math.min(reps, Number(process.env.CALIB_RAW_CL_REPS ?? 50));
  const bootTrials = Number(process.env.CALIB_BOOT_TRIALS ?? 120);
  const bootDraws = Number(process.env.CALIB_BOOT_DRAWS ?? 120);
  const stressReps = Number(process.env.CALIB_STRESS_REPS ?? 200);

  console.log(
    `=== ELO Drill Calibration Recovery Simulation Gate (reps=${reps}, oracleReps=${oracleReps}, boot=${bootTrials}x${bootDraws}) ===\n`
  );

  let rmse100Step3 = NaN;
  let rmse100Step2 = NaN;
  let ratio100Step3 = NaN;
  let ratio200Step3 = NaN;

  // 1. Main recovery across 50 / 100 / 200 blocks (all single-select c = 0.25)
  for (const N of [50, 100, 200]) {
    const runOracleInline = oracleReps === reps;
    const res = runMainBenchmark(N, reps, SINGLE_ALL_C, {
      includeOracle: runOracleInline,
      rawJointClReps: rawClReps,
      seed: 1000 + N,
    });
    const oracleRes = runOracleInline
      ? res
      : runMainBenchmark(N, oracleReps, SINGLE_ALL_C, {
          includeOracle: true,
          seed: 5000 + N,
        });
    const ratio3 = oracleRes.oracle ? oracleRes.step3.rmseMid / oracleRes.oracle.rmseMid : NaN;
    const ratio2 = oracleRes.oracle ? oracleRes.step2.rmseMid / oracleRes.oracle.rmseMid : NaN;
    const ratioRaw =
      res.rawJointCl && oracleRes.oracle
        ? res.rawJointCl.rmseMid / oracleRes.oracle.rmseMid
        : NaN;

    if (N === 100) {
      rmse100Step2 = res.step2.rmseMid;
      rmse100Step3 = res.step3.rmseMid;
      ratio100Step3 = ratio3;
    }
    if (N === 200) {
      ratio200Step3 = ratio3;
    }

    console.log(`[N = ${N} blocks/form | ${reps} reps (oracle ${oracleReps} reps, rawCL ${rawClReps} reps)]`);
    console.log(
      `  Step 2 (marginal)    : RMSE(|b|<=1)=${res.step2.rmseMid.toFixed(4)} (${fmtElo(res.step2.rmseMid)}) | AvgItem=${fmtElo(res.step2.rmseNonAnchorAvg)} | Hard(1443)=${fmtElo(res.step2.rmseHardSingle)} | vsOracle=${ratio2.toFixed(3)}x`
    );
    console.log(
      `  Step 3 (RestScoreEM) : RMSE(|b|<=1)=${res.step3.rmseMid.toFixed(4)} (${fmtElo(res.step3.rmseMid)}) | AvgItem=${fmtElo(res.step3.rmseNonAnchorAvg)} | Hard(1443)=${fmtElo(res.step3.rmseHardSingle)} | vsOracle=${ratio3.toFixed(3)}x`
    );
    if (res.rawJointCl) {
      console.log(
        `  Raw Joint CL (ref)   : RMSE(|b|<=1)=${res.rawJointCl.rmseMid.toFixed(4)} (${fmtElo(res.rawJointCl.rmseMid)}) | Hard(1443)=${fmtElo(res.rawJointCl.rmseHardSingle)} | vsOracle=${ratioRaw.toFixed(3)}x [overfits 10x Pr(S)]`
      );
    }
    if (oracleRes.oracle) {
      console.log(
        `  Oracle (MML vector)  : RMSE(|b|<=1)=${oracleRes.oracle.rmseMid.toFixed(4)} (${fmtElo(oracleRes.oracle.rmseMid)}) | AvgItem=${fmtElo(oracleRes.oracle.rmseNonAnchorAvg)} | Hard(1443)=${fmtElo(oracleRes.oracle.rmseHardSingle)}`
      );
    }
  }

  // 2. Large-sample consistency gate (2,000 blocks/form, full reps, mixed c=0.25/0.10)
  const large = runMainBenchmark(2000, reps, TRUE_C, { includeOracle: false, seed: 9001 });
  console.log(`\n[Consistency Gate: N = 2,000 blocks/form, ${reps} reps, mixed c=0.25/0.10]`);
  console.log(`  Step 2 max |bin bias| = ${large.step2.maxBinAbsBias.toFixed(4)} logit (pass < 0.05)`);
  console.log(`  Step 3 max |bin bias| = ${large.step3.maxBinAbsBias.toFixed(4)} logit (pass < 0.05)`);
  console.log(
    `  Step 3 per-bin biases : ${Object.entries(large.step3.binBiases)
      .map(([k, v]) => `b=${k}:${v >= 0 ? '+' : ''}${v.toFixed(4)}`)
      .join(' | ')}`
  );

  // 3. 95% parametric bootstrap CI coverage gate
  const boot = runBootstrapCoverageCheck(100, bootTrials, bootDraws, 7777);
  console.log(
    `\n[Bootstrap 95% CI Coverage Gate: N = 100, ${bootTrials} trials x ${bootDraws} draws, ${boot.totalChecked} intervals]`
  );
  console.log(`  Step 2 coverage = ${boot.step2CoveragePct.toFixed(1)}% (target 92–97%)`);
  console.log(`  Step 3 coverage = ${boot.step3CoveragePct.toFixed(1)}% (target 92–97%)`);

  // 4. Separate robustness stress tests (N = 200)
  console.log(`\n[Robustness Stress Tests (N = 200 blocks/form, ${stressReps} reps) — reported separately]`);
  const stresses = runStressSuite(200, stressReps, 4242);
  for (const row of stresses) {
    console.log(
      `  ${row.name.padEnd(34)} | Step2: bias=${row.step2.meanBias >= 0 ? '+' : ''}${row.step2.meanBias.toFixed(3)} RMSE=${row.step2.rmseMid.toFixed(3)} | Step3: bias=${row.step3.meanBias >= 0 ? '+' : ''}${row.step3.meanBias.toFixed(3)} RMSE=${row.step3.rmseMid.toFixed(3)}`
    );
  }

  // 5. Formal pass/fail gate assertion
  const gates = [
    {
      name: 'Gate 1: 2,000 blocks max |bin bias| < 0.05 logit',
      pass: large.step3.maxBinAbsBias < 0.05 && large.step2.maxBinAbsBias < 0.05,
      detail: `Step2=${large.step2.maxBinAbsBias.toFixed(4)}, Step3=${large.step3.maxBinAbsBias.toFixed(4)}`,
    },
    {
      name: 'Gate 2: 100 blocks |b|<=1 RMSE <= 0.40 logit',
      pass: rmse100Step3 <= 0.4 && rmse100Step2 <= 0.4,
      detail: `Step2=${rmse100Step2.toFixed(4)}, Step3=${rmse100Step3.toFixed(4)}`,
    },
    {
      name: 'Gate 3: Step 3 vs Oracle RMSE <= 1.10x',
      pass: ratio100Step3 <= 1.1 && ratio200Step3 <= 1.1,
      detail: `N100=${ratio100Step3.toFixed(3)}x, N200=${ratio200Step3.toFixed(3)}x`,
    },
    {
      name: 'Gate 4: 95% bootstrap CI coverage in 92–97%',
      pass:
        boot.step2CoveragePct >= 92 &&
        boot.step2CoveragePct <= 97 &&
        boot.step3CoveragePct >= 92 &&
        boot.step3CoveragePct <= 97,
      detail: `Step2=${boot.step2CoveragePct.toFixed(1)}%, Step3=${boot.step3CoveragePct.toFixed(1)}%`,
    },
  ];

  console.log('\n=== Opus Round 4 Simulation Gate Verdict ===');
  let allPassed = true;
  for (const g of gates) {
    console.log(`  [${g.pass ? 'PASS' : 'FAIL'}] ${g.name} (${g.detail})`);
    if (!g.pass) allPassed = false;
  }
  console.log(`\nElapsed: ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  if (!allPassed) {
    process.exitCode = 1;
  }
}

main();
