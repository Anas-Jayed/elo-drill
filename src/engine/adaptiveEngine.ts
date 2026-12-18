import {
  ANSWER_HISTORY_CAP,
  ELO_K_FACTOR,
  INITIAL_TOPIC_ELO,
  type BehavioralAnalysis,
  type BehavioralState,
  type ChapterOverview,
  type ConceptStats,
  type DifficultyMode,
  type DifficultyTier,
  type PoolQuestion,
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
  updatePersonalSpeedTau,
} from './behaviorTelemetry';
import {
  computeIrtPriorProb,
  computeQuestionComplexity,
  createInitialNeuralModel,
  getCalibrationMetrics,
  predictQuestionOutcome,
  trainNeuralModelStep,
  type CalibrationMetrics,
  type NeuralFeatureInput,
  type NeuralPrediction,
} from './neuralPredictor';
import {
  fsrs6InitialState,
  fsrs6NextState,
  fsrs6Retrievability,
  mapBehaviorToFsrsRating,
  type FsrsRating,
} from './fsrs';
import {
  computeKlInformation,
  createEapPriorLogPost,
  diffuseEapPosterior,
  eloToTheta,
  summarizeEapPosterior,
  updateEapPosterior,
} from './psychometrics';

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

/**
 * Defensively fill in Phase-1 fields for legacy progress objects that may come
 * from old localStorage snapshots or external callers. Never mutates input.
 */
export function ensureProgressShape(progress: UserProgress): UserProgress {
  const needsNeural =
    !progress.neuralModel ||
    !Array.isArray(progress.neuralModel.w1) ||
    progress.neuralModel.inputDim !== 14;
  return {
    ...progress,
    conceptStats:
      progress.conceptStats && typeof progress.conceptStats === 'object'
        ? progress.conceptStats
        : {},
    answerHistory: Array.isArray(progress.answerHistory) ? progress.answerHistory : [],
    neuralModel: needsNeural ? createInitialNeuralModel() : progress.neuralModel,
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
  };
}

export function createDefaultConceptStats(conceptId: string, topic: string): ConceptStats {
  return {
    conceptId,
    topic,
    elo: INITIAL_TOPIC_ELO,
    rd: 220,
    attempts: 0,
    correct: 0,
    streak: 0,
    stability: 3,
    lastSeenAt: 0,
    struggleCount: 0,
    avgTimeRatio: 1,
  };
}

/**
 * FSRS-6 power-law retrievability of a concept (0..1).
 *
 * `elapsedUnits` combines intra-session and cross-day forgetting:
 * question-steps since the last review divided by 6 (6 questions ≈ 1 short
 * review unit) plus wall-clock days elapsed when a `lastSeenTimestamp` is
 * available on the stats.
 */
export function conceptRetrievability(
  stats: ConceptStats | undefined,
  currentQuestionNumber: number
): number {
  if (!stats || stats.attempts === 0) return 1;
  let elapsedUnits = Math.max(0, currentQuestionNumber - stats.lastSeenAt) / 6;
  if (
    typeof stats.lastSeenTimestamp === 'number' &&
    Number.isFinite(stats.lastSeenTimestamp) &&
    stats.lastSeenTimestamp > 0
  ) {
    elapsedUnits += Math.max(0, (Date.now() - stats.lastSeenTimestamp) / 86_400_000);
  }
  return fsrs6Retrievability(elapsedUnits, stats.stability);
}

// ============================================================================
// Legacy-compatible core (unchanged semantics)
// ============================================================================

