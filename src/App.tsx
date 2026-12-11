import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { AnalyticsPanel } from './components/AnalyticsPanel';
import { HistoryPanel } from './components/HistoryPanel';
import {
  PoolManagerModal,
} from './components/PoolManagerModal';
import { QuestionCard } from './components/QuestionCard';
import { TopEloBar } from './components/TopEloBar';
import {
  applyAnswerToProgress,
  applySkipToProgress,
  createInitialProgress,
  extractTopics,
  selectNextQuestion,
  syncProgressWithPool,
} from './engine/eloEngine';
import { resetNeuralModelToHumanPrior } from './engine/neuralPredictor';
import { mergeQuestionPools } from './engine/poolParser';
import {
  clearPersistedPool,
  clearPersistedProgress,
  deleteDeckProgress,
  loadActiveDeckId,
  loadDeckProgress,
  loadPersistedPool,
  loadPersistedProgress,
  loadSavedDecks,
  saveActiveDeckId,
  saveDeckProgress,
  savePersistedPool,
  savePersistedProgress,
  saveSavedDecks,
} from './engine/storage';
import { useQuestionTelemetry } from './hooks/useQuestionTelemetry';
import {
  loadPersistedLang,
  savePersistedLang,
  UI_TEXT,
  type Lang,
} from './utils/i18n';
import type {
  DifficultyMode,
  ImportedSourceMeta,
  PoolQuestion,
  QuestionTelemetry,
  RenderedQuestion,
  SavedDeck,
  SubmissionFeedback,
  UserProgress,
} from './types/quiz';

type AppView = 'quiz' | 'pools' | 'analytics' | 'history';

function loadInitialState(): {
  pool: PoolQuestion[];
  sources: ImportedSourceMeta[];
  savedDecks: SavedDeck[];
  activeDeckId: string | null;
  progress: UserProgress;
  firstQuestion: RenderedQuestion | null;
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

  return {
    pool: persistedPool.questions,
    sources: persistedPool.sources,
    savedDecks,
    activeDeckId,
    progress,
    firstQuestion,
  };
}

