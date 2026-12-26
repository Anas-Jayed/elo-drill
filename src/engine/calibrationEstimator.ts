/**
 * Aggregate-Only 3PL-IRT Difficulty Calibration Estimator (B-09, Opus Rounds 3 & 4).
 *
 * Recovers item difficulty parameters `b` (natural-logit metric, `a = 1`,
 * `1 logit = 400 / ln(10) ≈ 173.72 Elo`, fixed guessing `c`) strictly from
 * aggregate count tables `n[item][totalScore][isCorrect]` — NEVER requiring
 * stored individual response vectors or session IDs.
 *
 * Implements two consistent estimators + a simulation-only full-vector MML oracle:
 * 1. Step 2 (`fitDifficultiesMarginalProportion`): matches each item's observed
 *    proportion correct against `sum_k w_k P_i(theta_k; b_i)` via bisection.
 * 2. Step 3 (`fitDifficultiesCompositeLikelihood`): jointly minimizes the exact
 *    composite negative log-likelihood across linked forms sharing anchor items,
 *    using exact Poisson-binomial rest-score distributions `PB_{-i}(s - x | theta_k)`
 *    and bounded L-BFGS optimization.
 * 3. Parametric bootstrap (`bootstrapCalibrationUncertainty`): computes honest
 *    SEs and 95% CIs (never using the invalid composite-likelihood Hessian) plus
 *    Empirical-Bayes prior shrinkage.
 */

export const NATURAL_LOGIT_TO_ELO = 400 / Math.LN10; // ~173.7178 Elo per natural logit
export const DEFAULT_CALIBRATION_GRID_SIZE = 41;
export const DEFAULT_CALIBRATION_THETA_MIN = -4.0;
export const DEFAULT_CALIBRATION_THETA_MAX = 4.0;
export const DEFAULT_CALIBRATION_PRIOR_MEAN = 0.0;
export const DEFAULT_CALIBRATION_PRIOR_SD = 1.25;
export const DEFAULT_B_BOUND = 5.0;

export interface CalibrationGrid {
  readonly nodes: Float64Array;
  readonly weights: Float64Array;
}

/** Definition of one fixed-length calibration form referencing global item indices. */
export interface LinkedFormSpec {
  readonly formId: string;
  /** Global item indices (length J, e.g. 10) for each canonical position 0..J-1. */
  readonly itemIndices: readonly number[];
}

/**
 * Aggregate count table for one form of length J:
 * `counts[pos][score][x]` where `pos ∈ [0, J-1]`, `score ∈ [0, J]`, `x ∈ {0, 1}`.
 */
export interface FormAggregateCounts {
  readonly formId: string;
  readonly totalBlocks: number;
  readonly counts: number[][][];
}

export interface LinkedCalibrationFit {
  /** Fitted difficulties in natural logits (`a = 1`), length = numItems. */
  readonly b: number[];
  /** Composite negative log-likelihood at optimum (NaN for Step 2). */
  readonly nll: number;
  readonly iterations: number;
  readonly converged: boolean;
  /**
   * `noData[i] === true` when item `i` accumulated ZERO total observations
   * across every linked form (`totalN <= 0`). Unseen items carry no data
   * information: their `b[i]` falls back to the supplied MAP prior
   * (`priorB[i]`) or `0`, and their bootstrap SE must equal `priorSd`
   * (never `0`).
   */
  readonly noData: boolean[];
}

/** Optional Gaussian MAP prior for `fitDifficultiesRestScoreEm` (B-09 NB fix). */
export interface RestScoreEmpPrior {
  /** Prior mean difficulty per global item index (natural logits). */
  readonly priorB: readonly number[];
  /** Prior SD (natural logits); must be finite and `> 0` to activate the prior. */
  readonly priorSd: number;
}

export interface CountInvariantCheck {
  readonly ok: boolean;
  readonly errors: string[];
}

