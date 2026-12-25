/**
 * Phase 1 Offline Simulation Benchmark
 * =====================================
 * Loads the REAL 182-question community pool and simulates 5 realistic
 * synthetic student profiles x 5 deterministic seeds x 80 questions each
 * (2,000 simulated interactions per engine) against a hidden ground-truth
 * student model, fairly comparing:
 *
 *   - Legacy plain-Elo engine (selectNextQuestionLegacy + applyAnswerToProgressLegacy)
 *   - New Neural-Hybrid engine (selectNextQuestion + applyAnswerToProgress)
 *
 * Metrics: prediction Log-Loss, Brier Score, ability-estimation RMSE vs.
 * ground-truth topic skills, ZPD Alignment % (true success probability in
 * [0.55, 0.85]), and Weakest-Concept Exposure & Remediation Rate.
 *
 * Run with: npx tsx scripts/benchmark.ts
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  applyAnswerToProgress,
  applyAnswerToProgressLegacy,
  computeExpectedScore,
  createInitialProgress,
  extractTopics,
  selectNextQuestion,
  selectNextQuestionLegacy,
} from '../src/engine/eloEngine';
import { estimateExpectedTimeMs } from '../src/engine/behaviorTelemetry';
import { mulberry32 } from '../src/engine/neuralPredictor';
import type { PoolQuestion, QuestionTelemetry, UserProgress } from '../src/types/quiz';

// ---------------------------------------------------------------------------
// Deterministic global RNG (engines internally use Math.random for shuffling
// and retry delays — we seed it so the whole benchmark is reproducible).
// ---------------------------------------------------------------------------
const masterRandom = mulberry32(0xc0ffee);
Math.random = masterRandom;

// Simulated wall clock (ruling (d) option 1, reviewer 2026-12-25): both
// engines read Date.now() for feedback-separation windows (2-min retry floor,
// 10-min cooldown, 12-h evidence rule), so on real time every simulated
// interaction lands in the same millisecond and the windows are meaningless.
// Advance a deterministic clock by SIM_MINUTES_PER_QUESTION per interaction;
// each session restarts from the base instant. Fair A/B: both engines share
// this clock. Metrics/dumps contain no absolute timestamps, so results stay
// reproducible.
const SIM_MINUTES_PER_QUESTION = 30;
const sessionBaseMs = Date.now();
let simNowMs = sessionBaseMs;
Date.now = () => simNowMs;
function resetClock(): void {
  simNowMs = sessionBaseMs;
}
function advanceClock(): void {
  simNowMs += SIM_MINUTES_PER_QUESTION * 60_000;
}

const QUESTIONS_PER_SESSION = 80;
const SEEDS = [101, 202, 303, 404, 505];

// ---------------------------------------------------------------------------
// Ground-truth pool
// ---------------------------------------------------------------------------
const POOL_PATH = resolve(process.cwd(), 'public/community/software-engineering-mcq.json');
const pool = JSON.parse(readFileSync(POOL_PATH, 'utf-8')) as PoolQuestion[];
if (!Array.isArray(pool) || pool.length === 0) {
  throw new Error(`Failed to load question pool from ${POOL_PATH}`);
}
const TOPICS = extractTopics(pool);

// ---------------------------------------------------------------------------
// Student profiles
// ---------------------------------------------------------------------------
interface StudentProfile {
  name: string;
  base: number;
  topicMods: Record<string, number>;
  codeBonus: number;
  multiPenalty: number;
  distractionProb: number;
  rushOnHard: boolean;
  forgetting: boolean;
}

const PROFILES: StudentProfile[] = [
  {
    name: 'SpikySpecialist',
    base: 1100,
    topicMods: { Git: 250, Makefiles: -280, 'GDB & Valgrind': -280 },
    codeBonus: 150,
    multiPenalty: -180,
    distractionProb: 0,
    rushOnHard: false,
    forgetting: false,
  },
  {
    name: 'DistractedLearner',
    base: 1120,
    topicMods: {},
    codeBonus: 0,
    multiPenalty: 0,
    distractionProb: 0.22,
    rushOnHard: false,
    forgetting: false,
  },
  {
    name: 'ForgettingStudent',
    base: 1050,
    topicMods: {},
    codeBonus: 0,
    multiPenalty: 0,
    distractionProb: 0,
    rushOnHard: false,
    forgetting: true,
  },
  {
    name: 'FastBeginner',
    base: 880,
    topicMods: {},
    codeBonus: 0,
    multiPenalty: 0,
    distractionProb: 0,
    rushOnHard: true,
    forgetting: false,
  },
  {
    name: 'AdvancedAllRounder',
    base: 1320,
    topicMods: {},
    codeBonus: 0,
    multiPenalty: -150,
    distractionProb: 0,
    rushOnHard: false,
    forgetting: false,
  },
];

/** Ground-truth skill for a question before noise, given the student state. */
function trueSkillFor(
  profile: StudentProfile,
  q: PoolQuestion,
  conceptGap: number
): number {
  let skill = profile.base + (profile.topicMods[q.topic] ?? 0);
  if (q.codeSnippet !== null) skill += profile.codeBonus;
  if (q.isMultiSelect) skill += profile.multiPenalty;
  if (profile.forgetting) {
    // Rapid concept memory decay unless reinforced at spaced intervals
    skill -= Math.min(300, Math.max(0, conceptGap - 10) * 7);
  }
  return skill;
}

