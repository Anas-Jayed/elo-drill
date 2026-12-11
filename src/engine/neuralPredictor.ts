import type { NeuralModelState, ReplaySample } from '../types/quiz';
import { PRETRAINED_METADATA, PRETRAINED_WEIGHTS } from './pretrainedWeights';

/**
 * Online Residual MLP (14 -> 16 -> 2) with SiLU hidden activation.
 * - Head 0: residual correction on top of a 3PL IRT prior logit (probability of correct).
 * - Head 1: log-time-ratio prediction (response time multiplier).
 *
 * Phase 2 upgrades:
 * - Weights initialize from REAL human data (ASSISTments 2009 pretraining),
 *   giving instant zero-shot intelligence from question #1 (warmup = 1.0).
 * - Self-Healing Drift Guard: if the neural residual's live Brier EMA stays
 *   worse than the honest IRT baseline's Brier EMA, `driftGate` shrinks the
 *   residual influence (floor 0.15) and recovers when calibration improves.
 * - Mini-Batch Experience Replay: every answer is appended to a 32-sample
 *   buffer; each update trains a deterministic mini-batch (current sample at
 *   1.5x weight + up to 7 evenly-spaced buffered samples) with inverse-sqrt
 *   LR decay.
 *
 * All functions are pure and deterministic for a given model state + inputs.
 */

export const NEURAL_VERSION = 1;
export const NEURAL_INPUT_DIM = 14;
export const NEURAL_HIDDEN_DIM = 16;

/** Experience-replay buffer cap (kept newest-last). */
export const REPLAY_BUFFER_CAP = 32;
/** Mini-batch size: current sample (1.5x weight) + up to 7 replayed samples. */
export const REPLAY_BATCH_SIZE = 8;

/** Dataset provenance of the shipped pretrained weights. */
export const PRETRAINED_ON = PRETRAINED_METADATA.dataset;
/** Sentinel value for models initialized from real human pretraining. */
export const PRETRAINED_SOURCE_REAL = 'assistments-2009-real';
/** Sentinel value for cold-start (Xavier random-init) models. */
export const PRETRAINED_SOURCE_RANDOM = 'random-init';

/** Feature input bundle used by the neural predictor. */
export interface NeuralFeatureInput {
  topicElo: number;
  conceptElo: number;
  questionElo: number;
  effectiveElo: number;
  topicRd: number;
  conceptRd: number;
  /** 0..1 FSRS-5 retrievability of the concept */
  conceptRetrievability: number;
  isMultiSelect: boolean;
  hasCode: boolean;
  /** 0..1 heuristic complexity of the question */
  questionComplexity: number;
  recentAccuracyEma: number;
  currentStreak: number;
  recentFatigueEma: number;
  /** Questions asked since this topic was first touched */
  topicAge: number;
}

