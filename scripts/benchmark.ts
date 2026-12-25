/**
 * Phase 1 Offline Simulation Benchmark (+ Chen 2025 MMI CAT & sigmaB Stress Test)
 * ==============================================================================
 * Loads the REAL 182-question community pool and simulates 5 realistic
 * synthetic student profiles x 5 deterministic seeds against a hidden
 * ground-truth student model, fairly comparing:
 *
 *   1. Full 80-question Adaptive Study Session (2,000 interactions/arm):
 *      - Legacy plain-Elo engine (`selectNextQuestionLegacy` + `applyAnswerToProgressLegacy`)
 *      - Canonical 3PL-IRT Posterior MI (`selectNextQuestion` + `applyAnswerToProgress`)
 *      - Benchmark-only MaxiMin Information (MMI, Chen 2025 BRM) adaptive arm
 *   2. Cold-Start Pure CAT Diagnostics (10Q Sprint & 20Q Mock /20):
 *      - Current Posterior MI (`selectBoundedSessionQuestion(..., 'exam_sim')`)
 *      - Benchmark-only MaxiMin Information (MMI, Chen 2025 BRM)
 *   3. Noisy LLM Difficulty Stress Test (`arXiv:2602.06631` / `2607.28634`):
 *      - Pointwise 3PL EAP (`sigmaB = 0`) vs. 3-point Gauss-Hermite quadrature
 *        (`sigmaB = PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B = 0.50` logit ≈ 100 Elo SD)
 *
 * Canonical production engine stays untouched; MMI and noisy-pool arms live
 * strictly inside this offline benchmark script.
 *
 * Run with: npx tsx scripts/benchmark.ts
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  applyAnswerToProgress,
  applyAnswerToProgressLegacy,
  computeConceptRemediationPriority,
  computeExpectedScore,
  conceptRetrievability,
  createDefaultConceptStats,
  createInitialProgress,
  ensureProgressShape,
  extractTopics,
  getConceptLastFeedbackMs,
  getTopicPosteriorAt,
  hasRecentFeedbackExposure,
  selectBoundedSessionQuestion,
  selectNextQuestion,
  selectNextQuestionLegacy,
  shuffleQuestionForRender,
} from '../src/engine/eloEngine';
import { estimateExpectedTimeMs, isInvalidSubmission } from '../src/engine/behaviorTelemetry';
import { mulberry32 } from '../src/engine/neuralPredictor';
import {
  computeCalibrationMetrics,
  computeMaxiMinInformation,
  CONCEPT_EVIDENCE,
  createEapPriorLogPost,
  evaluateItemCurve,
  getItemCurve,
  guessingFloor,
  logPostToProbs,
  posteriorPredictiveProb,
  PSYCHOMETRICS,
  summarizeEapPosterior,
  updateEapPosterior,
} from '../src/engine/psychometrics';
import {
  INITIAL_TOPIC_ELO,
  type AnswerHistoryEntry,
  type PoolQuestion,
  type PredictionSnapshot,
  type QuestionTelemetry,
  type RenderedQuestion,
  type UserProgress,
} from '../src/types/quiz';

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
// Benchmark-only MaxiMin Information (MMI, Chen 2025 BRM) CAT Selectors
// ---------------------------------------------------------------------------

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function attachBenchmarkPrediction(
  rendered: RenderedQuestion,
  meanP: number,
  expectedTimeMs: number,
  predictedAtMs: number
): RenderedQuestion {
  const snapshot: PredictionSnapshot = Object.freeze({
    modelVersion: 2,
    modelKind: 'irt-v2',
    forecastOrigin: 'selection',
    predictedAtMs,
    predictedProb: meanP,
    guessingFloor: guessingFloor(rendered.source.isMultiSelect),
  });
  return {
    ...rendered,
    predictedProb: meanP,
    prediction: snapshot,
    expectedTimeMs,
    selectionReasonCode: 'calibration_probe',
  };
}

/**
 * Benchmark-only adaptive selector mirroring `selectNextQuestion(..., 'adaptive')`
 * while swapping the posterior Mutual Information term for Chen (2025, BRM)
 * MaxiMin Information over the 41-node 95% credible interval.
 */
