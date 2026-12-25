import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Copy,
  Download,
  EyeOff,
  Flag,
  RotateCcw,
  X,
} from 'lucide-react';
import type { AnswerHistoryEntry, BehavioralState, PoolQuestion } from '../types/quiz';
import {
  buildFlaggedFixPrompt,
  type FlaggedQuestionStore,
} from '../engine/flaggedQuestions';
import {
  computePoolQuestionKeys,
  questionKey,
  type MistakeStore,
} from '../engine/mistakeNotebook';
import { FormatCodeText } from '../utils/formatCodeText';
import { UI_TEXT, type Lang } from '../utils/i18n';
import { buildAnkiTsv } from '../utils/studyExports';

interface HistoryPanelProps {
  answerHistory: AnswerHistoryEntry[];
  pool: PoolQuestion[];
  mistakeStore: MistakeStore;
  flaggedStore?: FlaggedQuestionStore;
  lang: Lang;
  onBack: () => void;
  onClearNotebook: () => void;
  onUnflagQuestion?: (qKey: string) => void;
  onClearFlagged?: () => void;
  onDrillTopic: (topic: string) => void;
}

type StatusFilter = 'all' | 'missed' | 'struggled' | 'distracted';

function matchesStatus(entry: AnswerHistoryEntry, filter: StatusFilter): boolean {
  switch (filter) {
    case 'missed':
      return !entry.isCorrect;
    case 'struggled':
      return (
        entry.behavior.state === 'struggling_engaged' ||
        entry.behavior.state === 'hesitant_uncertain'
      );
    case 'distracted':
      return entry.behavior.state === 'distracted_away';
    case 'all':
    default:
      return true;
  }
}

function behaviorPillClasses(state: BehavioralState): string {
  switch (state) {
    case 'mastered_fluent':
      return 'border-[#10B981]/40 bg-[#0B2620] text-[#6EE7B7]';
    case 'slow_deliberate':
      return 'border-[#8B5CF6]/40 bg-[#1C1430] text-[#C4B5FD]';
    case 'struggling_engaged':
      return 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FDE68A]';
    case 'hesitant_uncertain':
      return 'border-[#38BDF8]/40 bg-[#0E1E30] text-[#7DD3FC]';
    case 'distracted_away':
      return 'border-[#EF4444]/40 bg-[#281118] text-[#FCA5A5]';
    case 'rushed_guess':
      return 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FBBF24]';
  }
}

function tierClasses(tier: AnswerHistoryEntry['difficultyTier']): string {
  if (tier === 'easy') return 'border-[#10B981]/40 bg-[#0B2620] text-[#34D399]';
  if (tier === 'medium') return 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FBBF24]';
  return 'border-[#EF4444]/40 bg-[#281118] text-[#F87171]';
}

