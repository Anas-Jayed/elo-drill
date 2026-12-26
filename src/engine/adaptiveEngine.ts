import {
  ANSWER_HISTORY_CAP,
  CURRENT_SCHEDULER_VERSION,
  ELO_K_FACTOR,
  INITIAL_TOPIC_ELO,
  TIMING_SCALE_VERSION,
  type BehavioralAnalysis,
  type BehavioralState,
  type ChapterOverview,
  type ConceptStats,
  type ConceptStatus,
  type DifficultyMode,
  type DifficultyTier,
  type PoolQuestion,
  type PredictionSnapshot,
  type QuestionHistoryStat,
  type QuestionTelemetry,
  type RenderedQuestion,
  type RetryItem,
  type StudySessionMode,
  type SubmissionFeedback,
  type TopicStats,
  type UserProgress,
} from '../types/quiz';
import {
  analyzeBehavior,
  createDefaultTelemetry,
  estimateExpectedTimeMs,
  getDifficultyTier,
  isInvalidSubmission,
  itemRepeatWeight,
  updatePersonalSpeedTau,
} from './behaviorTelemetry';
import {
  fsrs6InitialState,
  fsrs6NextState,
  fsrs6Retrievability,
  mapBehaviorToFsrsRating,
  type FsrsRating,
} from './fsrs';
import {
  allocateExamQuotas,
  computeConceptOffset,
  computeConceptScoreAndInfo,
  computeExamBandWeights,
  CONCEPT_EVIDENCE,
  computeExamReadinessPrediction,
  type ExamReadinessOptions,
  createEapPriorLogPost,
  evaluateItemCurve,
  EXAM_PREDICTION,
  getItemCurve,
  getTopicDiffusionAnchorMs,
  getTopicLogPost,
  getTopicPosteriorAt,
  guessingFloor,
  isCalibrationEligible,
  isValidLogPosterior,
  logPostToProbs,
  posteriorPredictiveProb,
  summarizeEapPosterior,
  updateConceptEvidence,
  updateEapPosterior,
} from './psychometrics';
import type { ExamReadinessPrediction } from './psychometrics';

// ============================================================================
// Shared helpers
// ============================================================================

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function randomId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

/** Target ZPD success probability per difficulty mode. */
const DIFFICULTY_TARGET_PROB: Record<DifficultyMode, number> = {
  adaptive: 0.72,
  easy: 0.86,
  medium: 0.68,
  hard: 0.46,
};

/** Default posterior SD on Elo scale for the discretized neutral prior N(0, 1.25^2). */
const PRIOR_ELO_SE = summarizeEapPosterior(createEapPriorLogPost()).eloSe;

// Topic posterior helpers now live in psychometrics.ts (shared with exam readiness forecasting);
// re-exported here for backward compatibility of the engine's public API.
export { getTopicDiffusionAnchorMs, getTopicPosteriorAt };

/** Exact-match grading with duplicate-index rejection (`[1, 1]` cannot match `[1, 2]`). */
function isExactAnswerMatch(
  selectedIndices: number[],
  correctIndices: number[]
): boolean {
  if (selectedIndices.length !== correctIndices.length) return false;
  const uniqueSelected = new Set(selectedIndices);
  if (uniqueSelected.size !== selectedIndices.length) return false;
  const correctSet = new Set(correctIndices);
  for (const idx of uniqueSelected) {
    if (!correctSet.has(idx)) return false;
  }
  return true;
}

/**
 * Defensively fill in required fields for legacy progress objects that may come
 * from old localStorage snapshots or external callers. Never mutates input.
 */
export function ensureProgressShape(progress: UserProgress): UserProgress {
  return {
    ...progress,
    conceptStats:
      progress.conceptStats && typeof progress.conceptStats === 'object'
        ? progress.conceptStats
        : {},
    answerHistory: Array.isArray(progress.answerHistory) ? progress.answerHistory : [],
    difficultyMode:
      progress.difficultyMode === 'easy' ||
      progress.difficultyMode === 'medium' ||
      progress.difficultyMode === 'hard' ||
      progress.difficultyMode === 'adaptive'
        ? progress.difficultyMode
        : 'adaptive',
    currentStreak:
      typeof progress.currentStreak === 'number' && Number.isFinite(progress.currentStreak)
        ? progress.currentStreak
        : 0,
    bestStreak:
      typeof progress.bestStreak === 'number' && Number.isFinite(progress.bestStreak)
        ? progress.bestStreak
        : 0,
    // Only 'fsrs-6' exists today; any absent or unrecognized value defaults to
    // the current scheduler version (preserved verbatim when already valid).
    schedulerVersion: CURRENT_SCHEDULER_VERSION,
  };
}

export function createDefaultConceptStats(conceptId: string, topic: string): ConceptStats {
  return {
    conceptId,
    topic,
    attempts: 0,
    correct: 0,
    streak: 0,
    stability: 3,
    lastSeenAt: 0,
    struggleCount: 0,
    avgTimeRatio: 1,
    scoreSum: 0,
    informationSum: 0,
    independentAttempts: 0,
    independentCorrect: 0,
    consecutiveFailures: 0,
    separatedSuccessCount: 0,
    status: 'unseen',
  };
}

const VALID_CONCEPT_STATUSES = new Set<ConceptStatus>([
  'unseen',
  'promising',
  'needs_review',
  'priority_review',
  'recovered_assisted',
  'recovered',
  'retained',
]);

const CONCEPT_STATUS_STRENGTH_RANK: Record<ConceptStatus, number> = {
  retained: 6,
  recovered: 5,
  promising: 4,
  recovered_assisted: 3,
  unseen: 2,
  needs_review: 1,
  priority_review: 0,
};

/**
 * Retrieve the most recent solution/feedback exposure timestamp (ms) for a concept,
 * checking both the exposure map (covers invalid clicks & post-exam review without
 * creating FSRS state) and valid concept stats.
 */
export function getConceptLastFeedbackMs(
  progress: UserProgress,
  conceptId: string
): number {
  const mapMs = progress.feedbackExposureAtMs?.[conceptId];
  const statMs = progress.conceptStats[conceptId]?.lastFeedbackAtMs;
  const a = typeof mapMs === 'number' && Number.isFinite(mapMs) && mapMs > 0 ? mapMs : 0;
  const b = typeof statMs === 'number' && Number.isFinite(statMs) && statMs > 0 ? statMs : 0;
  return Math.max(a, b);
}

/**
 * True when the learner was exposed to this concept's solution/explanation within
 * the feedback cooldown window (making an immediate follow-up locally dependent).
 */
export function hasRecentFeedbackExposure(
  progress: UserProgress,
  conceptId: string,
  nowMs: number = Date.now()
): boolean {
  const lastMs = getConceptLastFeedbackMs(progress, conceptId);
  if (lastMs <= 0 || !Number.isFinite(nowMs) || nowMs < lastMs) return false;
  return nowMs - lastMs < CONCEPT_EVIDENCE.FEEDBACK_COOLDOWN_MS;
}

/**
 * Record an explicit solution/feedback exposure (e.g., opening an explanation in
 * deferred Exam Review) WITHOUT counting as a question attempt, updating Topic EAP,
 * creating ConceptStats, or mutating FSRS stability.
 */
export function recordConceptFeedbackExposure(
  progress: UserProgress,
  conceptId: string,
  nowMs: number = Date.now()
): UserProgress {
  const p = ensureProgressShape(progress);
  if (!conceptId || !Number.isFinite(nowMs) || nowMs <= 0) return p;
  const prev = p.feedbackExposureAtMs?.[conceptId] ?? 0;
  const nextMs = Math.max(prev, nowMs);
  if (nextMs === prev && p.feedbackExposureAtMs?.[conceptId] !== undefined) {
    return p;
  }
  return {
    ...p,
    feedbackExposureAtMs: {
      ...(p.feedbackExposureAtMs ?? {}),
      [conceptId]: nextMs,
    },
  };
}

/**
 * Return the canonical student-facing ConceptStatus for a concept, with a
 * conservative fallback for legacy v1 `ConceptStats` records lacking `status`.
 */
export function getConceptStatus(stat: ConceptStats | undefined): ConceptStatus {
  if (!stat || stat.attempts <= 0) return 'unseen';
  if (stat.status && VALID_CONCEPT_STATUSES.has(stat.status)) {
    if (
      stat.status === 'retained' &&
      ((stat.independentCorrect ?? 0) < 2 ||
        (stat.separatedSuccessCount ?? 0) < 2 ||
        !(
          Number.isFinite(stat.lastIndependentSuccessAtMs) &&
          (stat.lastIndependentSuccessAtMs ?? 0) > 0
        ))
    ) {
      return 'promising';
    }
    return stat.status;
  }
  const misses = Math.max(0, stat.attempts - stat.correct);
  if (stat.correct === 0 && misses >= 2) return 'priority_review';
  if (stat.streak === 0 && misses > 0) return 'needs_review';
  return stat.correct > 0 ? 'promising' : 'needs_review';
}

/**
 * Status-aware remediation priority in [0, 1].
 *
 * Crucially, validated delayed recovery (`recovered`) and multi-session
 * retention (`retained`) explicitly suppress historical negative residual
 * urgency to 0 so ordinary FSRS memory scheduling takes over — without deleting
 * accumulated evidence or mutating FSRS stability.
 */
export function computeConceptRemediationPriority(
  stat: ConceptStats | undefined
): number {
  if (!stat || stat.attempts <= 0) return 0;
  const status = getConceptStatus(stat);
  if (status === 'unseen' || status === 'recovered' || status === 'retained' || status === 'promising') {
    return 0;
  }
  const hasV2Evidence =
    typeof stat.scoreSum === 'number' &&
    Number.isFinite(stat.scoreSum) &&
    typeof stat.informationSum === 'number' &&
    Number.isFinite(stat.informationSum) &&
    (stat.independentAttempts ?? 0) > 0;
  const rawWeakness = hasV2Evidence
    ? clamp(-computeConceptOffset(stat.scoreSum!, stat.informationSum!) / 1.5, 0, 1)
    : clamp(1 - stat.correct / Math.max(1, stat.attempts), 0, 1);

  if (status === 'priority_review') return clamp(0.75 + 0.25 * rawWeakness, 0, 1);
  if (status === 'needs_review') return clamp(0.45 + 0.29 * rawWeakness, 0, 1);
  return clamp(0.25 * rawWeakness, 0, 0.25);
}

export interface ConceptStatusTransitionInput {
  isCorrect: boolean;
  /** True when unassisted, non-retry, unhinted, outside feedback cooldown (`measurementWeight === 1`). */
  isCleanIndependent: boolean;
  /** True when retry, hinted, or within recent feedback cooldown. */
  isAssisted: boolean;
  nowMs: number;
  priorFeedbackAtMs: number;
  /** Wall-clock ms when the question was presented to the learner (used for 12h separation). */
  presentedAtMs?: number;
}

export interface ConceptStatusTransitionResult {
  status: ConceptStatus;
  consecutiveFailures: number;
  separatedSuccessCount: number;
  lastIndependentSuccessAtMs?: number;
  lastFailureAtMs?: number;
}

/**
 * Pure state-transition policy for student-facing ConceptStatus.
 * Explicitly separates valid practice attempts, clean independent measurement
 * opportunities, and recent feedback exposures. Requires a verified 12-hour
 * gap without intervening review or feedback exposure before granting delayed
 * recovery (`recovered`) or a new retention credit (`retained`).
 */
export function deriveNextConceptStatus(
  prev: ConceptStats,
  input: ConceptStatusTransitionInput
): ConceptStatusTransitionResult {
  const status = getConceptStatus(prev);
  const failures = Math.max(0, prev.consecutiveFailures ?? 0);
  const lastFailure = prev.lastFailureAtMs;
  const lastSuccess = prev.lastIndependentSuccessAtMs;
  const lastSuccessMs = lastSuccess ?? 0;
  const separated = Math.min(
    Math.max(0, prev.separatedSuccessCount ?? 0),
    Math.max(0, prev.independentCorrect ?? 0)
  );
  const unresolved =
    failures > 0 ||
    status === 'needs_review' ||
    status === 'priority_review' ||
    (status === 'recovered_assisted' && (lastFailure ?? 0) > 0);

  if (!input.isCorrect) {
    const count = failures + 1;
    return {
      status: count >= 2 ? 'priority_review' : 'needs_review',
      consecutiveFailures: count,
      separatedSuccessCount: 0,
      lastIndependentSuccessAtMs: lastSuccess,
      lastFailureAtMs: input.nowMs,
    };
  }

  if (input.isAssisted || !input.isCleanIndependent) {
    return {
      status: unresolved || status === 'unseen' ? 'recovered_assisted' : status,
      consecutiveFailures: unresolved ? Math.max(1, failures) : 0,
      separatedSuccessCount: unresolved ? 0 : separated,
      lastIndependentSuccessAtMs: lastSuccess,
      lastFailureAtMs: lastFailure,
    };
  }

  const start = input.presentedAtMs ?? input.nowMs;
  const reference = Math.max(
    input.priorFeedbackAtMs,
    prev.lastSeenTimestamp ?? 0,
    lastFailure ?? 0,
    lastSuccessMs
  );
  const delayed =
    reference > 0 && start - reference >= CONCEPT_EVIDENCE.RECOVERY_SEPARATION_MS;

  if (unresolved) {
    return {
      status: delayed ? 'recovered' : 'recovered_assisted',
      consecutiveFailures: delayed ? 0 : Math.max(1, failures),
      separatedSuccessCount: delayed ? 1 : 0,
      lastIndependentSuccessAtMs: input.nowMs,
      lastFailureAtMs: lastFailure,
    };
  }

  const hasPriorCredit = separated >= 1 && lastSuccessMs > 0;
  const nextCount = hasPriorCredit ? separated + Number(delayed) : 1;
  return {
    status: nextCount >= 2 ? 'retained' : status === 'recovered' ? 'recovered' : 'promising',
    consecutiveFailures: 0,
    separatedSuccessCount: nextCount,
    lastIndependentSuccessAtMs: input.nowMs,
    lastFailureAtMs: lastFailure,
  };
}

/**
 * FSRS-6 power-law retrievability of a concept (0..1) using real wall-clock
 * elapsed days only (no artificial question-count days contaminating memory).
 */
export function conceptRetrievability(
  stats: ConceptStats | undefined,
  _currentQuestionNumber: number,
  nowMs: number = Date.now()
): number {
  if (!stats || stats.attempts === 0) return 1;
  const elapsedDays =
    typeof stats.lastSeenTimestamp === 'number' &&
    Number.isFinite(stats.lastSeenTimestamp) &&
    stats.lastSeenTimestamp > 0
      ? Math.max(0, (nowMs - stats.lastSeenTimestamp) / 86_400_000)
      : 0;
  return fsrs6Retrievability(elapsedDays, stats.stability);
}

// ============================================================================
// Legacy-compatible core (unchanged semantics)
// ============================================================================

export function createInitialProgress(topics: string[]): UserProgress {
  const topicStats: Record<string, TopicStats> = {};
  const neutralPrior = createEapPriorLogPost();
  for (const topic of topics) {
    topicStats[topic] = {
      elo: INITIAL_TOPIC_ELO,
      rd: PRIOR_ELO_SE,
      answered: 0,
      correct: 0,
      lastAskedAt: 0,
      eapLogPost: [...neutralPrior],
      eapModelVersion: 2,
    };
  }

  return {
    topicStats,
    seenQuestionIds: [],
    questionStats: {},
    retryQueue: [],
    questionNumber: 1,
    totalAnswered: 0,
    totalCorrect: 0,
    lastTopic: null,
    consecutiveTopicCount: 0,
    lastConceptId: null,
    lastQuestionId: null,
    skippedQuestionIds: [],
    conceptStats: {},
    answerHistory: [],
    engineStateVersion: 2,
    timingScaleVersion: TIMING_SCALE_VERSION,
    schedulerVersion: CURRENT_SCHEDULER_VERSION,
    difficultyMode: 'adaptive',
    currentStreak: 0,
    bestStreak: 0,
  };
}

export function extractTopics(pool: PoolQuestion[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const q of pool) {
    if (!seen.has(q.topic)) {
      seen.add(q.topic);
      ordered.push(q.topic);
    }
  }
  return ordered;
}