function selectNextQuestionMmi(
  poolQuestions: PoolQuestion[],
  progress: UserProgress
): RenderedQuestion | null {
  if (poolQuestions.length === 0) return null;
  const p = ensureProgressShape(progress);
  const seenSet = new Set(p.seenQuestionIds);
  const skippedSet = new Set(p.skippedQuestionIds);
  const activePool = poolQuestions.filter((q) => !skippedSet.has(q.id));
  const usablePool = activePool.length > 0 ? activePool : poolQuestions;
  const topics = extractTopics(usablePool);
  if (topics.length === 0) return null;

  const selectionTimeMs = Date.now();
  const queuedConceptIds = new Set(p.retryQueue.map((r) => r.conceptId));
  const independentCandidates = usablePool.filter((q) => !queuedConceptIds.has(q.conceptId));

  // Delegate retry-queue turns to canonical `selectNextQuestion` when a retry is due
  // (or pool is exhausted) so retry spacing/caps stay 100% identical across arms.
  let validSeen = 0;
  let recentRetryCount = 0;
  for (let i = p.answerHistory.length - 1; i >= 0 && validSeen < 9; i--) {
    const h = p.answerHistory[i];
    const isValid =
      typeof h.isValidAttempt === 'boolean'
        ? h.isValidAttempt
        : h.telemetry && typeof h.telemetry.activeTimeMs === 'number'
          ? !isInvalidSubmission(h.telemetry.activeTimeMs)
          : true;
    if (!isValid) continue;
    validSeen++;
    if (h.deliveryMode === 'retry_twin' || h.deliveryMode === 'retry_shuffled') {
      recentRetryCount++;
    }
  }
  const hasDueRetry = p.retryQueue.some((item) => item.dueAtQuestion <= p.questionNumber);
  if (independentCandidates.length === 0 || (hasDueRetry && recentRetryCount < 3)) {
    const canonicalPick = selectNextQuestion(poolQuestions, p, null, 'adaptive');
    if (
      canonicalPick &&
      (canonicalPick.deliveryMode === 'retry_twin' ||
        canonicalPick.deliveryMode === 'retry_shuffled' ||
        canonicalPick.retryId !== null ||
        independentCandidates.length === 0)
    ) {
      return canonicalPick;
    }
  }

  const topicLogPostMap = new Map<string, number[]>();
  const topicProbsMap = new Map<string, Float64Array>();
  for (const topic of topics) {
    const lp = getTopicPosteriorAt(p.topicStats[topic], selectionTimeMs);
    topicLogPostMap.set(topic, lp);
    topicProbsMap.set(topic, logPostToProbs(lp));
  }

  let bestQuestion: PoolQuestion | null = null;
  let bestScore = -Infinity;
  let bestMeanP = 0.5;
  let bestExpectedMs = 20_000;

  for (const q of independentCandidates) {
    const topicStat = p.topicStats[q.topic];
    const conceptStat =
      p.conceptStats[q.conceptId] ?? createDefaultConceptStats(q.conceptId, q.topic);
    const topicLogPost = topicLogPostMap.get(q.topic)!;
    const topicProbs = topicProbsMap.get(q.topic)!;

    const curve = getItemCurve(q.elo, q.isMultiSelect);
    const { meanP } = evaluateItemCurve(topicProbs, curve);
    const mmi = computeMaxiMinInformation(topicLogPost, q.elo, q.isMultiSelect);
    const expectedTimeMs = estimateExpectedTimeMs(q);
    const retrievability = conceptRetrievability(
      conceptStat.attempts > 0 ? conceptStat : undefined,
      p.questionNumber,
      selectionTimeMs
    );

    const zpd = 1 - Math.abs(meanP - 0.72) * 2.2;
    const info = mmi * 0.45;
    const forget =
      conceptStat.attempts > 0 && retrievability < 0.9
        ? clamp((0.9 - retrievability) / 0.2, 0, 1) * 0.9
        : 0;
    const conceptUrgency = computeConceptRemediationPriority(conceptStat);
    const topicElo = topicStat?.elo ?? INITIAL_TOPIC_ELO;
    const topicWeak = clamp((INITIAL_TOPIC_ELO - topicElo) / 600, 0, 0.25);
    const weak = conceptUrgency * 0.55 + topicWeak * 0.6;
    const sinceTopicAsked = p.questionNumber - (topicStat?.lastAskedAt ?? 0);
    const coverage = clamp((sinceTopicAsked - 3) * 0.045, 0, 0.65);
    const unseen = seenSet.has(q.id) ? 0 : 0.55;

    let penalty = 0;
    if (q.id === p.lastQuestionId) penalty -= 0.6;
    if (seenSet.has(q.id)) {
      const lastSeen = p.questionStats[q.id]?.lastSeenAt ?? 0;
      const age = p.questionNumber - lastSeen;
      if (age < 4) penalty -= 1.4 * (1 - age / 4);
    }
    if (hasRecentFeedbackExposure(p, q.conceptId, selectionTimeMs)) penalty -= 1.2;
    if (q.conceptId === p.lastConceptId) penalty -= 0.5;
    if (p.lastTopic === q.topic && p.consecutiveTopicCount >= 2) penalty -= 0.35;

    const total = zpd + info + forget + weak + coverage + unseen + penalty;
    if (total > bestScore) {
      bestScore = total;
      bestQuestion = q;
      bestMeanP = meanP;
      bestExpectedMs = expectedTimeMs;
    }
  }

  if (!bestQuestion) return null;
  const rendered = shuffleQuestionForRender(
    bestQuestion,
    seenSet.has(bestQuestion.id) ? 'recycled' : 'adaptive',
    null
  );
  return attachBenchmarkPrediction(rendered, bestMeanP, bestExpectedMs, selectionTimeMs);
}

