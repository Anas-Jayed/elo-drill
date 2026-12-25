import { useState } from 'react';
import {
  Award,
  Check,
  CheckCircle2,
  ImageDown,
  Play,
  RotateCcw,
  Target,
  TrendingUp,
} from 'lucide-react';
import { motion } from 'motion/react';
import type { StudySessionMode } from '../types/quiz';
import { UI_TEXT, type Lang } from '../utils/i18n';
import {
  buildAbilityCardSvg,
  downloadAbilityCardImage,
  type AbilityShareCardParams,
} from '../utils/shareCard';

export interface SessionDebriefSummary {
  mode: Exclude<StudySessionMode, 'free'>;
  total: number;
  correct: number;
  eloDeltaSum: number;
  fluentCount: number;
  /** Sum of Wise & Kong (2005) × Baker (2004) continuous RTE focus scores (0..1 per item). */
  rteFocusSum?: number;
  /** Sum of Maris & van der Maas (2012) Signed Residual Time scores (-1..+1 per item). */
  srtSum?: number;
  rescuedConcepts: number;
  missedTopics: string[];
}

interface SessionDebriefCardProps {
  summary: SessionDebriefSummary;
  lang: Lang;
  abilityCardData?: Omit<AbilityShareCardParams, 'lang'>;
  onDrillMissedTopic: (topic: string) => void;
  onRetrySession: () => void;
  onBackAdaptive: () => void;
}

