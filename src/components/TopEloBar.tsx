import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  ChevronDown,
  Database,
  Flame,
  History,
  Map as MapIcon,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import { getDifficultyTier } from '../engine/behaviorTelemetry';
import {
  INITIAL_TOPIC_ELO,
  type DifficultyMode,
  type RetryItem,
  type TopicStats,
} from '../types/quiz';
import { UI_TEXT, type Lang } from '../utils/i18n';

interface TopEloBarProps {
  topics: string[];
  topicStats: Record<string, TopicStats>;
  retryQueue: RetryItem[];
  focusTopic: string | null;
  onToggleFocusTopic: (topic: string) => void;
  onOpenPoolModal: () => void;
  poolSize: number;
  seenCount: number;
  totalAnswered: number;
  totalCorrect: number;
  currentStreak: number;
  difficultyMode: DifficultyMode;
  onSetDifficultyMode: (mode: DifficultyMode) => void;
  onOpenAnalytics: () => void;
  onOpenHistory: () => void;
  onOpenCourseMap: () => void;
  analyticsActive: boolean;
  historyActive: boolean;
  courseMapActive: boolean;
  historyCount: number;
  calibrationEnabled?: boolean;
  onOpenCalibration?: () => void;
  lang: Lang;
  onToggleLang: () => void;
}

const DIFFICULTY_MODES: DifficultyMode[] = ['adaptive', 'easy', 'medium', 'hard'];

function getEloBarPercent(elo: number): number {
  const clamped = Math.max(800, Math.min(1600, elo));
  return ((clamped - 800) / 800) * 100;
}

function getEloColorClasses(elo: number): { text: string; bar: string } {
  if (elo >= 1220) {
    return { text: 'text-[#34D399]', bar: 'bg-[#10B981]' };
  }
  if (elo >= 1040) {
    return { text: 'text-[#38BDF8]', bar: 'bg-[#38BDF8]' };
  }
  if (elo <= 920) {
    return { text: 'text-[#F87171]', bar: 'bg-[#EF4444]' };
  }
  return { text: 'text-[#E2E8F0]', bar: 'bg-[#64748B]' };
}

function tierLabel(
  tier: 'easy' | 'medium' | 'hard',
  t: (typeof UI_TEXT)[Lang]
): { label: string; classes: string } {
  if (tier === 'easy') {
    return { label: t.diffEasy, classes: 'text-[#34D399]' };
  }
  if (tier === 'medium') {
    return { label: t.diffMedium, classes: 'text-[#FBBF24]' };
  }
  return { label: t.diffHard, classes: 'text-[#F87171]' };
}

