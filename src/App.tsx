import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AlertTriangle, Download, X } from 'lucide-react';
import type {
  BackupConfirmState,
  ImportBackupUiResult,
} from './components/PoolManagerModal';
import { QuestionCard } from './components/QuestionCard';
import { ScratchpadDrawer } from './components/ScratchpadDrawer';
import {
  SessionDebriefCard,
  type SessionDebriefSummary,
} from './components/SessionDebriefCard';
import { SessionModeBar } from './components/SessionModeBar';
import { TopEloBar } from './components/TopEloBar';

// Code-split heavy secondary views to keep the initial quiz bundle lean.
const AnalyticsPanel = lazy(() =>
  import('./components/AnalyticsPanel').then((m) => ({ default: m.AnalyticsPanel }))
);
const CourseMapPanel = lazy(() =>
  import('./components/CourseMapPanel').then((m) => ({ default: m.CourseMapPanel }))
);
const HistoryPanel = lazy(() =>
  import('./components/HistoryPanel').then((m) => ({ default: m.HistoryPanel }))
);
const PoolManagerModal = lazy(() =>
  import('./components/PoolManagerModal').then((m) => ({ default: m.PoolManagerModal }))
);
const CalibrationModal = lazy(() =>
  import('./components/CalibrationModal').then((m) => ({ default: m.CalibrationModal }))
);
import {
  applyAnswerToProgress,
  applySkipToProgress,
  computeChapterOverviews,
  createInitialProgress,
  extractTopics,
  selectBoundedSessionQuestion,
  selectNextQuestion,
  syncProgressWithPool,
} from './engine/eloEngine';
import { computeExamReadinessPrediction } from './engine/psychometrics';
import {
  parseQuestionsJson,
  resolveMatchingCategory,
} from './engine/poolParser';
import {
  buildQuestionProvenanceMap,
  checkDeckFeatureGate,
  generateDeckUuid,
  isDeckPrivate,
  mergeQuestionPoolsWithProvenance,
  type DeckPackMeta,
  type QuestionProvenanceMap,
} from './engine/deckPack';
import {
  buildSeedStore,
  computePoolQuestionKeys,
  emptyMistakeStore,
  historyEntryToNotebookAnswer,
  questionKey,
  recordAnswer,
  removePoolEntries,
  type MistakeStore,
} from './engine/mistakeNotebook';
import {
  emptyFlaggedStore,
  filterUnflaggedPool,
  flagQuestion,
  isQuestionFlagged,
  loadFlaggedQuestions,
  saveFlaggedQuestions,
  unflagQuestion,
  type FlaggedQuestionStore,
  type FlagReason,
} from './engine/flaggedQuestions';
import {
  buildBackup,
  buildRescueFile,
  buildRollbackRescueFile,
  captureCorruptStorage,
  getCorruptStorageEvidence,
  importBackup,
  parseBackup,
  readDeckProgressMap,
  selfCheckBackupJson,
  stampSchemaVersion,
  captureInterruptedRestore,
  getInterruptedRestoreCapture,
  acknowledgeInterruptedRestore,
  buildInterruptedRestoreRescueFile,
  type InterruptedRestoreCapture,
  type BackupParseResult,
  type BackupRejectReason,
} from './engine/backup';
import {
  loadCalibrationConsent,
  saveCalibrationConsent,
  type CalibrationConsentState,
} from './engine/calibrationBlock';
import { DEFAULT_CLOUD_PORT } from './engine/cloudPort';
import {
  clearPersistedPool,
  clearPersistedProgress,
  deleteDeckProgress,
  isRestoreBlocked,
  loadActiveDeckId,
  loadAllDeckProgressSummaries,
  loadDeckProgress,
  loadMistakes,
  loadPersistedPool,
  loadPersistedProgress,
  loadSavedDecks,
  loadSubjectCategories,
  persistDeckSwitch,
  pickProgress,
  saveActiveDeckId,
  saveDeckProgress,
  saveMistakes,
  savePersistedPool,
  savePersistedProgress,
  saveSavedDecks,
  saveSubjectCategories,
} from './engine/storage';
import { useQuestionTelemetry } from './hooks/useQuestionTelemetry';
import {
  loadPersistedLang,
  savePersistedLang,
  UI_TEXT,
  type Lang,
} from './utils/i18n';
import {
  isValidCommunityPoolId,
  resolveSameOriginPoolUrl,
} from './utils/communityUrl';
import {
  FALLBACK_DECK_KEY,
  getDeckExamDate,
  loadExamDates,
  removeDeckExamDate,
  saveExamDates,
  setDeckExamDate,
  type ExamDateMap,
} from './utils/examCountdown';
import type { ConfidenceLevel } from './utils/confidenceMarking';
import {
  evaluatePostSubmitRedemption,
  findPriorMissContext,
  type RedemptionCallout,
} from './utils/redemption';
import type {
  CommunityPoolMeta,
  DifficultyMode,
  ImportedSourceMeta,
  PoolQuestion,
  QuestionTelemetry,
  RenderedQuestion,
  SavedDeck,
  StudySessionMode,
  SubmissionFeedback,
  UserProgress,
} from './types/quiz';

type AppView = 'quiz' | 'map' | 'pools' | 'analytics' | 'history';

interface BoundedSessionTracker {
  mode: StudySessionMode;
  targetCount: number;
  askedIds: string[];
  results: boolean[];
  eloDeltaSum: number;
  fluentCount: number;
  rteFocusSum: number;
  srtSum: number;
  rescuedConcepts: number;
  missedTopics: string[];
  completedSummary: SessionDebriefSummary | null;
}

function createFreeSession(): BoundedSessionTracker {
  return {
    mode: 'free',
    targetCount: 0,
    askedIds: [],
    results: [],
    eloDeltaSum: 0,
    fluentCount: 0,
    rteFocusSum: 0,
    srtSum: 0,
    rescuedConcepts: 0,
    missedTopics: [],
    completedSummary: null,
  };
}