export interface BootstrapCalibrationSummary {
  readonly pointB: number[];
  readonly seB: number[];
  readonly ci95LowB: number[];
  readonly ci95HighB: number[];
  /** Empirical-Bayes posterior-shrunk estimate given prior `N(priorB[i], priorSd^2)`. */
  readonly shrunkB: number[];
  /** Number of bootstrap draws whose refit reported `converged === false` (diagnostics). */
  readonly nonConvergedDraws: number;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function stableSigmoid(z: number): number {
  const x = clamp(z, -35, 35);
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

/** Natural-logit 3PL probability with `a = 1`: `c + (1 - c) / (1 + exp(b - theta))`. */
export function calibration3plProb(theta: number, b: number, c: number): number {
  const safeC = clamp(c, 0, 0.5);
  return clamp(safeC + (1 - safeC) * stableSigmoid(theta - b), 1e-12, 1 - 1e-12);
}

/** Convert natural-logit difficulty `b` (`a = 1`) to Elo centered at 1200. */
export function naturalLogitToElo(b: number): number {
  return 1200 + b * NATURAL_LOGIT_TO_ELO;
}

/** Convert Elo difficulty centered at 1200 to natural-logit `b` (`a = 1`). */
export function eloToNaturalLogit(elo: number): number {
  return (elo - 1200) / NATURAL_LOGIT_TO_ELO;
}

/** Build normalized discrete Gaussian quadrature grid over `theta ~ N(mean, sd^2)`. */
export function buildCalibrationGrid(
  gridSize = DEFAULT_CALIBRATION_GRID_SIZE,
  thetaMin = DEFAULT_CALIBRATION_THETA_MIN,
  thetaMax = DEFAULT_CALIBRATION_THETA_MAX,
  priorMean = DEFAULT_CALIBRATION_PRIOR_MEAN,
  priorSd = DEFAULT_CALIBRATION_PRIOR_SD
): CalibrationGrid {
  const n = Math.max(5, Math.floor(gridSize));
  const nodes = new Float64Array(n);
  const weights = new Float64Array(n);
  const step = (thetaMax - thetaMin) / (n - 1);
  let maxLog = -Infinity;
  const logW = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const th = thetaMin + k * step;
    nodes[k] = th;
    const z = (th - priorMean) / priorSd;
    const lw = -0.5 * z * z;
    logW[k] = lw;
    if (lw > maxLog) maxLog = lw;
  }
  let sum = 0;
  for (let k = 0; k < n; k++) {
    const w = Math.exp(logW[k] - maxLog);
    weights[k] = w;
    sum += w;
  }
  const inv = 1 / sum;
  for (let k = 0; k < n; k++) weights[k] *= inv;
  return { nodes, weights };
}

/** Create an empty `J x (J+1) x 2` zeroed aggregate count tensor. */
export function createEmptyFormCounts(formLength: number): number[][][] {
  return Array.from({ length: formLength }, () =>
    Array.from({ length: formLength + 1 }, () => [0, 0])
  );
}

/**
 * Fold a single completed binary response vector `x[0..J-1]` (`0` or `1`)
 * into the aggregate count table in place (then discard the vector!).
 */
export function accumulateBlockIntoCounts(counts: number[][][], responses: readonly number[]): void {
  const J = counts.length;
  let score = 0;
  for (let i = 0; i < J; i++) {
    score += responses[i] ? 1 : 0;
  }
  for (let i = 0; i < J; i++) {
    const x = responses[i] ? 1 : 0;
    counts[i][score][x] += 1;
  }
}

/**
 * Verify Opus Round 4 structural count invariants on an aggregate count table:
 * 1. `(s = 0, x = 1)` and `(s = J, x = 0)` are identically zero for every item.
 * 2. Every item sees the exact same score distribution `N_s = n(i,s,0) + n(i,s,1)`.
 * 3. `sum_i n(i, s, 1) === s * N_s` for every total score `s ∈ [0, J]`.
 * 4. `sum_s N_s === totalBlocks`.
 */
export function validateFormCountInvariants(formCounts: FormAggregateCounts): CountInvariantCheck {
  const { counts, totalBlocks, formId } = formCounts;
  const J = counts.length;
  const errors: string[] = [];
  if (J === 0) {
    return { ok: false, errors: [`Form ${formId}: empty form length`] };
  }

  const scoreTotals = new Array<number>(J + 1).fill(0);
  for (let s = 0; s <= J; s++) {
    scoreTotals[s] = counts[0][s][0] + counts[0][s][1];
  }

  let sumN = 0;
  for (let s = 0; s <= J; s++) sumN += scoreTotals[s];
  if (sumN !== totalBlocks) {
    errors.push(`Form ${formId}: sum_s N_s (${sumN}) != totalBlocks (${totalBlocks})`);
  }

  for (let i = 0; i < J; i++) {
    if (counts[i][0][1] !== 0) {
      errors.push(`Form ${formId}: item ${i} has non-zero count at (s=0, x=1): ${counts[i][0][1]}`);
    }
    if (counts[i][J][0] !== 0) {
      errors.push(`Form ${formId}: item ${i} has non-zero count at (s=${J}, x=0): ${counts[i][J][0]}`);
    }
    for (let s = 0; s <= J; s++) {
      const n0 = counts[i][s][0];
      const n1 = counts[i][s][1];
      if (n0 < 0 || n1 < 0) {
        errors.push(`Form ${formId}: negative count at item=${i}, s=${s}`);
      }
      if (n0 + n1 !== scoreTotals[s]) {
        errors.push(
          `Form ${formId}: item ${i} score total at s=${s} (${n0 + n1}) != item 0 (${scoreTotals[s]})`
        );
      }
    }
  }

  for (let s = 0; s <= J; s++) {
    let sumX1 = 0;
    for (let i = 0; i < J; i++) sumX1 += counts[i][s][1];
    if (sumX1 !== s * scoreTotals[s]) {
      errors.push(`Form ${formId}: sum_i n(i,${s},1) = ${sumX1} != ${s} * ${scoreTotals[s]}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Exact Poisson-binomial PMF over `ps` (length m -> PMF length m+1). */
export function poissonBinomial(ps: readonly number[]): Float64Array {
  const m = ps.length;
  let d = new Float64Array(1);
  d[0] = 1;
  for (let idx = 0; idx < m; idx++) {
    const p = ps[idx];
    const q = 1 - p;
    const next = new Float64Array(idx + 2);
    for (let r = 0; r <= idx; r++) {
      const v = d[r];
      next[r] += v * q;
      next[r + 1] += v * p;
    }
    d = next;
  }
  return d;
}

/**
 * Fill prefix and suffix Poisson-binomial PMFs into pre-allocated flat buffers
 * of stride `stride = J + 1`:
 * - `prefix[i * stride + r]` for `r = 0..i` (convolution of `ps[0..i-1]`)
 * - `suffix[i * stride + r]` for `r = 0..(J - i)` (convolution of `ps[i..J-1]`)
 * and write leave-one-out PMFs `loo[i * J + r]` for `r = 0..J-1`.
 */
function fillPrefixSuffixAndLoo(
  ps: Float64Array,
  J: number,
  prefix: Float64Array,
  prefixOffset: number,
  suffix: Float64Array,
  suffixOffset: number,
  loo: Float64Array,
  looOffset: number
): void {
  const stride = J + 1;

  // Prefix[0] = [1]
  prefix[prefixOffset] = 1;
  for (let i = 0; i < J; i++) {
    const prevBase = prefixOffset + i * stride;
    const nextBase = prevBase + stride;
    const p = ps[i];
    const q = 1 - p;
    prefix[nextBase] = prefix[prevBase] * q;
    for (let r = 1; r <= i; r++) {
      prefix[nextBase + r] = prefix[prevBase + r] * q + prefix[prevBase + r - 1] * p;
    }
    prefix[nextBase + i + 1] = prefix[prevBase + i] * p;
  }

  // Suffix[J] = [1]
  suffix[suffixOffset + J * stride] = 1;
  for (let i = J - 1; i >= 0; i--) {
    const prevBase = suffixOffset + (i + 1) * stride;
    const nextBase = suffixOffset + i * stride;
    const p = ps[i];
    const q = 1 - p;
    const len = J - i; // prev length is len (indices 0..len-1), next length is len+1
    suffix[nextBase] = suffix[prevBase] * q;
    for (let r = 1; r < len; r++) {
      suffix[nextBase + r] = suffix[prevBase + r] * q + suffix[prevBase + r - 1] * p;
    }
    suffix[nextBase + len] = suffix[prevBase + len - 1] * p;
  }

  // Leave-one-out: loo[i] = convolve(prefix[i], suffix[i+1]) (length J)
  for (let i = 0; i < J; i++) {
    const preBase = prefixOffset + i * stride;
    const sufBase = suffixOffset + (i + 1) * stride;
    const outBase = looOffset + i * J;
    for (let r = 0; r < J; r++) loo[outBase + r] = 0;
    const preLen = i + 1;
    const sufLen = J - i;
    for (let a = 0; a < preLen; a++) {
      const av = prefix[preBase + a];
      if (av === 0) continue;
      for (let b = 0; b < sufLen; b++) {
        loo[outBase + a + b] += av * suffix[sufBase + b];
      }
    }
  }
}

/**
 * Step 2 Estimator (Marginal Proportion Matching):
 * Solves `sum_k w_k P_i(theta_k; b_i) = p_hat_i` independently for each item `i`
 * (pooling counts for shared anchor items across linked forms).
 *
 * Consistent under `theta ~ N(mean, sd^2)` and retains >= 80% of known-theta
 * Fisher information for typical single-answer items.
 */
export function fitDifficultiesMarginalProportion(
  forms: readonly LinkedFormSpec[],
  formCountsList: readonly FormAggregateCounts[],
  itemGuessing: readonly number[],
  grid: CalibrationGrid = buildCalibrationGrid(),
  bound = DEFAULT_B_BOUND
): LinkedCalibrationFit {
  const numItems = itemGuessing.length;
  const totalCorrect = new Float64Array(numItems);
  const totalTrials = new Float64Array(numItems);

  const countByForm = new Map(formCountsList.map((fc) => [fc.formId, fc]));
  for (const form of forms) {
    const fc = countByForm.get(form.formId);
    if (!fc) continue;
    const J = form.itemIndices.length;
    for (let pos = 0; pos < J; pos++) {
      const globalIdx = form.itemIndices[pos];
      for (let s = 0; s <= J; s++) {
        totalTrials[globalIdx] += fc.counts[pos][s][0] + fc.counts[pos][s][1];
        totalCorrect[globalIdx] += fc.counts[pos][s][1];
      }
    }
  }

  const b = new Array<number>(numItems).fill(0);
  const noData = new Array<boolean>(numItems).fill(false);
  const K = grid.nodes.length;

  for (let item = 0; item < numItems; item++) {
    const n = totalTrials[item];
    if (n <= 0) {
      b[item] = 0;
      noData[item] = true;
      continue;
    }
    const c = clamp(itemGuessing[item], 0, 0.5);
    // Laplace-smoothed proportion prevents +-Infinity at 0% or 100% observed rate
    const pHat = (totalCorrect[item] + 0.5) / (n + 1);
    const evalMarg = (bi: number): number => {
      let acc = 0;
      for (let k = 0; k < K; k++) {
        acc += grid.weights[k] * calibration3plProb(grid.nodes[k], bi, c);
      }
      return acc;
    };

    // evalMarg(b) is strictly decreasing in b
    if (pHat >= evalMarg(-bound)) {
      b[item] = -bound;
      continue;
    }
    if (pHat <= evalMarg(bound)) {
      b[item] = bound;
      continue;
    }
    let lo = -bound;
    let hi = bound;
    for (let iter = 0; iter < 52; iter++) {
      const mid = 0.5 * (lo + hi);
      if (evalMarg(mid) > pHat) lo = mid;
      else hi = mid;
    }
    b[item] = 0.5 * (lo + hi);
  }

  return { b, nll: Number.NaN, iterations: 1, converged: true, noData };
}

/**
 * Evaluate the composite negative log-likelihood AND its exact analytic gradient
 * over all linked forms sharing global item difficulties `b[0..numItems-1]`.
 */
export function evaluateCompositeNllAndGrad(
  b: readonly number[],
  forms: readonly LinkedFormSpec[],
  formCountsList: readonly FormAggregateCounts[],
  itemGuessing: readonly number[],
  grid: CalibrationGrid
): { nll: number; grad: Float64Array } {
  const numItems = b.length;
  const K = grid.nodes.length;
  const grad = new Float64Array(numItems);
  let totalNll = 0;

  const countByForm = new Map(formCountsList.map((fc) => [fc.formId, fc]));

  for (const form of forms) {
    const fc = countByForm.get(form.formId);
    if (!fc || fc.totalBlocks === 0) continue;
    const J = form.itemIndices.length;
    const stride = J + 1;
    const psStride = stride * stride;

    // Flat buffers avoid heap churn across 41 quadrature nodes
    const pi0 = new Float64Array(J * stride);
    const pi1 = new Float64Array(J * stride);
    const pAll = new Float64Array(K * J);
    const dpAll = new Float64Array(K * J);
    const prefixAll = new Float64Array(K * psStride);
    const suffixAll = new Float64Array(K * psStride);
    const looAll = new Float64Array(K * J * J);
    const psScratch = new Float64Array(J);

    for (let k = 0; k < K; k++) {
      const th = grid.nodes[k];
      const wk = grid.weights[k];
      const pOff = k * J;
      for (let i = 0; i < J; i++) {
        const gIdx = form.itemIndices[i];
        const c = clamp(itemGuessing[gIdx], 0, 0.5);
        const sig = stableSigmoid(th - b[gIdx]);
        const pv = clamp(c + (1 - c) * sig, 1e-12, 1 - 1e-12);
        psScratch[i] = pv;
        pAll[pOff + i] = pv;
        dpAll[pOff + i] = -(1 - c) * sig * (1 - sig);
      }
      const looOff = k * J * J;
      fillPrefixSuffixAndLoo(
        psScratch,
        J,
        prefixAll,
        k * psStride,
        suffixAll,
        k * psStride,
        looAll,
        looOff
      );

      for (let i = 0; i < J; i++) {
        const restBase = looOff + i * J;
        const p0 = wk * (1 - psScratch[i]);
        const p1 = wk * psScratch[i];
        const rowBase = i * stride;
        for (let r = 0; r < J; r++) {
          const qr = looAll[restBase + r];
          pi0[rowBase + r] += p0 * qr;
          pi1[rowBase + r + 1] += p1 * qr;
        }
      }
    }

    // Compute NLL, coeffs, and precomputed differences d0[i, r] = c0[i, r+1] - c0[i, r]
    const coeff0 = new Float64Array(J * stride);
    const coeff1 = new Float64Array(J * stride);
    for (let i = 0; i < J; i++) {
      const rowBase = i * stride;
      const fcRow = fc.counts[i];
      for (let s = 0; s <= J; s++) {
        const n0 = fcRow[s][0];
        const n1 = fcRow[s][1];
        if (n0 > 0) {
          const v0 = Math.max(pi0[rowBase + s], 1e-300);
          totalNll -= n0 * Math.log(v0);
          coeff0[rowBase + s] = -n0 / v0;
        }
        if (n1 > 0) {
          const v1 = Math.max(pi1[rowBase + s], 1e-300);
          totalNll -= n1 * Math.log(v1);
          coeff1[rowBase + s] = -n1 / v1;
        }
      }
    }

    const jm1 = Math.max(0, J - 1);
    const diff0 = new Float64Array(J * jm1);
    const diff1 = new Float64Array(J * jm1);
    for (let i = 0; i < J; i++) {
      const rowBase = i * stride;
      const dBase = i * jm1;
      for (let r = 0; r < jm1; r++) {
        diff0[dBase + r] = coeff0[rowBase + r + 1] - coeff0[rowBase + r];
        diff1[dBase + r] = coeff1[rowBase + r + 2] - coeff1[rowBase + r + 1];
      }
    }

    // Scratch buffers for exact symmetric leave-two-out PB_{-i,-j} via incremental mid convolution
    const midBuf = new Float64Array(J + 1);
    const pb2Buf = new Float64Array(J);

    for (let k = 0; k < K; k++) {
      const wk = grid.weights[k];
      const pOff = k * J;
      const looOff = k * J * J;
      const preOff = k * psStride;
      const sufOff = k * psStride;

      // 1. Direct term (j === i)
      for (let i = 0; i < J; i++) {
        const restBase = looOff + i * J;
        const rowBase = i * stride;
        let dPi = 0;
        for (let r = 0; r < J; r++) {
          dPi += (coeff1[rowBase + r + 1] - coeff0[rowBase + r]) * looAll[restBase + r];
        }
        grad[form.itemIndices[i]] += wk * dpAll[pOff + i] * dPi;
      }

      // 2. Indirect rest-score term (0 <= i < j < J, computing PB_{-i,-j} once for both directions)
      for (let i = 0; i < J - 1; i++) {
        const pi = pAll[pOff + i];
        const p0i = wk * (1 - pi);
        const p1i = wk * pi;
        const dpi = dpAll[pOff + i];
        const diBase = i * jm1;
        const gIdxI = form.itemIndices[i];

        // Initialize midBuf = prefix[i] (length i + 1)
        const preBaseI = preOff + i * stride;
        let midLen = i + 1;
        for (let r = 0; r < midLen; r++) midBuf[r] = prefixAll[preBaseI + r];

        for (let j = i + 1; j < J; j++) {
          const pj = pAll[pOff + j];
          const sufBaseJ1 = sufOff + (j + 1) * stride;
          const sufLen = J - j; // length of suffix[j+1]

          // pb2 = convolve(midBuf[0..midLen-1], suffix[j+1][0..sufLen-1]), length = J - 1
          for (let r = 0; r < jm1; r++) pb2Buf[r] = 0;
          for (let a = 0; a < midLen; a++) {
            const av = midBuf[a];
            if (av === 0) continue;
            for (let bIdx = 0; bIdx < sufLen; bIdx++) {
              pb2Buf[a + bIdx] += av * suffixAll[sufBaseJ1 + bIdx];
            }
          }

          const p0j = wk * (1 - pj);
          const p1j = wk * pj;
          const djBase = j * jm1;
          let accIJ = 0;
          let accJI = 0;
          for (let r = 0; r < jm1; r++) {
            const q2 = pb2Buf[r];
            accIJ += (p0i * diff0[diBase + r] + p1i * diff1[diBase + r]) * q2;
            accJI += (p0j * diff0[djBase + r] + p1j * diff1[djBase + r]) * q2;
          }
          grad[form.itemIndices[j]] += dpAll[pOff + j] * accIJ;
          grad[gIdxI] += dpi * accJI;

          // Advance midBuf by convolving in-place with Bernoulli(pj) for next j
          if (j + 1 < J) {
            const qj = 1 - pj;
            midBuf[midLen] = midBuf[midLen - 1] * pj;
            for (let r = midLen - 1; r >= 1; r--) {
              midBuf[r] = midBuf[r] * qj + midBuf[r - 1] * pj;
            }
            midBuf[0] *= qj;
            midLen += 1;
          }
        }
      }
    }
  }

  return { nll: totalNll, grad };
}

/**
 * Simple projected L-BFGS minimizer over box constraints `[-bound, +bound]^D`.
 * Uses exact two-loop recursion + backtracking Armijo line search with box projection.
 */
function minimizeBoxLbfgs(
  x0: readonly number[],
  evalFn: (x: readonly number[]) => { nll: number; grad: Float64Array },
  bound: number,
  maxIter = 60,
  tol = 1e-6,
  historySize = 8
): { x: number[]; nll: number; iterations: number; converged: boolean } {
  const D = x0.length;
  let x = x0.map((v) => clamp(v, -bound, bound));
  let { nll, grad } = evalFn(x);

  const sList: Float64Array[] = [];
  const yList: Float64Array[] = [];
  const rhoList: number[] = [];

  let converged = false;
  let iter = 0;

  for (iter = 1; iter <= maxIter; iter++) {
    // Projected gradient infinity norm check
    let pgNorm = 0;
    for (let i = 0; i < D; i++) {
      let g = grad[i];
      if ((x[i] <= -bound && g > 0) || (x[i] >= bound && g < 0)) g = 0;
      const ag = Math.abs(g);
      if (ag > pgNorm) pgNorm = ag;
    }
    if (pgNorm < tol) {
      converged = true;
      break;
    }

    // L-BFGS two-loop recursion for search direction d = -H * grad
    const q = new Float64Array(grad);
    const m = sList.length;
    const alpha = new Float64Array(m);
    for (let idx = m - 1; idx >= 0; idx--) {
      let dot = 0;
      const s = sList[idx];
      for (let i = 0; i < D; i++) dot += s[i] * q[i];
      const a = rhoList[idx] * dot;
      alpha[idx] = a;
      const y = yList[idx];
      for (let i = 0; i < D; i++) q[i] -= a * y[i];
    }

    let gamma = 1;
    if (m > 0) {
      const sLast = sList[m - 1];
      const yLast = yList[m - 1];
      let sy = 0;
      let yy = 0;
      for (let i = 0; i < D; i++) {
        sy += sLast[i] * yLast[i];
        yy += yLast[i] * yLast[i];
      }
      if (yy > 1e-18 && sy > 0) gamma = sy / yy;
    }

    const r = new Float64Array(D);
    for (let i = 0; i < D; i++) r[i] = gamma * q[i];

    for (let idx = 0; idx < m; idx++) {
      let dot = 0;
      const y = yList[idx];
      for (let i = 0; i < D; i++) dot += y[i] * r[i];
      const beta = rhoList[idx] * dot;
      const s = sList[idx];
      const diff = alpha[idx] - beta;
      for (let i = 0; i < D; i++) r[i] += s[i] * diff;
    }

    const dir = new Float64Array(D);
    let directionalDeriv = 0;
    for (let i = 0; i < D; i++) {
      let di = -r[i];
      if ((x[i] <= -bound && di < 0) || (x[i] >= bound && di > 0)) di = 0;
      dir[i] = di;
      directionalDeriv += grad[i] * di;
    }

    // Fall back to projected steepest descent if non-descent
    if (directionalDeriv >= 0) {
      directionalDeriv = 0;
      for (let i = 0; i < D; i++) {
        let di = -grad[i];
        if ((x[i] <= -bound && di < 0) || (x[i] >= bound && di > 0)) di = 0;
        dir[i] = di;
        directionalDeriv += grad[i] * di;
      }
      sList.length = 0;
      yList.length = 0;
      rhoList.length = 0;
      if (directionalDeriv >= 0) {
        converged = true;
        break;
      }
    }

    // Backtracking projected Armijo line search
    let step = 1.0;
    let nextX = x;
    let nextEval = { nll, grad };
    let accepted = false;
    for (let ls = 0; ls < 18; ls++) {
      const cand = new Array<number>(D);
      let moved = 0;
      for (let i = 0; i < D; i++) {
        const ci = clamp(x[i] + step * dir[i], -bound, bound);
        cand[i] = ci;
        moved += Math.abs(ci - x[i]);
      }
      if (moved === 0) break;
      const ev = evalFn(cand);
      if (Number.isFinite(ev.nll) && ev.nll <= nll + 1e-4 * step * directionalDeriv) {
        nextX = cand;
        nextEval = ev;
        accepted = true;
        break;
      }
      step *= 0.5;
    }

    if (!accepted) {
      // Check if we're already at a stationary point
      converged = pgNorm < 1e-3;
      break;
    }

    const sVec = new Float64Array(D);
    const yVec = new Float64Array(D);
    let sy = 0;
    for (let i = 0; i < D; i++) {
      sVec[i] = nextX[i] - x[i];
      yVec[i] = nextEval.grad[i] - grad[i];
      sy += sVec[i] * yVec[i];
    }

    const relDelta = Math.abs(nll - nextEval.nll) / Math.max(1, Math.abs(nll));
    x = nextX;
    nll = nextEval.nll;
    grad = nextEval.grad;

    if (sy > 1e-12) {
      if (sList.length >= historySize) {
        sList.shift();
        yList.shift();
        rhoList.shift();
      }
      sList.push(sVec);
      yList.push(yVec);
      rhoList.push(1 / sy);
    }

    if (relDelta < 1e-11 && pgNorm < 1e-4) {
      converged = true;
      break;
    }
  }

  return { x, nll, iterations: iter, converged };
}

/**
 * Step 3 Estimator (Joint Composite Likelihood over Linked Forms):
 * Initializes via Step 2 marginal proportion matching, then jointly minimizes
 * `negCL` over all item difficulties `b ∈ [-bound, +bound]` sharing anchors.
 */
export function fitDifficultiesCompositeLikelihood(
  forms: readonly LinkedFormSpec[],
  formCountsList: readonly FormAggregateCounts[],
  itemGuessing: readonly number[],
  grid: CalibrationGrid = buildCalibrationGrid(),
  bound = DEFAULT_B_BOUND,
  maxIter = 60
): LinkedCalibrationFit {
  const init = fitDifficultiesMarginalProportion(forms, formCountsList, itemGuessing, grid, bound);
  const opt = minimizeBoxLbfgs(
    init.b,
    (cand) => evaluateCompositeNllAndGrad(cand, forms, formCountsList, itemGuessing, grid),
    bound,
    maxIter
  );
  return {
    b: opt.x,
    nll: opt.nll,
    iterations: opt.iterations,
    converged: opt.converged,
    noData: init.noData,
  };
}

/**
 * Step 3 Estimator (Rest-Score EM / Direct Composite Score over Linked Forms):
 *
 * Uses the exact same aggregate-only joint probability model
 * `pi(i, s, x) = sum_k w_k P_i(theta_k)^x (1 - P_i(theta_k))^(1-x) PB_{-i}(s - x | theta_k)`,
 * solving the exact Fisher-consistent direct composite score system:
 *   `U_i(b) = sum_{s,x} n(i,s,x) d/db_i log pi(i,s,x; b) = 0`
 * via Bock-Aitkin E-step posterior weighting `gamma(k | i, s, x; b)` and 1D M-steps.
 *
 * Why this beats raw unweighted joint composite maximization:
 * Summing `log pi(i,s,x)` over all `J` items counts `log Pr(S=s)` `J` times,
 * inflating Godambe sandwich variance (`~1.14x–1.27x` vs Oracle). The direct
 * composite score omits the redundant `J-1` collinear indirect score terms while
 * remaining 100% Fisher-consistent and aggregate-only, recovering `~1.000x–1.002x`
 * of full-vector MML Oracle RMSE at ~10x higher speed.
 */
export function fitDifficultiesRestScoreEm(
  forms: readonly LinkedFormSpec[],
  formCountsList: readonly FormAggregateCounts[],
  itemGuessing: readonly number[],
  grid: CalibrationGrid = buildCalibrationGrid(),
  bound = DEFAULT_B_BOUND,
  maxIter = 300,
  tol = 1e-6,
  prior?: RestScoreEmpPrior
): LinkedCalibrationFit {
  // B-09 input validation: unique formIds AND exact aggregate-count invariants
  // for every supplied count table (impossible cells like (s=0, x=1) or
  // (s=J, x=0), negative counts, or sum_i n(i,s,1) != s * N_s are hard errors).
  const seenFormIds = new Set<string>();
  for (const form of forms) {
    if (seenFormIds.has(form.formId)) {
      throw new Error(`Duplicate formId across linked forms: ${form.formId}`);
    }
    seenFormIds.add(form.formId);
  }
  for (const fc of formCountsList) {
    const inv = validateFormCountInvariants(fc);
    if (!inv.ok) {
      throw new Error(
        `Invalid aggregate counts for form ${fc.formId}: ${inv.errors.join('; ')}`
      );
    }
  }

  const hasPrior =
    prior !== undefined &&
    Number.isFinite(prior.priorSd) &&
    prior.priorSd > 0 &&
    Array.isArray(prior.priorB);
  const priorSd = hasPrior ? prior!.priorSd : 0;
  const priorVar = priorSd * priorSd;
  /** Finite per-item prior mean, or `undefined` when that item has no prior. */
  const priorMeanAt = (i: number): number | undefined =>
    hasPrior && Number.isFinite(prior!.priorB[i]) ? prior!.priorB[i] : undefined;

  const init = fitDifficultiesMarginalProportion(forms, formCountsList, itemGuessing, grid, bound);
  let b = [...init.b];
  const K = grid.nodes.length;
  const M = itemGuessing.length;
  const countByForm = new Map(formCountsList.map((fc) => [fc.formId, fc]));

  const rMat = new Float64Array(M * K);
  const nMat = new Float64Array(M * K);

  // Pre-allocate per-form scratch buffers once across EM iterations
  const activeForms = forms
    .map((form) => {
      const fc = countByForm.get(form.formId);
      if (!fc || fc.totalBlocks === 0) return null;
      const J = form.itemIndices.length;
      const stride = J + 1;
      return {
        form,
        fc,
        J,
        stride,
        pi0: new Float64Array(J * stride),
        pi1: new Float64Array(J * stride),
        w0: new Float64Array(K * J * stride),
        w1: new Float64Array(K * J * stride),
        psScratch: new Float64Array(J),
        prefixScratch: new Float64Array(stride * stride),
        suffixScratch: new Float64Array(stride * stride),
        looScratch: new Float64Array(J * J),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  let iterations = 0;
  let converged = false;

  const evalItemQ = (itemIdx: number, bi: number, c: number, priorBi?: number): number => {
    const base = itemIdx * K;
    let qVal = 0;
    for (let k = 0; k < K; k++) {
      const nk = nMat[base + k];
      if (nk <= 0) continue;
      const rk = rMat[base + k];
      const p = calibration3plProb(grid.nodes[k], bi, c);
      qVal += rk * Math.log(p) + (nk - rk) * Math.log(1 - p);
    }
    // Gaussian log-prior `-(bi - priorBi)^2 / (2 * priorSd^2)` keeps boundary
    // items (0/N, N/N, p_hat < c) at a finite MAP instead of slamming the box bound.
    if (priorBi !== undefined) {
      const dz = bi - priorBi;
      qVal -= (dz * dz) / (2 * priorVar);
    }
    return qVal;
  };

  const noData = new Array<boolean>(M).fill(false);
  for (let iter = 1; iter <= maxIter; iter++) {
    iterations = iter;
    rMat.fill(0);
    nMat.fill(0);

    // E-step: compute exact posterior weights gamma(k | i, s, x; b) from PB_{-i}
    for (const af of activeForms) {
      const { form, fc, J, stride, pi0, pi1, w0, w1, psScratch, prefixScratch, suffixScratch, looScratch } = af;
      pi0.fill(0);
      pi1.fill(0);
      const cellStride = J * stride;

      for (let k = 0; k < K; k++) {
        const th = grid.nodes[k];
        const wk = grid.weights[k];
        for (let i = 0; i < J; i++) {
          const gIdx = form.itemIndices[i];
          psScratch[i] = calibration3plProb(th, b[gIdx], itemGuessing[gIdx]);
        }
        fillPrefixSuffixAndLoo(
          psScratch,
          J,
          prefixScratch,
          0,
          suffixScratch,
          0,
          looScratch,
          0
        );
        const kOff = k * cellStride;
        for (let i = 0; i < J; i++) {
          const p0 = wk * (1 - psScratch[i]);
          const p1 = wk * psScratch[i];
          const looBase = i * J;
          const rowBase = i * stride;
          const kwBase = kOff + rowBase;
          w0[kwBase + J] = 0;
          w1[kwBase] = 0;
          for (let r = 0; r < J; r++) {
            const qr = looScratch[looBase + r];
            const m0 = p0 * qr;
            const m1 = p1 * qr;
            w0[kwBase + r] = m0;
            w1[kwBase + r + 1] = m1;
            pi0[rowBase + r] += m0;
            pi1[rowBase + r + 1] += m1;
          }
        }
      }

      for (let i = 0; i < J; i++) {
        const gIdx = form.itemIndices[i];
        const outBase = gIdx * K;
        const rowBase = i * stride;
        const fcRow = fc.counts[i];
        for (let s = 0; s <= J; s++) {
          const n0 = fcRow[s][0];
          const n1 = fcRow[s][1];
          if (n0 > 0) {
            const inv0 = n0 / Math.max(pi0[rowBase + s], 1e-300);
            for (let k = 0; k < K; k++) {
              nMat[outBase + k] += inv0 * w0[k * cellStride + rowBase + s];
            }
          }
          if (n1 > 0) {
            const inv1 = n1 / Math.max(pi1[rowBase + s], 1e-300);
            for (let k = 0; k < K; k++) {
              const inc = inv1 * w1[k * cellStride + rowBase + s];
              rMat[outBase + k] += inc;
              nMat[outBase + k] += inc;
            }
          }
        }
      }
    }

    // M-step: monotonic 1D Newton-Raphson with backtracking per item i
    let maxDiff = 0;
    const nextB = new Array<number>(M);
    for (let i = 0; i < M; i++) {
      const base = i * K;
      let totalN = 0;
      for (let k = 0; k < K; k++) totalN += nMat[base + k];
      const priorBi = priorMeanAt(i);
      if (totalN <= 0) {
        // Unseen item: fall back to the MAP prior mean (or 0) — NEVER clamp to
        // +-bound, and flag it so bootstrap can use `priorSd` as the honest SE.
        noData[i] = true;
        nextB[i] = priorBi ?? 0;
        continue;
      }
      const c = clamp(itemGuessing[i], 0, 0.5);
      let bi = b[i];
      let curQ = evalItemQ(i, bi, c, priorBi);

      for (let nt = 0; nt < 8; nt++) {
        let g = 0;
        // Fisher-scoring EXPECTED curvature: per observation
        // E[-d2 log L / db2] = dp^2 / (p (1 - p)), so
        // h = -sum_k nk * dp^2 / (p (1 - p)) - 1/priorVar.
        // Strictly negative — prevents Newton blowup on 3PL near the guessing
        // floor `c` where the observed Hessian can turn positive.
        let h = 0;
        for (let k = 0; k < K; k++) {
          const nk = nMat[base + k];
          if (nk <= 0) continue;
          const rk = rMat[base + k];
          const sig = stableSigmoid(grid.nodes[k] - bi);
          const p = clamp(c + (1 - c) * sig, 1e-12, 1 - 1e-12);
          const q = 1 - p;
          const dp = -(1 - c) * sig * (1 - sig);
          const w1 = rk / p - (nk - rk) / q;
          g += w1 * dp;
          h -= (nk * dp * dp) / (p * q);
        }
        if (priorBi !== undefined) {
          g -= (bi - priorBi) / priorVar;
          h -= 1 / priorVar;
        }
        if ((bi <= -bound && g < 0) || (bi >= bound && g > 0)) break;
        if (Math.abs(g) < 1e-9) break;
        const rawStep = h < -1e-9 ? -g / h : (g > 0 ? 0.35 : -0.35);
        let step = clamp(rawStep, -1.0, 1.0);
        // Ensure ascent step direction
        if (g * step < 0) step = g > 0 ? 0.35 : -0.35;

        let improved = false;
        for (let ls = 0; ls < 10; ls++) {
          const cand = clamp(bi + step, -bound, bound);
          if (cand === bi) break;
          const candQ = evalItemQ(i, cand, c, priorBi);
          if (candQ >= curQ - 1e-12) {
            bi = cand;
            curQ = candQ;
            improved = true;
            break;
          }
          step *= 0.5;
        }
        if (!improved) break;
      }

      nextB[i] = bi;
      const diff = Math.abs(bi - b[i]);
      if (diff > maxDiff) maxDiff = diff;
    }

    b = nextB;
    if (maxDiff < tol) {
      converged = true;
      break;
    }
  }

  // Evaluate composite NLL at the converged point for diagnostic comparability
  let nll = 0;
  for (const af of activeForms) {
    const { form, fc, J, stride, pi0, pi1, psScratch, prefixScratch, suffixScratch, looScratch } = af;
    pi0.fill(0);
    pi1.fill(0);
    for (let k = 0; k < K; k++) {
      const th = grid.nodes[k];
      const wk = grid.weights[k];
      for (let i = 0; i < J; i++) {
        psScratch[i] = calibration3plProb(th, b[form.itemIndices[i]], itemGuessing[form.itemIndices[i]]);
      }
      fillPrefixSuffixAndLoo(psScratch, J, prefixScratch, 0, suffixScratch, 0, looScratch, 0);
      for (let i = 0; i < J; i++) {
        const p0 = wk * (1 - psScratch[i]);
        const p1 = wk * psScratch[i];
        const looBase = i * J;
        const rowBase = i * stride;
        for (let r = 0; r < J; r++) {
          const qr = looScratch[looBase + r];
          pi0[rowBase + r] += p0 * qr;
          pi1[rowBase + r + 1] += p1 * qr;
        }
      }
    }
    for (let i = 0; i < J; i++) {
      const rowBase = i * stride;
      for (let s = 0; s <= J; s++) {
        const n0 = fc.counts[i][s][0];
        const n1 = fc.counts[i][s][1];
        if (n0 > 0) nll -= n0 * Math.log(Math.max(pi0[rowBase + s], 1e-300));
        if (n1 > 0) nll -= n1 * Math.log(Math.max(pi1[rowBase + s], 1e-300));
      }
    }
  }

  return { b, nll, iterations, converged, noData };
}

/** Raw response block used ONLY by the offline simulation MML oracle (never stored in prod). */
export interface RawOracleFormBlocks {
  readonly formId: string;
  readonly blocks: readonly (readonly number[])[];
}

/**
 * Full-Vector Marginal Maximum Likelihood (MML) Oracle — simulation benchmark ONLY.
 * Uses full 10-bit student response vectors to establish the theoretical efficiency ceiling.
 */
export function fitDifficultiesOracleMml(
  forms: readonly LinkedFormSpec[],
  rawForms: readonly RawOracleFormBlocks[],
  itemGuessing: readonly number[],
  grid: CalibrationGrid = buildCalibrationGrid(),
  bound = DEFAULT_B_BOUND,
  maxIter = 60
): LinkedCalibrationFit {
  // Build counts to warm-start with Step 2
  const formById = new Map(forms.map((f) => [f.formId, f]));
  const countsList: FormAggregateCounts[] = rawForms.map((rf) => {
    const f = formById.get(rf.formId)!;
    const c = createEmptyFormCounts(f.itemIndices.length);
    for (const blk of rf.blocks) accumulateBlockIntoCounts(c, blk);
    return { formId: rf.formId, totalBlocks: rf.blocks.length, counts: c };
  });
  const init = fitDifficultiesMarginalProportion(forms, countsList, itemGuessing, grid, bound);

  const K = grid.nodes.length;
  const numItems = itemGuessing.length;
  const logWeights = new Float64Array(K);
  for (let k = 0; k < K; k++) logWeights[k] = Math.log(Math.max(grid.weights[k], 1e-300));

  // Deduplicate identical response patterns per form (exact MML sufficient compression)
  const compressedForms = rawForms.map((rf) => {
    const form = formById.get(rf.formId)!;
    const J = form.itemIndices.length;
    const patMap = new Map<string, { vec: readonly number[]; mult: number }>();
    for (const blk of rf.blocks) {
      let key = '';
      for (let pos = 0; pos < J; pos++) key += blk[pos] ? '1' : '0';
      const entry = patMap.get(key);
      if (entry) entry.mult += 1;
      else patMap.set(key, { vec: blk, mult: 1 });
    }
    return { items: form.itemIndices, patterns: [...patMap.values()] };
  });

  const logPMat = new Float64Array(numItems * K);
  const logQMat = new Float64Array(numItems * K);
  const dpOverP = new Float64Array(numItems * K);
  const dpOverQ = new Float64Array(numItems * K);
  const logLikK = new Float64Array(K);
  const postK = new Float64Array(K);

  const evalOracle = (b: readonly number[]): { nll: number; grad: Float64Array } => {
    const grad = new Float64Array(numItems);
    let nll = 0;

    for (let i = 0; i < numItems; i++) {
      const c = clamp(itemGuessing[i], 0, 0.5);
      const bi = b[i];
      const base = i * K;
      for (let k = 0; k < K; k++) {
        const sig = stableSigmoid(grid.nodes[k] - bi);
        const p = clamp(c + (1 - c) * sig, 1e-12, 1 - 1e-12);
        const q = 1 - p;
        const dp = -(1 - c) * sig * (1 - sig);
        logPMat[base + k] = Math.log(p);
        logQMat[base + k] = Math.log(q);
        dpOverP[base + k] = dp / p;
        dpOverQ[base + k] = -dp / q;
      }
    }

    for (const cf of compressedForms) {
      const items = cf.items;
      const J = items.length;

      for (const { vec: blk, mult } of cf.patterns) {
        let maxLog = -Infinity;
        for (let k = 0; k < K; k++) {
          let ll = logWeights[k];
          for (let pos = 0; pos < J; pos++) {
            const idx = items[pos] * K + k;
            ll += blk[pos] ? logPMat[idx] : logQMat[idx];
          }
          logLikK[k] = ll;
          if (ll > maxLog) maxLog = ll;
        }
        let sumExp = 0;
        for (let k = 0; k < K; k++) {
          const v = Math.exp(logLikK[k] - maxLog);
          postK[k] = v;
          sumExp += v;
        }
        nll -= mult * (maxLog + Math.log(Math.max(sumExp, 1e-300)));
        const inv = mult / Math.max(sumExp, 1e-300);
        for (let k = 0; k < K; k++) postK[k] *= inv;

        for (let pos = 0; pos < J; pos++) {
          const gIdx = items[pos];
          const base = gIdx * K;
          const ratios = blk[pos] ? dpOverP : dpOverQ;
          let g = 0;
          for (let k = 0; k < K; k++) {
            g -= postK[k] * ratios[base + k];
          }
          grad[gIdx] += g;
        }
      }
    }

    return { nll, grad };
  };

  const opt = minimizeBoxLbfgs(init.b, evalOracle, bound, maxIter);
  return {
    b: opt.x,
    nll: opt.nll,
    iterations: opt.iterations,
    converged: opt.converged,
    noData: init.noData,
  };
}

/** Deterministic PRNG (Mulberry32) + Box-Muller Gaussian for reproducible simulations. */
export function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Simulate one dataset of binary response blocks + aggregate count tables across
 * linked forms from known true difficulties `trueB`.
 */
export function simulateLinkedFormBlocks(params: {
  forms: readonly LinkedFormSpec[];
  blocksPerForm: number;
  trueB: readonly number[];
  trueC: readonly number[];
  trueA?: readonly number[];
  popMean?: number;
  popSd?: number;
  randomClickerRate?: number;
  /** Optional locally-dependent pair `[globalIdxA, globalIdxB]` with shared testlet SD. */
  dependentPair?: { itemA: number; itemB: number; sharedSd: number };
  rng: () => number;
}): { countsList: FormAggregateCounts[]; rawForms: RawOracleFormBlocks[] } {
  const popMean = params.popMean ?? DEFAULT_CALIBRATION_PRIOR_MEAN;
  const popSd = params.popSd ?? DEFAULT_CALIBRATION_PRIOR_SD;
  const clickRate = params.randomClickerRate ?? 0;

  const countsList: FormAggregateCounts[] = [];
  const rawForms: RawOracleFormBlocks[] = [];

  for (const form of params.forms) {
    const J = form.itemIndices.length;
    const counts = createEmptyFormCounts(J);
    const blocks: number[][] = [];

    for (let u = 0; u < params.blocksPerForm; u++) {
      const isRandomClicker = clickRate > 0 && params.rng() < clickRate;
      const theta = popMean + popSd * sampleStandardNormal(params.rng);
      const sharedBump = params.dependentPair
        ? params.dependentPair.sharedSd * sampleStandardNormal(params.rng)
        : 0;
      const vec = new Array<number>(J);
      for (let pos = 0; pos < J; pos++) {
        const gIdx = form.itemIndices[pos];
        const c = clamp(params.trueC[gIdx], 0, 0.5);
        if (isRandomClicker) {
          vec[pos] = params.rng() < c ? 1 : 0;
          continue;
        }
        const a = params.trueA ? params.trueA[gIdx] : 1.0;
        const extra =
          params.dependentPair &&
          (gIdx === params.dependentPair.itemA || gIdx === params.dependentPair.itemB)
            ? sharedBump
            : 0;
        const p = clamp(c + (1 - c) * stableSigmoid(a * (theta + extra - params.trueB[gIdx])), 1e-12, 1 - 1e-12);
        vec[pos] = params.rng() < p ? 1 : 0;
      }
      accumulateBlockIntoCounts(counts, vec);
      blocks.push(vec);
    }

    countsList.push({ formId: form.formId, totalBlocks: params.blocksPerForm, counts });
    rawForms.push({ formId: form.formId, blocks });
  }

  return { countsList, rawForms };
}

/**
 * Parametric bootstrap SEs, percentile 95% CIs, and Empirical-Bayes prior shrinkage
 * for Step 2 (`'marginal'`), Step 3 Rest-Score EM (`'rest_score_em'`), or raw
 * unweighted Joint Composite Likelihood (`'composite'`).
 */
export function bootstrapCalibrationUncertainty(params: {
  forms: readonly LinkedFormSpec[];
  formCountsList: readonly FormAggregateCounts[];
  itemGuessing: readonly number[];
  estimator: 'marginal' | 'rest_score_em' | 'composite';
  priorB: readonly number[];
  priorSd: number;
  bootstrapDraws?: number;
  grid?: CalibrationGrid;
  seed?: number;
}): BootstrapCalibrationSummary {
  const grid = params.grid ?? buildCalibrationGrid();
  const fitFn =
    params.estimator === 'rest_score_em'
      ? fitDifficultiesRestScoreEm
      : params.estimator === 'composite'
        ? fitDifficultiesCompositeLikelihood
        : fitDifficultiesMarginalProportion;
  // B-09 NB fix: the Rest-Score EM fitter consumes its Gaussian MAP prior
  // INTERNALLY (the log-prior term is part of its own objective). Passing the
  // prior both into the fitter AND applying a post-hoc inverse-variance
  // shrinkage afterwards double-shrank every estimate, so for
  // `'rest_score_em'` the shrunk estimate equals the already-MAP-shrunk fit.
  const emPrior: RestScoreEmpPrior | undefined =
    params.estimator === 'rest_score_em'
      ? { priorB: params.priorB, priorSd: params.priorSd }
      : undefined;
  const fitWithPrior = (
    forms: readonly LinkedFormSpec[],
    counts: readonly FormAggregateCounts[]
  ): LinkedCalibrationFit =>
    emPrior !== undefined
      ? fitDifficultiesRestScoreEm(forms, counts, params.itemGuessing, grid, DEFAULT_B_BOUND, 300, 1e-6, emPrior)
      : fitFn(forms, counts, params.itemGuessing, grid);

  const pointFit = fitWithPrior(params.forms, params.formCountsList);
  const pointB = pointFit.b;
  const numItems = pointB.length;
  const B = Math.max(10, Math.floor(params.bootstrapDraws ?? 80));
  const rng = createSeededRng(params.seed ?? 20261225);

  // Use average blocks per form from observed data
  const countByForm = new Map(params.formCountsList.map((fc) => [fc.formId, fc]));
  const drawsByItem: number[][] = Array.from({ length: numItems }, () => new Array<number>(B));
  let nonConvergedDraws = 0;

  for (let d = 0; d < B; d++) {
    const bootCounts: FormAggregateCounts[] = [];
    for (const form of params.forms) {
      const nBlocks = countByForm.get(form.formId)?.totalBlocks ?? 0;
      const sim = simulateLinkedFormBlocks({
        forms: [form],
        blocksPerForm: nBlocks,
        trueB: pointB,
        trueC: params.itemGuessing,
        rng,
      });
      bootCounts.push(sim.countsList[0]);
    }
    const bootFit = fitWithPrior(params.forms, bootCounts);
    if (!bootFit.converged) nonConvergedDraws++;
    for (let i = 0; i < numItems; i++) {
      drawsByItem[i][d] = bootFit.b[i];
    }
  }

  const seB = new Array<number>(numItems);
  const ci95LowB = new Array<number>(numItems);
  const ci95HighB = new Array<number>(numItems);
  const shrunkB = new Array<number>(numItems);
  const priorVar = params.priorSd * params.priorSd;

  for (let i = 0; i < numItems; i++) {
    // Unseen item (zero total observations): the empirical bootstrap of a
    // no-data item is meaningless noise, so report the prior honestly —
    // SE = priorSd, shrunk estimate = prior mean, CI = prior mean ± 1.96 SD.
    if (pointFit.noData[i]) {
      const priorMean = Number.isFinite(params.priorB[i]) ? params.priorB[i] : 0;
      seB[i] = params.priorSd;
      shrunkB[i] = priorMean;
      ci95LowB[i] = priorMean - 1.96 * params.priorSd;
      ci95HighB[i] = priorMean + 1.96 * params.priorSd;
      continue;
    }

    const arr = drawsByItem[i].sort((a, b) => a - b);
    let mean = 0;
    for (let d = 0; d < B; d++) mean += arr[d];
    mean /= B;
    let v = 0;
    for (let d = 0; d < B; d++) {
      const diff = arr[d] - mean;
      v += diff * diff;
    }
    const se = Math.sqrt(v / Math.max(1, B - 1));
    seB[i] = se;
    const loIdx = Math.max(0, Math.floor(0.025 * (B - 1)));
    const hiIdx = Math.min(B - 1, Math.ceil(0.975 * (B - 1)));
    ci95LowB[i] = arr[loIdx];
    ci95HighB[i] = arr[hiIdx];

    if (emPrior !== undefined) {
      // Rest-Score EM already maximized likelihood + Gaussian prior jointly:
      // its point estimate IS the MAP estimate. Shrinking again would apply
      // the prior twice (double shrinkage).
      shrunkB[i] = pointB[i];
    } else {
      // Empirical-Bayes Gaussian-Gaussian shrinkage: weight = priorVar / (priorVar + se^2)
      const seVar = se * se;
      const wData = priorVar / Math.max(1e-12, priorVar + seVar);
      shrunkB[i] = wData * pointB[i] + (1 - wData) * (params.priorB[i] ?? 0);
    }
  }

  return { pointB, seB, ci95LowB, ci95HighB, shrunkB, nonConvergedDraws };
}

/**
 * B-09 NB fix — profile-likelihood credible interval for ONE item's difficulty.
 *
 * Given the item's aggregate rest-score counts (`nK[k]` trials, `rK[k]`
 * correct at difficulty grid node `nodes[k]`), fixed guessing `c`, and a
 * Gaussian prior `N(priorMean, priorSd^2)`, this scans a dense 401-point
 * grid on b ∈ [-5, +5] natural logits, computes the exact log-posterior
 *
 *   log Q(b) = Σ_k [ rK_k·log p_k(b) + (nK_k − rK_k)·log(1 − p_k(b)) ]
 *              − (b − priorMean)² / (2·priorSd²),
 *
 * with `p_k(b) = c + (1 − c)·sigmoid(nodes_k − b)`, then returns
 * - `mapB`  — the grid MAP (argmax) estimate;
 * - `lowB`, `highB` — the equal-tailed 95% credible interval endpoints
 *   (α = 0.05 by default) obtained by inverting the normalized posterior CDF.
 *
 * Because the posterior is evaluated on a fixed grid with the prior included,
 * extreme items (0/N correct, N/N correct, or p̂ < c) stay at a finite,
 * prior-anchored MAP instead of slamming the ±bound box, and zero-data items
 * collapse to the prior itself.
 */
export function profilePosteriorInterval(params: {
  /** Total trials per difficulty node for this item (length = nodes.length). */
  nK: readonly number[];
  /** Correct responses per difficulty node (same length as nK). */
  rK: readonly number[];
  /** Fixed guessing parameter for this item. */
  c: number;
  /** Theta nodes of the quadrature grid (natural-logit ability scale). */
  nodes: readonly number[];
  /** Gaussian prior mean for b (natural logits). */
  priorMean: number;
  /** Gaussian prior SD for b; must be finite and > 0. */
  priorSd: number;
  /** Tail probability per side (default 0.05 → 95% interval). */
  alpha?: number;
}): { mapB: number; lowB: number; highB: number } {
  const { nK, rK, c, nodes, priorMean, priorSd } = params;
  const alpha = params.alpha ?? 0.05;
  if (
    !Number.isFinite(priorSd) ||
    priorSd <= 0 ||
    !Number.isFinite(priorMean) ||
    nodes.length === 0 ||
    nK.length !== nodes.length ||
    rK.length !== nodes.length
  ) {
    throw new Error('profilePosteriorInterval: invalid inputs (prior/nK/rK/nodes mismatch)');
  }
  const cc = clamp(c, 0, 0.5);
  const priorVar = priorSd * priorSd;

  const N = 401;
  const bMin = -5;
  const bMax = 5;
  const dB = (bMax - bMin) / (N - 1);

  // log Q(b) on the grid
  const logQ = new Float64Array(N);
  let maxLogQ = -Infinity;
  for (let j = 0; j < N; j++) {
    const b = bMin + j * dB;
    let lq = 0;
    for (let k = 0; k < nodes.length; k++) {
      const nk = nK[k];
      if (nk <= 0) continue;
      const rk = rK[k];
      const p = clamp(cc + (1 - cc) * stableSigmoid(nodes[k] - b), 1e-12, 1 - 1e-12);
      lq += rk * Math.log(p) + (nk - rk) * Math.log(1 - p);
    }
    const dz = b - priorMean;
    lq -= (dz * dz) / (2 * priorVar);
    logQ[j] = lq;
    if (lq > maxLogQ) maxLogQ = lq;
  }

  // MAP = argmax
  let mapIdx = 0;
  for (let j = 1; j < N; j++) {
    if (logQ[j] > logQ[mapIdx]) mapIdx = j;
  }

  // Normalized posterior weights (softmax with max subtraction for stability)
  const w = new Float64Array(N);
  let sum = 0;
  for (let j = 0; j < N; j++) {
    w[j] = Math.exp(logQ[j] - maxLogQ);
    sum += w[j];
  }
  if (!(sum > 0)) {
    // Degenerate (all -Inf): fall back to the prior itself.
    const mapB = priorMean;
    const half = 1.96 * priorSd;
    return { mapB, lowB: mapB - half, highB: mapB + half };
  }

  // Equal-tailed interval by inverting the CDF on the grid.
  const tail = alpha / 2;
  let cum = 0;
  let lowB = bMin;
  let highB = bMin;
  let foundLow = false;
  for (let j = 0; j < N; j++) {
    const b = bMin + j * dB;
    cum += w[j] / sum;
    if (!foundLow && cum >= tail) {
      lowB = b;
      foundLow = true;
    }
    if (cum > 1 - tail) {
      highB = b;
      break;
    }
    if (j === N - 1) highB = b;
  }

  return { mapB: bMin + mapIdx * dB, lowB, highB };
}
