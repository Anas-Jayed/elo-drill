import type { DeckPackMeta, QuestionProvenanceMap } from '../engine/deckPack';

export interface PoolQuestion {
  id: string;
  conceptId: string;
  topic: string;
  elo: number;
  isMultiSelect: boolean;
  question: string;
  codeSnippet: string | null;
  options: [string, string, string, string];
  correctIndices: number[];
  explanation: string;
  /** Optional pedagogical hint shown before answering (backward compatible) */
  hint?: string | null;
  /** Optional per-option explanations, aligned with `options` order */
  optionExplanations?: [string, string, string, string] | null;
  /**
   * Optional author-supplied expected solve time in SECONDS (whole item,
   * reading + thinking). When finite and positive it replaces the heuristic,
   * clamped to 0.5–3x the heuristic and to [5s, 240s] (see
   * `estimateExpectedTimeMs`). Invalid values are ignored with a validator
   * warning — never a parse error.
   */
  /** Optional author-supplied expected solve time in SECONDS */
  estimatedTimeSec?: number;
  /**
   * Optional post-answer glossary mapping abbreviations/symbols to concise
   * definitions (Idea #14). Displayed ONLY AFTER submitting an answer to avoid
   * answer leaks and hover-telemetry pollution.
   */
  glossary?: Record<string, string> | null;
  /**
   * Optional rare post-answer memory hook (capped at 140 chars; Opus Round 4).
   * Omit on reasoning items (never forced on every item). Hidden until submit,
   * disabled in exam simulations and calibration blocks.
   */
  mnemonic?: string | null;
}

/** Frozen pre-answer forecast captured at question selection time (or marked as fallback). */
export interface PredictionSnapshot {
  readonly modelVersion: number;
  readonly modelKind: 'irt-v2' | 'neural-legacy';
  readonly forecastOrigin: 'selection' | 'submit_fallback';
  readonly predictedAtMs: number;
  readonly predictedProb: number;
  readonly guessingFloor: number;
}

export interface RenderedQuestion {
  source: PoolQuestion;
  instanceKey: string;
  options: [string, string, string, string];
  correctIndices: number[];
  /** Per-option explanations remapped in the exact same shuffle order as `options` */
  optionExplanations?: [string, string, string, string] | null;
  /**
   * Shuffle permutation recorded at render time: rendered option position ->
   * canonical source option index (`options[i] === source.options[optionOrder[i]]`).
   * Lets exam review remap on-screen selections back to canonical indices.
   * Exam answer snapshots require it to be a valid permutation of the source
   * option indices and throw otherwise (no silent identity fallback).
   */
  optionOrder?: readonly number[];
  isMultiSelect: boolean;
  deliveryMode: 'adaptive' | 'retry_twin' | 'retry_shuffled' | 'recycled';
  retryId: string | null;
  // Selection-time prediction & metadata (all optional for backward compatibility)
  predictedProb?: number;
  /** v2 frozen pre-answer prediction snapshot (never recomputed at submit time) */
  prediction?: PredictionSnapshot;
  expectedTimeMs?: number;
  difficultyTier?: DifficultyTier;
  selectionReason?: string;
  selectionReasonCode?:
    | 'retry_weak'
    | 'spaced_review'
    | 'zpd_match'
    | 'calibration_probe'
    | 'difficulty_match'
    | 'recycled';
}

export type DifficultyMode = 'adaptive' | 'easy' | 'medium' | 'hard';
export type DifficultyTier = 'easy' | 'medium' | 'hard';
export type BehavioralState =
  | 'mastered_fluent'
  | 'slow_deliberate'
  | 'struggling_engaged'
  | 'hesitant_uncertain'
  | 'distracted_away'
  | 'rushed_guess';

export interface QuestionTelemetry {
  /** Time spent while the tab was focused/active */
  activeTimeMs: number;
  totalWallTimeMs: number;
  /** Time from first render until the first interaction (hover/click), or null if none */
  timeToFirstInteractionMs: number | null;
  hoverCount: number;
  /** Number of transitions from hovering one option to a different option */
  hoverSwitches: number;
  uniqueOptionsHovered: number;
  optionHoverMs: [number, number, number, number];
  /** Number of times selectedIndices changed after the initial pick */
  selectionChanges: number;
  tabBlurCount: number;
  /** Longest continuous inactivity gap (> 8s) in ms */
  idleMs: number;
  /** Whether the student revealed/used the question hint (optional) */
  hintUsed?: boolean;
  /** Pointer type detected on the client so touch devices aren't penalized for 0 hovers */
  inputMode?: 'mouse' | 'touch';
}