/**
 * Benchmark-only pure CAT diagnostic selector mirroring
 * `selectBoundedSessionQuestion(..., 'exam_sim', ...)` while replacing
 * posterior Mutual Information with Chen (2025, BRM) MaxiMin Information.
 */
function selectExamSimQuestionMmi(
  poolQuestions: PoolQuestion[],
  progress: UserProgress,
  askedIds: string[]
): RenderedQuestion | null {
  if (poolQuestions.length === 0) return null;
  const p = ensureProgressShape(progress);
  const seenSet = new Set(p.seenQuestionIds);
  const askedSet = new Set(askedIds);

  let candidates = poolQuestions.filter((q) => !askedSet.has(q.id));
  if (candidates.length === 0) candidates = poolQuestions;

  const askedConcepts = new Set<string>();
  for (const q of poolQuestions) {
    if (askedSet.has(q.id)) askedConcepts.add(q.conceptId);
  }
  const freshConcepts = candidates.filter((q) => !askedConcepts.has(q.conceptId));
  let examCandidates = freshConcepts.length > 0 ? freshConcepts : candidates;

  const selectionTimeMs = Date.now();
  const recentlyExplained = new Set<string>();
  for (const q of examCandidates) {
    const fbMs = getConceptLastFeedbackMs(p, q.conceptId);
    if (
      fbMs > 0 &&
      fbMs <= selectionTimeMs &&
      selectionTimeMs - fbMs < CONCEPT_EVIDENCE.RECOVERY_SEPARATION_MS
    ) {
      recentlyExplained.add(q.conceptId);
    }
  }
  if (recentlyExplained.size > 0) {
    const withoutRecent = examCandidates.filter((q) => !recentlyExplained.has(q.conceptId));
    if (withoutRecent.length > 0) examCandidates = withoutRecent;
  }

  const topics = extractTopics(examCandidates);
  const askedByTopic = new Map<string, number>();
  for (const q of poolQuestions) {
    if (askedSet.has(q.id)) {
      askedByTopic.set(q.topic, (askedByTopic.get(q.topic) ?? 0) + 1);
    }
  }
  let minCount = Infinity;
  for (const tp of topics) {
    const c = askedByTopic.get(tp) ?? 0;
    if (c < minCount) minCount = c;
  }
  const underRepresented = topics.filter((tp) => (askedByTopic.get(tp) ?? 0) === minCount);
  const targetTopic =
    underRepresented[Math.floor(Math.random() * underRepresented.length)] ?? null;

  const topicPool = targetTopic
    ? examCandidates.filter((q) => q.topic === targetTopic)
    : examCandidates;
  const activeSlice = topicPool.length > 0 ? topicPool : examCandidates;
  const topicStat = targetTopic ? p.topicStats[targetTopic] : undefined;
  const topicLogPost = getTopicPosteriorAt(topicStat, selectionTimeMs);
  const topicProbs = logPostToProbs(topicLogPost);

  const scoredSlice = activeSlice.map((q) => ({
    q,
    mmi: computeMaxiMinInformation(topicLogPost, q.elo, q.isMultiSelect),
    seen: seenSet.has(q.id),
  }));
  let bestMmi = -Infinity;
  for (const entry of scoredSlice) {
    if (entry.mmi > bestMmi) bestMmi = entry.mmi;
  }
  const nearOptimal = scoredSlice.filter((e) => e.mmi >= 0.9 * bestMmi);
  const unseenNearOptimal = nearOptimal.filter((e) => !e.seen);
  const pickPool = unseenNearOptimal.length > 0 ? unseenNearOptimal : nearOptimal;
  pickPool.sort((a, b) => b.mmi - a.mmi);
  const bestQuestion = pickPool[0]?.q ?? activeSlice[0];

  const curve = getItemCurve(bestQuestion.elo, bestQuestion.isMultiSelect);
  const { meanP } = evaluateItemCurve(topicProbs, curve);
  const rendered = shuffleQuestionForRender(bestQuestion, 'adaptive', null);
  return attachBenchmarkPrediction(
    rendered,
    meanP,
    estimateExpectedTimeMs(bestQuestion),
    selectionTimeMs
  );
}

