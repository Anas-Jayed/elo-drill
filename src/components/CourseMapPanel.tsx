import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Calendar,
  Check,
  ChevronDown,
  Crosshair,
  Download,
  FileText,
  ImageDown,
  Play,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { computeChapterOverviews } from '../engine/eloEngine';
import type { MistakeStore } from '../engine/mistakeNotebook';
import {
  computeExamReadinessPrediction,
  DEFAULT_UNCALIBRATED_EXAM_OPTIONS,
} from '../engine/psychometrics';
import type { ChapterOverview, PoolQuestion, UserProgress } from '../types/quiz';
import {
  computeExamCountdown,
  getTodayIsoDate,
  isValidExamDate,
} from '../utils/examCountdown';
import { FormatCodeText } from '../utils/formatCodeText';
import { UI_TEXT, type Lang } from '../utils/i18n';
import {
  buildAnkiTsv,
  buildPrintableCheatSheetHtml,
  selectWeakQuestionsForExport,
} from '../utils/studyExports';
import {
  buildAbilityCardSvg,
  buildAbilityShareText,
  downloadAbilityCardImage,
} from '../utils/shareCard';
import { summarizeStrengths } from '../utils/strengthSummary';
import { tierLabel } from '../utils/tierLabel';

interface CourseMapPanelProps {
  pool: PoolQuestion[];
  progress: UserProgress;
  mistakeStore?: MistakeStore;
  chapterNotes?: Record<string, string[]>;
  poolTitle?: string;
  examDate?: string | null;
  onSetExamDate?: (examDate: string | null) => void;
  lang: Lang;
  onBack: () => void;
  onDrillTopic: (topic: string) => void;
  onStabilizeTopic: (topic: string) => void;
}

function tierBadge(
  tier: ChapterOverview['tier'],
  t: (typeof UI_TEXT)[Lang]
): { label: string; classes: string } {
  switch (tier) {
    case 'mastered':
      return {
        label: t.tierMastered,
        classes: 'border-[#10B981]/45 bg-[#0B2620] text-[#34D399]',
      };
    case 'ready':
      return {
        label: t.tierReady,
        classes: 'border-[#38BDF8]/45 bg-[#0E1E30] text-[#7DD3FC]',
      };
    case 'learning':
      return {
        label: t.tierLearning,
        classes: 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FBBF24]',
      };
    default:
      return {
        label: t.tierNew,
        classes: 'border-[#243247] bg-[#0F1522] text-[#94A3B8]',
      };
  }
}

