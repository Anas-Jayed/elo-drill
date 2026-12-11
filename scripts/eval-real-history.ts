/**
 * Real Exported-History Evaluator
 * ===============================
 * Reads an exported `answerHistory` JSON file (an array of
 * AnswerHistoryEntry, or an object with an `answerHistory` key) and
 * replays it against four predictors:
 *
 *   1. Plain Legacy Elo (K=40, 4-option guessing floor)
 *   2. 3PL-IRT + FSRS-5 forgetting-adjusted prior
 *   3. Pretrained Neural-Hybrid (zero-shot, frozen ASSISTments-2009 weights)
 *   4. Neural-Hybrid + Online Mini-Batch Personalization (engine replay +
 *      drift guard, adapting during the replayed session)
 *
 * Metrics: AUC-ROC, Log-Loss, Brier Score.
 *
 * Usage:
 *   npx tsx scripts/eval-real-history.ts [path/to/answerHistory.json]
 *
 * With no path given, prints usage and runs on a built-in realistic
 * synthetic sample so the pipeline can be smoke-tested.
 */

import { readFileSync } from 'node:fs';

import {
  analyzeBehavior,
  createDefaultTelemetry,
} from '../src/engine/behaviorTelemetry';
import {
  computeIrtPriorProb,
  computeQuestionComplexity,
  createInitialNeuralModel,
  mulberry32,
  predictQuestionOutcome,
  trainNeuralModelStep,
} from '../src/engine/neuralPredictor';
import {
  fsrsInitialState,
  fsrsNextState,
  fsrsRetrievability,
} from '../src/engine/fsrs';
import type {
  AnswerHistoryEntry,
  BehavioralState,
  NeuralModelState,
  PoolQuestion,
  QuestionTelemetry,
} from '../src/types/quiz';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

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
  return { auc: computeAuc(scores, labels), logLoss: sumLL / n, brier: sumBrier / n };
}

function loadHistory(path: string): AnswerHistoryEntry[] {
  const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { answerHistory?: unknown }).answerHistory)
      ? (parsed as { answerHistory: unknown[] }).answerHistory
      : null;
  if (!arr) {
    throw new Error(
      'Expected a JSON array of AnswerHistoryEntry (or { "answerHistory": [...] }).'
    );
  }
  return arr as AnswerHistoryEntry[];
}

// ---------------------------------------------------------------------------
// Built-in realistic synthetic sample (deterministic)
// ---------------------------------------------------------------------------

