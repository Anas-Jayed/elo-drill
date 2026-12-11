/**
 * Real Human-Data Pretraining on Stanford ASSISTments 2009-2010
 * =============================================================
 * Trains the ExamMaster 14 -> 16 -> 2 SiLU Residual MLP offline on REAL
 * human student interaction sequences (Chris Piech's DKT builder split),
 * then evaluates strictly on the held-out real test students:
 *
 *   1. Plain Legacy Elo (K=40, 4-option guessing floor)
 *   2. 3PL-IRT + FSRS-5 forgetting-adjusted prior
 *   3. Pretrained Neural-Hybrid (zero-shot, frozen weights)
 *   4. Pretrained Neural-Hybrid + online mini-batch personalization
 *      (fresh personalization per test student, driven by the REAL engine's
 *      trainNeuralModelStep with replay buffer + drift guard)
 *
 * Zero test leakage: per-skill difficulty Elo anchors are computed from
 * builder_train.csv ONLY (unseen test skills default to 1000). Train
 * students are split 90/10 by STUDENT (never within a student).
 *
 * Data format (3 lines per student):
 *   line 0: seqLen, line 1: comma-separated skillIds, line 2: 0/1 correctness.
 *
 * Output: writes src/engine/pretrainedWeights.ts with PRETRAINED_METADATA
 * and PRETRAINED_WEIGHTS (rounded to 5 decimals).
 *
 * Run with: npx tsx scripts/train-assistments.ts
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  fsrsInitialState,
  fsrsNextState,
  fsrsRetrievability,
  type FsrsRating,
} from '../src/engine/fsrs';
import type { NeuralFeatureInput } from '../src/engine/neuralPredictor';
import type { NeuralModelState } from '../src/types/quiz';

const TRAIN_PATH = '/tmp/kt-data/builder_train.csv';
const TEST_PATH = '/tmp/kt-data/builder_test.csv';
const OUT_PATH = resolve(process.cwd(), 'src/engine/pretrainedWeights.ts');

const INPUT_DIM = 14;
const HIDDEN_DIM = 16;
// The 3PL IRT prior uses the engine's computeIrtPriorProb with c = 0.25
// (single-select guessing floor), matching ASSISTments builder MCQ items.
const DEFAULT_SKILL_ELO = 1000;

const EPOCHS = 10;
const BATCH_SIZE = 64;
const LR_START = 0.01;
const LR_END = 0.0005;
const WEIGHT_DECAY = 0.005;
const VAL_FRACTION = 0.1;
const EARLY_STOP_PATIENCE = 3;
const SEED = 20091212;

// ---------------------------------------------------------------------------
// Deterministic RNG (local copy so this script stays self-contained)
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

// ---------------------------------------------------------------------------
// Dataset parsing (Piech builder format: 3 lines per student)
// ---------------------------------------------------------------------------

interface StudentSeq {
  skills: number[];
  correct: number[];
}

function parseStudents(path: string): StudentSeq[] {
  const lines = readFileSync(path, 'utf-8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const students: StudentSeq[] = [];
  for (let i = 0; i + 2 < lines.length; i += 3) {
    const seqLen = Number.parseInt(lines[i], 10);
    if (!Number.isFinite(seqLen) || seqLen <= 0 || seqLen > 20000) continue;
    const skillTokens = lines[i + 1].split(',');
    const correctTokens = lines[i + 2].split(',');
    if (skillTokens.length < seqLen || correctTokens.length < seqLen) continue;
    const skills: number[] = [];
    const correct: number[] = [];
    let ok = true;
    for (let k = 0; k < seqLen; k++) {
      const s = Number.parseInt(skillTokens[k], 10);
      const c = Number.parseInt(correctTokens[k], 10);
      if (!Number.isFinite(s) || (c !== 0 && c !== 1)) {
        ok = false;
        break;
      }
      skills.push(s);
      correct.push(c);
    }
    if (ok) students.push({ skills, correct });
  }
  return students;
}

// ---------------------------------------------------------------------------
// Per-skill empirical difficulty Elo anchors (TRAIN ONLY — zero leakage)
// ---------------------------------------------------------------------------

function buildSkillEloMap(train: StudentSeq[]): Map<number, number> {
  const stats = new Map<number, { n: number; c: number }>();
  for (const stu of train) {
    for (let i = 0; i < stu.skills.length; i++) {
      const cur = stats.get(stu.skills[i]) ?? { n: 0, c: 0 };
      cur.n += 1;
      cur.c += stu.correct[i];
      stats.set(stu.skills[i], cur);
    }
  }
  const map = new Map<number, number>();
  for (const [skill, st] of stats) {
    if (st.n === 0) continue;
    const pEmp = st.c / st.n;
    // Guard the logit domain of the anchor formula: skillElo =
    // clamp(1000 - 400 * log10((p - 0.15) / (1 - p)), 750, 1550)
    const p = clamp(pEmp, 0.1501, 0.995);
    const raw = 1000 - 400 * Math.log10((p - 0.15) / (1 - p));
    map.set(skill, clamp(raw, 750, 1550));
  }
  return map;
}

// ---------------------------------------------------------------------------
// Chronological feature + baseline stream for one real student
// ---------------------------------------------------------------------------

interface TrainingSample {
  x: number[];
  irtPriorProb: number;
  y: number;
}

interface EvalStep {
  y: number;
  pPlain: number;
  pIrtFsrs: number;
  input: NeuralFeatureInput;
}

interface StudentRun {
  samples: TrainingSample[];
  steps: EvalStep[];
}

type NeuralPredictorModule = typeof import('../src/engine/neuralPredictor');

function runStudent(
  stu: StudentSeq,
  skillEloMap: Map<number, number>,
  np: NeuralPredictorModule,
  rand?: () => number
): StudentRun {
  // Diverse initial conditions (deterministic per student when `rand` is
  // supplied) so the residual learns robust IRT-like corrections instead of
  // overfitting to a fixed "ability starts at 1000" artifact — this is what
  // makes the pretrained weights transfer to new question domains.
  const jitter = rand ? rand() : 0.5;
  let ability = 850 + jitter * 350; // shared IRT/neural ability track (models 2, 3, 4)
  let plainAbility = 850 + jitter * 350; // plain legacy Elo track (model 1)
  let ema = 0.3 + (rand ? rand() : 0.5) * 0.4;
  let streak = 0;
  let nSeen = 0;
  const fsrsState = new Map<number, { s: number; d: number; last: number }>();
  const firstIdx = new Map<number, number>();
  const skillAttempts = new Map<number, number>();

  const samples: TrainingSample[] = [];
  const steps: EvalStep[] = [];

  for (let idx = 0; idx < stu.skills.length; idx++) {
    const skill = stu.skills[idx];
    const yVal = stu.correct[idx] === 1 ? 1 : 0;
    const anchor = skillEloMap.get(skill) ?? DEFAULT_SKILL_ELO;
    const fs = fsrsState.get(skill);

    // FSRS-5 retrievability: question-steps / 6 as intra-session review units
    const R = fs ? fsrsRetrievability((idx - fs.last) / 6, fs.s) : 1;

    const effElo = 0.6 * ability + 0.4 * anchor;
    const irtPrior = np.computeIrtPriorProb(effElo, anchor, false);

    const input: NeuralFeatureInput = {
      topicElo: ability,
      conceptElo: anchor,
      questionElo: anchor,
      effectiveElo: effElo,
      topicRd: clamp(220 * Math.pow(0.97, nSeen), 60, 260),
      conceptRd: clamp(220 * Math.pow(0.9, skillAttempts.get(skill) ?? 0), 60, 260),
      conceptRetrievability: R,
      isMultiSelect: false,
      hasCode: false,
      questionComplexity: clamp((anchor - 750) / 800, 0, 1),
      recentAccuracyEma: ema,
      currentStreak: streak,
      recentFatigueEma: 0,
      topicAge: idx - (firstIdx.get(skill) ?? idx),
    };

    // Baseline 1: plain legacy Elo (K=40, 4-option guessing floor)
    const pPlain = 0.25 + 0.75 / (1 + Math.pow(10, (anchor - plainAbility) / 400));
    // Baseline 2: 3PL IRT prior with FSRS-5 forgetting-adjusted difficulty
    const forgettingAdjustedElo = anchor - 300 * Math.log10(Math.max(0.05, R));
    const pIrtFsrs = np.computeIrtPriorProb(effElo, forgettingAdjustedElo, false);

    steps.push({ y: yVal, pPlain, pIrtFsrs, input });
    samples.push({ x: np.extractFeatures(input), irtPriorProb: irtPrior, y: yVal });

    // --- Post-observation state updates ---
    const rating: FsrsRating = yVal === 1 ? 3 : 1;
    if (fs) {
      const next = fsrsNextState(fs.s, fs.d, R, rating);
      fsrsState.set(skill, { s: next.stability, d: next.difficulty, last: idx });
    } else {
      const init = fsrsInitialState(rating);
      fsrsState.set(skill, { s: init.stability, d: init.difficulty, last: idx });
      firstIdx.set(skill, idx);
    }
    ability += 40 * (yVal - irtPrior);
    plainAbility += 40 * (yVal - pPlain);
    ema = 0.85 * ema + 0.15 * yVal;
    streak = yVal === 1 ? streak + 1 : 0;
    skillAttempts.set(skill, (skillAttempts.get(skill) ?? 0) + 1);
    nSeen += 1;
  }

  return { samples, steps };
}

// ---------------------------------------------------------------------------
// Offline mini-batch AdamW training of the 14 -> 16 -> 2 SiLU Residual MLP
// ---------------------------------------------------------------------------

interface NetParams {
  w1: number[][];
  b1: number[];
  w2: number[][];
  b2: number[];
}

interface Grads {
  gW1: number[][];
  gB1: number[];
  gW2: number[][];
  gB2: number[];
}

interface AdamState {
  m: Grads;
  v: Grads;
  t: number;
}

function sigmoid(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

function logit(p: number): number {
  const c = clamp(p, 1e-6, 1 - 1e-6);
  return Math.log(c / (1 - c));
}

function silu(x: number): number {
  return x / (1 + Math.exp(-x));
}

function siluDeriv(x: number): number {
  const s = sigmoid(x);
  return s + x * s * (1 - s);
}

function dot(row: number[], x: number[]): number {
  let s = 0;
  for (let j = 0; j < row.length; j++) s += row[j] * x[j];
  return s;
}

function initNet(rand: () => number): NetParams {
  const gaussian = (): number => {
    const u1 = Math.max(1e-9, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  const w1X = Math.sqrt(2 / (INPUT_DIM + HIDDEN_DIM));
  const w2X = Math.sqrt(2 / (HIDDEN_DIM + 2));
  const w1: number[][] = [];
  for (let i = 0; i < HIDDEN_DIM; i++) {
    const row: number[] = [];
    for (let j = 0; j < INPUT_DIM; j++) row.push(gaussian() * w1X * 0.5);
    w1.push(row);
  }
  const w2: number[][] = [];
  for (let k = 0; k < 2; k++) {
    const row: number[] = [];
    for (let i = 0; i < HIDDEN_DIM; i++) row.push(gaussian() * w2X * 0.05);
    w2.push(row);
  }
  return {
    w1,
    b1: new Array<number>(HIDDEN_DIM).fill(0),
    w2,
    b2: [0, 0],
  };
}

function cloneNet(p: NetParams): NetParams {
  return {
    w1: p.w1.map((r) => [...r]),
    b1: [...p.b1],
    w2: p.w2.map((r) => [...r]),
    b2: [...p.b2],
  };
}

/** Residual probability: sigmoid(logit(irtPrior) + 2.2 * tanh(z2prob / 2.2)). */
function residualProb(irtPriorProb: number, z2Prob: number): number {
  return clamp(
    sigmoid(logit(irtPriorProb) + 2.2 * Math.tanh(z2Prob / 2.2)),
    1e-7,
    1 - 1e-7
  );
}

