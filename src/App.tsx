import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { AnalyticsPanel } from './components/AnalyticsPanel';
import { CourseMapPanel } from './components/CourseMapPanel';
import { HistoryPanel } from './components/HistoryPanel';
import { PoolManagerModal } from './components/PoolManagerModal';
import { QuestionCard } from './components/QuestionCard';
import { ScratchpadDrawer } from './components/ScratchpadDrawer';
import {
  SessionDebriefCard,
  type SessionDebriefSummary,
} from './components/SessionDebriefCard';
import { SessionModeBar } from './components/SessionModeBar';
import { TopEloBar } from './components/TopEloBar';
import {
  applyAnswerToProgress,
  applySkipToProgress,
  createInitialProgress,
  extractTopics,
  selectBoundedSessionQuestion,
  selectNextQuestion,
  syncProgressWithPool,
} from './engine/eloEngine';
import {
  mergeQuestionPools,
  parseQuestionsJson,
  resolveMatchingCategory,
} from './engine/poolParser';
import {
  buildSeedStore,
  computePoolQuestionKeys,
  emptyMistakeStore,
  historyEntryToNotebookAnswer,
  mergeStores,
  recordAnswer,
  removePoolEntries,
  validateMistakeStore,
  type MistakeStore,
} from './engine/mistakeNotebook';
import {
  clearPersistedPool,
  clearPersistedProgress,
  deleteDeckProgress,
  loadActiveDeckId,
  loadAllDeckProgressSummaries,
  loadDeckProgress,
  loadMistakes,
  loadPersistedPool,
  loadPersistedProgress,
  loadSavedDecks,
  loadSubjectCategories,
  migrateUserProgress,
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

function loadInitialState(): {
  pool: PoolQuestion[];
  sources: ImportedSourceMeta[];
  chapterNotes?: Record<string, string[]>;
  savedDecks: SavedDeck[];
  activeDeckId: string | null;
  progress: UserProgress;
  firstQuestion: RenderedQuestion | null;
  mistakes: MistakeStore;
} {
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
  const persistedProgress = deckProg ?? loadPersistedProgress();
  const progress = persistedProgress
    ? syncProgressWithPool(persistedProgress, persistedPool.questions)
    : createInitialProgress(topics);

  const firstQuestion =
    persistedPool.questions.length > 0
      ? selectNextQuestion(persistedPool.questions, progress, null)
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

  return {
    pool: persistedPool.questions,
    sources: persistedPool.sources,
    chapterNotes: persistedPool.chapterNotes,
    savedDecks,
    activeDeckId,
    progress,
    firstQuestion,
    mistakes,
  };
}

export default function App() {
  const initial = useMemo(() => loadInitialState(), []);

  const [pool, setPool] = useState<PoolQuestion[]>(initial.pool);
  const [sources, setSources] = useState<ImportedSourceMeta[]>(initial.sources);
  const [chapterNotes, setChapterNotes] = useState<Record<string, string[]> | undefined>(
    initial.chapterNotes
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
  const [focusTopic, setFocusTopic] = useState<string | null>(null);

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

  const [hintUsed, setHintUsed] = useState(false);
  const [scratchpadOpen, setScratchpadOpen] = useState(false);
  const [lastTelemetry, setLastTelemetry] = useState<QuestionTelemetry | null>(null);
  const deepLinkAttemptedRef = useRef(false);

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
      if (!globalRes.ok && globalRes.error) setStorageWarning(globalRes.error);
      if (activeDeckId) {
        const deckRes = saveDeckProgress(activeDeckId, progress);
        if (!deckRes.ok && deckRes.error) setStorageWarning(deckRes.error);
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
      category?: string
    ): string => {
      const cleanName = rawName.replace(/\.json$/i, '').trim() || 'Saved Pool';
      const existing = savedDecks.find(
        (d) => d.name.toLowerCase() === cleanName.toLowerCase()
      );
      const deckId =
        existing?.id ?? `deck_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const mergedNotes = mergeChapterNotes(existing?.chapterNotes, notes);
      const resolvedCategory = ensureCategory(category) ?? existing?.category;
      const entry: SavedDeck = {
        id: deckId,
        name: cleanName,
        savedAt: Date.now(),
        questions,
        ...(mergedNotes ? { chapterNotes: mergedNotes } : {}),
        ...(resolvedCategory ? { category: resolvedCategory } : {}),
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
      category?: string
    ) => {
      const mergedNotes = mergeChapterNotes(chapterNotes, incomingNotes);
      let deckId = activeDeckId;
      if (persistAsDeck) {
        const savedId = upsertSavedDeck(incoming, sourceName, mergedNotes, category);
        if (!deckId) {
          deckId = savedId;
          setActiveDeckId(deckId);
          saveActiveDeckId(deckId);
        }
      }
      const { merged, added, updated } = mergeQuestionPools(pool, incoming);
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
      setProgress(syncedProgress);

      if (!currentQuestion && merged.length > 0) {
        const nextQ = selectNextQuestion(
          merged,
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
    [activeDeckId, chapterNotes, currentQuestion, pool, progress, sources, upsertSavedDeck]
  );

  const handleLoadDeck = useCallback(
    (
      incoming: PoolQuestion[],
      deckName: string,
      persistAsDeck = false,
      knownDeckId?: string,
      incomingNotes?: Record<string, string[]>,
      category?: string
    ) => {
      if (activeDeckId && pool.length > 0) {
        const res = saveDeckProgress(activeDeckId, progress);
        if (!res.ok && res.error) setStorageWarning(res.error);
      }

      const targetDeckId = persistAsDeck
        ? upsertSavedDeck(incoming, deckName, incomingNotes, category)
        : (knownDeckId ?? upsertSavedDeck(incoming, deckName, incomingNotes, category));

      const nextSources: ImportedSourceMeta[] = [
        {
          id: `src_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: deckName,
          count: incoming.length,
          importedAt: Date.now(),
        },
      ];

      const restored = loadDeckProgress(targetDeckId);
      const nextProgress = restored
        ? syncProgressWithPool(restored, incoming)
        : createInitialProgress(extractTopics(incoming));

      const saveResult = savePersistedPool({
        questions: incoming,
        sources: nextSources,
        ...(incomingNotes ? { chapterNotes: incomingNotes } : {}),
      });
      const progressRes = savePersistedProgress(nextProgress);
      if (!progressRes.ok && progressRes.error) setStorageWarning(progressRes.error);
      const deckSaveRes = saveDeckProgress(targetDeckId, nextProgress);
      if (!deckSaveRes.ok && deckSaveRes.error) setStorageWarning(deckSaveRes.error);
      saveActiveDeckId(targetDeckId);

      setActiveDeckId(targetDeckId);
      setPool(incoming);
      setSources(nextSources);
      setChapterNotes(incomingNotes);
      setProgress(nextProgress);
      setFocusTopic(null);
      setSession(createFreeSession());

      const nextQ = selectNextQuestion(
        incoming,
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
        storageWarning:
          saveResult.ok && progressRes.ok
            ? undefined
            : (saveResult.error ?? progressRes.error),
      };
    },
    [activeDeckId, pool.length, progress, upsertSavedDeck]
  );

  // Support deep links like ?pool=unistra-l2-c-systemes-fr to launch a community pool directly
  useEffect(() => {
    if (deepLinkAttemptedRef.current || typeof window === 'undefined') return;
    deepLinkAttemptedRef.current = true;
    const requestedPoolId = new URLSearchParams(window.location.search).get('pool')?.trim();
    if (!requestedPoolId) return;

    let cancelled = false;
    fetch(`${import.meta.env.BASE_URL}community/index.json`)
      .then((res) => (res.ok ? res.json() : []))
      .then(async (list: CommunityPoolMeta[]) => {
        if (cancelled || !Array.isArray(list)) return;
        const match = list.find((item) => item.id === requestedPoolId);
        if (!match) return;
        const fileUrl = match.file.startsWith('http')
          ? match.file
          : `${import.meta.env.BASE_URL}${match.file.replace(/^\/+/, '')}`;
        const poolRes = await fetch(fileUrl);
        if (!poolRes.ok || cancelled) return;
        const parsed = parseQuestionsJson(await poolRes.text());
        if (parsed.questions.length > 0 && !cancelled) {
          if (match.lang === 'fr' || match.lang === 'en') {
            setLang(match.lang);
            savePersistedLang(match.lang);
          }
          handleLoadDeck(parsed.questions, match.name, true, undefined, parsed.chapterNotes);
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
    [activeDeckId]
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
        pool,
        freshProgress,
        null,
        freshProgress.difficultyMode
      );
      setCurrentQuestion(nextQ);
      setSelectedIndices([]);
      setSubmitted(false);
      setFeedback(null);
    }
  }, [activeDeckId, pool, topics, mistakeStore]);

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
    if (activeDeckId) deleteDeckProgress(activeDeckId);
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
  }, [activeDeckId]);

  const handleExportBackup = useCallback(() => {
    try {
      const payload = {
        app: 'elo-drill',
        version: 1,
        exportedAt: new Date().toISOString(),
        progress,
        // Idea #4: additive notebook field (older importers ignore unknown keys).
        mistakes: mistakeStore,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `elo-drill-backup-${new Date().toISOString().slice(0, 10)}.elo-backup.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      // Ignore export errors
    }
  }, [progress, mistakeStore]);

  const handleImportBackup = useCallback(
    (rawJson: string): boolean => {
      try {
        const parsed = JSON.parse(rawJson) as {
          progress?: Partial<UserProgress>;
          mistakes?: unknown;
        } & Partial<UserProgress>;
        const candidate = parsed.progress ?? parsed;
        if (!candidate || typeof candidate !== 'object' || !candidate.topicStats) return false;
        // Notebook (idea #4): additive field. Extract + validate BEFORE any
        // progress handling so it never enters UserProgress (migrateUserProgress
        // drops unknown fields anyway — belt and braces).
        const incomingMistakes =
          validateMistakeStore(parsed.mistakes) ??
          validateMistakeStore((candidate as { mistakes?: unknown }).mistakes);
        const progressCandidate: Partial<UserProgress> = { ...candidate };
        delete (progressCandidate as { mistakes?: unknown }).mistakes;
        // Older backups without `mistakes`: rebuild from the imported
        // answerHistory BEFORE syncProgressWithPool prunes (keeps misses that
        // pruning would otherwise drop).
        const importedStore = incomingMistakes ?? buildSeedStore([progressCandidate.answerHistory]);
        // The notebook spans all decks: MERGE, never replace.
        const merged = mergeStores(loadMistakes() ?? mistakeStore, importedStore);
        saveMistakes(merged);
        setMistakeStore(merged);
        const restored = syncProgressWithPool(migrateUserProgress(progressCandidate), pool);
        setProgress(restored);
        savePersistedProgress(restored);
        if (activeDeckId) saveDeckProgress(activeDeckId, restored);
        return true;
      } catch {
        return false;
      }
    },
    [activeDeckId, pool, mistakeStore]
  );

  const handleStartSessionMode = useCallback(
    (mode: StudySessionMode, customTargetCount?: number, overrideTopic?: string | null) => {
      if (pool.length === 0) return;
      const nextTopic = overrideTopic !== undefined ? overrideTopic : mode === 'exam_sim' ? null : focusTopic;
      if (overrideTopic !== undefined || mode === 'exam_sim') {
        setFocusTopic(nextTopic);
      }

      const targetCount =
        customTargetCount ?? targetCountForMode(mode, pool.length);
      const firstQ = selectBoundedSessionQuestion(pool, progress, mode, [], nextTopic);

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
    [focusTopic, pool, progress]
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
    // Mistake notebook (idea #4, Opus ruling): record EVERY valid answer —
    // including correct ones (they can resolve entries). Read back the history
    // entry the engine just wrote so live keys and seeded keys are identical by
    // construction; invalid (spam) attempts carry isValidAttempt:false and are
    // skipped by recordAnswer. Runs in the event callback, never inside a
    // setState updater (StrictMode double-run hazard); a notebook failure can
    // never block the answer.
    try {
      const lastEntry = nextProgress.answerHistory[nextProgress.answerHistory.length - 1];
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
  }, [currentQuestion, hintUsed, progress, selectedIndices, session.mode, submitted, telemetry, mistakeStore]);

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
        ? selectNextQuestion(pool, progress, focusTopic, progress.difficultyMode)
        : selectBoundedSessionQuestion(
            pool,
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
  }, [focusTopic, pool, progress, session, submitted]);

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
        ? selectNextQuestion(pool, nextProgress, focusTopic, nextProgress.difficultyMode)
        : selectBoundedSessionQuestion(
            pool,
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
  }, [currentQuestion, focusTopic, handleNext, pool, progress, session, submitted]);

  const handleToggleFocusTopic = useCallback(
    (topic: string) => {
      const nextFocus = focusTopic === topic ? null : topic;
      setFocusTopic(nextFocus);

      if (!submitted && pool.length > 0) {
        const nextQ = selectNextQuestion(
          pool,
          progress,
          nextFocus,
          progress.difficultyMode
        );
        setCurrentQuestion(nextQ);
        setSelectedIndices([]);
        setFeedback(null);
      }
    },
    [focusTopic, pool, progress, submitted]
  );

  const handleSetDifficultyMode = useCallback((mode: DifficultyMode) => {
    setProgress((prev) => ({ ...prev, difficultyMode: mode }));
  }, []);

  const handleDrillTopic = useCallback(
    (topic: string) => {
      if (pool.length === 0) return;
      setFocusTopic(topic);
      setSession(createFreeSession());
      const nextQ = selectNextQuestion(pool, progress, topic, progress.difficultyMode);
      setCurrentQuestion(nextQ);
      setSelectedIndices([]);
      setSubmitted(false);
      setFeedback(null);
      setLastTelemetry(null);
      setView('quiz');
      window.scrollTo({ top: 0, behavior: 'instant' });
    },
    [pool, progress]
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
        lang={lang}
        onToggleLang={handleToggleLang}
      />

      <main className="relative z-0 flex flex-1 flex-col px-4 py-6 sm:py-8">
        {effectiveView === 'map' ? (
          <CourseMapPanel
            pool={pool}
            progress={progress}
            chapterNotes={chapterNotes}
            lang={lang}
            onBack={() => setView('quiz')}
            onDrillTopic={handleDrillTopic}
            onStabilizeTopic={handleStabilizeTopic}
          />
        ) : effectiveView === 'analytics' ? (
          <AnalyticsPanel
            pool={pool}
            progress={progress}
            mistakeStore={mistakeStore}
            lang={lang}
            onBack={() => setView('quiz')}
            onDrillTopic={handleDrillTopic}
          />
        ) : effectiveView === 'history' ? (
          <HistoryPanel
            answerHistory={progress.answerHistory}
            pool={pool}
            mistakeStore={mistakeStore}
            lang={lang}
            onBack={() => setView('quiz')}
            onClearNotebook={handleClearNotebook}
            onDrillTopic={handleDrillTopic}
          />
        ) : effectiveView === 'pools' || !currentQuestion ? (
          <div className="my-auto w-full">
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
              categories={categories}
              deckProgressSummaries={deckProgressSummaries}
              onAddCategory={handleAddCategory}
              onDeleteCategory={handleDeleteCategory}
              onAssignDeckCategory={handleAssignDeckCategory}
              lang={lang}
              storageWarning={storageWarning}
            />
          </div>
        ) : session.completedSummary ? (
          <div className="my-auto w-full">
            <SessionDebriefCard
              summary={session.completedSummary}
              lang={lang}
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
                  liveSeconds: telemetry.liveActiveSeconds,
                  parSeconds,
                }}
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
                lang={lang}
                liveActiveSeconds={telemetry.liveActiveSeconds}
                onOptionHoverStart={telemetry.onOptionHoverStart}
                onOptionHoverEnd={telemetry.onOptionHoverEnd}
                telemetry={lastTelemetry}
                onHintRevealed={handleHintRevealed}
                hintsDisabled={session.mode === 'exam_sim'}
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
