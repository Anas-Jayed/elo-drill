import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Brain,
  Crosshair,
  EyeOff,
  HelpCircle,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Target,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { computeMasteryDiagnostics } from '../engine/eloEngine';
import { getDifficultyTier } from '../engine/behaviorTelemetry';
import {
  computeCalibrationMetrics,
  computeExamReadinessPrediction,
} from '../engine/psychometrics';
import {
  PRETRAINED_SOURCE_REAL,
  REPLAY_BUFFER_CAP,
  type CalibrationMetrics,
} from '../engine/neuralPredictor';
import type {
  BehavioralState,
  DifficultyTier,
  PoolQuestion,
  UserProgress,
} from '../types/quiz';
import { UI_TEXT, type Lang } from '../utils/i18n';

const IRT_WARMUP_SAMPLE_THRESHOLD = 40;

interface AnalyticsPanelProps {
  pool: PoolQuestion[];
  progress: UserProgress;
  lang: Lang;
  onBack: () => void;
  onDrillTopic: (topic: string) => void;
  /** Restores the pristine ASSISTments-09 human-prior neural weights. */
  onResetNeuralModel: () => void;
}

/** True once the model has enough online samples for a meaningful A/B read. */
function hasCalibrationSignal(calibration: CalibrationMetrics): boolean {
  return calibration.samples > 0;
}

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function eloToMasteryPct(elo: number): number {
  return clampPct(((elo - 850) / 650) * 100);
}