// ---------------------------------------------------------------------------
// Session simulation
// ---------------------------------------------------------------------------
interface QuestionRecord {
  topic: string;
  conceptId: string;
  questionId: string;
  isCorrect: boolean;
  trueP: number;
  predictedP: number;
  weakConcept: boolean;
}

interface SessionResult {
  records: QuestionRecord[];
  topicErrors: number[]; // squared error per topic at session end
  topicSes: number[]; // final posterior SE per topic (Elo scale)
  weakExposure: number; // # delivered questions on weak concepts
  remediatedConcepts: number; // weak concepts w/ a wrong then later right answer
  failedWeakConcepts: number; // weak concepts that had >= 1 wrong answer
}

type AdaptiveArm = 'legacy' | 'posterior_mi' | 'mmi';

function runSession(engine: AdaptiveArm, profile: StudentProfile, seed: number): SessionResult {
  // Paired common random numbers per (profile, seed) for fair, low-variance A/B comparison
  const baseSeed = seed * 7919 + PROFILES.indexOf(profile) * 104729;
  Math.random = mulberry32(baseSeed ^ 0x5bf03635);
  const rand = mulberry32(baseSeed + 17);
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
        : engine === 'posterior_mi'
          ? selectNextQuestion(pool, progress, null, 'adaptive')
          : selectNextQuestionMmi(pool, progress);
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
      questionId: q.id,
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
  const topicSes: number[] = [];
  for (const topic of TOPICS) {
    const stat = progress.topicStats[topic];
    const est = stat?.elo ?? INITIAL_TOPIC_ELO;
    const truth = groundTruthTopicSkill(profile, topic);
    topicErrors.push((est - truth) ** 2);
    topicSes.push(summarizeEapPosterior(stat?.eapLogPost).eloSe);
  }

  let weakExposure = 0;
  for (const r of records) if (r.weakConcept) weakExposure++;

  return {
    records,
    topicErrors,
    topicSes,
    weakExposure,
    remediatedConcepts: weakConceptRemedied.size,
    failedWeakConcepts: weakConceptWrong.size,
  };
}