function mergeChapterNotes(
  base?: Record<string, string[]>,
  incoming?: Record<string, string[]>
): Record<string, string[]> | undefined {
  if (!base && !incoming) return undefined;
  const out: Record<string, string[]> = {};
  for (const [topic, bullets] of Object.entries(base ?? {})) {
    out[topic] = [...bullets];
  }
  for (const [topic, bullets] of Object.entries(incoming ?? {})) {
    const existing = out[topic] ?? [];
    const seen = new Set(existing.map((b) => b.trim().toLowerCase()));
    const combined = [...existing];
    for (const b of bullets) {
      const key = b.trim().toLowerCase();
      if (key && !seen.has(key)) {
        seen.add(key);
        combined.push(b);
      }
    }
    if (combined.length > 0) out[topic] = combined;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function targetCountForMode(mode: StudySessionMode, poolSize: number): number {
  if (mode === 'sprint') return Math.min(10, Math.max(1, poolSize));
  if (mode === 'code_blitz') return Math.min(5, Math.max(1, poolSize));
  if (mode === 'exam_sim') return Math.min(20, Math.max(1, poolSize));
  return 0;
}

/** Idea #7: trigger a client-side JSON download (backup + rescue files). */
function downloadBackupJson(json: string, filename: string): void {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Idea #7: human-readable backup date; falls back for missing/invalid stamps. */
function formatBackupDate(exportedAt: string | undefined, fallback: string): string {
  if (!exportedAt) return fallback;
  const d = new Date(exportedAt);
  if (Number.isNaN(d.getTime())) return fallback;
  return d.toLocaleString();
}

/** Idea #7: localized message for a refused backup file. */
function backupRejectMessage(
  t: (typeof UI_TEXT)[Lang],
  reason: BackupRejectReason
): string {
  switch (reason) {
    case 'malformed_version':
      return t.backupRejectMalformedVersion;
    case 'future_version':
      return t.backupRejectFutureVersion;
    case 'missing_keys':
      return t.backupRejectMissingKeys;
    case 'invalid_payload':
      return t.backupRejectInvalidPayload;
    case 'not_progress':
      return t.backupRejectNotProgress;
    default:
      return t.backupInvalidMsg;
  }
}

function loadInitialState(): {
  pool: PoolQuestion[];
  sources: ImportedSourceMeta[];
  chapterNotes?: Record<string, string[]>;
  deckPackMeta?: DeckPackMeta;
  questionProvenance?: QuestionProvenanceMap;
  savedDecks: SavedDeck[];
  activeDeckId: string | null;
  progress: UserProgress;
  firstQuestion: RenderedQuestion | null;
  mistakes: MistakeStore;
  flagged: FlaggedQuestionStore;
  interruptedRestore: InterruptedRestoreCapture | null;
} {
  // Crash marker (reviewer ruling 2026-12-25): capture the interrupted-restore
  // evidence FIRST — the raw 7 keys as-is, BEFORE any loader, auto-seed, or
  // stampSchemaVersion can overwrite them. Module-level first-wins capture
  // (StrictMode-safe). Read-only: never writes storage, autosave keeps running.
  const interruptedRestore = captureInterruptedRestore(window.localStorage);

  // Idea #7: capture corrupt raw strings BEFORE any loader can overwrite
  // them — corrupt decks trigger the auto-seed below, corrupt mistakes the
  // reseed, corrupt progress the mount-time persistence effect. Evidence is
  // kept in a module-level add-only map (StrictMode-safe) and offered as a
  // separate rescue file, never inside a normal v2 backup.
  captureCorruptStorage(window.localStorage);

  const persistedPool = loadPersistedPool();
  let savedDecks = loadSavedDecks();
  let activeDeckId = loadActiveDeckId();

  // Auto-seed existing active pool into Saved Decks if not already present
  if (persistedPool.questions.length > 0 && savedDecks.length === 0) {
    const seedName =
      persistedPool.sources[0]?.name?.replace(/\.json$/i, '').trim() || 'Saved Pool';
    const seedId = `deck_${Date.now()}_seed`;
    savedDecks = [
      {
        id: seedId,
        name: seedName,
        savedAt: Date.now(),
        questions: persistedPool.questions,
        chapterNotes: persistedPool.chapterNotes,
      },
    ];
    activeDeckId = seedId;
    saveSavedDecks(savedDecks);
    saveActiveDeckId(activeDeckId);
  }

  const topics = extractTopics(persistedPool.questions);
  const deckProg = activeDeckId ? loadDeckProgress(activeDeckId) : null;
  const globalProg = loadPersistedProgress();
  const progress =
    pickProgress(deckProg, globalProg, persistedPool.questions) ??
    createInitialProgress(topics);

  const flagged = loadFlaggedQuestions();
  const initialSelectable = filterUnflaggedPool(persistedPool.questions, flagged).activePool;
  const firstQuestion =
    initialSelectable.length > 0
      ? selectNextQuestion(initialSelectable, progress, null)
      : null;

  // Mistake notebook (idea #4): seed ONCE from EVERY stored progress record
  // (global key + each deck key) when the notebook key is absent. Raw reads
  // happen before syncProgressWithPool prunes, so misses that pruning would
  // drop are kept. The result is saved even when empty so reseeding never
  // happens (a cleared notebook stays cleared across reloads).
  let mistakes = loadMistakes();
  if (mistakes === null) {
    const seedHistories = [loadPersistedProgress()?.answerHistory];
    const deckIds = new Set<string>(savedDecks.map((d) => d.id));
    if (activeDeckId) deckIds.add(activeDeckId);
    for (const deckId of deckIds) {
      seedHistories.push(loadDeckProgress(deckId)?.answerHistory);
    }
    mistakes = buildSeedStore(seedHistories);
    saveMistakes(mistakes);
  }

  // Idea #7: storage schema marker — stamped at the END of startup, only when
  // absent or malformed (or lower than the current version; never lowered).
  // A failed stamp never breaks startup (stampSchemaVersion swallows errors).
  stampSchemaVersion(window.localStorage);

  return {
    pool: persistedPool.questions,
    sources: persistedPool.sources,
    chapterNotes: persistedPool.chapterNotes,
    deckPackMeta: persistedPool.deckPackMeta,
    questionProvenance: persistedPool.questionProvenance,
    savedDecks,
    activeDeckId,
    progress,
    firstQuestion,
    mistakes,
    flagged,
    interruptedRestore,
  };
}

class LazyPanelErrorBoundary extends Component<
  {
    resetKey: string;
    message: string;
    reloadLabel: string;
    children: ReactNode;
  },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: { resetKey: string }): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="mx-auto my-auto flex w-full max-w-md flex-col items-center gap-3 rounded-xl border border-[#F59E0B]/40 bg-[#1B1508]/90 px-5 py-6 text-center text-xs text-[#FDE68A]">
          <AlertTriangle className="h-5 w-5 text-[#FBBF24]" />
          <p className="leading-relaxed">{this.props.message}</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-md border border-[#38BDF8]/50 bg-[#0E1E30] px-3 py-1.5 text-xs font-medium text-[#7DD3FC] transition-colors hover:bg-[#132942]"
          >
            {this.props.reloadLabel}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  const initial = useMemo(() => loadInitialState(), []);

  const [pool, setPool] = useState<PoolQuestion[]>(initial.pool);
  const [sources, setSources] = useState<ImportedSourceMeta[]>(initial.sources);
  const [chapterNotes, setChapterNotes] = useState<Record<string, string[]> | undefined>(
    initial.chapterNotes
  );
  const [deckPackMeta, setDeckPackMeta] = useState<DeckPackMeta | undefined>(
    initial.deckPackMeta
  );
  const [questionProvenance, setQuestionProvenance] = useState<QuestionProvenanceMap | undefined>(
    initial.questionProvenance
  );
  const [savedDecks, setSavedDecks] = useState<SavedDeck[]>(initial.savedDecks);
  const [categories, setCategories] = useState<string[]>(() => {
    const stored = loadSubjectCategories();
    const merged = [...stored];
    for (const d of initial.savedDecks) {
      if (d.category && !merged.some((c) => c.toLowerCase() === d.category!.toLowerCase())) {
        merged.push(d.category);
      }
    }
    return merged;
  });
  const [activeDeckId, setActiveDeckId] = useState<string | null>(initial.activeDeckId);
  const [progress, setProgress] = useState<UserProgress>(initial.progress);
  const [mistakeStore, setMistakeStore] = useState<MistakeStore>(initial.mistakes);
  const [flaggedStore, setFlaggedStore] = useState<FlaggedQuestionStore>(initial.flagged);
  const [examDates, setExamDates] = useState<ExamDateMap>(() => loadExamDates());
  const [calibrationConsent, setCalibrationConsent] = useState<CalibrationConsentState>(() =>
    loadCalibrationConsent()
  );
  const [calibrationOpen, setCalibrationOpen] = useState<boolean>(false);
  const [focusTopic, setFocusTopic] = useState<string | null>(null);

  const selectablePool = useMemo(
    () => filterUnflaggedPool(pool, flaggedStore).activePool,
    [pool, flaggedStore]
  );

  const [currentQuestion, setCurrentQuestion] = useState<RenderedQuestion | null>(
    initial.firstQuestion
  );
  const [selectedIndices, setSelectedIndices] = useState<number[]>([]);
  const [submitted, setSubmitted] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<SubmissionFeedback | null>(null);
  const [view, setView] = useState<AppView>(initial.pool.length === 0 ? 'pools' : 'quiz');
  const [lang, setLang] = useState<Lang>(() => loadPersistedLang());
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [session, setSession] = useState<BoundedSessionTracker>(() => createFreeSession());

  // Idea #7: v2/v1 restore confirmation — App owns the pending promise (the
  // modal renders the dialog and calls handleBackupConfirm to resolve it).
  const [backupConfirm, setBackupConfirm] = useState<BackupConfirmState | null>(null);
  const backupConfirmResolverRef = useRef<((ok: boolean) => void) | null>(null);

  // Crash marker (reviewer ruling 2026-12-25): interrupted backup restore.
  // State mirrors the module capture so acknowledging re-renders the toast.
  const [interruptedRestore, setInterruptedRestore] =
    useState<InterruptedRestoreCapture | null>(initial.interruptedRestore);

  const handleInterruptedRestoreAck = useCallback(() => {
    acknowledgeInterruptedRestore(window.localStorage);
    setInterruptedRestore(null);
  }, []);

  const handleInterruptedRestoreRescue = useCallback(() => {
    downloadBackupJson(
      buildInterruptedRestoreRescueFile(getInterruptedRestoreCapture()),
      `elo-drill-interrupted-restore-${new Date().toISOString().slice(0, 10)}.json`
    );
  }, []);

  const handleBackupConfirm = useCallback((ok: boolean) => {
    const resolve = backupConfirmResolverRef.current;
    backupConfirmResolverRef.current = null;
    setBackupConfirm(null);
    if (resolve) resolve(ok);
  }, []);

  // Idea #7: if the app unmounts while a confirm is pending, resolve it so
  // the abandoned import handler can never write to storage afterwards.
  useEffect(
    () => () => {
      const resolve = backupConfirmResolverRef.current;
      backupConfirmResolverRef.current = null;
      if (resolve) resolve(false);
    },
    []
  );

  const [hintUsed, setHintUsed] = useState(false);
  const [scratchpadOpen, setScratchpadOpen] = useState(false);
  const [lastTelemetry, setLastTelemetry] = useState<QuestionTelemetry | null>(null);
  const [confidenceState, setConfidenceState] = useState<{
    key: string;
    level: ConfidenceLevel | null;
  }>({ key: '', level: null });
  const [redemptionState, setRedemptionState] = useState<{
    instanceKey: string;
    callout: RedemptionCallout;
  } | null>(null);
  /** In-memory only: tracks items/concepts where the student explicitly rated `high` confidence on their last miss. */
  const confidentlyWrongRef = useRef<Set<string>>(new Set());
  const deepLinkAttemptedRef = useRef(false);
  const pkceHandledRef = useRef(false);
  const [poolsInitialTab, setPoolsInitialTab] = useState<'byo' | undefined>(undefined);
  const [pkceNotice, setPkceNotice] = useState<{
    kind: 'connected' | 'error';
    message: string;
  } | null>(null);

  const currentConfidence: ConfidenceLevel | null =
    currentQuestion && confidenceState.key === currentQuestion.instanceKey
      ? confidenceState.level
      : null;

  // Behavioral telemetry for the currently displayed question instance.
  const telemetry = useQuestionTelemetry(
    currentQuestion?.instanceKey ?? null,
    view === 'quiz' &&
      !submitted &&
      pool.length > 0 &&
      currentQuestion !== null &&
      session.completedSummary === null
  );

  useEffect(() => {
    setHintUsed(false);
  }, [currentQuestion?.instanceKey]);

  const handleToggleLang = useCallback(() => {
    setLang((prev) => {
      const next: Lang = prev === 'en' ? 'fr' : 'en';
      savePersistedLang(next);
      return next;
    });
  }, []);

  const t = UI_TEXT[lang];
  const topics = useMemo(() => extractTopics(pool), [pool]);
  const hasCodeQuestions = useMemo(
    () => pool.some((q) => Boolean(q.codeSnippet && q.codeSnippet.trim().length > 0)),
    [pool]
  );

  // Persist progress whenever it changes (both global and per-deck)
  useEffect(() => {
    if (pool.length > 0) {
      const globalRes = savePersistedProgress(progress);
      if (!globalRes.ok && !isRestoreBlocked()) {
        setStorageWarning(
          globalRes.error ?? 'Could not persist progress (browser storage full).'
        );
      }
      if (activeDeckId) {
        const deckRes = saveDeckProgress(activeDeckId, progress);
        if (!deckRes.ok && !isRestoreBlocked()) {
          setStorageWarning(
            deckRes.error ?? 'Could not persist deck progress (browser storage full).'
          );
        }
      }
    }
  }, [activeDeckId, pool.length, progress]);

  const ensureCategory = useCallback((rawCategory?: string): string | undefined => {
    if (!rawCategory || !rawCategory.trim()) return undefined;
    const matched = resolveMatchingCategory(rawCategory, categories);
    if (!matched) return undefined;
    if (!categories.some((c) => c.toLowerCase() === matched.toLowerCase())) {
      const next = [...categories, matched];
      setCategories(next);
      saveSubjectCategories(next);
    }
    return matched;
  }, [categories]);

  const handleAddCategory = useCallback(
    (name: string) => {
      const trimmed = name.trim().slice(0, 60);
      if (!trimmed) return;
      if (categories.some((c) => c.toLowerCase() === trimmed.toLowerCase())) return;
      const next = [...categories, trimmed];
      setCategories(next);
      saveSubjectCategories(next);
    },
    [categories]
  );

  const handleDeleteCategory = useCallback(
    (name: string) => {
      const nextCats = categories.filter((c) => c.toLowerCase() !== name.toLowerCase());
      setCategories(nextCats);
      saveSubjectCategories(nextCats);
      const nextDecks = savedDecks.map((d) =>
        d.category && d.category.toLowerCase() === name.toLowerCase()
          ? { ...d, category: undefined }
          : d
      );
      setSavedDecks(nextDecks);
      saveSavedDecks(nextDecks);
    },
    [categories, savedDecks]
  );

  const handleAssignDeckCategory = useCallback(
    (deckId: string, category: string | undefined) => {
      const canonical = ensureCategory(category);
      const nextDecks = savedDecks.map((d) =>
        d.id === deckId ? { ...d, category: canonical } : d
      );
      setSavedDecks(nextDecks);
      saveSavedDecks(nextDecks);
    },
    [ensureCategory, savedDecks]
  );

  const deckProgressSummaries = useMemo(() => {
    const summaries = loadAllDeckProgressSummaries();
    if (activeDeckId && pool.length > 0) {
      const stats = Object.values(progress.topicStats);
      const avgElo =
        stats.length > 0
          ? Math.round(stats.reduce((s, st) => s + st.elo, 0) / stats.length)
          : 1000;
      summaries[activeDeckId] = {
        answered: progress.totalAnswered,
        accuracyPct:
          progress.totalAnswered > 0
            ? Math.round((progress.totalCorrect / progress.totalAnswered) * 100)
            : 0,
        avgElo,
      };
    }
    return summaries;
  }, [activeDeckId, pool.length, progress, savedDecks]);

  const upsertSavedDeck = useCallback(
    (
      questions: PoolQuestion[],
      rawName: string,
      notes?: Record<string, string[]>,
      category?: string,
      meta?: DeckPackMeta,
      provenance?: QuestionProvenanceMap
    ): string => {
      const cleanName = rawName.replace(/\.json$/i, '').trim() || 'Saved Pool';
      const existing = savedDecks.find(
        (d) => d.name.toLowerCase() === cleanName.toLowerCase()
      );
      const deckId =
        existing?.id ?? `deck_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const mergedNotes = mergeChapterNotes(existing?.chapterNotes, notes);
      const resolvedCategory = ensureCategory(category) ?? existing?.category;
      const resolvedMeta = meta ?? existing?.deckPackMeta;
      const resolvedProv =
        provenance ??
        existing?.questionProvenance ??
        (resolvedMeta ? buildQuestionProvenanceMap(questions, resolvedMeta) : undefined);
      const effectiveShareable = !isDeckPrivate(
        resolvedMeta ?? { shareable: existing?.shareable ?? false },
        resolvedProv
      );
      const entry: SavedDeck = {
        id: deckId,
        name: cleanName,
        savedAt: Date.now(),
        questions,
        shareable: effectiveShareable,
        ...(mergedNotes ? { chapterNotes: mergedNotes } : {}),
        ...(resolvedCategory ? { category: resolvedCategory } : {}),
        ...(resolvedMeta ? { deckPackMeta: { ...resolvedMeta, shareable: effectiveShareable } } : {}),
        ...(resolvedProv ? { questionProvenance: resolvedProv } : {}),
      };
      const next = existing
        ? [entry, ...savedDecks.filter((d) => d.id !== existing.id)]
        : [entry, ...savedDecks];
      const saveRes = saveSavedDecks(next);
      if (!saveRes.ok && saveRes.error) setStorageWarning(saveRes.error);
      setSavedDecks(next);
      return deckId;
    },
    [ensureCategory, savedDecks]
  );

  const handleImportQuestions = useCallback(
    (
      incoming: PoolQuestion[],
      sourceName: string,
      persistAsDeck = true,
      incomingNotes?: Record<string, string[]>,
      category?: string,
      incomingMeta?: DeckPackMeta,
      incomingProvenance?: QuestionProvenanceMap
    ) => {
      const mergedNotes = mergeChapterNotes(chapterNotes, incomingNotes);
      const effectiveIncomingMeta: DeckPackMeta = incomingMeta ?? {
        deckId: generateDeckUuid(),
        revision: 1,
        languages: [],
        shareable: false,
        license: null,
        attribution: [],
        origin: 'unknown',
        requires: [],
        ext: {},
        sourceKind: 'legacy-array',
      };
      const effectiveIncomingProv =
        incomingProvenance ?? buildQuestionProvenanceMap(incoming, effectiveIncomingMeta);

      const activeDeck = savedDecks.find((d) => d.id === activeDeckId);
      const effectiveExistingMeta: DeckPackMeta = deckPackMeta ??
        activeDeck?.deckPackMeta ?? {
          deckId: activeDeckId ?? generateDeckUuid(),
          revision: 1,
          languages: [],
          shareable: activeDeck?.shareable ?? false,
          license: null,
          attribution: [],
          origin: 'unknown',
          requires: [],
          ext: {},
          sourceKind: 'legacy-object',
        };

      const {
        merged,
        provenance: mergedProv,
        added,
        updated,
        mergedShareable,
        mergedOrigin,
      } = mergeQuestionPoolsWithProvenance({
        existing: pool,
        existingProvenance: questionProvenance ?? activeDeck?.questionProvenance,
        existingMeta: effectiveExistingMeta,
        incoming,
        incomingProvenance: effectiveIncomingProv,
        incomingMeta: effectiveIncomingMeta,
      });

      const mergedMeta: DeckPackMeta = {
        ...effectiveExistingMeta,
        origin: mergedOrigin,
        shareable: mergedShareable,
        license: mergedShareable ? effectiveExistingMeta.license : null,
      };

      let deckId = activeDeckId;
      if (persistAsDeck) {
        const savedId = upsertSavedDeck(
          incoming,
          sourceName,
          mergedNotes,
          category,
          effectiveIncomingMeta,
          effectiveIncomingProv
        );
        if (!deckId) {
          deckId = savedId;
          setActiveDeckId(deckId);
          saveActiveDeckId(deckId);
        }
      }
      // If merging into an existing active deck, update that deck's shareable/provenance
      if (deckId && activeDeck) {
        const updatedDecks = savedDecks.map((d) =>
          d.id === deckId
            ? {
                ...d,
                questions: merged,
                shareable: mergedShareable,
                deckPackMeta: mergedMeta,
                questionProvenance: mergedProv,
                ...(mergedNotes ? { chapterNotes: mergedNotes } : {}),
              }
            : d
        );
        saveSavedDecks(updatedDecks);
        setSavedDecks(updatedDecks);
      }

      const nextSources: ImportedSourceMeta[] = [
        ...sources,
        {
          id: `src_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: sourceName,
          count: incoming.length,
          importedAt: Date.now(),
        },
      ];

      const syncedProgress = syncProgressWithPool(progress, merged);
      const saveResult = savePersistedPool({
        questions: merged,
        sources: nextSources,
        ...(mergedNotes ? { chapterNotes: mergedNotes } : {}),
        deckPackMeta: mergedMeta,
        questionProvenance: mergedProv,
      });
      const progressRes = savePersistedProgress(syncedProgress);
      if (!progressRes.ok && progressRes.error) setStorageWarning(progressRes.error);
      if (deckId) {
        const deckRes = saveDeckProgress(deckId, syncedProgress);
        if (!deckRes.ok && deckRes.error) setStorageWarning(deckRes.error);
      }

      setPool(merged);
      setSources(nextSources);
      setChapterNotes(mergedNotes);
      setDeckPackMeta(mergedMeta);
      setQuestionProvenance(mergedProv);
      setProgress(syncedProgress);

      if (!currentQuestion && merged.length > 0) {
        const activeMerged = filterUnflaggedPool(merged, flaggedStore).activePool;
        const nextQ = selectNextQuestion(
          activeMerged,
          syncedProgress,
          null,
          syncedProgress.difficultyMode
        );
        setCurrentQuestion(nextQ);
        setSelectedIndices([]);
        setSubmitted(false);
        setFeedback(null);
        setLastTelemetry(null);
        setSession(createFreeSession());
        setView('quiz');
      }

      return {
        added,
        updated,
        storageWarning:
          saveResult.ok && progressRes.ok ? undefined : (saveResult.error ?? progressRes.error),
      };
    },
    [
      activeDeckId,
      chapterNotes,
      currentQuestion,
      deckPackMeta,
      flaggedStore,
      pool,
      progress,
      questionProvenance,
      savedDecks,
      sources,
      upsertSavedDeck,
    ]
  );

  const handleLoadDeck = useCallback(
    (
      incoming: PoolQuestion[],
      deckName: string,
      persistAsDeck = false,
      knownDeckId?: string,
      incomingNotes?: Record<string, string[]>,
      category?: string,
      incomingMeta?: DeckPackMeta,
      incomingProvenance?: QuestionProvenanceMap
    ) => {
      const knownDeck = knownDeckId ? savedDecks.find((d) => d.id === knownDeckId) : undefined;
      const resolvedMeta: DeckPackMeta | undefined = incomingMeta ?? knownDeck?.deckPackMeta;
      const resolvedProv: QuestionProvenanceMap | undefined =
        incomingProvenance ??
        knownDeck?.questionProvenance ??
        (resolvedMeta ? buildQuestionProvenanceMap(incoming, resolvedMeta) : undefined);

      const nextSources: ImportedSourceMeta[] = [
        {
          id: `src_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: deckName,
          count: incoming.length,
          importedAt: Date.now(),
        },
      ];

      const switchRes = persistDeckSwitch({
        outgoingDeckId: activeDeckId,
        outgoingHasQuestions: pool.length > 0,
        outgoingProgress: progress,
        incomingPool: {
          questions: incoming,
          sources: nextSources,
          ...(incomingNotes ? { chapterNotes: incomingNotes } : {}),
          ...(resolvedMeta ? { deckPackMeta: resolvedMeta } : {}),
          ...(resolvedProv ? { questionProvenance: resolvedProv } : {}),
        },
        resolveTargetDeckId: () =>
          persistAsDeck
            ? upsertSavedDeck(incoming, deckName, incomingNotes, category, resolvedMeta, resolvedProv)
            : (knownDeckId ??
              upsertSavedDeck(incoming, deckName, incomingNotes, category, resolvedMeta, resolvedProv)),
      });

      if (switchRes.storageWarning) setStorageWarning(switchRes.storageWarning);
      if (!switchRes.ok || !switchRes.targetDeckId || !switchRes.nextProgress) {
        return {
          ok: false,
          storageWarning: switchRes.storageWarning,
        };
      }

      const { targetDeckId, nextProgress } = switchRes;

      setActiveDeckId(targetDeckId);
      setPool(incoming);
      setSources(nextSources);
      setChapterNotes(incomingNotes);
      setDeckPackMeta(resolvedMeta);
      setQuestionProvenance(resolvedProv);
      setProgress(nextProgress);
      setFocusTopic(null);
      setSession(createFreeSession());

      const activeIncoming = filterUnflaggedPool(incoming, flaggedStore).activePool;
      const nextQ = selectNextQuestion(
        activeIncoming,
        nextProgress,
        null,
        nextProgress.difficultyMode
      );
      setCurrentQuestion(nextQ);
      setSelectedIndices([]);
      setSubmitted(false);
      setFeedback(null);
      setLastTelemetry(null);
      setView('quiz');
      window.scrollTo({ top: 0, behavior: 'instant' });

      return {
        ok: true,
        storageWarning: switchRes.storageWarning,
      };
    },
    [activeDeckId, flaggedStore, pool.length, progress, savedDecks, upsertSavedDeck]
  );

  // Complete OpenRouter PKCE callback on redirect return ONLY if ?code=...&or_state=... exist.
  // Dynamic import keeps `openRouterByo.ts` completely out of the initial quiz bundle and makes
  // ZERO network calls on normal app loads.
  useEffect(() => {
    if (pkceHandledRef.current || typeof window === 'undefined') return;
    const qs = new URLSearchParams(window.location.search);
    if (!qs.get('code')?.trim() || !qs.get('or_state')?.trim()) return;
    pkceHandledRef.current = true;

    void import('./utils/openRouterByo').then(({ completeOpenRouterPkceCallback }) =>
      completeOpenRouterPkceCallback({
        search: window.location.search,
        href: window.location.href,
        storage: window.sessionStorage,
        replaceUrl: (cleanUrl) => {
          try {
            window.history.replaceState({}, document.title, cleanUrl);
          } catch {
            // Ignore history errors
          }
        },
      }).then((res) => {
        if (res.status === 'connected') {
          setPkceNotice({
            kind: res.keyInfo.limitStatus === 'unknown' ? 'error' : 'connected',
            message:
              res.keyInfo.limitStatus === 'unknown'
                ? 'OpenRouter connected (RAM only), but spending limit could not be verified — generation is blocked until you reconnect.'
                : res.keyInfo.isUncapped
                  ? 'OpenRouter connected (RAM only) — WARNING: this key has NO spending limit.'
                  : `OpenRouter connected (RAM only, cap $${(res.keyInfo.limit ?? 0).toFixed(2)}).`,
          });
          setPoolsInitialTab('byo');
          setView('pools');
        } else if (res.status === 'error') {
          setPkceNotice({ kind: 'error', message: res.message });
          setPoolsInitialTab('byo');
          setView('pools');
        }
      })
    );
  }, []);

  // Support deep links like ?pool=unistra-l2-c-systemes-fr to launch a community pool directly
  useEffect(() => {
    if (deepLinkAttemptedRef.current || typeof window === 'undefined') return;
    deepLinkAttemptedRef.current = true;
    const requestedPoolId = new URLSearchParams(window.location.search).get('pool')?.trim();
    if (!requestedPoolId || !isValidCommunityPoolId(requestedPoolId)) return;

    let cancelled = false;
    fetch(`${import.meta.env.BASE_URL}community/index.json`)
      .then((res) => (res.ok ? res.json() : []))
      .then(async (list: CommunityPoolMeta[]) => {
        if (cancelled || !Array.isArray(list)) return;
        const match = list.find((item) => item.id === requestedPoolId);
        if (!match) return;
        const fileUrl = resolveSameOriginPoolUrl(match.file, import.meta.env.BASE_URL);
        if (!fileUrl) return;
        const poolRes = await fetch(fileUrl);
        if (!poolRes.ok || cancelled) return;
        const parsed = parseQuestionsJson(await poolRes.text());
        if (parsed.questions.length > 0 && !cancelled) {
          if (match.lang === 'fr' || match.lang === 'en') {
            setLang(match.lang);
            savePersistedLang(match.lang);
          }
          const communityMeta: DeckPackMeta = {
            ...(parsed.deckPackMeta ?? {
              deckId: match.id,
              revision: 1,
              languages: match.lang ? [match.lang] : [],
              attribution: [{ name: match.author }],
              requires: [],
              ext: {},
              sourceKind: 'legacy-object' as const,
            }),
            deckId: parsed.deckPackMeta?.sourceKind === 'deckpack-v1' ? parsed.deckPackMeta.deckId : match.id,
            title: match.name,
            origin: 'community',
            shareable: true,
            license: parsed.deckPackMeta?.license ?? 'CC-BY-4.0',
          };
          handleLoadDeck(
            parsed.questions,
            match.name,
            true,
            undefined,
            parsed.chapterNotes,
            undefined,
            communityMeta
          );
        }
      })
      .catch(() => {
        // Ignore deep-link fetch errors and keep normal UI
      });

    return () => {
      cancelled = true;
    };
  }, [handleLoadDeck]);

  const handleDeleteSavedDeck = useCallback(
    (deckId: string) => {
      deleteDeckProgress(deckId);
      const nextExamDates = removeDeckExamDate(examDates, deckId);
      if (nextExamDates !== examDates) {
        saveExamDates(nextExamDates);
        setExamDates(nextExamDates);
      }
      setSavedDecks((prev) => {
        const next = prev.filter((d) => d.id !== deckId);
        const saveRes = saveSavedDecks(next);
        if (!saveRes.ok && saveRes.error) setStorageWarning(saveRes.error);
        return next;
      });
      if (activeDeckId === deckId) {
        setActiveDeckId(null);
        saveActiveDeckId(null);
      }
    },
    [activeDeckId, examDates]
  );

  const handleSetExamDate = useCallback(
    (examDate: string | null) => {
      const next = setDeckExamDate(examDates, activeDeckId, examDate);
      if (next === examDates) return;
      saveExamDates(next);
      setExamDates(next);
    },
    [activeDeckId, examDates]
  );

  const handleClearProgress = useCallback(() => {
    clearPersistedProgress();
    if (activeDeckId) deleteDeckProgress(activeDeckId);
    const freshProgress = createInitialProgress(topics);
    savePersistedProgress(freshProgress);
    if (activeDeckId) saveDeckProgress(activeDeckId, freshProgress);
    setProgress(freshProgress);
    // "Reset progress" removes ONLY the current pool's notebook entries;
    // other decks' mistakes stay intact (the notebook spans all decks).
    const poolKeys = computePoolQuestionKeys(pool);
    const nextMistakes = removePoolEntries(mistakeStore, poolKeys);
    saveMistakes(nextMistakes);
    setMistakeStore(nextMistakes);
    setFocusTopic(null);
    setLastTelemetry(null);
    setSession(createFreeSession());

    if (pool.length > 0) {
      const nextQ = selectNextQuestion(
        selectablePool,
        freshProgress,
        null,
        freshProgress.difficultyMode
      );
      setCurrentQuestion(nextQ);
      setSelectedIndices([]);
      setSubmitted(false);
      setFeedback(null);
    }
  }, [activeDeckId, pool, selectablePool, topics, mistakeStore]);

  // "Clear notebook" empties EVERYTHING (all decks). Saving an empty store
  // (not removing the key) prevents the startup reseed from rebuilding it.
  const handleClearNotebook = useCallback(() => {
    const empty = emptyMistakeStore();
    saveMistakes(empty);
    setMistakeStore(empty);
  }, []);

  const handleClearPool = useCallback(() => {
    clearPersistedPool();
    clearPersistedProgress();
    if (activeDeckId) {
      deleteDeckProgress(activeDeckId);
    } else {
      const nextExamDates = removeDeckExamDate(examDates, FALLBACK_DECK_KEY);
      if (nextExamDates !== examDates) {
        saveExamDates(nextExamDates);
        setExamDates(nextExamDates);
      }
    }
    setPool([]);
    setSources([]);
    setChapterNotes(undefined);
    setActiveDeckId(null);
    saveActiveDeckId(null);
    setProgress(createInitialProgress([]));
    setFocusTopic(null);
    setCurrentQuestion(null);
    setSelectedIndices([]);
    setSubmitted(false);
    setFeedback(null);
    setLastTelemetry(null);
    setSession(createFreeSession());
    setView('pools');
  }, [activeDeckId, examDates]);

  const handleExportBackup = useCallback((): { warnings: string[] } | undefined => {
    try {
      // Reviewer 2026-12-24 GO: refresh corrupt evidence right before the
      // build — startup-only capture misses corruption appearing later in
      // the session. Add-only evidence map; never writes storage.
      captureCorruptStorage(window.localStorage);
      // Idea #7: full v2 snapshot — in-memory state for everything React
      // holds; the deck progress map comes from storage with the active
      // deck's CURRENT progress overlaid (buildBackup does the overlay and
      // normalizes dangling active-deck ids to null).
      const { backup, dropped } = buildBackup({
        pool: {
          questions: pool,
          sources,
          chapterNotes,
          ...(deckPackMeta ? { deckPackMeta } : {}),
          ...(questionProvenance ? { questionProvenance } : {}),
        },
        progress,
        savedDecks,
        activeDeckId,
        subjectCategories: categories,
        mistakes: mistakeStore,
        deckProgress: readDeckProgressMap(window.localStorage),
      });
      const json = JSON.stringify(backup, null, 2);
      // Reviewer 2026-12-24: self-check the EXACT string being downloaded.
      // On failure the file is STILL offered (it may be the user's only
      // copy) — but the user must be warned. The isolation lives in
      // selfCheckBackupJson (backup.ts): a parser throw can never reach the
      // outer catch below and skip downloadBackupJson.
      const selfCheckOk = selfCheckBackupJson(json);
      downloadBackupJson(
        json,
        `elo-drill-backup-${new Date().toISOString().slice(0, 10)}.elo-backup.json`
      );
      // buildBackup filters invalid items silently — report what was left
      // out so an incomplete backup never passes as complete.
      const droppedTotal =
        dropped.poolQuestions +
        dropped.deckQuestions +
        dropped.savedDecks +
        dropped.progressEntries;
      const warnings: string[] = [];
      if (!selfCheckOk) warnings.push(t.backupSelfCheckWarn);
      if (droppedTotal > 0) warnings.push(t.backupDroppedWarn(droppedTotal));
      // Reviewer 2026-12-24 GO: the corrupt-evidence toast is hidden in the
      // pools view where this button lives — warn at export time instead and
      // point at the rescue file.
      if (getCorruptStorageEvidence().size > 0) {
        warnings.push(t.backupCorruptEvidenceWarn);
      }
      return warnings.length > 0 ? { warnings } : undefined;
    } catch {
      // Never fail silently (reviewer 2026-12-24): no file means say so.
      return { warnings: [t.backupExportFailed] };
    }
  }, [pool, sources, chapterNotes, progress, savedDecks, activeDeckId, categories, mistakeStore, t]);

  const handleImportBackup = useCallback(
    async (rawJson: string): Promise<ImportBackupUiResult> => {
      // Parse + validate FIRST: a rejected file never touches storage.
      const parsed: BackupParseResult = parseBackup(rawJson);
      if (parsed.kind === 'reject') {
        return { ok: false, message: backupRejectMessage(t, parsed.reason) };
      }
      // Destructive restore: confirm AFTER validation (backup date + deck
      // count + notebook count + what gets replaced + export-first hint).
      // v1/bare replace progress too, so they confirm as well (v1 wording).
      const confirmed = await new Promise<boolean>((resolve) => {
        backupConfirmResolverRef.current = resolve;
        if (parsed.kind === 'v2') {
          setBackupConfirm({
            kind: 'v2',
            dateLabel: formatBackupDate(parsed.backup.exportedAt, t.backupDateUnknown),
            decks: parsed.backup.savedDecks?.length ?? 0,
            mistakes: parsed.backup.mistakes?.entries.length ?? 0,
          });
        } else {
          const exportedAt = 'exportedAt' in parsed ? parsed.exportedAt : undefined;
          setBackupConfirm({
            kind: 'v1',
            dateLabel: formatBackupDate(exportedAt, t.backupDateUnknown),
            decks: 0,
            mistakes: 0,
          });
        }
      });
      if (!confirmed) return { cancelled: true, ok: false, message: '' };

      // v2, v1 and bare payloads all write through the SAME snapshot +
      // rollback path (ruling C5); success ALWAYS reloads the page.
      const outcome = importBackup({
        rawJson,
        storage: window.localStorage,
        currentPool: pool,
        currentMistakes: mistakeStore,
      });
      if (outcome.kind === 'restored') {
        return { ok: true, message: t.backupRestoredMsg };
      }
      if (outcome.kind === 'aborted') {
        // Snapshot read threw BEFORE any write: storage is untouched.
        return { ok: false, message: t.backupAbortMsg };
      }
      if (outcome.kind === 'rolled_back') {
        return { ok: false, message: t.backupRolledBackMsg };
      }
      if (outcome.kind === 'rollback_failed') {
        // rollback_failed: offer the pre-restore raw snapshot as a rescue file.
        return {
          ok: false,
          message: t.backupRescueMsg,
          rescueJson: buildRollbackRescueFile(outcome.rescue),
          rescueFilename: `elo-drill-rollback-rescue-${Date.now()}.json`,
        };
      }
      // Unreachable in practice: the file was parsed + validated above, so
      // importBackup cannot return 'rejected' here. Defensive fallback.
      return { ok: false, message: t.backupInvalidMsg };
    },
    [pool, mistakeStore, t]
  );

  const handleStartSessionMode = useCallback(
    (mode: StudySessionMode, customTargetCount?: number, overrideTopic?: string | null) => {
      if (pool.length === 0) return;
      const nextTopic = overrideTopic !== undefined ? overrideTopic : mode === 'exam_sim' ? null : focusTopic;
      if (overrideTopic !== undefined || mode === 'exam_sim') {
        setFocusTopic(nextTopic);
      }

      const targetCount =
        customTargetCount ?? targetCountForMode(mode, selectablePool.length);
      const firstQ = selectBoundedSessionQuestion(selectablePool, progress, mode, [], nextTopic);

      setSession({
        mode,
        targetCount,
        askedIds: firstQ ? [firstQ.source.id] : [],
        results: [],
        eloDeltaSum: 0,
        fluentCount: 0,
        rteFocusSum: 0,
        srtSum: 0,
        rescuedConcepts: 0,
        missedTopics: [],
        completedSummary: null,
      });
      setCurrentQuestion(firstQ);
      setSelectedIndices([]);
      setSubmitted(false);
      setFeedback(null);
      setLastTelemetry(null);
      setView('quiz');
      window.scrollTo({ top: 0, behavior: 'instant' });
    },
    [focusTopic, pool, progress, selectablePool]
  );

  // Fixed multi-select telemetry: clicking a 2nd/3rd required checkbox is NOT hesitation;
  // only unchecking an already-chosen checkbox (or changing pick in single-select) counts.
  const handleSelectOption = useCallback(
    (index: number) => {
      if (!currentQuestion || submitted) return;
      if (currentQuestion.isMultiSelect) {
        const isDeselect = selectedIndices.includes(index);
        setSelectedIndices((prev) =>
          prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index].sort()
        );
        if (isDeselect) {
          telemetry.recordSelectionChange();
        }
      } else {
        const isChange = selectedIndices.length > 0 && selectedIndices[0] !== index;
        setSelectedIndices([index]);
        if (isChange) {
          telemetry.recordSelectionChange();
        }
      }
    },
    [currentQuestion, selectedIndices, submitted, telemetry]
  );

  const handleHintRevealed = useCallback(() => {
    setHintUsed(true);
  }, []);

  const handleSubmit = useCallback(() => {
    if (!currentQuestion || submitted || selectedIndices.length === 0) return;
    const nowMs = Date.now();
    const qKey = questionKey(
      currentQuestion.source.question,
      [...currentQuestion.source.options],
      currentQuestion.source.codeSnippet ?? undefined
    );
    const hadPriorHighConfMiss =
      confidentlyWrongRef.current.has(qKey) ||
      confidentlyWrongRef.current.has(currentQuestion.source.conceptId);
    const priorMiss = findPriorMissContext({
      question: currentQuestion.source,
      mistakeStore,
      conceptStats: progress.conceptStats,
      nowMs,
      priorConfidentlyWrong: hadPriorHighConfMiss,
    });

    const telemetrySnapshot: QuestionTelemetry = {
      ...telemetry.getSnapshot(),
      hintUsed,
    };
    const { nextProgress, feedback: result } = applyAnswerToProgress(
      progress,
      currentQuestion,
      selectedIndices,
      telemetrySnapshot
    );
    setLastTelemetry(telemetrySnapshot);
    setProgress(nextProgress);
    const lastEntry = nextProgress.answerHistory[nextProgress.answerHistory.length - 1];
    const isValidAttempt = lastEntry?.isValidAttempt !== false;

    // Update in-memory explicit high-confidence miss tracker (zero EAP/FSRS/telemetry impact)
    if (isValidAttempt) {
      if (!result.isCorrect) {
        if (currentConfidence === 'high') {
          confidentlyWrongRef.current.add(qKey);
          confidentlyWrongRef.current.add(currentQuestion.source.conceptId);
        } else {
          confidentlyWrongRef.current.delete(qKey);
          confidentlyWrongRef.current.delete(currentQuestion.source.conceptId);
        }
      } else if (result.behavior?.state !== 'rushed_guess') {
        confidentlyWrongRef.current.delete(qKey);
        confidentlyWrongRef.current.delete(currentQuestion.source.conceptId);
      }
    }

    // Evaluate post-submit Redemption callout (Opus Round 4: strictly after submit,
    // non-rushed correct answers only, disabled in exam_sim, zero EAP/FSRS side effects).
    const redemptionCallout = evaluatePostSubmitRedemption({
      submitted: true,
      isCorrect: result.isCorrect,
      behaviorState: result.behavior?.state,
      isValidAttempt,
      priorMiss,
      nowMs: Math.max(nowMs, lastEntry?.timestamp ?? nowMs),
      disabledInMode: session.mode === 'exam_sim',
    });
    setRedemptionState(
      redemptionCallout
        ? { instanceKey: currentQuestion.instanceKey, callout: redemptionCallout }
        : null
    );

    // Mistake notebook (idea #4, Opus ruling): record EVERY valid answer —
    // including correct ones (they can resolve entries). Read back the history
    // entry the engine just wrote so live keys and seeded keys are identical by
    // construction; invalid (spam) attempts carry isValidAttempt:false and are
    // skipped by recordAnswer. Runs in the event callback, never inside a
    // setState updater (StrictMode double-run hazard); a notebook failure can
    // never block the answer.
    try {
      if (lastEntry && lastEntry.questionId === currentQuestion.source.id) {
        const notebookAnswer = historyEntryToNotebookAnswer(lastEntry);
        if (notebookAnswer) {
          const nextStore = recordAnswer(loadMistakes() ?? mistakeStore, notebookAnswer);
          saveMistakes(nextStore);
          setMistakeStore(nextStore);
        }
      }
    } catch {
      // Notebook is best-effort; never block answering
    }
    setFeedback(result);
    setSubmitted(true);

    if (session.mode !== 'free') {
      setSession((prev) => {
        const nextResults = [...prev.results, result.isCorrect];
        const nextMissed =
          !result.isCorrect && !prev.missedTopics.includes(currentQuestion.source.topic)
            ? [...prev.missedTopics, currentQuestion.source.topic]
            : prev.missedTopics;
        return {
          ...prev,
          results: nextResults,
          eloDeltaSum: prev.eloDeltaSum + result.eloDelta,
          fluentCount:
            prev.fluentCount + (result.behavior?.state === 'mastered_fluent' ? 1 : 0),
          rteFocusSum: prev.rteFocusSum + (result.behavior?.rteFocusScore ?? 1),
          srtSum: prev.srtSum + (result.behavior?.srtScore ?? 0),
          rescuedConcepts: prev.rescuedConcepts + (result.breakthrough ? 1 : 0),
          missedTopics: nextMissed,
        };
      });
    }
  }, [currentConfidence, currentQuestion, hintUsed, progress, selectedIndices, session.mode, submitted, telemetry, mistakeStore]);

  const handleNext = useCallback(() => {
    if (!submitted || pool.length === 0) return;

    if (session.mode !== 'free' && session.results.length >= session.targetCount) {
      const completedMode = session.mode;
      setSession((prev) => ({
        ...prev,
        completedSummary: {
          mode: completedMode,
          total: prev.results.length,
          correct: prev.results.filter(Boolean).length,
          eloDeltaSum: prev.eloDeltaSum,
          fluentCount: prev.fluentCount,
          rteFocusSum: prev.rteFocusSum,
          srtSum: prev.srtSum,
          rescuedConcepts: prev.rescuedConcepts,
          missedTopics: prev.missedTopics,
        },
      }));
      window.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }

    const nextQ =
      session.mode === 'free'
        ? selectNextQuestion(selectablePool, progress, focusTopic, progress.difficultyMode)
        : selectBoundedSessionQuestion(
            selectablePool,
            progress,
            session.mode,
            session.askedIds,
            focusTopic
          );

    if (session.mode !== 'free' && nextQ) {
      setSession((prev) => ({
        ...prev,
        askedIds: [...prev.askedIds, nextQ.source.id],
      }));
    }

    setCurrentQuestion(nextQ);
    setSelectedIndices([]);
    setSubmitted(false);
    setFeedback(null);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [focusTopic, pool, progress, selectablePool, session, submitted]);

  const handleSkipFlag = useCallback(() => {
    if (!currentQuestion || pool.length === 0) return;
    if (submitted) {
      handleNext();
      return;
    }

    const nextProgress = applySkipToProgress(progress, currentQuestion);
    setProgress(nextProgress);
    const replacement =
      session.mode === 'free'
        ? selectNextQuestion(selectablePool, nextProgress, focusTopic, nextProgress.difficultyMode)
        : selectBoundedSessionQuestion(
            selectablePool,
            nextProgress,
            session.mode,
            [...session.askedIds, currentQuestion.source.id],
            focusTopic
          );
    setCurrentQuestion(replacement);
    setSelectedIndices([]);
    setSubmitted(false);
    setFeedback(null);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [currentQuestion, focusTopic, handleNext, pool, progress, selectablePool, session, submitted]);

  const handleFlagCurrentQuestion = useCallback(
    (reason: FlagReason, note?: string) => {
      if (!currentQuestion || pool.length === 0) return;
      const nextStore = flagQuestion(flaggedStore, currentQuestion.source, reason, note);
      setFlaggedStore(nextStore);
      saveFlaggedQuestions(nextStore);

      const nextActivePool = filterUnflaggedPool(pool, nextStore).activePool;
      if (!submitted) {
        const nextProgress = applySkipToProgress(progress, currentQuestion);
        setProgress(nextProgress);
        const replacement =
          session.mode === 'free'
            ? selectNextQuestion(nextActivePool, nextProgress, focusTopic, nextProgress.difficultyMode)
            : selectBoundedSessionQuestion(
                nextActivePool,
                nextProgress,
                session.mode,
                [...session.askedIds, currentQuestion.source.id],
                focusTopic
              );
        setCurrentQuestion(replacement);
        setSelectedIndices([]);
        setSubmitted(false);
        setFeedback(null);
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
    },
    [currentQuestion, flaggedStore, focusTopic, pool, progress, session, submitted]
  );

  const handleUnflagQuestion = useCallback(
    (qKey: string) => {
      const nextStore = unflagQuestion(flaggedStore, qKey);
      setFlaggedStore(nextStore);
      saveFlaggedQuestions(nextStore);
    },
    [flaggedStore]
  );

  const handleClearFlagged = useCallback(() => {
    const empty = emptyFlaggedStore();
    setFlaggedStore(empty);
    saveFlaggedQuestions(empty);
  }, []);

  const handleToggleFocusTopic = useCallback(
    (topic: string) => {
      const nextFocus = focusTopic === topic ? null : topic;
      setFocusTopic(nextFocus);

      if (!submitted && selectablePool.length > 0) {
        const nextQ = selectNextQuestion(
          selectablePool,
          progress,
          nextFocus,
          progress.difficultyMode
        );
        setCurrentQuestion(nextQ);
        setSelectedIndices([]);
        setFeedback(null);
      }
    },
    [focusTopic, progress, selectablePool, submitted]
  );

  const handleSetDifficultyMode = useCallback((mode: DifficultyMode) => {
    setProgress((prev) => ({ ...prev, difficultyMode: mode }));
  }, []);

  const handleDrillTopic = useCallback(
    (topic: string) => {
      if (selectablePool.length === 0) return;
      setFocusTopic(topic);
      setSession(createFreeSession());
      const nextQ = selectNextQuestion(selectablePool, progress, topic, progress.difficultyMode);
      setCurrentQuestion(nextQ);
      setSelectedIndices([]);
      setSubmitted(false);
      setFeedback(null);
      setLastTelemetry(null);
      setView('quiz');
      window.scrollTo({ top: 0, behavior: 'instant' });
    },
    [progress, selectablePool]
  );

  const handleStabilizeTopic = useCallback(
    (topic: string) => {
      handleStartSessionMode('sprint', 5, topic);
    },
    [handleStartSessionMode]
  );

  const handleOpenCourseMap = useCallback(() => {
    setView((prev) => (prev === 'map' ? 'quiz' : 'map'));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);

  const handleOpenAnalytics = useCallback(() => {
    setView((prev) => (prev === 'analytics' ? 'quiz' : 'analytics'));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);

  const handleOpenHistory = useCallback(() => {
    setView((prev) => (prev === 'history' ? 'quiz' : 'history'));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);

  // Keyboard shortcuts: 1-4 select, Enter submit/next, S skip, M map, A analytics, H history, Esc back
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (pool.length === 0) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const key = e.key;

      if (key === 'Escape') {
        setView('quiz');
        return;
      }
      if (key === 'm' || key === 'M') {
        handleOpenCourseMap();
        return;
      }
      if (key === 'a' || key === 'A') {
        handleOpenAnalytics();
        return;
      }
      if (key === 'h' || key === 'H') {
        handleOpenHistory();
        return;
      }

      if (view !== 'quiz' || !currentQuestion || session.completedSummary) return;

      if (key === 'b' || key === 'B') {
        e.preventDefault();
        setScratchpadOpen((prev) => !prev);
        return;
      }

      if (key === 's' || key === 'S') {
        if (!submitted) {
          e.preventDefault();
          handleSkipFlag();
        }
        return;
      }

      if (key === '1' || key === '2' || key === '3' || key === '4') {
        e.preventDefault();
        handleSelectOption(Number(key) - 1);
      } else if (key === 'Enter') {
        e.preventDefault();
        if (!submitted) {
          handleSubmit();
        } else {
          handleNext();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    currentQuestion,
    handleNext,
    handleOpenAnalytics,
    handleOpenCourseMap,
    handleOpenHistory,
    handleSelectOption,
    handleSubmit,
    handleSkipFlag,
    pool.length,
    session.completedSummary,
    submitted,
    view,
  ]);

  const effectiveView: AppView = pool.length === 0 ? 'pools' : view;
  const activePoolTitle = useMemo(() => {
    const activeDeck = savedDecks.find((d) => d.id === activeDeckId);
    return activeDeck?.name ?? sources[0]?.name ?? 'ELO Drill';
  }, [savedDecks, activeDeckId, sources]);
  const debriefAbilityCardData = useMemo(() => {
    if (!session.completedSummary) return undefined;
    return {
      poolTitle: activePoolTitle,
      examNow: computeExamReadinessPrediction(pool, progress, 0),
      examIn7d: computeExamReadinessPrediction(pool, progress, 7),
      chapters: computeChapterOverviews(pool, progress),
      totalAnswered: progress.totalAnswered,
      shareUrl:
        typeof window !== 'undefined'
          ? `${window.location.origin}${window.location.pathname}`
          : undefined,
    };
  }, [session.completedSummary, activePoolTitle, pool, progress]);
  const parSeconds =
    currentQuestion?.expectedTimeMs && session.mode === 'code_blitz'
      ? Math.max(
          8,
          Math.round(
            (currentQuestion.expectedTimeMs *
              Math.exp(-Math.max(-0.7, Math.min(0.7, progress.personalSpeedTau ?? 0))) *
              1.5) /
              1000
          )
        )
      : null;

  const panelFallback = (
    <div className="mx-auto my-auto flex w-full max-w-3xl items-center justify-center py-16">
      <div className="inline-flex items-center gap-2.5 rounded-lg border border-[#1E293B] bg-[#0F172A]/80 px-4 py-2.5 text-xs text-[#94A3B8]">
        <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[#38BDF8]/30 border-t-[#38BDF8]" />
        <span>{t.panelLoading}</span>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen flex-col text-[#E6ECF5]">
      <TopEloBar
        topics={topics}
        topicStats={progress.topicStats}
        retryQueue={progress.retryQueue}
        focusTopic={focusTopic}
        onToggleFocusTopic={handleToggleFocusTopic}
        onOpenPoolModal={() => setView('pools')}
        poolSize={pool.length}
        seenCount={progress.seenQuestionIds.length}
        totalAnswered={progress.totalAnswered}
        totalCorrect={progress.totalCorrect}
        currentStreak={progress.currentStreak}
        difficultyMode={progress.difficultyMode}
        onSetDifficultyMode={handleSetDifficultyMode}
        onOpenCourseMap={handleOpenCourseMap}
        onOpenAnalytics={handleOpenAnalytics}
        onOpenHistory={handleOpenHistory}
        courseMapActive={effectiveView === 'map'}
        analyticsActive={effectiveView === 'analytics'}
        historyActive={effectiveView === 'history'}
        historyCount={progress.answerHistory.length}
        calibrationEnabled={calibrationConsent.enabled}
        onOpenCalibration={() => setCalibrationOpen(true)}
        lang={lang}
        onToggleLang={handleToggleLang}
      />

      <main className="relative z-0 flex flex-1 flex-col px-4 py-6 sm:py-8">
        {effectiveView === 'map' ? (
          <LazyPanelErrorBoundary
            resetKey="map"
            message={t.panelLoadError}
            reloadLabel={t.panelReloadBtn}
          >
            <Suspense fallback={panelFallback}>
              <CourseMapPanel
                pool={pool}
                progress={progress}
                mistakeStore={mistakeStore}
                chapterNotes={chapterNotes}
                poolTitle={activePoolTitle}
                examDate={getDeckExamDate(examDates, activeDeckId)}
                onSetExamDate={handleSetExamDate}
                lang={lang}
                onBack={() => setView('quiz')}
                onDrillTopic={handleDrillTopic}
                onStabilizeTopic={handleStabilizeTopic}
              />
            </Suspense>
          </LazyPanelErrorBoundary>
        ) : effectiveView === 'analytics' ? (
          <LazyPanelErrorBoundary
            resetKey="analytics"
            message={t.panelLoadError}
            reloadLabel={t.panelReloadBtn}
          >
            <Suspense fallback={panelFallback}>
              <AnalyticsPanel
                pool={pool}
                progress={progress}
                mistakeStore={mistakeStore}
                lang={lang}
                onBack={() => setView('quiz')}
                onDrillTopic={handleDrillTopic}
              />
            </Suspense>
          </LazyPanelErrorBoundary>
        ) : effectiveView === 'history' ? (
          <LazyPanelErrorBoundary
            resetKey="history"
            message={t.panelLoadError}
            reloadLabel={t.panelReloadBtn}
          >
            <Suspense fallback={panelFallback}>
              <HistoryPanel
                answerHistory={progress.answerHistory}
                pool={pool}
                mistakeStore={mistakeStore}
                flaggedStore={flaggedStore}
                lang={lang}
                onBack={() => setView('quiz')}
                onClearNotebook={handleClearNotebook}
                onUnflagQuestion={handleUnflagQuestion}
                onClearFlagged={handleClearFlagged}
                onDrillTopic={handleDrillTopic}
              />
            </Suspense>
          </LazyPanelErrorBoundary>
        ) : effectiveView === 'pools' || !currentQuestion ? (
          <div className="my-auto w-full">
            <LazyPanelErrorBoundary
              resetKey="pools"
              message={t.panelLoadError}
              reloadLabel={t.panelReloadBtn}
            >
              <Suspense fallback={panelFallback}>
                <PoolManagerModal
                  mode="inline"
                  isOpen={true}
                  onClose={() => setView('quiz')}
                  pool={pool}
                  sources={sources}
                  savedDecks={savedDecks}
                  activeDeckId={activeDeckId}
                  topicStats={progress.topicStats}
                  seenQuestionIds={progress.seenQuestionIds}
                  onImportQuestions={handleImportQuestions}
                  onLoadDeck={handleLoadDeck}
                  onDeleteSavedDeck={handleDeleteSavedDeck}
                  onClearProgress={handleClearProgress}
                  onClearPool={handleClearPool}
                  onExportBackup={handleExportBackup}
                  onImportBackup={handleImportBackup}
                  backupConfirm={backupConfirm}
                  onBackupConfirm={handleBackupConfirm}
                  categories={categories}
                  deckProgressSummaries={deckProgressSummaries}
                  onAddCategory={handleAddCategory}
                  onDeleteCategory={handleDeleteCategory}
                  onAssignDeckCategory={handleAssignDeckCategory}
                  lang={lang}
                  storageWarning={storageWarning}
                  initialTab={poolsInitialTab}
                  pkceNotice={pkceNotice}
                />
              </Suspense>
            </LazyPanelErrorBoundary>
          </div>
        ) : session.completedSummary ? (
          <div className="my-auto w-full">
            <SessionDebriefCard
              summary={session.completedSummary}
              lang={lang}
              abilityCardData={debriefAbilityCardData}
              onDrillMissedTopic={handleDrillTopic}
              onRetrySession={() => handleStartSessionMode(session.completedSummary!.mode)}
              onBackAdaptive={() => handleStartSessionMode('free')}
            />
          </div>
        ) : (
          <div className="mx-auto my-auto flex w-full max-w-[1440px] items-start justify-center gap-5">
            <div className="min-w-0 flex-1">
              <SessionModeBar
                session={{
                  mode: session.mode,
                  targetCount: session.targetCount,
                  results: session.results,
                  parSeconds,
                }}
                subscribeActiveSeconds={telemetry.subscribeActiveSeconds}
                getActiveSeconds={telemetry.getActiveSeconds}
                hasCodeQuestions={hasCodeQuestions}
                onSelectMode={(m) => handleStartSessionMode(m)}
                lang={lang}
              />
              <QuestionCard
                rendered={currentQuestion}
                questionNumber={Math.max(
                  1,
                  submitted ? progress.questionNumber - 1 : progress.questionNumber
                )}
                selectedIndices={selectedIndices}
                submitted={submitted}
                feedback={feedback}
                onSelectOption={handleSelectOption}
                onSubmit={handleSubmit}
                onNext={handleNext}
                onSkipFlag={handleSkipFlag}
                onFlagQuestion={handleFlagCurrentQuestion}
                isFlagged={isQuestionFlagged(flaggedStore, currentQuestion.source)}
                lang={lang}
                subscribeActiveSeconds={telemetry.subscribeActiveSeconds}
                getActiveSeconds={telemetry.getActiveSeconds}
                onOptionHoverStart={telemetry.onOptionHoverStart}
                onOptionHoverEnd={telemetry.onOptionHoverEnd}
                telemetry={lastTelemetry}
                onHintRevealed={handleHintRevealed}
                hintsDisabled={session.mode === 'exam_sim'}
                isExamSim={session.mode === 'exam_sim'}
                redemptionCallout={
                  redemptionState?.instanceKey === currentQuestion.instanceKey
                    ? redemptionState.callout
                    : null
                }
                confidence={currentConfidence}
                onSelectConfidence={(level) =>
                  setConfidenceState({ key: currentQuestion.instanceKey, level })
                }
              />
            </div>

            <ScratchpadDrawer
              isOpen={scratchpadOpen}
              onToggle={() => setScratchpadOpen((prev) => !prev)}
              lang={lang}
            />
          </div>
        )}
      </main>

      {/* Non-blocking storage warning toast */}
      {storageWarning && effectiveView !== 'pools' && (
        <div
          className="fixed bottom-4 right-4 z-50 flex max-w-sm items-start gap-2 rounded-lg border border-[#F59E0B]/40 bg-[#1B1508] px-3.5 py-2.5 text-xs text-[#FDE68A] shadow-lg shadow-black/50"
          role="alert"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="leading-relaxed">{storageWarning}</span>
          <button
            type="button"
            onClick={() => setStorageWarning(null)}
            className="ml-1 shrink-0 text-[#FDE68A]/70 transition-colors hover:text-[#FDE68A]"
            aria-label="Dismiss warning"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Crash marker (reviewer ruling 2026-12-25) + Idea #7 corrupt evidence
          share ONE fixed bottom-right stack so they never overlap. The
          interrupted-restore toast is visible in EVERY view (ruling Q4); the
          corrupt-evidence one stays hidden in the pools view (its export-time
          warning covers that). Neither sits over the Import/Export buttons,
          which live mid-panel. */}
      {(interruptedRestore !== null ||
        (getCorruptStorageEvidence().size > 0 && effectiveView !== 'pools')) && (
        <div className="pointer-events-none fixed bottom-20 right-4 z-50 flex max-w-sm flex-col items-stretch gap-2">
          {/* Interrupted backup restore: rescue file holds the STARTUP
              capture of the mixed state; acknowledging removes ONLY the
              marker key (pinned by test) and dismisses this toast. */}
          {interruptedRestore !== null && (
            <div
              className="pointer-events-auto flex items-start gap-2 rounded-lg border border-[#F59E0B]/40 bg-[#1F150B] px-3.5 py-2.5 text-xs text-[#FCD34D] shadow-lg shadow-black/50"
              role="alert"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="leading-relaxed">
                <span>{t.interruptedRestoreWarning}</span>
                <button
                  type="button"
                  onClick={handleInterruptedRestoreRescue}
                  className="ml-2 inline-flex items-center gap-1 font-medium underline transition-colors hover:text-[#FEE2E2]"
                >
                  <Download className="h-3 w-3" />
                  {t.interruptedRestoreRescueBtn}
                </button>
                <button
                  type="button"
                  onClick={handleInterruptedRestoreAck}
                  className="ml-2 inline-flex items-center gap-1 font-medium underline transition-colors hover:text-[#FEE2E2]"
                >
                  <X className="h-3 w-3" />
                  {t.interruptedRestoreAckBtn}
                </button>
              </div>
            </div>
          )}

          {/* Idea #7: corrupt-at-startup evidence — captured before any loader
              could overwrite it; offered as a SEPARATE rescue file (never part
              of a normal v2 backup). Persistent until reload. */}
          {getCorruptStorageEvidence().size > 0 && effectiveView !== 'pools' && (
            <div
              className="pointer-events-auto flex items-start gap-2 rounded-lg border border-[#EF4444]/40 bg-[#1F0B10] px-3.5 py-2.5 text-xs text-[#FCA5A5] shadow-lg shadow-black/50"
              role="alert"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="leading-relaxed">
                <span>{t.corruptStorageWarning}</span>
                <button
                  type="button"
                  onClick={() =>
                    downloadBackupJson(
                      buildRescueFile(),
                      `elo-drill-rescue-${new Date().toISOString().slice(0, 10)}.json`
                    )
                  }
                  className="ml-2 inline-flex items-center gap-1 font-medium underline transition-colors hover:text-[#FEE2E2]"
                >
                  <Download className="h-3 w-3" />
                  {t.corruptStorageRescueBtn}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {calibrationOpen && (
        <LazyPanelErrorBoundary
          resetKey="calibration"
          message={t.panelLoadError}
          reloadLabel={t.panelReloadBtn}
        >
          <Suspense fallback={null}>
            <CalibrationModal
              isOpen={calibrationOpen}
              onClose={() => setCalibrationOpen(false)}
              consent={calibrationConsent}
              onUpdateConsent={(next) => {
                setCalibrationConsent(next);
                saveCalibrationConsent(next);
              }}
              pool={selectablePool}
              deckId={deckPackMeta?.deckId ?? activeDeckId ?? activePoolTitle}
              deckShareable={
                checkDeckFeatureGate(
                  'calibration',
                  deckPackMeta ?? savedDecks.find((d) => d.id === activeDeckId)?.deckPackMeta,
                  questionProvenance ??
                    savedDecks.find((d) => d.id === activeDeckId)?.questionProvenance,
                  selectablePool
                ).allowed
              }
              cloudPort={DEFAULT_CLOUD_PORT}
              lang={lang}
            />
          </Suspense>
        </LazyPanelErrorBoundary>
      )}

      <footer className="border-t border-[#141C2B] py-3 text-center font-mono text-[11px] text-[#475569]">
        <a
          href="https://github.com/Anas-Jayed/elo-drill"
          target="_blank"
          rel="noopener noreferrer"
          className="text-[#64748B] transition-colors hover:text-[#38BDF8]"
        >
          ELO Drill · Open Source (MIT)
        </a>
        <span className="mx-2 text-[#1E293B]">·</span>
        <button
          type="button"
          onClick={() => setCalibrationOpen(true)}
          className={
            calibrationConsent.enabled
              ? 'font-semibold text-[#34D399] transition-colors hover:text-[#6EE7B7]'
              : 'text-[#64748B] transition-colors hover:text-[#38BDF8]'
          }
        >
          {t.footerPrivacyData(calibrationConsent.enabled)}
        </button>
        <span className="mx-2 text-[#1E293B]">·</span>
        <a
          href={`${import.meta.env.BASE_URL}README/`}
          className="text-[#64748B] transition-colors hover:text-[#38BDF8]"
        >
          {t.footerGuide}
        </a>
      </footer>
    </div>
  );
}