function trueSuccessProbability(profile: StudentProfile, q: PoolQuestion, conceptGap: number): number {
  const skill = trueSkillFor(profile, q, conceptGap);
  const c = q.isMultiSelect ? 0.067 : 0.25;
  return c + (1 - c) / (1 + Math.pow(10, (q.elo - skill) / 400));
}

/** Ground-truth topic skill used for ability-estimation RMSE. */
function groundTruthTopicSkill(profile: StudentProfile, topic: string): number {
  return profile.base + (profile.topicMods[topic] ?? 0);
}

// ---------------------------------------------------------------------------
// Per-profile weakest-concept ground truth (bottom quartile of true mastery)
// ---------------------------------------------------------------------------
function getWeakConceptsForProfile(profile: StudentProfile): Set<string> {
  const conceptProbSum = new Map<string, { sum: number; count: number }>();
  for (const q of pool) {
    const p = trueSuccessProbability(profile, q, 0);
    const cur = conceptProbSum.get(q.conceptId);
    if (!cur) conceptProbSum.set(q.conceptId, { sum: p, count: 1 });
    else {
      cur.sum += p;
      cur.count += 1;
    }
  }
  const sorted = [...conceptProbSum.entries()].sort(
    (a, b) => a[1].sum / a[1].count - b[1].sum / b[1].count
  );
  const cutoff = Math.max(1, Math.floor(sorted.length * 0.25));
  return new Set(sorted.slice(0, cutoff).map(([id]) => id));
}

