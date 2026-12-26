import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import { generateDeckUuid, type DeckPackMeta } from '../engine/deckPack';
import type { PoolQuestion } from '../types/quiz';
import {
  deleteByoDraft,
  loadByoDrafts,
  saveByoDraft,
  type ByoDraftRecord,
} from '../utils/byoDraftStore';
import { UI_TEXT, type Lang } from '../utils/i18n';
import {
  BYO_MAX_CONCURRENCY,
  BYO_MAX_TOTAL_CALLS,
  clearInMemoryOpenRouterKey,
  computeBoundedMaxTokens,
  computePrefilledSpendCapUsd,
  computeWorstCaseCallUsd,
  CURATED_OPENROUTER_MODELS,
  fetchVerifiedPricedModels,
  getInMemoryKeyInfo,
  getInMemoryOpenRouterKey,
  prepareOpenRouterPkceRedirect,
  runByoGeneration,
  sanitizeExtractedSourceText,
  splitSourceIntoBatches,
  type OpenRouterKeyInfo,
  type PricedModel,
} from '../utils/openRouterByo';

interface ByoGeneratePanelProps {
  authoringPrompt: string;
  batchCount: number;
  lang: Lang;
  pkceNotice?: { kind: 'connected' | 'error'; message: string } | null;
  onImportGeneratedDeck: (
    questions: PoolQuestion[],
    title: string,
    chapterNotes: Record<string, string[]> | undefined,
    meta: DeckPackMeta
  ) => void;
}