export interface BehavioralAnalysis {
  state: BehavioralState;
  /** Confidence in the classification (0..1) */
  confidence: number;
  expectedTimeMs: number;
  timeRatio: number;
  distractionScore: number;
  struggleScore: number;
  hesitationScore: number;
  guessScore: number;
  /** Outcome-independent measurement validity weight in [0, 1] (v2 Stage A) */
  measurementWeight?: number;
  /** Whether the learner switched away from the tab (tracked separately, never auto-penalized) */
  interrupted?: boolean;
  /** Legacy alias mirroring outcome-independent measurement weight in v2 */
  learningWeight: number;
  summaryKey: BehavioralState;
  /** Wise & Kong (2005) RTE × Baker et al. (2004) on-task effort in [0, 1] */
  rteFocusScore?: number;
  /** van der Linden (2006) lognormal response-time z-score */
  logTimeZ?: number;
  /** Maris & van der Maas (2012) Signed Residual Time in [-1, 1] */
  srtScore?: number;
}

export type ConceptStatus =
  | 'unseen'
  | 'promising'
  | 'needs_review'
  | 'priority_review'
  | 'recovered_assisted'
  | 'recovered'
  | 'retained';

export interface ConceptStats {
  conceptId: string;
  topic: string;
  /** Lifetime valid practice attempts (includes valid assisted retries; excludes invalid spam). */
  attempts: number;
  /** Lifetime valid correct answers. */
  correct: number;
  /** Consecutive valid correct answers. */
  streak: number;
  /** FSRS-6 memory stability in days. */
  stability: number;
  /** Valid practice question number of the last review. */
  lastSeenAt: number;
  struggleCount: number;
  avgTimeRatio: number;
  /** FSRS-6 intrinsic difficulty of this concept, 1..10 */
  fsrsDifficulty?: number;
  /** Wall-clock ms of the last valid review (FSRS-6 cross-day forgetting clock) */
  lastSeenTimestamp?: number;

  // --- ELO Drill v2 Step 3: Regularized 3PL Concept Evidence & Status ---
  /** Exponentially discounted (rho = 0.85) accumulated 3PL likelihood gradient G_j */
  scoreSum?: number;
  /** Exponentially discounted (rho = 0.85) accumulated 3PL Fisher information I_j */
  informationSum?: number;
  /** Count of independent assessment attempts (excludes assisted retries, feedback cooldown & spam) */
  independentAttempts?: number;
  /** Count of independent correct answers */
  independentCorrect?: number;
  /** Consecutive failures since last validated recovery */
  consecutiveFailures?: number;
  /** Count of sufficiently separated (>= 12h) clean independent successes since last failure */
  separatedSuccessCount?: number;
  /** Wall-clock ms of last independent measurement opportunity */
  lastIndependentAtMs?: number;
  /** Wall-clock ms of last clean independent success (for >= 12h retention separation) */
  lastIndependentSuccessAtMs?: number;
  /** Wall-clock ms of last failure */
  lastFailureAtMs?: number;
  /** Wall-clock ms of last solution/feedback exposure */
  lastFeedbackAtMs?: number;
  /** Evidence-based student-facing concept status */
  status?: ConceptStatus;

  /** @deprecated Legacy v1 independent Concept Elo — no longer updated in v2. */
  elo?: number;
  /** @deprecated Legacy v1 independent Concept RD — no longer updated in v2. */
  rd?: number;
}

export interface AnswerHistoryEntry {
  id: string;
  timestamp: number;
  questionNumber: number;
  questionId: string;
  conceptId: string;
  topic: string;
  questionText: string;
  codeSnippet: string | null;
  options: [string, string, string, string];
  selectedIndices: number[];
  correctIndices: number[];
  explanation: string;
  questionElo: number;
  difficultyTier: DifficultyTier;
  isCorrect: boolean;
  predictedProb: number;
  /** v2 frozen pre-answer prediction snapshot captured at selection time */
  prediction?: PredictionSnapshot;
  eloDelta: number;
  behavior: BehavioralAnalysis;
  telemetry: QuestionTelemetry;
  deliveryMode: RenderedQuestion['deliveryMode'];
  /** v2: true for valid practice attempts (including valid retries); false for invalid rapid/accidental submissions */
  isValidAttempt?: boolean;
}

/** A single experience sample kept for mini-batch experience replay. */
export interface ReplaySample {
  /** 14 normalized features (same layout as extractFeatures output) */
  x: number[];
  /** 3PL IRT prior probability at the time this sample was recorded */
  irtPriorProb: number;
  /** Outcome label (1 = correct, 0 = incorrect) */
  y: number;
  /** Observed active-time / expected-time ratio */
  actualTimeRatio: number;
  /** Behavioral learning weight applied to this sample */
  sampleWeight: number;
  /** Whether the response-time head should be trained on this sample */
  trainTimeHead: boolean;
}

