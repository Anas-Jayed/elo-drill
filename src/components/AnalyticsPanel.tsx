import { useMemo, type ReactNode } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Brain,
  Clock,
  Crosshair,
  EyeOff,
  HelpCircle,
  Sparkles,
  Target,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { computeChapterOverviews, computeMasteryDiagnostics } from '../engine/eloEngine';
import { getDifficultyTier } from '../engine/behaviorTelemetry';
import {
  computeEligibleCalibrationMetrics,
  DEFAULT_UNCALIBRATED_EXAM_OPTIONS,
} from '../engine/psychometrics';
import {
  computePoolQuestionKeys,
  mostMissedTopics,
  type MistakeStore,
} from '../engine/mistakeNotebook';
import type {
  BehavioralState,
  ConceptStatus,
  DifficultyTier,
  PoolQuestion,
  UserProgress,
} from '../types/quiz';
import { UI_TEXT, type Lang } from '../utils/i18n';
import { summarizeStrengths } from '../utils/strengthSummary';

interface AnalyticsPanelProps {
  pool: PoolQuestion[];
  progress: UserProgress;
  mistakeStore: MistakeStore;
  lang: Lang;
  onBack: () => void;
  onDrillTopic: (topic: string) => void;
}

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function eloToMasteryPct(elo: number): number {
  return clampPct(((elo - 850) / 650) * 100);
}

function conceptStatusBadge(
  status: ConceptStatus,
  t: (typeof UI_TEXT)[Lang]
): { label: string; classes: string } {
  const label = t.conceptStatusLabels[status];
  switch (status) {
    case 'retained':
      return { label, classes: 'border-[#10B981]/45 bg-[#0B2620] text-[#34D399]' };
    case 'recovered':
      return { label, classes: 'border-[#14B8A6]/45 bg-[#0A2524] text-[#5EEAD4]' };
    case 'promising':
      return { label, classes: 'border-[#38BDF8]/40 bg-[#0E1E30] text-[#7DD3FC]' };
    case 'recovered_assisted':
      return { label, classes: 'border-[#6366F1]/40 bg-[#151833] text-[#A5B4FC]' };
    case 'needs_review':
      return { label, classes: 'border-[#F59E0B]/45 bg-[#261B0A] text-[#FBBF24]' };
    case 'priority_review':
      return { label, classes: 'border-[#EF4444]/45 bg-[#2A1215] text-[#FCA5A5]' };
    default:
      return { label, classes: 'border-[#243247] bg-[#0F1522] text-[#94A3B8]' };
  }
}

function tierOf(elo: number, lang: Lang): { label: string; classes: string } {
  const t = UI_TEXT[lang];
  const tier: DifficultyTier = getDifficultyTier(elo);
  if (tier === 'easy') {
    return { label: t.diffEasy, classes: 'text-[#34D399]' };
  }
  if (tier === 'medium') {
    return { label: t.diffMedium, classes: 'text-[#FBBF24]' };
  }
  return { label: t.diffHard, classes: 'text-[#F87171]' };
}

function formatConceptId(id: string): string {
  return id.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function KpiCard({
  title,
  icon,
  children,
}: {
  title: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="rounded-lg border border-[#1B2434] bg-[#111827] p-4">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
        {icon}
        <span>{title}</span>
      </div>
      {children}
    </div>
  );
}

function MasteryBar({ pct, color }: { pct: number; color: string }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#1E293B]">
      <div
        className={`h-full rounded-full transition-all duration-300 ${color}`}
        style={{ width: `${Math.max(2, pct)}%` }}
      />
    </div>
  );
}

