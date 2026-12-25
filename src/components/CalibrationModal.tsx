import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Code2,
  Eye,
  Lock,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  buildCalibrationBlockPayload,
  buildLinkedCalibrationForms,
  buildSampleCalibrationPayloadPreview,
  CALIBRATION_FORM_LENGTH,
  sanitizeClassCode,
  type CalibrationAnswerInput,
  type CalibrationBlockV1,
  type CalibrationConsentState,
  type CalibrationFormSpec,
} from '../engine/calibrationBlock';
import type { CloudPort } from '../engine/cloudPort';
import type { PoolQuestion } from '../types/quiz';
import { FormatCodeText } from '../utils/formatCodeText';
import { UI_TEXT, type Lang } from '../utils/i18n';

interface CalibrationModalProps {
  isOpen: boolean;
  onClose: () => void;
  consent: CalibrationConsentState;
  onUpdateConsent: (next: CalibrationConsentState) => void;
  pool: PoolQuestion[];
  deckId: string;
  deckShareable: boolean;
  cloudPort: CloudPort;
  lang: Lang;
}

export function CalibrationModal({
  isOpen,
  onClose,
  consent,
  onUpdateConsent,
  pool,
  deckId,
  deckShareable,
  cloudPort,
  lang,
}: CalibrationModalProps) {
  const t = UI_TEXT[lang];
  const [optInStep, setOptInStep] = useState<1 | 2>(1);
  const [draftDistractor, setDraftDistractor] = useState<boolean>(consent.distractorOptIn);
  const [draftClassCode, setDraftClassCode] = useState<string>(consent.classCode ?? '');
  const [showPayloadPreview, setShowPayloadPreview] = useState<boolean>(false);

  // Active 10-question calibration block runner state (strictly no skips, no feedback until end)
  const [activeForm, setActiveForm] = useState<CalibrationFormSpec | null>(null);
  const [itemIdx, setItemIdx] = useState<number>(0);
  const [answers, setAnswers] = useState<Map<number, number[]>>(() => new Map());
  const [completedPayload, setCompletedPayload] = useState<CalibrationBlockV1 | null>(null);
  const [submitStatus, setSubmitStatus] = useState<string | null>(null);

  const suiteResult = useMemo(
    () => buildLinkedCalibrationForms(pool, deckId, { shareable: deckShareable }),
    [pool, deckId, deckShareable]
  );

  const previewPayload = useMemo(() => {
    if (!suiteResult.eligible) return null;
    const form = activeForm ?? suiteResult.suite.forms[0];
    return buildSampleCalibrationPayloadPreview({
      deckId,
      form,
      distractorOptIn: consent.enabled ? consent.distractorOptIn : draftDistractor,
      classCode: consent.enabled ? consent.classCode : draftClassCode,
    });
  }, [
    suiteResult,
    activeForm,
    deckId,
    consent.enabled,
    consent.distractorOptIn,
    consent.classCode,
    draftDistractor,
    draftClassCode,
  ]);

  if (!isOpen) return null;

  const handleEnableStep2 = () => {
    const cleanCode = sanitizeClassCode(draftClassCode);
    onUpdateConsent({
      enabled: true,
      distractorOptIn: draftDistractor,
      ...(cleanCode ? { classCode: cleanCode } : {}),
    });
    setOptInStep(1);
  };

  const handleTurnOff = () => {
    onUpdateConsent({ enabled: false, distractorOptIn: false });
    setActiveForm(null);
    setCompletedPayload(null);
    setSubmitStatus(null);
    setOptInStep(1);
  };

  const handleStartBlock = () => {
    if (!suiteResult.eligible || !consent.enabled) return;
    const forms = suiteResult.suite.forms;
    const form = forms[Math.floor(Math.random() * forms.length)] ?? forms[0];
    setActiveForm(form);
    setItemIdx(0);
    setAnswers(new Map());
    setCompletedPayload(null);
    setSubmitStatus(null);
  };

  const currentQuestion = activeForm ? activeForm.questions[itemIdx] : null;
  const currentSelected = answers.get(itemIdx) ?? [];

  const handleToggleOption = (optIdx: number) => {
    if (!currentQuestion) return;
    setAnswers((prev) => {
      const next = new Map(prev);
      const cur = next.get(itemIdx) ?? [];
      if (currentQuestion.isMultiSelect) {
        const updated = cur.includes(optIdx)
          ? cur.filter((x) => x !== optIdx)
          : [...cur, optIdx].sort((a, b) => a - b);
        next.set(itemIdx, updated);
      } else {
        next.set(itemIdx, [optIdx]);
      }
      return next;
    });
  };

  const handleFinishBlock = async () => {
    if (!activeForm) return;
    const answerInputs: CalibrationAnswerInput[] = [];
    for (let pos = 0; pos < CALIBRATION_FORM_LENGTH; pos++) {
      const sel = answers.get(pos) ?? [];
      if (sel.length === 0) return; // Strictly no skips allowed
      answerInputs.push({ position: pos, selectedCanonicalIndices: sel });
    }
    const built = buildCalibrationBlockPayload({
      deckId,
      deckShareable,
      form: activeForm,
      answers: answerInputs,
      consent,
    });
    if (!built.ok) {
      setSubmitStatus(built.error);
      return;
    }
    setCompletedPayload(built.payload);
    setActiveForm(null);

    const res = await cloudPort.submitCalibrationBlock(built.payload);
    if (res.ok) {
      setSubmitStatus(t.calibrationBlockSubmittedOk);
    } else if (res.reason === 'offline_null_port') {
      setSubmitStatus(t.calibrationBlockLocalPreviewOnly);
    } else {
      setSubmitStatus(res.message);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={t.calibrationTitle}
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[#1E293B] bg-[#0B0F17] p-5 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#182130] pb-3.5">
          <div className="flex items-center gap-2.5">
            <Activity
              className={`h-5 w-5 ${consent.enabled ? 'text-[#34D399]' : 'text-[#94A3B8]'}`}
            />
            <div>
              <h2 className="font-display text-base font-semibold text-[#F8FAFC]">
                {t.calibrationTitle}
              </h2>
              <p className="text-xs text-[#94A3B8]">{t.calibrationOffNotice}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[#94A3B8] hover:bg-[#172033] hover:text-[#F8FAFC]"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Offline NullCloudPort Banner */}
        {!cloudPort.isConfigured() && (
          <div className="mt-3.5 flex items-start gap-2 rounded-lg border border-[#38BDF8]/30 bg-[#0E1E30]/80 px-3 py-2.5 text-xs text-[#BAE6FD]">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#38BDF8]" />
            <span>{t.calibrationOfflineBanner}</span>
          </div>
        )}

        {/* Active 10-question block runner (no skips, no hints, no per-item feedback) */}
        {activeForm && currentQuestion ? (
          <div className="mt-4 space-y-4">
            <div className="flex items-center justify-between rounded-md border border-[#F59E0B]/35 bg-[#261B0A]/70 px-3 py-2 text-xs text-[#FDE68A]">
              <span>{t.calibrationBlockNoSkips}</span>
              <span className="shrink-0 font-mono font-semibold tabular-nums">
                {itemIdx + 1} / {CALIBRATION_FORM_LENGTH}
              </span>
            </div>

            <div className="rounded-lg border border-[#1E293B] bg-[#101725] p-4">
              <div className="mb-2 flex items-center justify-between text-[11px] text-[#94A3B8]">
                <span>{currentQuestion.topic}</span>
                <span>
                  {currentQuestion.isMultiSelect ? t.multiAnswer : t.singleChoice}
                </span>
              </div>
              <p className="text-sm font-medium leading-relaxed text-[#F8FAFC]">
                <FormatCodeText text={currentQuestion.question} />
              </p>
              {currentQuestion.codeSnippet && (
                <pre className="mt-3 overflow-x-auto rounded border border-[#1E293B] bg-[#070B12] p-3 font-mono text-xs text-[#E2E8F0]">
                  {currentQuestion.codeSnippet}
                </pre>
              )}
              <div className="mt-4 space-y-2">
                {currentQuestion.options.map((opt, idx) => {
                  const selected = currentSelected.includes(idx);
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => handleToggleOption(idx)}
                      aria-pressed={selected}
                      className={`flex w-full items-start gap-3 rounded-lg border px-3.5 py-2.5 text-left text-sm transition-colors ${
                        selected
                          ? 'border-[#38BDF8] bg-[#112238] text-[#F8FAFC]'
                          : 'border-[#1E293B] bg-[#0C121E] text-[#CBD5E1] hover:border-[#334155]'
                      }`}
                    >
                      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded border border-[#334155] font-mono text-xs">
                        {selected ? <Check className="h-3.5 w-3.5 text-[#38BDF8]" /> : idx + 1}
                      </span>
                      <span className="flex-1">
                        <FormatCodeText text={opt} />
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setActiveForm(null)}
                className="rounded-md border border-[#1E293B] px-3 py-1.5 text-xs text-[#94A3B8] hover:text-[#F8FAFC]"
              >
                {t.cancel}
              </button>
              {itemIdx + 1 < CALIBRATION_FORM_LENGTH ? (
                <button
                  type="button"
                  disabled={currentSelected.length === 0}
                  onClick={() => setItemIdx((i) => i + 1)}
                  className="rounded-md bg-[#38BDF8] px-4 py-1.5 text-xs font-semibold text-[#071019] disabled:cursor-not-allowed disabled:bg-[#1E293B] disabled:text-[#64748B]"
                >
                  {t.calibrationBlockNextBtn}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={currentSelected.length === 0}
                  onClick={handleFinishBlock}
                  className="rounded-md bg-[#10B981] px-4 py-1.5 text-xs font-semibold text-[#041410] disabled:cursor-not-allowed disabled:bg-[#1E293B] disabled:text-[#64748B]"
                >
                  {t.calibrationBlockSubmitBtn}
                </button>
              )}
            </div>
          </div>
        ) : completedPayload ? (
          /* Completed block summary + exact JSON payload */
          <div className="mt-4 space-y-3">
            <div className="flex items-center gap-2 rounded-lg border border-[#10B981]/40 bg-[#0B2620] px-3.5 py-2.5 text-sm font-semibold text-[#6EE7B7]">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{t.calibrationBlockCompleteTitle(completedPayload.totalScore)}</span>
            </div>
            {submitStatus && <p className="text-xs text-[#CBD5E1]">{submitStatus}</p>}
            <pre className="max-h-60 overflow-auto rounded-lg border border-[#1E293B] bg-[#070B12] p-3 font-mono text-[11px] text-[#7DD3FC]">
              {JSON.stringify(completedPayload, null, 2)}
            </pre>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setCompletedPayload(null);
                  setSubmitStatus(null);
                }}
                className="rounded-md border border-[#1E293B] bg-[#111827] px-3 py-1.5 text-xs font-medium text-[#E2E8F0]"
              >
                {t.confirm}
              </button>
            </div>
          </div>
        ) : !consent.enabled ? (
          /* Strict 2-Step Opt-In Flow */
          <div className="mt-4 space-y-4">
            {optInStep === 1 ? (
              <div className="space-y-3 rounded-lg border border-[#1E293B] bg-[#101725] p-4">
                <h3 className="text-sm font-semibold text-[#F8FAFC]">
                  {t.calibrationStep1Title}
                </h3>
                <p className="text-xs leading-relaxed text-[#CBD5E1]">
                  {t.calibrationStep1Body}
                </p>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowPayloadPreview((v) => !v)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#0B101A] px-2.5 py-1.5 text-xs font-medium text-[#7DD3FC] hover:border-[#38BDF8]/50"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    <span>
                      {showPayloadPreview ? t.calibrationHidePayload : t.calibrationShowPayload}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setOptInStep(2)}
                    className="rounded-md bg-[#38BDF8] px-3.5 py-1.5 text-xs font-semibold text-[#071019] hover:bg-[#7DD3FC]"
                  >
                    {t.calibrationStep1Continue}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3 rounded-lg border border-[#10B981]/35 bg-[#0A1E1B]/70 p-4">
                <h3 className="text-sm font-semibold text-[#6EE7B7]">
                  {t.calibrationStep2Title}
                </h3>
                <p className="text-xs leading-relaxed text-[#CBD5E1]">
                  {t.calibrationStep1Body}
                </p>
                <label className="flex cursor-pointer items-start gap-2 text-xs text-[#E2E8F0]">
                  <input
                    type="checkbox"
                    checked={draftDistractor}
                    onChange={(e) => setDraftDistractor(e.target.checked)}
                    className="mt-0.5 rounded border-[#334155]"
                  />
                  <span>{t.calibrationDistractorToggle}</span>
                </label>
                <div>
                  <label className="block text-[11px] text-[#94A3B8]">
                    {t.calibrationClassCodeLabel}
                  </label>
                  <input
                    type="text"
                    value={draftClassCode}
                    onChange={(e) => setDraftClassCode(e.target.value)}
                    maxLength={24}
                    placeholder="e.g. UNISTRA-L2-2026"
                    className="mt-1 w-full rounded-md border border-[#243247] bg-[#0B101A] px-2.5 py-1.5 font-mono text-xs text-[#F8FAFC]"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setOptInStep(1)}
                      className="rounded-md border border-[#1E293B] px-3 py-1.5 text-xs text-[#94A3B8] hover:text-[#F8FAFC]"
                    >
                      {t.cancel}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowPayloadPreview((v) => !v)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#0B101A] px-2.5 py-1.5 text-xs font-medium text-[#7DD3FC]"
                    >
                      <Code2 className="h-3.5 w-3.5" />
                      <span>
                        {showPayloadPreview ? t.calibrationHidePayload : t.calibrationShowPayload}
                      </span>
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={handleEnableStep2}
                    className="rounded-md bg-[#10B981] px-4 py-1.5 text-xs font-semibold text-[#041410] hover:bg-[#34D399]"
                  >
                    {t.calibrationStep2ConfirmBtn}
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Active Calibration: ON state */
          <div className="mt-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#10B981]/45 bg-[#0B2620] px-3.5 py-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#6EE7B7]">
                <span className="h-2 w-2 rounded-full bg-[#34D399]" />
                <span>{t.calibrationPillOn}</span>
              </div>
              <button
                type="button"
                onClick={handleTurnOff}
                className="rounded-md border border-[#EF4444]/50 bg-[#281118] px-3 py-1 text-xs font-semibold text-[#FCA5A5] hover:bg-[#3A1620]"
              >
                {t.calibrationTurnOffBtn}
              </button>
            </div>

            {!suiteResult.eligible ? (
              <div className="flex items-start gap-2 rounded-lg border border-[#F59E0B]/40 bg-[#261B0A] px-3.5 py-2.5 text-xs text-[#FDE68A]">
                {suiteResult.reason === 'not_shareable' ? (
                  <>
                    <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[#FBBF24]" />
                    <span>{t.calibrationPrivateDeckBlocked}</span>
                  </>
                ) : (
                  <>
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#FBBF24]" />
                    <span>{t.calibrationTooFewConcepts(suiteResult.distinctConcepts)}</span>
                  </>
                )}
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setShowPayloadPreview((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#243247] bg-[#0B101A] px-3 py-1.5 text-xs font-medium text-[#7DD3FC]"
                >
                  <Eye className="h-3.5 w-3.5" />
                  <span>
                    {showPayloadPreview ? t.calibrationHidePayload : t.calibrationShowPayload}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={handleStartBlock}
                  className="rounded-md bg-[#38BDF8] px-4 py-1.5 text-xs font-semibold text-[#071019] hover:bg-[#7DD3FC]"
                >
                  {t.calibrationStartBlockBtn}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Exact Payload Preview (always available before opt-in or when ON) */}
        {showPayloadPreview && !activeForm && !completedPayload && (
          <div className="mt-4">
            <div className="mb-1 text-[11px] font-semibold text-[#94A3B8]">
              CalibrationBlockV1 (exact JSON payload)
            </div>
            <pre className="max-h-56 overflow-auto rounded-lg border border-[#1E293B] bg-[#070B12] p-3 font-mono text-[11px] text-[#7DD3FC]">
              {previewPayload
                ? JSON.stringify(previewPayload, null, 2)
                : suiteResult.eligible
                  ? ''
                  : suiteResult.reason === 'not_shareable'
                    ? t.calibrationPrivateDeckBlocked
                    : t.calibrationTooFewConcepts(suiteResult.distinctConcepts)}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
