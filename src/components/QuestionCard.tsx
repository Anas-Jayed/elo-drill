import { useEffect, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Brain,
  Check,
  CheckCircle2,
  CheckSquare,
  Clock,
  EyeOff,
  Flag,
  Gauge,
  HelpCircle,
  Lightbulb,
  RotateCcw,
  Sparkles,
  Square,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { getDifficultyTier } from '../engine/behaviorTelemetry';
import type { FlagReason } from '../engine/flaggedQuestions';
import {
  useLiveActiveSeconds,
  type ActiveSecondsSubscriber,
} from '../hooks/useQuestionTelemetry';
import type {
  BehavioralState,
  DifficultyTier,
  QuestionTelemetry,
  RenderedQuestion,
  SubmissionFeedback,
} from '../types/quiz';
import {
  CONFIDENCE_LEVELS,
  evaluateConfidenceOutcome,
  toggleConfidenceSelection,
  type ConfidenceLevel,
  type ConfidenceOutcome,
} from '../utils/confidenceMarking';
import { FormatCodeText } from '../utils/formatCodeText';
import { normalizeGlossary } from '../utils/glossary';
import { UI_TEXT, type Lang } from '../utils/i18n';
import {
  formatRedemptionMessage,
  type RedemptionCallout,
} from '../utils/redemption';
import {
  tierLabel as topicLevelLabel,
  tiersChanged,
} from '../utils/tierLabel';

interface QuestionCardProps {
  rendered: RenderedQuestion;
  questionNumber: number;
  selectedIndices: number[];
  submitted: boolean;
  feedback: SubmissionFeedback | null;
  onSelectOption: (index: number) => void;
  onSubmit: () => void;
  onNext: () => void;
  onSkipFlag: () => void;
  /** Idea #11: locally flag & exclude a flawed question with a reason + optional note. */
  onFlagQuestion?: (reason: FlagReason, note?: string) => void;
  isFlagged?: boolean;
  lang: Lang;
  /** Optional static focused-active seconds fallback (tests / SSR). */
  liveActiveSeconds?: number;
  /** Leaf-level 1s active-time subscription (prevents full App/QuestionCard re-renders). */
  subscribeActiveSeconds?: ActiveSecondsSubscriber;
  getActiveSeconds?: () => number;
  onOptionHoverStart: (idx: number) => void;
  onOptionHoverEnd: (idx: number) => void;
  /** Telemetry snapshot captured at submit time (null before submitting). */
  telemetry: QuestionTelemetry | null;
  /** Called the first time the student reveals the pool-provided hint. */
  onHintRevealed: () => void;
  /** Disable hints during Mock Exam (/20) mode. */
  hintsDisabled?: boolean;
  /** True during Mock Exam (/20) mode — disables post-submit Redemption & mnemonic extras. */
  isExamSim?: boolean;
  /** Post-submit Redemption callout (Opus Round 4: strictly post-submit, non-rushed correct only). */
  redemptionCallout?: RedemptionCallout | null;
  /** Controlled optional pre-submit confidence rating (lifted to App so prior high-conf misses are honest). */
  confidence?: ConfidenceLevel | null;
  onSelectConfidence?: (level: ConfidenceLevel | null) => void;
}

const TIER_CLASSES: Record<DifficultyTier, string> = {
  easy: 'border-[#10B981]/40 bg-[#0B2620] text-[#34D399]',
  medium: 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FBBF24]',
  hard: 'border-[#EF4444]/40 bg-[#281118] text-[#F87171]',
};

interface BehaviorMeta {
  label: string;
  note: string;
  icon: ReactNode;
  classes: string;
}

function LiveActiveClock({
  subscribeActiveSeconds,
  getActiveSeconds,
  fallbackSeconds,
}: {
  subscribeActiveSeconds?: ActiveSecondsSubscriber;
  getActiveSeconds?: () => number;
  fallbackSeconds: number;
}) {
  const seconds = useLiveActiveSeconds(
    subscribeActiveSeconds,
    getActiveSeconds,
    fallbackSeconds
  );
  if (seconds <= 0) return null;
  return (
    <span
      className="inline-flex items-center gap-1 font-mono text-[11px] text-[#475569] tabular-nums"
      title="Focused active time on this question"
    >
      <Clock className="h-3 w-3" />
      {seconds}s
    </span>
  );
}