export function syncProgressWithPool(
  progress: UserProgress,
  pool: PoolQuestion[]
): UserProgress {
  const p = ensureProgressShape(progress);
  const topics = extractTopics(pool);
  const validQuestionIds = new Set(pool.map((q) => q.id));
  const validTopics = new Set(topics);

  const nextTopicStats: Record<string, TopicStats> = {};
  const neutralPrior = createEapPriorLogPost();
  for (const topic of topics) {
    nextTopicStats[topic] = p.topicStats[topic] ?? {
      elo: INITIAL_TOPIC_ELO,
      rd: PRIOR_ELO_SE,
      answered: 0,
      correct: 0,
      lastAskedAt: 0,
      eapLogPost: [...neutralPrior],
      eapModelVersion: 2,
    };
  }

  const nextRetryQueue = p.retryQueue.filter(
    (item) => validTopics.has(item.topic) && pool.some((q) => q.conceptId === item.conceptId)
  );

  const nextSeenIds = p.seenQuestionIds.filter((id) => validQuestionIds.has(id));
  const nextSkippedIds = p.skippedQuestionIds.filter((id) => validQuestionIds.has(id));

  const nextConceptStats: Record<string, ConceptStats> = {};
  const validConceptIds = new Set<string>();
  for (const q of pool) {
    validConceptIds.add(q.conceptId);
    if (p.conceptStats[q.conceptId]) {
      nextConceptStats[q.conceptId] = p.conceptStats[q.conceptId];
    }
  }

  let nextFeedbackExposure: Record<string, number> | undefined;
  if (p.feedbackExposureAtMs) {
    nextFeedbackExposure = {};
    for (const [cid, ts] of Object.entries(p.feedbackExposureAtMs)) {
      if (validConceptIds.has(cid) && typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        nextFeedbackExposure[cid] = ts;
      }
    }
  }

  return {
    ...p,
    topicStats: nextTopicStats,
    retryQueue: nextRetryQueue,
    seenQuestionIds: nextSeenIds,
    skippedQuestionIds: nextSkippedIds,
    conceptStats: nextConceptStats,
    ...(nextFeedbackExposure ? { feedbackExposureAtMs: nextFeedbackExposure } : {}),
    answerHistory: p.answerHistory.filter((entry) => validQuestionIds.has(entry.questionId)),
  };
}

/**
 * Standard Elo expected score with unified guessing floor:
 * c = 0.25 for single-select, 0.10 for multi-select.
 */
export function computeExpectedScore(
  questionElo: number,
  topicElo: number,
  isMultiSelect = false
): number {
  const c = guessingFloor(isMultiSelect);
  return c + (1 - c) / (1 + Math.pow(10, (questionElo - topicElo) / 400));
}

/**
 * Always Fisher-Yates shuffle the 4 options at render time and accurately remap correctIndices.
 * `rng` is injectable (default `Math.random`) so frozen exam forms can be built
 * deterministically in tests; the recorded permutation is exposed as `optionOrder`.
 */