// ---------------------------------------------------------------------------
// Simulated response + telemetry
// ---------------------------------------------------------------------------
function gaussFrom(rand: () => number): number {
  const u1 = Math.max(1e-9, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function wrongSelection(renderedCorrect: number[], isMultiSelect: boolean): number[] {
  if (isMultiSelect && renderedCorrect.length > 1) {
    // Partial selection: still incorrect
    return [renderedCorrect[0]];
  }
  for (let i = 0; i < 4; i++) {
    if (!renderedCorrect.includes(i)) return [i];
  }
  return [0];
}

interface SimulatedResponse {
  isCorrect: boolean;
  selectedIndices: number[];
  telemetry: QuestionTelemetry;
  distracted: boolean;
  rushed: boolean;
}

function simulateResponse(
  profile: StudentProfile,
  q: PoolQuestion,
  renderedCorrect: number[],
  trueP: number,
  rand: () => number
): SimulatedResponse {
  const expectedMs = estimateExpectedTimeMs(q);
  const distracted = profile.distractionProb > 0 && rand() < profile.distractionProb;
  const rushing =
    profile.rushOnHard && q.elo > profile.base + 180 && rand() < 0.45;

  let isCorrect: boolean;
  if (distracted) {
    // Distraction event: mostly random click -> rarely correct
    isCorrect = rand() < 0.2;
  } else if (rushing) {
    // Rushed guess on hard questions
    isCorrect = rand() < 0.25;
  } else {
    isCorrect = rand() < trueP;
  }

  const selectedIndices = isCorrect
    ? [...renderedCorrect]
    : wrongSelection(renderedCorrect, q.isMultiSelect);

  const g = gaussFrom(rand);
  let telemetry: QuestionTelemetry;
  if (rushing) {
    const active = 600 + rand() * 700;
    telemetry = {
      activeTimeMs: active,
      totalWallTimeMs: active,
      timeToFirstInteractionMs: active * 0.8,
      hoverCount: Math.floor(rand() * 2),
      hoverSwitches: 0,
      uniqueOptionsHovered: 1,
      optionHoverMs: [active * 0.4, active * 0.3, active * 0.2, active * 0.1],
      selectionChanges: 0,
      tabBlurCount: 0,
      idleMs: 0,
    };
  } else if (distracted) {
    const active = expectedMs * (0.5 + rand() * 0.4);
    telemetry = {
      activeTimeMs: active,
      totalWallTimeMs: active + 25000 + rand() * 40000,
      timeToFirstInteractionMs: expectedMs * 0.3,
      hoverCount: 1 + Math.floor(rand() * 3),
      hoverSwitches: Math.floor(rand() * 2),
      uniqueOptionsHovered: 1 + Math.floor(rand() * 2),
      optionHoverMs: [active * 0.4, active * 0.3, active * 0.2, active * 0.1],
      selectionChanges: rand() < 0.3 ? 1 : 0,
      tabBlurCount: 1 + Math.floor(rand() * 2),
      idleMs: 18000 + rand() * 25000,
    };
  } else {
    const active = Math.min(
      expectedMs * 2.5,
      Math.max(expectedMs * 0.3, expectedMs * Math.exp(g * 0.45))
    );
    telemetry = {
      activeTimeMs: active,
      totalWallTimeMs: active * (1 + rand() * 0.12),
      timeToFirstInteractionMs: expectedMs * (0.15 + rand() * 0.3),
      hoverCount: 3 + Math.floor(rand() * 7),
      hoverSwitches: Math.floor(rand() * 3),
      uniqueOptionsHovered: 1 + Math.min(3, Math.floor(rand() * 3)),
      optionHoverMs: [active * 0.4, active * 0.3, active * 0.2, active * 0.1],
      selectionChanges: rand() < 0.25 ? 1 + Math.floor(rand() * 2) : 0,
      tabBlurCount: 0,
      idleMs: rand() < 0.08 ? 9000 : 0,
    };
  }

  return { isCorrect, selectedIndices, telemetry, distracted, rushed: rushing };
}

// ---------------------------------------------------------------------------
// Session simulation
// ---------------------------------------------------------------------------
interface QuestionRecord {
  topic: string;
  conceptId: string;
  isCorrect: boolean;
  trueP: number;
  predictedP: number;
  weakConcept: boolean;
}

interface SessionResult {
  records: QuestionRecord[];
  topicErrors: number[]; // squared error per topic at session end
  weakExposure: number; // # delivered questions on weak concepts
  remediatedConcepts: number; // weak concepts w/ a wrong then later right answer
  failedWeakConcepts: number; // weak concepts that had >= 1 wrong answer
}

function runSession(engine: 'legacy' | 'hybrid', profile: StudentProfile, seed: number): SessionResult {
  const rand = mulberry32(seed * 7919 + PROFILES.indexOf(profile) * 104729 + (engine === 'legacy' ? 1 : 2));
  resetClock();
  const weakConcepts = getWeakConceptsForProfile(profile);

  let progress: UserProgress = createInitialProgress(TOPICS);
  const records: QuestionRecord[] = [];
  const conceptLastSeen = new Map<string, number>();

  // Track per-concept wrong->right remediation for weak concepts
  const weakConceptWrong = new Map<string, boolean>();
  const weakConceptRemedied = new Map<string, boolean>();

  for (let i = 0; i < QUESTIONS_PER_SESSION; i++) {
    const rendered =
      engine === 'legacy'
        ? selectNextQuestionLegacy(pool, progress, null)
        : selectNextQuestion(pool, progress, null, 'adaptive');
    if (!rendered) break;
    const q = rendered.source;

    const gap = conceptLastSeen.has(q.conceptId) ? i - (conceptLastSeen.get(q.conceptId) as number) : i + 1;
    conceptLastSeen.set(q.conceptId, i);

    const trueP = trueSuccessProbability(profile, q, gap);
    const predictedP =
      engine === 'legacy'
        ? computeExpectedScore(q.elo, progress.topicStats[q.topic]?.elo ?? 1000)
        : (rendered.predictedProb ?? computeExpectedScore(q.elo, progress.topicStats[q.topic]?.elo ?? 1000));

    const sim = simulateResponse(profile, q, rendered.correctIndices, trueP, rand);

    if (weakConcepts.has(q.conceptId)) {
      if (!sim.isCorrect) weakConceptWrong.set(q.conceptId, true);
      else if (weakConceptWrong.get(q.conceptId)) weakConceptRemedied.set(q.conceptId, true);
    }

    records.push({
      topic: q.topic,
      conceptId: q.conceptId,
      isCorrect: sim.isCorrect,
      trueP,
      predictedP,
      weakConcept: weakConcepts.has(q.conceptId),
    });

    const applied =
      engine === 'legacy'
        ? applyAnswerToProgressLegacy(progress, rendered, sim.selectedIndices)
        : applyAnswerToProgress(progress, rendered, sim.selectedIndices, sim.telemetry);
    progress = applied.nextProgress;
    advanceClock();
  }

  // Ability-estimation RMSE vs ground-truth topic skills
  const topicErrors: number[] = [];
  for (const topic of TOPICS) {
    const est = progress.topicStats[topic]?.elo ?? 1000;
    const truth = groundTruthTopicSkill(profile, topic);
    topicErrors.push((est - truth) ** 2);
  }

  let weakExposure = 0;
  for (const r of records) if (r.weakConcept) weakExposure++;

  return {
    records,
    topicErrors,
    weakExposure,
    remediatedConcepts: weakConceptRemedied.size,
    failedWeakConcepts: weakConceptWrong.size,
  };
}

// ---------------------------------------------------------------------------
// Aggregation + reporting
// ---------------------------------------------------------------------------
interface Agg {
  samples: number;
  logLoss: number;
  brier: number;
  rmse: number;
  zpdPct: number;
  weakExposurePct: number;
  remediationPct: number;
}

function aggregate(sessions: SessionResult[]): Agg {
  let samples = 0;
  let sumLogLoss = 0;
  let sumBrier = 0;
  let sumSqErr = 0;
  let errCount = 0;
  let zpdHits = 0;
  let weakExposure = 0;
  let totalDelivered = 0;
  let remedied = 0;
  let failed = 0;

  for (const s of sessions) {
    for (const r of s.records) {
      samples++;
      totalDelivered++;
      const p = Math.min(1 - 1e-9, Math.max(1e-9, r.predictedP));
      const y = r.isCorrect ? 1 : 0;
      sumLogLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
      sumBrier += (p - y) ** 2;
      if (r.trueP >= 0.55 && r.trueP <= 0.85) zpdHits++;
      if (r.weakConcept) weakExposure++;
    }
    for (const e of s.topicErrors) {
      sumSqErr += e;
      errCount++;
    }
    remedied += s.remediatedConcepts;
    failed += s.failedWeakConcepts;
  }

  return {
    samples,
    logLoss: sumLogLoss / Math.max(1, samples),
    brier: sumBrier / Math.max(1, samples),
    rmse: Math.sqrt(sumSqErr / Math.max(1, errCount)),
    zpdPct: (100 * zpdHits) / Math.max(1, totalDelivered),
    weakExposurePct: (100 * weakExposure) / Math.max(1, totalDelivered),
    remediationPct: (100 * remedied) / Math.max(1, failed),
  };
}

function fmt(x: number, digits = 4): string {
  return x.toFixed(digits);
}

function main(): void {
  console.log('# Phase 1 Offline Simulation Benchmark');
  console.log('');
  console.log(`Pool: \`${POOL_PATH.split('/').pop()}\` — **${pool.length} questions**, ${TOPICS.length} topics, ${new Set(pool.map((q) => q.conceptId)).size} concepts.`);
  console.log(
    `Design: ${PROFILES.length} student profiles x ${SEEDS.length} deterministic seeds x ${QUESTIONS_PER_SESSION} questions = **${PROFILES.length * SEEDS.length * QUESTIONS_PER_SESSION} simulated interactions per engine**.`
  );
  console.log('');

  const legacySessions: SessionResult[][] = PROFILES.map(() => []);
  const hybridSessions: SessionResult[][] = PROFILES.map(() => []);

  for (let pi = 0; pi < PROFILES.length; pi++) {
    for (const seed of SEEDS) {
      legacySessions[pi].push(runSession('legacy', PROFILES[pi], seed));
      hybridSessions[pi].push(runSession('hybrid', PROFILES[pi], seed));
    }
  }

  const legacyOverall = aggregate(legacySessions.flat());
  const hybridOverall = aggregate(hybridSessions.flat());

  console.log('## Overall (all profiles pooled)');
  console.log('');
  console.log('| Metric | Legacy Elo | Neural-Hybrid | Winner |');
  console.log('|---|---:|---:|:---:|');
  const row = (name: string, a: number, b: number, digits: number, lowerIsBetter: boolean) => {
    const hybridWins = lowerIsBetter ? b < a : b > a;
    const legacyWins = lowerIsBetter ? a < b : a > b;
    const w = a === b ? '—' : hybridWins ? '**Hybrid**' : legacyWins ? 'Legacy' : '—';
    console.log(`| ${name} | ${fmt(a, digits)} | ${fmt(b, digits)} | ${w} |`);
  };
  row('Prediction Log-Loss (lower better)', legacyOverall.logLoss, hybridOverall.logLoss, 4, true);
  row('Prediction Brier (lower better)', legacyOverall.brier, hybridOverall.brier, 4, true);
  row('Ability RMSE vs ground truth (lower better)', legacyOverall.rmse, hybridOverall.rmse, 1, true);
  row('ZPD Alignment % (higher better)', legacyOverall.zpdPct, hybridOverall.zpdPct, 1, false);
  row('Weakest-Concept Exposure % (higher better)', legacyOverall.weakExposurePct, hybridOverall.weakExposurePct, 1, false);
  row('Weak-Concept Remediation % (higher better)', legacyOverall.remediationPct, hybridOverall.remediationPct, 1, false);
  console.log('');

  console.log('## Per-profile breakdown');
  console.log('');
  console.log(
    '| Profile | Engine | Log-Loss | Brier | RMSE | ZPD % | Weak Exposure % | Remediation % |'
  );
  console.log('|---|---|---:|---:|---:|---:|---:|---:|');
  for (let pi = 0; pi < PROFILES.length; pi++) {
    const a = aggregate(legacySessions[pi]);
    const b = aggregate(hybridSessions[pi]);
    console.log(
      `| ${PROFILES[pi].name} | Legacy | ${fmt(a.logLoss)} | ${fmt(a.brier)} | ${fmt(a.rmse, 1)} | ${fmt(a.zpdPct, 1)} | ${fmt(a.weakExposurePct, 1)} | ${fmt(a.remediationPct, 1)} |`
    );
    console.log(
      `| ${PROFILES[pi].name} | Hybrid | ${fmt(b.logLoss)} | ${fmt(b.brier)} | ${fmt(b.rmse, 1)} | ${fmt(b.zpdPct, 1)} | ${fmt(b.weakExposurePct, 1)} | ${fmt(b.remediationPct, 1)} |`
    );
  }
  console.log('');
  console.log(
    `Samples per engine: legacy=${legacyOverall.samples}, hybrid=${hybridOverall.samples}.`
  );
}

main();