/** Hidden activations + prob-head logit for one sample. */
function forwardProbLogit(net: NetParams, x: number[]): number {
  let zp = net.b2[0];
  for (let i = 0; i < HIDDEN_DIM; i++) {
    zp += net.w2[0][i] * silu(net.b1[i] + dot(net.w1[i], x));
  }
  return zp;
}

function zeroGrads(): Grads {
  return {
    gW1: Array.from({ length: HIDDEN_DIM }, () => new Array<number>(INPUT_DIM).fill(0)),
    gB1: new Array<number>(HIDDEN_DIM).fill(0),
    gW2: [
      new Array<number>(HIDDEN_DIM).fill(0),
      new Array<number>(HIDDEN_DIM).fill(0),
    ],
    gB2: [0, 0],
  };
}

/**
 * Forward + backward for one sample, accumulating (weighted) gradients.
 * Only the probability head is trained — ASSISTments 2009 carries no timing
 * data, so the response-time head keeps its (near-zero) init and the
 * engine's timeMultiplier stays ~1.0 for pretrained weights.
 */
function accumulateGradients(net: NetParams, sample: TrainingSample, grads: Grads, weight: number): void {
  const { w1, b1, w2, b2 } = net;
  const x = sample.x;
  const z1: number[] = [];
  const h: number[] = [];
  for (let i = 0; i < HIDDEN_DIM; i++) {
    const z = b1[i] + dot(w1[i], x);
    z1.push(z);
    h.push(silu(z));
  }
  let z2Prob = b2[0];
  for (let i = 0; i < HIDDEN_DIM; i++) z2Prob += w2[0][i] * h[i];

  const p = residualProb(sample.irtPriorProb, z2Prob);
  const y = sample.y;

  // d(BCE)/d(z2prob) = (p - y) * (1 - tanh^2(z2/2.2)); time head frozen.
  const t0 = Math.tanh(z2Prob / 2.2);
  const dz2prob = weight * (p - y) * (1 - t0 * t0);
  const dz2time = 0;

  for (let i = 0; i < HIDDEN_DIM; i++) {
    const gh = dz2prob * w2[0][i] * siluDeriv(z1[i]);
    grads.gB1[i] += gh;
    const row = grads.gW1[i];
    for (let j = 0; j < INPUT_DIM; j++) row[j] += gh * x[j];
    grads.gW2[0][i] += dz2prob * h[i];
    grads.gW2[1][i] += dz2time * h[i];
  }
  grads.gB2[0] += dz2prob;
  grads.gB2[1] += dz2time;
}