export function HistoryPanel({
  answerHistory,
  pool,
  mistakeStore,
  flaggedStore,
  lang,
  onBack,
  onClearNotebook,
  onUnflagQuestion,
  onClearFlagged,
  onDrillTopic,
}: HistoryPanelProps) {
  const t = UI_TEXT[lang];
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [topicFilter, setTopicFilter] = useState<string>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedFlagPrompt, setCopiedFlagPrompt] = useState(false);
  // Mistake notebook (idea #4): current pool by default, "All decks" toggle;
  // entries outside the active pool cannot be drilled.
  const [notebookScope, setNotebookScope] = useState<'pool' | 'all'>('pool');
  const [showResolved, setShowResolved] = useState(false);

  const poolKeys = useMemo(() => computePoolQuestionKeys(pool), [pool]);
  const notebookEntries = useMemo(() => {
    const scoped =
      notebookScope === 'pool'
        ? mistakeStore.entries.filter((e) => poolKeys.has(e.questionKey))
        : mistakeStore.entries;
    const visible = showResolved ? scoped : scoped.filter((e) => e.resolvedAtMs === undefined);
    // Unresolved first, then most recently missed (same order as capEntries).
    return [...visible].sort(
      (a, b) =>
        Number(a.resolvedAtMs !== undefined) - Number(b.resolvedAtMs !== undefined) ||
        b.lastMissedAtMs - a.lastMissedAtMs
    );
  }, [mistakeStore, notebookScope, showResolved, poolKeys]);

  const newestFirst = useMemo(() => [...answerHistory].reverse(), [answerHistory]);

  const topics = useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const entry of answerHistory) {
      if (!seen.has(entry.topic)) {
        seen.add(entry.topic);
        ordered.push(entry.topic);
      }
    }
    return ordered;
  }, [answerHistory]);

  const filtered = useMemo(
    () =>
      newestFirst.filter(
        (entry) =>
          matchesStatus(entry, statusFilter) &&
          (topicFilter === 'all' || entry.topic === topicFilter)
      ),
    [newestFirst, statusFilter, topicFilter]
  );

  const statusPills: Array<{ id: StatusFilter; label: string }> = [
    { id: 'all', label: t.historyAll },
    { id: 'missed', label: t.historyMissed },
    { id: 'struggled', label: t.historyStruggled },
    { id: 'distracted', label: t.historyDistracted },
  ];

  const behaviorLabel: Record<BehavioralState, string> = {
    mastered_fluent: t.behaviorFluent,
    slow_deliberate: t.behaviorSlow,
    struggling_engaged: t.behaviorStruggling,
    hesitant_uncertain: t.behaviorHesitant,
    distracted_away: t.behaviorDistracted,
    rushed_guess: t.behaviorRushed,
  };

  const tierLabel = (tier: AnswerHistoryEntry['difficultyTier']): string =>
    tier === 'easy' ? t.diffEasy : tier === 'medium' ? t.diffMedium : t.diffHard;

  const unresolvedMistakeQuestions = useMemo(() => {
    const unresolvedKeys = new Set(
      mistakeStore.entries
        .filter((e) => e.resolvedAtMs === undefined)
        .map((e) => e.questionKey)
    );
    const matching = pool.filter((q) =>
      unresolvedKeys.has(questionKey(q.question, q.options, q.codeSnippet ?? undefined))
    );
    return { matching, unresolvedKeys };
  }, [mistakeStore, pool]);

  const poolFlaggedEntries = useMemo(() => {
    if (!flaggedStore) return [];
    return flaggedStore.entries.filter((e) => poolKeys.has(e.questionKey));
  }, [flaggedStore, poolKeys]);

  const handleCopyFlagFixPrompt = async () => {
    if (poolFlaggedEntries.length === 0) return;
    try {
      const prompt = buildFlaggedFixPrompt(poolFlaggedEntries, pool, lang);
      await navigator.clipboard.writeText(prompt);
      setCopiedFlagPrompt(true);
      setTimeout(() => setCopiedFlagPrompt(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleExportAnkiMistakes = () => {
    if (unresolvedMistakeQuestions.matching.length === 0) return;
    try {
      const tsv = buildAnkiTsv(unresolvedMistakeQuestions.matching, {
        lang,
        includeHeaders: true,
        includeHint: true,
        mistakeKeys: unresolvedMistakeQuestions.unresolvedKeys,
      });
      const blob = new Blob([tsv], { type: 'text/tab-separated-values;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `elo-drill-mistakes-anki-${new Date().toISOString().slice(0, 10)}.tsv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      // Export unavailable in this browser context
    }
  };

  const handleExport = () => {
    try {
      const blob = new Blob([JSON.stringify(answerHistory, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `elo-drill-history-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      // Export unavailable in this browser context
    }
  };

  return (
    <div className="mx-auto w-full max-w-5xl">
      {/* Header */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-display text-lg font-semibold text-[#F8FAFC]">
          {t.historyTitle}
          <span className="ml-2 font-mono text-sm font-normal text-[#64748B] tabular-nums">
            {answerHistory.length}
          </span>
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExportAnkiMistakes}
            disabled={unresolvedMistakeQuestions.matching.length === 0}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:bg-[#172033] hover:text-[#F8FAFC] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5 text-[#7DD3FC]" />
            <span>{t.exportAnkiMistakesBtn}</span>
          </button>
          <button
            type="button"
            onClick={handleExport}
            disabled={answerHistory.length === 0}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#334155] hover:bg-[#172033] hover:text-[#F8FAFC] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{t.exportJson}</span>
          </button>
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#334155] hover:bg-[#172033] hover:text-[#F8FAFC]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{t.backToPractice}</span>
            <kbd className="rounded border border-[#1E293B] bg-[#0F1522] px-1 font-mono text-[10px] text-[#64748B]">
              Esc
            </kbd>
          </button>
        </div>
      </div>

      {/* Flagged questions (idea #11): locally excluded + copyable LLM fix prompt */}
      {flaggedStore && poolFlaggedEntries.length > 0 && (
        <section className="mb-5 rounded-lg border border-[#EF4444]/30 bg-[#140E16] p-3.5">
          <div className="mb-2.5 flex flex-wrap items-center gap-2">
            <h3 className="inline-flex items-center gap-1.5 font-display text-sm font-semibold text-[#FECACA]">
              <Flag className="h-3.5 w-3.5 text-[#F87171]" />
              <span>{t.flaggedSectionTitle}</span>
              <span className="font-mono text-xs font-normal text-[#94A3B8] tabular-nums">
                {poolFlaggedEntries.length}
              </span>
            </h3>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyFlagFixPrompt()}
                className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  copiedFlagPrompt
                    ? 'border-[#10B981]/50 bg-[#0B2620] text-[#34D399]'
                    : 'border-[#38BDF8]/40 bg-[#0E1E30] text-[#7DD3FC] hover:bg-[#132942]'
                }`}
              >
                {copiedFlagPrompt ? (
                  <Check className="h-3 w-3" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                <span>
                  {copiedFlagPrompt ? t.flaggedCopyFixDone : t.flaggedCopyFixBtn}
                </span>
              </button>
              {onClearFlagged && (
                <button
                  type="button"
                  onClick={onClearFlagged}
                  className="inline-flex items-center gap-1 rounded-md border border-[#1E293B] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#94A3B8] transition-colors hover:border-[#EF4444]/40 hover:text-[#FCA5A5]"
                >
                  <X className="h-3 w-3" />
                  <span>{t.flaggedClearAllBtn}</span>
                </button>
              )}
            </div>
          </div>
          <ul className="space-y-2">
            {poolFlaggedEntries.map((entry) => (
              <li
                key={entry.questionKey}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#241926] bg-[#0B0F17] px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-medium text-[#E2E8F0]">
                      {entry.label}
                    </span>
                    <span className="rounded border border-[#EF4444]/35 bg-[#281118] px-1.5 py-0.5 font-mono text-[10px] text-[#FCA5A5]">
                      {entry.reason === 'wrong_answer'
                        ? t.flagReasonWrong
                        : entry.reason === 'ambiguous'
                          ? t.flagReasonAmbiguous
                          : entry.reason === 'typo'
                            ? t.flagReasonTypo
                            : t.flagReasonOutdated}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-[#64748B]">
                    {entry.questionId} · {entry.topic}
                    {entry.note ? ` · "${entry.note}"` : ''}
                  </div>
                </div>
                {onUnflagQuestion && (
                  <button
                    type="button"
                    onClick={() => onUnflagQuestion(entry.questionKey)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-[#243247] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:text-[#F8FAFC]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>{t.flaggedUnflagBtn}</span>
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Mistake notebook (idea #4): permanent, compact, pool-scoped */}
      <section className="mb-5 rounded-lg border border-[#1B2434] bg-[#0C1322] p-3.5">
        <div className="mb-2.5 flex flex-wrap items-center gap-2">
          <h3 className="font-display text-sm font-semibold text-[#F8FAFC]">
            {t.notebookTitle}
            <span className="ml-2 font-mono text-xs font-normal text-[#64748B] tabular-nums">
              {notebookEntries.length}
            </span>
          </h3>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            <div className="flex items-center gap-0.5 rounded-md border border-[#1B2434] bg-[#090D15] p-0.5">
              <button
                type="button"
                onClick={() => setNotebookScope('pool')}
                aria-pressed={notebookScope === 'pool'}
                className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                  notebookScope === 'pool'
                    ? 'bg-[#1B2434] text-[#38BDF8]'
                    : 'text-[#94A3B8] hover:text-[#E2E8F0]'
                }`}
              >
                {t.notebookScopePool}
              </button>
              <button
                type="button"
                onClick={() => setNotebookScope('all')}
                aria-pressed={notebookScope === 'all'}
                className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                  notebookScope === 'all'
                    ? 'bg-[#1B2434] text-[#38BDF8]'
                    : 'text-[#94A3B8] hover:text-[#E2E8F0]'
                }`}
              >
                {t.notebookScopeAll}
              </button>
              <button
                type="button"
                onClick={() => setShowResolved((v) => !v)}
                aria-pressed={showResolved}
                className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                  showResolved
                    ? 'bg-[#1B2434] text-[#38BDF8]'
                    : 'text-[#94A3B8] hover:text-[#E2E8F0]'
                }`}
              >
                {t.notebookShowResolved}
              </button>
            </div>
            <button
              type="button"
              onClick={onClearNotebook}
              disabled={mistakeStore.entries.length === 0}
              className="inline-flex items-center gap-1 rounded-md border border-[#1E293B] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#94A3B8] transition-colors hover:border-[#EF4444]/40 hover:text-[#FCA5A5] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <X className="h-3 w-3" />
              <span>{t.notebookClear}</span>
            </button>
          </div>
        </div>

        {notebookEntries.length === 0 ? (
          <p className="text-xs text-[#64748B]">{t.notebookEmpty}</p>
        ) : (
          <ul className="space-y-2">
            {notebookEntries.map((entry) => {
              const inPool = poolKeys.has(entry.questionKey);
              return (
                <li
                  key={entry.questionKey}
                  className="rounded-md border border-[#1B2434] bg-[#090D15] px-3 py-2"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-[#E2E8F0]">
                      {entry.label}
                    </span>
                    {entry.resolvedAtMs !== undefined ? (
                      <span className="shrink-0 rounded border border-[#10B981]/40 bg-[#0B2620] px-1.5 py-0.5 text-[10px] font-semibold text-[#34D399]">
                        {t.notebookResolvedBadge}
                      </span>
                    ) : (
                      <span className="shrink-0 rounded border border-[#EF4444]/40 bg-[#281118] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#FCA5A5] tabular-nums">
                        {t.notebookMissesLabel(entry.missCount)}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => onDrillTopic(entry.topic)}
                      disabled={!inPool}
                      title={!inPool ? t.notebookOutOfPool : undefined}
                      className="shrink-0 rounded border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-2 py-0.5 text-[10px] font-semibold text-[#7DD3FC] transition-colors hover:bg-[#38BDF8]/20 disabled:cursor-not-allowed disabled:border-[#1E293B] disabled:bg-transparent disabled:text-[#475569]"
                    >
                      {t.drillBtn}
                    </button>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-[#64748B] tabular-nums">
                    <span>{entry.topic}</span>
                    <span>
                      {t.notebookLastMissed}: {new Date(entry.lastMissedAtMs).toLocaleString()}
                    </span>
                    {entry.resolvedAtMs !== undefined && (
                      <span>
                        {t.notebookResolvedOn}: {new Date(entry.resolvedAtMs).toLocaleString()}
                      </span>
                    )}
                    {!inPool && <span className="text-[#475569]">· {t.notebookOutOfPool}</span>}
                  </div>
                  {entry.lastWrongOptions.length > 0 && (
                    <ul className="mt-1.5 space-y-1">
                      {entry.lastWrongOptions.map((opt, idx) => (
                        <li
                          key={idx}
                          className="flex items-start gap-1.5 rounded border border-[#EF4444]/25 bg-[#281118]/40 px-2 py-1 text-[11px] text-[#FCA5A5]"
                        >
                          <X className="mt-0.5 h-2.5 w-2.5 shrink-0" />
                          <span className="flex-1 leading-snug">{opt}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Filter Bar */}
      {answerHistory.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-md border border-[#1B2434] bg-[#090D15] p-0.5">
            {statusPills.map((pill) => (
              <button
                key={pill.id}
                type="button"
                onClick={() => setStatusFilter(pill.id)}
                aria-pressed={statusFilter === pill.id}
                className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  statusFilter === pill.id
                    ? 'bg-[#1B2434] text-[#38BDF8]'
                    : 'text-[#94A3B8] hover:text-[#E2E8F0]'
                }`}
              >
                {pill.label}
              </button>
            ))}
          </div>
          <select
            value={topicFilter}
            onChange={(e) => setTopicFilter(e.target.value)}
            aria-label={t.filterByTopic}
            className="rounded-md border border-[#1E293B] bg-[#111827] px-2 py-1.5 text-xs text-[#CBD5E1] focus:border-[#38BDF8] focus:outline-none"
          >
            <option value="all">{t.allTopics}</option>
            {topics.map((topic) => (
              <option key={topic} value={topic}>
                {topic}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Empty state */}
      {answerHistory.length === 0 ? (
        <div className="rounded-lg border border-dashed border-[#243247] bg-[#090D15] px-4 py-10 text-center text-xs text-[#64748B]">
          {t.historyEmpty}
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed border-[#243247] bg-[#090D15] px-4 py-10 text-center text-xs text-[#64748B]">
          {t.historyEmpty}
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((entry) => {
            const isExpanded = expandedId === entry.id;
            const activeSecs = Math.round(entry.telemetry.activeTimeMs / 1000);
            const predictedPct = Math.round(entry.predictedProb * 100);
            return (
              <div
                key={entry.id}
                className="overflow-hidden rounded-lg border border-[#1B2434] bg-[#111827]"
              >
                {/* Collapsed header row */}
                <button
                  type="button"
                  onClick={() => setExpandedId(isExpanded ? null : entry.id)}
                  aria-expanded={isExpanded}
                  className="flex w-full flex-wrap items-center gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-[#151E30]"
                >
                  {entry.isCorrect ? (
                    <Check className="h-4 w-4 shrink-0 text-[#34D399]" />
                  ) : (
                    <X className="h-4 w-4 shrink-0 text-[#F87171]" />
                  )}
                  <span className="font-mono text-xs font-semibold text-[#64748B] tabular-nums">
                    Q{entry.questionNumber}
                  </span>
                  <span className="truncate text-xs font-medium text-[#E2E8F0]">
                    {entry.topic}
                  </span>
                  <span
                    className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${tierClasses(entry.difficultyTier)}`}
                  >
                    {tierLabel(entry.difficultyTier)}
                  </span>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${behaviorPillClasses(entry.behavior.state)}`}
                  >
                    {entry.behavior.state === 'distracted_away' && (
                      <EyeOff className="h-2.5 w-2.5" />
                    )}
                    {behaviorLabel[entry.behavior.state]}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-3 font-mono text-[10px] text-[#64748B] tabular-nums">
                    <span>{activeSecs}s</span>
                    <span
                      title={t.predictedVsActual}
                      className={
                        entry.isCorrect ? 'text-[#34D399]' : 'text-[#F87171]'
                      }
                    >
                      {predictedPct}% → {entry.isCorrect ? '✓' : '✗'}
                    </span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 text-[#475569] transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                    />
                  </span>
                </button>

                {/* Expanded detail */}
                {isExpanded && (
                  <div className="space-y-3 border-t border-[#1B2434] px-3.5 py-3">
                    <p className="text-sm leading-relaxed text-[#E2E8F0]">
                      <FormatCodeText text={entry.questionText} />
                    </p>

                    {entry.codeSnippet && (
                      <div className="overflow-x-auto rounded-md border border-[#1B2434] bg-[#070B12] p-3">
                        <pre className="whitespace-pre font-mono text-xs leading-5 text-[#CBD5E1]">
                          {entry.codeSnippet}
                        </pre>
                      </div>
                    )}

                    <div className="space-y-1.5">
                      {entry.options.map((opt, idx) => {
                        const selected = entry.selectedIndices.includes(idx);
                        const correct = entry.correctIndices.includes(idx);
                        let classes =
                          'border-[#1B2434] bg-[#0C111C] text-[#64748B]';
                        let tag: string | null = null;
                        if (correct && selected) {
                          classes =
                            'border-[#10B981]/60 bg-[#0B2620] text-[#D1FAE5]';
                          tag = t.correctAnswer;
                        } else if (correct) {
                          classes =
                            'border-[#10B981]/40 border-dashed bg-[#0A1F1C] text-[#A7F3D0]';
                          tag = t.correctAnswer;
                        } else if (selected) {
                          classes =
                            'border-[#EF4444]/50 bg-[#281118] text-[#FEE2E2]';
                          tag = t.yourAnswer;
                        }
                        return (
                          <div
                            key={idx}
                            className={`flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs ${classes}`}
                          >
                            <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border border-current/30 font-mono text-[10px] tabular-nums">
                              {idx + 1}
                            </span>
                            <span className="flex-1 leading-snug">
                              <FormatCodeText text={opt} />
                            </span>
                            {tag && (
                              <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide">
                                {tag}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <div className="rounded-md border border-[#1B2434] bg-[#0C1322] p-3">
                      <p className="text-xs leading-relaxed text-[#94A3B8]">
                        <FormatCodeText text={entry.explanation} />
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-[#64748B] tabular-nums">
                      <span>
                        {t.predictedVsActual}: {predictedPct}% ·{' '}
                        {entry.isCorrect ? '✓' : '✗'}
                      </span>
                      <span>
                        Elo {entry.eloDelta >= 0 ? `+${entry.eloDelta}` : entry.eloDelta}
                      </span>
                      <span>{t.activeTimeLabel(activeSecs)}</span>
                      <span>{new Date(entry.timestamp).toLocaleString()}</span>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}