export function AnalyticsPanel({
  pool,
  progress,
  mistakeStore,
  lang,
  onBack,
  onDrillTopic,
}: AnalyticsPanelProps) {
  const t = UI_TEXT[lang];

  const diagnostics = useMemo(
    () => computeMasteryDiagnostics(pool, progress, DEFAULT_UNCALIBRATED_EXAM_OPTIONS),
    [pool, progress]
  );

  const examPrediction = diagnostics.examPrediction;
  const showReadiness = progress.totalAnswered > 0 && diagnostics.readinessAvailable;

  const eceMetrics = useMemo(
    () => computeEligibleCalibrationMetrics(progress.answerHistory),
    [progress.answerHistory]
  );

  const overallAccuracy =
    progress.totalAnswered > 0
      ? (progress.totalCorrect / progress.totalAnswered) * 100
      : null;

  const behaviorTotal = useMemo(() => {
    let sum = 0;
    for (const count of Object.values(diagnostics.behaviorBreakdown)) {
      sum += count;
    }
    return sum;
  }, [diagnostics.behaviorBreakdown]);

  const rteFocusPct = useMemo(() => {
    if (progress.answerHistory.length === 0) return null;
    let sum = 0;
    for (const entry of progress.answerHistory) {
      if (typeof entry.behavior.rteFocusScore === 'number') {
        sum += entry.behavior.rteFocusScore;
      } else {
        // Fallback for older history records without rteFocusScore
        sum +=
          entry.behavior.state === 'rushed_guess'
            ? 0.15
            : entry.behavior.state === 'distracted_away'
              ? 0.35
              : 1.0;
      }
    }
    return (sum / progress.answerHistory.length) * 100;
  }, [progress.answerHistory]);

  const fluentPct =
    behaviorTotal > 0
      ? (diagnostics.behaviorBreakdown.mastered_fluent / behaviorTotal) * 100
      : null;

  const calibration = diagnostics.calibration;
  const hasCalibration = calibration.samples > 0;
  const biasPp = (calibration.bias * 100).toFixed(1);

  const behaviorRows: Array<{
    state: BehavioralState;
    label: string;
    icon: ReactNode;
    color: string;
  }> = [
    {
      state: 'mastered_fluent',
      label: t.behaviorFluent,
      icon: <Sparkles className="h-3.5 w-3.5 text-[#34D399]" />,
      color: 'bg-[#10B981]',
    },
    {
      state: 'slow_deliberate',
      label: t.behaviorSlow,
      icon: <Clock className="h-3.5 w-3.5 text-[#A78BFA]" />,
      color: 'bg-[#8B5CF6]',
    },
    {
      state: 'struggling_engaged',
      label: t.behaviorStruggling,
      icon: <Brain className="h-3.5 w-3.5 text-[#FBBF24]" />,
      color: 'bg-[#F59E0B]',
    },
    {
      state: 'hesitant_uncertain',
      label: t.behaviorHesitant,
      icon: <HelpCircle className="h-3.5 w-3.5 text-[#7DD3FC]" />,
      color: 'bg-[#38BDF8]',
    },
    {
      state: 'distracted_away',
      label: t.behaviorDistracted,
      icon: <EyeOff className="h-3.5 w-3.5 text-[#F87171]" />,
      color: 'bg-[#EF4444]',
    },
    {
      state: 'rushed_guess',
      label: t.behaviorRushed,
      icon: <Zap className="h-3.5 w-3.5 text-[#FBBF24]" />,
      color: 'bg-[#F59E0B]',
    },
  ];

  // Idea #12: Consolidated weak/strong summary shared with CourseMapPanel
  // (excludes unattempted "New" topics and keeps weak/strong disjoint).
  const chapters = useMemo(() => computeChapterOverviews(pool, progress), [pool, progress]);
  const strengthSummary = useMemo(
    () => summarizeStrengths(chapters, pool, mistakeStore, 6),
    [chapters, pool, mistakeStore]
  );
  const topicDiagByName = useMemo(() => {
    const map = new Map<string, (typeof diagnostics.weakestTopics)[number]>();
    for (const tp of diagnostics.weakestTopics) map.set(tp.topic, tp);
    for (const tp of diagnostics.strongestTopics) {
      if (!map.has(tp.topic)) map.set(tp.topic, tp);
    }
    return map;
  }, [diagnostics.weakestTopics, diagnostics.strongestTopics]);
  const weakTopics = strengthSummary.weakest;
  const strongTopics = strengthSummary.strongest;

  // Deterministic, offline-safe prioritized study recommendations (grounded in
  // the same attempted-only weakTopics list so unattempted "New" chapters are
  // never reported as weak points).
  const offlinePlan = useMemo(() => {
    const lines: string[] = [];
    for (const item of weakTopics.slice(0, 2)) {
      const diag = topicDiagByName.get(item.chapter.topic);
      const accLabel =
        diag && diag.answered > 0 ? `${Math.round(diag.accuracy * 100)}%` : '—';
      lines.push(
        `${t.weakPoints}: ${item.chapter.topic} — ${t.masteryLabel} ${item.chapter.masteryPct}% · ${t.kpiAccuracy} ${accLabel} · ${t.drillTopicBtn}.`
      );
    }
    const weakConcept = diagnostics.weakestConcepts.find((c) => c.attempts > 0);
    if (weakConcept) {
      lines.push(
        `${t.weakestConcepts}: ${formatConceptId(weakConcept.conceptId)} (${t.forgetRiskLabel} ${Math.round((1 - weakConcept.retrievability) * 100)}%).`
      );
    }
    if (behaviorTotal > 0) {
      const distracted =
        (diagnostics.behaviorBreakdown.distracted_away / behaviorTotal) * 100;
      const rushed =
        (diagnostics.behaviorBreakdown.rushed_guess / behaviorTotal) * 100;
      if (distracted > 20) {
        lines.push(`${t.behaviorDistracted} ${Math.round(distracted)}% — ${t.behaviorNoteDistracted}`);
      } else if (rushed > 20) {
        lines.push(`${t.behaviorRushed} ${Math.round(rushed)}% — ${t.behaviorNoteRushed}`);
      }
    }
    if (lines.length === 0) {
      const topStrong = strongTopics[0];
      lines.push(
        progress.totalAnswered === 0 || !topStrong
          ? `${t.historyEmpty}`
          : `${t.strongestTopics}: ${topStrong.chapter.topic} — ${t.masteryLabel} ${topStrong.chapter.masteryPct}%.`
      );
    }
    return lines;
  }, [diagnostics, behaviorTotal, progress.totalAnswered, strongTopics, t, topicDiagByName, weakTopics]);
  const weakConcepts = useMemo(() => {
    // Diagnostics already sort by status-aware remediationPriority (validated recovery suppressed)
    // -> regularized concept offset -> FSRS-6 retrievability. Show attempted concepts first.
    const attempted = diagnostics.weakestConcepts.filter((c) => c.attempts > 0);
    const list = attempted.length > 0 ? attempted : diagnostics.weakestConcepts;
    return list.slice(0, 8).map((c) => ({
      ...c,
      struggleCount: progress.conceptStats[c.conceptId]?.struggleCount ?? 0,
    }));
  }, [diagnostics.weakestConcepts, progress.conceptStats]);

  // Idea #4: "Most missed" rollup — current pool only (topic names also
  // collide across pools), unresolved entries only, computed at render time.
  const mostMissed = useMemo(() => {
    const keys = computePoolQuestionKeys(pool);
    const inPool: MistakeStore = {
      version: 1,
      entries: mistakeStore.entries.filter((e) => keys.has(e.questionKey)),
    };
    return mostMissedTopics(inPool, 5);
  }, [pool, mistakeStore]);

  return (
    <div className="mx-auto w-full max-w-5xl">
      {/* Header */}
      <div className="mb-5 flex items-center justify-between gap-3">
        <h2 className="font-display text-lg font-semibold text-[#F8FAFC]">
          {t.tabAnalytics}
        </h2>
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

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard title={t.kpiReadiness} icon={<Target className="h-3.5 w-3.5 text-[#38BDF8]" />}>
          <div className="flex items-baseline justify-between gap-2">
            <div className="font-mono text-2xl font-bold text-[#F8FAFC] tabular-nums">
              {showReadiness ? `${examPrediction.expectedGrade20.toFixed(1)}/20` : '—'}
            </div>
            {showReadiness && (
              <div
                className="font-mono text-xs font-semibold text-[#6EE7B7] tabular-nums"
                title={t.examExpectedCorrectness}
              >
                {Math.round(diagnostics.readiness)}%
              </div>
            )}
          </div>
          <div className="mt-2">
            <MasteryBar
              pct={showReadiness ? diagnostics.readiness : 0}
              color={
                examPrediction.passProb >= 0.8
                  ? 'bg-[#10B981]'
                  : examPrediction.passProb >= 0.5
                    ? 'bg-[#F59E0B]'
                    : 'bg-[#EF4444]'
              }
            />
          </div>
          {showReadiness ? (
            <div className="mt-1 space-y-0.5 font-mono text-[10px] text-[#64748B] tabular-nums">
              <div>
                {t.examModelRangeLabel}: {examPrediction.rangeLow20.toFixed(1)}–
                {examPrediction.rangeHigh20.toFixed(1)} / 20
              </div>
              <div>
                {t.examPassChanceLabel(Math.round(examPrediction.passProb * 100))} ·{' '}
                {t.examEvidenceLabel}: {t.examEvidenceQuality[examPrediction.evidenceQuality]}
              </div>
              <div title={t.examKnowledgeIndexLabel}>
                {t.examKnowledgeIndexLabel}: {Math.round(diagnostics.knowledgeIndex)}% ·{' '}
                {t.examCoverageLabel(examPrediction.seenConcepts, examPrediction.totalConcepts)}
              </div>
            </div>
          ) : (
            progress.totalAnswered > 0 && (
              <div className="mt-1 text-[10px] text-[#64748B]">{t.examInsufficientEvidence}</div>
            )
          )}
        </KpiCard>

        <KpiCard
          title={t.kpiAccuracy}
          icon={<TrendingUp className="h-3.5 w-3.5 text-[#10B981]" />}
        >
          <div className="font-mono text-2xl font-bold text-[#F8FAFC] tabular-nums">
            {overallAccuracy !== null ? `${Math.round(overallAccuracy)}%` : '—'}
          </div>
          <div className="mt-1 font-mono text-[11px] text-[#64748B] tabular-nums">
            {progress.totalCorrect}/{progress.totalAnswered} ·{' '}
            {t.streakBadge(progress.currentStreak)}
          </div>
        </KpiCard>

        <KpiCard
          title={lang === 'fr' ? 'Calibration des prédictions' : 'Prediction Calibration'}
          icon={<Brain className="h-3.5 w-3.5 text-[#7DD3FC]" />}
        >
          <div className="inline-flex items-center rounded border border-[#38BDF8]/40 bg-[#0E1E30] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#7DD3FC]">
            {lang === 'fr' ? 'Modèle bayésien 3PL-IRT' : 'Bayesian 3PL-IRT'}
          </div>

          {hasCalibration && calibration.samples >= 30 ? (
            <div className="mt-2 space-y-1 font-mono text-[11px] text-[#CBD5E1] tabular-nums">
              <div>
                <span className="text-[#94A3B8]">
                  {lang === 'fr' ? 'Prédit vs Réel' : 'Pred vs Actual'}:
                </span>{' '}
                <span className="font-semibold text-[#7DD3FC]">
                  {(calibration.meanPredicted * 100).toFixed(1)}%
                </span>{' '}
                <span className="text-[#64748B]">vs</span>{' '}
                <span className="font-semibold text-[#F8FAFC]">
                  {(calibration.meanActual * 100).toFixed(1)}%
                </span>
              </div>
              <div>
                <span className="text-[#94A3B8]">
                  {lang === 'fr' ? 'Biais' : 'Bias'}:
                </span>{' '}
                <span className="font-semibold text-[#F8FAFC]">
                  {calibration.bias >= 0 ? `+${biasPp}` : biasPp} pp
                </span>
                {' · '}
                {t.irtBrierShort}:{' '}
                <span className="font-semibold text-[#7DD3FC]">
                  {calibration.brier.toFixed(3)}
                </span>
              </div>
              <div>
                {lang === 'fr' ? 'Essais indépendants' : 'Independent samples'}:{' '}
                <span className="font-semibold text-[#F8FAFC]">
                  {calibration.samples}
                </span>
                {eceMetrics.sampleCount >= 100 && (
                  <>
                    {' · '}
                    {t.eceLabel}:{' '}
                    <span
                      className={`font-semibold ${
                        eceMetrics.ece <= 0.08 ? 'text-[#34D399]' : 'text-[#FBBF24]'
                      }`}
                    >
                      {(eceMetrics.ece * 100).toFixed(1)}%
                    </span>
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="mt-2 space-y-1 font-mono text-[11px] text-[#64748B] tabular-nums">
              <div>
                {lang === 'fr'
                  ? `Données insuffisantes (${calibration.samples}/30)`
                  : `Insufficient calibration data (${calibration.samples}/30)`}
              </div>
            </div>
          )}
        </KpiCard>

        <KpiCard
          title={t.kpiFocus}
          icon={<Crosshair className="h-3.5 w-3.5 text-[#F59E0B]" />}
        >
          <div className="flex items-baseline gap-2">
            <div className="font-mono text-2xl font-bold text-[#F8FAFC] tabular-nums">
              {rteFocusPct !== null ? `${Math.round(rteFocusPct)}%` : '—'}
            </div>
            {rteFocusPct !== null && rteFocusPct >= 90 && (
              <span className="rounded border border-[#10B981]/35 bg-[#0B2620] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[#6EE7B7]">
                RTE ≥ 90%
              </span>
            )}
          </div>
          <div className="mt-2">
            <MasteryBar
              pct={rteFocusPct ?? 0}
              color={
                rteFocusPct !== null && rteFocusPct >= 90
                  ? 'bg-[#10B981]'
                  : rteFocusPct !== null && rteFocusPct >= 75
                    ? 'bg-[#38BDF8]'
                    : 'bg-[#F59E0B]'
              }
            />
          </div>
          <div className="mt-1 font-mono text-[10px] text-[#64748B]">
            {fluentPct !== null
              ? `${t.focusFluentPct} ${Math.round(fluentPct)}% · RTE ${Math.round(rteFocusPct ?? 0)}%`
              : `${t.attemptsLabel}: 0`}
          </div>
        </KpiCard>
      </div>

      {/* Weak vs Strong Points */}
      <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div className="rounded-lg border border-[#1B2434] bg-[#111827] p-4">
          <div className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#F87171]">
            <Crosshair className="h-3.5 w-3.5" />
            <span>
              {t.weakPoints} · {t.weakestTopics}
            </span>
          </div>
          {weakTopics.length === 0 ? (
            <p className="text-xs text-[#64748B]">{t.historyEmpty}</p>
          ) : (
            <div className="space-y-2.5">
              {weakTopics.map(({ chapter, unresolvedMistakes }) => {
                const diag = topicDiagByName.get(chapter.topic);
                const tier = tierOf(chapter.elo, lang);
                const seElo = Math.round(
                  diag?.eapSeElo ?? progress.topicStats[chapter.topic]?.rd ?? 220
                );
                const mastery = chapter.masteryPct;
                const answered = diag?.answered ?? progress.topicStats[chapter.topic]?.answered ?? 0;
                const accuracy = diag?.accuracy ?? 0;
                return (
                  <div key={chapter.topic} className="rounded-md border border-[#1B2434] bg-[#0D131F] p-2.5">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-[#E2E8F0]">
                        {chapter.topic}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className={`text-[10px] font-semibold ${tier.classes}`}>
                          {tier.label}
                        </span>
                        <span
                          className="font-mono text-[10px] text-[#64748B] tabular-nums"
                          title={`${t.eapUncertaintyTitle}: ±${seElo}`}
                        >
                          ±{seElo}
                        </span>
                        <button
                          type="button"
                          onClick={() => onDrillTopic(chapter.topic)}
                          className="rounded border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-2 py-0.5 text-[10px] font-semibold text-[#7DD3FC] transition-colors hover:bg-[#38BDF8]/20"
                        >
                          {t.drillBtn}
                        </button>
                      </div>
                    </div>
                    <MasteryBar
                      pct={mastery}
                      color={mastery < 35 ? 'bg-[#EF4444]' : 'bg-[#F59E0B]'}
                    />
                    <div className="mt-1 font-mono text-[10px] text-[#64748B] tabular-nums">
                      {t.masteryLabel} {mastery}% ·{' '}
                      {answered > 0
                        ? `${Math.round(accuracy * 100)}% (${Math.round(accuracy * answered)}/${answered})`
                        : `${t.kpiAccuracy} —`}
                      {unresolvedMistakes > 0
                        ? ` · ${t.mostMissedCountLabel(unresolvedMistakes)}`
                        : ''}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-[#1B2434] bg-[#111827] p-4">
          <div className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#34D399]">
            <TrendingUp className="h-3.5 w-3.5" />
            <span>
              {t.strongPoints} · {t.strongestTopics}
            </span>
          </div>
          {strongTopics.length === 0 ? (
            <p className="text-xs text-[#64748B]">{t.historyEmpty}</p>
          ) : (
            <div className="space-y-2.5">
              {strongTopics.map(({ chapter }) => {
                const diag = topicDiagByName.get(chapter.topic);
                const mastery = chapter.masteryPct;
                const answered = diag?.answered ?? progress.topicStats[chapter.topic]?.answered ?? 0;
                const accuracy = diag?.accuracy ?? 0;
                return (
                  <div key={chapter.topic} className="rounded-md border border-[#1B2434] bg-[#0D131F] p-2.5">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-[#E2E8F0]">
                        {chapter.topic}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[#64748B] tabular-nums">
                        {answered > 0 ? `${Math.round(accuracy * 100)}%` : '—'}
                      </span>
                    </div>
                    <MasteryBar
                      pct={mastery}
                      color={mastery >= 60 ? 'bg-[#10B981]' : 'bg-[#38BDF8]'}
                    />
                    <div className="mt-1 font-mono text-[10px] text-[#64748B] tabular-nums">
                      {t.masteryLabel} {mastery}% ·{' '}
                      {answered > 0 ? `${Math.round(accuracy * answered)}/${answered}` : '—'}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Most missed (idea #4 notebook rollup — current pool, render-time) */}
      <div className="mt-4 rounded-lg border border-[#1B2434] bg-[#111827] p-4">
        <div className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#FB923C]">
          <Crosshair className="h-3.5 w-3.5" />
          <span>{t.mostMissedTitle}</span>
        </div>
        {mostMissed.length === 0 ? (
          <p className="text-xs text-[#64748B]">{t.mostMissedEmpty}</p>
        ) : (
          <div className="space-y-2">
            {mostMissed.map((row) => (
              <div
                key={row.topic}
                className="flex items-center justify-between gap-2 rounded-md border border-[#1B2434] bg-[#0D131F] p-2.5"
              >
                <span className="truncate text-xs font-medium text-[#E2E8F0]">{row.topic}</span>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-[10px] text-[#FCA5A5] tabular-nums">
                    {t.mostMissedCountLabel(row.misses)}
                  </span>
                  <button
                    type="button"
                    onClick={() => onDrillTopic(row.topic)}
                    className="rounded border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-2 py-0.5 text-[10px] font-semibold text-[#7DD3FC] transition-colors hover:bg-[#38BDF8]/20"
                  >
                    {t.drillBtn}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Weakest Concepts Table */}
      <div className="mt-4 rounded-lg border border-[#1B2434] bg-[#111827] p-4">
        <div className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#FBBF24]">
          <Brain className="h-3.5 w-3.5" />
          <span>{t.weakestConcepts}</span>
        </div>
        {weakConcepts.length === 0 ? (
          <p className="text-xs text-[#64748B]">{t.historyEmpty}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#1B2434] text-[10px] uppercase tracking-wider text-[#64748B]">
                <tr>
                  <th className="px-2 py-1.5 font-medium">Concept</th>
                  <th className="px-2 py-1.5 font-medium">{t.colTopic}</th>
                  <th className="px-2 py-1.5 text-right font-medium">
                    {t.attemptsLabel}
                  </th>
                  <th className="px-2 py-1.5 text-right font-medium">
                    {t.colConceptStatus}
                  </th>
                  <th className="px-2 py-1.5 text-right font-medium">
                    {t.recallLabel}
                  </th>
                  <th className="px-2 py-1.5 text-right font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#141C2B] font-mono tabular-nums">
                {weakConcepts.map((c) => {
                  const statusMeta = conceptStatusBadge(c.status, t);
                  const recallPct = Math.round(c.retrievability * 100);
                  return (
                    <tr key={c.conceptId} className="text-[#CBD5E1]">
                      <td className="px-2 py-1.5 font-sans font-medium text-[#E2E8F0]">
                        {formatConceptId(c.conceptId)}
                        {c.struggleCount > 0 && (
                          <span className="ml-1.5 font-mono text-[10px] text-[#FBBF24]">
                            ↯{c.struggleCount}
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-1.5 font-sans text-[#94A3B8]">
                        {c.topic}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        {c.attempts}
                        {c.independentAttempts !== c.attempts && (
                          <span className="ml-1 text-[10px] text-[#64748B]">
                            ({c.independentAttempts})
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right font-sans">
                        <span
                          className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusMeta.classes}`}
                        >
                          {statusMeta.label}
                        </span>
                      </td>
                      <td className="px-2 py-1.5 text-right text-[#94A3B8]">
                        {recallPct}%
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        <button
                          type="button"
                          onClick={() => onDrillTopic(c.topic)}
                          className="rounded border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-2 py-0.5 font-sans text-[10px] font-semibold text-[#7DD3FC] transition-colors hover:bg-[#38BDF8]/20"
                        >
                          {t.drillTopicBtn}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Behavioral Breakdown */}
      <div className="mt-4 rounded-lg border border-[#1B2434] bg-[#111827] p-4">
        <div className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
          <EyeOff className="h-3.5 w-3.5" />
          <span>{t.behavioralBreakdown}</span>
        </div>
        <div className="space-y-2.5">
          {behaviorRows.map((row) => {
            const count = diagnostics.behaviorBreakdown[row.state];
            const pct = behaviorTotal > 0 ? (count / behaviorTotal) * 100 : 0;
            return (
              <div key={row.state}>
                <div className="mb-1 flex items-center justify-between text-[11px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#CBD5E1]">
                    {row.icon}
                    {row.label}
                  </span>
                  <span className="font-mono text-[#64748B] tabular-nums">
                    {count} · {Math.round(pct)}%
                  </span>
                </div>
                <MasteryBar pct={pct} color={row.color} />
              </div>
            );
          })}
        </div>
      </div>

      {/* Study Plan */}
      <div className="mt-4 rounded-lg border border-[#1B2434] bg-[#111827] p-4">
        <div className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#7DD3FC]">
          <BookOpen className="h-3.5 w-3.5" />
          <span>{t.studyPlan}</span>
        </div>

        <ol className="list-decimal space-y-1.5 pl-5 text-xs leading-relaxed text-[#CBD5E1]">
          {offlinePlan.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ol>

      </div>
    </div>
  );
}