function conceptMasteryPct(elo: number): number {
  return clampPct(((elo - 850) / 700) * 100);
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
  lang,
  onBack,
  onDrillTopic,
  onResetNeuralModel,
}: AnalyticsPanelProps) {
  const t = UI_TEXT[lang];
  // Transient confirmation shown after "Reset to Human Prior".
  const [resetNotice, setResetNotice] = useState(false);

  useEffect(() => {
    if (!resetNotice) return;
    const timer = setTimeout(() => setResetNotice(false), 2600);
    return () => clearTimeout(timer);
  }, [resetNotice]);

  const diagnostics = useMemo(
    () => computeMasteryDiagnostics(pool, progress),
    [pool, progress]
  );

  const examPrediction = useMemo(
    () => computeExamReadinessPrediction(pool, progress, 0),
    [pool, progress]
  );

  const eceMetrics = useMemo(
    () => computeCalibrationMetrics(progress.answerHistory),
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
  const hasCalibration = hasCalibrationSignal(calibration);
  const isHumanPrior = calibration.pretrainedSource === PRETRAINED_SOURCE_REAL;
  const effectiveWarmupTarget = isHumanPrior ? 30 : IRT_WARMUP_SAMPLE_THRESHOLD;
  const neuralWarm = calibration.samples < effectiveWarmupTarget;
  const driftGate = calibration.driftGate;
  const driftGuardActive = driftGate >= 0.85;
  const driftPct = Math.round(Math.max(0.15, Math.min(1, driftGate)) * 100);
  const neuralBeatsIrt =
    hasCalibration && calibration.brier <= calibration.irtBrier;

  const handleResetNeural = () => {
    onResetNeuralModel();
    setResetNotice(true);
  };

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

  // Deterministic, offline-safe prioritized study recommendations.
  const offlinePlan = useMemo(() => {
    const lines: string[] = [];
    const weakTopics = diagnostics.weakestTopics.filter(
      (tp) => tp.answered > 0 || pool.some((q) => q.topic === tp.topic)
    );
    for (const tp of weakTopics.slice(0, 2)) {
      lines.push(
        `${t.weakPoints}: ${tp.topic} — ${t.masteryLabel} ${Math.round(eloToMasteryPct(tp.elo))}% · ${t.kpiAccuracy} ${tp.answered > 0 ? `${Math.round(tp.accuracy * 100)}%` : '—'} · ${t.drillTopicBtn}.`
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
      lines.push(
        progress.totalAnswered === 0
          ? `${t.historyEmpty}`
          : `${t.strongestTopics}: ${diagnostics.strongestTopics[0]?.topic ?? '—'} — ${t.masteryLabel} ${Math.round(eloToMasteryPct(diagnostics.strongestTopics[0]?.elo ?? 1000))}%.`
      );
    }
    return lines;
  }, [diagnostics, behaviorTotal, pool, progress.totalAnswered, t]);

  const weakTopics = diagnostics.weakestTopics.slice(0, 6);
  const strongTopics = diagnostics.strongestTopics.slice(0, 6);
  const weakConcepts = useMemo(() => {
    // Top 8 concepts by lowest mastery, boost by struggle count.
    return [...diagnostics.weakestConcepts]
      .map((c) => {
        const struggleCount = progress.conceptStats[c.conceptId]?.struggleCount ?? 0;
        return { ...c, struggleCount };
      })
      .sort((a, b) => {
        const aScore = a.elo - a.struggleCount * 25;
        const bScore = b.elo - b.struggleCount * 25;
        return aScore - bScore;
      })
      .slice(0, 8);
  }, [diagnostics.weakestConcepts, progress.conceptStats]);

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
              {progress.totalAnswered > 0 ? `${Math.round(diagnostics.readiness)}%` : '—'}
            </div>
            {progress.totalAnswered > 0 && (
              <div className="font-mono text-xs font-semibold text-[#6EE7B7] tabular-nums">
                {examPrediction.expectedGrade20.toFixed(1)}/20
              </div>
            )}
          </div>
          <div className="mt-2">
            <MasteryBar
              pct={progress.totalAnswered > 0 ? diagnostics.readiness : 0}
              color={
                diagnostics.readiness >= 70
                  ? 'bg-[#10B981]'
                  : diagnostics.readiness >= 45
                    ? 'bg-[#F59E0B]'
                    : 'bg-[#EF4444]'
              }
            />
          </div>
          {progress.totalAnswered > 0 && (
            <div className="mt-1 font-mono text-[10px] text-[#64748B] tabular-nums">
              95% CI: {examPrediction.ci95Low20.toFixed(1)}–{examPrediction.ci95High20.toFixed(1)} / 20
            </div>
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
          title={t.kpiNeural}
          icon={<Brain className="h-3.5 w-3.5 text-[#7DD3FC]" />}
        >
          {/* Weight provenance */}
          <div
            className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
              isHumanPrior
                ? 'border-[#38BDF8]/40 bg-[#0E1E30] text-[#7DD3FC]'
                : 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FBBF24]'
            }`}
          >
            {isHumanPrior ? t.neuralHumanPriorBadge : t.neuralRandomInitBadge}
          </div>

          {hasCalibration ? (
            <div className="mt-2 space-y-1 font-mono text-[11px] text-[#CBD5E1] tabular-nums">
              {/* Live neural vs IRT-only Brier on this student's own session */}
              <div>
                <span className="text-[#94A3B8]">{t.neuralVsIrtBrier}:</span>{' '}
                <span
                  className={`font-semibold ${neuralBeatsIrt ? 'text-[#34D399]' : 'text-[#FBBF24]'}`}
                >
                  {t.neuralBrierShort}: {calibration.brier.toFixed(3)}
                </span>{' '}
                <span className="text-[#64748B]">vs</span>{' '}
                <span className="font-semibold text-[#7DD3FC]">
                  {t.irtBrierShort}: {calibration.irtBrier.toFixed(3)}
                </span>
              </div>
              <div>
                {t.predAccuracy}:{' '}
                <span className="font-semibold text-[#F8FAFC]">
                  {Math.round(calibration.accuracy * 100)}%
                </span>
                {eceMetrics.sampleCount >= 5 && (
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
              <div>
                {t.samplesTrained}:{' '}
                <span className="font-semibold text-[#F8FAFC]">
                  {calibration.samples}
                </span>
              </div>
            </div>
          ) : (
            <div className="mt-2 font-mono text-[11px] text-[#64748B]">
              {t.samplesTrained}: 0
            </div>
          )}

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <div
              className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                neuralWarm
                  ? 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FBBF24]'
                  : 'border-[#10B981]/40 bg-[#0B2620] text-[#34D399]'
              }`}
              title={t.warmupStatus}
            >
              {isHumanPrior
                ? neuralWarm
                  ? t.adaptingStatus(calibration.samples, effectiveWarmupTarget)
                  : t.personalizedStatus
                : neuralWarm
                  ? t.warmupActive
                  : t.neuralFullMode}
            </div>

            {/* Self-healing IRT-vs-neural drift guard */}
            <div
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                driftGuardActive
                  ? 'border-[#10B981]/40 bg-[#0B2620] text-[#34D399]'
                  : 'border-[#F59E0B]/45 bg-[#261B0A] text-[#FBBF24]'
              }`}
              title={
                driftGuardActive
                  ? `${t.driftGuardLabel}: ${t.driftGuardActive(driftPct)}`
                  : `${t.driftGuardLabel}: ${t.driftGuardDampening(driftPct)}`
              }
            >
              <ShieldCheck className="h-3 w-3" />
              <span>
                {t.driftGuardLabel}:{' '}
                {driftGuardActive
                  ? t.driftGuardActive(driftPct)
                  : t.driftGuardDampening(driftPct)}
              </span>
            </div>

            <div
              className="inline-flex items-center rounded border border-[#1E293B] bg-[#0F1522] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#94A3B8]"
              title={t.replayBufferLabel}
            >
              {t.replayBufferLabel}: {calibration.replaySize}/{REPLAY_BUFFER_CAP}
            </div>
          </div>

          <button
            type="button"
            onClick={handleResetNeural}
            className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#0D1420] px-2 py-1 text-[10px] font-semibold text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:text-[#7DD3FC]"
          >
            <RotateCcw className="h-3 w-3" />
            <span>{t.resetNeuralModel}</span>
          </button>

          {resetNotice && (
            <p className="mt-1.5 font-sans text-[10px] font-medium text-[#6EE7B7]">
              {t.resetNeuralDone}
            </p>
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
              {weakTopics.map((tp) => {
                const tier = tierOf(tp.elo, lang);
                const seElo = Math.round(
                  tp.eapSeElo ?? progress.topicStats[tp.topic]?.rd ?? 220
                );
                const mastery = eloToMasteryPct(tp.elo);
                return (
                  <div key={tp.topic} className="rounded-md border border-[#1B2434] bg-[#0D131F] p-2.5">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-[#E2E8F0]">
                        {tp.topic}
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
                          onClick={() => onDrillTopic(tp.topic)}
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
                      {t.masteryLabel} {Math.round(mastery)}% ·{' '}
                      {tp.answered > 0
                        ? `${Math.round(tp.accuracy * 100)}% (${Math.round(tp.accuracy * tp.answered)}/${tp.answered})`
                        : `${t.kpiAccuracy} —`}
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
              {strongTopics.map((tp) => {
                const mastery = eloToMasteryPct(tp.elo);
                return (
                  <div key={tp.topic} className="rounded-md border border-[#1B2434] bg-[#0D131F] p-2.5">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-[#E2E8F0]">
                        {tp.topic}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[#64748B] tabular-nums">
                        {tp.answered > 0
                          ? `${Math.round(tp.accuracy * 100)}%`
                          : '—'}
                      </span>
                    </div>
                    <MasteryBar
                      pct={mastery}
                      color={mastery >= 60 ? 'bg-[#10B981]' : 'bg-[#38BDF8]'}
                    />
                    <div className="mt-1 font-mono text-[10px] text-[#64748B] tabular-nums">
                      {t.masteryLabel} {Math.round(mastery)}% ·{' '}
                      {Math.round(tp.accuracy * tp.answered)}/{tp.answered}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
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
                    {t.masteryLabel}
                  </th>
                  <th className="px-2 py-1.5 text-right font-medium">
                    {t.recallLabel}
                  </th>
                  <th className="px-2 py-1.5 text-right font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#141C2B] font-mono tabular-nums">
                {weakConcepts.map((c) => {
                  const mastery = conceptMasteryPct(c.elo);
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
                      <td className="px-2 py-1.5 text-right">{c.attempts}</td>
                      <td
                        className={`px-2 py-1.5 text-right font-semibold ${
                          mastery < 35
                            ? 'text-[#F87171]'
                            : mastery < 60
                              ? 'text-[#FBBF24]'
                              : 'text-[#34D399]'
                        }`}
                      >
                        {Math.round(mastery)}%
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