export function shuffleQuestionForRender(
  source: PoolQuestion,
  deliveryMode: RenderedQuestion['deliveryMode'],
  retryId: string | null,
  rng: () => number = Math.random
): RenderedQuestion {
  const correctSet = new Set(source.correctIndices);
  const indexed = source.options.map((text, originalIdx) => ({
    text,
    originalIdx,
    isCorrect: correctSet.has(originalIdx),
  }));

  for (let i = indexed.length - 1; i > 0; i--) {
    const draw = typeof rng === 'function' ? rng() : Math.random();
    const j = Math.min(i, Math.max(0, Math.floor(draw * (i + 1))));
    [indexed[i], indexed[j]] = [indexed[j], indexed[i]];
  }

  const options = indexed.map((item) => item.text) as [string, string, string, string];
  const correctIndices = indexed
    .map((item, newIdx) => (item.isCorrect ? newIdx : -1))
    .filter((idx) => idx !== -1);

  // Per-option explanations follow the exact same shuffle order as options.
  const rendered: RenderedQuestion = {
    source,
    instanceKey: `${source.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    options,
    correctIndices,
    optionOrder: indexed.map((item) => item.originalIdx),
    isMultiSelect: source.isMultiSelect || correctIndices.length > 1,
    deliveryMode,
    retryId,
  };
  if (source.optionExplanations) {
    const src = source.optionExplanations;
    rendered.optionExplanations = indexed.map(
      (item) => src[item.originalIdx]
    ) as [string, string, string, string];
  }
  return rendered;
}

function randomRetryDelay(): number {
  return 3 + Math.floor(Math.random() * 3); // 3, 4, or 5 questions later
}

/**
 * Idea #13 twin-quality & spacing floors for the CANONICAL selection path
 * (Opus 5.6 ruling 2026-12-25, rulings (a)/(b)/(d)). Legacy SELECTION and the
 * legacy ENQUEUE stay frozen; these gates exist only in `renderQueuedRetry`
 * and the canonical retry enqueue below. Legacy APPLY changes under ruling
 * (d): it reads pre-existing feedback state AND records its own feedback
 * exposure (reviewer 2026-12-25, option 1 — the rule must be effective from
 * the arm's own activity), the A/B benchmark runs on a simulated clock, and
 * the recaptured legacy baseline diverges from the pre-#13 capture exactly by
 * the ruling-(d) Elo freeze. Both sides of the rule are pinned in
 * tests/twinSpacing.test.ts.
 *
 * - RETRY_FEEDBACK_FLOOR_MS: minimum wall-clock gap since the concept's last
 *   feedback before ANY retry delivery. Ruling: "a design choice, not a
 *   psychometric threshold" — it stops an immediate re-presentation right
 *   after the explanation was revealed.
 * - TWIN_RESURFACE_MIN_STEPS: minimum question-steps since a seen question's
 *   `lastSeenAt` before it may re-surface as a fallback retry (ruling (b)
 *   options 2+3), paired with CONCEPT_EVIDENCE.FEEDBACK_COOLDOWN_MS (10 min).
 */
export const RETRY_FEEDBACK_FLOOR_MS = 2 * 60_000;
export const TWIN_RESURFACE_MIN_STEPS = 8;

function pickClosestToTargetElo(
  candidates: PoolQuestion[],
  targetElo: number,
  avoidConceptId: string | null
): PoolQuestion {
  const nonRepeatedConcept = avoidConceptId
    ? candidates.filter((q) => q.conceptId !== avoidConceptId)
    : candidates;
  const poolToSearch = nonRepeatedConcept.length > 0 ? nonRepeatedConcept : candidates;

  let bestDistance = Infinity;
  let tied: PoolQuestion[] = [];

  for (const q of poolToSearch) {
    const dist = Math.abs(q.elo - targetElo);
    if (dist < bestDistance - 0.001) {
      bestDistance = dist;
      tied = [q];
    } else if (Math.abs(dist - bestDistance) <= 0.001) {
      tied.push(q);
    }
  }

  return tied[Math.floor(Math.random() * tied.length)] ?? poolToSearch[0];
}

function selectWeakestTopic(
  topics: string[],
  progress: UserProgress,
  focusTopic: string | null
): string {
  if (focusTopic && topics.includes(focusTopic)) {
    return focusTopic;
  }

  if (topics.length === 1) {
    return topics[0];
  }

  // Avoid repeating the same topic 3+ times in a row when other topics exist
  const eligible =
    progress.lastTopic && progress.consecutiveTopicCount >= 2
      ? topics.filter((t) => t !== progress.lastTopic)
      : topics;

  const list = eligible.length > 0 ? eligible : topics;

  let minElo = Infinity;
  for (const topic of list) {
    const elo = progress.topicStats[topic]?.elo ?? INITIAL_TOPIC_ELO;
    if (elo < minElo) minElo = elo;
  }

  const weakBand = list.filter(
    (topic) => (progress.topicStats[topic]?.elo ?? INITIAL_TOPIC_ELO) <= minElo + 25
  );

  weakBand.sort((a, b) => {
    const statA = progress.topicStats[a] ?? {
      elo: INITIAL_TOPIC_ELO,
      answered: 0,
      correct: 0,
      lastAskedAt: 0,
    };
    const statB = progress.topicStats[b] ?? {
      elo: INITIAL_TOPIC_ELO,
      answered: 0,
      correct: 0,
      lastAskedAt: 0,
    };
    if (statA.lastAskedAt !== statB.lastAskedAt) {
      return statA.lastAskedAt - statB.lastAskedAt;
    }
    return statA.elo - statB.elo;
  });

  return weakBand[0] ?? list[0];
}

/**
 * LEGACY 3-Tier Next-Question Selection (kept for fair A/B benchmarking):
 * 1. Retry Queue first (prefer unseen twin, else re-serve missed question).
 * 2. Adaptive Elo pick on the weakest topic, unseen question closest to topicElo + 50.
 * 3. Infinite recycling fallback with cooldown + weakness scoring.
 */
export function selectNextQuestionLegacy(
  pool: PoolQuestion[],
  progress: UserProgress,
  focusTopic: string | null
): RenderedQuestion | null {
  if (pool.length === 0) return null;

  const seenSet = new Set(progress.seenQuestionIds);
  const skippedSet = new Set(progress.skippedQuestionIds);

  const activePool = pool.filter((q) => !skippedSet.has(q.id));
  const usablePool = activePool.length > 0 ? activePool : pool;

  const topics = extractTopics(usablePool);
  if (topics.length === 0) return null;

  // --- PRIORITY 1: RETRY QUEUE ---
  const dueRetries = progress.retryQueue
    .filter((item) => item.dueAtQuestion <= progress.questionNumber)
    .filter((item) => !focusTopic || item.topic === focusTopic)
    .sort((a, b) => a.dueAtQuestion - b.dueAtQuestion);

  for (const retryItem of dueRetries) {
    const conceptVariants = usablePool.filter((q) => q.conceptId === retryItem.conceptId);
    if (conceptVariants.length === 0) continue;

    const topicElo = progress.topicStats[retryItem.topic]?.elo ?? INITIAL_TOPIC_ELO;
    const unseenTwins = conceptVariants.filter(
      (q) => !seenSet.has(q.id) && q.id !== retryItem.missedQuestionId
    );

    if (unseenTwins.length > 0) {
      const twin = pickClosestToTargetElo(unseenTwins, topicElo + 50, null);
      return shuffleQuestionForRender(twin, 'retry_twin', retryItem.id);
    }

    const missedOriginal =
      conceptVariants.find((q) => q.id === retryItem.missedQuestionId) ?? conceptVariants[0];
    return shuffleQuestionForRender(missedOriginal, 'retry_shuffled', retryItem.id);
  }

  // --- PRIORITY 2: ADAPTIVE ELO PICK ---
  const chosenTopic = selectWeakestTopic(topics, progress, focusTopic);
  const topicQuestions = usablePool.filter((q) => q.topic === chosenTopic);
  const topicElo = progress.topicStats[chosenTopic]?.elo ?? INITIAL_TOPIC_ELO;
  const targetElo = topicElo + 50;

  const unseenInTopic = topicQuestions.filter((q) => !seenSet.has(q.id));
  if (unseenInTopic.length > 0) {
    const picked = pickClosestToTargetElo(unseenInTopic, targetElo, progress.lastConceptId);
    return shuffleQuestionForRender(picked, 'adaptive', null);
  }

  // --- PRIORITY 3: INFINITE RECYCLING FALLBACK ---
  const cooldown = Math.min(10, Math.max(2, Math.floor(topicQuestions.length * 0.5)));
  const cooledDown = topicQuestions.filter((q) => {
    if (q.id === progress.lastQuestionId) return false;
    const lastSeen = progress.questionStats[q.id]?.lastSeenAt ?? 0;
    return progress.questionNumber - lastSeen >= cooldown;
  });

  const recyclable =
    cooledDown.length > 0
      ? cooledDown
      : topicQuestions.length > 1
        ? topicQuestions.filter((q) => q.id !== progress.lastQuestionId)
        : topicQuestions;

  const scored = recyclable
    .map((q) => {
      const hist = progress.questionStats[q.id];
      const acc = hist && hist.attempts > 0 ? hist.correct / hist.attempts : 0;
      const age = progress.questionNumber - (hist?.lastSeenAt ?? 0);
      const eloDist = Math.abs(q.elo - targetElo);
      const score = acc * 100 + eloDist * 0.04 - Math.min(age, 60) * 1.2;
      return { q, score };
    })
    .sort((a, b) => a.score - b.score);

  const topK = Math.min(4, scored.length);
  const recycledPick = scored[Math.floor(Math.random() * topK)]?.q ?? topicQuestions[0];
  return shuffleQuestionForRender(recycledPick, 'recycled', null);
}

/**
 * LEGACY plain-Elo answer application (no RD, no behavior, no neural updates).
 * Kept for fair A/B benchmarking against the new neural-hybrid engine.
 */
export function applyAnswerToProgressLegacy(
  progress: UserProgress,
  rendered: RenderedQuestion,
  selectedIndices: number[]
): { nextProgress: UserProgress; feedback: SubmissionFeedback } {
  const { source } = rendered;
  const isCorrect = isExactAnswerMatch(selectedIndices, rendered.correctIndices);

  const topic = source.topic;
  const prevTopicStat: TopicStats = progress.topicStats[topic] ?? {
    elo: INITIAL_TOPIC_ELO,
    answered: 0,
    correct: 0,
    lastAskedAt: 0,
  };

  // Idea #13 evidence rule (ruling (d): "The evidence rule should apply to
  // both arms, with a new benchmark baseline"). The rule is EFFECTIVE in this
  // arm (reviewer decision 2026-12-25, option 1): the read below consults
  // pre-existing feedback state FIRST, and the exposure write near
  // `nextProgress` records this answer's feedback afterwards, so the legacy
  // arm's own activity can contaminate later answers on the same concept. An
  // answer within RECOVERY_SEPARATION_MS (12h) of concept feedback cannot
  // sharpen the topic Elo. Legacy SELECTION stays frozen — it reads no
  // feedback fields at all (pinned in tests/twinSpacing.test.ts), so
  // recording exposure cannot alter selection logic, only the apply-side Elo
  // updates the ruling mandates.
  //
  // KNOWN PRODUCT BEHAVIOUR (reviewer 2026-12-25, logged non-blocking): the
  // window is a rolling Math.max, so practising one concept more often than
  // every 12h keeps that concept's answers frozen until 12h of quiet. Scoped
  // per-concept — other concepts of the same topic still update.
  const legacyNowMs = Date.now();
  const legacyPriorFeedbackAtMs = getConceptLastFeedbackMs(progress, source.conceptId);
  const legacyContaminated =
    legacyPriorFeedbackAtMs > 0 &&
    legacyPriorFeedbackAtMs <= legacyNowMs &&
    legacyNowMs - legacyPriorFeedbackAtMs < CONCEPT_EVIDENCE.RECOVERY_SEPARATION_MS;

  const expected = computeExpectedScore(source.elo, prevTopicStat.elo);
  const actual = isCorrect ? 1 : 0;
  const rawNewElo = legacyContaminated
    ? prevTopicStat.elo
    : prevTopicStat.elo + ELO_K_FACTOR * (actual - expected);
  const previousEloRounded = Math.round(prevTopicStat.elo);
  const newEloRounded = Math.round(rawNewElo);
  const eloDelta = newEloRounded - previousEloRounded;

  const updatedTopicStats: Record<string, TopicStats> = {
    ...progress.topicStats,
    [topic]: {
      elo: rawNewElo,
      answered: prevTopicStat.answered + 1,
      correct: prevTopicStat.correct + (isCorrect ? 1 : 0),
      lastAskedAt: progress.questionNumber,
    },
  };

  const seenQuestionIds = progress.seenQuestionIds.includes(source.id)
    ? progress.seenQuestionIds
    : [...progress.seenQuestionIds, source.id];

  const prevQStat = progress.questionStats[source.id] ?? {
    attempts: 0,
    correct: 0,
    lastSeenAt: 0,
  };
  const updatedQuestionStats = {
    ...progress.questionStats,
    [source.id]: {
      attempts: prevQStat.attempts + 1,
      correct: prevQStat.correct + (isCorrect ? 1 : 0),
      lastSeenAt: progress.questionNumber,
    },
  };

  let updatedRetryQueue = progress.retryQueue.filter((item) => item.id !== rendered.retryId);
  let retryScheduledIn: number | null = null;

  if (!isCorrect) {
    const delay = randomRetryDelay();
    retryScheduledIn = delay;
    const dueAtQuestion = progress.questionNumber + delay;
    const existingIdx = updatedRetryQueue.findIndex(
      (item) => item.conceptId === source.conceptId
    );

    if (existingIdx >= 0) {
      const existing = updatedRetryQueue[existingIdx];
      updatedRetryQueue = updatedRetryQueue.map((item, idx) =>
        idx === existingIdx
          ? {
              ...existing,
              missedQuestionId: source.id,
              dueAtQuestion,
              missedCount: existing.missedCount + 1,
            }
          : item
      );
    } else {
      updatedRetryQueue = [
        ...updatedRetryQueue,
        {
          id: randomId('retry'),
          conceptId: source.conceptId,
          topic,
          missedQuestionId: source.id,
          dueAtQuestion,
          missedCount: 1,
        },
      ];
    }
  } else {
    updatedRetryQueue = updatedRetryQueue.filter((item) => item.conceptId !== source.conceptId);
  }

  const consecutiveTopicCount =
    progress.lastTopic === topic ? progress.consecutiveTopicCount + 1 : 1;

  // Ruling (d) option 1 (reviewer 2026-12-25): record this answer's feedback
  // exposure so the evidence rule above is effective from the legacy arm's own
  // activity. Mirrors the canonical write (rolling Math.max); the legacy arm
  // has no deferred-exam mode, so feedback is always revealed here. Written
  // AFTER the contamination read above — exposure is always evaluated first.
  const updatedFeedbackExposureAtMs = {
    ...(progress.feedbackExposureAtMs ?? {}),
    [source.conceptId]: Math.max(
      progress.feedbackExposureAtMs?.[source.conceptId] ?? 0,
      legacyNowMs
    ),
  };

  const nextProgress: UserProgress = {
    ...ensureProgressShape(progress),
    topicStats: updatedTopicStats,
    seenQuestionIds,
    questionStats: updatedQuestionStats,
    retryQueue: updatedRetryQueue,
    feedbackExposureAtMs: updatedFeedbackExposureAtMs,
    questionNumber: progress.questionNumber + 1,
    totalAnswered: progress.totalAnswered + 1,
    totalCorrect: progress.totalCorrect + (isCorrect ? 1 : 0),
    lastTopic: topic,
    consecutiveTopicCount,
    lastConceptId: source.conceptId,
    lastQuestionId: source.id,
  };

  return {
    nextProgress,
    feedback: {
      isCorrect,
      previousElo: previousEloRounded,
      newElo: newEloRounded,
      eloDelta,
      expectedScore: expected,
      retryScheduledIn,
    },
  };
}

export function applySkipToProgress(
  progress: UserProgress,
  rendered: RenderedQuestion
): UserProgress {
  const p = ensureProgressShape(progress);
  const skippedQuestionIds = p.skippedQuestionIds.includes(rendered.source.id)
    ? p.skippedQuestionIds
    : [...p.skippedQuestionIds, rendered.source.id];

  const retryQueue = p.retryQueue.map((item) =>
    item.id === rendered.retryId
      ? { ...item, dueAtQuestion: p.questionNumber + 3 }
      : item
  );

  return {
    ...p,
    skippedQuestionIds,
    retryQueue,
    lastQuestionId: rendered.source.id,
  };
}

// ============================================================================
// ELO Drill v2: Canonical Bayesian 3PL-IRT Adaptive Engine
// ============================================================================

interface ScoredCandidate {
  question: PoolQuestion;
  meanP: number;
  mutualInformation: number;
  expectedTimeMs: number;
  retrievability: number;
  components: {
    zpd: number;
    info: number;
    forget: number;
    weak: number;
    tier: number;
    coverage: number;
    unseen: number;
    penalty: number;
  };
  total: number;
}

function buildTopicProbsMap(
  topics: string[],
  progress: UserProgress,
  nowMs: number
): Map<string, Float64Array> {
  const map = new Map<string, Float64Array>();
  for (const topic of topics) {
    map.set(topic, logPostToProbs(getTopicPosteriorAt(progress.topicStats[topic], nowMs)));
  }
  return map;
}

function scoreCandidate(
  question: PoolQuestion,
  progress: UserProgress,
  seenSet: Set<string>,
  targetProb: number,
  mode: DifficultyMode,
  topicProbs: Float64Array,
  nowMs: number
): ScoredCandidate {
  const topicStat = progress.topicStats[question.topic];
  const conceptStat =
    progress.conceptStats[question.conceptId] ??
    createDefaultConceptStats(question.conceptId, question.topic);

  const curve = getItemCurve(question.elo, question.isMultiSelect);
  const { meanP, mutualInformation } = evaluateItemCurve(topicProbs, curve);
  const expectedTimeMs = estimateExpectedTimeMs(question);
  const retrievability = conceptRetrievability(
    conceptStat.attempts > 0 ? conceptStat : undefined,
    progress.questionNumber,
    nowMs
  );

  // 1) ZPD / difficulty probability match (primary practice driver)
  const zpd = 1 - Math.abs(meanP - targetProb) * 2.2;

  // 2) Posterior Mutual Information (exact expected entropy reduction, nats)
  const info = mutualInformation * 0.45;

  // 3) FSRS-6 spaced-repetition retention urgency (explicit target R = 0.90)
  const forget =
    conceptStat.attempts > 0 && retrievability < 0.9
      ? clamp((0.9 - retrievability) / 0.2, 0, 1) * 0.9
      : 0;

  // 4) Status-aware concept remediation + weak topic bonus (validated recovery suppresses urgency)
  const conceptUrgency = computeConceptRemediationPriority(conceptStat);
  const topicElo = topicStat?.elo ?? INITIAL_TOPIC_ELO;
  const topicWeak = clamp((INITIAL_TOPIC_ELO - topicElo) / 600, 0, 0.25);
  const weak = conceptUrgency * 0.55 + topicWeak * 0.6;

  // 5) Difficulty-mode tier preference
  const tier = getDifficultyTier(question.elo);
  let tierBonus = 0;
  if (mode === 'easy') {
    tierBonus = tier === 'easy' ? 0.45 : tier === 'medium' ? 0.05 : -0.3;
  } else if (mode === 'medium') {
    tierBonus = tier === 'medium' ? 0.45 : tier === 'easy' ? 0.1 : -0.25;
  } else if (mode === 'hard') {
    tierBonus = tier === 'hard' ? 0.45 : tier === 'medium' ? 0.05 : -0.3;
  }

  // 5b) Topic coverage rotation: prevents topic starvation
  const sinceTopicAsked = progress.questionNumber - (topicStat?.lastAskedAt ?? 0);
  const coverage = clamp((sinceTopicAsked - 3) * 0.045, 0, 0.65);

  // 6) Unseen preference + recency cooldown + feedback-exposure independence spacing
  const unseen = seenSet.has(question.id) ? 0 : 0.55;
  let penalty = 0;
  if (question.id === progress.lastQuestionId) {
    penalty -= 0.6;
  }
  if (seenSet.has(question.id)) {
    const lastSeen = progress.questionStats[question.id]?.lastSeenAt ?? 0;
    const cooldown = 4; // question-steps before a seen question may re-appear
    const age = progress.questionNumber - lastSeen;
    if (age < cooldown) {
      penalty -= 1.4 * (1 - age / cooldown);
    }
  }
  if (hasRecentFeedbackExposure(progress, question.conceptId, nowMs)) {
    // Avoid serving locally dependent concepts right after showing their solution/explanation
    penalty -= 1.2;
  }

  // 7) Monotony prevention
  if (question.conceptId === progress.lastConceptId) {
    penalty -= 0.5;
  }
  if (progress.lastTopic === question.topic && progress.consecutiveTopicCount >= 2) {
    penalty -= 0.35;
  }

  const components = {
    zpd,
    info,
    forget,
    weak,
    tier: tierBonus,
    coverage,
    unseen,
    penalty,
  };
  const total =
    components.zpd +
    components.info +
    components.forget +
    components.weak +
    components.tier +
    components.coverage +
    components.unseen +
    components.penalty;

  return {
    question,
    meanP,
    mutualInformation,
    expectedTimeMs,
    retrievability,
    components,
    total,
  };
}

function selectionReasonFor(
  candidate: ScoredCandidate,
  seen: boolean
): { code: NonNullable<RenderedQuestion['selectionReasonCode']>; reason: string } {
  const c = candidate.components;
  const entries: Array<[string, number]> = [
    ['spaced_review', c.forget],
    ['retry_weak', c.weak],
    ['calibration_probe', c.info],
    ['zpd_match', c.zpd + c.tier + c.unseen],
  ];
  entries.sort((a, b) => b[1] - a[1]);
  const [topCode, topValue] = entries[0];

  if (topCode === 'spaced_review' && c.forget >= 0.4) {
    return {
      code: 'spaced_review',
      reason: `Concept memory decayed (R=${candidate.retrievability.toFixed(2)}) — scheduled spaced review.`,
    };
  }
  if (topCode === 'retry_weak' && c.weak >= 0.35) {
    return {
      code: 'retry_weak',
      reason: 'Targets a weak topic/concept for remediation.',
    };
  }
  if (topCode === 'calibration_probe') {
    return {
      code: 'calibration_probe',
      reason: 'High information gain — probes the model’s most uncertain region.',
    };
  }
  if (seen) {
    return {
      code: 'recycled',
      reason: 'Recycled question with cooldown respected; best difficulty match available.',
    };
  }
  return {
    code: 'difficulty_match',
    reason: 'Unseen question matched to the target success-probability zone.',
  };
}

function attachPredictionMetadata(
  rendered: RenderedQuestion,
  candidate: ScoredCandidate,
  code: NonNullable<RenderedQuestion['selectionReasonCode']>,
  reason: string,
  predictedAtMs: number
): RenderedQuestion {
  const snapshot: PredictionSnapshot = Object.freeze({
    modelVersion: 2,
    modelKind: 'irt-v2',
    forecastOrigin: 'selection',
    predictedAtMs,
    predictedProb: candidate.meanP,
    guessingFloor: guessingFloor(candidate.question.isMultiSelect),
  });
  return {
    ...rendered,
    predictedProb: candidate.meanP,
    prediction: snapshot,
    expectedTimeMs: candidate.expectedTimeMs,
    difficultyTier: getDifficultyTier(candidate.question.elo),
    selectionReason: reason,
    selectionReasonCode: code,
  };
}

/**
 * Options controlling canonical retry rendering (idea #13, Opus 5.6 ruling).
 * Default (P1 due-retry path) preserves the historical delayed-probe
 * behaviour; the P2 exhausted-pool path opts into the last-resort rules.
 */
interface RetryRenderOptions {
  /**
   * Last resort (ruling (a): "Serve early only as a last resort, always
   * labelled as a retry"): bypass the feedback/step floors and serve the
   * concept anyway — NEVER as 'adaptive'.
   */
  lastResort?: boolean;
  /**
   * When false (early/last-resort serving), a delayed recovery probe never
   * reclassifies as 'adaptive' — early serves keep an explicit retry label.
   */
  allowDelayedProbe?: boolean;
}

function renderQueuedRetry(
  retryItem: RetryItem,
  usablePool: PoolQuestion[],
  progress: UserProgress,
  seenSet: Set<string>,
  mode: DifficultyMode,
  probsForTopic: (topic: string) => Float64Array,
  selectionTimeMs: number,
  opts: RetryRenderOptions = {}
): RenderedQuestion | null {
  const conceptVariants = usablePool.filter((q) => q.conceptId === retryItem.conceptId);
  if (conceptVariants.length === 0) return null;

  const topicElo = progress.topicStats[retryItem.topic]?.elo ?? INITIAL_TOPIC_ELO;
  const conceptStat = progress.conceptStats[retryItem.conceptId];
  const missedQuestion = conceptVariants.find((q) => q.id === retryItem.missedQuestionId);
  const struggleSeverity = conceptStat?.struggleCount ?? 0;
  const targetElo =
    struggleSeverity >= 2 && missedQuestion ? missedQuestion.elo : topicElo + 50;

  // Ruling (a): 2-minute feedback floor — no retry (any option, any label)
  // within 2 minutes of the concept's last feedback. The last-resort path
  // bypasses every floor (pool exhausted; something must be served).
  const lastResort = opts.lastResort === true;
  const lastFeedbackMs = getConceptLastFeedbackMs(progress, retryItem.conceptId);
  const feedbackFloorPassed =
    lastResort ||
    lastFeedbackMs <= 0 ||
    selectionTimeMs - lastFeedbackMs >= RETRY_FEEDBACK_FLOOR_MS;

  const renderRetryLabelled = (
    question: PoolQuestion,
    reasonDetail: string
  ): RenderedQuestion => {
    const rendered = shuffleQuestionForRender(question, 'retry_shuffled', retryItem.id);
    const candidate = scoreCandidate(
      question,
      progress,
      seenSet,
      DIFFICULTY_TARGET_PROB[mode],
      mode,
      probsForTopic(question.topic),
      selectionTimeMs
    );
    return attachPredictionMetadata(
      rendered,
      candidate,
      'retry_weak',
      `Retry of missed concept "${retryItem.conceptId}" ${reasonDetail}`,
      selectionTimeMs
    );
  };

  if (feedbackFloorPassed) {
    const unseenTwins = conceptVariants.filter(
      (q) => !seenSet.has(q.id) && q.id !== retryItem.missedQuestionId
    );

    if (unseenTwins.length > 0) {
      const twin = pickClosestToTargetElo(unseenTwins, targetElo, null);
      const lastReview = conceptStat?.lastSeenTimestamp ?? 0;
      const reference = Math.max(
        lastReview,
        getConceptLastFeedbackMs(progress, retryItem.conceptId)
      );
      // An unseen twin queued >= 12h ago with no recent feedback exposure qualifies
      // as a genuine delayed recovery probe ('adaptive') while keeping retryId to resolve the queue.
      // Early/last-resort serving (ruling (a)) keeps the explicit retry label instead.
      const delayedProbe =
        opts.allowDelayedProbe !== false &&
        lastReview > 0 &&
        selectionTimeMs - reference >= CONCEPT_EVIDENCE.RECOVERY_SEPARATION_MS;
      const rendered = shuffleQuestionForRender(
        twin,
        delayedProbe ? 'adaptive' : 'retry_twin',
        retryItem.id
      );
      const candidate = scoreCandidate(
        twin,
        progress,
        seenSet,
        DIFFICULTY_TARGET_PROB[mode],
        mode,
        probsForTopic(twin.topic),
        selectionTimeMs
      );
      return attachPredictionMetadata(
        rendered,
        candidate,
        'retry_weak',
        `Retry of missed concept "${retryItem.conceptId}" via unseen twin.`,
        selectionTimeMs
      );
    }
  }

  // Ruling (b) fallback ladder (canonical only): with no unseen twin, resurface
  // a SEEN option only when BOTH floors hold — >= TWIN_RESURFACE_MIN_STEPS
  // question-steps since that question's lastSeenAt AND >= 10 min since the
  // concept's feedback. Both options are labelled retry_shuffled: a success
  // may clear the queue but is NOT proof of recovery.
  const seenOthers = lastResort
    ? conceptVariants.filter((q) => q.id !== retryItem.missedQuestionId)
    : conceptVariants.filter((q) => q.id !== retryItem.missedQuestionId && seenSet.has(q.id));
  const stepsSinceLastSeen = (q: PoolQuestion): number => {
    const lastSeenStep = progress.questionStats[q.id]?.lastSeenAt ?? 0;
    return lastSeenStep > 0 ? progress.questionNumber - lastSeenStep : Number.POSITIVE_INFINITY;
  };
  const leastRecentFirst = (a: PoolQuestion, b: PoolQuestion): number =>
    (progress.questionStats[a.id]?.lastSeenAt ?? 0) - (progress.questionStats[b.id]?.lastSeenAt ?? 0);

  const cooldownPassed =
    lastResort ||
    lastFeedbackMs <= 0 ||
    selectionTimeMs - lastFeedbackMs >= CONCEPT_EVIDENCE.FEEDBACK_COOLDOWN_MS;

  if (cooldownPassed) {
    // Option 2: least-recently-seen OTHER twin.
    for (const twin of [...seenOthers].sort(leastRecentFirst)) {
      if (lastResort || stepsSinceLastSeen(twin) >= TWIN_RESURFACE_MIN_STEPS) {
        return renderRetryLabelled(
          twin,
          lastResort
            ? '(last resort: pool exhausted, spacing floors bypassed).'
            : '(least-recently-seen twin; spacing floors met).'
        );
      }
    }
    // Option 3: the missed original, same floors, same retry label.
    const original = missedQuestion ?? conceptVariants[0];
    if (lastResort || stepsSinceLastSeen(original) >= TWIN_RESURFACE_MIN_STEPS) {
      return renderRetryLabelled(
        original,
        lastResort
          ? '(last resort: pool exhausted, spacing floors bypassed).'
          : '(fresh option shuffle; spacing floors met).'
      );
    }
  }

  // Ruling (b): HOLD the retry — keep it queued and continue ordinary
  // selection. Never substitute another concept for a held retry.
  return null;
}

/**
 * ELO Drill v2 Canonical Bayesian 3PL-IRT Next-Question Selection.
 *
 * 1. Due retry queue (capped at <= 3 retries per rolling 10-question window,
 *    checked across the previous 9 answers + this upcoming turn, when
 *    independent candidates exist to prevent retry starvation).
 * 2. Exact full-pool single-pass scan over independent candidates (excluding
 *    queued retry concepts so neither due nor scheduled twins can bypass the
 *    retry budget or evidence-exclusion policy), reusing time-adjusted
 *    per-topic EAP posteriors and lazy `ItemCurve` caches.
 */
export function selectNextQuestion(
  pool: PoolQuestion[],
  progress: UserProgress,
  focusTopic: string | null,
  difficultyMode?: DifficultyMode
): RenderedQuestion | null {
  if (pool.length === 0) return null;

  const p = ensureProgressShape(progress);
  const mode: DifficultyMode = difficultyMode ?? p.difficultyMode ?? 'adaptive';
  const seenSet = new Set(p.seenQuestionIds);
  const skippedSet = new Set(p.skippedQuestionIds);

  const activePool = pool.filter((q) => !skippedSet.has(q.id));
  const usablePool = activePool.length > 0 ? activePool : pool;

  const topics = extractTopics(usablePool);
  if (topics.length === 0) return null;

  // Capture one consistent timestamp for this entire selection pass
  const selectionTimeMs = Date.now();

  // Normalize each time-adjusted topic posterior ONCE for this selection pass
  const topicProbsMap = buildTopicProbsMap(topics, p, selectionTimeMs);
  const probsForTopic = (topic: string): Float64Array =>
    topicProbsMap.get(topic) ??
    logPostToProbs(getTopicPosteriorAt(p.topicStats[topic], selectionTimeMs));

  let scopedPool = usablePool;
  if (focusTopic && topics.includes(focusTopic)) {
    const inFocus = usablePool.filter((q) => q.topic === focusTopic);
    if (inFocus.length > 0) scopedPool = inFocus;
  }

  // Exclude all queued concepts (due or not yet due) from ordinary selection
  const queuedConceptIds = new Set(p.retryQueue.map((r) => r.conceptId));
  const independentCandidates = scopedPool.filter(
    (q) => !queuedConceptIds.has(q.conceptId)
  );
  const hasIndependentOption = independentCandidates.length > 0;

  // --- PRIORITY 1: RETRY QUEUE (rolling 10-valid-turn cap: previous 9 valid + upcoming <= 3) ---
  // Reverse scan with early termination (no temporary array allocation); skips invalid rapid
  // submissions while counting valid zero-weight retries toward the rolling cap.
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
  const dueRetries = p.retryQueue
    .filter((item) => item.dueAtQuestion <= p.questionNumber)
    .filter((item) => !focusTopic || item.topic === focusTopic)
    .sort((a, b) => a.dueAtQuestion - b.dueAtQuestion);

  if (recentRetryCount < 3 || !hasIndependentOption) {
    for (const retryItem of dueRetries) {
      const renderedRetry = renderQueuedRetry(
        retryItem,
        usablePool,
        p,
        seenSet,
        mode,
        probsForTopic,
        selectionTimeMs
      );
      if (renderedRetry) return renderedRetry;
    }
  }

  // --- PRIORITY 2: EXACT FULL-POOL SINGLE-PASS BAYESIAN PICK ---
  const targetProb = DIFFICULTY_TARGET_PROB[mode];
  if (independentCandidates.length === 0) {
    // No independent candidates exist in scope: last-resort territory (ruling
    // (a)). Serve queued retries with an explicit retry label — never silently
    // as 'adaptive'. First pass respects every spacing floor (early serving
    // keeps the retry label via allowDelayedProbe: false); only if EVERY
    // gated option held do we force-serve anyway, still retry-labelled.
    const queuedInScope = p.retryQueue
      .filter((item) => !focusTopic || item.topic === focusTopic)
      .sort((a, b) => a.dueAtQuestion - b.dueAtQuestion);
    for (const retryItem of queuedInScope) {
      const renderedRetry = renderQueuedRetry(
        retryItem,
        usablePool,
        p,
        seenSet,
        mode,
        probsForTopic,
        selectionTimeMs,
        { allowDelayedProbe: false }
      );
      if (renderedRetry) return renderedRetry;
    }
    for (const retryItem of queuedInScope) {
      const forcedRetry = renderQueuedRetry(
        retryItem,
        usablePool,
        p,
        seenSet,
        mode,
        probsForTopic,
        selectionTimeMs,
        { allowDelayedProbe: false, lastResort: true }
      );
      if (forcedRetry) return forcedRetry;
    }
  }

  const candidates =
    independentCandidates.length > 0 ? independentCandidates : scopedPool;

  let best: ScoredCandidate | null = null;
  for (const q of candidates) {
    const scored = scoreCandidate(
      q,
      p,
      seenSet,
      targetProb,
      mode,
      probsForTopic(q.topic),
      selectionTimeMs
    );
    if (!best || scored.total > best.total) {
      best = scored;
    }
  }
  if (!best) return null;

  const { code, reason } = selectionReasonFor(best, seenSet.has(best.question.id));
  const rendered = shuffleQuestionForRender(best.question, 'adaptive', null);
  return attachPredictionMetadata(rendered, best, code, reason, selectionTimeMs);
}

export interface ApplyAnswerOptions {
  /** True when the UI reveals the correct answer/explanation immediately after submit (default: true; false in deferred exam_sim). */
  revealsFeedback?: boolean;
  /** Optional wall-clock override (ms) for deterministic testing and replay. */
  nowMs?: number;
  /** Optional explicit presentation timestamp (ms) for prebuilt fixed-form exams where form creation precedes item display. */
  presentedAtMs?: number;
}

/**
 * ELO Drill v2 canonical answer application:
 * - Stage-A outcome-free measurement validity (`measurementWeight` in {0, 0.25, 1}),
 *   explicitly distinguishing valid practice attempts, independent measurement
 *   opportunities, and solution/feedback exposures.
 * - 41-node Bayesian 3PL-IRT EAP posterior update (topic Elo & SE derived from EAP).
 * - Regularized concept residual evidence (`rho = 0.85`, `lambda = 2.0`) on clean
 *   independent attempts only, plus student-facing `ConceptStatus` with recovery override.
 * - Frozen selection-time `PredictionSnapshot` preserved verbatim (never recomputed).
 * - FSRS-6 concept retention scheduling on real wall-clock days.
 * - Capped answer history (last 500 entries) with full telemetry snapshots.
 */
export function applyAnswerToProgress(
  progress: UserProgress,
  rendered: RenderedQuestion,
  selectedIndices: number[],
  telemetry?: QuestionTelemetry,
  options?: ApplyAnswerOptions
): { nextProgress: UserProgress; feedback: SubmissionFeedback } {
  const p = ensureProgressShape(progress);
  const { source } = rendered;
  const isCorrect = isExactAnswerMatch(selectedIndices, rendered.correctIndices);
  const actual = isCorrect ? 1 : 0;

  const topic = source.topic;
  const hasExistingTopicStat = Boolean(p.topicStats[topic]);
  const prevTopicStat: TopicStats = p.topicStats[topic] ?? {
    elo: INITIAL_TOPIC_ELO,
    rd: PRIOR_ELO_SE,
    answered: 0,
    correct: 0,
    lastAskedAt: 0,
    eapLogPost: createEapPriorLogPost(),
    eapModelVersion: 2,
  };
  const prevConceptStat: ConceptStats =
    p.conceptStats[source.conceptId] ??
    createDefaultConceptStats(source.conceptId, topic);
  const prevConceptStatus = getConceptStatus(prevConceptStat);

  // --- Behavior analysis (Stage A outcome-free validity + Stage B pedagogical state) ---
  const effectiveTelemetry: QuestionTelemetry = telemetry
    ? telemetry
    : (() => {
        const neutral = createDefaultTelemetry(
          rendered.expectedTimeMs ?? estimateExpectedTimeMs(source)
        );
        neutral.hoverCount = 3;
        neutral.uniqueOptionsHovered = 2;
        return neutral;
      })();
  const now =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : Date.now();
  const revealsFeedback = options?.revealsFeedback ?? true;
  const priorFeedbackAtMs = getConceptLastFeedbackMs(p, source.conceptId);
  const snapshot = rendered.prediction;
  const presentedAtMs =
    typeof options?.presentedAtMs === 'number' &&
    Number.isFinite(options.presentedAtMs) &&
    options.presentedAtMs > 0 &&
    options.presentedAtMs <= now
      ? options.presentedAtMs
      : snapshot?.modelKind === 'irt-v2' &&
          snapshot.modelVersion === 2 &&
          snapshot.forecastOrigin === 'selection' &&
          Number.isFinite(snapshot.predictedAtMs) &&
          snapshot.predictedAtMs > 0 &&
          snapshot.predictedAtMs <= now
        ? snapshot.predictedAtMs
        : now;

  // Evaluate feedback exposure at presentation time (a solution opened while on screen also contaminates this attempt).
  const recentFeedbackExposure =
    priorFeedbackAtMs > 0 &&
    priorFeedbackAtMs <= now &&
    presentedAtMs - priorFeedbackAtMs < CONCEPT_EVIDENCE.FEEDBACK_COOLDOWN_MS;

  // Identical-item repeat weight (v2 Task B): wall-clock recency of the last
  // VALID attempt of this exact questionId, measured at presentation time.
  // Legacy entries that were seen before `lastAttemptAtMs` existed get a
  // conservative 0.25 (they are "recently seen", not "never seen").
  const priorQStatForRepeat = p.questionStats[source.id];
  const itemRepeat: 0 | 0.25 | 1 =
    priorQStatForRepeat === undefined
      ? 1
      : typeof priorQStatForRepeat.lastAttemptAtMs === 'number' &&
          Number.isFinite(priorQStatForRepeat.lastAttemptAtMs) &&
          priorQStatForRepeat.lastAttemptAtMs > 0
        ? itemRepeatWeight(priorQStatForRepeat.lastAttemptAtMs, presentedAtMs)
        : 0.25;

  const baseMedianTimeMs =
    typeof rendered.expectedTimeMs === 'number' &&
    Number.isFinite(rendered.expectedTimeMs) &&
    rendered.expectedTimeMs > 0
      ? rendered.expectedTimeMs
      : estimateExpectedTimeMs(source);
  const behavior: BehavioralAnalysis = analyzeBehavior(
    source,
    effectiveTelemetry,
    isCorrect,
    baseMedianTimeMs,
    p.personalSpeedTau ?? 0,
    rendered.deliveryMode,
    recentFeedbackExposure,
    itemRepeat
  );

  // Explicit three-way event separation:
  // 1) Valid practice attempt (`!isInvalid`)
  // 2) Clean independent measurement opportunity (`!isInvalid && behaviorWeight === 1`)
  // 3) Solution/feedback exposure (`revealsFeedback`)
  const isInvalid = isInvalidSubmission(effectiveTelemetry.activeTimeMs);
  const isImmediateRetry =
    rendered.deliveryMode === 'retry_twin' || rendered.deliveryMode === 'retry_shuffled';
  const isFeedbackAssisted =
    isImmediateRetry || recentFeedbackExposure || effectiveTelemetry.hintUsed === true;

  const nextPersonalSpeedTau = isInvalid
    ? (p.personalSpeedTau ?? 0)
    : updatePersonalSpeedTau(
        p.personalSpeedTau ?? 0,
        effectiveTelemetry.activeTimeMs,
        baseMedianTimeMs,
        behavior.rteFocusScore ?? 1
      );

  // --- Pre-update topic posterior (time-aligned with selection) & frozen snapshot ---
  const baseEapLogPost = getTopicLogPost(prevTopicStat);
  const prevEapSummary = summarizeEapPosterior(baseEapLogPost);
  const prevDisplayElo = Math.round(
    isValidLogPosterior(prevTopicStat.eapLogPost) ? prevEapSummary.elo : prevTopicStat.elo
  );

  const existingAnchorMs = getTopicDiffusionAnchorMs(prevTopicStat);
  const hasSelectionSnapshot =
    rendered.prediction !== undefined &&
    rendered.prediction.modelKind === 'irt-v2' &&
    rendered.prediction.modelVersion === 2 &&
    rendered.prediction.forecastOrigin === 'selection' &&
    Number.isFinite(rendered.prediction.predictedAtMs);
  // Align Bayesian update prior to selection timestamp unless the topic updated independently since selection
  const useSelectionTimestamp =
    hasSelectionSnapshot &&
    rendered.prediction!.predictedAtMs >= existingAnchorMs &&
    rendered.prediction!.predictedAtMs <= now + 5_000;
  const diffusionTargetMs = useSelectionTimestamp
    ? rendered.prediction!.predictedAtMs
    : now;
  const priorEapLogPost = getTopicPosteriorAt(prevTopicStat, diffusionTargetMs);

  const frozenPrediction: PredictionSnapshot = rendered.prediction
    ? Object.freeze({ ...rendered.prediction })
    : Object.freeze({
        modelVersion: 2,
        modelKind: 'irt-v2',
        forecastOrigin: 'submit_fallback',
        predictedAtMs: now,
        predictedProb:
          typeof rendered.predictedProb === 'number' && Number.isFinite(rendered.predictedProb)
            ? clamp(rendered.predictedProb, 1e-6, 1 - 1e-6)
            : posteriorPredictiveProb(priorEapLogPost, source.elo, source.isMultiSelect),
        guessingFloor: guessingFloor(source.isMultiSelect),
      });
  const predictedProb = clamp(frozenPrediction.predictedProb, 0, 1);
  const predictedTier: DifficultyTier =
    rendered.difficultyTier ?? getDifficultyTier(source.elo);

  // --- Canonical 41-node Bayesian 3PL-IRT EAP update (single topic ability truth) ---
  // Idea #13 evidence rule (Opus 5.6 ruling): an answer given within 12h of
  // feedback on this concept is locally dependent on the explanation and must
  // NOT sharpen the topic EAP, whatever its deliveryMode. priorFeedbackAtMs
  // was captured near the top of this function BEFORE any feedback timestamp
  // is recorded below (ruling: "Check exposure before recording the new
  // feedback"), so exposure is always evaluated first.
  // SCOPE: the ruling freezes the topic-EAP (ability) layer only. The
  // concept-layer Fisher residual keeps its own doctrine (10-min recent-
  // feedback hygiene + 12h separation for retention credit — pinned by the
  // Astra Step 3 regression suite), so `behaviorWeight` still drives
  // isCleanIndependent / concept evidence while `eapEvidenceWeight` drives
  // the posterior update.
  // KNOWN PRODUCT BEHAVIOUR (reviewer 2026-12-25, logged non-blocking): the
  // exposure write below is a rolling Math.max, so dense same-concept practice
  // (<12h apart) keeps this concept's answers frozen until 12h of quiet.
  const feedbackContaminated =
    priorFeedbackAtMs > 0 &&
    priorFeedbackAtMs <= now &&
    now - priorFeedbackAtMs < CONCEPT_EVIDENCE.RECOVERY_SEPARATION_MS;
  const behaviorWeight = behavior.measurementWeight ?? 1;
  const eapEvidenceWeight = feedbackContaminated ? 0 : behaviorWeight;
  let newEloRounded: number;
  let eloDelta: number;
  let updatedTopicStats: Record<string, TopicStats>;

  if (isInvalid) {
    // Invalid rapid/accidental submission: leave topic EAP, counters & diffusion anchor untouched
    newEloRounded = prevDisplayElo;
    eloDelta = 0;
    updatedTopicStats = hasExistingTopicStat
      ? p.topicStats
      : { ...p.topicStats, [topic]: prevTopicStat };
  } else if (eapEvidenceWeight === 0) {
    // Valid excluded observation (immediate assisted retry, or within 12h of
    // concept feedback per idea #13): preserve EAP posterior & diffusion anchor
    newEloRounded = prevDisplayElo;
    eloDelta = 0;
    const topicStability = clamp(
      (prevTopicStat.stability ?? 3) * (isCorrect ? 1.2 : 0.9),
      1.5,
      40
    );
    const prevRecentAcc =
      typeof prevTopicStat.recentAccuracy === 'number' &&
      Number.isFinite(prevTopicStat.recentAccuracy)
        ? clamp(prevTopicStat.recentAccuracy, 0, 1)
        : actual;
    const recentAccuracy = 0.8 * prevRecentAcc + 0.2 * actual;
    // Lock in any legacy lastAnsweredTimestamp anchor before overwriting lastAnsweredTimestamp
    const preservedDiffusionAt =
      existingAnchorMs > 0 ? existingAnchorMs : prevTopicStat.lastDiffusionAt;
    updatedTopicStats = {
      ...p.topicStats,
      [topic]: {
        ...prevTopicStat,
        answered: prevTopicStat.answered + 1,
        correct: prevTopicStat.correct + (isCorrect ? 1 : 0),
        lastAskedAt: p.questionNumber,
        stability: topicStability,
        recentAccuracy,
        lastAnsweredTimestamp: now,
        ...(preservedDiffusionAt !== undefined ? { lastDiffusionAt: preservedDiffusionAt } : {}),
      },
    };
  } else {
    const nextEapLogPost = updateEapPosterior(
      priorEapLogPost,
      source.elo,
      isCorrect,
      eapEvidenceWeight,
      guessingFloor(source.isMultiSelect)
    );
    const nextEapSummary = summarizeEapPosterior(nextEapLogPost);
    newEloRounded = nextEapSummary.elo;
    eloDelta = newEloRounded - prevDisplayElo;
    // Selection-time anchor convention (consistent for first and subsequent valid
    // observations), guarded monotonically against backward system-clock adjustments.
    const nextDiffusionAt = Math.max(existingAnchorMs, diffusionTargetMs);

    const topicStability = clamp(
      (prevTopicStat.stability ?? 3) * (isCorrect ? 1.2 : 0.9),
      1.5,
      40
    );
    const prevRecentAcc =
      typeof prevTopicStat.recentAccuracy === 'number' &&
      Number.isFinite(prevTopicStat.recentAccuracy)
        ? clamp(prevTopicStat.recentAccuracy, 0, 1)
        : actual;
    const recentAccuracy = 0.8 * prevRecentAcc + 0.2 * actual;

    updatedTopicStats = {
      ...p.topicStats,
      [topic]: {
        elo: nextEapSummary.elo,
        answered: prevTopicStat.answered + 1,
        correct: prevTopicStat.correct + (isCorrect ? 1 : 0),
        lastAskedAt: p.questionNumber,
        rd: nextEapSummary.eloSe,
        stability: topicStability,
        recentAccuracy,
        eapLogPost: nextEapLogPost,
        eapModelVersion: 2,
        lastAnsweredTimestamp: now,
        lastDiffusionAt: nextDiffusionAt,
      },
    };
  }

  // --- Concept-level regularized 3PL evidence, ConceptStatus & FSRS-6 retention ---
  // Independent Concept Elo / RD are removed in v2:
  // - Regularized local Fisher-scoring offset (rho = 0.85, lambda = 2.0) updates
  //   ONLY on clean independent attempts (never on retries, hints, recent feedback,
  //   or invalid rapid submissions).
  // - FSRS-6 handles wall-clock memory retention (conservative grade <= 2 on
  //   feedback-assisted reviews; untouched on invalid submissions).
  // - Feedback exposure timestamp is tracked separately on `feedbackExposureAtMs`
  //   even if an invalid click revealed the solution (without initializing FSRS).
  const isCleanIndependent = !isInvalid && behaviorWeight === 1 && !isFeedbackAssisted;
  let nextConceptStatus: ConceptStatus = prevConceptStatus;
  let updatedConceptStats: Record<string, ConceptStats>;

  if (isInvalid) {
    // Invalid spam click must never initialize FSRS memory on a new concept or mutate an existing one
    updatedConceptStats = p.conceptStats;
  } else {
    const conceptStreak = isCorrect ? prevConceptStat.streak + 1 : 0;

    // 1) Discounted local Fisher-scoring concept residual (independent attempts ONLY)
    let nextScoreSum =
      typeof prevConceptStat.scoreSum === 'number' && Number.isFinite(prevConceptStat.scoreSum)
        ? prevConceptStat.scoreSum
        : 0;
    let nextInfoSum =
      typeof prevConceptStat.informationSum === 'number' &&
      Number.isFinite(prevConceptStat.informationSum) &&
      prevConceptStat.informationSum > 0
        ? prevConceptStat.informationSum
        : 0;
    let nextIndependentAttempts = Math.max(0, prevConceptStat.independentAttempts ?? 0);
    let nextIndependentCorrect = Math.max(0, prevConceptStat.independentCorrect ?? 0);
    let nextLastIndependentAtMs = prevConceptStat.lastIndependentAtMs;

    if (isCleanIndependent) {
      // Pointwise 3PL gradient & Fisher info at the pre-update topic ability reference
      const topicThetaRef = summarizeEapPosterior(priorEapLogPost).theta;
      const { score, information } = computeConceptScoreAndInfo(
        topicThetaRef,
        source.elo,
        isCorrect,
        source.isMultiSelect
      );
      const nextEvidence = updateConceptEvidence(
        { scoreSum: nextScoreSum, informationSum: nextInfoSum },
        score,
        information,
        behaviorWeight,
        CONCEPT_EVIDENCE.DECAY_RHO
      );
      nextScoreSum = nextEvidence.scoreSum;
      nextInfoSum = nextEvidence.informationSum;
      nextIndependentAttempts += 1;
      nextIndependentCorrect += actual;
      nextLastIndependentAtMs = now;
    }

    // 2) Student-facing ConceptStatus transition (validated recovery suppresses stale urgency)
    const transition = deriveNextConceptStatus(prevConceptStat, {
      isCorrect,
      isCleanIndependent,
      isAssisted: isFeedbackAssisted,
      nowMs: now,
      priorFeedbackAtMs,
      presentedAtMs,
    });
    nextConceptStatus = transition.status;

    // 3) FSRS-6 human memory model: stability & difficulty updates
    let fsrsRating: FsrsRating = mapBehaviorToFsrsRating(
      isCorrect,
      behavior.state,
      behavior.timeRatio,
      effectiveTelemetry.hintUsed
    );
    if (isFeedbackAssisted && isCorrect && fsrsRating > 2) {
      // Immediate post-explanation or hinted recall is conservative assisted review, never Easy/Good
      fsrsRating = 2;
    }

    let stability: number;
    let fsrsDifficulty: number;
    if (prevConceptStat.attempts === 0) {
      const initial = fsrs6InitialState(fsrsRating);
      stability = initial.stability;
      fsrsDifficulty = initial.difficulty;
    } else {
      const retrievability = conceptRetrievability(prevConceptStat, p.questionNumber, now);
      const prevDifficulty =
        typeof prevConceptStat.fsrsDifficulty === 'number' &&
        Number.isFinite(prevConceptStat.fsrsDifficulty)
          ? prevConceptStat.fsrsDifficulty
          : 5;
      const isSameDay =
        typeof prevConceptStat.lastSeenTimestamp === 'number' &&
        prevConceptStat.lastSeenTimestamp > 0 &&
        now - prevConceptStat.lastSeenTimestamp < 86_400_000;
      const next = fsrs6NextState(
        prevConceptStat.stability,
        prevDifficulty,
        retrievability,
        fsrsRating,
        isSameDay
      );
      stability = next.stability;
      fsrsDifficulty = next.difficulty;
    }

    const nextAvgTimeRatio =
      prevConceptStat.attempts === 0
        ? clamp(behavior.timeRatio, 0, 4)
        : 0.7 * prevConceptStat.avgTimeRatio + 0.3 * clamp(behavior.timeRatio, 0, 4);

    const nextLastFeedbackAtMs = revealsFeedback
      ? Math.max(prevConceptStat.lastFeedbackAtMs ?? 0, now)
      : prevConceptStat.lastFeedbackAtMs;

    updatedConceptStats = {
      ...p.conceptStats,
      [source.conceptId]: {
        conceptId: source.conceptId,
        topic,
        attempts: prevConceptStat.attempts + 1,
        correct: prevConceptStat.correct + (isCorrect ? 1 : 0),
        streak: conceptStreak,
        stability,
        lastSeenAt: p.questionNumber,
        struggleCount:
          prevConceptStat.struggleCount + (behavior.state === 'struggling_engaged' ? 1 : 0),
        avgTimeRatio: nextAvgTimeRatio,
        fsrsDifficulty,
        lastSeenTimestamp: now,
        scoreSum: nextScoreSum,
        informationSum: nextInfoSum,
        independentAttempts: nextIndependentAttempts,
        independentCorrect: nextIndependentCorrect,
        consecutiveFailures: transition.consecutiveFailures,
        separatedSuccessCount: transition.separatedSuccessCount,
        ...(nextLastIndependentAtMs !== undefined
          ? { lastIndependentAtMs: nextLastIndependentAtMs }
          : {}),
        ...(transition.lastIndependentSuccessAtMs !== undefined
          ? { lastIndependentSuccessAtMs: transition.lastIndependentSuccessAtMs }
          : {}),
        ...(transition.lastFailureAtMs !== undefined
          ? { lastFailureAtMs: transition.lastFailureAtMs }
          : {}),
        ...(nextLastFeedbackAtMs !== undefined
          ? { lastFeedbackAtMs: nextLastFeedbackAtMs }
          : {}),
        status: nextConceptStatus,
      },
    };
  }

  // Record solution/feedback exposure separately from valid assessment & FSRS initialization
  const updatedFeedbackExposureAtMs = revealsFeedback
    ? {
        ...(p.feedbackExposureAtMs ?? {}),
        [source.conceptId]: Math.max(p.feedbackExposureAtMs?.[source.conceptId] ?? 0, now),
      }
    : p.feedbackExposureAtMs;

  // --- Question stats / seen ids ---
  const seenQuestionIds =
    isInvalid || p.seenQuestionIds.includes(source.id)
      ? p.seenQuestionIds
      : [...p.seenQuestionIds, source.id];

  const prevQStat = p.questionStats[source.id] ?? {
    attempts: 0,
    correct: 0,
    lastSeenAt: 0,
  };
  let updatedQuestionStats = p.questionStats;
  if (!isInvalid) {
    updatedQuestionStats = {
      ...p.questionStats,
      [source.id]: {
        attempts: prevQStat.attempts + 1,
        correct: prevQStat.correct + (isCorrect ? 1 : 0),
        lastSeenAt: p.questionNumber,
        // v2 Task B: every VALID attempt (correct, wrong, or hinted) starts
        // the identical-item cooldown clock; invalid spam does not.
        lastAttemptAtMs: now,
      } satisfies QuestionHistoryStat,
    };
  } else if (revealsFeedback) {
    // v2 Task B (reviewer fix): the UI renders the full feedback panel —
    // including the explanation — even for invalid rapid submissions, so a
    // spam-revealed item must still start the repeat clock. Otherwise a
    // student could spam-click, see the answer, wait out the 10-minute
    // concept cooldown, and score full weight on a re-presentation. Only the
    // timestamp is written: counters stay at their previous values so the
    // entry never counts as a valid attempt anywhere (accuracy consumers are
    // gated on attempts > 0), and a freshly created entry keeps lastSeenAt = 0
    // so selection recency is untouched. Deferred-feedback exams
    // (revealsFeedback === false) reveal nothing and correctly start no clock.
    updatedQuestionStats = {
      ...p.questionStats,
      [source.id]: {
        attempts: prevQStat.attempts,
        correct: prevQStat.correct,
        lastSeenAt: prevQStat.lastSeenAt,
        lastAttemptAtMs: now,
      } satisfies QuestionHistoryStat,
    };
  }

  // --- Retry queue (invalid spam produces no new failure or recovery evidence) ---
  let updatedRetryQueue = p.retryQueue;
  let retryScheduledIn: number | null = null;

  if (!isInvalid) {
    updatedRetryQueue = p.retryQueue.filter((item) => item.id !== rendered.retryId);
    if (!isCorrect) {
      const unfairMiss =
        behavior.state === 'distracted_away' || behavior.state === 'rushed_guess';
      // Idea #13 ruling (a): unfair misses previously retried after only 1-2
      // steps — floor ALL canonical retries at >= 3 steps. (The legacy enqueue
      // above stays frozen per ruling (d).)
      const delay = Math.max(
        3,
        unfairMiss ? 1 + Math.floor(Math.random() * 2) : randomRetryDelay()
      );
      retryScheduledIn = delay;
      const dueAtQuestion = p.questionNumber + delay;
      const existingIdx = updatedRetryQueue.findIndex(
        (item) => item.conceptId === source.conceptId
      );

      if (existingIdx >= 0) {
        const existing = updatedRetryQueue[existingIdx];
        updatedRetryQueue = updatedRetryQueue.map((item, idx) =>
          idx === existingIdx
            ? {
                ...existing,
                missedQuestionId: source.id,
                dueAtQuestion,
                missedCount: existing.missedCount + 1,
              }
            : item
        );
      } else {
        const retryItem: RetryItem = {
          id: randomId('retry'),
          conceptId: source.conceptId,
          topic,
          missedQuestionId: source.id,
          dueAtQuestion,
          missedCount: 1,
        };
        updatedRetryQueue = [...updatedRetryQueue, retryItem];
      }
    } else {
      updatedRetryQueue = updatedRetryQueue.filter((item) => item.conceptId !== source.conceptId);
    }
  }

  // --- Streaks (invalid rapid clicks and rushed guesses leave streaks untouched) ---
  const currentStreak = isInvalid
    ? p.currentStreak
    : !isCorrect
      ? 0
      : behavior.state === 'rushed_guess'
        ? p.currentStreak
        : p.currentStreak + 1;
  const bestStreak = Math.max(p.bestStreak, currentStreak);

  // --- Answer history (capped at last 500) ---
  const historyEntry = {
    id: randomId('ans'),
    timestamp: now,
    questionNumber: p.questionNumber,
    questionId: source.id,
    conceptId: source.conceptId,
    topic,
    questionText: source.question,
    codeSnippet: source.codeSnippet,
    options: rendered.options,
    selectedIndices: [...selectedIndices],
    correctIndices: [...rendered.correctIndices],
    explanation: source.explanation,
    questionElo: source.elo,
    difficultyTier: predictedTier,
    isCorrect,
    predictedProb,
    prediction: frozenPrediction,
    eloDelta,
    behavior,
    telemetry: effectiveTelemetry,
    deliveryMode: rendered.deliveryMode,
    isValidAttempt: !isInvalid,
  };
  const answerHistory = [...p.answerHistory, historyEntry].slice(-ANSWER_HISTORY_CAP);

  const consecutiveTopicCount =
    p.lastTopic === topic ? p.consecutiveTopicCount + 1 : 1;

  const nextProgress: UserProgress = {
    ...p,
    topicStats: updatedTopicStats,
    seenQuestionIds,
    questionStats: updatedQuestionStats,
    retryQueue: updatedRetryQueue,
    // Invalid rapid submissions do not advance valid-practice spacing or scheduling metadata
    questionNumber: isInvalid ? p.questionNumber : p.questionNumber + 1,
    totalAnswered: isInvalid ? p.totalAnswered : p.totalAnswered + 1,
    totalCorrect: isInvalid ? p.totalCorrect : p.totalCorrect + (isCorrect ? 1 : 0),
    lastTopic: isInvalid ? p.lastTopic : topic,
    consecutiveTopicCount: isInvalid ? p.consecutiveTopicCount : consecutiveTopicCount,
    lastConceptId: isInvalid ? p.lastConceptId : source.conceptId,
    lastQuestionId: isInvalid ? p.lastQuestionId : source.id,
    conceptStats: updatedConceptStats,
    ...(updatedFeedbackExposureAtMs
      ? { feedbackExposureAtMs: updatedFeedbackExposureAtMs }
      : {}),
    answerHistory,
    ...(p.engineStateVersion !== undefined ? { engineStateVersion: p.engineStateVersion } : {}),
    currentStreak,
    bestStreak,
    personalSpeedTau: nextPersonalSpeedTau,
  };

  const isMeaningfulStatusUpgrade =
    !isInvalid &&
    isCorrect &&
    behavior.state !== 'rushed_guess' &&
    (((prevConceptStatus === 'needs_review' || prevConceptStatus === 'priority_review') &&
      (nextConceptStatus === 'recovered_assisted' || nextConceptStatus === 'recovered')) ||
      (prevConceptStatus === 'recovered_assisted' && nextConceptStatus === 'recovered') ||
      ((prevConceptStatus === 'promising' || prevConceptStatus === 'recovered') &&
        nextConceptStatus === 'retained'));
  const breakthrough = isMeaningfulStatusUpgrade
    ? { previousStatus: prevConceptStatus, newStatus: nextConceptStatus }
    : null;

  return {
    nextProgress,
    feedback: {
      isCorrect,
      previousElo: prevDisplayElo,
      newElo: newEloRounded,
      eloDelta,
      expectedScore: predictedProb,
      retryScheduledIn,
      behavior,
      predictedProb,
      conceptStatus: nextConceptStatus,
      previousConceptStatus: prevConceptStatus,
      difficultyTier: predictedTier,
      breakthrough,
    },
  };
}

// ============================================================================
// Diagnostics
// ============================================================================

export interface TopicDiagnostic {
  topic: string;
  elo: number;
  answered: number;
  accuracy: number;
  /** Bayesian 3PL-IRT EAP ability estimate on the Elo scale. */
  eapElo?: number;
  /** Bayesian 3PL-IRT posterior standard error on the Elo scale. */
  eapSeElo?: number;
}

export interface ConceptDiagnostic {
  conceptId: string;
  topic: string;
  /** Regularized 3PL likelihood-gradient concept residual offset delta_hat (theta units). */
  offset: number;
  /** Accumulated discounted 3PL Fisher information I_j. */
  information: number;
  /** Evidence-based student-facing concept status. */
  status: ConceptStatus;
  /** Status-aware remediation priority in [0, 1] (0 when recovered/retained/unseen). */
  remediationPriority: number;
  /** Lifetime valid practice attempts. */
  attempts: number;
  /** Clean independent assessment attempts. */
  independentAttempts: number;
  /** Lifetime valid accuracy (0..1). */
  accuracy: number;
  /** FSRS-6 wall-clock retrievability (0..1). */
  retrievability: number;
}

export interface EngineCalibrationSummary {
  brier: number;
  logLoss: number;
  accuracy: number;
  samples: number;
  meanPredicted: number;
  meanActual: number;
  bias: number;
  /** Canonical IRT Brier (identical to `brier` in v2) */
  irtBrier: number;
  /** Canonical IRT Log-Loss (identical to `logLoss` in v2) */
  irtLogLoss: number;
  /** Model identifier ('bayesian-3pl-irt-v2') */
  modelKind: 'bayesian-3pl-irt-v2';
}

export interface MasteryDiagnostics {
  weakestTopics: TopicDiagnostic[];
  strongestTopics: TopicDiagnostic[];
  weakestConcepts: ConceptDiagnostic[];
  strongestConcepts: ConceptDiagnostic[];
  /** Headline readiness (0..100): blueprint-standardized expected exam correctness (includes guessing floors). */
  readiness: number;
  /** False when evidence is insufficient — UI should show "—" / "Insufficient evidence" instead of `readiness`. */
  readinessAvailable: boolean;
  /** Chance-adjusted knowledge index (0..100), separately labeled; never presented as expected correctness. */
  knowledgeIndex: number;
  /** Full Step 4 blueprint-stratified exam predictive distribution (today). */
  examPrediction: ExamReadinessPrediction;
  behaviorBreakdown: Record<BehavioralState, number>;
  calibration: EngineCalibrationSummary;
  /** Rolling-history IRT Brier over eligible v2 forecasts (up to last 500 entries) */
  irtBrier: number;
  /** Rolling-history IRT log-loss over eligible v2 forecasts (up to last 500 entries) */
  irtLogLoss: number;
  /** Version of the human memory model driving spaced repetition */
  fsrsVersion: 'FSRS-6';
}

function summarizeHistoryCalibration(progress: UserProgress): EngineCalibrationSummary {
  // Single shared v2 calibration eligibility policy (rolling history, capped at 500)
  const eligible = progress.answerHistory.filter(isCalibrationEligible);

  const n = eligible.length;
  if (n === 0) {
    return {
      brier: 0,
      logLoss: 0,
      accuracy: 0,
      samples: 0,
      meanPredicted: 0,
      meanActual: 0,
      bias: 0,
      irtBrier: 0,
      irtLogLoss: 0,
      modelKind: 'bayesian-3pl-irt-v2',
    };
  }

  let sumBrier = 0;
  let sumLL = 0;
  let sumPred = 0;
  let sumY = 0;
  let correctPred = 0;

  for (const h of eligible) {
    const p = h.prediction!.predictedProb;
    const safeP = clamp(p, 1e-12, 1 - 1e-12);
    const y = h.isCorrect ? 1 : 0;
    sumBrier += (p - y) * (p - y);
    sumLL += -(h.isCorrect ? Math.log(safeP) : Math.log1p(-safeP));
    sumPred += p;
    sumY += y;
    if ((p >= 0.5) === h.isCorrect) correctPred++;
  }

  const brier = sumBrier / n;
  const logLoss = sumLL / n;
  const meanPredicted = sumPred / n;
  const meanActual = sumY / n;

  return {
    brier,
    logLoss,
    accuracy: correctPred / n,
    samples: n,
    meanPredicted,
    meanActual,
    bias: meanPredicted - meanActual,
    irtBrier: brier,
    irtLogLoss: logLoss,
    modelKind: 'bayesian-3pl-irt-v2',
  };
}

export function computeMasteryDiagnostics(
  pool: PoolQuestion[],
  progress: UserProgress,
  examOptions?: ExamReadinessOptions
): MasteryDiagnostics {
  const p = ensureProgressShape(progress);
  const topics = extractTopics(pool);

  const topicDiags: TopicDiagnostic[] = topics.map((topic) => {
    const stat = p.topicStats[topic];
    const answered = stat?.answered ?? 0;
    const correct = stat?.correct ?? 0;
    const eapSummary = isValidLogPosterior(stat?.eapLogPost)
      ? summarizeEapPosterior(stat.eapLogPost)
      : null;
    return {
      topic,
      elo: stat?.elo ?? INITIAL_TOPIC_ELO,
      answered,
      accuracy: answered > 0 ? correct / answered : 0,
      eapElo: eapSummary?.elo,
      eapSeElo: eapSummary?.eloSe,
    };
  });

  const seenConceptIds = new Set<string>();
  const conceptDiags: ConceptDiagnostic[] = [];
  for (const q of pool) {
    if (seenConceptIds.has(q.conceptId)) continue;
    seenConceptIds.add(q.conceptId);
    const stat = p.conceptStats[q.conceptId];
    const attempts = stat?.attempts ?? 0;
    const status = getConceptStatus(stat);
    const offset =
      stat &&
      typeof stat.scoreSum === 'number' &&
      typeof stat.informationSum === 'number'
        ? computeConceptOffset(stat.scoreSum, stat.informationSum)
        : 0;
    const information =
      stat && typeof stat.informationSum === 'number' && Number.isFinite(stat.informationSum)
        ? Math.max(0, stat.informationSum)
        : 0;
    conceptDiags.push({
      conceptId: q.conceptId,
      topic: q.topic,
      offset,
      information,
      status,
      remediationPriority: computeConceptRemediationPriority(stat),
      attempts,
      independentAttempts: Math.max(0, stat?.independentAttempts ?? 0),
      accuracy: attempts > 0 ? (stat?.correct ?? 0) / attempts : 0,
      retrievability: conceptRetrievability(stat, p.questionNumber),
    });
  }

  const byEloAsc = (a: { elo: number }, b: { elo: number }) => a.elo - b.elo;
  const weakestTopics = [...topicDiags].sort(byEloAsc);
  const strongestTopics = [...topicDiags].sort((a, b) => b.elo - a.elo);
  const weakestConcepts = [...conceptDiags].sort((a, b) => {
    if (b.remediationPriority !== a.remediationPriority) {
      return b.remediationPriority - a.remediationPriority;
    }
    if (a.offset !== b.offset) return a.offset - b.offset;
    return a.retrievability - b.retrievability;
  });
  const strongestConcepts = [...conceptDiags].sort((a, b) => {
    const rankDiff =
      CONCEPT_STATUS_STRENGTH_RANK[b.status] - CONCEPT_STATUS_STRENGTH_RANK[a.status];
    if (rankDiff !== 0) return rankDiff;
    if (b.offset !== a.offset) return b.offset - a.offset;
    return b.retrievability - a.retrievability;
  });

  // Readiness: blueprint-standardized expected exam correctness from the exact
  // topic-stratified posterior predictive PMF (no ad-hoc Elo rescaling, no predictor accuracy).
  const examPrediction = computeExamReadinessPrediction(pool, p, 0, examOptions);
  const calibration = summarizeHistoryCalibration(p);
  const readiness = examPrediction.estimatedScorePct;
  const readinessAvailable = examPrediction.evidenceQuality !== 'insufficient';
  const knowledgeIndex = examPrediction.knowledgeIndexPct;

  const behaviorBreakdown: Record<BehavioralState, number> = {
    mastered_fluent: 0,
    slow_deliberate: 0,
    struggling_engaged: 0,
    hesitant_uncertain: 0,
    distracted_away: 0,
    rushed_guess: 0,
  };
  for (const entry of p.answerHistory) {
    behaviorBreakdown[entry.behavior.state] += 1;
  }

  return {
    weakestTopics,
    strongestTopics,
    weakestConcepts,
    strongestConcepts,
    readiness,
    readinessAvailable,
    knowledgeIndex,
    examPrediction,
    behaviorBreakdown,
    calibration,
    irtBrier: calibration.irtBrier,
    irtLogLoss: calibration.irtLogLoss,
    fsrsVersion: 'FSRS-6',
  };
}

/**
 * Per-topic chapter overview for the Course Map view, driven by real FSRS-5
 * retrievability, concept mastery, and Topic Elo.
 */
export function computeChapterOverviews(
  pool: PoolQuestion[],
  progress: UserProgress
): ChapterOverview[] {
  const p = ensureProgressShape(progress);
  const topics = extractTopics(pool);
  const seenSet = new Set(p.seenQuestionIds);

  return topics.map((topic) => {
    const topicQuestions = pool.filter((q) => q.topic === topic);
    const seenQuestions = topicQuestions.filter((q) => seenSet.has(q.id)).length;

    const conceptIds = [...new Set(topicQuestions.map((q) => q.conceptId))];
    let seenConcepts = 0;
    let masteredConcepts = 0;
    let retainedConcepts = 0;
    let reviewConcepts = 0;
    let retrievabilitySum = 0;
    let minRetrievability = 1;
    let dueConceptCount = 0;

    for (const cid of conceptIds) {
      const stat = p.conceptStats[cid];
      if (!stat || stat.attempts === 0) continue;
      seenConcepts += 1;
      const r = conceptRetrievability(stat, p.questionNumber);
      retrievabilitySum += r;
      if (r < minRetrievability) minRetrievability = r;
      if (r < 0.75) dueConceptCount += 1;
      const status = getConceptStatus(stat);
      if (status === 'needs_review' || status === 'priority_review') {
        reviewConcepts += 1;
      }
      if (status === 'retained' && r >= 0.65) {
        retainedConcepts += 1;
        masteredConcepts += 1;
      } else if ((status === 'recovered' || status === 'promising') && r >= 0.65) {
        masteredConcepts += 1;
      }
    }

    const topicStat = p.topicStats[topic];
    const elo = Math.round(topicStat?.elo ?? INITIAL_TOPIC_ELO);
    const masteryPct = Math.round(clamp(((elo - 850) / 650) * 100, 0, 100));
    const avgRetrievability = seenConcepts > 0 ? retrievabilitySum / seenConcepts : 1;
    const coverage = conceptIds.length > 0 ? seenConcepts / conceptIds.length : 0;

    let tier: ChapterOverview['tier'] = 'new';
    if (seenConcepts === 0) {
      tier = 'new';
    } else if (
      conceptIds.length > 0 &&
      retainedConcepts / conceptIds.length >= 0.75 &&
      masteryPct >= 75 &&
      minRetrievability >= 0.7 &&
      reviewConcepts === 0
    ) {
      tier = 'mastered';
    } else if (coverage >= 0.5 && masteryPct >= 55 && avgRetrievability >= 0.65) {
      tier = 'ready';
    } else {
      tier = 'learning';
    }

    return {
      topic,
      totalQuestions: topicQuestions.length,
      seenQuestions,
      totalConcepts: conceptIds.length,
      seenConcepts,
      masteredConcepts,
      retainedConcepts,
      reviewConcepts,
      elo,
      masteryPct,
      avgRetrievability,
      minRetrievability: seenConcepts > 0 ? minRetrievability : 1,
      needsStabilization: seenConcepts > 0 && dueConceptCount > 0,
      dueConceptCount,
      tier,
    };
  });
}

/**
 * Selects the next question for bounded study sessions (Sprint 10, Code Blitz,
 * or Partiel Blanc /20) while reusing the underlying FSRS-5 / neural engine
 * and avoiding repeating questions already asked in the current session.
 */
export function selectBoundedSessionQuestion(
  pool: PoolQuestion[],
  progress: UserProgress,
  mode: StudySessionMode,
  askedIds: string[],
  focusTopic: string | null = null
): RenderedQuestion | null {
  if (pool.length === 0) return null;
  if (mode === 'free') {
    return selectNextQuestion(pool, progress, focusTopic, progress.difficultyMode);
  }

  const askedSet = new Set(askedIds);
  let candidates = pool.filter((q) => !askedSet.has(q.id));
  if (candidates.length === 0) candidates = pool;

  if (mode === 'code_blitz') {
    const codeOnly = candidates.filter((q) => q.codeSnippet && q.codeSnippet.trim().length > 0);
    const poolSlice =
      codeOnly.length > 0
        ? codeOnly
        : candidates.filter((q) => q.elo >= 1200).length > 0
          ? candidates.filter((q) => q.elo >= 1200)
          : candidates;
    return selectNextQuestion(poolSlice, progress, focusTopic, 'hard');
  }

  if (mode === 'exam_sim') {
    // Stratify across all topics, then pick the item with maximum Chang & Ying
    // (1996) Kullback-Leibler Information over the topic's 3PL-IRT EAP posterior.
    const p = ensureProgressShape(progress);
    const seenSet = new Set(p.seenQuestionIds);
    const askedConcepts = new Set<string>();
    for (const q of pool) {
      if (askedSet.has(q.id)) {
        askedConcepts.add(q.conceptId);
      }
    }
    const freshConceptCandidates = candidates.filter((q) => !askedConcepts.has(q.conceptId));
    let examCandidates =
      freshConceptCandidates.length > 0 ? freshConceptCandidates : candidates;

    // Capture one consistent timestamp for this pass (feedback-exposure filter
    // below + MI ranking further down).
    const selectionTimeMs = Date.now();

    // Idea #13 ruling (e): exam_sim's MI ranking ignores feedback exposure —
    // a concept whose explanation was seen within the last 12h must not be
    // re-served here while alternatives exist. Concepts with recent feedback
    // are excluded from candidates; if NOTHING would remain, the unfiltered
    // set is kept (never deliver zero questions for a diagnostic).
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
      const withoutRecent = examCandidates.filter(
        (q) => !recentlyExplained.has(q.conceptId)
      );
      if (withoutRecent.length > 0) examCandidates = withoutRecent;
    }

    const topics = extractTopics(examCandidates);
    const askedByTopic = new Map<string, number>();
    for (const q of pool) {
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
      focusTopic && topics.includes(focusTopic)
        ? focusTopic
        : underRepresented[Math.floor(Math.random() * underRepresented.length)] ?? null;

    const topicPool = targetTopic
      ? examCandidates.filter((q) => q.topic === targetTopic)
      : examCandidates;
    const activeSlice = topicPool.length > 0 ? topicPool : examCandidates;
    const topicStat = targetTopic ? p.topicStats[targetTopic] : undefined;
    const topicProbs = logPostToProbs(getTopicPosteriorAt(topicStat, selectionTimeMs));

    const scoredSlice = activeSlice.map((q) => {
      const curve = getItemCurve(q.elo, q.isMultiSelect);
      const { mutualInformation } = evaluateItemCurve(topicProbs, curve);
      return {
        q,
        mi: mutualInformation,
        seen: seenSet.has(q.id),
      };
    });
    let bestMi = -Infinity;
    for (const entry of scoredSlice) {
      if (entry.mi > bestMi) bestMi = entry.mi;
    }
    // Prefer unseen items only when they retain >= 90% of peak Mutual Information
    const nearOptimal = scoredSlice.filter((e) => e.mi >= 0.9 * bestMi);
    const unseenNearOptimal = nearOptimal.filter((e) => !e.seen);
    const pickPool = unseenNearOptimal.length > 0 ? unseenNearOptimal : nearOptimal;
    pickPool.sort((a, b) => b.mi - a.mi);
    const bestQuestion = pickPool[0]?.q ?? activeSlice[0];

    const candidate = scoreCandidate(
      bestQuestion,
      p,
      seenSet,
      DIFFICULTY_TARGET_PROB.adaptive,
      'adaptive',
      topicProbs,
      selectionTimeMs
    );
    const rendered = shuffleQuestionForRender(bestQuestion, 'adaptive', null);
    return attachPredictionMetadata(
      rendered,
      candidate,
      'calibration_probe',
      'Selected via posterior Mutual Information for exam diagnostics.',
      selectionTimeMs
    );
  }

  // 'sprint': highest-ROI adaptive draw from remaining session questions
  return selectNextQuestion(candidates, progress, focusTopic, progress.difficultyMode);
}

// ============================================================================
// ELO Drill v2 Step 5 (Batch 1): Fixed-Form Mock Exam builders — engine only.
//
// No UI wiring yet (B4/B5): `exam_sim` still streams questions through
// selectBoundedSessionQuestion until App wiring lands. These builders freeze
// the complete form BEFORE Q1 starts:
//   - topic quotas come from allocateExamQuotas, reused UNCHANGED (Step 4);
//   - the 25/50/25 difficulty blueprint comes from EXAM_DIFFICULTY_BLUEPRINT
//     via the SAME computeExamBandWeights the forecast PMF uses, so the form
//     and the readinessSnapshot can never drift apart;
//   - the readinessSnapshot is computed with the form's EXACT quotas;
//   - building NEVER mutates progress (selection != attempt: no
//     lastAttemptAtMs / seenQuestionIds / conceptStats writes — B2 owns
//     submission & solution timestamps).
// Conflict priority (Astra strict order): (1) no repeated concept,
// (2) target length, (3) topic distribution, (4) difficulty distribution,
// (5) unseen preference, (6) random tie-break (injectable rng).
// ============================================================================

export interface BuildMockExamFormOptions {
  /** Target form length (default EXAM_PREDICTION.DEFAULT_EXAM_LENGTH = 20). */
  targetN?: number;
  /** Wall-clock ms for form creation and frozen predictions (default Date.now()). */
  nowMs?: number;
  /** Injectable uniform [0,1) source for shuffles & tie-breaks (default Math.random). */
  rng?: () => number;
  /** Deterministic rotation offset forwarded to allocateExamQuotas remainder ties. */
  tieBreakOffset?: number;
}

/** Frozen, complete mock-exam form: ordered questions + pre-exam readiness forecast. */
export interface MockExamForm {
  readonly id: string;
  /** Frozen ordered questions (at most one per distinct concept). */
  readonly questions: readonly RenderedQuestion[];
  /** Pre-exam forecast sharing the form's EXACT topic quotas. */
  readonly readinessSnapshot: ExamReadinessPrediction;
  /** Integer per-topic quotas used identically by the form and the snapshot. */
  readonly topicQuotas: Readonly<Record<string, number>>;
  readonly targetN: number;
  readonly actualN: number;
  /** True when distinct-concept capacity forced a shortened form (< targetN). */
  readonly isShortened: boolean;
  readonly createdAtMs: number;
}

/**
 * Immutable per-answer record for a submitted exam item. Canonical (source)
 * option order is preserved via `optionOrder` so review UI can render the
 * exact on-screen order and 4-state multi-select styling without re-shuffling.
 */
export interface ExamAnswerSnapshot {
  readonly questionId: string;
  readonly conceptId: string;
  readonly topic: string;
  readonly questionText: string;
  readonly codeSnippet: string | null;
  /** Rendered on-screen option position -> canonical source option index. */
  readonly optionOrder: readonly number[];
  /** Option texts exactly as rendered on screen (display order). */
  readonly displayedOptions: readonly string[];
  /** Student selections in CANONICAL source order (deduped, ascending). */
  readonly selectedCanonicalIndices: readonly number[];
  /** Correct answers in CANONICAL source order (ascending). */
  readonly correctCanonicalIndices: readonly number[];
  /** Overall explanation (canonical source text). */
  readonly explanation: string;
  /** Per-option explanations in CANONICAL source order (null when absent). */
  readonly optionExplanations: readonly string[] | null;
  readonly activeTimeMs: number;
  /**
   * Actual on-screen presentation time (ms), REQUIRED (reviewer fix, B2
   * objection #3): `activeTimeMs` excludes idle time, so a submission time
   * minus active time cannot recover it — a guessed presentation time would
   * silently weaken the identical-item repeat and feedback cooldowns.
   * Must be finite, positive, and never later than `answeredAtMs`.
   */
  readonly presentedAtMs: number;
  readonly isCorrect: boolean;
  readonly answeredAtMs: number;
  /** Frozen pre-answer prediction captured at form build (never recomputed). */
  readonly prediction?: PredictionSnapshot;
}

const EXAM_FORM_TIERS: readonly DifficultyTier[] = ['easy', 'medium', 'hard'];

/**
 * Largest-remainder integerization of the FORM-WIDE fractional band
 * expectation (sum of quota x blueprint weights over topics) into exact
 * per-band targets, capped by each band's distinct-concept capacity and
 * redistributing the remainder in blueprint order (ties: easy, medium, hard).
 * Reviewer fix (B1 objection #1): integerizing each topic separately makes
 * the same rounding error accumulate across the form, so targets are computed
 * once for the whole exam instead.
 */
function examGlobalBandTargets(
  expected: Readonly<Record<DifficultyTier, number>>,
  bandCapacity: Readonly<Record<DifficultyTier, number>>,
  total: number
): Record<DifficultyTier, number> {
  const targets: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  const fracs: Array<{ tier: DifficultyTier; frac: number; order: number }> = [];
  let assigned = 0;
  EXAM_FORM_TIERS.forEach((tier, order) => {
    const exact = expected[tier] ?? 0;
    const cap = Math.max(0, Math.floor(bandCapacity[tier] ?? 0));
    const floored = Math.max(0, Math.min(cap, Math.floor(exact + 1e-9)));
    targets[tier] = floored;
    assigned += floored;
    fracs.push({ tier, frac: exact - Math.floor(exact), order });
  });
  fracs.sort((a, b) => b.frac - a.frac || a.order - b.order);
  for (const { tier } of fracs) {
    if (assigned >= total) break;
    const cap = Math.max(0, Math.floor(bandCapacity[tier] ?? 0));
    if (targets[tier] < cap) {
      targets[tier] += 1;
      assigned += 1;
    }
  }
  return targets;
}

/**
 * Builds the frozen mock-exam form for `exam_sim` (engine-side, Batch 1).
 *
 * Selection contract:
 * - Topic quotas: allocateExamQuotas unchanged (capacity-constrained
 *   largest-remainder; at most one item per distinct concept per topic).
 * - Fill order: least-spare-capacity topics first (slack = concept capacity -
 *   quota; ties broken by rng), so the form list is grouped by fill order.
 * - Difficulty bands: the form-wide fractional expectation (topic quota x
 *   computeExamBandWeights — the SAME weights the forecast PMF uses) is
 *   integerized once for the whole form; a shared carry allocates every slot
 *   to its largest-carry band (rng breaks ties), so per-topic rounding can
 *   never break the 25/50/25 blueprint. Same-topic swaps correct residual
 *   misses when the greedy carry cannot reach the targets. Concept tie-break
 *   prefers unseen concepts, then rng; one twin per concept, preferring an
 *   unseen twin of the chosen band, then rng.
 * - Each pick is rendered through shuffleQuestionForRender (optionOrder +
 *   injectable rng) and gets its PredictionSnapshot frozen AT FORM BUILD.
 * - readinessSnapshot = computeExamReadinessPrediction with the identical
 *   quotas, so form and forecast cannot drift.
 * - Pure with respect to `progress`: never writes lastAttemptAtMs,
 *   seenQuestionIds, conceptStats or any other engine state.
 */
export function buildMockExamForm(
  pool: PoolQuestion[],
  progress: UserProgress,
  options?: BuildMockExamFormOptions
): MockExamForm | null {
  if (!Array.isArray(pool) || pool.length === 0) return null;
  const rng = typeof options?.rng === 'function' ? options.rng : Math.random;
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : Date.now();
  const targetN = Math.max(
    1,
    Math.floor(
      typeof options?.targetN === 'number' && Number.isFinite(options.targetN)
        ? options.targetN
        : EXAM_PREDICTION.DEFAULT_EXAM_LENGTH
    )
  );

  // Normalize legacy shapes defensively (ensureProgressShape never mutates input).
  const p = ensureProgressShape(progress);

  // Group pool by topic -> distinct conceptId -> twins (preserving pool order).
  const topics: string[] = [];
  const topicConceptMap = new Map<string, Map<string, PoolQuestion[]>>();
  for (const q of pool) {
    let conceptMap = topicConceptMap.get(q.topic);
    if (!conceptMap) {
      conceptMap = new Map<string, PoolQuestion[]>();
      topicConceptMap.set(q.topic, conceptMap);
      topics.push(q.topic);
    }
    let twins = conceptMap.get(q.conceptId);
    if (!twins) {
      twins = [];
      conceptMap.set(q.conceptId, twins);
    }
    twins.push(q);
  }
  const conceptCounts: Record<string, number> = {};
  for (const t of topics) {
    conceptCounts[t] = topicConceptMap.get(t)!.size;
  }

  // Topic quotas — Step 4 apportionment reused unchanged (never twin counts).
  const alloc = allocateExamQuotas(topics, conceptCounts, targetN, {
    tieBreakOffset: options?.tieBreakOffset,
  });
  if (alloc.actualN <= 0) return null;
  const topicQuotas = alloc.quotas;

  const seenSet = new Set(p.seenQuestionIds);
  const isConceptSeen = (cid: string, twins: PoolQuestion[]): boolean => {
    const cs = p.conceptStats[cid];
    if (cs && typeof cs.attempts === 'number' && cs.attempts > 0) return true;
    return twins.some((q) => seenSet.has(q.id));
  };

  // Least-spare-capacity topics first; rng breaks slack ties deterministically.
  const fillOrder = topics
    .filter((t) => (topicQuotas[t] ?? 0) > 0)
    .map((t) => ({
      topic: t,
      slack: (conceptCounts[t] ?? 0) - (topicQuotas[t] ?? 0),
      key: rng(),
    }))
    .sort((a, b) => a.slack - b.slack || a.key - b.key)
    .map((entry) => entry.topic);

  // Per-topic band structure: a concept belongs to a band when ANY of its
  // twins sits in that band (same counting as the forecast PMF). Band weights
  // come from the SAME computeExamBandWeights (EXAM_DIFFICULTY_BLUEPRINT) the
  // forecast uses, so the form and the readinessSnapshot describe one exam.
  const topicBands = new Map<string, Record<DifficultyTier, string[]>>();
  const topicWeights = new Map<string, Record<DifficultyTier, number>>();
  const bandCapacity: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  const expected: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  for (const topic of fillOrder) {
    const quota = topicQuotas[topic] ?? 0;
    const conceptMap = topicConceptMap.get(topic)!;
    const bandConcepts: Record<DifficultyTier, string[]> = { easy: [], medium: [], hard: [] };
    for (const [cid, twins] of conceptMap) {
      const tiers = new Set<DifficultyTier>();
      for (const q of twins) tiers.add(getDifficultyTier(q.elo));
      for (const tier of tiers) bandConcepts[tier].push(cid);
    }
    topicBands.set(topic, bandConcepts);
    const weights = computeExamBandWeights(
      {
        easy: bandConcepts.easy.length,
        medium: bandConcepts.medium.length,
        hard: bandConcepts.hard.length,
      },
      Math.max(1, quota)
    );
    topicWeights.set(topic, weights);
    for (const tier of EXAM_FORM_TIERS) {
      bandCapacity[tier] += bandConcepts[tier].length;
      expected[tier] += quota * weights[tier];
    }
  }

  // Reviewer fix (B1 objection #1): integerizing each topic's quota separately
  // accumulates the same rounding error across the form (e.g. 20 topics x
  // quota 1 would collapse to 0/20/0 instead of 5/10/5), while the forecast
  // PMF works with fractional weights. Carry the rounding error form-wide
  // instead: every topic adds quota x blueprint band shares to a shared carry,
  // and each slot takes the largest-carry band (rng breaks ties). Band
  // availability is recomputed after every pick because a concept with twins
  // in two tiers uses up capacity in both.
  const targets = examGlobalBandTargets(expected, bandCapacity, alloc.actualN);
  const carry: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  const topicPicked = new Map<string, Set<string>>();
  const picks: PoolQuestion[] = [];
  for (const topic of fillOrder) {
    const quota = topicQuotas[topic] ?? 0;
    if (quota <= 0) continue;
    const conceptMap = topicConceptMap.get(topic)!;
    const bandConcepts = topicBands.get(topic)!;
    const picked = new Set<string>();
    topicPicked.set(topic, picked);
    const weights = topicWeights.get(topic)!;
    for (const tier of EXAM_FORM_TIERS) carry[tier] += quota * weights[tier];

    for (let slot = 0; slot < quota; slot++) {
      // (4) difficulty distribution: largest carry among bands that still have
      // unpicked concepts.
      const available = EXAM_FORM_TIERS.filter((tier) =>
        bandConcepts[tier].some((cid) => !picked.has(cid))
      );
      if (available.length === 0) break; // quota <= capacity guarantees this is unreachable
      let bestCarry = -Infinity;
      for (const tier of available) bestCarry = Math.max(bestCarry, carry[tier] ?? 0);
      const tied = available.filter((tier) => (carry[tier] ?? 0) >= bestCarry - 1e-9);
      const band = tied.length === 1 ? tied[0] : tied[Math.floor(rng() * tied.length)] ?? tied[0];
      carry[band] -= 1;

      // (5) unseen preference, (6) rng tie-break among candidate concepts.
      const candidates = bandConcepts[band].filter((cid) => !picked.has(cid));
      const unseen = candidates.filter((cid) => !isConceptSeen(cid, conceptMap.get(cid)!));
      const pickFrom = unseen.length > 0 ? unseen : candidates;
      const cid = pickFrom[Math.floor(rng() * pickFrom.length)] ?? pickFrom[0];
      picked.add(cid);

      // (1) no repeated concept: exactly one twin per concept — prefer an
      // unseen twin of the chosen band, then rng.
      const twins = conceptMap.get(cid)!;
      const tierTwins = twins.filter((q) => getDifficultyTier(q.elo) === band);
      const twinCandidates = tierTwins.length > 0 ? tierTwins : twins;
      const unseenTwins = twinCandidates.filter((q) => !seenSet.has(q.id));
      const twinPool = unseenTwins.length > 0 ? unseenTwins : twinCandidates;
      picks.push(twinPool[Math.floor(rng() * twinPool.length)] ?? twinPool[0]);
    }
  }

  // Reviewer fix (B1 objection #1, fallback): when the greedy carry misses the
  // integer blueprint targets (cross-tier twins, skewed capacity), correct via
  // SAME-TOPIC swaps — replace an over-represented band's pick with an unused
  // concept from the same topic's under-represented band. Per-topic quotas and
  // concept uniqueness stay intact; when no same-topic partner exists the
  // greedy composition stands (the quota is still fully filled).
  const counts: Record<DifficultyTier, number> = { easy: 0, medium: 0, hard: 0 };
  for (const q of picks) counts[getDifficultyTier(q.elo)] += 1;
  for (const over of EXAM_FORM_TIERS) {
    while (counts[over] > (targets[over] ?? 0)) {
      const under = EXAM_FORM_TIERS.find((tier) => counts[tier] < (targets[tier] ?? 0));
      if (!under) break;
      let swapped = false;
      for (let i = 0; i < picks.length && !swapped; i++) {
        const q = picks[i];
        if (getDifficultyTier(q.elo) !== over) continue;
        const conceptMap = topicConceptMap.get(q.topic)!;
        const picked = topicPicked.get(q.topic)!;
        const candidates = [...conceptMap.entries()].filter(
          ([cid, twins]) =>
            !picked.has(cid) && twins.some((t2) => getDifficultyTier(t2.elo) === under)
        );
        if (candidates.length === 0) continue;
        const [cid, twins] = candidates[Math.floor(rng() * candidates.length)] ?? candidates[0];
        const underTwins = twins.filter((t2) => getDifficultyTier(t2.elo) === under);
        const basePool = underTwins.length > 0 ? underTwins : twins;
        const unseenSwap = basePool.filter((t2) => !seenSet.has(t2.id));
        const finalPool = unseenSwap.length > 0 ? unseenSwap : basePool;
        picks[i] = finalPool[Math.floor(rng() * finalPool.length)] ?? finalPool[0];
        picked.delete(q.conceptId);
        picked.add(cid);
        counts[over] -= 1;
        counts[under] += 1;
        swapped = true;
      }
      if (!swapped) break; // no same-topic partner exists; accept the composition
    }
  }

  // Render every frozen pick (injectable rng) and attach its pre-answer
  // prediction snapshot AT FORM BUILD TIME (never recomputed at submit).
  const topicStats = p.topicStats;
  const topicProbsMap = new Map<string, Float64Array>();
  for (const t of fillOrder) {
    topicProbsMap.set(t, logPostToProbs(getTopicPosteriorAt(topicStats[t], nowMs)));
  }
  const questions: RenderedQuestion[] = picks.map((q) => {
    const rendered = shuffleQuestionForRender(q, 'adaptive', null, rng);
    const topicProbs = topicProbsMap.get(q.topic);
    if (!topicProbs) return rendered;
    const candidate = scoreCandidate(
      q,
      p,
      seenSet,
      DIFFICULTY_TARGET_PROB.adaptive,
      'adaptive',
      topicProbs,
      nowMs
    );
    return attachPredictionMetadata(
      rendered,
      candidate,
      'calibration_probe',
      'Frozen mock-exam form item — prediction captured at form build.',
      nowMs
    );
  });

  // Readiness forecast with the IDENTICAL quotas (form + snapshot share them).
  const readinessSnapshot = computeExamReadinessPrediction(pool, progress, 0, {
    targetN,
    quotas: topicQuotas,
    nowMs,
  });

  return {
    id: randomId('exam'),
    questions,
    readinessSnapshot,
    topicQuotas,
    targetN: alloc.targetN,
    actualN: alloc.actualN,
    isShortened: alloc.isShortened,
    createdAtMs: nowMs,
  };
}

/**
 * Strict permutation validation for `optionOrder` (reviewer fix, B1 objection
 * #2): a missing or corrupted permutation would silently store WRONG canonical
 * answers, so throw instead of guessing with an identity fallback. Valid
 * means an array holding every source option index exactly once.
 */
function requireCanonicalOptionOrder(rendered: RenderedQuestion): readonly number[] {
  const n = rendered.source.options.length;
  const order = rendered.optionOrder;
  const invalid = (reason: string): Error =>
    new Error(
      `buildExamAnswerSnapshot: invalid optionOrder on question ${rendered.source.id} (${reason}); refusing to guess canonical indices.`
    );
  if (!Array.isArray(order)) throw invalid('missing');
  if (order.length !== n) throw invalid(`expected ${n} entries, got ${order.length}`);
  const seen = new Set<number>();
  for (const idx of order) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= n) {
      throw invalid(`out-of-range index ${String(idx)}`);
    }
    if (seen.has(idx)) throw invalid(`duplicate index ${idx}`);
    seen.add(idx);
  }
  return order;
}

/**
 * Records the immutable ExamAnswerSnapshot for one submitted exam item.
 * Selections arrive in RENDERED (on-screen) positions and are mapped back to
 * canonical source indices through `optionOrder`, which MUST be a valid
 * permutation of the source option indices (throws otherwise — no silent
 * identity fallback). Grading is exact-match on the canonical sets, so
 * multi-select partial credit never counts as correct.
 *
 * `presentedAtMs` (the actual on-screen presentation time) is REQUIRED
 * (reviewer fix, B2 objection #3) — `answeredAtMs - activeTimeMs` cannot
 * recover it because active time excludes idle time; guessing would weaken
 * the identical-item repeat weight and feedback cooldowns downstream. Throws
 * when missing or later than `answeredAtMs`.
 */
export function buildExamAnswerSnapshot(
  rendered: RenderedQuestion,
  selectedRenderedIndices: readonly number[],
  activeTimeMs: number,
  answeredAtMs?: number,
  presentedAtMs?: number
): ExamAnswerSnapshot {
  const source = rendered.source;
  const order = requireCanonicalOptionOrder(rendered);

  const selectedCanonical = Array.from(
    new Set(
      (selectedRenderedIndices ?? [])
        .filter((i) => Number.isInteger(i) && i >= 0 && i < order.length)
        .map((i) => order[i])
    )
  ).sort((a, b) => a - b);
  const correctCanonical = Array.from(new Set(source.correctIndices)).sort((a, b) => a - b);

  const effectiveAnsweredAtMs =
    typeof answeredAtMs === 'number' && Number.isFinite(answeredAtMs) && answeredAtMs > 0
      ? answeredAtMs
      : Date.now();
  // Reviewer fix (B2 objection #3): the actual on-screen presentation time is
  // REQUIRED — throw rather than guess it from activeTimeMs (which excludes
  // idle time and would weaken the cooldown windows downstream).
  if (
    typeof presentedAtMs !== 'number' ||
    !Number.isFinite(presentedAtMs) ||
    presentedAtMs <= 0
  ) {
    throw new Error(
      `buildExamAnswerSnapshot: presentedAtMs is required for question ${source.id} (got ${String(presentedAtMs)}).`
    );
  }
  if (presentedAtMs > effectiveAnsweredAtMs) {
    throw new Error(
      `buildExamAnswerSnapshot: presentedAtMs (${presentedAtMs}) is later than answeredAtMs (${effectiveAnsweredAtMs}) for question ${source.id}.`
    );
  }

  const snapshot: ExamAnswerSnapshot = {
    questionId: source.id,
    conceptId: source.conceptId,
    topic: source.topic,
    questionText: source.question,
    codeSnippet: source.codeSnippet,
    optionOrder: [...order],
    displayedOptions: [...rendered.options],
    selectedCanonicalIndices: selectedCanonical,
    correctCanonicalIndices: correctCanonical,
    explanation: source.explanation,
    optionExplanations: source.optionExplanations ? [...source.optionExplanations] : null,
    activeTimeMs:
      typeof activeTimeMs === 'number' && Number.isFinite(activeTimeMs) && activeTimeMs >= 0
        ? activeTimeMs
        : 0,
    isCorrect:
      selectedCanonical.length > 0 && isExactAnswerMatch(selectedCanonical, correctCanonical),
    answeredAtMs: effectiveAnsweredAtMs,
    presentedAtMs,
    ...(rendered.prediction ? { prediction: rendered.prediction } : {}),
  };
  return Object.freeze(snapshot);
}

// ============================================================================
// ELO Drill v2 Step 5 (Batch 2): Exam submission & solution timestamps —
// engine only (no UI wiring; `exam_sim` still streams until B4).
//
// Reviewer rules implemented here (Opus 5.6 B2 ruling + fix round):
//   - answers are applied in SUBMISSION order, each at its OWN timestamp;
//   - an unanswered item creates NO evidence at all ("Finish now" with zero
//     submissions leaves every counter untouched);
//   - idempotency: up to 50 committed form ids are remembered
//     (`UserProgress.committedExamFormIds`) — committing an already-committed
//     form returns the progress object UNCHANGED (identity), so a stale tab
//     can never re-apply an older exam;
//   - the committed form id is written in the SAME progress update as the
//     evidence, so the single persistence write carries both;
//   - foreign/duplicate snapshots and corrupt timestamps THROW before any
//     evidence is applied or the form id stamped (never silently ignored);
//   - snapshots store CANONICAL indices; the commit converts them to DISPLAY
//     positions via the form's rendered `optionOrder` and throws if the
//     engine's grade disagrees with the snapshot's frozen grade;
//   - opening a solution in deferred Exam Review restarts that item's
//     identical-item clock (`lastAttemptAtMs`), never backwards, and records
//     the concept feedback exposure WITHOUT marking the question attempted
//     (no attempts/counters/seenQuestionIds/answerHistory/EAP/FSRS writes) —
//     but only AFTER the exam is committed (throws otherwise, so an early
//     view cannot zero the answer's evidence weight at commit time).
// ============================================================================

export interface ExamCommitResult {
  /** Progress with the exam evidence AND the committed form id(s) (one write). */
  readonly progress: UserProgress;
  /** True when this form was already committed: `progress` is returned unchanged (same object). */
  readonly alreadyCommitted: boolean;
  /** Number of answered snapshots applied (unanswered items create no evidence). */
  readonly appliedCount: number;
}

/**
 * Commits a finished (or "Finish now"-abandoned) mock exam exactly once.
 *
 * Applies every submitted `ExamAnswerSnapshot` through the canonical
 * `applyAnswerToProgress` pipeline in submission order (ascending
 * `answeredAtMs`, stable for equal timestamps), each with
 * `revealsFeedback: false` (deferred review reveals nothing during the exam),
 * `nowMs: answeredAtMs` (own submission timestamp) and the snapshot's
 * recorded `presentedAtMs`. Items without a snapshot are simply absent: no
 * EAP, no FSRS, no seen-mark, no clock.
 *
 * Strict validation happens BEFORE any evidence is applied or the form id is
 * stamped (reviewer fix, B2 objection #1): snapshots for questions outside
 * `form`, duplicate questionIds, optionOrder mismatches against the form's
 * rendered items, out-of-range canonical selections, and invalid
 * presentedAtMs/answeredAtMs all THROW — a wiring bug can never silently
 * stamp the form id while losing the evidence, and the form can still be
 * committed correctly afterwards with valid snapshots.
 */
export function commitMockExamSubmission(
  progress: UserProgress,
  form: MockExamForm,
  snapshots: readonly ExamAnswerSnapshot[]
): ExamCommitResult {
  // Idempotency anchor (reviewer fix, B2 objection #2): remember up to 50
  // committed form ids, so a stale tab can never re-commit an older exam.
  // Return the ORIGINAL object untouched (not a copy).
  if (progress.committedExamFormIds?.includes(form.id)) {
    return { progress, alreadyCommitted: true, appliedCount: 0 };
  }

  const renderedById = new Map(form.questions.map((q) => [q.source.id, q]));

  // --- Strict pre-validation pass: throws BEFORE any application/stamping ---
  const seen = new Set<string>();
  for (const snap of snapshots) {
    const rendered = renderedById.get(snap.questionId);
    if (!rendered) {
      throw new Error(
        `commitMockExamSubmission: snapshot for question ${String(snap.questionId)} does not belong to form ${form.id}; refusing to commit.`
      );
    }
    if (seen.has(snap.questionId)) {
      throw new Error(
        `commitMockExamSubmission: duplicate snapshot for question ${snap.questionId} in form ${form.id}; refusing to commit.`
      );
    }
    seen.add(snap.questionId);
    const renderedOrder = rendered.optionOrder;
    if (
      !Array.isArray(snap.optionOrder) ||
      !Array.isArray(renderedOrder) ||
      snap.optionOrder.length !== renderedOrder.length ||
      snap.optionOrder.some((idx, pos) => idx !== renderedOrder[pos])
    ) {
      throw new Error(
        `commitMockExamSubmission: snapshot optionOrder does not match the form's rendered optionOrder for question ${snap.questionId}; refusing to commit.`
      );
    }
    const n = rendered.source.options.length;
    if (snap.selectedCanonicalIndices.some((i) => !Number.isInteger(i) || i < 0 || i >= n)) {
      throw new Error(
        `commitMockExamSubmission: snapshot selectedCanonicalIndices out of range for question ${snap.questionId}; refusing to commit.`
      );
    }
    if (
      !Number.isFinite(snap.answeredAtMs) ||
      snap.answeredAtMs <= 0 ||
      !Number.isFinite(snap.presentedAtMs) ||
      snap.presentedAtMs <= 0 ||
      snap.presentedAtMs > snap.answeredAtMs
    ) {
      throw new Error(
        `commitMockExamSubmission: invalid presentedAtMs/answeredAtMs on snapshot for question ${snap.questionId}; refusing to commit.`
      );
    }
  }

  // Submission order = ascending answeredAtMs (stable sort keeps UI order for
  // equal timestamps); unanswered items simply have no snapshot.
  const ordered = [...snapshots].sort((a, b) => a.answeredAtMs - b.answeredAtMs);

  let next = ensureProgressShape(progress);
  for (const snap of ordered) {
    const rendered = renderedById.get(snap.questionId)!;
    const order = rendered.optionOrder!;
    // Index-space conversion (reviewer confirmation): snapshots store CANONICAL
    // indices while applyAnswerToProgress grades DISPLAY positions against
    // rendered.correctIndices — convert canonical -> display via optionOrder.
    const selectedDisplay = snap.selectedCanonicalIndices.map((c) => order.indexOf(c));
    const applied = applyAnswerToProgress(
      next,
      rendered,
      selectedDisplay,
      createDefaultTelemetry(snap.activeTimeMs),
      {
        revealsFeedback: false,
        nowMs: snap.answeredAtMs,
        presentedAtMs: snap.presentedAtMs,
      }
    );
    // Safety net: the engine's grade must equal the snapshot's frozen grade.
    if (applied.feedback.isCorrect !== snap.isCorrect) {
      throw new Error(
        `commitMockExamSubmission: grading disagreement for question ${snap.questionId} (snapshot isCorrect=${snap.isCorrect}, engine isCorrect=${applied.feedback.isCorrect}); refusing to commit.`
      );
    }
    next = applied.nextProgress;
  }

  // Committed form id rides in the SAME progress object as the evidence, so
  // the caller's single save persists both atomically.
  return {
    progress: {
      ...next,
      committedExamFormIds: [...(next.committedExamFormIds ?? []), form.id].slice(-50),
    },
    alreadyCommitted: false,
    appliedCount: ordered.length,
  };
}