export interface NeuralModelState {
  version: number;
  inputDim: number;
  hiddenDim: number;
  w1: number[][];
  b1: number[];
  w2: number[][];
  b2: number[];
  /** Adam first moments — 4 blocks matching [w1, b1, w2, b2] */
  m: number[][][];
  /** Adam second moments — 4 blocks matching [w1, b1, w2, b2] */
  v: number[][][];
  step: number;
  samplesTrained: number;
  sumBrier: number;
  sumLogLoss: number;
  correctPredictions: number;
  recentAccuracyEma: number;
  recentFatigueEma: number;
  currentStreak: number;
  /** Phase 2 (optional): weight provenance, e.g. 'assistments-2009-real' or 'random-init' */
  pretrainedSource?: string;
  /** Phase 2 (optional): mini-batch experience replay buffer (max 32 samples) */
  replayBuffer?: ReplaySample[];
  /** Phase 2 (optional): cumulative IRT-baseline Brier (honest A/B tracking) */
  sumIrtBrier?: number;
  /** Phase 2 (optional): cumulative IRT-baseline log-loss */
  sumIrtLogLoss?: number;
  /** Phase 2 (optional): EMA of recent neural Brier score */
  recentNeuralBrierEma?: number;
  /** Phase 2 (optional): EMA of recent IRT-baseline Brier score */
  recentIrtBrierEma?: number;
  /** Phase 2 (optional): self-healing drift gate in [0.15, 1.0] */
  driftGate?: number;
}

export interface TopicStats {
  elo: number;
  answered: number;
  correct: number;
  lastAskedAt: number;
  /** Phase 1 (optional, backward compatible): Glicko-inspired rating deviation */
  rd?: number;
  /** Phase 1 (optional, backward compatible): spaced repetition stability */
  stability?: number;
  /** Phase 1 (optional, backward compatible): exponential moving average of recent accuracy */
  recentAccuracy?: number;
  /** SOTA Psychometrics (optional): 41-node 3PL-IRT EAP log-posterior (Bock & Mislevy, 1982) */
  eapLogPost?: number[];
  /** v2 (optional): model version that produced `eapLogPost` (separates topic posterior compatibility from whole-state migration) */
  eapModelVersion?: 2;
  /** SOTA Psychometrics (optional): wall-clock ms of last topic answer */
  lastAnsweredTimestamp?: number;
  /** v2 (optional): wall-clock ms of last EAP idle diffusion so fractional intervals are never lost */
  lastDiffusionAt?: number;
}

export interface QuestionHistoryStat {
  attempts: number;
  correct: number;
  lastSeenAt: number;
  /** v2 (optional): wall-clock ms of the most recent VALID attempt (wrong/hinted included). Absent for legacy entries. */
  lastAttemptAtMs?: number;
}

export interface RetryItem {
  id: string;
  conceptId: string;
  topic: string;
  missedQuestionId: string;
  dueAtQuestion: number;
  missedCount: number;
}

export interface ImportedSourceMeta {
  id: string;
  name: string;
  count: number;
  importedAt: number;
}

export interface UserProgress {
  topicStats: Record<string, TopicStats>;
  seenQuestionIds: string[];
  questionStats: Record<string, QuestionHistoryStat>;
  retryQueue: RetryItem[];
  questionNumber: number;
  totalAnswered: number;
  totalCorrect: number;
  lastTopic: string | null;
  consecutiveTopicCount: number;
  lastConceptId: string | null;
  lastQuestionId: string | null;
  skippedQuestionIds: string[];
  // --- Phase 1 additions (filled by migration / createInitialProgress) ---
  /** Per-concept FSRS-6 retention + v2 regularized concept evidence & status */
  conceptStats: Record<string, ConceptStats>;
  /** Wall-clock ms of last solution/feedback exposure per conceptId (independent of valid attempts & FSRS init) */
  feedbackExposureAtMs?: Record<string, number>;
  /** Last 500 answered questions (newest last) */
  answerHistory: AnswerHistoryEntry[];
  /** Legacy optional offline neural state (disabled in production v2) */
  neuralModel?: NeuralModelState;
  /** Engine derived-state schema version (v2 = canonical Bayesian 3PL-IRT) */
  engineStateVersion?: number;
  difficultyMode: DifficultyMode;
  currentStreak: number;
  bestStreak: number;
  /** van der Linden (2006) online personal reading/working speed tau_j (positive = faster) */
  personalSpeedTau?: number;
  /**
   * v2 Step 5 B2: ids of COMMITTED mock-exam forms (`MockExamForm.id`),
   * oldest first, capped at the latest 50. Written in the SAME progress
   * update as the exam's evidence (single localStorage write) and the
   * idempotency anchor for exam commits: committing a form whose id already
   * appears here returns the progress unchanged — so a stale tab can never
   * re-apply an older committed exam. Absent for users who never finished an
   * exam.
   */
  committedExamFormIds?: string[];
  /**
   * Expected-time scale version (idea #1 recalibration). `personalSpeedTau`
   * values learned under an older expected-time scale are reset to 0 exactly
   * once, when the stored version is below `TIMING_SCALE_VERSION`.
   */
  timingScaleVersion?: number;
  /** Spaced-repetition scheduler version that produced `conceptStats` (defaults to 'fsrs-6'). */
  schedulerVersion?: SchedulerVersion;
}