export function TopEloBar({
  topics,
  topicStats,
  retryQueue,
  focusTopic,
  onToggleFocusTopic,
  onOpenPoolModal,
  poolSize,
  seenCount,
  totalAnswered,
  totalCorrect,
  currentStreak,
  difficultyMode,
  onSetDifficultyMode,
  onOpenAnalytics,
  onOpenHistory,
  onOpenCourseMap,
  analyticsActive,
  historyActive,
  courseMapActive,
  historyCount,
  calibrationEnabled = false,
  onOpenCalibration,
  lang,
  onToggleLang,
}: TopEloBarProps) {
  const t = UI_TEXT[lang];
  const headerRef = useRef<HTMLElement | null>(null);

  // Publish live sticky header height via CSS custom property so sticky/fixed
  // side panels (e.g. ScratchpadDrawer) never slide under a wrapped header or
  // an expanded topics drawer.
  useEffect(() => {
    const el = headerRef.current;
    if (!el || typeof document === 'undefined') return;
    const syncHeight = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) {
        document.documentElement.style.setProperty('--top-bar-height', `${h}px`);
      }
    };
    syncHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // Default collapsed on narrow screens or when the drawer would crowd the
  // sticky header (> 6 topics). User's explicit choice always wins.
  const [userExpandedPref, setUserExpandedPref] = useState<boolean | null>(null);
  const isTopicsExpanded =
    userExpandedPref ??
    (topics.length > 0 &&
      topics.length <= 6 &&
      typeof window !== 'undefined' &&
      window.innerWidth >= 768);
  const accuracy =
    totalAnswered > 0 ? Math.round((totalCorrect / totalAnswered) * 100) : null;

  const avgElo =
    topics.length > 0
      ? Math.round(
          topics.reduce(
            (sum, topic) => sum + (topicStats[topic]?.elo ?? INITIAL_TOPIC_ELO),
            0
          ) / topics.length
        )
      : INITIAL_TOPIC_ELO;

  // Idea #3 (Opus ruling b): when no topic has been answered yet, the Topics
  // button shows "New" instead of an average level built from default Elos.
  const anyTopicAnswered = topics.some(
    (topic) => (topicStats[topic]?.answered ?? 0) > 0
  );

  const modeLabel: Record<DifficultyMode, string> = {
    adaptive: t.modeAdaptive,
    easy: t.modeEasy,
    medium: t.modeMedium,
    hard: t.modeHard,
  };

  return (
    <header
      ref={headerRef}
      className="sticky top-0 z-40 isolate border-b border-[#1B2434] bg-[#0B0F17] shadow-md shadow-black/40"
    >
      <div className="mx-auto max-w-6xl px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          {/* Left: Brand + Stats + Streak + Difficulty Mode */}
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onOpenPoolModal}
              className="inline-flex items-center gap-1.5 font-display text-sm font-bold tracking-tight text-[#F8FAFC] transition-colors hover:text-[#38BDF8]"
              title={t.poolImport}
            >
              <span className="h-2 w-2 rounded-full bg-[#38BDF8] shadow-[0_0_8px_rgba(56,189,248,0.75)]" />
              <span>ELO DRILL</span>
            </button>
            <span className="h-3.5 w-px bg-[#1E293B]" aria-hidden="true" />
            <span className="font-mono text-xs text-[#94A3B8] tabular-nums">
              {totalAnswered > 0
                ? `${totalCorrect}/${totalAnswered} (${accuracy}%)`
                : t.answeredZero}
            </span>
            {poolSize > 0 && (
              <span
                className="hidden font-mono text-xs text-[#64748B] tabular-nums sm:inline"
                title="Unique questions seen out of total pool"
              >
                {t.seenLabel(seenCount, poolSize)}
              </span>
            )}
            {currentStreak >= 2 && (
              <motion.span
                key={currentStreak}
                initial={{ scale: 0.85, opacity: 0.7 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ type: 'spring', stiffness: 450, damping: 22 }}
                className="inline-flex items-center gap-1 rounded-md border border-[#F59E0B]/45 bg-[#F59E0B]/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-[#FBBF24] tabular-nums shadow-[0_0_12px_rgba(245,158,11,0.15)]"
                title={t.streakBadge(currentStreak)}
              >
                <Flame className="h-3 w-3" />
                {currentStreak}
              </motion.span>
            )}
            {focusTopic && (
              <button
                type="button"
                onClick={() => onToggleFocusTopic(focusTopic)}
                className="inline-flex items-center gap-1 rounded border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-2 py-0.5 text-xs font-medium text-[#7DD3FC] transition-colors hover:bg-[#38BDF8]/20"
                title="Clear topic filter and return to weakest-Elo rotation"
              >
                <span className="max-w-[140px] truncate">
                  {t.focusPrefix} {focusTopic}
                </span>
                <X className="h-3 w-3 shrink-0" />
              </button>
            )}

            {/* Difficulty Mode segmented control */}
            {poolSize > 0 && (
              <div
                className="flex items-center rounded-md border border-[#1E293B] bg-[#111827] p-0.5"
                role="group"
                aria-label={t.difficultyModeLabel}
                title={t.difficultyModeLabel}
              >
                {DIFFICULTY_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => onSetDifficultyMode(mode)}
                    aria-pressed={difficultyMode === mode}
                    className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                      difficultyMode === mode
                        ? 'bg-[#1B2434] text-[#38BDF8]'
                        : 'text-[#94A3B8] hover:text-[#E2E8F0]'
                    }`}
                  >
                    {modeLabel[mode]}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Right: Course Map + Analytics + History + Topics + Pools + Lang */}
          <div className="flex flex-wrap items-center gap-2">
            {poolSize > 0 && (
              <button
                type="button"
                onClick={onOpenCourseMap}
                aria-pressed={courseMapActive}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                  courseMapActive
                    ? 'border-[#38BDF8]/50 bg-[#38BDF8]/10 text-[#7DD3FC]'
                    : 'border-[#1E293B] bg-[#111827] text-[#CBD5E1] hover:border-[#334155] hover:bg-[#172033] hover:text-[#F8FAFC]'
                }`}
                title={`${t.tabCourseMap} (M)`}
              >
                <MapIcon className="h-3.5 w-3.5" />
                <span className="hidden md:inline">{t.tabCourseMap}</span>
              </button>
            )}

            <button
              type="button"
              onClick={onOpenAnalytics}
              aria-pressed={analyticsActive}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                analyticsActive
                  ? 'border-[#38BDF8]/50 bg-[#38BDF8]/10 text-[#7DD3FC]'
                  : 'border-[#1E293B] bg-[#111827] text-[#CBD5E1] hover:border-[#334155] hover:bg-[#172033] hover:text-[#F8FAFC]'
              }`}
              title={`${t.tabAnalytics} (A)`}
            >
              <BarChart3 className="h-3.5 w-3.5" />
              <span className="hidden md:inline">{t.tabAnalytics}</span>
            </button>

            <button
              type="button"
              onClick={onOpenHistory}
              aria-pressed={historyActive}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                historyActive
                  ? 'border-[#38BDF8]/50 bg-[#38BDF8]/10 text-[#7DD3FC]'
                  : 'border-[#1E293B] bg-[#111827] text-[#CBD5E1] hover:border-[#334155] hover:bg-[#172033] hover:text-[#F8FAFC]'
              }`}
              title={`${t.tabHistory} (H)`}
            >
              <History className="h-3.5 w-3.5" />
              <span className="hidden md:inline">{t.tabHistory}</span>
              {historyCount > 0 && (
                <span className="rounded bg-[#1B2434] px-1 font-mono text-[10px] font-semibold text-[#7DD3FC] tabular-nums">
                  {historyCount}
                </span>
              )}
            </button>

            {topics.length > 0 && (
              <button
                type="button"
                aria-expanded={isTopicsExpanded}
                onClick={() => setUserExpandedPref(!isTopicsExpanded)}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors ${
                  isTopicsExpanded
                    ? 'border-[#334155] bg-[#152033] text-[#F8FAFC]'
                    : 'border-[#1E293B] bg-[#111827] text-[#CBD5E1] hover:border-[#334155] hover:bg-[#172033] hover:text-[#F8FAFC]'
                }`}
                title={
                  isTopicsExpanded
                    ? 'Hide topic Elo ratings'
                    : 'Expand topic Elo ratings & focus selector'
                }
              >
                <span>{t.topicsBtn(topics.length)}</span>
                <span className="font-mono text-[#7DD3FC]">
                  {anyTopicAnswered
                    ? t.avgLevelLabel(tierLabel(getDifficultyTier(avgElo), t).label)
                    : t.levelNew}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 text-[#94A3B8] transition-transform duration-150 ${
                    isTopicsExpanded ? 'rotate-180' : ''
                  }`}
                />
              </button>
            )}

            {onOpenCalibration && (
              <button
                type="button"
                onClick={onOpenCalibration}
                className={
                  calibrationEnabled
                    ? 'inline-flex items-center gap-1.5 rounded-md border border-[#10B981]/60 bg-[#0B2620] px-2.5 py-1 text-xs font-semibold text-[#34D399] shadow-[0_0_12px_rgba(16,185,129,0.2)] transition-colors hover:bg-[#0F332B]'
                    : 'inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-[#111827] px-2 py-1 text-xs font-medium text-[#94A3B8] transition-colors hover:border-[#334155] hover:bg-[#172033] hover:text-[#E2E8F0]'
                }
                title={t.calibrationTitle}
              >
                {calibrationEnabled ? (
                  <span className="h-2 w-2 rounded-full bg-[#34D399]" />
                ) : (
                  <Activity className="h-3.5 w-3.5" />
                )}
                <span className={calibrationEnabled ? '' : 'hidden sm:inline'}>
                  {calibrationEnabled ? t.calibrationPillOn : t.calibrationBtnOff}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={onOpenPoolModal}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-[#111827] px-2.5 py-1 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#334155] hover:bg-[#172033] hover:text-[#F8FAFC]"
              title="Import JSON files, paste raw JSON, or clear progress/pool"
            >
              <Database className="h-3.5 w-3.5 text-[#38BDF8]" />
              <span className="hidden sm:inline">{t.poolImport}</span>
              <span className="font-mono text-[#94A3B8] tabular-nums">
                {poolSize}
              </span>
            </button>

            <button
              type="button"
              onClick={onToggleLang}
              className="inline-flex items-center rounded-md border border-[#1E293B] bg-[#111827] px-2 py-1 font-mono text-[11px] font-semibold text-[#94A3B8] transition-colors hover:border-[#334155] hover:bg-[#172033] hover:text-[#F8FAFC]"
              title={
                lang === 'en'
                  ? 'Passer l’interface en français'
                  : 'Switch interface to English'
              }
            >
              <span className={lang === 'en' ? 'text-[#38BDF8]' : ''}>EN</span>
              <span className="mx-1 text-[#334155]">/</span>
              <span className={lang === 'fr' ? 'text-[#38BDF8]' : ''}>FR</span>
            </button>
          </div>
        </div>

        {/* Collapsible Auto-Detected Topic Elo Strip */}
        {topics.length > 0 && isTopicsExpanded && (
          <div
            className="mt-2.5 max-h-[36vh] overflow-y-auto border-t border-[#161F2E] pt-2.5 pr-1"
            role="group"
            aria-label="Topic Elo ratings"
          >
            <div className="flex flex-wrap gap-1.5">
              {topics.map((topic) => {
                const stat = topicStats[topic] ?? {
                  elo: INITIAL_TOPIC_ELO,
                  answered: 0,
                  correct: 0,
                  lastAskedAt: 0,
                };
                const roundedElo = Math.round(stat.elo);
                const colors = getEloColorClasses(roundedElo);
                const tier = tierLabel(getDifficultyTier(roundedElo), t);
                const rd = typeof stat.rd === 'number' ? Math.round(stat.rd) : 220;
                const isFocused = focusTopic === topic;
                const hasPendingRetry = retryQueue.some((r) => r.topic === topic);
                const pct = getEloBarPercent(roundedElo);
                // Idea #3 (Opus ruling b): an unattempted topic shows "New"
                // instead of presenting the INITIAL_TOPIC_ELO default as an
                // earned level.
                const unattempted = stat.answered === 0;

                return (
                  <button
                    key={topic}
                    type="button"
                    onClick={() => onToggleFocusTopic(topic)}
                    title={
                      unattempted
                        ? `${topic} — ${t.levelNew} · ${stat.correct}/${stat.answered} correct. Click to ${isFocused ? 'unfocus' : 'focus'} this topic.`
                        : `${topic} — ${t.levelLabel(tier.label)} · Elo ${roundedElo} (±${rd} uncertainty) · ${stat.correct}/${stat.answered} correct. Click to ${isFocused ? 'unfocus' : 'focus'} this topic.`
                    }
                    className={`group flex min-w-[124px] flex-1 basis-[140px] max-w-[230px] flex-col gap-1 rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                      isFocused
                        ? 'border-[#38BDF8] bg-[#111D30]'
                        : 'border-[#1B2434] bg-[#0F1522] hover:border-[#2C3A52] hover:bg-[#131B2B]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        className={`truncate text-[11px] font-medium ${
                          isFocused
                            ? 'text-[#F8FAFC]'
                            : 'text-[#CBD5E1] group-hover:text-[#F8FAFC]'
                        }`}
                      >
                        {topic}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        {hasPendingRetry && (
                          <span
                            className="font-mono text-[10px] font-semibold text-[#FBBF24]"
                            aria-label="Retry queued"
                          >
                            ↺
                          </span>
                        )}
                        <span
                          className={`text-[10px] font-semibold ${
                            unattempted ? 'text-[#94A3B8]' : tier.classes
                          }`}
                        >
                          {unattempted ? t.levelNew : t.levelLabel(tier.label)}
                        </span>
                      </div>
                    </div>

                    {/* Slim 800-1600 Elo bar (track stays for unattempted topics, fill hidden) */}
                    <div className="relative h-1 w-full overflow-hidden rounded-xs bg-[#1E293B]">
                      {!unattempted && (
                        <div
                          className={`h-full rounded-xs transition-all duration-200 ${colors.bar}`}
                          style={{ width: `${Math.max(4, pct)}%` }}
                        />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </header>
  );
}