function buildSyntheticHistory(entries = 90): AnswerHistoryEntry[] {
  const rand = mulberry32(0x5eed1234);
  const concepts = ['c-git', 'c-make', 'c-gdb', 'c-flags', 'c-links', 'c-debug'];
  const concepts2: Record<string, number> = {
    'c-git': 1250,
    'c-make': 1150,
    'c-gdb': 950,
    'c-flags': 1300,
    'c-links': 1050,
    'c-debug': 1200,
  };
  const hiddenAbility = 1150;
  const weakConcepts = new Set(['c-gdb', 'c-flags']);

  const out: AnswerHistoryEntry[] = [];
  for (let i = 0; i < entries; i++) {
    const conceptId = concepts[i % concepts.length];
    const qElo = concepts2[conceptId] + Math.round((rand() - 0.5) * 60);
    const hasCode = rand() < 0.4;
    const isMulti = rand() < 0.15;
    let skill = hiddenAbility + (weakConcepts.has(conceptId) ? -260 : 0);
    if (hasCode) skill += 90;
    if (isMulti) skill -= 140;
    const c = isMulti ? 0.067 : 0.25;
    const trueP = c + (1 - c) / (1 + Math.pow(10, (qElo - skill) / 400));
    const isCorrect = rand() < trueP;

    const question: PoolQuestion = {
      id: `syn-${i}`,
      conceptId,
      topic: 'Tooling',
      elo: qElo,
      isMultiSelect: isMulti,
      question: `Practice question ${i} about ${conceptId} internals and typical usage patterns in real projects.`,
      codeSnippet: hasCode ? 'int main(void) {\n  return 0;\n}' : null,
      options: ['opt one', 'opt two', 'opt three', 'opt four'],
      correctIndices: [0],
      explanation: 'Synthetic explanation.',
    };
    const expectedMs = 12000;
    const timeRatio = Math.exp((rand() - 0.5) * 0.9);
    const active = expectedMs * timeRatio;
    const telemetry: QuestionTelemetry = {
      ...createDefaultTelemetry(active),
      totalWallTimeMs: active * 1.05,
      hoverCount: 2 + Math.floor(rand() * 6),
      hoverSwitches: Math.floor(rand() * 3),
      uniqueOptionsHovered: 1 + Math.floor(rand() * 3),
      selectionChanges: rand() < 0.2 ? 1 : 0,
    };
    const behavior = analyzeBehavior(question, telemetry, isCorrect, expectedMs);
    const state: BehavioralState = behavior.state;

    out.push({
      id: `syn-entry-${i}`,
      timestamp: Date.parse('2026-01-05T09:00:00Z') + i * 60_000,
      questionNumber: i + 1,
      questionId: question.id,
      conceptId,
      topic: question.topic,
      questionText: question.question,
      codeSnippet: question.codeSnippet,
      options: question.options,
      selectedIndices: isCorrect ? [0] : [1],
      correctIndices: [0],
      explanation: question.explanation,
      questionElo: qElo,
      difficultyTier: qElo < 1075 ? 'easy' : qElo < 1260 ? 'medium' : 'hard',
      isCorrect,
      predictedProb: clamp(trueP + (rand() - 0.5) * 0.1, 0.01, 0.99),
      eloDelta: 0,
      behavior: { ...behavior, summaryKey: state },
      telemetry,
      deliveryMode: 'adaptive',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Replay: compare the 4 predictors chronologically
// ---------------------------------------------------------------------------

interface ConceptFsrs {
  s: number;
  d: number;
  last: number;
}

function replay(history: AnswerHistoryEntry[]): void {
  const labels: number[] = [];
  const plainScores: number[] = [];
  const irtScores: number[] = [];
  const zsScores: number[] = [];
  const onlineScores: number[] = [];

  let ability = 1000; // shared IRT/neural track
  let plainAbility = 1000; // plain legacy Elo track
  let ema = 0.5;
  let streak = 0;
  let nSeen = 0;

  const conceptAbility = new Map<string, number>();
  const conceptAttempts = new Map<string, number>();
  const conceptFirstIdx = new Map<string, number>();
  const conceptFsrs = new Map<string, ConceptFsrs>();

  // Model 3: frozen pretrained zero-shot. Model 4: fresh personalization.
  const zsModel: NeuralModelState = createInitialNeuralModel();
  let onlineModel: NeuralModelState = createInitialNeuralModel();

  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    const qElo = Number.isFinite(entry.questionElo) ? entry.questionElo : 1000;
    const isMulti = entry.correctIndices.length > 1;
    const y = entry.isCorrect ? 1 : 0;
    const concept = entry.conceptId;

    const fs = conceptFsrs.get(concept);
    const R = fs ? fsrsRetrievability(Math.max(0, i - fs.last) / 6, fs.s) : 1;

    const cAbility = conceptAbility.get(concept) ?? 1000;
    const effElo = 0.6 * ability + 0.4 * cAbility;
    const irtPriorRaw = computeIrtPriorProb(effElo, qElo, isMulti);

    // Model 1: plain legacy Elo (K=40, guessing floor)
    const pPlain = 0.25 + 0.75 / (1 + Math.pow(10, (qElo - plainAbility) / 400));
    // Model 2: 3PL IRT + FSRS-5 forgetting-adjusted difficulty
    const forgettingAdjustedElo = qElo - 300 * Math.log10(Math.max(0.05, R));
    const pIrtFsrs = computeIrtPriorProb(effElo, forgettingAdjustedElo, isMulti);

    // Shared 14-feature pipeline
    const input = {
      topicElo: ability,
      conceptElo: cAbility,
      questionElo: qElo,
      effectiveElo: effElo,
      topicRd: clamp(220 * Math.pow(0.97, nSeen), 60, 260),
      conceptRd: clamp(220 * Math.pow(0.9, conceptAttempts.get(concept) ?? 0), 60, 260),
      conceptRetrievability: R,
      isMultiSelect: isMulti,
      hasCode: entry.codeSnippet !== null,
      questionComplexity: computeQuestionComplexity({
        question: entry.questionText,
        codeSnippet: entry.codeSnippet,
        options: entry.options,
        isMultiSelect: isMulti,
      }),
      recentAccuracyEma: ema,
      currentStreak: streak,
      recentFatigueEma: clamp((entry.behavior.timeRatio - 1.25) / 1.5, 0, 1),
      topicAge: i - (conceptFirstIdx.get(concept) ?? i),
    };

    labels.push(y);
    plainScores.push(pPlain);
    irtScores.push(pIrtFsrs);
    zsScores.push(predictQuestionOutcome(zsModel, input).prob);
    onlineScores.push(predictQuestionOutcome(onlineModel, input).prob);

    // Post-observation updates (identical information for all models)
    const rating = entry.isCorrect ? 3 : 1;
    if (fs) {
      const next = fsrsNextState(fs.s, fs.d, R, rating);
      conceptFsrs.set(concept, { s: next.stability, d: next.difficulty, last: i });
    } else {
      const init = fsrsInitialState(rating);
      conceptFsrs.set(concept, { s: init.stability, d: init.difficulty, last: i });
      conceptFirstIdx.set(concept, i);
    }

    ability += 40 * (y - irtPriorRaw);
    plainAbility += 40 * (y - pPlain);
    const expectedConcept = 0.25 + 0.75 / (1 + Math.pow(10, (qElo - cAbility) / 400));
    conceptAbility.set(concept, cAbility + 40 * (y - expectedConcept));
    conceptAttempts.set(concept, (conceptAttempts.get(concept) ?? 0) + 1);
    ema = 0.85 * ema + 0.15 * y;
    streak = entry.isCorrect ? streak + 1 : 0;
    nSeen += 1;

    // Model 4: real online personalization through the engine step
    onlineModel = trainNeuralModelStep(
      onlineModel,
      input,
      entry.isCorrect,
      entry.behavior.timeRatio,
      entry.behavior.learningWeight,
      entry.behavior.state !== 'distracted_away'
    );
  }

  const plain = computeMetrics(plainScores, labels);
  const irt = computeMetrics(irtScores, labels);
  const zs = computeMetrics(zsScores, labels);
  const online = computeMetrics(onlineScores, labels);

  console.log('');
  console.log(`## Comparison on ${history.length} replayed interactions`);
  console.log('');
  console.log('| Model | AUC-ROC | Log-Loss | Brier |');
  console.log('|---|---:|---:|---:|');
  console.log(`| 1. Plain Legacy Elo (K=40) | ${plain.auc.toFixed(4)} | ${plain.logLoss.toFixed(4)} | ${plain.brier.toFixed(4)} |`);
  console.log(`| 2. 3PL-IRT + FSRS-5 prior | ${irt.auc.toFixed(4)} | ${irt.logLoss.toFixed(4)} | ${irt.brier.toFixed(4)} |`);
  console.log(`| 3. Pretrained Neural-Hybrid (zero-shot) | ${zs.auc.toFixed(4)} | ${zs.logLoss.toFixed(4)} | ${zs.brier.toFixed(4)} |`);
  console.log(`| 4. Neural-Hybrid + Online Personalization | ${online.auc.toFixed(4)} | ${online.logLoss.toFixed(4)} | ${online.brier.toFixed(4)} |`);
  console.log('');
  const finalGate = onlineModel.driftGate ?? 1.0;
  console.log(
    `Online personalization ended with driftGate=${finalGate.toFixed(3)}, ` +
      `replay buffer=${onlineModel.replayBuffer?.length ?? 0}/32, ` +
      `samplesTrained=${onlineModel.samplesTrained}.`
  );
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    console.log('Usage: npx tsx scripts/eval-real-history.ts [path/to/answerHistory.json]');
    console.log('');
    console.log('Reads an exported answerHistory JSON (array of AnswerHistoryEntry,');
    console.log('or { "answerHistory": [...] }) and compares Plain Elo vs 3PL-IRT+FSRS');
    console.log('vs Pretrained Neural-Hybrid vs Neural-Hybrid + Online Personalization.');
    console.log('');
    console.log('No path given — running on the built-in realistic synthetic sample.');
    console.log('');
    replay(buildSyntheticHistory());
    return;
  }
  const history = loadHistory(args[0]);
  if (history.length === 0) {
    console.error('The provided history file contains no entries.');
    process.exit(1);
  }
  replay(history);
}

main();