export interface NeuralPrediction {
  prob: number;
  irtPriorProb: number;
  neuralDeltaLogit: number;
  timeMultiplier: number;
  features: number[];
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function safeNum(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

function sigmoid(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

function logit(p: number): number {
  const clamped = clamp(p, 1e-6, 1 - 1e-6);
  return Math.log(clamped / (1 - clamped));
}

function silu(x: number): number {
  return x / (1 + Math.exp(-x));
}

/** Derivative of SiLU: s(x) + x * s(x) * (1 - s(x)) */
function siluDeriv(x: number): number {
  const s = sigmoid(x);
  return s + x * s * (1 - s);
}

/** Deterministic Mulberry32 PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function zeros2d(rows: number, cols: number): number[][] {
  return Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
}

function freshAdamMoments(): { m: number[][][]; v: number[][][] } {
  // 4 blocks matching [w1, b1, w2, b2]
  return {
    m: [
      zeros2d(NEURAL_HIDDEN_DIM, NEURAL_INPUT_DIM),
      zeros2d(1, NEURAL_HIDDEN_DIM),
      zeros2d(2, NEURAL_HIDDEN_DIM),
      zeros2d(1, 2),
    ],
    v: [
      zeros2d(NEURAL_HIDDEN_DIM, NEURAL_INPUT_DIM),
      zeros2d(1, NEURAL_HIDDEN_DIM),
      zeros2d(2, NEURAL_HIDDEN_DIM),
      zeros2d(1, 2),
    ],
  };
}

/**
 * Default initializer: loads the REAL human-data pretrained weights
 * (ASSISTments 2009) so the very first prediction is already intelligent
 * (warmup = 1.0, zero-shot). Drift gate starts fully open at 1.0.
 */
export function createInitialNeuralModel(): NeuralModelState {
  const { w1, b1, w2, b2 } = PRETRAINED_WEIGHTS;
  const { m, v } = freshAdamMoments();
  return {
    version: NEURAL_VERSION,
    inputDim: NEURAL_INPUT_DIM,
    hiddenDim: NEURAL_HIDDEN_DIM,
    w1: w1.map((row) => [...row]),
    b1: [...b1],
    w2: w2.map((row) => [...row]),
    b2: [...b2],
    m,
    v,
    step: 0,
    samplesTrained: 0,
    sumBrier: 0,
    sumLogLoss: 0,
    correctPredictions: 0,
    recentAccuracyEma: 0.5,
    recentFatigueEma: 0,
    currentStreak: 0,
    pretrainedSource: PRETRAINED_SOURCE_REAL,
    replayBuffer: [],
    sumIrtBrier: 0,
    sumIrtLogLoss: 0,
    recentNeuralBrierEma: 0.22,
    recentIrtBrierEma: 0.22,
    driftGate: 1.0,
  };
}

/**
 * Legacy cold-start initializer (Xavier-style random weights from a seeded
 * Mulberry32 PRNG). Kept for fair ablation tests against the pretrained model.
 * Head-2 weights are tiny so the residual starts near 0 (calibrated cold start
 * sitting exactly on the IRT prior).
 */
export function createRandomNeuralModel(seed = 42): NeuralModelState {
  const rand = mulberry32(seed);
  const gaussian = (): number => {
    const u1 = Math.max(1e-9, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const w1Xavier = Math.sqrt(2 / (NEURAL_INPUT_DIM + NEURAL_HIDDEN_DIM));
  const w2Xavier = Math.sqrt(2 / (NEURAL_HIDDEN_DIM + 2));

  const w1: number[][] = [];
  for (let i = 0; i < NEURAL_HIDDEN_DIM; i++) {
    const row: number[] = [];
    for (let j = 0; j < NEURAL_INPUT_DIM; j++) {
      row.push(gaussian() * w1Xavier * 0.5);
    }
    w1.push(row);
  }
  const w2: number[][] = [];
  for (let k = 0; k < 2; k++) {
    const row: number[] = [];
    for (let i = 0; i < NEURAL_HIDDEN_DIM; i++) {
      row.push(gaussian() * w2Xavier * 0.05);
    }
    w2.push(row);
  }

  const { m, v } = freshAdamMoments();
  return {
    version: NEURAL_VERSION,
    inputDim: NEURAL_INPUT_DIM,
    hiddenDim: NEURAL_HIDDEN_DIM,
    w1,
    b1: new Array<number>(NEURAL_HIDDEN_DIM).fill(0),
    w2,
    b2: [0, 0],
    m,
    v,
    step: 0,
    samplesTrained: 0,
    sumBrier: 0,
    sumLogLoss: 0,
    correctPredictions: 0,
    recentAccuracyEma: 0.5,
    recentFatigueEma: 0,
    currentStreak: 0,
    pretrainedSource: PRETRAINED_SOURCE_RANDOM,
    replayBuffer: [],
    sumIrtBrier: 0,
    sumIrtLogLoss: 0,
    recentNeuralBrierEma: 0.22,
    recentIrtBrierEma: 0.22,
    driftGate: 1.0,
  };
}

/**
 * Restore a pristine human-prior model (real pretrained weights, empty
 * replay buffer, drift gate fully open). Useful for "reset to human prior"
 * UI actions and tests.
 */
export function resetNeuralModelToHumanPrior(): NeuralModelState {
  return createInitialNeuralModel();
}

/**
 * 3PL IRT prior probability of a correct answer.
 * c = 0.067 for multi-select (harder to guess), 0.25 for single-select.
 */
export function computeIrtPriorProb(
  effectiveElo: number,
  questionElo: number,
  isMultiSelect: boolean
): number {
  const c = isMultiSelect ? 0.067 : 0.25;
  const diff = safeNum(questionElo) - safeNum(effectiveElo);
  const p = c + (1 - c) / (1 + Math.pow(10, diff / 400));
  return clamp(p, 0.03, 0.98);
}

/** Question complexity heuristic in [0, 1] from textual structure. */
export function computeQuestionComplexity(question: {
  question: string;
  codeSnippet: string | null;
  options: string[];
  isMultiSelect: boolean;
}): number {
  const questionWords = question.question.trim().split(/\s+/).filter(Boolean).length;
  const codeLines = question.codeSnippet ? question.codeSnippet.split('\n').length : 0;
  const optionWords = question.options.reduce(
    (max, o) => Math.max(max, o.trim().split(/\s+/).filter(Boolean).length),
    0
  );
  const complexity =
    0.45 * clamp(questionWords / 60, 0, 1) +
    0.3 * clamp(codeLines / 25, 0, 1) +
    0.15 * clamp(optionWords / 25, 0, 1) +
    (question.isMultiSelect ? 0.1 : 0);
  return clamp(complexity, 0, 1);
}

/**
 * Extract exactly 14 normalized, finite features, each clamped to [-3, 3].
 */
export function extractFeatures(input: NeuralFeatureInput): number[] {
  const features = [
    (safeNum(input.topicElo) - 1000) / 400,
    (safeNum(input.conceptElo) - 1000) / 400,
    (safeNum(input.questionElo) - 1000) / 400,
    (safeNum(input.effectiveElo) - safeNum(input.questionElo)) / 400,
    safeNum(input.topicRd) / 250,
    safeNum(input.conceptRd) / 250,
    clamp(safeNum(input.conceptRetrievability), 0, 1),
    input.isMultiSelect ? 1 : 0,
    input.hasCode ? 1 : 0,
    clamp(safeNum(input.questionComplexity), 0, 1),
    clamp(safeNum(input.recentAccuracyEma), 0, 1) * 2 - 1,
    Math.tanh(clamp(safeNum(input.currentStreak), -50, 50) / 4),
    clamp(safeNum(input.recentFatigueEma), 0, 1),
    Math.min(1, Math.log1p(Math.max(0, safeNum(input.topicAge))) / 4),
  ];
  return features.map((f) => clamp(safeNum(f), -3, 3));
}

/**
 * Effective residual warmup in [0, 1]:
 * - Pretrained (real human ASSISTments prior): starts conservatively at 0.30
 *   (cross-domain transfer damping so ASSISTments' math base-rate never
 *   overpowers the 3PL-IRT anchor on Q1) and ramps smoothly to 0.85 as online
 *   replay personalizes the head to the student's actual MCQ domain.
 * - Random cold start: fades in from 0.0 to 1.0 over the first 40 samples.
 * In both cases scaled by the self-healing `driftGate` (clamped [0.15, 1.0]).
 */
export function effectiveNeuralWarmup(model: NeuralModelState): number {
  const gate = clamp(model.driftGate ?? 1.0, 0.15, 1.0);
  const base =
    model.pretrainedSource === PRETRAINED_SOURCE_REAL
      ? 0.3 + 0.55 * Math.min(1, Math.max(0, model.samplesTrained) / 30)
      : Math.min(1, Math.max(0, model.samplesTrained) / 40);
  return base * gate;
}

/**
 * Predict the probability of a correct answer as a residual correction over
 * the 3PL IRT prior, plus a response-time multiplier.
 *
 * neuralDeltaLogit is clamped to [-2.2, 2.2] via 2.2 * tanh(raw / 2.2) so the
 * network can learn strong personal patterns while NEVER producing NaN or
 * catastrophic overconfidence.
 */
export function predictQuestionOutcome(
  model: NeuralModelState,
  input: NeuralFeatureInput
): NeuralPrediction {
  const features = extractFeatures(input);
  const { w1, b1, w2, b2 } = model;

  const hidden: number[] = [];
  for (let i = 0; i < w1.length; i++) {
    let z = safeNum(b1[i]);
    const row = w1[i];
    for (let j = 0; j < features.length && j < row.length; j++) {
      z += safeNum(row[j]) * features[j];
    }
    hidden.push(silu(z));
  }

  let rawProb = 0;
  let rawTime = 0;
  for (let i = 0; i < w2[0].length; i++) {
    rawProb += safeNum(w2[0][i]) * hidden[i];
    rawTime += safeNum(w2[1][i]) * hidden[i];
  }
  rawProb += safeNum(b2[0]);
  rawTime += safeNum(b2[1]);

  const irtPriorProb = computeIrtPriorProb(
    input.effectiveElo,
    input.questionElo,
    input.isMultiSelect
  );
  const warmup = effectiveNeuralWarmup(model);
  const neuralDeltaLogit = warmup * 2.2 * Math.tanh(clamp(rawProb, -50, 50) / 2.2);
  const prob = clamp(sigmoid(logit(irtPriorProb) + neuralDeltaLogit), 0.001, 0.999);
  const timeMultiplier = clamp(Math.exp(0.7 * Math.tanh(clamp(rawTime, -50, 50))), 0.5, 2.0);

  return { prob, irtPriorProb, neuralDeltaLogit, timeMultiplier, features };
}

export interface CalibrationMetrics {
  brier: number;
  logLoss: number;
  accuracy: number;
  samples: number;
  /** Honest IRT-baseline cumulative Brier (A/B tracking) */
  irtBrier: number;
  /** Honest IRT-baseline cumulative log-loss */
  irtLogLoss: number;
  /** Current self-healing drift gate in [0.15, 1.0] */
  driftGate: number;
  /** Weight provenance: 'assistments-2009-real' or 'random-init' */
  pretrainedSource: string;
  /** Current experience-replay buffer size */
  replaySize: number;
}

/** Online honest calibration metrics (computed from PRE-update predictions). */
export function getCalibrationMetrics(model: NeuralModelState): CalibrationMetrics {
  const driftGate = clamp(model.driftGate ?? 1.0, 0.15, 1.0);
  const pretrainedSource = model.pretrainedSource ?? PRETRAINED_SOURCE_RANDOM;
  const replaySize = model.replayBuffer?.length ?? 0;
  if (model.samplesTrained <= 0) {
    return {
      brier: 0,
      logLoss: 0,
      accuracy: 0,
      samples: 0,
      irtBrier: 0,
      irtLogLoss: 0,
      driftGate,
      pretrainedSource,
      replaySize,
    };
  }
  const n = model.samplesTrained;
  return {
    brier: model.sumBrier / n,
    logLoss: model.sumLogLoss / n,
    accuracy: model.correctPredictions / n,
    samples: n,
    irtBrier: (model.sumIrtBrier ?? 0) / n,
    irtLogLoss: (model.sumIrtLogLoss ?? 0) / n,
    driftGate,
    pretrainedSource,
    replaySize,
  };
}

interface SampleGradients {
  gW1: number[][];
  gB1: number[];
  gW2: number[][];
  gB2: number[];
}

/**
 * Gradients of the weighted BCE prob-head + Huber time-head loss for ONE
 * sample evaluated against the CURRENT (pre-update) weights.
 */
function computeSampleGradients(
  model: NeuralModelState,
  sample: ReplaySample,
  warmup: number,
  batchMultiplier: number
): SampleGradients {
  const x = sample.x;
  const { w1, b1, w2, b2 } = model;

  const z1: number[] = [];
  const h: number[] = [];
  for (let i = 0; i < w1.length; i++) {
    let z = safeNum(b1[i]);
    const row = w1[i];
    for (let j = 0; j < x.length && j < row.length; j++) {
      z += safeNum(row[j]) * x[j];
    }
    z1.push(z);
    h.push(silu(z));
  }
  let z2Prob = safeNum(b2[0]);
  let z2Time = safeNum(b2[1]);
  for (let i = 0; i < h.length; i++) {
    z2Prob += safeNum(w2[0][i]) * h[i];
    z2Time += safeNum(w2[1][i]) * h[i];
  }

  const y = sample.y;
  const w = clamp(safeNum(sample.sampleWeight), 0, 2) * batchMultiplier;

  // Probability head: d(BCE)/d(deltaLogit) = (p - y); chain through the
  // warmup fade and 2.2*tanh(z/2.2).
  const p = clamp(
    sigmoid(logit(sample.irtPriorProb) + warmup * 2.2 * Math.tanh(clamp(z2Prob, -50, 50) / 2.2)),
    1e-7,
    1 - 1e-7
  );
  const t0 = Math.tanh(clamp(z2Prob, -50, 50) / 2.2);
  const dz2prob = w * (p - y) * (1 - t0 * t0) * warmup;

  // Time head: Huber loss on log-time-ratio = 0.7 * tanh(z2[1]), masked when
  // the student was distracted.
  const targetLogRatio = Math.log(clamp(safeNum(sample.actualTimeRatio), 0.25, 4.0));
  const huberDelta = 1.0;
  const t1 = Math.tanh(clamp(z2Time, -50, 50));
  const predLogRatio = 0.7 * t1;
  const e = predLogRatio - targetLogRatio;
  const huberGrad = Math.abs(e) <= huberDelta ? e : huberDelta * Math.sign(e);
  const dz2time = sample.trainTimeHead ? w * huberGrad * 0.7 * (1 - t1 * t1) : 0;

  const gW1: number[][] = [];
  const gB1: number[] = [];
  for (let i = 0; i < w1.length; i++) {
    const gh = (dz2prob * safeNum(w2[0][i]) + dz2time * safeNum(w2[1][i])) * siluDeriv(z1[i]);
    gB1.push(gh);
    const row: number[] = [];
    for (let j = 0; j < x.length; j++) {
      row.push(gh * x[j]);
    }
    gW1.push(row);
  }
  const gW2: number[][] = [
    w2[0].map((_, i) => dz2prob * h[i]),
    w2[1].map((_, i) => dz2time * h[i]),
  ];
  const gB2: number[] = [dz2prob, dz2time];

  return { gW1, gB1, gW2, gB2 };
}

/**
 * Online AdamW training step with real backpropagation through both heads,
 * hardened with mini-batch experience replay + the self-healing drift guard:
 *
 * - Weighted binary cross-entropy on probability vs. outcome (sampleWeight
 *   downweights e.g. distracted_away answers).
 * - Huber loss on log-time-ratio vs. log(clamp(actualTimeRatio, 0.25, 4.0)),
 *   masked (trainTimeHead = false) when the student was distracted.
 * - Honest A/B calibration tracking against the IRT prior (sumIrtBrier /
 *   sumIrtLogLoss + recent Brier EMAs).
 * - Drift guard (after 15 samples): if the neural Brier EMA exceeds the IRT
 *   EMA by more than 0.015, driftGate *= 0.85 (floor 0.15); when calibration
 *   recovers, driftGate += 0.05 (cap 1.0).
 * - Mini-batch replay (batch = 8, buffer cap 32): current sample at 1.5x
 *   weight + up to 7 evenly-spaced buffered samples, gradients averaged,
 *   global norm clipped at 1.0, AdamW with inverse-sqrt LR decay
 *   lr = 0.006 / sqrt(1 + t/80) and weight decay 0.008.
 *
 * Returns a NEW immutable NeuralModelState.
 */
export function trainNeuralModelStep(
  model: NeuralModelState,
  input: NeuralFeatureInput,
  isCorrect: boolean,
  actualTimeRatio: number,
  sampleWeight: number,
  trainTimeHead = true
): NeuralModelState {
  const prediction = predictQuestionOutcome(model, input);
  const x = prediction.features;
  const y = isCorrect ? 1 : 0;

  // --- Honest A/B calibration metrics using the PRE-update prediction ---
  const p = clamp(prediction.prob, 1e-7, 1 - 1e-7);
  const brier = (p - y) * (p - y);
  const logLoss = -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
  const irtP = clamp(prediction.irtPriorProb, 1e-7, 1 - 1e-7);
  const irtBrier = (irtP - y) * (irtP - y);
  const irtLogLoss = -(y * Math.log(irtP) + (1 - y) * Math.log(1 - irtP));
  const predictedOutcomeCorrect = (prediction.prob >= 0.5) === isCorrect;

  // --- Recent Brier EMAs (neural vs honest IRT baseline) ---
  const recentNeuralBrierEma =
    0.88 * clamp(model.recentNeuralBrierEma ?? 0.22, 0, 1) + 0.12 * brier;
  const recentIrtBrierEma =
    0.88 * clamp(model.recentIrtBrierEma ?? 0.22, 0, 1) + 0.12 * irtBrier;

  // --- Self-Healing Drift Guard ---
  let driftGate = clamp(model.driftGate ?? 1.0, 0.15, 1.0);
  if (model.samplesTrained >= 15) {
    if (recentNeuralBrierEma > recentIrtBrierEma + 0.015) {
      driftGate = Math.max(0.15, driftGate * 0.85);
    } else if (recentNeuralBrierEma <= recentIrtBrierEma) {
      driftGate = Math.min(1.0, driftGate + 0.05);
    }
  }

  // --- Mini-Batch Experience Replay (buffer cap 32) ---
  const currentSample: ReplaySample = {
    x,
    irtPriorProb: prediction.irtPriorProb,
    y,
    actualTimeRatio: clamp(safeNum(actualTimeRatio), 0, 10),
    sampleWeight: clamp(safeNum(sampleWeight), 0, 2),
    trainTimeHead,
  };
  const prevBuffer = Array.isArray(model.replayBuffer) ? model.replayBuffer : [];
  const replayBuffer = [...prevBuffer, currentSample].slice(-REPLAY_BUFFER_CAP);

  // Deterministic mini-batch: current sample (1.5x weight) + up to 7
  // evenly-spaced buffered samples (never re-picking the current one).
  const batch: Array<{ sample: ReplaySample; multiplier: number }> = [
    { sample: currentSample, multiplier: 1.5 },
  ];
  const others = Math.min(REPLAY_BATCH_SIZE - 1, replayBuffer.length - 1);
  for (let k = 0; k < others; k++) {
    const idx = Math.floor((k * (replayBuffer.length - 1)) / Math.max(1, others));
    batch.push({ sample: replayBuffer[idx], multiplier: 1.0 });
  }

  // --- Gradients: averaged across the mini-batch against CURRENT weights ---
  const warmup = effectiveNeuralWarmup(model);
  const gW1 = zeros2d(NEURAL_HIDDEN_DIM, NEURAL_INPUT_DIM);
  const gB1 = new Array<number>(NEURAL_HIDDEN_DIM).fill(0);
  const gW2 = zeros2d(2, NEURAL_HIDDEN_DIM);
  const gB2 = [0, 0];

  let totalWeight = 0;
  for (const { sample, multiplier } of batch) {
    totalWeight += clamp(safeNum(sample.sampleWeight), 0, 2) * multiplier;
  }
  if (totalWeight <= 0) totalWeight = 1;
  for (const { sample, multiplier } of batch) {
    const g = computeSampleGradients(model, sample, warmup, multiplier);
    const scale = (clamp(safeNum(sample.sampleWeight), 0, 2) * multiplier) / totalWeight;
    for (let i = 0; i < gW1.length; i++) {
      gB1[i] += scale * g.gB1[i];
      for (let j = 0; j < gW1[i].length; j++) {
        gW1[i][j] += scale * g.gW1[i][j];
      }
    }
    for (let k = 0; k < 2; k++) {
      gB2[k] += scale * g.gB2[k];
      for (let i = 0; i < gW2[k].length; i++) {
        gW2[k][i] += scale * g.gW2[k][i];
      }
    }
  }

  // --- Global gradient norm clipping (1.0) ---
  let normSq = 0;
  for (const row of gW1) for (const g of row) normSq += g * g;
  for (const g of gB1) normSq += g * g;
  for (const row of gW2) for (const g of row) normSq += g * g;
  for (const g of gB2) normSq += g * g;
  const norm = Math.sqrt(normSq);
  const clip = norm > 1.0 ? 1.0 / (norm + 1e-12) : 1;

  // --- AdamW with inverse-sqrt LR decay (lr = 0.006 / sqrt(1 + t/80), wd = 0.008) ---
  const beta1 = 0.9;
  const beta2 = 0.999;
  const weightDecay = 0.008;
  const eps = 1e-8;
  const t = model.step + 1;
  const lr = 0.006 / Math.sqrt(1 + t / 80);
  const biasCorr1 = 1 - Math.pow(beta1, t);
  const biasCorr2 = 1 - Math.pow(beta2, t);

  const m: number[][][] = model.m.map((block) => block.map((row) => [...row]));
  const v: number[][][] = model.v.map((block) => block.map((row) => [...row]));

  const { w1, b1, w2, b2 } = model;
  const newW1 = w1.map((row, i) =>
    row.map((param, j) => {
      const g = gW1[i][j];
      m[0][i][j] = beta1 * m[0][i][j] + (1 - beta1) * g * clip;
      v[0][i][j] = beta2 * v[0][i][j] + (1 - beta2) * g * g * clip * clip;
      const mHat = m[0][i][j] / biasCorr1;
      const vHat = v[0][i][j] / biasCorr2;
      return param - lr * (mHat / (Math.sqrt(vHat) + eps) + weightDecay * param);
    })
  );
  const newB1 = b1.map((param, i) => {
    const g = gB1[i];
    m[1][0][i] = beta1 * m[1][0][i] + (1 - beta1) * g * clip;
    v[1][0][i] = beta2 * v[1][0][i] + (1 - beta2) * g * g * clip * clip;
    const mHat = m[1][0][i] / biasCorr1;
    const vHat = v[1][0][i] / biasCorr2;
    return param - lr * (mHat / (Math.sqrt(vHat) + eps) + weightDecay * param);
  });
  const newW2 = w2.map((row, k) =>
    row.map((param, i) => {
      const g = gW2[k][i];
      m[2][k][i] = beta1 * m[2][k][i] + (1 - beta1) * g * clip;
      v[2][k][i] = beta2 * v[2][k][i] + (1 - beta2) * g * g * clip * clip;
      const mHat = m[2][k][i] / biasCorr1;
      const vHat = v[2][k][i] / biasCorr2;
      return param - lr * (mHat / (Math.sqrt(vHat) + eps) + weightDecay * param);
    })
  );
  const newB2 = b2.map((param, k) => {
    const g = gB2[k];
    m[3][0][k] = beta1 * m[3][0][k] + (1 - beta1) * g * clip;
    v[3][0][k] = beta2 * v[3][0][k] + (1 - beta2) * g * g * clip * clip;
    const mHat = m[3][0][k] / biasCorr1;
    const vHat = v[3][0][k] / biasCorr2;
    return param - lr * (mHat / (Math.sqrt(vHat) + eps) + weightDecay * param);
  });

  // --- Online honest counters (pre-update prediction) ---
  const fatigueSignal = clamp((safeNum(actualTimeRatio) - 1.25) / 1.5, 0, 1);

  return {
    ...model,
    w1: newW1,
    b1: newB1,
    w2: newW2,
    b2: newB2,
    m: m.map((block) => block.map((row) => [...row])),
    v: v.map((block) => block.map((row) => [...row])),
    step: t,
    samplesTrained: model.samplesTrained + 1,
    sumBrier: model.sumBrier + brier,
    sumLogLoss: model.sumLogLoss + logLoss,
    sumIrtBrier: (model.sumIrtBrier ?? 0) + irtBrier,
    sumIrtLogLoss: (model.sumIrtLogLoss ?? 0) + irtLogLoss,
    correctPredictions: model.correctPredictions + (predictedOutcomeCorrect ? 1 : 0),
    recentAccuracyEma:
      0.9 * clamp(safeNum(model.recentAccuracyEma), 0, 1) + 0.1 * (isCorrect ? 1 : 0),
    recentFatigueEma:
      0.95 * clamp(safeNum(model.recentFatigueEma), 0, 1) + 0.05 * fatigueSignal,
    currentStreak: isCorrect ? model.currentStreak + 1 : 0,
    recentNeuralBrierEma,
    recentIrtBrierEma,
    driftGate,
    replayBuffer,
  };
}