function runColdStartCatSession(
  selector: 'posterior_mi' | 'mmi',
  profile: StudentProfile,
  seed: number,
  length: number
): SessionResult {
  const baseSeed = seed * 12289 + PROFILES.indexOf(profile) * 65537 + length * 97;
  Math.random = mulberry32(baseSeed ^ 0x9e3779b9);
  const rand = mulberry32(baseSeed + 31);
  resetClock();
  const weakConcepts = getWeakConceptsForProfile(profile);

  let progress: UserProgress = createInitialProgress(TOPICS);
  const askedIds: string[] = [];
  const records: QuestionRecord[] = [];
  const conceptLastSeen = new Map<string, number>();

  for (let i = 0; i < length; i++) {
    const rendered =
      selector === 'posterior_mi'
        ? selectBoundedSessionQuestion(pool, progress, 'exam_sim', askedIds)
        : selectExamSimQuestionMmi(pool, progress, askedIds);
    if (!rendered) break;
    const q = rendered.source;
    askedIds.push(q.id);

    const gap = conceptLastSeen.has(q.conceptId) ? i - (conceptLastSeen.get(q.conceptId) as number) : i + 1;
    conceptLastSeen.set(q.conceptId, i);

    const trueP = trueSuccessProbability(profile, q, gap);
    const predictedP =
      rendered.predictedProb ?? computeExpectedScore(q.elo, progress.topicStats[q.topic]?.elo ?? INITIAL_TOPIC_ELO);
    const sim = simulateResponse(profile, q, rendered.correctIndices, trueP, rand);

    records.push({
      topic: q.topic,
      conceptId: q.conceptId,
      questionId: q.id,
      isCorrect: sim.isCorrect,
      trueP,
      predictedP,
      weakConcept: weakConcepts.has(q.conceptId),
    });

    const applied = applyAnswerToProgress(progress, rendered, sim.selectedIndices, sim.telemetry);
    progress = applied.nextProgress;
    advanceClock();
  }

  const topicErrors: number[] = [];
  const topicSes: number[] = [];
  for (const topic of TOPICS) {
    const stat = progress.topicStats[topic];
    const est = stat?.elo ?? INITIAL_TOPIC_ELO;
    const truth = groundTruthTopicSkill(profile, topic);
    topicErrors.push((est - truth) ** 2);
    topicSes.push(summarizeEapPosterior(stat?.eapLogPost).eloSe);
  }

  return {
    records,
    topicErrors,
    topicSes,
    weakExposure: 0,
    remediatedConcepts: 0,
    failedWeakConcepts: 0,
  };
}

// ---------------------------------------------------------------------------
// Noisy LLM Difficulty Stress Test (sigmaB = 0 vs sigmaB = LLM_DIFFICULTY_SIGMA_B)
// ---------------------------------------------------------------------------
interface NoisySigmaBAgg {
  samples: number;
  logLoss: number;
  brier: number;
  ece: number;
  rmse: number;
  meanSe: number;
  ci95CoveragePct: number;
}