export function QuestionCard({
  rendered,
  questionNumber,
  selectedIndices,
  submitted,
  feedback,
  onSelectOption,
  onSubmit,
  onNext,
  onSkipFlag,
  onFlagQuestion,
  isFlagged = false,
  lang,
  liveActiveSeconds = 0,
  subscribeActiveSeconds,
  getActiveSeconds,
  onOptionHoverStart,
  onOptionHoverEnd,
  telemetry,
  onHintRevealed,
  hintsDisabled = false,
  isExamSim = false,
  redemptionCallout = null,
  confidence: controlledConfidence,
  onSelectConfidence,
}: QuestionCardProps) {
  const t = UI_TEXT[lang];
  const {
    source,
    options,
    correctIndices,
    optionExplanations,
    isMultiSelect,
    deliveryMode,
    predictedProb,
    difficultyTier,
    selectionReasonCode,
  } = rendered;
  const correctSet = new Set(correctIndices);
  const selectedSet = new Set(selectedIndices);
  const canSubmit = !submitted && selectedIndices.length > 0;
  // Idea #14 (Opus ruling): glossary tooltips are rendered STRICTLY post-answer
  // so definitions can never leak answers or pollute pre-answer hover telemetry.
  const postAnswerGlossary = submitted ? normalizeGlossary(source.glossary) : null;
  const postAnswerGlossaryEntries = postAnswerGlossary
    ? Object.entries(postAnswerGlossary)
    : [];
  // Optional rare post-answer mnemonic (Opus Round 4): strictly hidden until submit,
  // disabled in exam simulations and calibration blocks.
  const postAnswerMnemonic =
    submitted &&
    !isExamSim &&
    typeof source.mnemonic === 'string' &&
    source.mnemonic.trim().length > 0
      ? source.mnemonic.trim()
      : null;
  // Post-submit Redemption callout (Opus Round 4): strictly hidden pre-submit,
  // never shown on wrong answers, disabled in exam simulations.
  const visibleRedemption =
    submitted && feedback && feedback.isCorrect && !isExamSim && redemptionCallout
      ? redemptionCallout
      : null;

  // JSON-native hint: authored once inside the question pool, revealed locally
  // with zero latency (no network, no API key).
  const hintText =
    typeof source.hint === 'string' && source.hint.trim().length > 0
      ? source.hint.trim()
      : null;
  const [hintRevealed, setHintRevealed] = useState(false);
  const [internalConfidenceState, setInternalConfidenceState] = useState<{
    key: string;
    level: ConfidenceLevel | null;
  }>({ key: rendered.instanceKey, level: null });
  const confidence =
    controlledConfidence !== undefined
      ? controlledConfidence
      : internalConfidenceState.key === rendered.instanceKey
        ? internalConfidenceState.level
        : null;
  const [flagOpen, setFlagOpen] = useState(false);
  const [flagReason, setFlagReason] = useState<FlagReason>('wrong_answer');
  const [flagNote, setFlagNote] = useState('');

  // A fresh question instance always starts with a collapsed hint and closed flag panel.
  // Confidence is keyed directly to `rendered.instanceKey` above so it resets synchronously
  // on the very first frame without any stale highlight flash.
  useEffect(() => {
    setHintRevealed(false);
    setFlagOpen(false);
    setFlagNote('');
  }, [rendered.instanceKey]);

  const handleRevealHint = () => {
    if (hintRevealed) return;
    setHintRevealed(true);
    onHintRevealed();
  };

  const tier: DifficultyTier = difficultyTier ?? getDifficultyTier(source.elo);
  const tierLabel =
    tier === 'easy' ? t.diffEasy : tier === 'medium' ? t.diffMedium : t.diffHard;

  const reasonLabel: Record<
    NonNullable<RenderedQuestion['selectionReasonCode']>,
    string
  > = {
    retry_weak: t.reasonRetryWeak,
    spaced_review: t.reasonSpacedReview,
    zpd_match: t.reasonZpdMatch,
    calibration_probe: t.reasonCalibrationProbe,
    difficulty_match: t.reasonDifficultyMatch,
    recycled: t.reasonRecycled,
  };

  const behaviorMeta: Record<BehavioralState, BehaviorMeta> = {
    mastered_fluent: {
      label: t.behaviorFluent,
      note: t.behaviorNoteFluent,
      icon: <Sparkles className="h-3.5 w-3.5 text-[#34D399]" />,
      classes: 'border-[#10B981]/40 bg-[#0B2620] text-[#6EE7B7]',
    },
    slow_deliberate: {
      label: t.behaviorSlow,
      note: t.behaviorNoteSlow,
      icon: <Clock className="h-3.5 w-3.5 text-[#A78BFA]" />,
      classes: 'border-[#8B5CF6]/40 bg-[#1C1430] text-[#C4B5FD]',
    },
    struggling_engaged: {
      label: t.behaviorStruggling,
      note: t.behaviorNoteStruggling,
      icon: <Brain className="h-3.5 w-3.5 text-[#FBBF24]" />,
      classes: 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FDE68A]',
    },
    hesitant_uncertain: {
      label: t.behaviorHesitant,
      note: t.behaviorNoteHesitant,
      icon: <HelpCircle className="h-3.5 w-3.5 text-[#7DD3FC]" />,
      classes: 'border-[#38BDF8]/40 bg-[#0E1E30] text-[#7DD3FC]',
    },
    distracted_away: {
      label: t.behaviorDistracted,
      note: t.behaviorNoteDistracted,
      icon: <EyeOff className="h-3.5 w-3.5 text-[#F87171]" />,
      classes: 'border-[#EF4444]/40 bg-[#281118] text-[#FCA5A5]',
    },
    rushed_guess: {
      label: t.behaviorRushed,
      note: t.behaviorNoteRushed,
      icon: <Zap className="h-3.5 w-3.5 text-[#FBBF24]" />,
      classes: 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FBBF24]',
    },
  };

  const confidenceEval =
    submitted && feedback
      ? evaluateConfidenceOutcome(confidence, feedback.isCorrect)
      : null;

  const confidenceLabels: Record<ConfidenceLevel, string> = {
    low: t.confidenceLow,
    medium: t.confidenceMedium,
    high: t.confidenceHigh,
  };

  const confidenceOutcomeMeta: Record<
    ConfidenceOutcome,
    { label: string; note: string; classes: string; icon: ReactNode }
  > = {
    confidently_wrong: {
      label: t.cbmConfidentlyWrongBadge,
      note: t.cbmConfidentlyWrongNote,
      classes:
        'border-[#F59E0B]/60 bg-[#2E1410] text-[#FDE68A] shadow-[0_0_12px_rgba(245,158,11,0.18)]',
      icon: <AlertTriangle className="h-3.5 w-3.5 text-[#FBBF24]" />,
    },
    calibrated_high: {
      label: t.cbmCalibratedBadge,
      note: t.cbmCalibratedHighNote,
      classes: 'border-[#10B981]/45 bg-[#0B2620] text-[#6EE7B7]',
      icon: <CheckCircle2 className="h-3.5 w-3.5 text-[#34D399]" />,
    },
    calibrated_medium: {
      label: t.cbmCalibratedBadge,
      note: t.cbmCalibratedMediumNote,
      classes: 'border-[#10B981]/35 bg-[#0B2620]/80 text-[#6EE7B7]',
      icon: <CheckCircle2 className="h-3.5 w-3.5 text-[#34D399]" />,
    },
    low_confidence_hit: {
      label: t.cbmLowConfidenceHitBadge,
      note: t.cbmLowConfidenceHitNote,
      classes: 'border-[#F59E0B]/40 bg-[#261B0A] text-[#FDE68A]',
      icon: <HelpCircle className="h-3.5 w-3.5 text-[#FBBF24]" />,
    },
    moderate_miss: {
      label: t.cbmModerateMissBadge,
      note: t.cbmModerateMissNote,
      classes: 'border-[#334155] bg-[#111827] text-[#CBD5E1]',
      icon: <Gauge className="h-3.5 w-3.5 text-[#94A3B8]" />,
    },
    calibrated_doubt: {
      label: t.cbmCalibratedDoubtBadge,
      note: t.cbmCalibratedDoubtNote,
      classes: 'border-[#38BDF8]/35 bg-[#0E1E30] text-[#7DD3FC]',
      icon: <Gauge className="h-3.5 w-3.5 text-[#7DD3FC]" />,
    },
  };

  const telemetrySummary =
    submitted && telemetry
      ? t.telemetryLine(
          Math.round(telemetry.activeTimeMs / 1000),
          telemetry.hoverCount,
          Math.round((feedback?.predictedProb ?? predictedProb ?? 0) * 100),
          telemetry.inputMode === 'touch'
        )
      : null;

  return (
    <motion.article
      key={rendered.instanceKey}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.16, ease: 'easeOut' }}
      className="mx-auto w-full max-w-3xl"
    >
      {/* Question Header Metadata */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2.5 text-[#94A3B8]">
          <span className="font-mono font-semibold text-[#64748B] tabular-nums">
            Q{questionNumber}
          </span>
          <span className="text-[#334155]" aria-hidden="true">
            /
          </span>
          <span className="rounded-full border border-[#1E293B] bg-[#111827] px-2.5 py-0.5 font-semibold text-[#E2E8F0]">
            {source.topic}
          </span>
          <span
            className={`inline-flex items-center rounded border px-2 py-0.5 font-semibold ${TIER_CLASSES[tier]}`}
            title={`Elo ${source.elo}`}
          >
            {tierLabel}
          </span>

          {selectionReasonCode && (
            <span
              className="inline-flex items-center gap-1 rounded border border-[#38BDF8]/35 bg-[#0E1E30] px-2 py-0.5 font-medium text-[#7DD3FC]"
              title={rendered.selectionReason ?? undefined}
            >
              <Brain className="h-3 w-3" />
              <span>
                {reasonLabel[selectionReasonCode]}
                {typeof predictedProb === 'number' && Number.isFinite(predictedProb)
                  ? ` · ${Math.round(predictedProb * 100)}%`
                  : ''}
              </span>
            </span>
          )}

          {!submitted && deliveryMode === 'retry_twin' && (
            <span className="inline-flex items-center gap-1 rounded border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-2 py-0.5 font-medium text-[#FBBF24]">
              <RotateCcw className="h-3 w-3" />
              <span>{t.retryTwin}</span>
            </span>
          )}
          {!submitted && deliveryMode === 'retry_shuffled' && (
            <span className="inline-flex items-center gap-1 rounded border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-2 py-0.5 font-medium text-[#FBBF24]">
              <RotateCcw className="h-3 w-3" />
              <span>{t.retryShuffled}</span>
            </span>
          )}
          {!submitted && deliveryMode === 'recycled' && (
            <span className="inline-flex items-center gap-1 text-[#64748B]">
              <span>{t.review}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-3">
          {!submitted && (
            <LiveActiveClock
              subscribeActiveSeconds={subscribeActiveSeconds}
              getActiveSeconds={getActiveSeconds}
              fallbackSeconds={liveActiveSeconds}
            />
          )}
          {/* Prominent Multi-Select Badge matching the exam ♣ convention */}
          {isMultiSelect ? (
            <div className="inline-flex items-center gap-1.5 rounded-md border border-[#38BDF8]/45 bg-[#38BDF8]/12 px-2.5 py-1 text-xs font-semibold text-[#7DD3FC]">
              <span aria-hidden="true" className="text-sm leading-none">
                ♣
              </span>
              <CheckSquare className="h-3.5 w-3.5" />
              <span>{t.multiAnswer}</span>
            </div>
          ) : (
            <span className="text-[11px] font-medium text-[#64748B]">
              {t.singleChoice}
            </span>
          )}
        </div>
      </div>

      {/* Question Stem */}
      <h1 className="font-display text-lg font-medium leading-relaxed text-[#F8FAFC] sm:text-xl">
        <FormatCodeText text={source.question} glossary={postAnswerGlossary} />
      </h1>

      {/* Optional Monospace Code / Makefile / YAML Snippet */}
      {source.codeSnippet && (
        <div className="mt-4 overflow-hidden rounded-lg border border-[#1E293B] bg-[#070B12]">
          <div className="overflow-x-auto p-4">
            <pre className="font-mono text-[13px] leading-6 text-[#E2E8F0]">
              {source.codeSnippet.split('\n').map((line, i) => (
                <div key={i} className="table-row">
                  <span className="table-cell select-none pr-4 text-right text-[#475569] tabular-nums">
                    {i + 1}
                  </span>
                  <span className="table-cell whitespace-pre">{line}</span>
                </div>
              ))}
            </pre>
          </div>
        </div>
      )}

      {/* Pre-Submit JSON-Native Hint (instant, zero-API) */}
      {hintText && !submitted && !hintsDisabled && (
        <div className="mt-4">
          <AnimatePresence mode="wait" initial={false}>
            {!hintRevealed ? (
              <motion.button
                key="hint-btn"
                type="button"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.12 }}
                onClick={handleRevealHint}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#38BDF8]/35 bg-[#0E1E30] px-2.5 py-1 text-xs font-medium text-[#7DD3FC] transition-colors hover:border-[#38BDF8]/60 hover:bg-[#112238]"
              >
                <Lightbulb className="h-3.5 w-3.5" />
                <span>{t.showHint}</span>
              </motion.button>
            ) : (
              <motion.div
                key="hint-box"
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.16, ease: 'easeOut' }}
                className="rounded-lg border border-[#38BDF8]/30 bg-[#0E1A2B] p-3.5"
              >
                <div className="mb-1.5 inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#7DD3FC]">
                  <Lightbulb className="h-3.5 w-3.5" />
                  <span>{t.hintLabel}</span>
                </div>
                <p className="text-sm leading-relaxed text-[#CBD5E1]">
                  <FormatCodeText text={hintText} />
                </p>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* 4 Shuffled Answer Options */}
      <div className="mt-6 space-y-2.5" role={isMultiSelect ? 'group' : 'radiogroup'}>
        {options.map((optionText, idx) => {
          const isSelected = selectedSet.has(idx);
          const isCorrect = correctSet.has(idx);

          let containerClasses =
            'border-[#1E293B] bg-[#101725] text-[#E2E8F0] hover:border-[#334155] hover:bg-[#141D2F]';
          let statusLabel: string | null = null;
          let statusIcon: ReactNode = null;

          if (!submitted) {
            if (isSelected) {
              containerClasses =
                'border-[#38BDF8] bg-[#112238] text-[#F8FAFC] ring-1 ring-[#38BDF8]/40';
            }
          } else {
            if (isCorrect && isSelected) {
              containerClasses = 'border-[#10B981] bg-[#0B2620] text-[#ECFDF5]';
              statusLabel = t.correct;
              statusIcon = <Check className="h-4 w-4 text-[#34D399]" />;
            } else if (isCorrect && !isSelected) {
              containerClasses =
                'border-[#10B981]/60 border-dashed bg-[#0A1F1C] text-[#D1FAE5]';
              statusLabel = t.missed;
              statusIcon = <Check className="h-4 w-4 text-[#34D399]" />;
            } else if (!isCorrect && isSelected) {
              containerClasses = 'border-[#EF4444] bg-[#281118] text-[#FEE2E2]';
              statusLabel = t.incorrect;
              statusIcon = <X className="h-4 w-4 text-[#F87171]" />;
            } else {
              containerClasses = 'border-[#161F2E] bg-[#0C111C] text-[#64748B]';
            }
          }

          // Post-submit per-option reasoning: shown beneath every correct option
          // and beneath each wrong option the student actually picked.
          const explanationForOption =
            submitted && optionExplanations
              ? optionExplanations[idx]?.trim() || null
              : null;
          const showOptionExplanation = Boolean(
            explanationForOption && (isCorrect || isSelected)
          );

          return (
            <div key={idx} className="space-y-1">
              <motion.button
                type="button"
                disabled={submitted}
                whileTap={!submitted ? { scale: 0.993 } : undefined}
                onClick={() => onSelectOption(idx)}
                onMouseEnter={() => onOptionHoverStart(idx)}
                onMouseLeave={() => onOptionHoverEnd(idx)}
                aria-pressed={isSelected}
                className={`group flex w-full items-start gap-3.5 rounded-lg border px-4 py-3.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#38BDF8] disabled:cursor-default ${containerClasses}`}
              >
                {/* Keycap + Checkbox / Radio Indicator */}
                <div className="mt-0.5 flex shrink-0 items-center gap-2.5">
                  <kbd
                    className={`flex h-6 w-6 items-center justify-center rounded border font-mono text-xs font-semibold tabular-nums ${
                      !submitted && isSelected
                        ? 'border-[#38BDF8] bg-[#38BDF8] text-[#08101A]'
                        : 'border-[#273549] bg-[#0B101A] text-[#94A3B8]'
                    }`}
                  >
                    {idx + 1}
                  </kbd>

                  {isMultiSelect ? (
                    isSelected ? (
                      <CheckSquare className="h-4 w-4 text-[#38BDF8]" />
                    ) : (
                      <Square className="h-4 w-4 text-[#475569] group-hover:text-[#94A3B8]" />
                    )
                  ) : (
                    <span
                      className={`flex h-4 w-4 items-center justify-center rounded-full border ${
                        isSelected
                          ? 'border-[#38BDF8] bg-[#38BDF8]/20'
                          : 'border-[#475569] group-hover:border-[#94A3B8]'
                      }`}
                    >
                      {isSelected && (
                        <span className="h-2 w-2 rounded-full bg-[#38BDF8]" />
                      )}
                    </span>
                  )}
                </div>

                {/* Option Text */}
                <span className="flex-1 text-[15px] leading-snug">
                  <FormatCodeText text={optionText} />
                </span>

                {/* Explicit Post-Submit Verdict Tag */}
                {submitted && statusLabel && (
                  <span className="mt-0.5 flex shrink-0 items-center gap-1 text-xs font-semibold">
                    {statusIcon}
                    <span
                      className={
                        statusLabel === t.incorrect
                          ? 'text-[#FCA5A5]'
                          : 'text-[#6EE7B7]'
                      }
                    >
                      {statusLabel}
                    </span>
                  </span>
                )}
              </motion.button>

              {showOptionExplanation && (
                <motion.p
                  initial={{ opacity: 0, y: -2 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.14 }}
                  className="pl-[38px] pr-1 text-[11.5px] leading-relaxed text-[#7C8AA0]"
                >
                  <span
                    className={`mr-1.5 font-semibold ${
                      isCorrect ? 'text-[#34D399]' : 'text-[#FCA5A5]'
                    }`}
                  >
                    {isCorrect ? '✓' : '✕'}
                  </span>
                  <FormatCodeText text={explanationForOption ?? ''} />
                </motion.p>
              )}
            </div>
          );
        })}
      </div>

      {/* Optional pre-submit Confidence toggle (CBM / Hypercorrection — neutral by default, 0 extra clicks, hidden in exam_sim) */}
      {!submitted && !isExamSim && (
        <div
          className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#182130] bg-[#0C121E]/70 px-3 py-2"
          role="group"
          aria-label={t.confidenceOptionalLabel}
        >
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#64748B]">
            <Gauge className="h-3.5 w-3.5 text-[#64748B]" />
            <span>{t.confidenceOptionalLabel}</span>
          </span>
          <div className="flex items-center gap-1.5">
            {CONFIDENCE_LEVELS.map((level) => {
              const active = confidence === level;
              const activeClasses =
                level === 'high'
                  ? 'border-[#38BDF8]/60 bg-[#0E2438] text-[#7DD3FC]'
                  : level === 'medium'
                    ? 'border-[#F59E0B]/55 bg-[#261B0A] text-[#FDE68A]'
                    : 'border-[#94A3B8]/55 bg-[#172033] text-[#E2E8F0]';
              return (
                <button
                  key={level}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    const nextLevel = toggleConfidenceSelection(confidence, level);
                    if (onSelectConfidence) {
                      onSelectConfidence(nextLevel);
                    } else {
                      setInternalConfidenceState({
                        key: rendered.instanceKey,
                        level: nextLevel,
                      });
                    }
                  }}
                  className={`rounded-md border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                    active
                      ? activeClasses
                      : 'border-[#1E293B] bg-[#0B101A] text-[#64748B] hover:border-[#334155] hover:text-[#CBD5E1]'
                  }`}
                >
                  {confidenceLabels[level]}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Post-Answer Feedback Panel */}
      {submitted && feedback && (
        <motion.div
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.12 }}
          className={`mt-5 rounded-lg border p-4 ${
            feedback.isCorrect
              ? 'border-[#10B981]/35 bg-[#0A1E1B]'
              : 'border-[#EF4444]/35 bg-[#221016]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {feedback.isCorrect ? (
                <CheckCircle2 className="h-4 w-4 text-[#34D399]" />
              ) : (
                <XCircle className="h-4 w-4 text-[#F87171]" />
              )}
              <span
                className={`text-sm font-semibold ${
                  feedback.isCorrect ? 'text-[#6EE7B7]' : 'text-[#FCA5A5]'
                }`}
              >
                {feedback.isCorrect ? t.correct : t.incorrect}
              </span>

              {/* Behavioral Insight badge */}
              {feedback.behavior && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${behaviorMeta[feedback.behavior.state].classes}`}
                  title={behaviorMeta[feedback.behavior.state].note}
                >
                  {behaviorMeta[feedback.behavior.state].icon}
                  <span>{behaviorMeta[feedback.behavior.state].label}</span>
                </span>
              )}

              {/* Optional CBM / Hypercorrection badge (only when student selected a confidence level) */}
              {confidenceEval && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${confidenceOutcomeMeta[confidenceEval.outcome].classes}`}
                  title={confidenceOutcomeMeta[confidenceEval.outcome].note}
                >
                  {confidenceOutcomeMeta[confidenceEval.outcome].icon}
                  <span>{confidenceOutcomeMeta[confidenceEval.outcome].label}</span>
                </span>
              )}

              {/* Breakthrough / Déclic badge on meaningful concept status upgrades */}
              {feedback.breakthrough && (
                <motion.span
                  initial={{ scale: 0.85, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={{ type: 'spring', stiffness: 420, damping: 20 }}
                  className="inline-flex items-center gap-1 rounded-md border border-[#10B981]/50 bg-[#0B2620] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#34D399] shadow-[0_0_14px_rgba(16,185,129,0.2)]"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>
                    {t.breakthroughBadge(
                      t.conceptStatusLabels[feedback.breakthrough.previousStatus],
                      t.conceptStatusLabels[feedback.breakthrough.newStatus]
                    )}
                  </span>
                </motion.span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
              {telemetrySummary && (
                <span className="text-[#64748B]">{telemetrySummary}</span>
              )}
              {telemetry?.hintUsed && (
                <span className="inline-flex items-center gap-1 text-[#7DD3FC]">
                  <Lightbulb className="h-3 w-3" />
                  <span>{t.hintUsedNote}</span>
                </span>
              )}
              <span
                className={feedback.eloDelta >= 0 ? 'text-[#34D399]' : 'text-[#FCA5A5]'}
                title={`Elo ${feedback.previousElo} → ${feedback.newElo} (${
                  feedback.eloDelta >= 0 ? '+' : ''
                }${feedback.eloDelta})`}
              >
                {source.topic}:{' '}
                {tiersChanged(feedback.previousElo, feedback.newElo)
                  ? `${topicLevelLabel(feedback.previousElo, t)} → ${topicLevelLabel(feedback.newElo, t)}`
                  : topicLevelLabel(feedback.newElo, t)}{' '}
                ({feedback.eloDelta >= 0 ? `+${feedback.eloDelta}` : feedback.eloDelta} Elo)
              </span>
              {feedback.retryScheduledIn !== null && (
                <span className="text-[#FBBF24]">
                  {t.retryInQs(feedback.retryScheduledIn)}
                </span>
              )}
            </div>
          </div>

          {/* Behavioral note + student-facing concept status */}
          {(feedback.behavior || feedback.conceptStatus) && (
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[#94A3B8]">
              {feedback.behavior && (
                <span>{behaviorMeta[feedback.behavior.state].note}</span>
              )}
              {feedback.conceptStatus && (
                <span className="font-mono text-[#CBD5E1]">
                  {t.conceptStatusPrefix}:{' '}
                  <span className="font-semibold text-[#E2E8F0]">
                    {t.conceptStatusLabels[feedback.conceptStatus]}
                  </span>
                </span>
              )}
            </div>
          )}

          {/* Post-submit Redemption callout (Opus Round 4: strictly after non-rushed correct answer, never claims mastery) */}
          {visibleRedemption && (
            <div
              data-testid="redemption-callout"
              className="mt-2.5 flex items-start gap-2 rounded-md border border-[#10B981]/40 bg-[#09231E] px-3 py-2 text-xs leading-relaxed text-[#A7F3D0]"
            >
              <RotateCcw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#34D399]" />
              <div>
                <span className="font-semibold text-[#6EE7B7]">
                  {t.redemptionLabel}:
                </span>{' '}
                <span>{formatRedemptionMessage(visibleRedemption, lang)}</span>
              </div>
            </div>
          )}

          {/* Optional CBM / Hypercorrection metacognitive callout */}
          {confidenceEval && (
            <div
              className={`mt-2.5 rounded-md border px-3 py-2 text-xs leading-relaxed ${
                confidenceEval.isHypercorrection
                  ? 'border-[#F59E0B]/45 bg-[#26140D] text-[#FDE68A]'
                  : confidenceEval.isCalibratedCorrect
                    ? 'border-[#10B981]/30 bg-[#0A221C] text-[#A7F3D0]'
                    : 'border-[#1E293B] bg-[#0B1220]/80 text-[#CBD5E1]'
              }`}
            >
              <span className="font-semibold">
                {confidenceOutcomeMeta[confidenceEval.outcome].label}:
              </span>{' '}
              <span>{confidenceOutcomeMeta[confidenceEval.outcome].note}</span>
            </div>
          )}

          <p className="mt-2.5 text-sm leading-relaxed text-[#E2E8F0]">
            <FormatCodeText text={source.explanation} glossary={postAnswerGlossary} />
          </p>

          {/* Optional rare post-answer mnemonic (Opus Round 4: <=140 chars, hidden until submit, disabled in exam_sim) */}
          {postAnswerMnemonic && (
            <div
              data-testid="post-answer-mnemonic"
              className="mt-3 flex items-start gap-2 rounded-md border border-[#38BDF8]/30 bg-[#0C1929] px-3 py-2 text-xs leading-relaxed text-[#BAE6FD]"
            >
              <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#38BDF8]" />
              <div>
                <span className="font-semibold text-[#7DD3FC]">{t.mnemonicLabel}:</span>{' '}
                <span>
                  <FormatCodeText text={postAnswerMnemonic} glossary={postAnswerGlossary} />
                </span>
              </div>
            </div>
          )}

          {/* Idea #14: Post-answer glossary strip (hover/tap safe, zero pre-answer leak) */}
          {postAnswerGlossaryEntries.length > 0 && (
            <div className="mt-3 rounded-lg border border-[#1E293B] bg-[#090F1A] px-3 py-2">
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#7DD3FC]">
                {t.glossaryLabel}
              </div>
              <dl className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
                {postAnswerGlossaryEntries.map(([term, def]) => (
                  <div key={term} className="inline-flex items-baseline gap-1.5">
                    <dt className="rounded border border-[#243247] bg-[#111C2E] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#7DD3FC]">
                      {term}
                    </dt>
                    <dd className="text-[#CBD5E1]">{def}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </motion.div>
      )}

      {/* Idea #11: Inline Flag Question Drawer */}
      {flagOpen && onFlagQuestion && (
        <div className="mt-4 rounded-lg border border-[#EF4444]/35 bg-[#1B1016] p-3.5 text-xs">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-semibold text-[#FCA5A5]">{t.flagPanelTitle}</span>
            <button
              type="button"
              onClick={() => setFlagOpen(false)}
              className="rounded p-0.5 text-[#94A3B8] hover:text-[#F8FAFC]"
              aria-label="Close"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['wrong_answer', t.flagReasonWrong],
                ['ambiguous', t.flagReasonAmbiguous],
                ['typo', t.flagReasonTypo],
                ['outdated', t.flagReasonOutdated],
              ] as const
            ).map(([code, label]) => (
              <button
                key={code}
                type="button"
                onClick={() => setFlagReason(code)}
                className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  flagReason === code
                    ? 'border-[#EF4444]/60 bg-[#2E131A] text-[#FECACA]'
                    : 'border-[#243247] bg-[#0F1522] text-[#94A3B8] hover:text-[#E2E8F0]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={flagNote}
              onChange={(e) => setFlagNote(e.target.value)}
              maxLength={160}
              placeholder={t.flagNotePlaceholder}
              className="min-w-0 flex-1 rounded-md border border-[#243247] bg-[#0B101A] px-2.5 py-1.5 text-xs text-[#F8FAFC] placeholder-[#64748B] focus:border-[#EF4444]/60 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                onFlagQuestion(flagReason, flagNote);
                setFlagOpen(false);
                setFlagNote('');
              }}
              className="rounded-md bg-[#EF4444] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#DC2626]"
            >
              {t.flagConfirmBtn}
            </button>
          </div>
        </div>
      )}

      {/* Footer Actions & Keyboard Shortcuts Legend */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[#182130] pt-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onSkipFlag}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#1E293B] bg-transparent px-3 py-2 text-xs font-medium text-[#94A3B8] transition-colors hover:border-[#334155] hover:bg-[#131B2B] hover:text-[#E2E8F0]"
            title="Skip this question without changing Elo or score"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{t.skip}</span>
          </button>
          {onFlagQuestion && (
            <button
              type="button"
              onClick={() => setFlagOpen((v) => !v)}
              disabled={isFlagged}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-2 text-xs font-medium transition-colors ${
                isFlagged
                  ? 'border-[#EF4444]/40 bg-[#281118] text-[#FCA5A5]'
                  : 'border-[#1E293B] bg-transparent text-[#94A3B8] hover:border-[#EF4444]/45 hover:bg-[#221118] hover:text-[#FCA5A5]'
              }`}
            >
              <Flag className="h-3.5 w-3.5" />
              <span>{isFlagged ? t.flagQuestionDone : t.flagQuestionBtn}</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-3">
          <span className="hidden text-xs text-[#64748B] sm:inline">
            <kbd className="rounded border border-[#1E293B] bg-[#0F1522] px-1.5 py-0.5 font-mono text-[11px] text-[#94A3B8]">
              1–4
            </kbd>{' '}
            {isMultiSelect ? t.toggle : t.select} ·{' '}
            <kbd className="rounded border border-[#1E293B] bg-[#0F1522] px-1.5 py-0.5 font-mono text-[11px] text-[#94A3B8]">
              Enter
            </kbd>{' '}
            {submitted ? t.next : t.submit} ·{' '}
            <kbd className="rounded border border-[#1E293B] bg-[#0F1522] px-1.5 py-0.5 font-mono text-[11px] text-[#94A3B8]">
              S
            </kbd>{' '}
            {t.kbdHintSkip} ·{' '}
            <kbd className="rounded border border-[#1E293B] bg-[#0F1522] px-1.5 py-0.5 font-mono text-[11px] text-[#94A3B8]">
              A
            </kbd>{' '}
            {t.kbdHintAnalytics} ·{' '}
            <kbd className="rounded border border-[#1E293B] bg-[#0F1522] px-1.5 py-0.5 font-mono text-[11px] text-[#94A3B8]">
              H
            </kbd>{' '}
            {t.kbdHintHistory}
          </span>

          {!submitted ? (
            <button
              type="button"
              disabled={!canSubmit}
              onClick={onSubmit}
              className="inline-flex items-center gap-2 rounded-md bg-[#38BDF8] px-4 py-2 text-sm font-semibold text-[#071019] transition-colors hover:bg-[#7DD3FC] disabled:cursor-not-allowed disabled:bg-[#1E293B] disabled:text-[#64748B]"
            >
              <span>{t.submitBtn}</span>
              <kbd className="rounded bg-black/15 px-1.5 py-0.5 font-mono text-[11px]">↵</kbd>
            </button>
          ) : (
            <button
              type="button"
              onClick={onNext}
              className="inline-flex items-center gap-2 rounded-md bg-[#E2E8F0] px-4 py-2 text-sm font-semibold text-[#0B0F17] transition-colors hover:bg-[#F8FAFC]"
            >
              <span>{t.nextQuestionBtn}</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>
    </motion.article>
  );
}