export function SessionDebriefCard({
  summary,
  lang,
  abilityCardData,
  onDrillMissedTopic,
  onRetrySession,
  onBackAdaptive,
}: SessionDebriefCardProps) {
  const t = UI_TEXT[lang];
  const [cardSaved, setCardSaved] = useState(false);

  const handleDownloadCard = async () => {
    if (!abilityCardData) return;
    try {
      const svg = buildAbilityCardSvg({ ...abilityCardData, lang });
      await downloadAbilityCardImage(
        svg,
        `elo-drill-ability-${new Date().toISOString().slice(0, 10)}`
      );
      setCardSaved(true);
      setTimeout(() => setCardSaved(false), 2000);
    } catch {
      // Download unavailable
    }
  };
  const accuracyPct = summary.total > 0 ? Math.round((summary.correct / summary.total) * 100) : 0;
  const focusPct =
    summary.total > 0
      ? Math.round(
          ((summary.rteFocusSum !== undefined ? summary.rteFocusSum : summary.fluentCount) /
            summary.total) *
            100
        )
      : 0;
  const isValidEffort = summary.total > 0 && focusPct >= 90;
  const gradeOutOf20 =
    summary.total > 0 ? ((summary.correct / summary.total) * 20).toFixed(1).replace(/\.0$/, '') : '0';
  const srtFormatted =
    typeof summary.srtSum === 'number'
      ? `${summary.srtSum >= 0 ? '+' : ''}${summary.srtSum.toFixed(1)}`
      : null;

  const title =
    summary.mode === 'exam_sim'
      ? t.debriefTitleExam
      : summary.mode === 'code_blitz'
        ? t.debriefTitleCode
        : t.debriefTitleSprint;

  const topMissedTopic = summary.missedTopics[0] ?? null;

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.98, y: 10 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={{ duration: 0.22, ease: 'easeOut' }}
      className="mx-auto w-full max-w-2xl rounded-2xl border border-[#243247] bg-[#111827]/95 p-6 shadow-2xl shadow-black/50"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1B2434] pb-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#38BDF8]/40 bg-[#0E1E30] text-[#38BDF8]">
            <Award className="h-5 w-5" />
          </div>
          <div>
            <h2 className="font-display text-lg font-bold text-[#F8FAFC]">{title}</h2>
            <p className="font-mono text-xs text-[#94A3B8] tabular-nums">
              {summary.correct}/{summary.total} ({accuracyPct}%)
            </p>
          </div>
        </div>

        {summary.mode === 'exam_sim' && (
          <div className="rounded-xl border border-[#10B981]/40 bg-[#0B2620] px-4 py-2 text-right">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[#6EE7B7]">
              {t.debriefGradeLabel}
            </div>
            <div className="font-mono text-2xl font-bold text-[#ECFDF5] tabular-nums">
              {gradeOutOf20}
              <span className="text-sm font-medium text-[#6EE7B7]"> / 20</span>
            </div>
          </div>
        )}

        {summary.mode === 'code_blitz' && srtFormatted !== null && (
          <div className="rounded-xl border border-[#38BDF8]/40 bg-[#0E1E30] px-4 py-2 text-right">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[#7DD3FC]">
              {t.debriefSrtLabel}
            </div>
            <div className="font-mono text-2xl font-bold text-[#F0F9FF] tabular-nums">
              {srtFormatted}
              <span className="text-sm font-medium text-[#7DD3FC]"> / {summary.total}</span>
            </div>
          </div>
        )}
      </div>

      {/* KPI Row */}
      <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-[#1B2434] bg-[#0B101A] p-3.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#94A3B8]">
            <TrendingUp className="h-3.5 w-3.5 text-[#38BDF8]" />
            <span>{t.debriefEloDelta}</span>
          </div>
          <div
            className={`mt-1 font-mono text-xl font-bold tabular-nums ${
              summary.eloDeltaSum >= 0 ? 'text-[#34D399]' : 'text-[#F87171]'
            }`}
          >
            {summary.eloDeltaSum >= 0 ? `+${summary.eloDeltaSum}` : summary.eloDeltaSum}
          </div>
        </div>

        <div className="rounded-xl border border-[#1B2434] bg-[#0B101A] p-3.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#94A3B8]">
            <Target className="h-3.5 w-3.5 text-[#FBBF24]" />
            <span>{t.debriefFocusLabel}</span>
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span
              className={`font-mono text-xl font-bold tabular-nums ${
                isValidEffort ? 'text-[#34D399]' : 'text-[#F8FAFC]'
              }`}
            >
              {focusPct}%
            </span>
            {isValidEffort && (
              <span className="rounded border border-[#10B981]/35 bg-[#0B2620] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[#6EE7B7]">
                RTE ≥ 90%
              </span>
            )}
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-[#64748B] tabular-nums">
            {t.debriefFluentSub(summary.fluentCount, summary.total)}
          </div>
        </div>

        <div className="rounded-xl border border-[#1B2434] bg-[#0B101A] p-3.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#94A3B8]">
            <CheckCircle2 className="h-3.5 w-3.5 text-[#34D399]" />
            <span>{t.debriefRescued}</span>
          </div>
          <div className="mt-1 font-mono text-xl font-bold text-[#34D399] tabular-nums">
            {summary.rescuedConcepts}
          </div>
        </div>
      </div>

      {/* Missed topics chips */}
      {summary.missedTopics.length > 0 && (
        <div className="mt-5">
          <p className="mb-2 text-xs font-medium text-[#94A3B8]">{t.weakPoints}:</p>
          <div className="flex flex-wrap gap-1.5">
            {summary.missedTopics.map((tp) => (
              <button
                key={tp}
                type="button"
                onClick={() => onDrillMissedTopic(tp)}
                className="inline-flex items-center gap-1 rounded-md border border-[#F59E0B]/40 bg-[#261B0A] px-2.5 py-1 text-xs font-medium text-[#FDE68A] transition-colors hover:border-[#FBBF24]"
              >
                <Play className="h-3 w-3" />
                <span>{tp}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Actions */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-2.5 border-t border-[#1B2434] pt-4">
        <button
          type="button"
          onClick={onBackAdaptive}
          className="rounded-lg border border-[#243247] bg-[#0F1522] px-3.5 py-2 text-xs font-semibold text-[#CBD5E1] transition-colors hover:border-[#334155] hover:text-[#F8FAFC]"
        >
          {t.debriefBackAdaptive}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {abilityCardData && (
            <button
              type="button"
              onClick={() => void handleDownloadCard()}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
                cardSaved
                  ? 'border-[#10B981]/50 bg-[#0B2620] text-[#34D399]'
                  : 'border-[#38BDF8]/40 bg-[#0E1E30] text-[#7DD3FC] hover:bg-[#132942]'
              }`}
            >
              {cardSaved ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <ImageDown className="h-3.5 w-3.5" />
              )}
              <span>{cardSaved ? t.abilityCardSaved : t.downloadAbilityCardBtn}</span>
            </button>
          )}
          {topMissedTopic && (
            <button
              type="button"
              onClick={() => onDrillMissedTopic(topMissedTopic)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#F59E0B] px-3.5 py-2 text-xs font-semibold text-[#0B0F17] transition-colors hover:bg-[#FBBF24]"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{t.debriefDrillMissed}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onRetrySession}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#38BDF8] px-4 py-2 text-xs font-semibold text-[#071019] transition-colors hover:bg-[#7DD3FC]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{t.debriefRetrySession}</span>
          </button>
        </div>
      </div>
    </motion.div>
  );
}