export default function App() {
  const initial = useMemo(() => loadInitialState(), []);

  const [pool, setPool] = useState<PoolQuestion[]>(initial.pool);
  const [sources, setSources] = useState<ImportedSourceMeta[]>(initial.sources);
  const [savedDecks, setSavedDecks] = useState<SavedDeck[]>(initial.savedDecks);
  const [activeDeckId, setActiveDeckId] = useState<string | null>(initial.activeDeckId);
  const [progress, setProgress] = useState<UserProgress>(initial.progress);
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

  // Whether the pool-provided hint was revealed for the current question
  // instance (recorded into the telemetry snapshot at submit time).
  const [hintUsed, setHintUsed] = useState(false);
  const [lastTelemetry, setLastTelemetry] = useState<QuestionTelemetry | null>(null);

  // Behavioral telemetry for the currently displayed question instance.
  const telemetry = useQuestionTelemetry(
    currentQuestion?.instanceKey ?? null,
    view === 'quiz' && !submitted && pool.length > 0 && currentQuestion !== null
  );

  // A freshly served question instance always starts with an unopened hint.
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

  // Persist progress whenever it changes (both global and per-deck!),
  // surfacing storage quota errors as a non-blocking warning.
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

  const upsertSavedDeck = useCallback(
    (questions: PoolQuestion[], rawName: string): string => {
      const cleanName = rawName.replace(/\.json$/i, '').trim() || 'Saved Pool';
      const existing = savedDecks.find(
        (d) => d.name.toLowerCase() === cleanName.toLowerCase()
      );
      const deckId =
        existing?.id ?? `deck_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const entry: SavedDeck = {
        id: deckId,
        name: cleanName,
        savedAt: Date.now(),
        questions,
      };
      const next = existing
        ? [entry, ...savedDecks.filter((d) => d.id !== existing.id)]
        : [entry, ...savedDecks];
      const saveRes = saveSavedDecks(next);
      if (!saveRes.ok && saveRes.error) setStorageWarning(saveRes.error);
      setSavedDecks(next);
      return deckId;
    },
    [savedDecks]
  );

  const handleImportQuestions = useCallback(
    (incoming: PoolQuestion[], sourceName: string, persistAsDeck = true) => {
      let deckId = activeDeckId;
      if (persistAsDeck) {
        const savedId = upsertSavedDeck(incoming, sourceName);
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
      const saveResult = savePersistedPool({ questions: merged, sources: nextSources });
      const progressRes = savePersistedProgress(syncedProgress);
      if (!progressRes.ok && progressRes.error) setStorageWarning(progressRes.error);
      if (deckId) {
        const deckRes = saveDeckProgress(deckId, syncedProgress);
        if (!deckRes.ok && deckRes.error) setStorageWarning(deckRes.error);
      }

      setPool(merged);
      setSources(nextSources);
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
        setView('quiz');
      }

      return {
        added,
        updated,
        storageWarning:
          saveResult.ok && progressRes.ok ? undefined : (saveResult.error ?? progressRes.error),
      };
    },
    [activeDeckId, currentQuestion, pool, progress, sources, upsertSavedDeck]
  );

  const handleLoadDeck = useCallback(
    (
      incoming: PoolQuestion[],
      deckName: string,
      persistAsDeck = false,
      knownDeckId?: string
    ) => {
      // Save current deck's progress before switching away
      if (activeDeckId && pool.length > 0) {
        const res = saveDeckProgress(activeDeckId, progress);
        if (!res.ok && res.error) setStorageWarning(res.error);
      }

      const targetDeckId = persistAsDeck
        ? upsertSavedDeck(incoming, deckName)
        : (knownDeckId ?? upsertSavedDeck(incoming, deckName));

      const nextSources: ImportedSourceMeta[] = [
        {
          id: `src_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: deckName,
          count: incoming.length,
          importedAt: Date.now(),
        },
      ];

      // Restore this deck's own saved progress if it exists, otherwise start fresh
      const restored = loadDeckProgress(targetDeckId);
      const nextProgress = restored
        ? syncProgressWithPool(restored, incoming)
        : createInitialProgress(extractTopics(incoming));

      const saveResult = savePersistedPool({ questions: incoming, sources: nextSources });
      const progressRes = savePersistedProgress(nextProgress);
      if (!progressRes.ok && progressRes.error) setStorageWarning(progressRes.error);
      const deckSaveRes = saveDeckProgress(targetDeckId, nextProgress);
      if (!deckSaveRes.ok && deckSaveRes.error) setStorageWarning(deckSaveRes.error);
      saveActiveDeckId(targetDeckId);

      setActiveDeckId(targetDeckId);
      setPool(incoming);
      setSources(nextSources);
      setProgress(nextProgress);
      setFocusTopic(null);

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
    setFocusTopic(null);
    setLastTelemetry(null);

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
  }, [activeDeckId, pool, topics]);

  const handleClearPool = useCallback(() => {
    clearPersistedPool();
    clearPersistedProgress();
    if (activeDeckId) deleteDeckProgress(activeDeckId);
    setPool([]);
    setSources([]);
    setActiveDeckId(null);
    saveActiveDeckId(null);
    setProgress(createInitialProgress([]));
    setFocusTopic(null);
    setCurrentQuestion(null);
    setSelectedIndices([]);
    setSubmitted(false);
    setFeedback(null);
    setLastTelemetry(null);
    setView('pools');
  }, [activeDeckId]);

  const handleSelectOption = useCallback(
    (index: number) => {
      if (!currentQuestion || submitted) return;
      if (currentQuestion.isMultiSelect) {
        setSelectedIndices((prev) =>
          prev.includes(index) ? prev.filter((i) => i !== index) : [...prev, index].sort()
        );
      } else {
        setSelectedIndices([index]);
      }
      // Any selection after an existing pick counts as a selection change.
      if (selectedIndices.length > 0) {
        telemetry.recordSelectionChange();
      }
    },
    [currentQuestion, selectedIndices, submitted, telemetry]
  );

  const handleHintRevealed = useCallback(() => {
    setHintUsed(true);
  }, []);

  const handleSubmit = useCallback(() => {
    if (!currentQuestion || submitted || selectedIndices.length === 0) return;
    // Fold the hint reveal into the behavioral snapshot so FSRS-5 can rate the
    // answer as "scaffolded" instead of pure free recall.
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
    setFeedback(result);
    setSubmitted(true);
  }, [currentQuestion, hintUsed, progress, selectedIndices, submitted, telemetry]);

  const handleNext = useCallback(() => {
    if (!submitted || pool.length === 0) return;
    const nextQ = selectNextQuestion(
      pool,
      progress,
      focusTopic,
      progress.difficultyMode
    );
    setCurrentQuestion(nextQ);
    setSelectedIndices([]);
    setSubmitted(false);
    setFeedback(null);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [focusTopic, pool, progress, submitted]);

  const handleSkipFlag = useCallback(() => {
    if (!currentQuestion || pool.length === 0) return;

    if (submitted) {
      handleNext();
      return;
    }

    const nextProgress = applySkipToProgress(progress, currentQuestion);
    setProgress(nextProgress);
    const replacement = selectNextQuestion(
      pool,
      nextProgress,
      focusTopic,
      nextProgress.difficultyMode
    );
    setCurrentQuestion(replacement);
    setSelectedIndices([]);
    setSubmitted(false);
    setFeedback(null);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [currentQuestion, focusTopic, handleNext, pool, progress, submitted]);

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

  const handleOpenAnalytics = useCallback(() => {
    setView((prev) => (prev === 'analytics' ? 'quiz' : 'analytics'));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);

  const handleOpenHistory = useCallback(() => {
    setView((prev) => (prev === 'history' ? 'quiz' : 'history'));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);

  // Restore the pristine ASSISTments-09 human-prior neural weights (topic /
  // concept mastery and answer history are preserved untouched).
  const handleResetNeuralModel = useCallback(() => {
    setProgress((prev) => ({ ...prev, neuralModel: resetNeuralModelToHumanPrior() }));
  }, []);

  // Keyboard shortcuts: 1-4 select/toggle, Enter submit/advance, S skip,
  // A analytics, H history, Escape back to quiz. Ignores form fields and
  // modifier-key combinations.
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
      if (key === 'a' || key === 'A') {
        handleOpenAnalytics();
        return;
      }
      if (key === 'h' || key === 'H') {
        handleOpenHistory();
        return;
      }

      // Quiz-only actions below
      if (view !== 'quiz' || !currentQuestion) return;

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
    handleOpenHistory,
    handleSelectOption,
    handleSubmit,
    handleSkipFlag,
    pool.length,
    submitted,
    view,
  ]);

  const effectiveView: AppView = pool.length === 0 ? 'pools' : view;

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0F17] text-[#E6ECF5]">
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
        onOpenAnalytics={handleOpenAnalytics}
        onOpenHistory={handleOpenHistory}
        analyticsActive={effectiveView === 'analytics'}
        historyActive={effectiveView === 'history'}
        historyCount={progress.answerHistory.length}
        lang={lang}
        onToggleLang={handleToggleLang}
      />

      <main className="relative z-0 flex flex-1 flex-col px-4 py-6 sm:py-8">
        {effectiveView === 'analytics' ? (
          <AnalyticsPanel
            pool={pool}
            progress={progress}
            lang={lang}
            onBack={() => setView('quiz')}
            onDrillTopic={handleDrillTopic}
            onResetNeuralModel={handleResetNeuralModel}
          />
        ) : effectiveView === 'history' ? (
          <HistoryPanel
            answerHistory={progress.answerHistory}
            lang={lang}
            onBack={() => setView('quiz')}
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
              lang={lang}
              storageWarning={storageWarning}
            />
          </div>
        ) : (
          <div className="my-auto w-full">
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