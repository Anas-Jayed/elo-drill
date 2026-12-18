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
}

export interface RenderedQuestion {
  source: PoolQuestion;
  instanceKey: string;
  options: [string, string, string, string];
  correctIndices: number[];
  /** Per-option explanations remapped in the exact same shuffle order as `options` */
  optionExplanations?: [string, string, string, string] | null;
  isMultiSelect: boolean;
  deliveryMode: 'adaptive' | 'retry_twin' | 'retry_shuffled' | 'recycled';
  retryId: string | null;
  // Phase 1 neural-hybrid metadata (all optional for backward compatibility)
  predictedProb?: number;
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
  /** Multiplier applied to skill/neural updates (e.g. 0.25..1.25) */
  learningWeight: number;
  summaryKey: BehavioralState;
  /** Wise & Kong (2005) RTE × Baker et al. (2004) on-task effort in [0, 1] */
  rteFocusScore?: number;
  /** van der Linden (2006) lognormal response-time z-score */
  logTimeZ?: number;
  /** Maris & van der Maas (2012) Signed Residual Time in [-1, 1] */
  srtScore?: number;
}

export interface ConceptStats {
  conceptId: string;
  topic: string;
  elo: number;
  /** Rating deviation / uncertainty, starts at 220, clamped 45..260 */
  rd: number;
  attempts: number;
  correct: number;
  streak: number;
  /** Spaced repetition memory stability in question-steps, starts at 3 */
  stability: number;
  lastSeenAt: number;
  struggleCount: number;
  avgTimeRatio: number;
  /** Phase 2 (optional): FSRS-5 intrinsic difficulty of this concept, 1..10 */
  fsrsDifficulty?: number;
  /** Phase 2 (optional): wall-clock ms of the last review (cross-day forgetting) */
  lastSeenTimestamp?: number;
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
  eloDelta: number;
  behavior: BehavioralAnalysis;
  telemetry: QuestionTelemetry;
  deliveryMode: RenderedQuestion['deliveryMode'];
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
  /** SOTA Psychometrics (optional): wall-clock ms of last topic answer for Glicko-2 RD drift */
  lastAnsweredTimestamp?: number;
}

export interface QuestionHistoryStat {
  attempts: number;
  correct: number;
  lastSeenAt: number;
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
  /** Per-concept mastery model with Glicko-inspired RD + spaced repetition stability */
  conceptStats: Record<string, ConceptStats>;
  /** Last 500 answered questions (newest last) */
  answerHistory: AnswerHistoryEntry[];
  /** Online residual-MLP state (serializable) */
  neuralModel: NeuralModelState;
  difficultyMode: DifficultyMode;
  currentStreak: number;
  bestStreak: number;
  /** van der Linden (2006) online personal reading/working speed tau_j (positive = faster) */
  personalSpeedTau?: number;
}

export interface PersistedPool {
  questions: PoolQuestion[];
  sources: ImportedSourceMeta[];
  chapterNotes?: Record<string, string[]>;
}

export interface SavedDeck {
  id: string;
  name: string;
  savedAt: number;
  questions: PoolQuestion[];
  chapterNotes?: Record<string, string[]>;
  /** Optional subject/category name (e.g. "Systèmes & C", "Algorithmique") */
  category?: string;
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
  // --- Phase 1 additions (optional, backward compatible) ---
  behavior?: BehavioralAnalysis;
  predictedProb?: number;
  /** Concept mastery on a 0..100 scale */
  conceptMastery?: number;
  difficultyTier?: DifficultyTier;
  /** Populated when the student nails a retry twin or overcomes a previously missed concept */
  breakthrough?: { previousMastery: number; newMastery: number } | null;
}

export const INITIAL_TOPIC_ELO = 1000;
export const ELO_K_FACTOR = 40;
export const ANSWER_HISTORY_CAP = 500;