/** Spaced-repetition scheduler that produced a `UserProgress.conceptStats` record. */
export type SchedulerVersion = 'fsrs-6';

/** The only scheduler version this build writes/stamps; legacy states migrate to it. */
export const CURRENT_SCHEDULER_VERSION: SchedulerVersion = 'fsrs-6';

export interface PersistedPool {
  questions: PoolQuestion[];
  sources: ImportedSourceMeta[];
  chapterNotes?: Record<string, string[]>;
  /** DeckPack v1 envelope metadata (optional, backward compatible with legacy storage & fixtures). */
  deckPackMeta?: DeckPackMeta;
  /** Per-question provenance stored outside the 14 canonical PoolQuestion keys. */
  questionProvenance?: QuestionProvenanceMap;
}

export interface SavedDeck {
  id: string;
  name: string;
  savedAt: number;
  questions: PoolQuestion[];
  chapterNotes?: Record<string, string[]>;
  /** Optional subject/category name (e.g. "Systèmes & C", "Algorithmique") */
  category?: string;
  /** Whether the deck is allowed to be shared or calibrated (false for past-paper/private decks). */
  shareable?: boolean;
  /** DeckPack v1 envelope metadata (preserves deckId, origin, license, attribution, ext). */
  deckPackMeta?: DeckPackMeta;
  /** Per-question provenance stored outside the 14 canonical PoolQuestion keys. */
  questionProvenance?: QuestionProvenanceMap;
}

export interface CommunityPoolMeta {
  id: string;
  name: string;
  author: string;
  description: string;
  file: string;
  questionCount: number;
  eloMin: number;
  eloMax: number;
  eloAvg: number;
  topics: string[];
  lang?: 'fr' | 'en';
  level?: string;
  university?: string;
  hintCoveragePct?: number;
}

export type StudySessionMode = 'free' | 'sprint' | 'code_blitz' | 'exam_sim';

export interface ChapterOverview {
  topic: string;
  totalQuestions: number;
  seenQuestions: number;
  totalConcepts: number;
  seenConcepts: number;
  masteredConcepts: number;
  /** Concepts with validated multi-session `retained` status and healthy FSRS recall */
  retainedConcepts?: number;
  /** Concepts currently in `needs_review` or `priority_review` */
  reviewConcepts?: number;
  elo: number;
  masteryPct: number;
  avgRetrievability: number;
  minRetrievability: number;
  needsStabilization: boolean;
  dueConceptCount: number;
  tier: 'new' | 'learning' | 'ready' | 'mastered';
}

export interface SubmissionFeedback {
  isCorrect: boolean;
  previousElo: number;
  newElo: number;
  eloDelta: number;
  expectedScore: number;
  retryScheduledIn: number | null;
  // --- Phase 1 / v2 additions (optional, backward compatible) ---
  behavior?: BehavioralAnalysis;
  predictedProb?: number;
  /** v2 evidence-based student-facing concept status after this submission */
  conceptStatus?: ConceptStatus;
  /** v2 concept status immediately prior to this submission */
  previousConceptStatus?: ConceptStatus;
  /** @deprecated Legacy 0..100 concept Elo percentage — replaced by `conceptStatus` in v2 */
  conceptMastery?: number;
  difficultyTier?: DifficultyTier;
  /** Populated on meaningful concept status upgrades (recovery or validated retention) */
  breakthrough?: { previousStatus: ConceptStatus; newStatus: ConceptStatus } | null;
}

export const INITIAL_TOPIC_ELO = 1200;
export const ELO_K_FACTOR = 40;
export const ANSWER_HISTORY_CAP = 500;

/**
 * Expected-time scale version (idea #1 recalibration: base 2500→4000ms,
 * 380→3000ms per code line, all-options word counting, clamp [5s,240s]).
 * `personalSpeedTau` learned on an older scale is reset to 0 exactly once
 * during migration when the stored value is below this version. There is no
 * separate tau sample counter (the EWMA in `updatePersonalSpeedTau` is
 * stateless per update), so the version marker is the only reset anchor.
 */
export const TIMING_SCALE_VERSION = 2;