export function ByoGeneratePanel({
  authoringPrompt,
  batchCount,
  lang,
  pkceNotice = null,
  onImportGeneratedDeck,
}: ByoGeneratePanelProps) {
  const t = UI_TEXT[lang];
  const fileRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [models, setModels] = useState<readonly PricedModel[]>(CURATED_OPENROUTER_MODELS);
  const [selectedModelId, setSelectedModelId] = useState<string>(CURATED_OPENROUTER_MODELS[0].id);
  const [refreshingModels, setRefreshingModels] = useState(false);

  const [sourceText, setSourceText] = useState('');
  const [sourceFilename, setSourceFilename] = useState('');
  const [keyInfo, setKeyInfo] = useState<OpenRouterKeyInfo | null>(() => getInMemoryKeyInfo());
  const [hasKey, setHasKey] = useState<boolean>(() => Boolean(getInMemoryOpenRouterKey()));

  const [running, setRunning] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    kind: 'success' | 'error' | 'warning';
    message: string;
    warnings?: string[];
  } | null>(null);
  const [drafts, setDrafts] = useState<ByoDraftRecord[]>([]);

  // Refresh in-memory key view when parent completes PKCE callback
  useEffect(() => {
    setHasKey(Boolean(getInMemoryOpenRouterKey()));
    setKeyInfo(getInMemoryKeyInfo());
  }, [pkceNotice]);

  // Load key-free completed drafts from IndexedDB (never touches network)
  useEffect(() => {
    let cancelled = false;
    void loadByoDrafts().then((rows) => {
      if (!cancelled) setDrafts(rows);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedModel = useMemo(
    () => models.find((m) => m.id === selectedModelId) ?? models[0],
    [models, selectedModelId]
  );

  const sanitizedPreview = useMemo(
    () => sanitizeExtractedSourceText(sourceText),
    [sourceText]
  );

  const planEstimate = useMemo(() => {
    const batches = splitSourceIntoBatches(
      sanitizedPreview.text || 'Sample excerpt for rough estimation.',
      batchCount
    );
    const effectiveBatches = Math.max(1, batches.length);
    let worstCaseTotalUsd = 0;
    for (const b of batches.length > 0 ? batches : [{ batchIndex: 0, questionCount: batchCount, excerpt: '' }]) {
      const maxTokens = computeBoundedMaxTokens(b.questionCount);
      worstCaseTotalUsd += computeWorstCaseCallUsd({
        promptText: `${authoringPrompt}\n\n${b.excerpt}`,
        maxTokens,
        model: selectedModel,
      });
    }
    const prefillCapUsd = computePrefilledSpendCapUsd(worstCaseTotalUsd);
    // Respect provider key's remaining cap when known and smaller than prefill
    const effectiveRunCapUsd =
      keyInfo?.limitRemaining !== null &&
      keyInfo?.limitRemaining !== undefined &&
      keyInfo.limitRemaining > 0
        ? Math.min(prefillCapUsd, keyInfo.limitRemaining)
        : prefillCapUsd;

    return {
      batches: effectiveBatches,
      worstCaseTotalUsd,
      prefillCapUsd,
      effectiveRunCapUsd,
    };
  }, [authoringPrompt.length, batchCount, keyInfo?.limitRemaining, sanitizedPreview.text, selectedModel]);

  const handleConnectOpenRouter = async () => {
    if (typeof window === 'undefined') return;
    setStatusBanner(null);
    try {
      const { authUrl } = await prepareOpenRouterPkceRedirect({
        currentHref: window.location.href,
        estimatedUsd: planEstimate.worstCaseTotalUsd,
        storage: window.sessionStorage,
      });
      window.location.assign(authUrl);
    } catch (err) {
      setStatusBanner({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Could not start OpenRouter PKCE flow.',
      });
    }
  };

  const handleDisconnect = () => {
    clearInMemoryOpenRouterKey();
    setHasKey(false);
    setKeyInfo(null);
    setStatusBanner(null);
  };

  const handleRefreshLivePrices = async () => {
    setRefreshingModels(true);
    setStatusBanner(null);
    try {
      const live = await fetchVerifiedPricedModels();
      if (live.length === 0) {
        setStatusBanner({
          kind: 'warning',
          message: t.byoNoVerifiedModelsMsg,
        });
        return;
      }
      // Prioritize curated IDs at the top, followed by up to 20 other verified priced models
      const curatedIds = new Set(CURATED_OPENROUTER_MODELS.map((m) => m.id));
      const top = live.filter((m) => curatedIds.has(m.id));
      const others = live.filter((m) => !curatedIds.has(m.id)).slice(0, 20);
      const combined = top.length > 0 ? [...top, ...others] : live.slice(0, 24);
      setModels(combined);
      if (!combined.some((m) => m.id === selectedModelId)) {
        setSelectedModelId(combined[0].id);
      }
      setStatusBanner({
        kind: 'success',
        message: t.byoLivePricesLoaded(combined.length),
      });
    } catch (err) {
      setStatusBanner({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to refresh OpenRouter model prices.',
      });
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleUploadNotesFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setSourceText(text);
      setSourceFilename(file.name.replace(/\.[^.]+$/, ''));
    } catch {
      setStatusBanner({ kind: 'error', message: 'Failed to read text file.' });
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  // Generation ONLY starts from this explicit click handler (never inside useEffect!)
  const handleStartGeneration = async () => {
    const apiKey = getInMemoryOpenRouterKey();
    if (!apiKey) {
      setStatusBanner({ kind: 'error', message: t.byoConnectFirstMsg });
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setStatusBanner(null);
    setProgressText(t.byoStartingProgress);

    const draftId = `byo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const draftTitle = sourceFilename.trim() || `OpenRouter (${selectedModel.id.split('/').pop() ?? 'deck'})`;
    let latestSavedQuestions: PoolQuestion[] = [];

    try {
      const result = await runByoGeneration({
        apiKey,
        keyInfo,
        model: selectedModel,
        authoringPrompt,
        sourceText: sanitizedPreview.text,
        totalQuestions: batchCount,
        budgetCapUsd: planEstimate.effectiveRunCapUsd,
        maxCalls: BYO_MAX_TOTAL_CALLS,
        concurrency: BYO_MAX_CONCURRENCY,
        signal: controller.signal,
        onProgress: (p) => {
          setProgressText(
            t.byoProgressLine(p.completedBatches, p.totalBatches, p.questionsCollected, p.spentUsd)
          );
        },
        onBatchCompleted: async (batchQs, spentUsd) => {
          latestSavedQuestions = [...latestSavedQuestions, ...batchQs];
          await saveByoDraft({
            id: draftId,
            updatedAtMs: Date.now(),
            title: draftTitle,
            modelId: selectedModel.id,
            questions: latestSavedQuestions,
            warnings: [],
            estimatedSpendUsd: spentUsd,
          });
          const refreshed = await loadByoDrafts();
          setDrafts(refreshed);
        },
      });

      if (result.ok && result.questions.length > 0) {
        await saveByoDraft({
          id: draftId,
          updatedAtMs: Date.now(),
          title: draftTitle,
          modelId: selectedModel.id,
          questions: result.questions,
          chapterNotes: result.chapterNotes,
          warnings: result.warnings,
          estimatedSpendUsd: result.spentUsd,
        });
        setDrafts(await loadByoDrafts());

        const generatedMeta: DeckPackMeta = {
          deckId: generateDeckUuid(),
          revision: 1,
          title: draftTitle,
          languages: [lang],
          shareable: false,
          license: null,
          attribution: [{ name: `Generated via ${selectedModel.id}` }],
          origin: 'generated',
          requires: [],
          ext: {},
          sourceKind: 'deckpack-v1',
        };
        onImportGeneratedDeck(result.questions, draftTitle, result.chapterNotes, generatedMeta);
        setStatusBanner({
          kind: 'success',
          message: `${result.message} ($${result.spentUsd.toFixed(4)} est.)`,
          warnings: result.warnings,
        });
      } else {
        setStatusBanner({
          kind: 'error',
          message: result.message,
          warnings: result.warnings,
        });
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
      setProgressText(null);
    }
  };

  const handleCancelGeneration = () => {
    abortRef.current?.abort();
  };

  return (
    <div className="space-y-3.5" data-testid="byo-openrouter-panel">
      {/* Provider policy & data routing disclosure */}
      <div className="rounded-lg border border-[#1E293B] bg-[#090D15] p-3 text-xs leading-relaxed text-[#CBD5E1]">
        <div className="flex items-start gap-2">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#38BDF8]" />
          <div className="space-y-1">
            <p className="font-semibold text-[#F8FAFC]">{t.byoHeading}</p>
            <p className="text-[11px] text-[#94A3B8]">{t.byoProviderPolicy}</p>
            <p className="text-[11px] text-[#FDE68A]">{t.byoDataRoutingWarn}</p>
          </div>
        </div>
      </div>

      {/* PKCE callback notice (if just returned from OpenRouter; hidden when loud uncapped warning replaces it) */}
      {pkceNotice && !(hasKey && keyInfo?.isUncapped && pkceNotice.kind === 'connected') && (
        <div
          className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
            pkceNotice.kind === 'connected'
              ? 'border-[#10B981]/40 bg-[#0A1F1B] text-[#6EE7B7]'
              : 'border-[#EF4444]/40 bg-[#231016] text-[#FCA5A5]'
          }`}
        >
          {pkceNotice.kind === 'connected' ? (
            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          ) : (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          )}
          <span>{pkceNotice.message}</span>
        </div>
      )}

      {/* LOUD UNCAPPED OR UNKNOWN-LIMIT KEY WARNING (Opus Round 4 / B-14) */}
      {hasKey && keyInfo?.limitStatus === 'unknown' && (
        <div
          role="alert"
          data-testid="byo-unknown-limit-warning"
          className="flex items-start gap-2.5 rounded-lg border border-[#EF4444]/60 bg-[#2C1016] p-3 text-xs text-[#FECACA]"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#F87171]" />
          <div className="space-y-1">
            <p className="font-semibold text-[#FEE2E2]">{t.byoUnknownLimitTitle}</p>
            <p className="text-[11px] leading-relaxed">{t.byoUnknownLimitBody}</p>
          </div>
        </div>
      )}
      {hasKey && keyInfo?.limitStatus === 'uncapped' && (
        <div
          role="alert"
          data-testid="byo-uncapped-warning"
          className="flex items-start gap-2.5 rounded-lg border border-[#EF4444]/60 bg-[#2C1016] p-3 text-xs text-[#FECACA]"
        >
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#F87171]" />
          <div className="space-y-1">
            <p className="font-semibold text-[#FEE2E2]">{t.byoUncappedKeyTitle}</p>
            <p className="text-[11px] leading-relaxed">{t.byoUncappedKeyBody}</p>
          </div>
        </div>
      )}

      {/* OpenRouter PKCE Connection Bar (RAM-only key) */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-[#1B2434] bg-[#0B101A] p-3 text-xs">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <KeyRound className={`h-3.5 w-3.5 ${hasKey ? 'text-[#34D399]' : 'text-[#94A3B8]'}`} />
            <span className="font-semibold text-[#F8FAFC]">
              {hasKey ? t.byoConnectedRamOnly : t.byoNotConnected}
            </span>
            <span className="inline-flex items-center gap-1 rounded border border-[#243247] bg-[#111827] px-1.5 py-0.5 font-mono text-[10px] text-[#94A3B8]">
              <Lock className="h-2.5 w-2.5" />
              RAM only
            </span>
          </div>
          {hasKey && keyInfo ? (
            <p className="font-mono text-[10.5px] text-[#94A3B8]">
              {keyInfo.limitStatus === 'unknown'
                ? 'Cap: UNVERIFIED (blocked)'
                : keyInfo.limit !== null
                  ? `Cap: $${keyInfo.limit.toFixed(2)} · Rem: $${(keyInfo.limitRemaining ?? 0).toFixed(2)}`
                  : 'Cap: UNLIMITED (null)'}
              {keyInfo.expiresAt ? ` · Exp: ${keyInfo.expiresAt.slice(0, 10)}` : ''}
            </p>
          ) : (
            <p className="text-[11px] text-[#64748B]">
              {t.byoPrefillCapSummary(planEstimate.prefillCapUsd)}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {!hasKey ? (
            <button
              type="button"
              onClick={() => void handleConnectOpenRouter()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#38BDF8] px-3 py-1.5 text-xs font-semibold text-[#071019] transition-colors hover:bg-[#7DD3FC]"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span>{t.byoConnectBtn}</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={running}
              onClick={handleDisconnect}
              className="inline-flex items-center gap-1 rounded-md border border-[#EF4444]/40 bg-[#231016] px-2.5 py-1.5 text-xs font-medium text-[#FCA5A5] hover:bg-[#31151E] disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" />
              <span>{t.byoDisconnectBtn}</span>
            </button>
          )}
        </div>
      </div>

      {/* Model Selector (verified pricing only) + Spend Cap Breakdown */}
      <div className="space-y-2 rounded-lg border border-[#1B2434] bg-[#090D15] p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 font-medium text-[#94A3B8]">{t.byoModelLabel}:</span>
            <select
              value={selectedModel.id}
              disabled={running}
              onChange={(e) => setSelectedModelId(e.target.value)}
              className="min-w-0 flex-1 rounded border border-[#243247] bg-[#0D1320] px-2 py-1 text-xs text-[#F8FAFC] focus:border-[#38BDF8] focus:outline-none"
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} (${(m.promptUsdPerToken * 1_000_000).toFixed(2)}/$
                  {(m.completionUsdPerToken * 1_000_000).toFixed(2)} /1M)
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={refreshingModels || running}
            onClick={() => void handleRefreshLivePrices()}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-[#243247] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#94A3B8] hover:border-[#38BDF8]/50 hover:text-[#E2E8F0] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${refreshingModels ? 'animate-spin' : ''}`} />
            <span>{t.byoRefreshPricesBtn}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px] text-[#94A3B8]">
          <span>
            {t.byoBudgetSummary(
              planEstimate.batches,
              planEstimate.worstCaseTotalUsd,
              planEstimate.effectiveRunCapUsd
            )}
          </span>
          <span className="text-[#64748B]">
            max_tokens capped · conc ≤ {BYO_MAX_CONCURRENCY} · calls ≤ {BYO_MAX_TOTAL_CALLS}
          </span>
        </div>
      </div>

      {/* Extracted Text Preview (Prompt-Injection Inspection Before Send) */}
      <div className="space-y-2 rounded-lg border border-[#1B2434] bg-[#090D15] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium text-[#CBD5E1]">{t.byoPreviewHeading}</span>
          <div className="flex items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.md,.markdown,text/plain,text/markdown"
              className="hidden"
              onChange={(e) => void handleUploadNotesFile(e)}
            />
            <button
              type="button"
              disabled={running}
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-1 rounded border border-[#243247] bg-[#111827] px-2 py-1 text-[11px] font-medium text-[#CBD5E1] hover:border-[#38BDF8]/50 hover:text-[#F8FAFC] disabled:opacity-50"
            >
              <Upload className="h-3 w-3" />
              <span>{t.byoUploadTxtBtn}</span>
            </button>
          </div>
        </div>

        <p className="text-[11px] text-[#94A3B8]">{t.byoInjectionPreviewHint}</p>

        <textarea
          value={sourceText}
          disabled={running}
          onChange={(e) => setSourceText(e.target.value)}
          rows={6}
          placeholder={t.byoNotesPlaceholder}
          className="w-full rounded-md border border-[#243247] bg-[#070B12] p-2.5 font-mono text-xs leading-relaxed text-[#E2E8F0] placeholder-[#475569] focus:border-[#38BDF8] focus:outline-none disabled:opacity-60"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="font-mono text-[#64748B]">
            {sanitizedPreview.text.length.toLocaleString()} chars
            {sanitizedPreview.truncated ? ' (truncated to safety cap)' : ''}
          </span>

          <div className="flex items-center gap-2">
            {running && (
              <button
                type="button"
                onClick={handleCancelGeneration}
                className="rounded-md border border-[#F59E0B]/50 bg-[#261B0A] px-3 py-1.5 text-xs font-semibold text-[#FDE68A] hover:bg-[#33240C]"
              >
                {t.byoCancelBtn}
              </button>
            )}
            <button
              type="button"
              disabled={
                running ||
                !hasKey ||
                keyInfo?.limitStatus === 'unknown' ||
                sanitizedPreview.text.length < 20
              }
              onClick={() => void handleStartGeneration()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#10B981] px-4 py-1.5 text-xs font-semibold text-[#041410] transition-colors hover:bg-[#34D399] disabled:cursor-not-allowed disabled:bg-[#1E293B] disabled:text-[#64748B]"
            >
              {running ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <span>{running ? t.byoGeneratingBtn : t.byoGenerateBtn(batchCount)}</span>
            </button>
          </div>
        </div>

        {running && (
          <p className="text-[11px] text-[#FDE68A]">
            {progressText ?? t.byoStartingProgress} · {t.byoCancelBillingNote}
          </p>
        )}
      </div>

      {/* Generation status / warnings */}
      {statusBanner && (
        <div
          className={`rounded-lg border px-3 py-2.5 text-xs ${
            statusBanner.kind === 'success'
              ? 'border-[#10B981]/40 bg-[#0A1F1B] text-[#6EE7B7]'
              : statusBanner.kind === 'warning'
                ? 'border-[#F59E0B]/40 bg-[#221A05] text-[#FCD34D]'
                : 'border-[#EF4444]/40 bg-[#231016] text-[#FCA5A5]'
          }`}
        >
          <p className="font-semibold">{statusBanner.message}</p>
          {statusBanner.warnings && statusBanner.warnings.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-[#CBD5E1]">
              {statusBanner.warnings.slice(0, 5).map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Key-free IndexedDB saved drafts */}
      {drafts.length > 0 && (
        <div className="space-y-2 rounded-lg border border-[#1B2434] bg-[#090D15] p-3">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            {t.byoDraftsHeading(drafts.length)}
          </div>
          <div className="space-y-1.5">
            {drafts.map((d) => (
              <div
                key={d.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#1E293B] bg-[#0C121E] px-2.5 py-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-[#F8FAFC]">{d.title}</div>
                  <div className="font-mono text-[10px] text-[#64748B]">
                    {d.questions.length} Qs · {d.modelId} · ~${d.estimatedSpendUsd.toFixed(4)}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      onImportGeneratedDeck(d.questions, d.title, d.chapterNotes, {
                        deckId: generateDeckUuid(),
                        revision: 1,
                        title: d.title,
                        languages: [lang],
                        shareable: false,
                        license: null,
                        attribution: [{ name: `Generated via ${d.modelId}` }],
                        origin: 'generated',
                        requires: [],
                        ext: {},
                        sourceKind: 'deckpack-v1',
                      })
                    }
                    className="rounded bg-[#38BDF8] px-2.5 py-1 text-[11px] font-semibold text-[#071019] hover:bg-[#7DD3FC]"
                  >
                    {t.loadDeckBtn}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void deleteByoDraft(d.id).then(async () => setDrafts(await loadByoDrafts()))
                    }
                    className="rounded p-1 text-[#64748B] hover:bg-[#231016] hover:text-[#F87171]"
                    aria-label={`Delete draft ${d.title}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