export function CourseMapPanel({
  pool,
  progress,
  mistakeStore,
  chapterNotes,
  poolTitle,
  examDate = null,
  onSetExamDate,
  lang,
  onBack,
  onDrillTopic,
  onStabilizeTopic,
}: CourseMapPanelProps) {
  const t = UI_TEXT[lang];
  const chapters = useMemo(() => computeChapterOverviews(pool, progress), [pool, progress]);
  const strengthSummary = useMemo(
    () => summarizeStrengths(chapters, pool, mistakeStore, 3),
    [chapters, pool, mistakeStore]
  );
  const examNow = useMemo(
    () =>
      computeExamReadinessPrediction(
        pool,
        progress,
        0,
        DEFAULT_UNCALIBRATED_EXAM_OPTIONS
      ),
    [pool, progress]
  );
  const examIn7d = useMemo(
    () =>
      computeExamReadinessPrediction(
        pool,
        progress,
        7,
        DEFAULT_UNCALIBRATED_EXAM_OPTIONS
      ),
    [pool, progress]
  );
  const [todayKey, setTodayKey] = useState<string>(() => getTodayIsoDate());
  const [dateDraft, setDateDraft] = useState<string>(() => examDate ?? '');

  useEffect(() => {
    setDateDraft(examDate ?? '');
  }, [examDate]);

  useEffect(() => {
    const id = window.setInterval(() => {
      const next = getTodayIsoDate();
      setTodayKey((prev) => (prev === next ? prev : next));
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  const handleExamDateChange = (rawValue: string) => {
    setDateDraft(rawValue);
    if (!onSetExamDate) return;
    if (rawValue === '') {
      onSetExamDate(null);
      return;
    }
    if (isValidExamDate(rawValue)) {
      onSetExamDate(rawValue);
    }
  };

  const handleExamDateBlur = () => {
    const committed = examDate ?? '';
    if (dateDraft !== committed) {
      setDateDraft(committed);
    }
  };

  const handleClearExamDate = () => {
    setDateDraft('');
    onSetExamDate?.(null);
  };

  const countdown = useMemo(
    () => computeExamCountdown(examDate),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [examDate, todayKey]
  );
  const examOnDate = useMemo(
    () =>
      countdown && countdown.status !== 'passed'
        ? computeExamReadinessPrediction(
            pool,
            progress,
            countdown.predictionDays,
            DEFAULT_UNCALIBRATED_EXAM_OPTIONS
          )
        : null,
    [countdown, pool, progress]
  );
  const countdownPillClasses = !countdown
    ? ''
    : countdown.status === 'passed'
      ? 'border-[#334155] bg-[#111827] text-[#94A3B8]'
      : countdown.daysUntilExam <= 3
        ? 'border-[#EF4444]/45 bg-[#281118] text-[#FCA5A5]'
        : countdown.daysUntilExam <= 14
          ? 'border-[#F59E0B]/45 bg-[#261B0A] text-[#FDE68A]'
          : 'border-[#38BDF8]/45 bg-[#0E1E30] text-[#7DD3FC]';
  const countdownPillText = !countdown
    ? null
    : countdown.status === 'today'
      ? t.examCountdownToday
      : countdown.status === 'upcoming'
        ? t.examCountdownUpcoming(countdown.daysUntilExam)
        : t.examCountdownPassed(Math.abs(countdown.daysUntilExam));
  const [openRecapTopic, setOpenRecapTopic] = useState<string | null>(null);
  const [ankiNotice, setAnkiNotice] = useState<string | null>(null);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [cardSaved, setCardSaved] = useState(false);

  const shareCardParams = useMemo(
    () => ({
      poolTitle: poolTitle || 'ELO Drill',
      examNow,
      examIn7d,
      chapters,
      totalAnswered: progress.totalAnswered,
      lang,
      shareUrl:
        typeof window !== 'undefined'
          ? `${window.location.origin}${window.location.pathname}`
          : undefined,
    }),
    [poolTitle, examNow, examIn7d, chapters, progress.totalAnswered, lang]
  );

  const handleCopyAbilitySummary = async () => {
    try {
      const text = buildAbilityShareText(shareCardParams);
      await navigator.clipboard.writeText(text);
      setCopiedSummary(true);
      setTimeout(() => setCopiedSummary(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleDownloadAbilityCard = async () => {
    try {
      const svg = buildAbilityCardSvg(shareCardParams);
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

  const handleExportAnki = () => {
    if (pool.length === 0) return;
    try {
      const selection = selectWeakQuestionsForExport(pool, progress, mistakeStore);
      const tsv = buildAnkiTsv(selection.questions, {
        lang,
        includeHeaders: true,
        includeHint: true,
        mistakeKeys: selection.mistakeKeys,
      });
      const blob = new Blob([tsv], { type: 'text/tab-separated-values;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `elo-drill-anki-${new Date().toISOString().slice(0, 10)}.tsv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setAnkiNotice(t.ankiExportedNotice(selection.questions.length, selection.mode === 'weak'));
      setTimeout(() => setAnkiNotice(null), 2600);
    } catch {
      // Export unavailable in this browser context
    }
  };

  const handleOpenCheatSheet = () => {
    if (pool.length === 0) return;
    try {
      const html = buildPrintableCheatSheetHtml({
        pool,
        progress,
        mistakeStore,
        chapterNotes,
        examPrediction: examNow,
        lang,
        title: poolTitle || 'ELO Drill',
      });
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const win = window.open(url, '_blank', 'noopener,noreferrer');
      if (!win) {
        const a = document.createElement('a');
        a.href = url;
        a.download = `elo-drill-cheatsheet-${new Date().toISOString().slice(0, 10)}.html`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      // Export unavailable in this browser context
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
      className="mx-auto w-full max-w-5xl"
    >
      {/* Header */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-semibold text-[#F8FAFC]">
            {t.courseMapTitle}
          </h2>
          <p className="mt-0.5 text-xs text-[#94A3B8]">{t.courseMapSubtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExportAnki}
            disabled={pool.length === 0}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-[#111827] px-2.5 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:bg-[#172033] hover:text-[#F8FAFC] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {ankiNotice ? (
              <Check className="h-3.5 w-3.5 text-[#34D399]" />
            ) : (
              <Download className="h-3.5 w-3.5 text-[#7DD3FC]" />
            )}
            <span>{ankiNotice ?? t.exportAnkiBtn}</span>
          </button>
          <button
            type="button"
            onClick={handleOpenCheatSheet}
            disabled={pool.length === 0}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-[#111827] px-2.5 py-1.5 text-xs font-medium text-[#CBD5E1] transition-colors hover:border-[#38BDF8]/50 hover:bg-[#172033] hover:text-[#F8FAFC] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <FileText className="h-3.5 w-3.5 text-[#7DD3FC]" />
            <span>{t.exportCheatSheetBtn}</span>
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

      {/* Optional per-deck Exam Countdown (J-X) picker before first answer */}
      {progress.totalAnswered === 0 && pool.length > 0 && onSetExamDate && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#1E293B] bg-[#0F172A]/90 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Calendar className="h-3.5 w-3.5 text-[#7DD3FC]" />
            <label
              htmlFor="course-map-exam-date"
              className="font-medium text-[#E2E8F0]"
            >
              {t.examDateLabel}
            </label>
            {countdown && countdownPillText ? (
              <span
                className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${countdownPillClasses}`}
              >
                {countdownPillText}
              </span>
            ) : (
              <span className="text-[11px] text-[#64748B]">{t.examCountdownEmptyHint}</span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <input
              id="course-map-exam-date"
              type="date"
              min="1970-01-01"
              max="2100-12-31"
              value={dateDraft}
              onChange={(e) => handleExamDateChange(e.target.value)}
              onBlur={handleExamDateBlur}
              className="rounded-md border border-[#243247] bg-[#0B1220] px-2 py-1 font-mono text-xs text-[#E2E8F0] focus:border-[#38BDF8]/60 focus:outline-none [color-scheme:dark]"
            />
            {examDate && (
              <button
                type="button"
                onClick={handleClearExamDate}
                className="inline-flex items-center gap-1 rounded-md border border-[#243247] bg-[#0B1220] px-2 py-1 text-[11px] text-[#94A3B8] transition-colors hover:border-[#334155] hover:text-[#F8FAFC]"
                title={t.examDateClearBtn}
              >
                <X className="h-3 w-3" />
                <span>{t.examDateClearBtn}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Blueprint-stratified Bayesian exam predictive distribution (Today vs +7 days vs Exam Day J-X) */}
      {progress.totalAnswered > 0 && (
        <div className="mb-4 rounded-xl border border-[#1E293B] bg-[#0F172A]/90 px-4 py-3">
          {/* Exam Countdown (J-X) bar */}
          {onSetExamDate && (
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-[#1E293B]/70 pb-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Calendar className="h-3.5 w-3.5 text-[#7DD3FC]" />
                <label
                  htmlFor="course-map-exam-date"
                  className="font-medium text-[#CBD5E1]"
                >
                  {t.examDateLabel}
                </label>
                {countdown && countdownPillText && (
                  <span
                    className={`inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${countdownPillClasses}`}
                  >
                    {countdownPillText}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  id="course-map-exam-date"
                  type="date"
                  min="1970-01-01"
                  max="2100-12-31"
                  value={dateDraft}
                  onChange={(e) => handleExamDateChange(e.target.value)}
                  onBlur={handleExamDateBlur}
                  className="rounded-md border border-[#243247] bg-[#0B1220] px-2 py-1 font-mono text-xs text-[#E2E8F0] focus:border-[#38BDF8]/60 focus:outline-none [color-scheme:dark]"
                />
                {examDate && (
                  <button
                    type="button"
                    onClick={handleClearExamDate}
                    className="inline-flex items-center gap-1 rounded-md border border-[#243247] bg-[#0B1220] px-2 py-1 text-[11px] text-[#94A3B8] transition-colors hover:border-[#334155] hover:text-[#F8FAFC]"
                    title={t.examDateClearBtn}
                  >
                    <X className="h-3 w-3" />
                    <span>{t.examDateClearBtn}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[#7DD3FC]">
                {t.examProjectionTitle}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[#64748B] tabular-nums">
                {t.examModelRangeLabel} · 3PL-IRT EAP × FSRS-6
              </div>
            </div>
            {examNow.evidenceQuality === 'insufficient' ? (
              <div className="max-w-xs text-left text-[11px] text-[#94A3B8] sm:text-right">
                {t.examInsufficientEvidence}
              </div>
            ) : (
              <div className="grid w-full grid-cols-1 gap-2.5 font-mono tabular-nums sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:gap-4">
                <div className="text-left sm:text-right">
                  <div className="text-[10px] uppercase tracking-wider text-[#94A3B8]">
                    {t.examProjectionNow}
                  </div>
                  <div className="text-base font-bold text-[#ECFDF5]">
                    {examNow.expectedGrade20.toFixed(1)}
                    <span className="text-xs font-normal text-[#6EE7B7]"> / 20</span>{' '}
                    <span className="text-xs font-normal text-[#64748B]">
                      [{examNow.rangeLow20.toFixed(1)}–{examNow.rangeHigh20.toFixed(1)}]
                    </span>
                  </div>
                  <div className="text-[10px] text-[#6EE7B7]">
                    {t.examPassChanceLabel(Math.round(examNow.passProb * 100))}
                  </div>
                </div>
                <div className="hidden h-7 w-px bg-[#1E293B] sm:block" />
                <div className="border-t border-[#1E293B]/60 pt-2.5 text-left sm:border-t-0 sm:pt-0 sm:text-right">
                  <div className="text-[10px] uppercase tracking-wider text-[#94A3B8]">
                    {t.examProjectionIn7d}
                  </div>
                  <div className="text-base font-bold text-[#FDE68A]">
                    {examIn7d.expectedGrade20.toFixed(1)}
                    <span className="text-xs font-normal text-[#FBBF24]"> / 20</span>{' '}
                    <span className="text-xs font-normal text-[#64748B]">
                      [{examIn7d.rangeLow20.toFixed(1)}–{examIn7d.rangeHigh20.toFixed(1)}]
                    </span>
                  </div>
                  <div className="text-[10px] text-[#FBBF24]">
                    {t.examPassChanceLabel(Math.round(examIn7d.passProb * 100))}
                  </div>
                </div>
                {countdown && countdown.status !== 'passed' && examOnDate && (
                  <>
                    <div className="hidden h-7 w-px bg-[#1E293B] sm:block" />
                    <div className="border-t border-[#1E293B]/60 pt-2.5 text-left sm:border-t-0 sm:pt-0 sm:text-right">
                      <div className="text-[10px] uppercase tracking-wider text-[#7DD3FC]">
                        {t.examProjectionOnExamDay(countdown.daysUntilExam)}
                      </div>
                      <div className="text-base font-bold text-[#E0F2FE]">
                        {examOnDate.expectedGrade20.toFixed(1)}
                        <span className="text-xs font-normal text-[#7DD3FC]"> / 20</span>{' '}
                        <span className="text-xs font-normal text-[#64748B]">
                          [{examOnDate.rangeLow20.toFixed(1)}–{examOnDate.rangeHigh20.toFixed(1)}]
                        </span>
                      </div>
                      <div className="text-[10px] text-[#7DD3FC]">
                        {t.examPassChanceLabel(Math.round(examOnDate.passProb * 100))}
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[#1E293B]/70 pt-2">
            <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10px] text-[#64748B] tabular-nums">
              <span>{t.examCoverageLabel(examNow.seenConcepts, examNow.totalConcepts)}</span>
              <span>
                {t.examEvidenceLabel}: {t.examEvidenceQuality[examNow.evidenceQuality]}
              </span>
              {examNow.isShortened && examNow.examLength > 0 && (
                <span className="text-[#FBBF24]">{t.examShortForm(examNow.examLength)}</span>
              )}
              {examIn7d.insufficientRetentionData && (
                <span className="text-[#FBBF24]">{t.examRetentionUnavailable}</span>
              )}
              {examOnDate &&
                examOnDate.insufficientRetentionData &&
                !examIn7d.insufficientRetentionData && (
                  <span className="text-[#7DD3FC]">{t.examDateRetentionHint}</span>
                )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyAbilitySummary()}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                  copiedSummary
                    ? 'border-[#10B981]/50 bg-[#0B2620] text-[#34D399]'
                    : 'border-[#243247] bg-[#0B1220] text-[#94A3B8] hover:border-[#38BDF8]/50 hover:text-[#E2E8F0]'
                }`}
              >
                {copiedSummary ? (
                  <Check className="h-3 w-3" />
                ) : (
                  <Share2 className="h-3 w-3" />
                )}
                <span>{copiedSummary ? t.shareSummaryCopied : t.shareSummaryBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleDownloadAbilityCard()}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                  cardSaved
                    ? 'border-[#10B981]/50 bg-[#0B2620] text-[#34D399]'
                    : 'border-[#38BDF8]/40 bg-[#0E1E30] text-[#7DD3FC] hover:bg-[#132942]'
                }`}
              >
                {cardSaved ? (
                  <Check className="h-3 w-3" />
                ) : (
                  <ImageDown className="h-3 w-3" />
                )}
                <span>{cardSaved ? t.abilityCardSaved : t.downloadAbilityCardBtn}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Idea #12: Consolidated Weak vs Strong Points Strip (shared with AnalyticsPanel) */}
      {strengthSummary.attemptedCount > 0 && (
        <div className="mb-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="rounded-xl border border-[#1E293B] bg-[#0D1320] px-3.5 py-3">
            <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#F87171]">
              <Crosshair className="h-3.5 w-3.5" />
              <span>{t.weakPoints}</span>
            </div>
            {strengthSummary.weakest.length === 0 ? (
              <p className="text-xs text-[#64748B]">—</p>
            ) : (
              <div className="space-y-1.5">
                {strengthSummary.weakest.map(({ chapter, unresolvedMistakes }) => (
                  <div
                    key={chapter.topic}
                    className="flex items-center justify-between gap-2 rounded-md border border-[#1B2434] bg-[#090E18] px-2.5 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-[#E2E8F0]">
                        {chapter.topic}
                      </span>
                      <span className="font-mono text-[10px] text-[#94A3B8] tabular-nums">
                        {chapter.masteryPct}%
                        {unresolvedMistakes > 0
                          ? ` · ${t.mostMissedCountLabel(unresolvedMistakes)}`
                          : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => onDrillTopic(chapter.topic)}
                      className="shrink-0 rounded border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-2 py-0.5 text-[10px] font-semibold text-[#7DD3FC] transition-colors hover:bg-[#38BDF8]/20"
                    >
                      {t.drillBtn}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-[#1E293B] bg-[#0D1320] px-3.5 py-3">
            <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#34D399]">
              <TrendingUp className="h-3.5 w-3.5" />
              <span>{t.strongPoints}</span>
            </div>
            {strengthSummary.strongest.length === 0 ? (
              <p className="text-xs text-[#64748B]">—</p>
            ) : (
              <div className="space-y-1.5">
                {strengthSummary.strongest.map(({ chapter }) => (
                  <div
                    key={chapter.topic}
                    className="flex items-center justify-between gap-2 rounded-md border border-[#1B2434] bg-[#090E18] px-2.5 py-1.5 text-xs"
                  >
                    <span className="truncate font-medium text-[#E2E8F0]">
                      {chapter.topic}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] font-semibold text-[#34D399] tabular-nums">
                      {chapter.masteryPct}%
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Chapter Cards */}
      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        {chapters.map((ch, idx) => {
          const badge = tierBadge(ch.tier, t);
          const coveragePct =
            ch.totalConcepts > 0 ? Math.round((ch.seenConcepts / ch.totalConcepts) * 100) : 0;
          const shieldPct = Math.round(ch.avgRetrievability * 100);
          const notes = chapterNotes?.[ch.topic];
          const isRecapOpen = openRecapTopic === ch.topic;

          return (
            <motion.div
              key={ch.topic}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2, delay: idx * 0.04, ease: 'easeOut' }}
              className={`group flex flex-col justify-between rounded-xl border p-4 transition-colors ${
                ch.needsStabilization
                  ? 'border-[#F59E0B]/45 bg-[#121622] hover:border-[#F59E0B]/70'
                  : ch.tier === 'mastered'
                    ? 'border-[#10B981]/35 bg-[#0E1721] hover:border-[#10B981]/60'
                    : 'border-[#1B2434] bg-[#111827]/95 hover:border-[#2C3A52]'
              }`}
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] font-semibold text-[#475569] tabular-nums">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <h3 className="truncate font-display text-sm font-semibold text-[#F8FAFC]">
                        {ch.topic}
                      </h3>
                    </div>
                    <p className="mt-1 font-mono text-[11px] text-[#64748B] tabular-nums">
                      {ch.seenConcepts}/{ch.totalConcepts} {t.colConcepts.toLowerCase()} ·{' '}
                      {t.conceptsDemonstrated(ch.masteredConcepts, ch.totalConcepts)}
                      {(ch.reviewConcepts ?? 0) > 0 && (
                        <>
                          {' · '}
                          <span className="text-[#FBBF24]">
                            {t.conceptsToReview(ch.reviewConcepts ?? 0)}
                          </span>
                        </>
                      )}
                    </p>
                  </div>

                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-semibold ${badge.classes}`}
                  >
                    {ch.tier === 'mastered' && <Sparkles className="h-2.5 w-2.5" />}
                    {badge.label}
                  </span>
                </div>

                {/* Mastery + Coverage Progress Bar */}
                <div className="mt-3.5 space-y-1.5">
                  <div className="flex items-center justify-between font-mono text-[11px] tabular-nums">
                    <span className="text-[#94A3B8]">
                      {t.masteryLabel}:{' '}
                      <span className="font-semibold text-[#F8FAFC]">
                        {ch.seenConcepts > 0 ? `${ch.masteryPct}%` : '—'}
                      </span>{' '}
                      <span className="text-[#64748B]">
                        {ch.seenConcepts > 0 ? (
                          <span title={`Elo ${ch.elo}`}>
                            {t.levelLabel(tierLabel(ch.elo, t))}
                          </span>
                        ) : (
                          t.levelNew
                        )}
                      </span>
                    </span>
                    <span className="text-[#64748B]">{coveragePct}%</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#1B2434]">
                    <motion.div
                      initial={{ width: 0 }}
                      animate={{ width: `${ch.seenConcepts > 0 ? Math.max(6, ch.masteryPct) : 0}%` }}
                      transition={{ duration: 0.45, delay: 0.05 + idx * 0.04, ease: 'easeOut' }}
                      className={`h-full rounded-full ${
                        ch.tier === 'mastered'
                          ? 'bg-[#10B981]'
                          : ch.tier === 'ready'
                            ? 'bg-[#38BDF8]'
                            : 'bg-[#F59E0B]'
                      }`}
                    />
                  </div>
                </div>

                {/* FSRS-5 Memory Shield Indicator */}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  {ch.needsStabilization ? (
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-[#F59E0B]/40 bg-[#261B0A] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#FBBF24]">
                      <ShieldAlert className="h-3 w-3 animate-pulse" />
                      {t.memoryShieldDecay(ch.dueConceptCount)}
                    </span>
                  ) : ch.seenConcepts > 0 ? (
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-[#10B981]/35 bg-[#0B2620] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#34D399]">
                      <ShieldCheck className="h-3 w-3" />
                      {t.memoryShieldOk(shieldPct)}
                    </span>
                  ) : (
                    <span className="font-mono text-[10px] text-[#475569]">
                      FSRS-6 · {ch.totalConcepts} {t.colConcepts.toLowerCase()}
                    </span>
                  )}

                  {notes && notes.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setOpenRecapTopic(isRecapOpen ? null : ch.topic)}
                      className="inline-flex items-center gap-1 rounded border border-[#243247] bg-[#0D1420] px-2 py-0.5 text-[11px] font-medium text-[#7DD3FC] transition-colors hover:border-[#38BDF8]/50 hover:bg-[#112238]"
                    >
                      <BookOpen className="h-3 w-3" />
                      <span>{t.ficheExpressToggle}</span>
                      <ChevronDown
                        className={`h-3 w-3 transition-transform ${isRecapOpen ? 'rotate-180' : ''}`}
                      />
                    </button>
                  )}
                </div>

                {/* Optional 60s Chapter Recap (Fiche Express) */}
                <AnimatePresence initial={false}>
                  {notes && isRecapOpen && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={{ duration: 0.18 }}
                      className="overflow-hidden"
                    >
                      <ul className="mt-3 space-y-1.5 rounded-lg border border-[#1E293B] bg-[#090D15] p-3 text-xs leading-relaxed text-[#CBD5E1]">
                        {notes.map((bullet, bIdx) => (
                          <li key={bIdx} className="flex items-start gap-2">
                            <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#38BDF8]" />
                            <span>
                              <FormatCodeText text={bullet} />
                            </span>
                          </li>
                        ))}
                      </ul>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* Actions */}
              <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[#182130] pt-3">
                {ch.needsStabilization && (
                  <button
                    type="button"
                    onClick={() => onStabilizeTopic(ch.topic)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#F59E0B] px-3 py-1.5 text-xs font-semibold text-[#0B0F17] transition-colors hover:bg-[#FBBF24]"
                  >
                    <ShieldAlert className="h-3.5 w-3.5" />
                    <span>{t.stabilizeBtn(ch.dueConceptCount)}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onDrillTopic(ch.topic)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                    ch.needsStabilization
                      ? 'border border-[#243247] bg-[#0F1522] text-[#CBD5E1] hover:border-[#38BDF8]/50 hover:text-[#F8FAFC]'
                      : 'bg-[#38BDF8]/15 text-[#7DD3FC] border border-[#38BDF8]/35 hover:bg-[#38BDF8]/25'
                  }`}
                >
                  <Play className="h-3 w-3" />
                  <span>{t.drillTopicBtn}</span>
                </button>
              </div>
            </motion.div>
          );
        })}
      </div>
    </motion.div>
  );
}