function runNoisyLlmSigmaBStressTest(
  sigmaB: number,
  noiseSdElo = 100,
  hardUnderestimationElo = 80,
  questionsPerSession = 40
): NoisySigmaBAgg {
  let samples = 0;
  let sumLogLoss = 0;
  let sumBrier = 0;
  let sumSqErr = 0;
  let sumSe = 0;
  let topicCount = 0;
  let ci95Hits = 0;
  const calEntries: AnswerHistoryEntry[] = [];

  for (let pi = 0; pi < PROFILES.length; pi++) {
    const profile = PROFILES[pi];
    for (const seed of SEEDS) {
      const rand = mulberry32(seed * 31337 + pi * 99991);

      // Generate noisy LLM-authored Elo tags once per (profile, seed) — identical across sigmaB arms:
      // reflects arXiv:2602.06631 / 2607.28634 (hard-item downward compression + ~100 Elo tag noise)
      const llmEloById = new Map<string, number>();
      for (const q of pool) {
        const compression = q.elo >= 1260 ? hardUnderestimationElo : q.elo >= 1075 ? hardUnderestimationElo * 0.35 : 0;
        const noisyElo = clamp(Math.round(q.elo - compression + gaussFrom(rand) * noiseSdElo), 650, 1750);
        llmEloById.set(q.id, noisyElo);
      }

      // Deterministic shuffled presentation sequence across all topics
      const order = [...pool];
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      const seq = order.slice(0, questionsPerSession);

      const topicPost = new Map<string, number[]>();
      for (const topic of TOPICS) topicPost.set(topic, createEapPriorLogPost());

      for (let i = 0; i < seq.length; i++) {
        const q = seq[i];
        const llmElo = llmEloById.get(q.id) ?? q.elo;
        const post = topicPost.get(q.topic)!;

        // Ground-truth response uses the item's TRUE difficulty; tracker only sees `llmElo`
        const trueP = trueSuccessProbability(profile, q, i + 1);
        const isCorrect = rand() < trueP;

        const predP = posteriorPredictiveProb(post, llmElo, q.isMultiSelect, sigmaB);
        const pClamped = clamp(predP, 1e-9, 1 - 1e-9);
        const y = isCorrect ? 1 : 0;
        samples++;
        sumLogLoss += -(y * Math.log(pClamped) + (1 - y) * Math.log(1 - pClamped));
        sumBrier += (pClamped - y) ** 2;
        calEntries.push({ predictedProb: pClamped, isCorrect } as unknown as AnswerHistoryEntry);

        const nextPost = updateEapPosterior(
          post,
          llmElo,
          isCorrect,
          1.0,
          guessingFloor(q.isMultiSelect),
          PSYCHOMETRICS.DISCRIMINATION,
          sigmaB
        );
        topicPost.set(q.topic, nextPost);
      }

      for (const topic of TOPICS) {
        const summary = summarizeEapPosterior(topicPost.get(topic));
        const truth = groundTruthTopicSkill(profile, topic);
        sumSqErr += (summary.elo - truth) ** 2;
        sumSe += summary.eloSe;
        topicCount++;
        if (truth >= summary.ci95LowElo && truth <= summary.ci95HighElo) {
          ci95Hits++;
        }
      }
    }
  }

  const cal = computeCalibrationMetrics(calEntries, 10);
  return {
    samples,
    logLoss: sumLogLoss / Math.max(1, samples),
    brier: sumBrier / Math.max(1, samples),
    ece: cal.ece,
    rmse: Math.sqrt(sumSqErr / Math.max(1, topicCount)),
    meanSe: sumSe / Math.max(1, topicCount),
    ci95CoveragePct: (100 * ci95Hits) / Math.max(1, topicCount),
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
  meanSe: number;
  zpdPct: number;
  weakExposurePct: number;
  remediationPct: number;
  poolCoveragePct: number;
}

function aggregate(sessions: SessionResult[]): Agg {
  let samples = 0;
  let sumLogLoss = 0;
  let sumBrier = 0;
  let sumSqErr = 0;
  let errCount = 0;
  let sumSe = 0;
  let seCount = 0;
  let zpdHits = 0;
  let weakExposure = 0;
  let totalDelivered = 0;
  let remedied = 0;
  let failed = 0;
  const uniqueItems = new Set<string>();

  for (const s of sessions) {
    for (const r of s.records) {
      samples++;
      totalDelivered++;
      uniqueItems.add(r.questionId);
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
    for (const se of s.topicSes) {
      sumSe += se;
      seCount++;
    }
    remedied += s.remediatedConcepts;
    failed += s.failedWeakConcepts;
  }

  return {
    samples,
    logLoss: sumLogLoss / Math.max(1, samples),
    brier: sumBrier / Math.max(1, samples),
    rmse: Math.sqrt(sumSqErr / Math.max(1, errCount)),
    meanSe: sumSe / Math.max(1, seCount),
    zpdPct: (100 * zpdHits) / Math.max(1, totalDelivered),
    weakExposurePct: (100 * weakExposure) / Math.max(1, totalDelivered),
    remediationPct: (100 * remedied) / Math.max(1, failed),
    poolCoveragePct: (100 * uniqueItems.size) / Math.max(1, pool.length),
  };
}

function fmt(x: number, digits = 4): string {
  return x.toFixed(digits);
}

function main(): void {
  console.log('# Offline Psychometric & CAT Simulation Benchmark');
  console.log('');
  console.log(`Pool: \`${POOL_PATH.split(/[\\/]/).pop()}\` — **${pool.length} questions**, ${TOPICS.length} topics, ${new Set(pool.map((q) => q.conceptId)).size} concepts.`);
  console.log(
    `Design: ${PROFILES.length} student profiles x ${SEEDS.length} deterministic seeds x ${QUESTIONS_PER_SESSION} questions = **${PROFILES.length * SEEDS.length * QUESTIONS_PER_SESSION} simulated interactions per arm**.`
  );
  console.log('');

  const legacySessions: SessionResult[][] = PROFILES.map(() => []);
  const miSessions: SessionResult[][] = PROFILES.map(() => []);
  const mmiSessions: SessionResult[][] = PROFILES.map(() => []);

  for (let pi = 0; pi < PROFILES.length; pi++) {
    for (const seed of SEEDS) {
      legacySessions[pi].push(runSession('legacy', PROFILES[pi], seed));
      miSessions[pi].push(runSession('posterior_mi', PROFILES[pi], seed));
      mmiSessions[pi].push(runSession('mmi', PROFILES[pi], seed));
    }
  }

  const legacyOverall = aggregate(legacySessions.flat());
  const miOverall = aggregate(miSessions.flat());
  const mmiOverall = aggregate(mmiSessions.flat());

  console.log('## 1. Full 80-Question Adaptive Study Session (all profiles pooled)');
  console.log('');
  console.log('| Metric | Legacy Elo | Canonical 3PL (Posterior MI) | MMI-Adaptive (Chen 2025) | Best |');
  console.log('|---|---:|---:|---:|:---:|');
  const row3 = (name: string, a: number, b: number, c: number, digits: number, lowerIsBetter: boolean) => {
    const vals: Array<[string, number]> = [
      ['Legacy', a],
      ['**Posterior MI**', b],
      ['**MMI**', c],
    ];
    vals.sort((x, y) => (lowerIsBetter ? x[1] - y[1] : y[1] - x[1]));
    const best = Math.abs(vals[0][1] - vals[1][1]) < 1e-9 ? 'Tie' : vals[0][0];
    console.log(`| ${name} | ${fmt(a, digits)} | ${fmt(b, digits)} | ${fmt(c, digits)} | ${best} |`);
  };
  row3('Prediction Log-Loss (lower better)', legacyOverall.logLoss, miOverall.logLoss, mmiOverall.logLoss, 4, true);
  row3('Prediction Brier (lower better)', legacyOverall.brier, miOverall.brier, mmiOverall.brier, 4, true);
  row3('Ability RMSE vs ground truth (lower better)', legacyOverall.rmse, miOverall.rmse, mmiOverall.rmse, 1, true);
  row3('ZPD Alignment % (higher better)', legacyOverall.zpdPct, miOverall.zpdPct, mmiOverall.zpdPct, 1, false);
  row3('Weakest-Concept Exposure % (higher better)', legacyOverall.weakExposurePct, miOverall.weakExposurePct, mmiOverall.weakExposurePct, 1, false);
  row3('Weak-Concept Remediation % (higher better)', legacyOverall.remediationPct, miOverall.remediationPct, mmiOverall.remediationPct, 1, false);
  row3('Pool Item Coverage % (higher better)', legacyOverall.poolCoveragePct, miOverall.poolCoveragePct, mmiOverall.poolCoveragePct, 1, false);
  console.log('');

  console.log('### Per-profile breakdown (80Q Adaptive)');
  console.log('');
  console.log(
    '| Profile | Arm | Log-Loss | Brier | RMSE | ZPD % | Weak Exposure % | Remediation % |'
  );
  console.log('|---|---|---:|---:|---:|---:|---:|---:|');
  for (let pi = 0; pi < PROFILES.length; pi++) {
    const a = aggregate(legacySessions[pi]);
    const b = aggregate(miSessions[pi]);
    const c = aggregate(mmiSessions[pi]);
    console.log(
      `| ${PROFILES[pi].name} | Legacy | ${fmt(a.logLoss)} | ${fmt(a.brier)} | ${fmt(a.rmse, 1)} | ${fmt(a.zpdPct, 1)} | ${fmt(a.weakExposurePct, 1)} | ${fmt(a.remediationPct, 1)} |`
    );
    console.log(
      `| ${PROFILES[pi].name} | Posterior MI | ${fmt(b.logLoss)} | ${fmt(b.brier)} | ${fmt(b.rmse, 1)} | ${fmt(b.zpdPct, 1)} | ${fmt(b.weakExposurePct, 1)} | ${fmt(b.remediationPct, 1)} |`
    );
    console.log(
      `| ${PROFILES[pi].name} | MMI (Chen 2025) | ${fmt(c.logLoss)} | ${fmt(c.brier)} | ${fmt(c.rmse, 1)} | ${fmt(c.zpdPct, 1)} | ${fmt(c.weakExposurePct, 1)} | ${fmt(c.remediationPct, 1)} |`
    );
  }
  console.log('');

  console.log('## 2. Cold-Start Pure CAT Diagnostic A/B (Posterior MI vs Chen 2025 MMI)');
  console.log('');
  console.log('| Regime | Arm | Log-Loss | Brier | Ability RMSE | Mean SE (Elo) | Pool Coverage % |');
  console.log('|---|---|---:|---:|---:|---:|---:|');
  for (const len of [10, 20]) {
    const miCat: SessionResult[] = [];
    const mmiCat: SessionResult[] = [];
    for (const profile of PROFILES) {
      for (const seed of SEEDS) {
        miCat.push(runColdStartCatSession('posterior_mi', profile, seed, len));
        mmiCat.push(runColdStartCatSession('mmi', profile, seed, len));
      }
    }
    const aggMi = aggregate(miCat);
    const aggMmi = aggregate(mmiCat);
    console.log(
      `| ${len}Q Cold-Start CAT | Posterior MI | ${fmt(aggMi.logLoss)} | ${fmt(aggMi.brier)} | ${fmt(aggMi.rmse, 1)} | ${fmt(aggMi.meanSe, 1)} | ${fmt(aggMi.poolCoveragePct, 1)} |`
    );
    console.log(
      `| ${len}Q Cold-Start CAT | MMI (Chen 2025) | ${fmt(aggMmi.logLoss)} | ${fmt(aggMmi.brier)} | ${fmt(aggMmi.rmse, 1)} | ${fmt(aggMmi.meanSe, 1)} | ${fmt(aggMmi.poolCoveragePct, 1)} |`
    );
  }
  console.log('');

  console.log('## 3. Noisy LLM Difficulty Stress Test (sigmaB = 0 vs sigmaB = 0.50)');
  console.log('');
  const sig0 = runNoisyLlmSigmaBStressTest(0);
  const sigLlm = runNoisyLlmSigmaBStressTest(PSYCHOMETRICS.LLM_DIFFICULTY_SIGMA_B);
  console.log('| Metric | Pointwise 3PL (`sigmaB = 0`) | LLM Quadrature (`sigmaB = 0.50`) | Delta |');
  console.log('|---|---:|---:|---:|');
  console.log(`| Prediction Log-Loss (lower better) | ${fmt(sig0.logLoss)} | ${fmt(sigLlm.logLoss)} | ${fmt(sigLlm.logLoss - sig0.logLoss)} |`);
  console.log(`| Prediction Brier (lower better) | ${fmt(sig0.brier)} | ${fmt(sigLlm.brier)} | ${fmt(sigLlm.brier - sig0.brier)} |`);
  console.log(`| Calibration ECE (lower better) | ${fmt(sig0.ece)} | ${fmt(sigLlm.ece)} | ${fmt(sigLlm.ece - sig0.ece)} |`);
  console.log(`| Ability RMSE vs ground truth (lower better) | ${fmt(sig0.rmse, 1)} | ${fmt(sigLlm.rmse, 1)} | ${fmt(sigLlm.rmse - sig0.rmse, 1)} |`);
  console.log(`| Mean Posterior SE (Elo) | ${fmt(sig0.meanSe, 1)} | ${fmt(sigLlm.meanSe, 1)} | ${fmt(sigLlm.meanSe - sig0.meanSe, 1)} |`);
  console.log(`| 95% CI Empirical Coverage % (target ~95%) | ${fmt(sig0.ci95CoveragePct, 1)} | ${fmt(sigLlm.ci95CoveragePct, 1)} | ${fmt(sigLlm.ci95CoveragePct - sig0.ci95CoveragePct, 1)} |`);
  console.log('');
  console.log(
    `Samples per adaptive arm: legacy=${legacyOverall.samples}, posterior_mi=${miOverall.samples}, mmi=${mmiOverall.samples}; noisy stress test=${sig0.samples}/arm.`
  );
}

main();