/** In-place AdamW step with global gradient-norm clipping at 1.0. */
function adamwUpdateInPlace(net: NetParams, grads: Grads, adam: AdamState, lr: number, weightDecay: number): void {
  let normSq = 0;
  for (const row of grads.gW1) for (const g of row) normSq += g * g;
  for (const g of grads.gB1) normSq += g * g;
  for (const row of grads.gW2) for (const g of row) normSq += g * g;
  for (const g of grads.gB2) normSq += g * g;
  const norm = Math.sqrt(normSq);
  const clip = norm > 1.0 ? 1.0 / (norm + 1e-12) : 1;

  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  adam.t += 1;
  const bc1 = 1 - Math.pow(beta1, adam.t);
  const bc2 = 1 - Math.pow(beta2, adam.t);

  const applyOne = (param: number, g: number, mSlot: { m: number; v: number }): number => {
    mSlot.m = beta1 * mSlot.m + (1 - beta1) * g * clip;
    mSlot.v = beta2 * mSlot.v + (1 - beta2) * g * g * clip * clip;
    const mHat = mSlot.m / bc1;
    const vHat = mSlot.v / bc2;
    return param - lr * (mHat / (Math.sqrt(vHat) + eps) + weightDecay * param);
  };

  for (let i = 0; i < HIDDEN_DIM; i++) {
    for (let j = 0; j < INPUT_DIM; j++) {
      const slot = { m: adam.m.gW1[i][j], v: adam.v.gW1[i][j] };
      net.w1[i][j] = applyOne(net.w1[i][j], grads.gW1[i][j], slot);
      adam.m.gW1[i][j] = slot.m;
      adam.v.gW1[i][j] = slot.v;
    }
    const slotB1 = { m: adam.m.gB1[i], v: adam.v.gB1[i] };
    net.b1[i] = applyOne(net.b1[i], grads.gB1[i], slotB1);
    adam.m.gB1[i] = slotB1.m;
    adam.v.gB1[i] = slotB1.v;
  }
  for (let k = 0; k < 2; k++) {
    for (let i = 0; i < HIDDEN_DIM; i++) {
      const slot = { m: adam.m.gW2[k][i], v: adam.v.gW2[k][i] };
      net.w2[k][i] = applyOne(net.w2[k][i], grads.gW2[k][i], slot);
      adam.m.gW2[k][i] = slot.m;
      adam.v.gW2[k][i] = slot.v;
    }
    const slotB2 = { m: adam.m.gB2[k], v: adam.v.gB2[k] };
    net.b2[k] = applyOne(net.b2[k], grads.gB2[k], slotB2);
    adam.m.gB2[k] = slotB2.m;
    adam.v.gB2[k] = slotB2.v;
  }
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

function computeAuc(scores: number[], labels: number[]): number {
  const n = scores.length;
  if (n === 0) return Number.NaN;
  const order = scores.map((_, i) => i).sort((a, b) => scores[a] - scores[b]);
  let rankSumPos = 0;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && scores[order[j + 1]] === scores[order[i]]) j++;
    const avgRank = (i + 1 + j + 1) / 2;
    for (let k = i; k <= j; k++) {
      if (labels[order[k]] === 1) rankSumPos += avgRank;
    }
    i = j + 1;
  }
  const nPos = labels.reduce((acc, l) => acc + l, 0);
  const nNeg = n - nPos;
  if (nPos === 0 || nNeg === 0) return Number.NaN;
  return (rankSumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

interface Metrics {
  auc: number;
  logLoss: number;
  brier: number;
}

function computeMetrics(scores: number[], labels: number[]): Metrics {
  let sumLL = 0;
  let sumBrier = 0;
  for (let i = 0; i < scores.length; i++) {
    const p = clamp(scores[i], 1e-7, 1 - 1e-7);
    sumLL += -(labels[i] * Math.log(p) + (1 - labels[i]) * Math.log(1 - p));
    sumBrier += (p - labels[i]) ** 2;
  }
  const n = Math.max(1, scores.length);
  return {
    auc: computeAuc(scores, labels),
    logLoss: sumLL / n,
    brier: sumBrier / n,
  };
}

// ---------------------------------------------------------------------------
// Bootstrap + main
// ---------------------------------------------------------------------------

function ensurePlaceholderExists(): void {
  if (existsSync(OUT_PATH)) return;
  // Minimal honest placeholder so the engine module graph resolves on the
  // very first run; it is overwritten with real trained weights below.
  const zeros2d = (rows: number, cols: number): string =>
    Array.from({ length: rows }, () => `[${new Array(cols).fill('0').join(', ')}]`).join(',\n    ');
  writeFileSync(
    OUT_PATH,
    `/** AUTO-GENERATED PLACEHOLDER — run: npx tsx scripts/train-assistments.ts */
export const PRETRAINED_METADATA = {
  dataset: 'placeholder (not trained yet)',
  trainStudents: 0,
  testStudents: 0,
  trainInteractions: 0,
  testInteractions: 0,
  testAuc: 0,
  testLogLoss: 0,
  testBrier: 0,
  baselineIrtLogLoss: 0,
  baselineIrtBrier: 0,
  baselineIrtAuc: 0,
  trainedAt: new Date(0).toISOString(),
};
export const PRETRAINED_WEIGHTS = {
  inputDim: ${INPUT_DIM},
  hiddenDim: ${HIDDEN_DIM},
  w1: [
    ${zeros2d(HIDDEN_DIM, INPUT_DIM)},
  ],
  b1: [${new Array(HIDDEN_DIM).fill('0').join(', ')}],
  w2: [
    ${zeros2d(2, HIDDEN_DIM)},
  ],
  b2: [0, 0],
};
`
  );
}

/** Mirror of createInitialNeuralModel() but with freshly trained weights. */
function buildModelStateFromNet(net: NetParams, np: NeuralPredictorModule): NeuralModelState {
  const base = np.createInitialNeuralModel();
  return {
    ...base,
    w1: net.w1.map((r) => [...r]),
    b1: [...net.b1],
    w2: net.w2.map((r) => [...r]),
    b2: [...net.b2],
    pretrainedSource: 'assistments-2009-real',
  };
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log('# ASSISTments 2009 Real-Human Pretraining');
  console.log(`Loading ${TRAIN_PATH} and ${TEST_PATH} ...`);

  const trainAll = parseStudents(TRAIN_PATH);
  const testStudents = parseStudents(TEST_PATH);
  if (trainAll.length === 0 || testStudents.length === 0) {
    throw new Error('Failed to parse ASSISTments builder data.');
  }

  // 90/10 split BY STUDENT (never within a student)
  const rand = mulberry32(SEED);
  const order = trainAll.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const valCount = Math.max(1, Math.floor(trainAll.length * VAL_FRACTION));
  const valStudents = order.slice(0, valCount).map((i) => trainAll[i]);
  const trainStudents = order.slice(valCount).map((i) => trainAll[i]);

  const trainInteractions = trainStudents.reduce((a, s) => a + s.skills.length, 0);
  const valInteractions = valStudents.reduce((a, s) => a + s.skills.length, 0);
  const testInteractions = testStudents.reduce((a, s) => a + s.skills.length, 0);

  console.log(
    `Train: ${trainStudents.length} students / ${trainInteractions} interactions | ` +
      `Val: ${valStudents.length} students / ${valInteractions} interactions | ` +
      `Test: ${testStudents.length} students / ${testInteractions} interactions`
  );

  // Zero-leakage skill anchors computed from the FULL train file only
  const skillEloMap = buildSkillEloMap(trainAll);
  console.log(`Skill Elo anchors: ${skillEloMap.size} skills (train-only, zero leakage).`);

  // Load the engine module graph (placeholder guaranteed first)
  ensurePlaceholderExists();
  const np: NeuralPredictorModule = await import('../src/engine/neuralPredictor');

  // Chronological feature streams (exact same 14-feature pipeline as the app)
  const streamRand = mulberry32(SEED + 77);
  const trainRuns = trainStudents.map((s) => runStudent(s, skillEloMap, np, streamRand));
  const valRuns = valStudents.map((s) => runStudent(s, skillEloMap, np, streamRand));
  const trainSamples = trainRuns.flatMap((r) => r.samples);
  const valSamples = valRuns.flatMap((r) => r.samples);
  console.log(`Feature pipeline: ${trainSamples.length} train samples, ${valSamples.length} val samples.`);

  // --- Mini-batch AdamW + cosine LR + early stopping on val Log-Loss ---
  const net = initNet(rand);
  const adam: AdamState = { m: zeroGrads(), v: zeroGrads(), t: 0 };
  let bestValLoss = Number.POSITIVE_INFINITY;
  let bestParams = cloneNet(net);
  let epochsSinceBest = 0;
  const totalBatches = Math.ceil(trainSamples.length / BATCH_SIZE) * EPOCHS;
  let globalBatch = 0;

  console.log(
    `Training (batch=${BATCH_SIZE}, AdamW wd=${WEIGHT_DECAY}, cosine LR ${LR_START} -> ${LR_END}, max ${EPOCHS} epochs) ...`
  );

  for (let epoch = 0; epoch < EPOCHS; epoch++) {
    // Deterministic shuffle of training samples each epoch
    for (let i = trainSamples.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [trainSamples[i], trainSamples[j]] = [trainSamples[j], trainSamples[i]];
    }

    for (let start = 0; start < trainSamples.length; start += BATCH_SIZE) {
      const batch = trainSamples.slice(start, start + BATCH_SIZE);
      const grads = zeroGrads();
      for (const sample of batch) {
        accumulateGradients(net, sample, grads, 1.0 / batch.length);
      }
      const progress = globalBatch / Math.max(1, totalBatches);
      const lr =
        LR_END + 0.5 * (LR_START - LR_END) * (1 + Math.cos(Math.PI * Math.min(1, progress)));
      adamwUpdateInPlace(net, grads, adam, lr, WEIGHT_DECAY);
      globalBatch += 1;
    }

    // Validation log-loss with current weights
    let valLL = 0;
    for (const sample of valSamples) {
      const p = residualProb(sample.irtPriorProb, forwardProbLogit(net, sample.x));
      valLL += -(sample.y * Math.log(p) + (1 - sample.y) * Math.log(1 - p));
    }
    valLL /= Math.max(1, valSamples.length);

    if (valLL < bestValLoss - 1e-6) {
      bestValLoss = valLL;
      bestParams = cloneNet(net);
      epochsSinceBest = 0;
      console.log(`  epoch ${epoch + 1}: val Log-Loss ${valLL.toFixed(5)} (best)`);
    } else {
      epochsSinceBest += 1;
      console.log(`  epoch ${epoch + 1}: val Log-Loss ${valLL.toFixed(5)}`);
      if (epochsSinceBest >= EARLY_STOP_PATIENCE) {
        console.log(`  early stopping after epoch ${epoch + 1} (no val improvement).`);
        break;
      }
    }
  }

  console.log(`Training done in ${((Date.now() - t0) / 1000).toFixed(1)}s. Best val Log-Loss: ${bestValLoss.toFixed(5)}`);

  // --- Strict held-out evaluation on the real test students ---
  const plainScores: number[] = [];
  const irtScores: number[] = [];
  const zsScores: number[] = [];
  const onlineScores: number[] = [];
  const labels: number[] = [];

  const testStreamRand = mulberry32(SEED + 991);
  for (const stu of testStudents) {
    const run = runStudent(stu, skillEloMap, np, testStreamRand);
    const zsModel = buildModelStateFromNet(bestParams, np);
    let onlineModel = buildModelStateFromNet(bestParams, np);
    for (const step of run.steps) {
      plainScores.push(step.pPlain);
      irtScores.push(step.pIrtFsrs);
      labels.push(step.y);
      zsScores.push(np.predictQuestionOutcome(zsModel, step.input).prob);
      onlineScores.push(np.predictQuestionOutcome(onlineModel, step.input).prob);
      // Real online personalization through the actual engine step
      // (mini-batch replay + drift guard included).
      onlineModel = np.trainNeuralModelStep(onlineModel, step.input, step.y === 1, 1.0, 1.0, true);
    }
  }

  const plain = computeMetrics(plainScores, labels);
  const irt = computeMetrics(irtScores, labels);
  const zs = computeMetrics(zsScores, labels);
  const online = computeMetrics(onlineScores, labels);

  console.log('');
  console.log('## Held-out real-student test results (builder_test.csv)');
  console.log('');
  console.log('| Model | AUC-ROC | Log-Loss | Brier |');
  console.log('|---|---:|---:|---:|');
  console.log(`| 1. Plain Legacy Elo (K=40) | ${plain.auc.toFixed(4)} | ${plain.logLoss.toFixed(4)} | ${plain.brier.toFixed(4)} |`);
  console.log(`| 2. 3PL-IRT + FSRS-5 prior | ${irt.auc.toFixed(4)} | ${irt.logLoss.toFixed(4)} | ${irt.brier.toFixed(4)} |`);
  console.log(`| 3. Pretrained Neural-Hybrid (zero-shot) | ${zs.auc.toFixed(4)} | ${zs.logLoss.toFixed(4)} | ${zs.brier.toFixed(4)} |`);
  console.log(`| 4. Neural-Hybrid + Online Personalization | ${online.auc.toFixed(4)} | ${online.logLoss.toFixed(4)} | ${online.brier.toFixed(4)} |`);
  console.log('');

  // --- Generate src/engine/pretrainedWeights.ts ---
  const r5 = (v: number): number => Number(v.toFixed(5));
  const fmt2d = (m: number[][]): string =>
    m.map((row) => `[${row.map(r5).join(', ')}]`).join(',\n    ');
  const fmt1d = (v: number[]): string => `[${v.map(r5).join(', ')}]`;

  const fileContent = `/**
 * AUTO-GENERATED by scripts/train-assistments.ts — DO NOT EDIT BY HAND.
 *
 * Real human-data pretraining on the Stanford ASSISTments 2009-2010 DKT
 * builder split (Chris Piech). Weights rounded to 5 decimals.
 *
 * Reproduce with: npx tsx scripts/train-assistments.ts
 */

export const PRETRAINED_METADATA = {
  dataset: 'ASSISTments 2009-2010 (Stanford DKT split)',
  trainStudents: ${trainStudents.length},
  testStudents: ${testStudents.length},
  trainInteractions: ${trainInteractions},
  testInteractions: ${testInteractions},
  testAuc: ${r5(zs.auc)},
  testLogLoss: ${r5(zs.logLoss)},
  testBrier: ${r5(zs.brier)},
  baselineIrtLogLoss: ${r5(irt.logLoss)},
  baselineIrtBrier: ${r5(irt.brier)},
  baselineIrtAuc: ${r5(irt.auc)},
  trainedAt: '${new Date().toISOString()}',
} as const;

export const PRETRAINED_WEIGHTS = {
  inputDim: ${INPUT_DIM},
  hiddenDim: ${HIDDEN_DIM},
  w1: [
    ${fmt2d(bestParams.w1)},
  ],
  b1: ${fmt1d(bestParams.b1)},
  w2: [
    ${fmt2d(bestParams.w2)},
  ],
  b2: ${fmt1d(bestParams.b2)},
} as const;
`;

  writeFileSync(OUT_PATH, fileContent, 'utf-8');
  console.log(`Wrote ${OUT_PATH} (${(fileContent.length / 1024).toFixed(1)} KB).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});