/**
 * Records that the student opened an item's solution/explanation during
 * deferred Exam Review (B2 rule): restarts the identical-item cooldown clock
 * for `questionId` — `lastAttemptAtMs = max(previous, nowMs)`, never
 * backwards — and records the concept feedback exposure via the same
 * monotonic rule as `recordConceptFeedbackExposure`.
 *
 * Reviewer guard (B2): THROWS unless `formId` is already a committed exam
 * (`progress.committedExamFormIds`). Viewing a solution before the commit
 * would record a feedback exposure that zeroes this answer's evidence weight
 * when the exam is finally committed.
 *
 * Viewing a solution NEVER marks the question attempted: attempts/correct/
 * lastSeenAt counters, `seenQuestionIds`, `answerHistory`, `conceptStats`
 * (EAP/FSRS/evidence) and retry queues are all untouched. A freshly created
 * entry keeps zeroed counters, exactly like the timestamp-only writes in
 * `applyAnswerToProgress` (accuracy consumers are gated on attempts > 0).
 */
export function recordExamSolutionView(
  progress: UserProgress,
  formId: string,
  questionId: string,
  conceptId: string,
  nowMs: number = Date.now()
): UserProgress {
  if (!formId || !progress.committedExamFormIds?.includes(formId)) {
    throw new Error(
      `recordExamSolutionView: form ${String(formId)} is not a committed exam; commit the exam before recording solution views.`
    );
  }
  if (!questionId || !conceptId || !Number.isFinite(nowMs) || nowMs <= 0) {
    return ensureProgressShape(progress);
  }
  const p = ensureProgressShape(progress);
  const prev = p.questionStats[questionId];
  const prevAttemptMs =
    typeof prev?.lastAttemptAtMs === 'number' && Number.isFinite(prev.lastAttemptAtMs)
      ? prev.lastAttemptAtMs
      : 0;
  // Clock restart, never backwards: an older open (clock skew / replay) keeps
  // the later timestamp untouched.
  const nextAttemptMs = Math.max(prevAttemptMs, nowMs);
  const prevFeedbackMs = p.feedbackExposureAtMs?.[conceptId] ?? 0;
  const nextFeedbackMs = Math.max(prevFeedbackMs, nowMs);

  const statsUnchanged = prev !== undefined && prev.lastAttemptAtMs === nextAttemptMs;
  const feedbackUnchanged = prevFeedbackMs === nextFeedbackMs;
  if (statsUnchanged && feedbackUnchanged) return p;

  const questionStats =
    prev === undefined
      ? {
          ...p.questionStats,
          // Timestamp-only entry: never counts as an attempt anywhere.
          [questionId]: { attempts: 0, correct: 0, lastSeenAt: 0, lastAttemptAtMs: nextAttemptMs },
        }
      : statsUnchanged
        ? p.questionStats
        : {
            ...p.questionStats,
            [questionId]: { ...prev, lastAttemptAtMs: nextAttemptMs },
          };

  return {
    ...p,
    questionStats,
    feedbackExposureAtMs: {
      ...(p.feedbackExposureAtMs ?? {}),
      [conceptId]: nextFeedbackMs,
    },
  };
}