export function createInitialProgress(topics: string[]): UserProgress {
  const topicStats: Record<string, TopicStats> = {};
  for (const topic of topics) {
    topicStats[topic] = {
      elo: INITIAL_TOPIC_ELO,
      answered: 0,
      correct: 0,
      lastAskedAt: 0,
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
    neuralModel: createInitialNeuralModel(),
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
  for (const topic of topics) {
    nextTopicStats[topic] = p.topicStats[topic] ?? {
      elo: INITIAL_TOPIC_ELO,
      answered: 0,
      correct: 0,
      lastAskedAt: 0,
    };
  }

  const nextRetryQueue = p.retryQueue.filter(
    (item) => validTopics.has(item.topic) && pool.some((q) => q.conceptId === item.conceptId)
  );

  const nextSeenIds = p.seenQuestionIds.filter((id) => validQuestionIds.has(id));
  const nextSkippedIds = p.skippedQuestionIds.filter((id) => validQuestionIds.has(id));

  const nextConceptStats: Record<string, ConceptStats> = {};
  for (const q of pool) {
    if (p.conceptStats[q.conceptId]) {
      nextConceptStats[q.conceptId] = p.conceptStats[q.conceptId];
    }
  }

  return {
    ...p,
    topicStats: nextTopicStats,
    retryQueue: nextRetryQueue,
    seenQuestionIds: nextSeenIds,
    skippedQuestionIds: nextSkippedIds,
    conceptStats: nextConceptStats,
    answerHistory: p.answerHistory.filter((entry) => validQuestionIds.has(entry.questionId)),
  };
}

/**
 * Standard Elo expected score with a 4-option guessing floor:
 * expected = 0.25 + 0.75 / (1 + 10^((q.elo - topicElo) / 400))
 */
export function computeExpectedScore(questionElo: number, topicElo: number): number {
  return 0.25 + 0.75 / (1 + Math.pow(10, (questionElo - topicElo) / 400));
}

/**
 * Always Fisher-Yates shuffle the 4 options at render time and accurately remap correctIndices.
 */
export function shuffleQuestionForRender(
  source: PoolQuestion,
  deliveryMode: RenderedQuestion['deliveryMode'],
  retryId: string | null
): RenderedQuestion {
  const correctSet = new Set(source.correctIndices);
  const indexed = source.options.map((text, originalIdx) => ({
    text,
    originalIdx,
    isCorrect: correctSet.has(originalIdx),
  }));

  for (let i = indexed.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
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
  const correctSet = new Set(rendered.correctIndices);
  const isCorrect =
    selectedIndices.length === rendered.correctIndices.length &&
    selectedIndices.every((idx) => correctSet.has(idx));

  const topic = source.topic;
  const prevTopicStat: TopicStats = progress.topicStats[topic] ?? {
    elo: INITIAL_TOPIC_ELO,
    answered: 0,
    correct: 0,
    lastAskedAt: 0,
  };

  const expected = computeExpectedScore(source.elo, prevTopicStat.elo);
  const actual = isCorrect ? 1 : 0;
  const rawNewElo = prevTopicStat.elo + ELO_K_FACTOR * (actual - expected);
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

  const nextProgress: UserProgress = {
    ...ensureProgressShape(progress),
    topicStats: updatedTopicStats,
    seenQuestionIds,
    questionStats: updatedQuestionStats,
    retryQueue: updatedRetryQueue,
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
// Phase 1: Neural-Hybrid Adaptive Engine
// ============================================================================

function buildNeuralFeatureInput(
  question: PoolQuestion,
  progress: UserProgress,
  topicStat: TopicStats | undefined,
  conceptStat: ConceptStats
): NeuralFeatureInput {
  const topicElo = topicStat?.elo ?? INITIAL_TOPIC_ELO;
  const conceptElo = conceptStat.attempts > 0 ? conceptStat.elo : topicElo;
  // Student's effective ability for this question: blend topic + concept skill
  const effectiveElo = 0.6 * topicElo + 0.4 * conceptElo;
  const firstAsk =
    topicStat && topicStat.answered > 0
      ? Math.max(1, topicStat.lastAskedAt - (topicStat.answered - 1))
      : progress.questionNumber;
  return {
    topicElo,
    conceptElo,
    questionElo: question.elo,
    effectiveElo,
    topicRd: clamp(topicStat?.rd ?? 220, 45, 260),
    conceptRd: clamp(conceptStat.rd, 45, 260),
    conceptRetrievability: conceptRetrievability(
      conceptStat.attempts > 0 ? conceptStat : undefined,
      progress.questionNumber
    ),
    isMultiSelect: question.isMultiSelect,
    hasCode: question.codeSnippet !== null,
    questionComplexity: computeQuestionComplexity(question),
    recentAccuracyEma: clamp(progress.neuralModel.recentAccuracyEma, 0, 1),
    currentStreak: progress.neuralModel.currentStreak,
    recentFatigueEma: clamp(progress.neuralModel.recentFatigueEma, 0, 1),
    topicAge: Math.max(0, progress.questionNumber - firstAsk),
  };
}

interface ScoredCandidate {
  question: PoolQuestion;
  prediction: NeuralPrediction;
  expectedTimeMs: number;
  retrievability: number;
  components: {
    zpd: number;
    info: number;
    forget: number;
    weak: number;
    tier: number;
    unseen: number;
    penalty: number;
  };
  total: number;
}

function scoreCandidate(
  question: PoolQuestion,
  progress: UserProgress,
  seenSet: Set<string>,
  targetProb: number,
  mode: DifficultyMode
): ScoredCandidate {
  const topicStat = progress.topicStats[question.topic];
  const conceptStat =
    progress.conceptStats[question.conceptId] ??
    createDefaultConceptStats(question.conceptId, question.topic);
  const input = buildNeuralFeatureInput(question, progress, topicStat, conceptStat);
  const prediction = predictQuestionOutcome(progress.neuralModel, input);
  const expectedTimeMs = estimateExpectedTimeMs(question, prediction.timeMultiplier);
  const retrievability = conceptRetrievability(
    conceptStat.attempts > 0 ? conceptStat : undefined,
    progress.questionNumber
  );

  // 1) ZPD / difficulty probability match
  const zpd = 1 - Math.abs(prediction.prob - targetProb) * 2.2;

  // 2) Information gain / uncertainty bonus
  const conceptRd = clamp(conceptStat.rd, 45, 260);
  const info = prediction.prob * (1 - prediction.prob) * (1 + conceptRd / 180);

  // 3) Spaced-repetition forgetting urgency
  const forget =
    conceptStat.attempts > 0 && retrievability < 0.78 ? (0.78 - retrievability) * 2.2 : 0;

  // 4) Weak topic/concept remediation bonus
  const conceptElo = conceptStat.attempts > 0 ? conceptStat.elo : INITIAL_TOPIC_ELO;
  const topicElo = topicStat?.elo ?? INITIAL_TOPIC_ELO;
  const weak =
    clamp((1120 - conceptElo) / 500, 0, 0.6) + clamp((1120 - topicElo) / 550, 0, 0.3);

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

  // 5b) Topic coverage rotation: topics not asked recently get a bonus so no
  //     topic is starved (keeps every topic's ability estimate fresh).
  const sinceTopicAsked = progress.questionNumber - (topicStat?.lastAskedAt ?? 0);
  const coverage = clamp((sinceTopicAsked - 3) * 0.045, 0, 0.65);

  // 6) Unseen preference + recency cooldown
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

  // 7) Monotony prevention (focusTopic overrides the topic penalty only)
  if (question.conceptId === progress.lastConceptId) {
    penalty -= 0.5;
  }
  if (progress.lastTopic === question.topic && progress.consecutiveTopicCount >= 2) {
    penalty -= 0.35;
  }

  const components = {
    zpd,
    // Information gain is kept intentionally subordinate to the ZPD match so
    // adaptive mode stays tightly calibrated to the target success zone.
    info: info * 0.35,
    forget: forget * 1.2,
    weak: weak * 1.1,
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

  return { question, prediction, expectedTimeMs, retrievability, components, total };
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

function attachNeuralMetadata(
  rendered: RenderedQuestion,
  candidate: ScoredCandidate,
  code: NonNullable<RenderedQuestion['selectionReasonCode']>,
  reason: string
): RenderedQuestion {
  return {
    ...rendered,
    predictedProb: candidate.prediction.prob,
    expectedTimeMs: candidate.expectedTimeMs,
    difficultyTier: getDifficultyTier(candidate.question.elo),
    selectionReason: reason,
    selectionReasonCode: code,
  };
}

/**
 * PHASE 1 Neural-Hybrid Next-Question Selection.
 *
 * 1. Due retry queue (concept twin preference adjusted by struggle severity).
 * 2. Utility-based pick combining ZPD match, information gain, spaced-repetition
 *    forgetting urgency, weak-concept remediation, unseen preference, cooldowns,
 *    and monotony prevention — all driven by the online residual-MLP predictor.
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

  // --- PRIORITY 1: RETRY QUEUE (struggle-severity adjusted twin targeting) ---
  const dueRetries = p.retryQueue
    .filter((item) => item.dueAtQuestion <= p.questionNumber)
    .filter((item) => !focusTopic || item.topic === focusTopic)
    .sort((a, b) => a.dueAtQuestion - b.dueAtQuestion);

  for (const retryItem of dueRetries) {
    const conceptVariants = usablePool.filter((q) => q.conceptId === retryItem.conceptId);
    if (conceptVariants.length === 0) continue;

    const topicElo = p.topicStats[retryItem.topic]?.elo ?? INITIAL_TOPIC_ELO;
    const conceptStat = p.conceptStats[retryItem.conceptId];
    const missedQuestion = conceptVariants.find(
      (q) => q.id === retryItem.missedQuestionId
    );
    // Severely struggled concepts get re-targeted closer to the missed question's
    // own difficulty instead of topicElo + 50, so the twin is a fair re-attempt.
    const struggleSeverity = conceptStat?.struggleCount ?? 0;
    const targetElo =
      struggleSeverity >= 2 && missedQuestion ? missedQuestion.elo : topicElo + 50;

    const unseenTwins = conceptVariants.filter(
      (q) => !seenSet.has(q.id) && q.id !== retryItem.missedQuestionId
    );

    if (unseenTwins.length > 0) {
      const twin = pickClosestToTargetElo(unseenTwins, targetElo, null);
      const rendered = shuffleQuestionForRender(twin, 'retry_twin', retryItem.id);
      const candidate = scoreCandidate(twin, p, seenSet, DIFFICULTY_TARGET_PROB[mode], mode);
      return attachNeuralMetadata(
        rendered,
        candidate,
        'retry_weak',
        `Retry of missed concept "${retryItem.conceptId}" via unseen twin.`
      );
    }

    const missedOriginal = missedQuestion ?? conceptVariants[0];
    const rendered = shuffleQuestionForRender(missedOriginal, 'retry_shuffled', retryItem.id);
    const candidate = scoreCandidate(
      missedOriginal,
      p,
      seenSet,
      DIFFICULTY_TARGET_PROB[mode],
      mode
    );
    return attachNeuralMetadata(
      rendered,
      candidate,
      'retry_weak',
      `Retry of missed concept "${retryItem.conceptId}" (fresh option shuffle).`
    );
  }

  // --- PRIORITY 2: UTILITY-BASED NEURAL-HYBRID PICK ---
  const targetProb = DIFFICULTY_TARGET_PROB[mode];
  // Honor focusTopic by restricting candidates to it (when it exists)
  let candidates = usablePool;
  if (focusTopic && topics.includes(focusTopic)) {
    candidates = usablePool.filter((q) => q.topic === focusTopic);
  }
  if (candidates.length === 0) candidates = usablePool;

  let best: ScoredCandidate | null = null;
  for (const q of candidates) {
    const scored = scoreCandidate(q, p, seenSet, targetProb, mode);
    if (!best || scored.total > best.total) {
      best = scored;
    }
  }
  if (!best) return null;

  const { code, reason } = selectionReasonFor(best, seenSet.has(best.question.id));
  const rendered = shuffleQuestionForRender(best.question, 'adaptive', null);
  return attachNeuralMetadata(rendered, best, code, reason);
}

/**
 * PHASE 1 Neural-Hybrid answer application:
 * - Glicko-inspired RD-scaled, behavior-weighted Elo updates (topic + concept).
 * - Spaced-repetition stability updates on concept mastery.
 * - Online AdamW training of the residual MLP with calibration bookkeeping.
 * - Capped answer history (last 500 entries) with full telemetry snapshots.
 */
export function applyAnswerToProgress(
  progress: UserProgress,
  rendered: RenderedQuestion,
  selectedIndices: number[],
  telemetry?: QuestionTelemetry
): { nextProgress: UserProgress; feedback: SubmissionFeedback } {
  const p = ensureProgressShape(progress);
  const { source } = rendered;
  const correctSet = new Set(rendered.correctIndices);
  const isCorrect =
    selectedIndices.length === rendered.correctIndices.length &&
    selectedIndices.every((idx) => correctSet.has(idx));

  const topic = source.topic;
  const prevTopicStat: TopicStats = p.topicStats[topic] ?? {
    elo: INITIAL_TOPIC_ELO,
    answered: 0,
    correct: 0,
    lastAskedAt: 0,
  };
  const prevConceptStat: ConceptStats =
    p.conceptStats[source.conceptId] ??
    createDefaultConceptStats(source.conceptId, topic);

  // --- Behavior analysis from telemetry (neutral telemetry when absent, so
  //     legacy callers keep sensible mastered_fluent behavior) ---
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
  const now = Date.now();
  const behavior: BehavioralAnalysis = analyzeBehavior(
    source,
    effectiveTelemetry,
    isCorrect,
    rendered.expectedTimeMs,
    p.personalSpeedTau ?? 0
  );
  const nextPersonalSpeedTau = updatePersonalSpeedTau(
    p.personalSpeedTau ?? 0,
    effectiveTelemetry.activeTimeMs,
    behavior.expectedTimeMs,
    behavior.rteFocusScore ?? 1
  );

  // --- Neural prediction bookkeeping (pre-update) ---
  const predictedProb =
    rendered.predictedProb ??
    computeIrtPriorProb(
      0.6 * (prevTopicStat.elo ?? INITIAL_TOPIC_ELO) +
        0.4 * (prevConceptStat.attempts > 0 ? prevConceptStat.elo : prevTopicStat.elo),
      source.elo,
      source.isMultiSelect
    );
  const predictedTier: DifficultyTier =
    rendered.difficultyTier ?? getDifficultyTier(source.elo);

  // --- Glicko-inspired topic Elo update ---
  const expected = computeExpectedScore(source.elo, prevTopicStat.elo);
  const actual = isCorrect ? 1 : 0;
  const prevRd = clamp(prevTopicStat.rd ?? 220, 45, 260);
  const effectiveK = clamp(ELO_K_FACTOR * (prevRd / 140) * behavior.learningWeight, 8, 80);
  const rawNewElo = prevTopicStat.elo + effectiveK * (actual - expected);
  const previousEloRounded = Math.round(prevTopicStat.elo);
  const newEloRounded = Math.round(rawNewElo);
  const eloDelta = newEloRounded - previousEloRounded;

  let topicRd = clamp(prevRd * 0.92, 45, 260);
  if (p.questionNumber - prevTopicStat.lastAskedAt > 20) {
    topicRd = clamp(topicRd + (260 - topicRd) * 0.08, 45, 260); // stale inflation
  }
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

  // --- 3PL-IRT Bayesian EAP posterior update (41-node Gauss-Hermite grid) ---
  const baseEapLogPost =
    Array.isArray(prevTopicStat.eapLogPost) && prevTopicStat.eapLogPost.length > 0
      ? prevTopicStat.eapLogPost
      : createEapPriorLogPost(eloToTheta(prevTopicStat.elo));
  const daysSinceTopic =
    typeof prevTopicStat.lastAnsweredTimestamp === 'number' &&
    prevTopicStat.lastAnsweredTimestamp > 0
      ? Math.max(0, (now - prevTopicStat.lastAnsweredTimestamp) / 86_400_000)
      : 0;
  const diffusedLogPost =
    daysSinceTopic > 0.05 ? diffuseEapPosterior(baseEapLogPost, daysSinceTopic) : baseEapLogPost;
  const nextEapLogPost = updateEapPosterior(
    diffusedLogPost,
    source.elo,
    isCorrect,
    behavior.rteFocusScore ?? 1,
    source.isMultiSelect ? 0.1 : 0.25
  );

  const updatedTopicStats: Record<string, TopicStats> = {
    ...p.topicStats,
    [topic]: {
      elo: rawNewElo,
      answered: prevTopicStat.answered + 1,
      correct: prevTopicStat.correct + (isCorrect ? 1 : 0),
      lastAskedAt: p.questionNumber,
      rd: topicRd,
      stability: topicStability,
      recentAccuracy,
      eapLogPost: nextEapLogPost,
      lastAnsweredTimestamp: now,
    },
  };

  // --- Concept-level mastery + forgetting-curve stability ---
  const conceptExpected = computeExpectedScore(source.elo, prevConceptStat.elo);
  const conceptRd = clamp(prevConceptStat.rd, 45, 260);
  const conceptK = clamp(ELO_K_FACTOR * (conceptRd / 140) * behavior.learningWeight, 8, 80);
  const newConceptElo = prevConceptStat.elo + conceptK * (actual - conceptExpected);
  const conceptStreak = isCorrect ? prevConceptStat.streak + 1 : 0;

  // --- FSRS-6 human memory model: stability & difficulty updates ---
  const fsrsRating: FsrsRating = mapBehaviorToFsrsRating(
    isCorrect,
    behavior.state,
    behavior.timeRatio,
    effectiveTelemetry.hintUsed
  );
  let stability: number;
  let fsrsDifficulty: number;
  if (prevConceptStat.attempts === 0) {
    const initial = fsrs6InitialState(fsrsRating);
    stability = initial.stability;
    fsrsDifficulty = initial.difficulty;
  } else {
    const retrievability = conceptRetrievability(prevConceptStat, p.questionNumber);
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

  let nextConceptRd = clamp(conceptRd * 0.9, 45, 260);
  if (p.questionNumber - prevConceptStat.lastSeenAt > 20) {
    nextConceptRd = clamp(nextConceptRd + (260 - nextConceptRd) * 0.1, 45, 260);
  }
  const nextAvgTimeRatio =
    prevConceptStat.attempts === 0
      ? clamp(behavior.timeRatio, 0, 4)
      : 0.7 * prevConceptStat.avgTimeRatio + 0.3 * clamp(behavior.timeRatio, 0, 4);

  const updatedConceptStats: Record<string, ConceptStats> = {
    ...p.conceptStats,
    [source.conceptId]: {
      conceptId: source.conceptId,
      topic,
      elo: newConceptElo,
      rd: nextConceptRd,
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
    },
  };

  // --- Online neural training (real backprop; time head masked when distracted) ---
  const neuralInput = buildNeuralFeatureInput(source, p, prevTopicStat, prevConceptStat);
  const trainedNeuralModel = trainNeuralModelStep(
    p.neuralModel,
    neuralInput,
    isCorrect,
    behavior.timeRatio,
    behavior.learningWeight,
    behavior.state !== 'distracted_away'
  );

  // --- Question stats / seen ids (legacy behavior) ---
  const seenQuestionIds = p.seenQuestionIds.includes(source.id)
    ? p.seenQuestionIds
    : [...p.seenQuestionIds, source.id];

  const prevQStat = p.questionStats[source.id] ?? {
    attempts: 0,
    correct: 0,
    lastSeenAt: 0,
  };
  const updatedQuestionStats = {
    ...p.questionStats,
    [source.id]: {
      attempts: prevQStat.attempts + 1,
      correct: prevQStat.correct + (isCorrect ? 1 : 0),
      lastSeenAt: p.questionNumber,
    } satisfies QuestionHistoryStat,
  };

  // --- Retry queue (delay adjusted by behavior: unfair misses retry sooner) ---
  let updatedRetryQueue = p.retryQueue.filter((item) => item.id !== rendered.retryId);
  let retryScheduledIn: number | null = null;

  if (!isCorrect) {
    const unfairMiss =
      behavior.state === 'distracted_away' || behavior.state === 'rushed_guess';
    const delay = unfairMiss ? 1 + Math.floor(Math.random() * 2) : randomRetryDelay();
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

  // --- Streaks (anti-cheese: rushed guesses do not advance the Focus Chain) ---
  const currentStreak = !isCorrect
    ? 0
    : behavior.state === 'rushed_guess'
      ? p.currentStreak
      : p.currentStreak + 1;
  const bestStreak = Math.max(p.bestStreak, currentStreak);

  // --- Answer history (capped at last 500) ---
  const historyEntry = {
    id: randomId('ans'),
    timestamp: Date.now(),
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
    predictedProb: clamp(predictedProb, 0, 1),
    eloDelta,
    behavior,
    telemetry: effectiveTelemetry,
    deliveryMode: rendered.deliveryMode,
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
    questionNumber: p.questionNumber + 1,
    totalAnswered: p.totalAnswered + 1,
    totalCorrect: p.totalCorrect + (isCorrect ? 1 : 0),
    lastTopic: topic,
    consecutiveTopicCount,
    lastConceptId: source.conceptId,
    lastQuestionId: source.id,
    conceptStats: updatedConceptStats,
    answerHistory,
    neuralModel: trainedNeuralModel,
    currentStreak,
    bestStreak,
    personalSpeedTau: nextPersonalSpeedTau,
  };

  const previousConceptMastery = Math.round(
    clamp(((prevConceptStat.elo - 850) / 700) * 100, 0, 100)
  );
  const conceptMastery = clamp(((newConceptElo - 850) / 700) * 100, 0, 100);
  const roundedNewMastery = Math.round(conceptMastery);
  const hadPriorMiss =
    prevConceptStat.attempts > 0 && prevConceptStat.correct < prevConceptStat.attempts;
  const breakthrough =
    isCorrect &&
    behavior.state !== 'rushed_guess' &&
    (rendered.deliveryMode === 'retry_twin' || hadPriorMiss) &&
    roundedNewMastery > previousConceptMastery
      ? { previousMastery: previousConceptMastery, newMastery: roundedNewMastery }
      : null;

  return {
    nextProgress,
    feedback: {
      isCorrect,
      previousElo: previousEloRounded,
      newElo: newEloRounded,
      eloDelta,
      expectedScore: expected,
      retryScheduledIn,
      behavior,
      predictedProb: clamp(predictedProb, 0, 1),
      conceptMastery,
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
  elo: number;
  rd: number;
  attempts: number;
  accuracy: number;
  retrievability: number;
}

export interface MasteryDiagnostics {
  weakestTopics: TopicDiagnostic[];
  strongestTopics: TopicDiagnostic[];
  weakestConcepts: ConceptDiagnostic[];
  strongestConcepts: ConceptDiagnostic[];
  /** Overall readiness score (0..100) */
  readiness: number;
  behaviorBreakdown: Record<BehavioralState, number>;
  calibration: CalibrationMetrics;
  /** Honest cumulative IRT-baseline Brier (A/B tracking) */
  irtBrier: number;
  /** Honest cumulative IRT-baseline log-loss */
  irtLogLoss: number;
  /** Self-healing drift gate currently applied to the neural residual */
  driftGate: number;
  /** Weight provenance ('assistments-2009-real' or 'random-init') */
  pretrainedSource: string;
  /** Version of the human memory model driving spaced repetition */
  fsrsVersion: 'FSRS-6';
}

export function computeMasteryDiagnostics(
  pool: PoolQuestion[],
  progress: UserProgress
): MasteryDiagnostics {
  const p = ensureProgressShape(progress);
  const topics = extractTopics(pool);

  const topicDiags: TopicDiagnostic[] = topics.map((topic) => {
    const stat = p.topicStats[topic];
    const answered = stat?.answered ?? 0;
    const correct = stat?.correct ?? 0;
    const eapSummary =
      stat?.eapLogPost && stat.eapLogPost.length > 0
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
    conceptDiags.push({
      conceptId: q.conceptId,
      topic: q.topic,
      elo: stat?.elo ?? INITIAL_TOPIC_ELO,
      rd: clamp(stat?.rd ?? 220, 45, 260),
      attempts,
      accuracy: attempts > 0 ? (stat?.correct ?? 0) / attempts : 0,
      retrievability: conceptRetrievability(stat, p.questionNumber),
    });
  }

  const byEloAsc = (a: { elo: number }, b: { elo: number }) => a.elo - b.elo;
  const weakestTopics = [...topicDiags].sort(byEloAsc);
  const strongestTopics = [...topicDiags].sort((a, b) => b.elo - a.elo);
  const weakestConcepts = [...conceptDiags].sort(byEloAsc);
  const strongestConcepts = [...conceptDiags].sort((a, b) => b.elo - a.elo);

  // Readiness: answered-weighted topic mastery blended with neural accuracy
  let weightedElo = 0;
  let weightSum = 0;
  for (const t of topicDiags) {
    const w = Math.max(1, t.answered);
    weightedElo += t.elo * w;
    weightSum += w;
  }
  const avgElo = weightSum > 0 ? weightedElo / weightSum : INITIAL_TOPIC_ELO;
  const masteryScore = clamp(((avgElo - 850) / 650) * 100, 0, 100);
  const calibration = getCalibrationMetrics(p.neuralModel);
  const calibrationScore = calibration.samples > 0 ? calibration.accuracy * 100 : masteryScore;
  const readiness = clamp(0.7 * masteryScore + 0.3 * calibrationScore, 0, 100);

  const behaviorBreakdown: Record<BehavioralState, number> = {
    mastered_fluent: 0,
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
    behaviorBreakdown,
    calibration,
    irtBrier: calibration.irtBrier,
    irtLogLoss: calibration.irtLogLoss,
    driftGate: calibration.driftGate,
    pretrainedSource: calibration.pretrainedSource,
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
      const cMastery = clamp(((stat.elo - 850) / 700) * 100, 0, 100);
      if (cMastery >= 65 && stat.correct > 0 && r >= 0.65) {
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
    } else if (coverage >= 0.75 && masteryPct >= 75 && minRetrievability >= 0.7) {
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
    const topics = extractTopics(candidates);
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
      ? candidates.filter((q) => q.topic === targetTopic)
      : candidates;
    const activeSlice = topicPool.length > 0 ? topicPool : candidates;
    const topicStat = targetTopic ? p.topicStats[targetTopic] : undefined;
    const logPost =
      topicStat?.eapLogPost && topicStat.eapLogPost.length > 0
        ? topicStat.eapLogPost
        : createEapPriorLogPost(eloToTheta(topicStat?.elo ?? INITIAL_TOPIC_ELO));

    let bestQuestion = activeSlice[0];
    let bestScore = -Infinity;
    for (const q of activeSlice) {
      const kl = computeKlInformation(logPost, q.elo, q.isMultiSelect ? 0.1 : 0.25);
      const unseenBoost = seenSet.has(q.id) ? 0 : 0.08;
      const score = kl + unseenBoost;
      if (score > bestScore) {
        bestScore = score;
        bestQuestion = q;
      }
    }
    const candidate = scoreCandidate(bestQuestion, p, seenSet, DIFFICULTY_TARGET_PROB.adaptive, 'adaptive');
    const rendered = shuffleQuestionForRender(bestQuestion, 'adaptive', null);
    return attachNeuralMetadata(
      rendered,
      candidate,
      'calibration_probe',
      'Selected via Chang & Ying (1996) Kullback-Leibler Information for exam diagnostics.'
    );
  }

  // 'sprint': highest-ROI adaptive draw from remaining session questions
  return selectNextQuestion(candidates, progress, focusTopic, progress.difficultyMode);
}